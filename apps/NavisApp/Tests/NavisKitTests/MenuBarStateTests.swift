import Foundation
import NavisKit
import Testing

private final class StubLoginItemController: LoginItemServiceControlling, @unchecked Sendable {
    var isBundledApp: Bool
    var state: LoginItemRegistrationState
    var stateAfterRegister: LoginItemRegistrationState
    var stateAfterUnregister: LoginItemRegistrationState
    var registerError: Error?
    var unregisterError: Error?

    private(set) var registerCalls = 0
    private(set) var unregisterCalls = 0

    init(
        isBundledApp: Bool = true,
        state: LoginItemRegistrationState = .notRegistered,
        stateAfterRegister: LoginItemRegistrationState = .enabled,
        stateAfterUnregister: LoginItemRegistrationState = .notRegistered,
        registerError: Error? = nil,
        unregisterError: Error? = nil
    ) {
        self.isBundledApp = isBundledApp
        self.state = state
        self.stateAfterRegister = stateAfterRegister
        self.stateAfterUnregister = stateAfterUnregister
        self.registerError = registerError
        self.unregisterError = unregisterError
    }

    func currentState() -> LoginItemRegistrationState {
        state
    }

    func register() throws {
        registerCalls += 1
        if let registerError {
            throw registerError
        }
        state = stateAfterRegister
    }

    func unregister() throws {
        unregisterCalls += 1
        if let unregisterError {
            throw unregisterError
        }
        state = stateAfterUnregister
    }
}

private enum StubLoginError: LocalizedError {
    case adHocNotPermitted

    var errorDescription: String? {
        "Operation not permitted for ad-hoc signed bundle."
    }
}

@Suite("MenuBar Presentation, Launch Policy & Login Item Tests")
struct MenuBarStateTests {
    @Test("Maps daemon and session state to discrete status bar indicators and titles")
    func menuBarPresentationMappings() {
        // 1. Online + Idle -> Green
        let onlineIdle = MenuBarPresentationState(
            daemonStatus: .online(version: "0.1.0", port: 4721),
            activeSessionStatus: .idle,
            pendingApprovalCount: 0
        )
        #expect(onlineIdle.indicator == .onlineIdle)
        #expect(onlineIdle.daemonStatusTitle == "Daemon: Running (:4721 · v0.1.0)")
        #expect(onlineIdle.daemonStatusTooltip == nil)
        #expect(onlineIdle.activityStatusTitle == "Idle · Ready")
        #expect(onlineIdle.toggleDaemonTitle == "Stop Daemon")
        #expect(onlineIdle.canToggleDaemon == true)
        #expect(onlineIdle.canRestartDaemon == true)
        #expect(onlineIdle.canCreateSession == true)

        // 2. Online + Running / Compacting -> Blue
        let running = MenuBarPresentationState(
            daemonStatus: .online(version: "0.1.0", port: 4721),
            activeSessionStatus: .running,
            pendingApprovalCount: 0
        )
        #expect(running.indicator == .running)
        #expect(running.activityStatusTitle == "Running...")

        let compacting = MenuBarPresentationState(
            daemonStatus: .online(version: "0.1.0", port: 4721),
            activeSessionStatus: .compacting,
            pendingApprovalCount: 0
        )
        #expect(compacting.indicator == .running)
        #expect(compacting.activityStatusTitle == "Compacting...")

        // 3. Online + Pending seraph approvals -> Orange with count
        let awaitingTwo = MenuBarPresentationState(
            daemonStatus: .online(version: "0.1.0", port: 4721),
            activeSessionStatus: .awaitingApproval,
            pendingApprovalCount: 2
        )
        #expect(awaitingTwo.indicator == .attention)
        #expect(awaitingTwo.activityStatusTitle == "Awaiting Approval (2)")

        // 4. Online + pendingApprovals non-empty even before status flips -> Orange
        let approvalPriority = MenuBarPresentationState(
            daemonStatus: .online(version: "0.1.0", port: 4721),
            activeSessionStatus: .running,
            pendingApprovalCount: 1
        )
        #expect(approvalPriority.indicator == .attention)
        #expect(approvalPriority.activityStatusTitle == "Awaiting Approval (1)")

        // 5. Online + awaitingApproval with empty count clamps to 1
        let awaitingFallbackCount = MenuBarPresentationState(
            daemonStatus: .online(version: "0.1.0", port: 4721),
            activeSessionStatus: .awaitingApproval,
            pendingApprovalCount: 0
        )
        #expect(awaitingFallbackCount.indicator == .attention)
        #expect(awaitingFallbackCount.activityStatusTitle == "Awaiting Approval (1)")

        // 6. Starting -> Orange and disables duplicate start/restart
        let starting = MenuBarPresentationState(
            daemonStatus: .starting,
            activeSessionStatus: .idle,
            pendingApprovalCount: 0
        )
        #expect(starting.indicator == .attention)
        #expect(starting.daemonStatusTitle == "Daemon: Starting...")
        #expect(starting.activityStatusTitle == "Connecting...")
        #expect(starting.toggleDaemonTitle == "Starting Daemon...")
        #expect(starting.canToggleDaemon == false)
        #expect(starting.canRestartDaemon == false)
        #expect(starting.canCreateSession == false)

        // 7. Offline -> Red and switches toggle action to Start Daemon
        let offline = MenuBarPresentationState(
            daemonStatus: .offline("Daemon stopped"),
            activeSessionStatus: .idle,
            pendingApprovalCount: 0
        )
        #expect(offline.indicator == .offline)
        #expect(offline.daemonStatusTitle == "Daemon: Offline")
        #expect(offline.daemonStatusTooltip == "Daemon stopped")
        #expect(offline.activityStatusTitle == "Disconnected")
        #expect(offline.toggleDaemonTitle == "Start Daemon")
        #expect(offline.canToggleDaemon == true)
        #expect(offline.canRestartDaemon == true)
        #expect(offline.canCreateSession == false)
    }

