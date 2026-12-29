import Foundation
import NavisKit
import ServiceManagement

/// Production `SMAppService.mainApp` wrapper conforming to `LoginItemServiceControlling`.
struct SMAppServiceLoginItemController: LoginItemServiceControlling, Sendable {
    var isBundledApp: Bool {
        Bundle.main.bundleURL.pathExtension.elementsEqual("app")
    }

    func currentState() -> LoginItemRegistrationState {
        switch SMAppService.mainApp.status {
        case .enabled:
            return .enabled
        case .requiresApproval:
            return .requiresApproval
        case .notRegistered:
            return .notRegistered
        case .notFound:
            return .notFound
        @unknown default:
            return .notFound
        }
    }

    func register() throws {
        try SMAppService.mainApp.register()
    }

    func unregister() throws {
        try SMAppService.mainApp.unregister()
    }

    @MainActor
    static func openSystemSettingsLoginItems() {
        SMAppService.openSystemSettingsLoginItems()
    }
}
