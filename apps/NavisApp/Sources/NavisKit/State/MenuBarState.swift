import Foundation

/// Discrete status bar indicator color category following `macos.tray.stable`
/// (only transitions on discrete daemon/session/approval state changes, never streaming token deltas).
public enum MenuBarStatusIndicator: String, Sendable, Equatable {
    /// Daemon online and session idle (green).
    case onlineIdle
    /// Daemon online and session actively running or compacting (blue).
    case running
    /// Daemon starting or waiting on a `seraph` approval decision (orange).
    case attention
    /// Daemon offline or disconnected (red).
    case offline
}

/// Pure, unit-testable snapshot backing the macOS menu bar status item and its dropdown menu.
public struct MenuBarPresentationState: Sendable, Equatable {
    public let indicator: MenuBarStatusIndicator
    public let daemonStatusTitle: String
    public let daemonStatusTooltip: String?
    public let activityStatusTitle: String
    public let toggleDaemonTitle: String
    public let canToggleDaemon: Bool
    public let canRestartDaemon: Bool
    public let canCreateSession: Bool

    public init(
        daemonStatus: DaemonConnectionStatus,
        activeSessionStatus: SessionStatus,
        pendingApprovalCount: Int
    ) {
        switch daemonStatus {
        case .online(let version, let port):
            self.daemonStatusTitle = "Daemon: Running (:\(port) · v\(version))"
            self.daemonStatusTooltip = nil
            self.toggleDaemonTitle = "Stop Daemon"
            self.canToggleDaemon = true
            self.canRestartDaemon = true
            self.canCreateSession = true

            if pendingApprovalCount > 0 || activeSessionStatus == .awaitingApproval {
                let count = max(pendingApprovalCount, 1)
                self.indicator = .attention
                self.activityStatusTitle = "Awaiting Approval (\(count))"
            } else if activeSessionStatus == .running {
                self.indicator = .running
                self.activityStatusTitle = "Running..."
            } else if activeSessionStatus == .compacting {
                self.indicator = .running
                self.activityStatusTitle = "Compacting..."
            } else {
                self.indicator = .onlineIdle
                self.activityStatusTitle = "Idle · Ready"
            }

        case .starting:
            self.indicator = .attention
            self.daemonStatusTitle = "Daemon: Starting..."
            self.daemonStatusTooltip = nil
            self.activityStatusTitle = "Connecting..."
            self.toggleDaemonTitle = "Starting Daemon..."
            self.canToggleDaemon = false
            self.canRestartDaemon = false
            self.canCreateSession = false

        case .offline(let reason):
            self.indicator = .offline
            self.daemonStatusTitle = "Daemon: Offline"
            self.daemonStatusTooltip = reason.isEmpty ? nil : reason
            self.activityStatusTitle = "Disconnected"
            self.toggleDaemonTitle = "Start Daemon"
            self.canToggleDaemon = true
            self.canRestartDaemon = true
            self.canCreateSession = false
        }
    }
}

/// Explicit shutdown semantics separating GUI-only exit from full daemon shutdown.
public enum AppTerminationPolicy: String, Sendable, Equatable {
    /// Quit macOS GUI only; detach streams and leave `navisd` running for CLI (`navis`/`nav`) and other clients.
    case quitAppOnly
    /// Gracefully stop `navisd` via `SIGTERM` before quitting the GUI.
    case quitAppAndStopDaemon
}

/// Pure launch-mode helper determining whether `Navis.app` should start hidden in the menu bar.
public enum MenuBarLaunchPolicy {
    private static let hiddenFlags: Set<String> = [
        "--background",
        "--menu-bar",
        "--menu-bar-only",
    ]

    public static func shouldStartHiddenInMenuBar(
        arguments: [String],
        launchedAsLoginItem: Bool
    ) -> Bool {
        if launchedAsLoginItem {
            return true
        }
        return arguments.contains(where: { hiddenFlags.contains($0) })
    }
}

/// Normalized mirror of `SMAppService.Status` so login-item transitions can be tested without ServiceManagement.
public enum LoginItemRegistrationState: String, Sendable, Equatable {
    case enabled
    case requiresApproval
    case notRegistered
    case notFound
}

/// Result of toggling "Launch in Menu Bar at Login".
public enum LoginItemToggleOutcome: Sendable, Equatable {
    case enabled
    case disabled
    case requiresSystemSettingsApproval(message: String)
    case degraded(message: String)
}

/// Protocol abstraction over `SMAppService.mainApp` for deterministic unit testing.
public protocol LoginItemServiceControlling: Sendable {
    var isBundledApp: Bool { get }
    func currentState() -> LoginItemRegistrationState
    func register() throws
    func unregister() throws
}

/// Coordinates login-item registration with graceful degradation for unbundled (`swift run`)
/// or ad-hoc signed `.app` bundles.
public struct LoginItemManager: Sendable {
    private let controller: any LoginItemServiceControlling

    public init(controller: any LoginItemServiceControlling) {
        self.controller = controller
    }

    public func currentState() -> LoginItemRegistrationState {
        guard controller.isBundledApp else {
            return .notFound
        }
        return controller.currentState()
    }

    public func toggle() -> LoginItemToggleOutcome {
        guard controller.isBundledApp else {
            return .degraded(
                message: "Launch at Login requires running the bundled Navis.app (for example, built via bundle-app.sh or placed in /Applications)."
            )
        }

        let state = controller.currentState()
        switch state {
        case .enabled, .requiresApproval:
            do {
                try controller.unregister()
                return .disabled
            } catch {
                return .degraded(
                    message: "Could not disable Launch in Menu Bar at Login: \(error.localizedDescription)"
                )
            }

        case .notRegistered, .notFound:
            do {
                try controller.register()
                let updated = controller.currentState()
                switch updated {
                case .enabled:
                    return .enabled
                case .requiresApproval:
                    return .requiresSystemSettingsApproval(
                        message: "Navis has been registered as a Login Item, but macOS requires approval in System Settings -> General -> Login Items."
                    )
                case .notRegistered, .notFound:
                    return .degraded(
                        message: "macOS did not activate Launch at Login for this bundle. Ad-hoc signed or temporary builds may require moving Navis.app to /Applications or approving it in System Settings -> Login Items."
                    )
                }
            } catch {
                return .degraded(
                    message: "Could not enable Launch in Menu Bar at Login (\(error.localizedDescription)). Ad-hoc signed or unapproved .app bundles may require moving Navis.app to /Applications or signing with a Developer ID."
                )
            }
        }
    }
}
