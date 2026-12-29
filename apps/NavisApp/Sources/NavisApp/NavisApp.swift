import AppKit
import Carbon
import NavisKit
import SwiftUI

enum NavisWindowID {
    static let main = "main"
}

/// Bridges the backing `NSWindow` of the primary SwiftUI `WindowGroup` to `NavisAppDelegate`
/// so menu bar `Hide Window` / `Show Window` and login-item hidden launch act strictly on the main window.
private struct MainWindowAccessor: NSViewRepresentable {
    let onWindowAttached: @MainActor (NSWindow) -> Void

    func makeNSView(context: Context) -> NSView {
        let view = WindowTrackingNSView()
        view.onWindowAttached = onWindowAttached
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {
        if let trackingView = nsView as? WindowTrackingNSView {
            trackingView.onWindowAttached = onWindowAttached
            if let window = trackingView.window {
                onWindowAttached(window)
            }
        }
    }

    private final class WindowTrackingNSView: NSView {
        var onWindowAttached: (@MainActor (NSWindow) -> Void)?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if let window {
                onWindowAttached?(window)
            }
        }
    }
}

@MainActor
final class NavisAppDelegate: NSObject, NSApplicationDelegate {
    private var store: AppStore?
    private var openMainWindowAction: (@MainActor () -> Void)?
    private var statusBarController: StatusBarController?

    private weak var mainWindow: NSWindow?
    private var windowCloseObserver: NSObjectProtocol?

    private var didFinishLaunching = false
    private var didStartBootstrap = false
    private var suppressInitialWindow = false
    private var pendingTerminationPolicy: AppTerminationPolicy = .quitAppOnly
    private var didFinishCleanup = false
    private var isCleaningUp = false

    func configure(store: AppStore, openMainWindow: @escaping @MainActor () -> Void) {
        self.store = store
        self.openMainWindowAction = openMainWindow
        if didFinishLaunching {
            setupMenuBarAndBootstrapIfNeeded()
        }
    }

    func registerMainWindow(_ window: NSWindow) {
        let isNewWindow = mainWindow !== window
        mainWindow = window

        if isNewWindow {
            if let observer = windowCloseObserver {
                NotificationCenter.default.removeObserver(observer)
                windowCloseObserver = nil
            }
            windowCloseObserver = NotificationCenter.default.addObserver(
                forName: NSWindow.willCloseNotification,
                object: window,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    if self?.mainWindow === window {
                        self?.mainWindow = nil
                    }
                }
            }
        }

