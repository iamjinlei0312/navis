import AppKit
import NavisKit
import Observation

/// Manages the persistent macOS menu bar `NSStatusItem` and Gravitas-aligned dropdown menu.
/// Observes ONLY `store.menuBarState` so streaming token deltas never trigger menu bar redraws (`macos.tray.stable`).
@MainActor
final class StatusBarController: NSObject, NSMenuDelegate {
    private let statusItem: NSStatusItem
    private let menu: NSMenu
    private let store: AppStore
    private let loginItemManager: LoginItemManager

    private let isMainWindowVisible: () -> Bool
    private let onToggleMainWindow: () -> Void
    private let onShowMainWindow: () -> Void
    private let onOpenSettings: () -> Void
    private let onRestartDaemonAndApp: () -> Void
    private let onQuitAppOnly: () -> Void
    private let onQuitAppAndStopDaemon: () -> Void

    // Menu items kept as references so discrete updates never tear down an open menu.
    private let daemonStatusItem: NSMenuItem
    private let activityStatusItem: NSMenuItem
    private let toggleWindowItem: NSMenuItem
    private let newSessionItem: NSMenuItem
    private let settingsItem: NSMenuItem
    private let toggleDaemonItem: NSMenuItem
    private let restartDaemonItem: NSMenuItem
    private let restartDaemonAndAppItem: NSMenuItem
    private let openLogsItem: NSMenuItem
    private let launchAtLoginItem: NSMenuItem
    private let quitAppItem: NSMenuItem
    private let quitAppAndDaemonItem: NSMenuItem

    private var lastAppliedState: MenuBarPresentationState?
    private var isInvalidated = false