    @Test("Detects menu-bar hidden startup from login item Apple Event or explicit background flags")
    func launchPolicyDetection() {
        #expect(
            MenuBarLaunchPolicy.shouldStartHiddenInMenuBar(
                arguments: ["/Applications/Navis.app/Contents/MacOS/NavisApp"],
                launchedAsLoginItem: false
            ) == false
        )
        #expect(
            MenuBarLaunchPolicy.shouldStartHiddenInMenuBar(
                arguments: ["/Applications/Navis.app/Contents/MacOS/NavisApp"],
                launchedAsLoginItem: true
            ) == true
        )
        #expect(
            MenuBarLaunchPolicy.shouldStartHiddenInMenuBar(
                arguments: ["NavisApp", "--background"],
                launchedAsLoginItem: false
            ) == true
        )
        #expect(
            MenuBarLaunchPolicy.shouldStartHiddenInMenuBar(
                arguments: ["NavisApp", "--menu-bar"],
                launchedAsLoginItem: false
            ) == true
        )
        #expect(
            MenuBarLaunchPolicy.shouldStartHiddenInMenuBar(
                arguments: ["NavisApp", "--menu-bar-only"],
                launchedAsLoginItem: false
            ) == true
        )
    }

    @Test("LoginItemManager toggles registration cleanly and degrades gracefully for unbundled or ad-hoc failures")
    func loginItemManagerTransitionsAndDegradation() {
        // Unbundled launch (`swift run`) degrades without attempting SMAppService calls
        let unbundledStub = StubLoginItemController(isBundledApp: false, state: .notFound)
        let unbundledManager = LoginItemManager(controller: unbundledStub)
        if case .degraded(let message) = unbundledManager.toggle() {
            #expect(message.contains("Navis.app"))
        } else {
            Issue.record("Expected degraded outcome for unbundled executable")
        }
        #expect(unbundledStub.registerCalls == 0)
        #expect(unbundledStub.unregisterCalls == 0)

        // Normal toggle on -> enabled
        let stub = StubLoginItemController(isBundledApp: true, state: .notRegistered, stateAfterRegister: .enabled)
        let manager = LoginItemManager(controller: stub)
        #expect(manager.toggle() == .enabled)
        #expect(stub.registerCalls == 1)

        // Toggle off -> disabled
        #expect(manager.toggle() == .disabled)
        #expect(stub.unregisterCalls == 1)

        // Register resulting in requiresApproval prompts System Settings approval
        let approvalStub = StubLoginItemController(
            isBundledApp: true,
            state: .notRegistered,
            stateAfterRegister: .requiresApproval
        )
        let approvalManager = LoginItemManager(controller: approvalStub)
        if case .requiresSystemSettingsApproval(let message) = approvalManager.toggle() {
            #expect(message.contains("Login Items"))
        } else {
            Issue.record("Expected requiresSystemSettingsApproval outcome")
        }

        // Ad-hoc signature / BTM rejection degrades cleanly with error detail
        let failingStub = StubLoginItemController(
            isBundledApp: true,
            state: .notRegistered,
            registerError: StubLoginError.adHocNotPermitted
        )
        let failingManager = LoginItemManager(controller: failingStub)
        if case .degraded(let message) = failingManager.toggle() {
            #expect(message.contains("ad-hoc"))
        } else {
            Issue.record("Expected degraded outcome when SMAppService registration fails")
        }
    }
}