        if suppressInitialWindow {
            suppressInitialWindow = false
            window.orderOut(nil)
        }
    }

    func isMainWindowVisible() -> Bool {
        guard let window = resolvedMainWindow() else { return false }
        return window.isVisible && !window.isMiniaturized
    }

    func toggleMainWindow() {
        if isMainWindowVisible() {
            hideMainWindow()
        } else {
            showMainWindow()
        }
    }

    func hideMainWindow() {
        resolvedMainWindow()?.orderOut(nil)
    }

    func showMainWindow() {
        suppressInitialWindow = false
        if NSApp.activationPolicy() != .regular {
            NSApp.setActivationPolicy(.regular)
        }

        if let window = resolvedMainWindow() {
            if window.isMiniaturized {
                window.deminiaturize(nil)
            }
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return
        }

        openMainWindowAction?()
        NSApp.activate(ignoringOtherApps: true)
    }

    func openSettingsInMainWindow(tab: SettingsTab = .providers) {
        showMainWindow()
        store?.openSettings(tab: tab)
    }

    func quitAppOnly() {
        pendingTerminationPolicy = .quitAppOnly
        NSApp.terminate(nil)
    }

    func quitAppAndStopDaemon() {
        pendingTerminationPolicy = .quitAppAndStopDaemon
        NSApp.terminate(nil)
    }

    func restartDaemonAndApp() {
        Task { @MainActor [weak self] in
            guard let self, let store = self.store else { return }
            let stopped = await store.stopDaemon()
            guard stopped else {
                self.showMainWindow()
                return
            }

            let bundleURL = Bundle.main.bundleURL
            if bundleURL.pathExtension.elementsEqual("app") {
                let configuration = NSWorkspace.OpenConfiguration()
                configuration.createsNewApplicationInstance = true
                do {
                    _ = try await NSWorkspace.shared.openApplication(at: bundleURL, configuration: configuration)
                    self.quitAppOnly()
                } catch {
                    store.errorMessage = "Stopped daemon, but failed to relaunch Navis.app: \(error.localizedDescription)"
                    await store.startDaemon()
                    self.showMainWindow()
                }
            } else {
                await store.startDaemon()
                NSApp.activate(ignoringOtherApps: true)
                let alert = NSAlert()
                alert.alertStyle = .informational
                alert.messageText = "Daemon Restarted"
                alert.informativeText = "Restarting the desktop app itself requires running the bundled Navis.app. The local navisd daemon has been restarted."
                alert.addButton(withTitle: "OK")
                alert.runModal()
            }
        }
    }

    // MARK: - NSApplicationDelegate

    func applicationDidFinishLaunching(_ notification: Notification) {
        didFinishLaunching = true

        // Ensure `swift run NavisApp` also presents a foreground regular macOS window.
        if NSApp.activationPolicy() != .regular {
            NSApp.setActivationPolicy(.regular)
        }
        // Only set fallback Dock icon when running unbundled (`swift run`); bundled `Navis.app`
        // relies on native macOS 26/27 Liquid Glass `Assets.car` + `AppIcon.icns`.
        let isAppBundle = Bundle.main.bundleURL.pathExtension.caseInsensitiveCompare("app") == .orderedSame
        if !isAppBundle,
           let fallbackIcon = NavisIcons.dockFallbackImage()
        {
            NSApp.applicationIconImage = fallbackIcon
        }

        let startHidden = MenuBarLaunchPolicy.shouldStartHiddenInMenuBar(
            arguments: ProcessInfo.processInfo.arguments,
            launchedAsLoginItem: Self.wasLaunchedAsLoginItem()
        )
        if startHidden {
            suppressInitialWindow = true
            resolvedMainWindow()?.orderOut(nil)
        } else {
            NSApp.activate(ignoringOtherApps: true)
        }

        setupMenuBarAndBootstrapIfNeeded()
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        guard didStartBootstrap, let store else { return }
        Task { @MainActor in
            await store.handleWindowFocusRefresh()
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag {
            showMainWindow()
        }
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard !didFinishCleanup, let store else {
            return .terminateNow
        }
        guard !isCleaningUp else {
            return .terminateLater
        }
        isCleaningUp = true
        let policy = pendingTerminationPolicy
        pendingTerminationPolicy = .quitAppOnly
        statusBarController?.invalidate()
        statusBarController = nil

        Task { @MainActor in
            defer { self.isCleaningUp = false }
            await store.handleApplicationWillTerminate(policy: policy)
            self.didFinishCleanup = true
            sender.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }

    // MARK: - Private Helpers

    private func setupMenuBarAndBootstrapIfNeeded() {
        guard let store else { return }
        if statusBarController == nil {
            statusBarController = StatusBarController(
                store: store,
                isMainWindowVisible: { [weak self] in
                    self?.isMainWindowVisible() ?? false
                },
                onToggleMainWindow: { [weak self] in
                    self?.toggleMainWindow()
                },
                onShowMainWindow: { [weak self] in
                    self?.showMainWindow()
                },
                onOpenSettings: { [weak self] in
                    self?.openSettingsInMainWindow(tab: .providers)
                },
                onRestartDaemonAndApp: { [weak self] in
                    self?.restartDaemonAndApp()
                },
                onQuitAppOnly: { [weak self] in
                    self?.quitAppOnly()
                },
                onQuitAppAndStopDaemon: { [weak self] in
                    self?.quitAppAndStopDaemon()
                }
            )
        }
        if !didStartBootstrap {
            didStartBootstrap = true
            Task { @MainActor in
                await store.bootstrapIfNeeded()
            }
        }
    }

    private func resolvedMainWindow() -> NSWindow? {
        if let mainWindow {
            return mainWindow
        }
        return NSApp.windows.first { window in
            window.canBecomeMain
                && !(window is NSPanel)
                && window.level == .normal
                && window.identifier?.rawValue.contains("Settings") != true
        }
    }

    private static func wasLaunchedAsLoginItem() -> Bool {
        guard let event = NSAppleEventManager.shared().currentAppleEvent,
              event.eventID == AEEventID(kAEOpenApplication),
              let prop = event.paramDescriptor(forKeyword: AEKeyword(keyAEPropData))
        else {
            return false
        }
        return prop.enumCodeValue == DescType(keyAELaunchedAsLogInItem)
    }
}

@main
struct NavisApp: App {
    @NSApplicationDelegateAdaptor(NavisAppDelegate.self) private var appDelegate
    @Environment(\.openWindow) private var openWindow
    @State private var store = AppStore()

    private let suppressInitialLaunchWindow = MenuBarLaunchPolicy.shouldStartHiddenInMenuBar(
        arguments: ProcessInfo.processInfo.arguments,
        launchedAsLoginItem: false
    )

    var body: some Scene {
        let _ = appDelegate.configure(
            store: store,
            openMainWindow: {
                openWindow(id: NavisWindowID.main)
            }
        )

        WindowGroup("Navis", id: NavisWindowID.main) {
            MainSplitView(store: store)
                .frame(minWidth: 960, minHeight: 620)
                .background(
                    MainWindowAccessor { window in
                        appDelegate.registerMainWindow(window)
                    }
                )
                .task {
                    await store.bootstrapIfNeeded()
                }
        }
        .defaultLaunchBehavior(suppressInitialLaunchWindow ? .suppressed : .presented)
        .windowStyle(.titleBar)
        .windowToolbarStyle(.unified)
        .commands {
            CommandGroup(replacing: .newItem) {
                Button("New Session") {
                    appDelegate.showMainWindow()
                    Task { await store.createNewSession() }
                }
                .keyboardShortcut("n", modifiers: .command)
            }
            CommandGroup(after: .appSettings) {
                Button("Compact Context") {
                    Task { await store.compactActiveSession() }
                }
                .keyboardShortcut("k", modifiers: [.command, .shift])
                .disabled(!store.canCompactActiveSession)
            }
            CommandGroup(replacing: .appTermination) {
                Button("Quit Navis") {
                    appDelegate.quitAppOnly()
                }
                .keyboardShortcut("q", modifiers: .command)

                Button("Quit Navis & Stop Daemon") {
                    appDelegate.quitAppAndStopDaemon()
                }
                .keyboardShortcut("q", modifiers: [.command, .option])
            }
        }

        Settings {
            SettingsView(store: store)
                .frame(minWidth: 740, minHeight: 520)
        }
    }
}