    init(
        store: AppStore,
        loginItemManager: LoginItemManager = LoginItemManager(controller: SMAppServiceLoginItemController()),
        isMainWindowVisible: @escaping () -> Bool,
        onToggleMainWindow: @escaping () -> Void,
        onShowMainWindow: @escaping () -> Void,
        onOpenSettings: @escaping () -> Void,
        onRestartDaemonAndApp: @escaping () -> Void,
        onQuitAppOnly: @escaping () -> Void,
        onQuitAppAndStopDaemon: @escaping () -> Void
    ) {
        self.store = store
        self.loginItemManager = loginItemManager
        self.isMainWindowVisible = isMainWindowVisible
        self.onToggleMainWindow = onToggleMainWindow
        self.onShowMainWindow = onShowMainWindow
        self.onOpenSettings = onOpenSettings
        self.onRestartDaemonAndApp = onRestartDaemonAndApp
        self.onQuitAppOnly = onQuitAppOnly
        self.onQuitAppAndStopDaemon = onQuitAppAndStopDaemon

        self.statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        self.menu = NSMenu(title: "Navis")
        self.menu.autoenablesItems = false

        // 1. Read-only status header
        self.daemonStatusItem = NSMenuItem(title: "Daemon: Starting...", action: nil, keyEquivalent: "")
        self.daemonStatusItem.isEnabled = false

        self.activityStatusItem = NSMenuItem(title: "Connecting...", action: nil, keyEquivalent: "")
        self.activityStatusItem.isEnabled = false

        // 2. Window & quick actions
        self.toggleWindowItem = NSMenuItem(title: "Hide Window", action: #selector(handleToggleWindow), keyEquivalent: "")
        self.newSessionItem = NSMenuItem(title: "New Session", action: #selector(handleNewSession), keyEquivalent: "")
        self.settingsItem = NSMenuItem(title: "Settings...", action: #selector(handleOpenSettings), keyEquivalent: ",")
        self.settingsItem.keyEquivalentModifierMask = [.command]

        // 3. Daemon controls
        self.toggleDaemonItem = NSMenuItem(title: "Starting Daemon...", action: #selector(handleToggleDaemon), keyEquivalent: "")
        self.restartDaemonItem = NSMenuItem(title: "Restart Daemon", action: #selector(handleRestartDaemon), keyEquivalent: "")
        self.restartDaemonAndAppItem = NSMenuItem(
            title: "Restart Daemon & App",
            action: #selector(handleRestartDaemonAndApp),
            keyEquivalent: ""
        )
        self.openLogsItem = NSMenuItem(title: "Open Daemon Logs", action: #selector(handleOpenDaemonLogs), keyEquivalent: "")

        // 4. Login & quit controls
        self.launchAtLoginItem = NSMenuItem(
            title: "Launch in Menu Bar at Login",
            action: #selector(handleToggleLaunchAtLogin),
            keyEquivalent: ""
        )
        self.quitAppItem = NSMenuItem(title: "Quit Navis", action: #selector(handleQuitAppOnly), keyEquivalent: "")
        self.quitAppAndDaemonItem = NSMenuItem(
            title: "Quit Navis & Stop Daemon",
            action: #selector(handleQuitAppAndStopDaemon),
            keyEquivalent: ""
        )

        super.init()

        for item in [
            toggleWindowItem,
            newSessionItem,
            settingsItem,
            toggleDaemonItem,
            restartDaemonItem,
            restartDaemonAndAppItem,
            openLogsItem,
            launchAtLoginItem,
            quitAppItem,
            quitAppAndDaemonItem,
        ] {
            item.target = self
        }

        // Assemble Gravitas-aligned grouped menu structure
        menu.addItem(daemonStatusItem)
        menu.addItem(activityStatusItem)
        menu.addItem(.separator())
        menu.addItem(toggleWindowItem)
        menu.addItem(newSessionItem)
        menu.addItem(settingsItem)
        menu.addItem(.separator())
        menu.addItem(toggleDaemonItem)
        menu.addItem(restartDaemonItem)
        menu.addItem(restartDaemonAndAppItem)
        menu.addItem(openLogsItem)
        menu.addItem(.separator())
        menu.addItem(launchAtLoginItem)
        menu.addItem(quitAppItem)
        menu.addItem(quitAppAndDaemonItem)

        menu.delegate = self
        statusItem.menu = menu

        if let button = statusItem.button {
            button.imagePosition = .imageOnly
            button.imageScaling = .scaleProportionallyDown
        }

        observeDiscreteMenuBarState()
        refreshDynamicMenuState()
    }

    func invalidate() {
        guard !isInvalidated else { return }
        isInvalidated = true
        NSStatusBar.system.removeStatusItem(statusItem)
    }

    // MARK: - NSMenuDelegate

    func menuWillOpen(_ menu: NSMenu) {
        refreshDynamicMenuState()
        apply(state: store.menuBarState)
        Task { @MainActor [weak self] in
            await self?.store.refreshDaemonHealth()
        }
    }

    // MARK: - Discrete Observation (`macos.tray.stable`)

    private func observeDiscreteMenuBarState() {
        guard !isInvalidated else { return }
        let snapshot = withObservationTracking {
            store.menuBarState
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in
                self?.observeDiscreteMenuBarState()
            }
        }
        apply(state: snapshot)
    }

    private func apply(state: MenuBarPresentationState) {
        guard state != lastAppliedState else { return }
        let previousIndicator = lastAppliedState?.indicator
        lastAppliedState = state

        if previousIndicator != state.indicator {
            statusItem.button?.image = StatusBarIconRenderer.image(for: state.indicator)
        }
        statusItem.button?.toolTip = "Navis — \(state.daemonStatusTitle) · \(state.activityStatusTitle)"

        daemonStatusItem.title = state.daemonStatusTitle
        daemonStatusItem.toolTip = state.daemonStatusTooltip
        activityStatusItem.title = state.activityStatusTitle

        newSessionItem.isEnabled = state.canCreateSession
        toggleDaemonItem.title = state.toggleDaemonTitle
        toggleDaemonItem.isEnabled = state.canToggleDaemon
        restartDaemonItem.isEnabled = state.canRestartDaemon
    }

    private func refreshDynamicMenuState() {
        toggleWindowItem.title = isMainWindowVisible() ? "Hide Window" : "Show Window"

        switch loginItemManager.currentState() {
        case .enabled:
            launchAtLoginItem.state = .on
            launchAtLoginItem.toolTip = "Navis launches hidden in the menu bar when you sign in."
        case .requiresApproval:
            launchAtLoginItem.state = .mixed
            launchAtLoginItem.toolTip = "Registered — approve Navis under System Settings -> General -> Login Items."
        case .notRegistered:
            launchAtLoginItem.state = .off
            launchAtLoginItem.toolTip = nil
        case .notFound:
            launchAtLoginItem.state = .off
            launchAtLoginItem.toolTip = "Requires running the bundled Navis.app."
        }
    }

    // MARK: - Actions

    @objc private func handleToggleWindow() {
        onToggleMainWindow()
    }

    @objc private func handleNewSession() {
        onShowMainWindow()
        Task { @MainActor [weak self] in
            await self?.store.createNewSession()
        }
    }

    @objc private func handleOpenSettings() {
        onOpenSettings()
    }

    @objc private func handleToggleDaemon() {
        let isOnline = store.daemonStatus.isOnline
        Task { @MainActor [weak self] in
            guard let self else { return }
            if isOnline {
                await self.store.stopDaemon()
            } else {
                await self.store.startDaemon()
            }
        }
    }

    @objc private func handleRestartDaemon() {
        Task { @MainActor [weak self] in
            await self?.store.restartDaemon()
        }
    }

    @objc private func handleRestartDaemonAndApp() {
        onRestartDaemonAndApp()
    }

    @objc private func handleOpenDaemonLogs() {
        Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                let logURL = try await self.store.ensureDaemonLogFileURL()
                if !NSWorkspace.shared.open(logURL) {
                    NSWorkspace.shared.activateFileViewerSelecting([logURL])
                }
            } catch {
                self.presentAlert(
                    title: "Unable to Open Daemon Logs",
                    message: error.localizedDescription,
                    offerLoginItemsButton: false
                )
            }
        }
    }

    @objc private func handleToggleLaunchAtLogin() {
        let outcome = loginItemManager.toggle()
        refreshDynamicMenuState()

        switch outcome {
        case .enabled, .disabled:
            break
        case .requiresSystemSettingsApproval(let message):
            presentAlert(
                title: "Approval Required in System Settings",
                message: message,
                offerLoginItemsButton: true
            )
        case .degraded(let message):
            presentAlert(
                title: "Launch in Menu Bar at Login",
                message: message,
                offerLoginItemsButton: Bundle.main.bundleURL.pathExtension.elementsEqual("app")
            )
        }
    }

    @objc private func handleQuitAppOnly() {
        onQuitAppOnly()
    }

    @objc private func handleQuitAppAndStopDaemon() {
        onQuitAppAndStopDaemon()
    }

    private func presentAlert(title: String, message: String, offerLoginItemsButton: Bool) {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = title
        alert.informativeText = message
        if offerLoginItemsButton {
            alert.addButton(withTitle: "Open Login Items Settings")
            alert.addButton(withTitle: "OK")
            if alert.runModal() == .alertFirstButtonReturn {
                SMAppServiceLoginItemController.openSystemSettingsLoginItems()
            }
        } else {
            alert.addButton(withTitle: "OK")
            alert.runModal()
        }
    }
}
