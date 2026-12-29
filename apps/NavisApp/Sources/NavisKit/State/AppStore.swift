import Foundation
import Observation

/// Daemon connectivity status displayed in the sidebar footer.
public enum DaemonConnectionStatus: Sendable, Equatable {
    case starting
    case online(version: String, port: Int)
    case offline(String)

    public var label: String {
        switch self {
        case .starting: return "Starting..."
        case .online: return "Online"
        case .offline: return "Offline"
        }
    }

    public var isOnline: Bool {
        if case .online = self { return true }
        return false
    }
}

/// Settings inspector tabs.
public enum SettingsTab: String, CaseIterable, Sendable, Hashable, Identifiable {
    case providers
    case skills
    case mcp

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .providers: return "Providers"
        case .skills: return "Skills (tank)"
        case .mcp: return "MCP (keymaker)"
        }
    }
}

/// Root `@MainActor @Observable` store driving the `Navis.app` SwiftUI interface.
@MainActor
@Observable
public final class AppStore {
    // MARK: - Connection & Daemon
    public var daemonStatus: DaemonConnectionStatus = .starting
    public var health: HealthResponse?
    public var daemonInfo: DaemonInfo?

    // MARK: - Workspace Folder Scope
    /// Optional workspace filter for sidebar list and default folder for `+ New`.
    /// Existing sessions retain their immutable `workspacePath`.
    public var selectedWorkspaceFilter: String?
    public var recentWorkspaces: [String] = []

    // MARK: - Sessions & Active Transcript
    public var sessions: [SessionSummary] = []
    public var selectedSessionId: String?
    public var activeSession: SessionDetailResponse?
    public var transcriptItems: [TranscriptItem] = []
    public var liveStream: LiveStreamingState = LiveStreamingState()
    public var pendingApprovals: [PendingApproval] = []
    public var activeSessionStatus: SessionStatus = .idle
    public var activeContextUsage: ContextUsage = ContextUsage()

    // MARK: - Subagents (on-demand child transcripts)
    public var subagentStates: [String: SubagentTranscriptState] = [:]

    // MARK: - Extensions & Config
    public var skills: [SkillSummary] = []
    public var selectedSkillDetail: SkillDetail?
    public var mcpServers: [MCPServerStatus] = []
    public var config: NavisConfig = NavisConfig()
    public var secrets: [SecretStatus] = []
    public let providerSettingsDraft: ProviderSettingsDraft = ProviderSettingsDraft()

    // MARK: - UI Navigation & Transient Feedback
    public var composerText: String = ""
    public var isSendingMessage: Bool = false
    public var isCompacting: Bool = false
    public var isSettingsPresented: Bool = false
    public var selectedSettingsTab: SettingsTab = .providers
    public var errorMessage: String?

    // MARK: - Private Runtime Handles
    private var client: (any NavisDaemonAPI)?
    private let daemonManager: DaemonProcessManager?
    private let userDefaults: UserDefaults
    private let clientFactory: @Sendable (DaemonInfo) throws -> any NavisDaemonAPI
    private let streamReconnectBaseDelayNanoseconds: UInt64
    private let focusRefreshMinInterval: TimeInterval
    private var activeStreamTask: Task<Void, Never>?
    private var childStreamTasks: [String: (token: UUID, task: Task<Void, Never>)] = [:]
    private var childLoadGenerations: [String: UInt64] = [:]
    private var lastSeenSeq: Int = 0
    private var sessionLoadGeneration: UInt64 = 0
    private var workspaceFilterGeneration: UInt64 = 0
    private var completedActiveCycleCount: UInt64 = 0
    private var isBootstrapped: Bool = false
    private var isDaemonTransitionInFlight: Bool = false
    private var isUnauthorizedRecoveryInFlight: Bool = false
    private var isFocusRefreshInFlight: Bool = false
    private var lastFocusRefreshDate: Date?

    private static let recentWorkspacesKey = "navis.recentWorkspaces"
    private static let selectedWorkspaceKey = "navis.selectedWorkspaceFilter"

    public init(
        client: (any NavisDaemonAPI)? = nil,
        daemonManager: DaemonProcessManager? = DaemonProcessManager(),
        userDefaults: UserDefaults = .standard,
        clientFactory: (@Sendable (DaemonInfo) throws -> any NavisDaemonAPI)? = nil,
        streamReconnectBaseDelayNanoseconds: UInt64 = 500_000_000,
        focusRefreshMinInterval: TimeInterval = 1.0
    ) {
        self.client = client
        self.daemonManager = daemonManager
        self.userDefaults = userDefaults
        self.clientFactory = clientFactory ?? { try NavisDaemonClient(daemonInfo: $0) }
        self.streamReconnectBaseDelayNanoseconds = streamReconnectBaseDelayNanoseconds
        self.focusRefreshMinInterval = max(0, focusRefreshMinInterval)

        self.recentWorkspaces = userDefaults.stringArray(forKey: Self.recentWorkspacesKey) ?? []
        self.selectedWorkspaceFilter = userDefaults.string(forKey: Self.selectedWorkspaceKey)
    }

    private func nextSessionGeneration() -> UInt64 {
        sessionLoadGeneration &+= 1
        return sessionLoadGeneration
    }

    private func nextWorkspaceFilterGeneration() -> UInt64 {
        workspaceFilterGeneration &+= 1
        return workspaceFilterGeneration
    }

    private func nextChildLoadGeneration(for childSessionId: String) -> UInt64 {
        let next = childLoadGenerations[childSessionId, default: 0] &+ 1
        childLoadGenerations[childSessionId] = next
        return next
    }

    // MARK: - Derived Properties

    /// Default workspace folder used when creating a `+ New` session.
    public var defaultWorkspaceForNewSession: String {
        if let filter = selectedWorkspaceFilter, !filter.isEmpty {
            return filter
        }
        if let activePath = activeSession?.meta.workspacePath, !activePath.isEmpty {
            return activePath
        }
        if let first = recentWorkspaces.first, !first.isEmpty {
            return first
        }
        return FileManager.default.homeDirectoryForCurrentUser.path
    }

    /// Whether the active session is currently awaiting `seraph` approval.
    public var isAwaitingApproval: Bool {
        activeSessionStatus == .awaitingApproval || !pendingApprovals.isEmpty
    }

    /// Whether the active session is currently compacting context (from either daemon SSE or local RPC).
    public var isActiveSessionCompacting: Bool {
        activeSessionStatus == .compacting || isCompacting
    }

    /// Composer locks while awaiting `seraph` approval or compacting context to avoid `409 Conflict` races.
    public var isComposerLocked: Bool {
        isAwaitingApproval || isActiveSessionCompacting
    }

    /// Message submission mode: `steer` strictly while running, `followup` otherwise (never `steer` during compaction).
    public var composerMode: MessageMode {
        activeSessionStatus == .running ? .steer : .followup
    }

    /// Whether the active session can currently be cancelled (including `.compacting`).
    public var canCancelActiveTurn: Bool {
        activeSessionStatus == .running
            || activeSessionStatus == .awaitingApproval
            || activeSessionStatus == .compacting
    }

    /// Whether manual context compaction can currently be triggered.
    public var canCompactActiveSession: Bool {
        daemonStatus.isOnline
            && activeSession != nil
            && activeSessionStatus == .idle
            && !isCompacting
    }

    /// Count of enabled skills shown in the sidebar Extensions section.
    public var enabledSkillsCount: Int {
        skills.filter(\.enabled).count
    }

    /// Count of connected MCP servers shown in the sidebar Extensions section.
    public var connectedMCPCount: Int {
        mcpServers.filter { $0.status == .connected }.count
    }

    /// The first pending approval shown in the sticky `seraph` banner above the composer.
    public var currentPendingApproval: PendingApproval? {
        pendingApprovals.first
    }

    /// Current active session's per-session `autoApprove` flag.
    public var activeAutoApprove: Bool {
        activeSession?.meta.autoApprove ?? false
    }

    /// Discrete status bar snapshot strictly ignoring high-frequency streaming buffers (`macos.tray.stable`).
    public var menuBarState: MenuBarPresentationState {
        MenuBarPresentationState(
            daemonStatus: daemonStatus,
            activeSessionStatus: activeSessionStatus,
            pendingApprovalCount: pendingApprovals.count
        )
    }

    /// Ensures `$NAVIS_HOME/logs/navisd.log` exists and returns its URL for opening in Console/Finder.
    public func ensureDaemonLogFileURL() async throws -> URL {
        if let daemonManager {
            return try await daemonManager.ensureDaemonLogFileExists()
        }
        let defaultHome = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".navis", isDirectory: true)
        let logDir = defaultHome.appendingPathComponent("logs", isDirectory: true)
        let fm = FileManager.default
        try fm.createDirectory(
            at: defaultHome,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        try fm.createDirectory(
            at: logDir,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        let logFile = logDir.appendingPathComponent("navisd.log", isDirectory: false)
        if !fm.fileExists(atPath: logFile.path) {
            fm.createFile(atPath: logFile.path, contents: nil, attributes: [.posixPermissions: 0o600])
        }
        return logFile
    }

    /// Display label for the currently selected model (either active session's or default config).
    public var currentModelSelection: (providerId: String, modelId: String)? {
        if let meta = activeSession?.meta {
            return (meta.providerId, meta.model)
        }
        let resolved = resolveDefaultProviderAndModel()
        if let providerId = resolved.providerId, let modelId = resolved.modelId {
            return (providerId, modelId)
        }
        return nil
    }

    /// Resolves default `(providerId, modelId)` from `config`, keeping fallback model aligned with the selected provider.
    private func resolveDefaultProviderAndModel() -> (providerId: String?, modelId: String?) {
        let selectedProvider: ProviderProfile?
        if let defaultProviderId = config.defaultProviderId, !defaultProviderId.isEmpty {
            selectedProvider = config.providers.first(where: { $0.id == defaultProviderId })
        } else {
            selectedProvider = config.providers.first
        }

        let resolvedProviderId = config.defaultProviderId ?? selectedProvider?.id
        let resolvedModelId: String?
        if let defaultModelId = config.defaultModelId, !defaultModelId.isEmpty {
            if let selectedProvider {
                if selectedProvider.models.contains(where: { $0.id == defaultModelId }) || selectedProvider.models.isEmpty {
                    resolvedModelId = defaultModelId
                } else {
                    resolvedModelId = selectedProvider.models.first?.id
                }
            } else {
                resolvedModelId = defaultModelId
            }
        } else {
            resolvedModelId = selectedProvider?.models.first?.id
        }
        return (resolvedProviderId, resolvedModelId)
    }

    // MARK: - Bootstrap & Daemon Lifecycle

    public func bootstrapIfNeeded() async {
        guard !isBootstrapped else { return }
        isBootstrapped = true
        await connectToDaemon()
    }

    public func connectToDaemon() async {
        errorMessage = nil
        daemonStatus = .starting
        cancelActiveStream()
        cancelAllChildStreams()

        do {
            if let daemonManager {
                let (info, healthResponse) = try await daemonManager.ensureDaemonRunning()
                let previousInfo = self.daemonInfo
                let shouldRebuildClient = self.client == nil
                    || previousInfo?.resolvedHost != info.resolvedHost
                    || previousInfo?.port != info.port
                    || previousInfo?.token != info.token
                if shouldRebuildClient {
                    self.client = try clientFactory(info)
                }
                self.daemonInfo = info
                self.health = healthResponse
                self.daemonStatus = .online(version: healthResponse.version, port: healthResponse.port)
            } else if let client {
                let healthResponse = try await client.health()
                self.health = healthResponse
                self.daemonStatus = .online(version: healthResponse.version, port: healthResponse.port)
            } else {
                daemonStatus = .offline("Daemon manager unavailable")
                return
            }

            await refreshAll()
        } catch {
            daemonStatus = .offline(error.localizedDescription)
            errorMessage = error.localizedDescription
        }
    }

    public func refreshAll() async {
        guard let client else { return }
        let filterGeneration = workspaceFilterGeneration
        let workspaceFilter = selectedWorkspaceFilter
        let skillsWorkspace = activeSession?.meta.workspacePath ?? workspaceFilter
        do {
            async let cfgTask = client.getConfig()
            async let sessionsTask = client.listSessions(workspacePath: workspaceFilter)
            async let skillsTask = client.listSkills(workspacePath: skillsWorkspace)
            async let mcpTask = client.listMCPServers()

            let (cfgResp, sessionsList, skillsList, mcpList) = try await (cfgTask, sessionsTask, skillsTask, mcpTask)
            self.config = cfgResp.config
            self.secrets = cfgResp.secrets
            self.mcpServers = mcpList
            self.providerSettingsDraft.syncFromConfig(cfgResp.config)

            guard workspaceFilterGeneration == filterGeneration,
                  selectedWorkspaceFilter == workspaceFilter
            else { return }

            self.sessions = sessionsList
            self.skills = skillsList

            // Seed recent workspaces from existing sessions.
            for summary in sessionsList {
                recordRecentWorkspace(summary.meta.workspacePath)
            }

            if let currentId = selectedSessionId,
               sessionsList.contains(where: { $0.id == currentId })
            {
                await loadSession(id: currentId)
            } else if let first = sessionsList.first {
                await selectSession(id: first.id)
            } else {
                clearActiveSession()
            }
        } catch {
            if await handleUnauthorizedIfNeeded(error) {
                return
            }
            errorMessage = error.localizedDescription
        }
    }

    /// Lightweight refresh invoked when the macOS app window regains focus so sessions created,
    /// renamed, or deleted via CLI (`navis`/`nav`) appear automatically without interrupting streaming.
    public func handleWindowFocusRefresh(force: Bool = false) async {
        guard daemonStatus.isOnline,
              !isDaemonTransitionInFlight,
              !isUnauthorizedRecoveryInFlight,
              !isFocusRefreshInFlight
        else { return }

        if !force,
           focusRefreshMinInterval > 0,
           let lastDate = lastFocusRefreshDate,
           Date().timeIntervalSince(lastDate) < focusRefreshMinInterval
        {
            return
        }

        guard let client else { return }
        isFocusRefreshInFlight = true
        lastFocusRefreshDate = Date()
        defer { isFocusRefreshInFlight = false }

        let filterGeneration = workspaceFilterGeneration
        let expectedFilter = selectedWorkspaceFilter

        do {
            let list = try await client.listSessions(workspacePath: expectedFilter)
            guard workspaceFilterGeneration == filterGeneration,
                  selectedWorkspaceFilter == expectedFilter
            else { return }

            var mergedList = list
            if let activeId = activeSession?.meta.id,
               activeSessionStatus != .idle,
               let idx = mergedList.firstIndex(where: { $0.id == activeId })
            {
                // Preserve live streaming status for the actively streaming session.
                mergedList[idx].status = activeSessionStatus
            }

            self.sessions = mergedList
            for summary in mergedList {
                recordRecentWorkspace(summary.meta.workspacePath)
            }

            if let activeId = selectedSessionId {
                if let matched = mergedList.first(where: { $0.id == activeId }) {
                    // Pick up CLI metadata edits (title/model/autoApprove) on an idle session without disrupting streams.
                    if activeSession?.meta.id == activeId,
                       activeSessionStatus == .idle,
                       liveStream.isEmpty,
                       matched.updatedAt != activeSession?.meta.updatedAt
                    {
                        if var detail = activeSession {
                            detail.meta = matched.meta
                            detail.contextUsage = matched.contextUsage
                            activeSession = detail
                            activeContextUsage = matched.contextUsage
                        }
                    }
                } else {
                    await handleDeletedActiveSession(id: activeId)
                }
            } else if let first = mergedList.first {
                await selectSession(id: first.id)
            }
        } catch {
            if await handleUnauthorizedIfNeeded(error) {
                return
            }
            // Window-focus background refresh stays silent on transient errors unless 401 triggered recovery.
        }
    }

    /// Starts or reconnects to the local `navisd` daemon.
    public func startDaemon() async {
        guard !isDaemonTransitionInFlight else { return }
        await connectToDaemon()
    }

    /// Gracefully stops the local `navisd` daemon and detaches active streams without setting an error state.
    @discardableResult
    public func stopDaemon() async -> Bool {
        guard !isDaemonTransitionInFlight else { return false }
        isDaemonTransitionInFlight = true
        defer { isDaemonTransitionInFlight = false }

        errorMessage = nil
        cancelActiveStream()
        cancelAllChildStreams()

        do {
            if let daemonManager {
                try await daemonManager.stopDaemon()
            }
            self.client = nil
            self.health = nil
            self.daemonInfo = nil
            self.activeSessionStatus = .idle
            self.pendingApprovals = []
            self.liveStream.reset()
            self.daemonStatus = .offline("Daemon stopped")
            return true
        } catch {
            self.errorMessage = error.localizedDescription
            return false
        }
    }

    /// Stops any running local `navisd` instance and launches a fresh one, rebuilding the client token.
    public func restartDaemon() async {
        guard !isDaemonTransitionInFlight else { return }
        isDaemonTransitionInFlight = true

        errorMessage = nil
        daemonStatus = .starting
        cancelActiveStream()
        cancelAllChildStreams()

        do {
            if let daemonManager {
                try await daemonManager.stopDaemon()
            }
            self.client = nil
            self.health = nil
            self.daemonInfo = nil
            self.activeSessionStatus = .idle
            self.pendingApprovals = []
            self.liveStream.reset()
            isDaemonTransitionInFlight = false
            await connectToDaemon()
        } catch {
            isDaemonTransitionInFlight = false
            daemonStatus = .offline(error.localizedDescription)
            errorMessage = error.localizedDescription
        }
    }

    /// Silently probes live daemon health (e.g. when opening the menu bar) without flashing `.starting`.
    public func refreshDaemonHealth() async {
        guard !isDaemonTransitionInFlight, daemonStatus != .starting else { return }

        if let daemonManager {
            if let (info, healthResponse) = await daemonManager.probeCurrentDaemon() {
                let wasOffline = !daemonStatus.isOnline
                let previousInfo = self.daemonInfo
                let shouldRebuildClient = self.client == nil
                    || previousInfo?.resolvedHost != info.resolvedHost
                    || previousInfo?.port != info.port
                    || previousInfo?.token != info.token
                if shouldRebuildClient {
                    do {
                        self.client = try clientFactory(info)
                    } catch {
                        self.daemonStatus = .offline(error.localizedDescription)
                        return
                    }
                }
                self.daemonInfo = info
                self.health = healthResponse
                self.daemonStatus = .online(version: healthResponse.version, port: healthResponse.port)
                if wasOffline {
                    await refreshAll()
                }
            } else if daemonStatus.isOnline {
                cancelActiveStream()
                cancelAllChildStreams()
                self.client = nil
                self.health = nil
                self.daemonInfo = nil
                self.activeSessionStatus = .idle
                self.pendingApprovals = []
                self.liveStream.reset()
                self.daemonStatus = .offline("Daemon disconnected")
            }
        } else if let client {
            if let healthResponse = try? await client.health(timeout: 1.5) {
                self.health = healthResponse
                self.daemonStatus = .online(version: healthResponse.version, port: healthResponse.port)
            } else if daemonStatus.isOnline {
                cancelActiveStream()
                cancelAllChildStreams()
                self.health = nil
                self.activeSessionStatus = .idle
                self.pendingApprovals = []
                self.liveStream.reset()
                self.daemonStatus = .offline("Daemon disconnected")
            }
        }
    }

    /// Called on app termination with an explicit policy:
    /// - `.quitAppOnly`: detaches GUI streams and leaves `navisd` running in the background for CLI and other clients.
    /// - `.quitAppAndStopDaemon`: detaches GUI streams and gracefully stops `navisd` via `SIGTERM`.
    public func handleApplicationWillTerminate(policy: AppTerminationPolicy = .quitAppOnly) async {
        cancelActiveStream()
        cancelAllChildStreams()

        switch policy {
        case .quitAppOnly:
            return
        case .quitAppAndStopDaemon:
            if let daemonManager {
                try? await daemonManager.stopDaemon()
            }
            self.client = nil
            self.health = nil
            self.daemonInfo = nil
            self.daemonStatus = .offline("Daemon stopped")
        }
    }

    // MARK: - Workspace Folder Filter

    public func setWorkspaceFilter(_ path: String?) async {
        let normalized = path?.trimmingCharacters(in: .whitespacesAndNewlines)
        selectedWorkspaceFilter = (normalized?.isEmpty == false) ? normalized : nil
        let filterGeneration = nextWorkspaceFilterGeneration()

        if let selectedWorkspaceFilter {
            recordRecentWorkspace(selectedWorkspaceFilter)
            userDefaults.set(selectedWorkspaceFilter, forKey: Self.selectedWorkspaceKey)
        } else {
            userDefaults.removeObject(forKey: Self.selectedWorkspaceKey)
        }

        await refreshSessions(filterGeneration: filterGeneration)
        await refreshSkills(
            forSessionId: selectedSessionId,
            generation: sessionLoadGeneration,
            filterGeneration: filterGeneration
        )
    }

    public func recordRecentWorkspace(_ path: String) {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        var updated = recentWorkspaces.filter { $0 != trimmed }
        updated.insert(trimmed, at: 0)
        if updated.count > 12 {
            updated = Array(updated.prefix(12))
        }
        recentWorkspaces = updated
        userDefaults.set(updated, forKey: Self.recentWorkspacesKey)
    }

    // MARK: - Session Management

    public func refreshSessions() async {
        await refreshSessions(filterGeneration: workspaceFilterGeneration)
    }

    private func refreshSessions(filterGeneration: UInt64) async {
        guard let client else { return }
        let expectedFilter = selectedWorkspaceFilter
        do {
            let list = try await client.listSessions(workspacePath: expectedFilter)
            guard workspaceFilterGeneration == filterGeneration,
                  selectedWorkspaceFilter == expectedFilter
            else { return }

            self.sessions = list
            if let activeId = selectedSessionId,
               !list.contains(where: { $0.id == activeId })
            {
                if let first = list.first {
                    await selectSession(id: first.id)
                } else {
                    clearActiveSession()
                }
            }
        } catch {
            if await handleUnauthorizedIfNeeded(error) {
                return
            }
            if workspaceFilterGeneration == filterGeneration, selectedWorkspaceFilter == expectedFilter {
                errorMessage = error.localizedDescription
            }
        }
    }

    public func createNewSession(workspacePath: String? = nil, title: String? = nil) async {
        guard let client else { return }
        let targetWorkspace = workspacePath ?? defaultWorkspaceForNewSession
        recordRecentWorkspace(targetWorkspace)

        let defaults = resolveDefaultProviderAndModel()
        let generationBefore = sessionLoadGeneration
        let previousSelectedId = selectedSessionId

        let req = CreateSessionRequest(
            workspacePath: targetWorkspace,
            title: title,
            providerId: defaults.providerId,
            model: defaults.modelId,
            autoApprove: config.defaultAutoApprove
        )
        do {
            let detail = try await client.createSession(req)
            let summary = SessionSummary(
                meta: detail.meta,
                status: detail.status,
                contextUsage: detail.contextUsage
            )
            sessions.removeAll { $0.id == summary.id }
            sessions.insert(summary, at: 0)

            // Only switch active session if the user did not select another session while createSession was in-flight.
            guard sessionLoadGeneration == generationBefore, selectedSessionId == previousSelectedId else {
                return
            }
            let generation = nextSessionGeneration()
            cancelActiveStream()
            cancelAllChildStreams()
            subagentStates.removeAll()
            childLoadGenerations.removeAll()
            selectedSessionId = detail.meta.id
            applyLoadedSessionDetail(detail)
            startStream(for: detail.meta.id, generation: generation, afterSeq: lastSeenSeq)
            await refreshSkills(
                forSessionId: detail.meta.id,
                generation: generation,
                filterGeneration: workspaceFilterGeneration
            )
        } catch {
            if await handleUnauthorizedIfNeeded(error) {
                return
            }
            errorMessage = error.localizedDescription
        }
    }

    public func selectSession(id: String) async {
        guard selectedSessionId != id || activeSession?.meta.id != id else { return }
        selectedSessionId = id
        await loadSession(id: id)
    }

    public func loadSession(id: String) async {
        guard let client else { return }
        selectedSessionId = id
        let generation = nextSessionGeneration()
        let filterGeneration = workspaceFilterGeneration
        cancelActiveStream()
        cancelAllChildStreams()
        subagentStates.removeAll()
        childLoadGenerations.removeAll()
        liveStream.reset()

        do {
            let detail = try await client.getSession(id: id)
            guard sessionLoadGeneration == generation, selectedSessionId == id else { return }
            applyLoadedSessionDetail(detail)
            startStream(for: id, generation: generation, afterSeq: lastSeenSeq)
            await refreshSkills(forSessionId: id, generation: generation, filterGeneration: filterGeneration)
        } catch {
            if await handleUnauthorizedIfNeeded(error) {
                return
            }
            guard sessionLoadGeneration == generation, selectedSessionId == id else { return }
            errorMessage = error.localizedDescription
        }
    }

    public func deleteSession(id: String) async {
        guard let client else { return }
        let isDeletingActive = selectedSessionId == id || activeSession?.meta.id == id
        if isDeletingActive {
            // Cancel active SSE stream BEFORE issuing DELETE so the closing stream cannot
            // race with deletion and flash a transient 404 error banner.
            _ = nextSessionGeneration()
            cancelActiveStream()
            cancelAllChildStreams()
        }
        do {
            try await client.deleteSession(id: id)
            sessions.removeAll { $0.id == id }
            if isDeletingActive {
                if let next = sessions.first {
                    await selectSession(id: next.id)
                } else {
                    clearActiveSession()
                }
            }
        } catch {
            if await handleUnauthorizedIfNeeded(error) {
                return
            }
            if isDeletingActive, selectedSessionId == id, activeSession?.meta.id == id {
                let generation = nextSessionGeneration()
                startStream(for: id, generation: generation, afterSeq: lastSeenSeq)
            }
            errorMessage = error.localizedDescription
        }
    }

    public func switchModel(providerId: String, modelId: String) async {
        guard let client else { return }
        if let activeId = activeSession?.meta.id {
            let generation = sessionLoadGeneration
            do {
                let updated = try await client.patchSession(
                    id: activeId,
                    PatchSessionRequest(providerId: providerId, model: modelId)
                )
                guard sessionLoadGeneration == generation,
                      selectedSessionId == activeId,
                      activeSession?.meta.id == activeId
                else {
                    updateBackgroundSessionMetadata(from: updated)
                    return
                }
                mergePatchedSessionDetail(updated)
            } catch {
                if await handleUnauthorizedIfNeeded(error) {
                    return
                }
                if sessionLoadGeneration == generation, selectedSessionId == activeId {
                    errorMessage = error.localizedDescription
                }
            }
        } else {
            await updateDefaultModel(providerId: providerId, modelId: modelId)
        }
    }

    public func toggleActiveAutoApprove(_ enabled: Bool) async {
        guard let client, let activeId = activeSession?.meta.id else { return }
        let generation = sessionLoadGeneration
        do {
            let updated = try await client.patchSession(
                id: activeId,
                PatchSessionRequest(autoApprove: enabled)
            )
            guard sessionLoadGeneration == generation,
                  selectedSessionId == activeId,
                  activeSession?.meta.id == activeId
            else {
                updateBackgroundSessionMetadata(from: updated)
                return
            }
            mergePatchedSessionDetail(updated)
        } catch {
            if await handleUnauthorizedIfNeeded(error) {
                return
            }
            if sessionLoadGeneration == generation, selectedSessionId == activeId {
                errorMessage = error.localizedDescription
            }
        }
    }

    // MARK: - Messaging, Cancel, Compact & Approval

    public func sendComposerMessage() async {
        let text = composerText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !isComposerLocked, !isSendingMessage else { return }

        // Guard re-entrancy BEFORE `createNewSession()` so rapid double ⌘↩ on an empty
        // workspace cannot spawn two sessions or double-send the same prompt.
        isSendingMessage = true
        defer { isSendingMessage = false }

        if activeSession == nil {
            await createNewSession()
        }
        guard let client, let sessionId = activeSession?.meta.id, !isComposerLocked else { return }

        let generation = sessionLoadGeneration
        let mode = composerMode
        let seqBeforeSend = lastSeenSeq
        let activeCycleBeforeSend = completedActiveCycleCount
        let previousText = composerText
        composerText = ""
        errorMessage = nil

        do {
            let response = try await client.postMessage(sessionId: sessionId, text: text, mode: mode)
            guard sessionLoadGeneration == generation,
                  selectedSessionId == sessionId,
                  activeSession?.meta.id == sessionId
            else { return }

            let currentEvents = activeSession?.events ?? []
            let turnAlreadyTerminated: Bool
            if let turnId = response.turnId, !turnId.isEmpty {
                turnAlreadyTerminated = Self.hasTerminalEvent(forTurnId: turnId, in: currentEvents)
                    || completedActiveCycleCount > activeCycleBeforeSend
            } else {
                let sawNewTerminalEvent = currentEvents.contains { event in
                    guard event.seq > seqBeforeSend else { return false }
                    return Self.isTerminalTurnEvent(event)
                }
                turnAlreadyTerminated = sawNewTerminalEvent
                    || completedActiveCycleCount > activeCycleBeforeSend
            }

            if mode == .followup, activeSessionStatus == .idle, !turnAlreadyTerminated {
                activeSessionStatus = .running
                if var detail = activeSession {
                    detail.status = .running
                    activeSession = detail
                }
                syncPendingApprovalsToSummary()
            }
        } catch {
            if sessionLoadGeneration == generation,
               selectedSessionId == sessionId,
               composerText.isEmpty
            {
                composerText = previousText
            }
            if await handleUnauthorizedIfNeeded(error) {
                return
            }
            errorMessage = error.localizedDescription
        }
    }

    public func cancelActiveSession() async {
        guard let client, let sessionId = activeSession?.meta.id else { return }
        do {
            try await client.cancelSession(id: sessionId)
        } catch {
            if await handleUnauthorizedIfNeeded(error) {
                return
            }
            errorMessage = error.localizedDescription
        }
    }

    public func compactActiveSession() async {
        guard canCompactActiveSession, let client, let sessionId = activeSession?.meta.id else { return }
        let generation = sessionLoadGeneration
        isCompacting = true
        errorMessage = nil
        defer { isCompacting = false }

        do {
            let response = try await client.compactSession(id: sessionId)
            if let idx = sessions.firstIndex(where: { $0.id == sessionId }) {
                sessions[idx].contextUsage = response.contextUsage
            }
            guard sessionLoadGeneration == generation,
                  selectedSessionId == sessionId,
                  activeSession?.meta.id == sessionId
            else { return }

            activeContextUsage = response.contextUsage
            if let compactEvent = response.event {
                applyDurableEvent(compactEvent)
            }
            if var detail = activeSession {
                detail.contextUsage = response.contextUsage
                activeSession = detail
                updateSessionSummary(from: detail)
            }
        } catch {
            if await handleUnauthorizedIfNeeded(error) {
                return
            }
            if sessionLoadGeneration == generation, selectedSessionId == sessionId {
                errorMessage = error.localizedDescription
            }
        }
    }

    public func resolveApproval(
        _ approval: PendingApproval,
        decision: ApprovalDecision,
        note: String? = nil
    ) async {
        // Enforce exact parity with `ApprovalGate` and CLI: `allow_session` requires `!nonBypassable` and a non-empty `sessionGrantLabel`.
        if decision == .allowSession && !approval.allowsSessionGrant {
            if approval.isNonBypassable {
                errorMessage = "Session-wide approval is disabled for boundary escape or protected path actions."
            } else {
                errorMessage = "Session-wide approval is unavailable for this command; use Allow Once instead."
            }
            return
        }

        guard let client, let sessionId = activeSession?.meta.id else { return }
        let generation = sessionLoadGeneration
        errorMessage = nil
        do {
            try await client.resolveApproval(
                sessionId: sessionId,
                approvalId: approval.approvalId,
                decision: decision,
                note: note
            )
            guard sessionLoadGeneration == generation,
                  selectedSessionId == sessionId,
                  activeSession?.meta.id == sessionId
            else { return }
            pendingApprovals.removeAll { $0.approvalId == approval.approvalId }
            if pendingApprovals.isEmpty && activeSessionStatus == .awaitingApproval {
                activeSessionStatus = .running
            }
            syncPendingApprovalsToSummary()
        } catch NavisClientError.httpError(statusCode: 404, _, _) {
            // Stale approval (e.g. turn was cancelled or resolved by another client): unlock & resync.
            guard sessionLoadGeneration == generation,
                  selectedSessionId == sessionId,
                  activeSession?.meta.id == sessionId
            else { return }
            pendingApprovals.removeAll { $0.approvalId == approval.approvalId }
            if pendingApprovals.isEmpty && activeSessionStatus == .awaitingApproval {
                activeSessionStatus = .idle
            }
            syncPendingApprovalsToSummary()
            await loadSession(id: sessionId)
        } catch {
            if await handleUnauthorizedIfNeeded(error) {
                return
            }
            if sessionLoadGeneration == generation, selectedSessionId == sessionId {
                errorMessage = error.localizedDescription
            }
        }
    }

    // MARK: - Subagent On-Demand Transcript Expansion

    public func toggleSubagentExpanded(childSessionId: String) async {
        var state = subagentStates[childSessionId] ?? SubagentTranscriptState(childSessionId: childSessionId)
        state.isExpanded.toggle()
        if !state.isExpanded {
            // Invalidate any in-flight getSession / SSE stream for this child on collapse.
            _ = nextChildLoadGeneration(for: childSessionId)
            childStreamTasks[childSessionId]?.task.cancel()
            childStreamTasks[childSessionId] = nil
            state.isLoading = false
        }
        subagentStates[childSessionId] = state

        if state.isExpanded {
            await loadChildSessionTranscript(childSessionId: childSessionId)
        }
    }

    public func loadChildSessionTranscript(childSessionId: String) async {
        guard let client else { return }
        let parentSessionId = selectedSessionId
        let generation = sessionLoadGeneration
        let childGeneration = nextChildLoadGeneration(for: childSessionId)

        var state = subagentStates[childSessionId] ?? SubagentTranscriptState(childSessionId: childSessionId)
        state.isLoading = true
        state.errorMessage = nil
        subagentStates[childSessionId] = state

        do {
            let detail = try await client.getSession(id: childSessionId)
            guard sessionLoadGeneration == generation,
                  selectedSessionId == parentSessionId,
                  childLoadGenerations[childSessionId] == childGeneration
            else { return }

            var loaded = subagentStates[childSessionId] ?? SubagentTranscriptState(childSessionId: childSessionId)
            loaded.isLoading = false
            loaded.status = detail.status
            loaded.events = detail.events
            loaded.items = TranscriptBuilder.build(from: detail.events)
            loaded.errorMessage = nil
            subagentStates[childSessionId] = loaded

            if detail.status != .idle, loaded.isExpanded {
                let childLastSeq = detail.events.map(\.seq).max() ?? 0
                startChildStream(
                    childSessionId: childSessionId,
                    generation: generation,
                    childGeneration: childGeneration,
                    afterSeq: childLastSeq
                )
            }
        } catch {
            if await handleUnauthorizedIfNeeded(error) {
                return
            }
            guard sessionLoadGeneration == generation,
                  selectedSessionId == parentSessionId,
                  childLoadGenerations[childSessionId] == childGeneration
            else { return }
            var failed = subagentStates[childSessionId] ?? SubagentTranscriptState(childSessionId: childSessionId)
            failed.isLoading = false
            failed.errorMessage = error.localizedDescription
            subagentStates[childSessionId] = failed
        }
    }

    // MARK: - Skills (`tank`)

    public func refreshSkills() async {
        await refreshSkills(
            forSessionId: selectedSessionId,
            generation: sessionLoadGeneration,
            filterGeneration: workspaceFilterGeneration
        )
    }

    private func refreshSkills(
        forSessionId expectedSessionId: String?,
        generation: UInt64,
        filterGeneration: UInt64
    ) async {
        guard let client else { return }
        let workspace = activeSession?.meta.workspacePath ?? selectedWorkspaceFilter
        do {
            let loadedSkills = try await client.listSkills(workspacePath: workspace)
            guard sessionLoadGeneration == generation,
                  selectedSessionId == expectedSessionId,
                  workspaceFilterGeneration == filterGeneration
            else { return }
            skills = loadedSkills
        } catch {
            if await handleUnauthorizedIfNeeded(error) {
                return
            }
            if sessionLoadGeneration == generation,
               selectedSessionId == expectedSessionId,
               workspaceFilterGeneration == filterGeneration
            {
                errorMessage = error.localizedDescription
            }
        }
    }

    public func inspectSkill(name: String) async {
        guard let client else { return }
        do {
            let workspace = activeSession?.meta.workspacePath ?? selectedWorkspaceFilter
            selectedSkillDetail = try await client.getSkill(name: name, workspacePath: workspace)
        } catch {
            if await handleUnauthorizedIfNeeded(error) {
                return
            }
            errorMessage = error.localizedDescription
        }
    }

    @discardableResult
    public func setSkillEnabled(name: String, enabled: Bool) async -> Bool {
        guard let client else { return false }
        errorMessage = nil
        do {
            let workspace = activeSession?.meta.workspacePath ?? selectedWorkspaceFilter
            let updated = try await client.patchSkill(name: name, enabled: enabled, workspacePath: workspace)
            if let idx = skills.firstIndex(where: { $0.name == updated.name }) {
                skills[idx] = updated
            }
            if selectedSkillDetail?.name == updated.name {
                selectedSkillDetail?.enabled = updated.enabled
            }
            return true
        } catch {
            if await handleUnauthorizedIfNeeded(error) {
                return false
            }
            errorMessage = error.localizedDescription
            return false
        }
    }

    // MARK: - MCP Servers (`keymaker`)

    public func refreshMCPServers() async {
        guard let client else { return }
        do {
            mcpServers = try await client.listMCPServers()
        } catch {
            if await handleUnauthorizedIfNeeded(error) {
                return
            }
            errorMessage = error.localizedDescription
        }
    }

    @discardableResult
    public func addMCPServer(_ serverConfig: MCPServerConfig) async -> Bool {
        guard let client else { return false }
        errorMessage = nil
        do {
            let status = try await client.addMCPServer(serverConfig)
            mcpServers.removeAll { $0.id == status.id }
            mcpServers.append(status)
            return true
        } catch {
            if await handleUnauthorizedIfNeeded(error) {
                return false
            }
            errorMessage = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func updateMCPServer(id: String, _ serverConfig: MCPServerConfig) async -> Bool {
        guard let client else { return false }
        errorMessage = nil
        do {
            let status = try await client.patchMCPServer(id: id, PatchMCPServerRequest(from: serverConfig))
            if let idx = mcpServers.firstIndex(where: { $0.id == id }) {
                mcpServers[idx] = status
            } else {
                mcpServers.append(status)
            }
            return true
        } catch {
            if await handleUnauthorizedIfNeeded(error) {
                return false
            }
            errorMessage = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func deleteMCPServer(id: String) async -> Bool {
        guard let client else { return false }
        errorMessage = nil
        do {
            try await client.deleteMCPServer(id: id)
            mcpServers.removeAll { $0.id == id }
            return true
        } catch {
            if await handleUnauthorizedIfNeeded(error) {
                return false
            }
            errorMessage = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func reconnectMCPServer(id: String) async -> Bool {
        guard let client else { return false }
        errorMessage = nil
        do {
            let status = try await client.reconnectMCPServer(id: id)
            if let idx = mcpServers.firstIndex(where: { $0.id == id }) {
                mcpServers[idx] = status
            }
            return true
        } catch {
            if await handleUnauthorizedIfNeeded(error) {
                return false
            }
            errorMessage = error.localizedDescription
            return false
        }
    }

    // MARK: - Config & Secrets

    public func refreshConfig() async {
        guard let client else { return }
        do {
            let resp = try await client.getConfig()
            self.config = resp.config
            self.secrets = resp.secrets
            self.providerSettingsDraft.syncFromConfig(resp.config)
        } catch {
            if await handleUnauthorizedIfNeeded(error) {
                return
            }
            errorMessage = error.localizedDescription
        }
    }

    @discardableResult
    public func saveProviders(_ providers: [ProviderProfile], defaultProviderId: String?, defaultModelId: String?) async -> Bool {
        guard let client else { return false }
        errorMessage = nil
        let normalizedProviders = providers.map { SettingsFormHelpers.normalizedProviderProfile($0) }
        do {
            let resp = try await client.patchConfig(PatchConfigRequest(
                providers: normalizedProviders,
                defaultProviderId: NullablePatch(optionalValue: defaultProviderId),
                defaultModelId: NullablePatch(optionalValue: defaultModelId)
            ))
            self.config = resp.config
            self.secrets = resp.secrets
            self.providerSettingsDraft.syncFromConfig(resp.config, force: true)
            return true
        } catch {
            if await handleUnauthorizedIfNeeded(error) {
                return false
            }
            errorMessage = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func updateDefaultModel(providerId: String, modelId: String) async -> Bool {
        guard let client else { return false }
        errorMessage = nil
        do {
            let resp = try await client.patchConfig(PatchConfigRequest(
                defaultProviderId: .set(providerId),
                defaultModelId: .set(modelId)
            ))
            self.config = resp.config
            self.secrets = resp.secrets
            self.providerSettingsDraft.syncFromConfig(resp.config)
            return true
        } catch {
            if await handleUnauthorizedIfNeeded(error) {
                return false
            }
            errorMessage = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func updateDefaultAutoApprove(_ enabled: Bool) async -> Bool {
        guard let client else { return false }
        errorMessage = nil
        do {
            let resp = try await client.patchConfig(PatchConfigRequest(defaultAutoApprove: enabled))
            self.config = resp.config
            self.secrets = resp.secrets
            self.providerSettingsDraft.syncFromConfig(resp.config)
            return true
        } catch {
            if await handleUnauthorizedIfNeeded(error) {
                return false
            }
            errorMessage = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func saveSecret(key: String, value: String) async -> Bool {
        guard let client else { return false }
        let trimmedKey = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedKey.isEmpty, !value.isEmpty else { return false }
        errorMessage = nil
        do {
            let status = try await client.putSecret(key: trimmedKey, value: value)
            if let idx = secrets.firstIndex(where: { $0.key == status.key }) {
                secrets[idx] = status
            } else {
                secrets.append(status)
            }
            return true
        } catch {
            if await handleUnauthorizedIfNeeded(error) {
                return false
            }
            errorMessage = error.localizedDescription
            return false
        }
    }

    @discardableResult
    public func deleteSecret(key: String) async -> Bool {
        guard let client else { return false }
        let trimmedKey = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedKey.isEmpty else { return false }
        errorMessage = nil
        do {
            try await client.deleteSecret(key: trimmedKey)
            secrets.removeAll { $0.key == trimmedKey }
            // Refresh config/secrets so any environment-variable fallback remains accurately reflected.
            await refreshConfig()
            return true
        } catch {
            if await handleUnauthorizedIfNeeded(error) {
                return false
            }
            errorMessage = error.localizedDescription
            return false
        }
    }

    public func secretStatus(for key: String) -> SecretStatus? {
        let trimmedKey = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedKey.isEmpty else { return nil }
        return secrets.first { $0.key == trimmedKey }
    }

    public func openSettings(tab: SettingsTab) {
        selectedSettingsTab = tab
        isSettingsPresented = true
    }

    // MARK: - SSE Event Application (Public for Deterministic Testing)

    public func applySSEEvent(_ event: SSEEvent) {
        switch event {
        case .thinkingDelta(let delta):
            liveStream.thinkingText += delta.delta

        case .textDelta(let delta):
            liveStream.assistantText += delta.delta

        case .toolCallDelta(let delta):
            if let idx = liveStream.toolCalls.firstIndex(where: { $0.callId == delta.callId }) {
                if !delta.toolName.isEmpty {
                    liveStream.toolCalls[idx].toolName = delta.toolName
                }
                liveStream.toolCalls[idx].argsBuffer += delta.argsDelta
            } else {
                liveStream.toolCalls.append(StreamingToolCall(
                    callId: delta.callId,
                    toolName: delta.toolName,
                    argsBuffer: delta.argsDelta
                ))
            }

        case .approvalRequired(let approval):
            if !pendingApprovals.contains(where: { $0.approvalId == approval.approvalId }) {
                pendingApprovals.append(approval)
            }
            activeSessionStatus = .awaitingApproval
            syncPendingApprovalsToSummary()

        case .sessionStatus(let status):
            let wasActive = activeSessionStatus != .idle
            activeSessionStatus = status
            if wasActive && status == .idle {
                completedActiveCycleCount &+= 1
            }
            if status == .idle || status == .running {
                pendingApprovals.removeAll()
            }
            if status == .idle {
                liveStream.reset()
            }
            if var detail = activeSession {
                detail.status = status
                if status == .idle || status == .running {
                    detail.pendingApprovals = []
                }
                activeSession = detail
            }
            if let id = activeSession?.meta.id,
               let idx = sessions.firstIndex(where: { $0.id == id })
            {
                sessions[idx].status = status
            }

        case .contextUsage(let usage):
            activeContextUsage = usage
            if let id = activeSession?.meta.id,
               let idx = sessions.firstIndex(where: { $0.id == id })
            {
                sessions[idx].contextUsage = usage
            }

        case .sessionEvent(let durableEvent):
            applyDurableEvent(durableEvent)

        case .unknown:
            break
        }
    }

    // MARK: - Private Stream, Merge & Recovery Helpers

    private static func isTerminalTurnEvent(_ event: SessionEvent) -> Bool {
        switch event.payload {
        case .turnEnd, .turnError, .turnCancelled:
            return true
        default:
            return false
        }
    }

    private static func hasTerminalEvent(forTurnId turnId: String, in events: [SessionEvent]) -> Bool {
        events.contains { event in
            switch event.payload {
            case .turnEnd(let payload): return payload.turnId == turnId
            case .turnError(let payload): return payload.turnId == turnId
            case .turnCancelled(let payload): return payload.turnId == turnId
            default: return false
            }
        }
    }

    /// Uniform REST & SSE `401 Unauthorized` recovery: triggers at most one guarded reconnect/token
    /// reload via `daemonManager`, transitioning `.offline` if credentials didn't rotate or recovery fails.
    @discardableResult
    private func handleUnauthorizedIfNeeded(_ error: Error) async -> Bool {
        guard case NavisClientError.unauthorized = error else {
            return false
        }
        await recoverFromUnauthorized()
        return true
    }

    private func recoverFromUnauthorized() async {
        guard !isUnauthorizedRecoveryInFlight else { return }
        isUnauthorizedRecoveryInFlight = true
        defer { isUnauthorizedRecoveryInFlight = false }

        guard let daemonManager else {
            markOfflineAfterUnauthorized(NavisClientError.unauthorized.localizedDescription)
            return
        }

        do {
            let (info, healthResponse) = try await daemonManager.ensureDaemonRunning()
            let sameCredentials = daemonInfo?.token == info.token
                && daemonInfo?.port == info.port
                && daemonInfo?.resolvedHost == info.resolvedHost

            if sameCredentials {
                markOfflineAfterUnauthorized(NavisClientError.unauthorized.localizedDescription)
                return
            }

            let rebuiltClient = try clientFactory(info)
            cancelActiveStream()
            cancelAllChildStreams()
            self.daemonInfo = info
            self.health = healthResponse
            self.client = rebuiltClient
            self.daemonStatus = .online(version: healthResponse.version, port: healthResponse.port)
            self.errorMessage = nil

            let filterGeneration = workspaceFilterGeneration
            let workspaceFilter = selectedWorkspaceFilter
            let skillsWorkspace = activeSession?.meta.workspacePath ?? workspaceFilter

            do {
                async let cfgTask = rebuiltClient.getConfig()
                async let sessionsTask = rebuiltClient.listSessions(workspacePath: workspaceFilter)
                async let skillsTask = rebuiltClient.listSkills(workspacePath: skillsWorkspace)
                async let mcpTask = rebuiltClient.listMCPServers()
                let (cfgResp, sessionsList, skillsList, mcpList) = try await (cfgTask, sessionsTask, skillsTask, mcpTask)

                self.config = cfgResp.config
                self.secrets = cfgResp.secrets
                self.mcpServers = mcpList
                self.providerSettingsDraft.syncFromConfig(cfgResp.config)

                guard workspaceFilterGeneration == filterGeneration,
                      selectedWorkspaceFilter == workspaceFilter
                else { return }

                self.sessions = sessionsList
                self.skills = skillsList
                for summary in sessionsList {
                    recordRecentWorkspace(summary.meta.workspacePath)
                }

                if let currentId = selectedSessionId,
                   sessionsList.contains(where: { $0.id == currentId })
                {
                    await loadSession(id: currentId)
                } else if let first = sessionsList.first {
                    await selectSession(id: first.id)
                } else {
                    clearActiveSession()
                }
            } catch NavisClientError.unauthorized {
                markOfflineAfterUnauthorized(NavisClientError.unauthorized.localizedDescription)
            } catch {
                errorMessage = error.localizedDescription
            }
        } catch {
            markOfflineAfterUnauthorized(error.localizedDescription)
        }
    }

    private func markOfflineAfterUnauthorized(_ message: String) {
        cancelActiveStream()
        cancelAllChildStreams()
        activeSessionStatus = .idle
        pendingApprovals = []
        liveStream.reset()
        daemonStatus = .offline(message)
        errorMessage = message
    }

    private func handleDeletedActiveSession(id: String) async {
        sessions.removeAll { $0.id == id }
        if selectedSessionId == id || activeSession?.meta.id == id {
            if let next = sessions.first {
                await selectSession(id: next.id)
            } else {
                clearActiveSession()
            }
        }
    }

    private func applyDurableEvent(_ event: SessionEvent) {
        guard var detail = activeSession else { return }
        if detail.events.contains(where: { $0.seq == event.seq }) {
            return
        }

        detail.events.append(event)
        detail.events.sort { $0.seq < $1.seq }
        lastSeenSeq = max(lastSeenSeq, event.seq)

        switch event.payload {
        case .assistantMessage:
            liveStream.reset()

        case .turnStart:
            pendingApprovals.removeAll()
            activeSessionStatus = .running

        case .turnEnd(let payload):
            if activeSessionStatus != .idle {
                completedActiveCycleCount &+= 1
            }
            liveStream.reset()
            pendingApprovals.removeAll()
            activeSessionStatus = .idle
            if let usage = payload.contextUsage {
                activeContextUsage = usage
            }

        case .turnCancelled, .turnError:
            if activeSessionStatus != .idle {
                completedActiveCycleCount &+= 1
            }
            liveStream.reset()
            pendingApprovals.removeAll()
            activeSessionStatus = .idle

        case .toolApprovalRequested(let payload):
            let approval = payload.asPendingApproval(requestedAt: event.ts)
            if !pendingApprovals.contains(where: { $0.approvalId == approval.approvalId }) {
                pendingApprovals.append(approval)
            }
            activeSessionStatus = .awaitingApproval

        case .toolApprovalResolved(let payload):
            pendingApprovals.removeAll { $0.approvalId == payload.approvalId }
            if pendingApprovals.isEmpty && activeSessionStatus == .awaitingApproval {
                activeSessionStatus = .running
            }

        case .sessionModelChanged(let payload):
            detail.meta.providerId = payload.providerId
            detail.meta.model = payload.model

        case .subagentCompleted(let payload):
            // Refresh expanded child transcript once completed so final assistant message appears.
            if let state = subagentStates[payload.childSessionId], state.isExpanded {
                let generation = sessionLoadGeneration
                let expectedSessionId = selectedSessionId
                Task { [weak self] in
                    guard let self,
                          self.sessionLoadGeneration == generation,
                          self.selectedSessionId == expectedSessionId
                    else { return }
                    await self.loadChildSessionTranscript(childSessionId: payload.childSessionId)
                }
            }

        default:
            break
        }

        detail.status = activeSessionStatus
        detail.pendingApprovals = pendingApprovals
        detail.contextUsage = activeContextUsage
        detail.meta.updatedAt = event.ts

        activeSession = detail
        transcriptItems = TranscriptBuilder.build(from: detail.events)
        updateSessionSummary(from: detail)
    }

    private func applyLoadedSessionDetail(_ detail: SessionDetailResponse, preserveStreamBuffers: Bool = false) {
        activeSession = detail
        activeSessionStatus = detail.status
        activeContextUsage = detail.contextUsage
        pendingApprovals = detail.pendingApprovals
        lastSeenSeq = detail.events.map(\.seq).max() ?? 0
        completedActiveCycleCount = 0
        transcriptItems = TranscriptBuilder.build(from: detail.events)
        if !preserveStreamBuffers {
            liveStream.reset()
        }
    }

    /// Incrementally merges a `PATCH /sessions/:id` snapshot into the active session without
    /// clobbering live `pendingApprovals`, `activeSessionStatus`, `lastSeenSeq`, or streamed `transcriptItems`.
    private func mergePatchedSessionDetail(_ updated: SessionDetailResponse) {
        guard var current = activeSession, current.meta.id == updated.meta.id else {
            applyLoadedSessionDetail(updated, preserveStreamBuffers: true)
            return
        }

        current.meta = updated.meta

        let updatedMaxSeq = updated.events.map(\.seq).max() ?? 0
        if updatedMaxSeq >= lastSeenSeq {
            current.contextUsage = updated.contextUsage
            activeContextUsage = updated.contextUsage
        }

        let existingSeqs = Set(current.events.map(\.seq))
        let newerEvents = updated.events.filter { $0.seq > lastSeenSeq && !existingSeqs.contains($0.seq) }
        if !newerEvents.isEmpty {
            current.events.append(contentsOf: newerEvents)
            current.events.sort { $0.seq < $1.seq }
            if let newMax = newerEvents.map(\.seq).max() {
                lastSeenSeq = max(lastSeenSeq, newMax)
            }
            transcriptItems = TranscriptBuilder.build(from: current.events)
        }

        current.status = activeSessionStatus
        current.pendingApprovals = pendingApprovals
        activeSession = current
        updateSessionSummary(from: current)
    }

    private func updateBackgroundSessionMetadata(from updated: SessionDetailResponse) {
        if let idx = sessions.firstIndex(where: { $0.id == updated.meta.id }) {
            sessions[idx].title = updated.meta.title
            sessions[idx].providerId = updated.meta.providerId
            sessions[idx].model = updated.meta.model
            sessions[idx].autoApprove = updated.meta.autoApprove
            sessions[idx].updatedAt = updated.meta.updatedAt
        }
    }

    private func clearActiveSession() {
        _ = nextSessionGeneration()
        cancelActiveStream()
        cancelAllChildStreams()
        selectedSessionId = nil
        activeSession = nil
        transcriptItems = []
        pendingApprovals = []
        activeSessionStatus = .idle
        activeContextUsage = ContextUsage()
        liveStream.reset()
        lastSeenSeq = 0
        completedActiveCycleCount = 0
        subagentStates.removeAll()
        childLoadGenerations.removeAll()
    }

    private func updateSessionSummary(from detail: SessionDetailResponse) {
        let summary = SessionSummary(
            meta: detail.meta,
            status: detail.status,
            contextUsage: detail.contextUsage
        )
        if let idx = sessions.firstIndex(where: { $0.id == summary.id }) {
            sessions[idx] = summary
        } else {
            sessions.insert(summary, at: 0)
        }
    }

    private func syncPendingApprovalsToSummary() {
        guard let id = activeSession?.meta.id,
              let idx = sessions.firstIndex(where: { $0.id == id })
        else { return }
        sessions[idx].status = activeSessionStatus
    }

    private func startStream(for sessionId: String, generation: UInt64, afterSeq: Int) {
        cancelActiveStream()
        guard let client else { return }

        activeStreamTask = Task { [weak self] in
            var attempt = 0
            while !Task.isCancelled {
                guard let self,
                      self.sessionLoadGeneration == generation,
                      self.selectedSessionId == sessionId
                else { return }
                let seqCursor = self.lastSeenSeq
                do {
                    for try await event in client.streamSession(id: sessionId, afterSeq: seqCursor) {
                        guard !Task.isCancelled,
                              self.sessionLoadGeneration == generation,
                              self.selectedSessionId == sessionId,
                              self.activeSession?.meta.id == sessionId
                        else { return }
                        attempt = 0
                        self.applySSEEvent(event)
                    }
                    // Clean EOF: brief pause before reconnecting if still selected.
                    guard self.sessionLoadGeneration == generation,
                          self.selectedSessionId == sessionId
                    else { return }
                    attempt += 1
                    if attempt > 5 {
                        let msg = "Disconnected from live session stream after repeated unexpected closures. Click Retry to reconnect."
                        self.daemonStatus = .offline(msg)
                        self.errorMessage = msg
                        return
                    }
                    let delay = UInt64(min(attempt, 4)) * self.streamReconnectBaseDelayNanoseconds
                    if delay > 0 {
                        try? await Task.sleep(nanoseconds: delay)
                    }
                } catch is CancellationError {
                    return
                } catch NavisClientError.httpError(statusCode: 404, _, _) {
                    // Per-session 404 (e.g. deleted via CLI or another client): cleanly remove & switch away
                    // without flipping global daemonStatus offline or flashing an error banner.
                    guard self.sessionLoadGeneration == generation,
                          self.selectedSessionId == sessionId
                    else { return }
                    await self.handleDeletedActiveSession(id: sessionId)
                    return
                } catch NavisClientError.unauthorized {
                    guard self.sessionLoadGeneration == generation,
                          self.selectedSessionId == sessionId
                    else { return }
                    await self.recoverFromUnauthorized()
                    return
                } catch {
                    guard self.sessionLoadGeneration == generation,
                          self.selectedSessionId == sessionId
                    else { return }
                    attempt += 1
                    if attempt > 5 {
                        self.daemonStatus = .offline(error.localizedDescription)
                        self.errorMessage = error.localizedDescription
                        return
                    }
                    let errorBase = max(self.streamReconnectBaseDelayNanoseconds, 1)
                    let delay = UInt64(min(attempt, 5)) * (errorBase + errorBase / 2)
                    if self.streamReconnectBaseDelayNanoseconds > 0 {
                        try? await Task.sleep(nanoseconds: delay)
                    }
                }
            }
        }
    }

    private func cancelActiveStream() {
        activeStreamTask?.cancel()
        activeStreamTask = nil
    }

    private func startChildStream(
        childSessionId: String,
        generation: UInt64,
        childGeneration: UInt64,
        afterSeq: Int
    ) {
        childStreamTasks[childSessionId]?.task.cancel()
        guard let client else { return }

        let streamToken = UUID()
        let task = Task { [weak self] in
            defer {
                if let self, self.childStreamTasks[childSessionId]?.token == streamToken {
                    self.childStreamTasks[childSessionId] = nil
                }
            }
            do {
                for try await event in client.streamSession(id: childSessionId, afterSeq: afterSeq) {
                    if Task.isCancelled { return }
                    guard let self,
                          self.sessionLoadGeneration == generation,
                          self.childLoadGenerations[childSessionId] == childGeneration,
                          var state = self.subagentStates[childSessionId],
                          state.isExpanded
                    else { return }
                    switch event {
                    case .thinkingDelta(let d):
                        state.liveStream.thinkingText += d.delta
                    case .textDelta(let d):
                        state.liveStream.assistantText += d.delta
                    case .toolCallDelta(let d):
                        if let idx = state.liveStream.toolCalls.firstIndex(where: { $0.callId == d.callId }) {
                            if !d.toolName.isEmpty {
                                state.liveStream.toolCalls[idx].toolName = d.toolName
                            }
                            state.liveStream.toolCalls[idx].argsBuffer += d.argsDelta
                        } else {
                            state.liveStream.toolCalls.append(StreamingToolCall(
                                callId: d.callId,
                                toolName: d.toolName,
                                argsBuffer: d.argsDelta
                            ))
                        }
                    case .sessionStatus(let status):
                        state.status = status
                        if status == .idle {
                            state.liveStream.reset()
                        }
                    case .sessionEvent(let durable):
                        if !state.events.contains(where: { $0.seq == durable.seq }) {
                            state.events.append(durable)
                            state.events.sort { $0.seq < $1.seq }
                            state.items = TranscriptBuilder.build(from: state.events)
                            switch durable.payload {
                            case .assistantMessage:
                                state.liveStream.reset()
                            case .turnEnd, .turnCancelled, .turnError:
                                state.liveStream.reset()
                                state.status = .idle
                            default:
                                break
                            }
                        }
                    default:
                        break
                    }
                    self.subagentStates[childSessionId] = state
                    if state.status == .idle {
                        break
                    }
                }
            } catch {
                // Child stream closing after completion is expected; surface only unexpected errors.
                if !(error is CancellationError),
                   let self,
                   self.sessionLoadGeneration == generation,
                   self.childLoadGenerations[childSessionId] == childGeneration
                {
                    if await self.handleUnauthorizedIfNeeded(error) {
                        return
                    }
                    self.subagentStates[childSessionId]?.errorMessage = error.localizedDescription
                }
            }
        }
        childStreamTasks[childSessionId] = (token: streamToken, task: task)
    }

    private func cancelAllChildStreams() {
        for (_, entry) in childStreamTasks {
            entry.task.cancel()
        }
        childStreamTasks.removeAll()
    }
}
