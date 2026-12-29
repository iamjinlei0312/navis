import Foundation
import NavisKit
import Testing

/// Private `URLProtocol` isolated to `AppStoreTests` for testing `DaemonProcessManager` integration (H23/H25).
private final class AppStoreDaemonURLProtocol: URLProtocol, @unchecked Sendable {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var _handler: (@Sendable (URLRequest) throws -> (HTTPURLResponse, Data))?

    static func setHandler(_ handler: (@Sendable (URLRequest) throws -> (HTTPURLResponse, Data))?) {
        lock.lock()
        _handler = handler
        lock.unlock()
    }

    private static func currentHandler() -> (@Sendable (URLRequest) throws -> (HTTPURLResponse, Data))? {
        lock.lock()
        defer { lock.unlock() }
        return _handler
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.currentHandler() else {
            client?.urlProtocol(self, didFailWithError: URLError(.unknown))
            return
        }
        do {
            let (response, data) = try handler(request)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            if !data.isEmpty {
                client?.urlProtocol(self, didLoad: data)
            }
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

/// Async gate allowing tests to deterministically hold and release specific RPCs without sleeping.
private actor AsyncGate {
    private var enteredWaiters: [CheckedContinuation<Void, Never>] = []
    private var releaseWaiters: [CheckedContinuation<Void, Never>] = []
    private var hasEntered = false
    private var isReleased = false

    func arriveAndWait() async {
        hasEntered = true
        for cont in enteredWaiters { cont.resume() }
        enteredWaiters.removeAll()
        if isReleased { return }
        await withCheckedContinuation { cont in
            releaseWaiters.append(cont)
        }
    }

    func waitUntilEntered() async {
        if hasEntered { return }
        await withCheckedContinuation { cont in
            enteredWaiters.append(cont)
        }
    }

    func release() {
        isReleased = true
        for cont in releaseWaiters { cont.resume() }
        releaseWaiters.removeAll()
    }
}

/// In-memory test double for `NavisDaemonAPI` (strictly test-only).
private actor FakeDaemonAPI: NavisDaemonAPI {
    var healthResponse = HealthResponse(
        ok: true,
        version: "0.1.0",
        pid: 4242,
        port: 4721,
        activeSessions: 1,
        mcpSummary: MCPHealthSummary(total: 1, connected: 1, errored: 0)
    )
    var sessionsById: [String: SessionDetailResponse] = [:]
    var configResponse = ConfigResponse(
        config: NavisConfig(
            providers: [
                ProviderProfile(
                    id: "deepseek",
                    name: "DeepSeek",
                    type: .openaiCompat,
                    baseUrl: "https://api.deepseek.com/v1",
                    apiKeySecret: "DEEPSEEK_API_KEY",
                    models: [
                        ModelConfig(id: "deepseek-chat", label: "DeepSeek V3", contextWindow: 128_000),
                    ]
                ),
                ProviderProfile(
                    id: "anthropic",
                    name: "Anthropic",
                    type: .anthropic,
                    baseUrl: "https://api.anthropic.com",
                    apiKeySecret: "ANTHROPIC_API_KEY",
                    models: [
                        ModelConfig(id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", contextWindow: 200_000),
                    ]
                ),
            ],
            defaultProviderId: "deepseek",
            defaultModelId: "deepseek-chat"
        ),
        secrets: [SecretStatus(key: "DEEPSEEK_API_KEY", configured: true, last4: "1234")]
    )
    var skills: [SkillSummary] = []
    var mcpServers: [MCPServerStatus] = []

    var resolvedApprovals: [(sessionId: String, approvalId: String, decision: ApprovalDecision, note: String?)] = []
    var postedMessages: [(sessionId: String, text: String, mode: MessageMode)] = []
    var fetchedSessionIds: [String] = []
    var patchedSessions: [(id: String, request: PatchSessionRequest)] = []
    var patchedSkills: [(name: String, enabled: Bool, workspacePath: String?)] = []
    var createdRequests: [CreateSessionRequest] = []
    var patchedConfigs: [PatchConfigRequest] = []
    var getConfigCallCount: Int = 0
    var healthCallCount: Int = 0

    // Injectable errors & async gates for deterministic race and failure testing
    var resolveApprovalError: Error?
    var patchConfigError: Error?
    var putSecretError: Error?
    var deleteSecretError: Error?
    var addMCPError: Error?
    var patchMCPError: Error?
    var getSessionGates: [String: AsyncGate] = [:]
    var compactGate: AsyncGate?

    private let streamLock = NSLock()
    private nonisolated(unsafe) var scriptedStreams: [String: @Sendable (AsyncThrowingStream<SSEEvent, Error>.Continuation) -> Void] = [:]

    func setScriptedStream(
        for sessionId: String,
        handler: @escaping @Sendable (AsyncThrowingStream<SSEEvent, Error>.Continuation) -> Void
    ) {
        streamLock.lock()
        scriptedStreams[sessionId] = handler
        streamLock.unlock()
    }

    func setHealthResponse(_ response: HealthResponse) {
        healthResponse = response
    }

    func setConfigResponse(_ response: ConfigResponse) {
        configResponse = response
    }

    func setGetSessionGate(for sessionId: String, gate: AsyncGate?) {
        getSessionGates[sessionId] = gate
    }

    func setCompactGate(_ gate: AsyncGate?) {
        compactGate = gate
    }

    func setResolveApprovalError(_ error: Error?) {
        resolveApprovalError = error
    }

    func setWriteErrors(
        patchConfig: Error? = nil,
        putSecret: Error? = nil,
        deleteSecret: Error? = nil,
        addMCP: Error? = nil,
        patchMCP: Error? = nil
    ) {
        patchConfigError = patchConfig
        putSecretError = putSecret
        deleteSecretError = deleteSecret
        addMCPError = addMCP
        patchMCPError = patchMCP
    }

    func seedSession(_ detail: SessionDetailResponse) {
        sessionsById[detail.meta.id] = detail
    }

    func health() async throws -> HealthResponse {
        healthCallCount += 1
        return healthResponse
    }

    func listSessions(workspacePath: String?) async throws -> [SessionSummary] {
        sessionsById.values
            .filter { $0.meta.parentSessionId == nil }
            .filter { workspacePath == nil || $0.meta.workspacePath == workspacePath }
            .sorted { $0.meta.id < $1.meta.id }
            .map { SessionSummary(meta: $0.meta, status: $0.status, contextUsage: $0.contextUsage) }
    }

    func createSession(_ request: CreateSessionRequest) async throws -> SessionDetailResponse {
        createdRequests.append(request)
        let now = "2026-12-29T03:00:00Z"
        let id = "sess-\(sessionsById.count + 1)"
        let meta = SessionMeta(
            id: id,
            title: request.title ?? "New Session",
            workspacePath: request.workspacePath,
            providerId: request.providerId ?? "deepseek",
            model: request.model ?? "deepseek-chat",
            autoApprove: request.autoApprove ?? false,
            createdAt: now,
            updatedAt: now
        )
        let detail = SessionDetailResponse(meta: meta, status: .idle)
        sessionsById[id] = detail
        return detail
    }

    func getSession(id: String) async throws -> SessionDetailResponse {
        fetchedSessionIds.append(id)
        if let gate = getSessionGates[id] {
            await gate.arriveAndWait()
        }
        guard let detail = sessionsById[id] else {
            throw NavisClientError.httpError(statusCode: 404, message: "Not found", code: "NOT_FOUND")
        }
        return detail
    }

    func patchSession(id: String, _ request: PatchSessionRequest) async throws -> SessionDetailResponse {
        patchedSessions.append((id, request))
        guard var detail = sessionsById[id] else {
            throw NavisClientError.httpError(statusCode: 404, message: "Not found", code: "NOT_FOUND")
        }
        if let title = request.title { detail.meta.title = title }
        if let providerId = request.providerId { detail.meta.providerId = providerId }
        if let model = request.model { detail.meta.model = model }
        if let autoApprove = request.autoApprove { detail.meta.autoApprove = autoApprove }
        sessionsById[id] = detail
        return detail
    }

    func deleteSession(id: String) async throws {
        sessionsById.removeValue(forKey: id)
    }

    func postMessage(sessionId: String, text: String, mode: MessageMode) async throws -> PostMessageResponse {
        postedMessages.append((sessionId, text, mode))
        return PostMessageResponse(accepted: true, mode: mode, turnId: "turn-1")
    }

    func cancelSession(id: String) async throws {}

    func compactSession(id: String) async throws -> CompactSessionResponse {
        if let gate = compactGate {
            await gate.arriveAndWait()
        }
        let compactEvent = SessionEvent(
            seq: 99,
            ts: "2026-12-29T03:10:00Z",
            payload: .contextCompacted(ContextCompactedPayload(
                summary: "Compacted handoff summary for \(id)",
                compactedThroughSeq: 10,
                tokensBefore: 100_000,
                tokensAfter: 10_000
            ))
        )
        return CompactSessionResponse(
            compacted: true,
            event: compactEvent,
            contextUsage: ContextUsage(usedTokens: 10_000, contextWindow: 128_000, ratio: 10_000.0 / 128_000.0)
        )
    }

    func resolveApproval(
        sessionId: String,
        approvalId: String,
        decision: ApprovalDecision,
        note: String?
    ) async throws {
        if let err = resolveApprovalError {
            throw err
        }
        resolvedApprovals.append((sessionId, approvalId, decision, note))
    }

    nonisolated func streamSession(id: String, afterSeq: Int?) -> AsyncThrowingStream<SSEEvent, Error> {
        streamLock.lock()
        let handler = scriptedStreams[id]
        streamLock.unlock()

        return AsyncThrowingStream { continuation in
            if let handler {
                handler(continuation)
            }
            continuation.onTermination = { _ in }
        }
    }

    func listSkills(workspacePath: String?) async throws -> [SkillSummary] { skills }

    func getSkill(name: String, workspacePath: String?) async throws -> SkillDetail {
        SkillDetail(name: name, description: "desc", path: "/tmp/SKILL.md", enabled: true, content: "# Skill")
    }

    func patchSkill(name: String, enabled: Bool, workspacePath: String?) async throws -> SkillSummary {
        patchedSkills.append((name, enabled, workspacePath))
        return SkillSummary(name: name, description: "desc", path: "/tmp/SKILL.md", enabled: enabled, scope: .workspace)
    }

    func listMCPServers() async throws -> [MCPServerStatus] { mcpServers }
    func addMCPServer(_ config: MCPServerConfig) async throws -> MCPServerStatus {
        if let err = addMCPError { throw err }
        return MCPServerStatus(config: config, status: .connected, tools: [])
    }
    func patchMCPServer(id: String, _ patch: PatchMCPServerRequest) async throws -> MCPServerStatus {
        if let err = patchMCPError { throw err }
        return MCPServerStatus(config: .stdio(StdioMCPServerConfig(id: id, command: patch.command ?? "echo")), status: .connected)
    }
    func deleteMCPServer(id: String) async throws {}
    func reconnectMCPServer(id: String) async throws -> MCPServerStatus {
        MCPServerStatus(config: .stdio(StdioMCPServerConfig(id: id, command: "echo")), status: .connected)
    }

    func getConfig() async throws -> ConfigResponse {
        getConfigCallCount += 1
        return configResponse
    }
    func patchConfig(_ request: PatchConfigRequest) async throws -> ConfigResponse {
        patchedConfigs.append(request)
        if let err = patchConfigError { throw err }
        return configResponse
    }
    func putSecret(key: String, value: String) async throws -> SecretStatus {
        if let err = putSecretError { throw err }
        return SecretStatus(key: key, configured: true, last4: String(value.suffix(4)))
    }
    func deleteSecret(key: String) async throws {
        if let err = deleteSecretError { throw err }
    }
}

@Suite("AppStore State Transition Tests", .serialized)
@MainActor
struct AppStoreTests {
    private func makeIsolatedDefaults() -> UserDefaults {
        let suite = "navis.tests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        return defaults
    }

    private func makeRootSession() -> SessionDetailResponse {
        let meta = SessionMeta(
            id: "root-1",
            title: "Main Session",
            workspacePath: "/tmp/workspace-a",
            providerId: "deepseek",
            model: "deepseek-chat",
            autoApprove: false,
            createdAt: "2026-12-29T03:00:00Z",
            updatedAt: "2026-12-29T03:00:00Z"
        )
        return SessionDetailResponse(
            meta: meta,
            status: .idle,
            pendingApprovals: [],
            contextUsage: ContextUsage(usedTokens: 12_800, contextWindow: 128_000, ratio: 0.10),
            events: [
                SessionEvent(seq: 1, ts: "2026-12-29T03:00:00Z", payload: .sessionCreated(SessionCreatedPayload(
                    workspacePath: "/tmp/workspace-a",
                    providerId: "deepseek",
                    model: "deepseek-chat",
                    autoApprove: false
                ))),
            ]
        )
    }

    @Test("Accumulates streaming thinking/text/tool deltas and settles on durable assistant.message")
    func streamingDeltasAndSettlement() async {
        let api = FakeDaemonAPI()
        await api.seedSession(makeRootSession())
        let store = AppStore(client: api, daemonManager: nil, userDefaults: makeIsolatedDefaults())
        await store.connectToDaemon()

        store.applySSEEvent(.sessionStatus(.running))
        #expect(store.activeSessionStatus == .running)
        #expect(store.composerMode == .steer)

        store.applySSEEvent(.thinkingDelta(SSEThinkingDelta(turnId: "t1", delta: "Step 1: ")))
        store.applySSEEvent(.thinkingDelta(SSEThinkingDelta(turnId: "t1", delta: "analyze")))
        store.applySSEEvent(.textDelta(SSETextDelta(turnId: "t1", delta: "Hello ")))
        store.applySSEEvent(.textDelta(SSETextDelta(turnId: "t1", delta: "world!")))
        store.applySSEEvent(.toolCallDelta(SSEToolCallDelta(turnId: "t1", callId: "c1", toolName: "list_dir", argsDelta: "{\"path\":")))
        store.applySSEEvent(.toolCallDelta(SSEToolCallDelta(turnId: "t1", callId: "c1", toolName: "list_dir", argsDelta: "\".\"}")))

        #expect(store.liveStream.thinkingText == "Step 1: analyze")
        #expect(store.liveStream.assistantText == "Hello world!")
        #expect(store.liveStream.toolCalls.count == 1)
        #expect(store.liveStream.toolCalls[0].argsBuffer == "{\"path\":\".\"}")

        // Settled durable assistant.message clears ephemeral buffers and appends transcript card.
        store.applySSEEvent(.sessionEvent(SessionEvent(
            seq: 2,
            ts: "2026-12-29T03:01:00Z",
            payload: .assistantMessage(AssistantMessagePayload(
                text: "Hello world!",
                thinking: "Step 1: analyze",
                providerId: "deepseek",
                model: "deepseek-chat"
            ))
        )))

        #expect(store.liveStream.isEmpty)
        #expect(store.transcriptItems.count == 1)
        if case .assistant(let item) = store.transcriptItems[0] {
            #expect(item.text == "Hello world!")
            #expect(item.thinking == "Step 1: analyze")
        } else {
            Issue.record("Expected assistant transcript item")
        }
    }

    @Test("Locks composer on approval.required and blocks allow_session when nonBypassable is true")
    func approvalLockAndNonBypassableGuard() async {
        let api = FakeDaemonAPI()
        await api.seedSession(makeRootSession())
        let store = AppStore(client: api, daemonManager: nil, userDefaults: makeIsolatedDefaults())
        await store.connectToDaemon()

        let escapeApproval = PendingApproval(
            approvalId: "ap-escape",
            callId: "c-escape",
            toolName: "read_file",
            args: ["path": "/Users/demo/.navis/secrets.json"],
            riskTier: .read,
            nonBypassable: true,
            reason: "Protected $NAVIS_HOME file",
            crewMember: .seraph
        )

        store.applySSEEvent(.approvalRequired(escapeApproval))

        #expect(store.activeSessionStatus == .awaitingApproval)
        #expect(store.isComposerLocked == true)
        #expect(store.currentPendingApproval?.approvalId == "ap-escape")
        #expect(store.currentPendingApproval?.isNonBypassable == true)

        // Composer refuses to submit while locked (prevents 409 Conflict).
        store.composerText = "Should not send"
        await store.sendComposerMessage()
        let postedCount = await api.postedMessages.count
        #expect(postedCount == 0)

        // Attempting allow_session on a nonBypassable approval is blocked client-side.
        await store.resolveApproval(escapeApproval, decision: .allowSession)
        let resolvedAfterBlocked = await api.resolvedApprovals.count
        #expect(resolvedAfterBlocked == 0)
        #expect(store.pendingApprovals.count == 1)
        #expect(store.errorMessage != nil)

        // Denying with a redirect note succeeds and unlocks the composer.
        await store.resolveApproval(escapeApproval, decision: .deny, note: "Stay inside workspace")
        let resolved = await api.resolvedApprovals
        #expect(resolved.count == 1)
        #expect(resolved[0].decision == .deny)
        #expect(resolved[0].note == "Stay inside workspace")
        #expect(store.pendingApprovals.isEmpty)
        #expect(store.isComposerLocked == false)
    }

    @Test("Fetches child subagent transcript on demand when Subagent card expands")
    func subagentCardExpansionLoadsChildTranscript() async {
        let api = FakeDaemonAPI()
        let root = makeRootSession()
        let childMeta = SessionMeta(
            id: "child-trinity-1",
            title: "trinity subtask",
            workspacePath: "/tmp/workspace-a",
            providerId: "deepseek",
            model: "deepseek-chat",
            autoApprove: false,
            parentSessionId: "root-1",
            crewMember: .trinity,
            createdAt: "2026-12-29T03:02:00Z",
            updatedAt: "2026-12-29T03:03:00Z"
        )
        let childDetail = SessionDetailResponse(
            meta: childMeta,
            status: .idle,
            pendingApprovals: [],
            contextUsage: ContextUsage(usedTokens: 1200, contextWindow: 128_000, ratio: 0.01),
            events: [
                SessionEvent(seq: 1, ts: "2026-12-29T03:02:01Z", payload: .userMessage(UserMessagePayload(text: "Edit README", source: .user))),
                SessionEvent(seq: 2, ts: "2026-12-29T03:02:05Z", payload: .assistantMessage(AssistantMessagePayload(
                    text: "Done editing README.",
                    providerId: "deepseek",
                    model: "deepseek-chat"
                ))),
            ]
        )

        await api.seedSession(root)
        await api.seedSession(childDetail)

        let store = AppStore(client: api, daemonManager: nil, userDefaults: makeIsolatedDefaults())
        await store.connectToDaemon()

        // Emit coarse parent subagent lifecycle events
        store.applySSEEvent(.sessionEvent(SessionEvent(
            seq: 2,
            ts: "2026-12-29T03:02:00Z",
            payload: .subagentSpawned(SubagentSpawnedPayload(
                childSessionId: "child-trinity-1",
                crewMember: .trinity,
                prompt: "Edit README"
            ))
        )))
        store.applySSEEvent(.sessionEvent(SessionEvent(
            seq: 3,
            ts: "2026-12-29T03:02:03Z",
            payload: .subagentProgress(SubagentProgressPayload(
                childSessionId: "child-trinity-1",
                crewMember: .trinity,
                statusText: "Editing file..."
            ))
        )))
        store.applySSEEvent(.sessionEvent(SessionEvent(
            seq: 4,
            ts: "2026-12-29T03:03:00Z",
            payload: .subagentCompleted(SubagentCompletedPayload(
                childSessionId: "child-trinity-1",
                crewMember: .trinity,
                ok: true,
                summary: "README updated cleanly"
            ))
        )))

        // Before expanding, child session should NOT have been fetched yet (on-demand contract).
        let fetchedBefore = await api.fetchedSessionIds
        #expect(!fetchedBefore.contains("child-trinity-1"))

        if case .subagent(let card) = store.transcriptItems.first {
            #expect(card.crewMember == .trinity)
            #expect(card.progressUpdates == ["Editing file..."])
            #expect(card.isCompleted == true)
            #expect(card.summary == "README updated cleanly")
        } else {
            Issue.record("Expected subagent card in parent transcript")
        }

        // Expand subagent card -> fetches child session transcript via GET /sessions/:childId
        await store.toggleSubagentExpanded(childSessionId: "child-trinity-1")

        let fetchedAfter = await api.fetchedSessionIds
        #expect(fetchedAfter.contains("child-trinity-1"))
        let childState = store.subagentStates["child-trinity-1"]
        #expect(childState?.isExpanded == true)
        #expect(childState?.items.count == 2)
    }

    @Test("Switches model mid-session and toggles per-session autoApprove without changing immutable workspacePath")
    func midSessionModelSwitchAndAutoApprove() async {
        let api = FakeDaemonAPI()
        await api.seedSession(makeRootSession())
        let store = AppStore(client: api, daemonManager: nil, userDefaults: makeIsolatedDefaults())
        await store.connectToDaemon()

        await store.switchModel(providerId: "anthropic", modelId: "claude-sonnet-4-5")
        await store.toggleActiveAutoApprove(true)

        #expect(store.activeSession?.meta.providerId == "anthropic")
        #expect(store.activeSession?.meta.model == "claude-sonnet-4-5")
        #expect(store.activeSession?.meta.autoApprove == true)
        #expect(store.activeSession?.meta.workspacePath == "/tmp/workspace-a")

        let patches = await api.patchedSessions
        #expect(patches.count == 2)
        #expect(patches[0].request.providerId == "anthropic")
        #expect(patches[1].request.autoApprove == true)
    }

    @Test("Compacts context and updates ContextUsage pill and transcript")
    func manualContextCompaction() async {
        let api = FakeDaemonAPI()
        await api.seedSession(makeRootSession())
        let store = AppStore(client: api, daemonManager: nil, userDefaults: makeIsolatedDefaults())
        await store.connectToDaemon()

        await store.compactActiveSession()
        #expect(store.activeContextUsage.usedTokens == 10_000)
        #expect(store.transcriptItems.contains(where: {
            if case .contextCompacted(let c) = $0 { return c.tokensAfter == 10_000 }
            return false
        }))
    }

    @Test("Passes active session workspacePath when toggling a skill")
    func setSkillEnabledPassesWorkspacePath() async {
        let api = FakeDaemonAPI()
        await api.seedSession(makeRootSession())
        let store = AppStore(client: api, daemonManager: nil, userDefaults: makeIsolatedDefaults())
        await store.connectToDaemon()

        await store.setSkillEnabled(name: "ws-audit", enabled: false)
        let calls = await api.patchedSkills
        #expect(calls.count == 1)
        #expect(calls[0].name == "ws-audit")
        #expect(calls[0].enabled == false)
        #expect(calls[0].workspacePath == "/tmp/workspace-a")
    }

    @Test("Cancelling or ending a turn while awaiting approval clears pendingApprovals and unlocks composer (H22)")
    func cancelDuringApprovalClearsPendingAndUnlocksComposer() async {
        let api = FakeDaemonAPI()
        await api.seedSession(makeRootSession())
        let store = AppStore(client: api, daemonManager: nil, userDefaults: makeIsolatedDefaults())
        await store.connectToDaemon()

        let approval = PendingApproval(
            approvalId: "ap-cancel-1",
            callId: "c-cancel-1",
            toolName: "run_shell",
            args: ["command": "rm -rf build"],
            riskTier: .exec
        )
        store.applySSEEvent(.approvalRequired(approval))
        #expect(store.isComposerLocked == true)
        #expect(store.pendingApprovals.count == 1)

        // turn.cancelled without tool.approval_resolved clears approval & unlocks composer
        store.applySSEEvent(.sessionEvent(SessionEvent(
            seq: 2,
            ts: "2026-12-29T03:02:00Z",
            payload: .turnCancelled(TurnCancelledPayload(turnId: "t1", reason: "User stopped"))
        )))
        #expect(store.pendingApprovals.isEmpty)
        #expect(store.activeSessionStatus == .idle)
        #expect(store.isComposerLocked == false)

        // Replaying tool.approval_requested followed by session.status(.idle) also clears approval
        store.applySSEEvent(.sessionEvent(SessionEvent(
            seq: 3,
            ts: "2026-12-29T03:03:00Z",
            payload: .toolApprovalRequested(ToolApprovalRequestedPayload(
                approvalId: "ap-replay-1",
                callId: "c-replay-1",
                toolName: "write_file",
                args: [:],
                riskTier: .write
            ))
        )))
        #expect(store.isComposerLocked == true)
        store.applySSEEvent(.sessionStatus(.idle))
        #expect(store.pendingApprovals.isEmpty)
        #expect(store.isComposerLocked == false)

        // 404 on resolveApproval clears stale approval and resyncs session
        store.applySSEEvent(.approvalRequired(approval))
        await api.setResolveApprovalError(NavisClientError.httpError(statusCode: 404, message: "Approval not found", code: "APPROVAL_NOT_FOUND"))
        let fetchesBefore = await api.fetchedSessionIds.count
        await store.resolveApproval(approval, decision: .allowOnce)
        let fetchesAfter = await api.fetchedSessionIds.count
        #expect(store.pendingApprovals.isEmpty)
        #expect(store.isComposerLocked == false)
        #expect(fetchesAfter > fetchesBefore)
    }

    @Test("Retry reconnects via DaemonProcessManager and rebuilds client when port/host/token changes (H23)")
    func retryRebuildsClientAfterDaemonRestart() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("navis-h23-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let daemonFile = tmpDir.appendingPathComponent("daemon.json")
        let info1 = DaemonInfo(pid: 1001, host: "127.0.0.1", port: 4721, token: "token-v1", startedAt: "now", version: "0.1.0")
        try JSONEncoder().encode(info1).write(to: daemonFile)

        let stubConfig = URLSessionConfiguration.ephemeral
        stubConfig.protocolClasses = [AppStoreDaemonURLProtocol.self]
        let stubSession = URLSession(configuration: stubConfig)
        defer { stubSession.invalidateAndCancel() }

        AppStoreDaemonURLProtocol.setHandler { req in
            let data = try Data(contentsOf: daemonFile)
            let info = try JSONDecoder().decode(DaemonInfo.self, from: data)
            let body = #"{"ok":true,"version":"0.1.0","pid":\#(info.pid),"port":\#(info.port),"activeSessions":0,"mcpSummary":{"total":0,"connected":0,"errored":0}}"#
            return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(body.utf8))
        }
        defer { AppStoreDaemonURLProtocol.setHandler(nil) }

        let lock = NSLock()
        nonisolated(unsafe) var builtInfos: [DaemonInfo] = []
        let fakeAPI = FakeDaemonAPI()
        let daemonMgr = DaemonProcessManager(navisHomeURL: tmpDir, session: stubSession, environment: [:])

        let store = AppStore(
            client: nil,
            daemonManager: daemonMgr,
            userDefaults: makeIsolatedDefaults(),
            clientFactory: { info in
                lock.lock()
                builtInfos.append(info)
                lock.unlock()
                return fakeAPI
            }
        )

        // First connect builds client for info1
        await store.connectToDaemon()
        #expect(store.daemonInfo == info1)
        #expect(store.daemonStatus == .online(version: "0.1.0", port: 4721))
        #expect(builtInfos.count == 1)

        // Simulate daemon restart on new port + IPv6 host + rotated Bearer token
        let info2 = DaemonInfo(pid: 2002, host: "::1", port: 4899, token: "token-v2", startedAt: "later", version: "0.1.0")
        try JSONEncoder().encode(info2).write(to: daemonFile)

        // Clicking Retry re-runs ensureDaemonRunning() and rebuilds the client
        await store.connectToDaemon()
        #expect(store.daemonInfo == info2)
        #expect(store.daemonStatus == .online(version: "0.1.0", port: 4899))
        #expect(builtInfos.count == 2)
        #expect(builtInfos[1].token == "token-v2")
        #expect(builtInfos[1].baseURL.absoluteString == "http://[::1]:4899")
    }

    @Test("Guards rapid session switches and mid-compaction switches against stale async responses (H24)")
    func rapidSessionSwitchAndCompactionRaceGuard() async {
        let api = FakeDaemonAPI()
        let sessionA = makeRootSession()
        let sessionBMeta = SessionMeta(
            id: "root-2",
            title: "Second Session",
            workspacePath: "/tmp/workspace-b",
            providerId: "anthropic",
            model: "claude-sonnet-4-5",
            autoApprove: true,
            createdAt: "2026-12-29T03:05:00Z",
            updatedAt: "2026-12-29T03:05:00Z"
        )
        let sessionB = SessionDetailResponse(
            meta: sessionBMeta,
            status: .idle,
            pendingApprovals: [],
            contextUsage: ContextUsage(usedTokens: 500, contextWindow: 200_000, ratio: 0.0025),
            events: [
                SessionEvent(seq: 1, ts: "2026-12-29T03:05:00Z", payload: .userMessage(UserMessagePayload(text: "Hello B"))),
            ]
        )
        await api.seedSession(sessionA)
        await api.seedSession(sessionB)

        let store = AppStore(client: api, daemonManager: nil, userDefaults: makeIsolatedDefaults())
        await store.connectToDaemon()
        #expect(store.activeSession?.meta.id == "root-1")

        // 1. Hold compaction of root-1 while switching to root-2
        let compactGate = AsyncGate()
        await api.setCompactGate(compactGate)
        let compactTask = Task { await store.compactActiveSession() }
        await compactGate.waitUntilEntered()

        await store.selectSession(id: "root-2")
        #expect(store.activeSession?.meta.id == "root-2")
        #expect(store.activeContextUsage.usedTokens == 500)

        await compactGate.release()
        await compactTask.value

        // Session B must NOT be polluted by Session A's compaction event or context usage
        #expect(store.activeSession?.meta.id == "root-2")
        #expect(store.activeContextUsage.usedTokens == 500)
        #expect(!store.transcriptItems.contains(where: {
            if case .contextCompacted = $0 { return true }
            return false
        }))

        // 2. Rapid session switch: start slow load of root-1, then quickly switch back to root-2
        await api.setCompactGate(nil)
        let slowAGate = AsyncGate()
        await api.setGetSessionGate(for: "root-1", gate: slowAGate)

        let loadATask = Task { await store.selectSession(id: "root-1") }
        await slowAGate.waitUntilEntered()

        // While root-1 is in flight, switch back to root-2
        await store.selectSession(id: "root-2")
        #expect(store.selectedSessionId == "root-2")
        #expect(store.activeSession?.meta.id == "root-2")

        // Release slow root-1 response -> must be discarded
        await slowAGate.release()
        await loadATask.value

        #expect(store.selectedSessionId == "root-2")
        #expect(store.activeSession?.meta.id == "root-2")
        #expect(store.transcriptItems.count == 1)
    }

    @Test("Per-session 404 on SSE stream does not flip global daemonStatus offline and child stream handles toolCallDelta")
    func stream404KeepsDaemonOnlineAndChildToolCallDelta() async {
        let api = FakeDaemonAPI()
        let root = makeRootSession()
        let childMeta = SessionMeta(
            id: "child-stream-1",
            title: "smith subtask",
            workspacePath: "/tmp/workspace-a",
            providerId: "deepseek",
            model: "deepseek-chat",
            parentSessionId: "root-1",
            crewMember: .smith,
            createdAt: "2026-12-29T03:00:00Z",
            updatedAt: "2026-12-29T03:00:00Z"
        )
        let childDetail = SessionDetailResponse(meta: childMeta, status: .running, events: [])
        await api.seedSession(root)
        await api.seedSession(childDetail)

        await api.setScriptedStream(for: "root-1") { cont in
            cont.finish(throwing: NavisClientError.httpError(statusCode: 404, message: "Session deleted", code: "NOT_FOUND"))
        }
        await api.setScriptedStream(for: "child-stream-1") { cont in
            cont.yield(.toolCallDelta(SSEToolCallDelta(turnId: "ct1", callId: "tc1", toolName: "grep_search", argsDelta: "{\"pattern\":\"foo\"}")))
            cont.finish()
        }

        let store = AppStore(client: api, daemonManager: nil, userDefaults: makeIsolatedDefaults())
        await store.connectToDaemon()
        // Allow stream task to receive 404
        try? await Task.sleep(nanoseconds: 50_000_000)

        #expect(store.daemonStatus.isOnline == true)
        #expect(store.errorMessage?.contains("404") == true)

        await store.toggleSubagentExpanded(childSessionId: "child-stream-1")
        try? await Task.sleep(nanoseconds: 50_000_000)
        #expect(store.subagentStates["child-stream-1"]?.liveStream.toolCalls.first?.toolName == "grep_search")
        #expect(store.subagentStates["child-stream-1"]?.liveStream.toolCalls.first?.argsBuffer == "{\"pattern\":\"foo\"}")
    }

    @Test("handleApplicationWillTerminate distinguishes quitAppOnly (keeps daemon) vs quitAppAndStopDaemon (stops daemon)")
    func terminateDistinguishesQuitOnlyVsQuitAndStopDaemon() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("navis-h25-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let daemonScript = tmpDir.appendingPathComponent("fake-navisd.sh")
        let script = """
        #!/bin/sh
        trap 'rm -f "$NAVIS_HOME/daemon.json"; exit 0' TERM INT
        printf '{"pid":%d,"host":"127.0.0.1","port":4788,"token":"tok-h25","startedAt":"2026-12-29T00:00:00Z","version":"0.1.0"}' "$$" > "$NAVIS_HOME/daemon.json"
        while true; do sleep 0.1; done
        """
        try script.write(to: daemonScript, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: daemonScript.path)

        let daemonJSONURL = tmpDir.appendingPathComponent("daemon.json")
        let stubConfig = URLSessionConfiguration.ephemeral
        stubConfig.protocolClasses = [AppStoreDaemonURLProtocol.self]
        let stubSession = URLSession(configuration: stubConfig)
        defer { stubSession.invalidateAndCancel() }

        AppStoreDaemonURLProtocol.setHandler { req in
            guard let data = try? Data(contentsOf: daemonJSONURL),
                  let info = try? JSONDecoder().decode(DaemonInfo.self, from: data)
            else {
                throw URLError(.cannotConnectToHost)
            }
            let body = #"{"ok":true,"version":"0.1.0","pid":\#(info.pid),"port":\#(info.port),"activeSessions":0,"mcpSummary":{"total":0,"connected":0,"errored":0}}"#
            return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(body.utf8))
        }
        defer { AppStoreDaemonURLProtocol.setHandler(nil) }

        let daemonMgr = DaemonProcessManager(
            navisHomeURL: tmpDir,
            session: stubSession,
            environment: ["NAVIS_DAEMON_BIN": daemonScript.path],
            bundleResourceURL: nil,
            devRepoRootURL: nil,
            healthTimeout: 5.0,
            pollIntervalNanoseconds: 50_000_000
        )
        defer { Task { await daemonMgr.stopSpawnedDaemonIfRunning() } }

        let fakeAPI = FakeDaemonAPI()
        await fakeAPI.setHealthResponse(HealthResponse(ok: true, version: "0.1.0", pid: 1, port: 4788, activeSessions: 0))

        let store = AppStore(
            client: nil,
            daemonManager: daemonMgr,
            userDefaults: makeIsolatedDefaults(),
            clientFactory: { _ in fakeAPI }
        )

        await store.connectToDaemon()
        #expect(await daemonMgr.didSpawnCurrentDaemon == true)

        // 1. Default / .quitAppOnly MUST keep navisd alive even when activeSessions == 0
        await store.handleApplicationWillTerminate(policy: .quitAppOnly)
        #expect(await daemonMgr.didSpawnCurrentDaemon == true)

        // 2. .quitAppAndStopDaemon gracefully stops navisd before GUI exit
        await store.handleApplicationWillTerminate(policy: .quitAppAndStopDaemon)
        #expect(await daemonMgr.didSpawnCurrentDaemon == false)
        #expect(await daemonMgr.probeCurrentDaemon() == nil)
    }

    @Test("stopDaemon, restartDaemon, and refreshDaemonHealth manage daemon lifecycle and menuBarState stably")
    func menuBarDaemonControlsAndStableIndicator() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("navis-menubar-ctrl-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let counterFile = tmpDir.appendingPathComponent("launch-counter.txt")
        let daemonScript = tmpDir.appendingPathComponent("restartable-navisd.sh")
        let script = """
        #!/bin/sh
        count=0
        if [ -f "\(counterFile.path)" ]; then
          count=$(cat "\(counterFile.path)")
        fi
        count=$((count + 1))
        echo "$count" > "\(counterFile.path)"
        port=$((4790 + count))
        trap 'rm -f "$NAVIS_HOME/daemon.json"; exit 0' TERM INT
        printf '{"pid":%d,"host":"127.0.0.1","port":%d,"token":"tok-%d","startedAt":"2026-12-29T00:00:00Z","version":"0.1.0"}' "$$" "$port" "$count" > "$NAVIS_HOME/daemon.json"
        while true; do sleep 0.1; done
        """
        try script.write(to: daemonScript, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: daemonScript.path)

        let daemonJSONURL = tmpDir.appendingPathComponent("daemon.json")
        let stubConfig = URLSessionConfiguration.ephemeral
        stubConfig.protocolClasses = [AppStoreDaemonURLProtocol.self]
        let stubSession = URLSession(configuration: stubConfig)
        defer { stubSession.invalidateAndCancel() }

        AppStoreDaemonURLProtocol.setHandler { req in
            guard let data = try? Data(contentsOf: daemonJSONURL),
                  let info = try? JSONDecoder().decode(DaemonInfo.self, from: data)
            else {
                throw URLError(.cannotConnectToHost)
            }
            let body = #"{"ok":true,"version":"0.1.0","pid":\#(info.pid),"port":\#(info.port),"activeSessions":0,"mcpSummary":{"total":0,"connected":0,"errored":0}}"#
            return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(body.utf8))
        }
        defer { AppStoreDaemonURLProtocol.setHandler(nil) }

        let daemonMgr = DaemonProcessManager(
            navisHomeURL: tmpDir,
            session: stubSession,
            environment: ["NAVIS_DAEMON_BIN": daemonScript.path],
            bundleResourceURL: nil,
            devRepoRootURL: nil,
            healthTimeout: 5.0,
            pollIntervalNanoseconds: 50_000_000
        )
        defer { Task { await daemonMgr.stopSpawnedDaemonIfRunning() } }

        let fakeAPI = FakeDaemonAPI()
        await fakeAPI.seedSession(makeRootSession())
        let store = AppStore(
            client: nil,
            daemonManager: daemonMgr,
            userDefaults: makeIsolatedDefaults(),
            clientFactory: { _ in fakeAPI }
        )

        await store.connectToDaemon()
        let firstPort = store.daemonInfo?.port
        #expect(firstPort == 4791)
        #expect(store.menuBarState.indicator == .onlineIdle)
        #expect(store.menuBarState.daemonStatusTitle == "Daemon: Running (:4791 · v0.1.0)")

        // Streaming token deltas MUST NOT alter discrete menuBarState (macos.tray.stable)
        store.applySSEEvent(.sessionStatus(.running))
        let runningSnapshot = store.menuBarState
        #expect(runningSnapshot.indicator == .running)
        store.applySSEEvent(.textDelta(SSETextDelta(turnId: "t1", delta: "chunk-1")))
        store.applySSEEvent(.thinkingDelta(SSEThinkingDelta(turnId: "t1", delta: "thought-1")))
        #expect(store.menuBarState == runningSnapshot)

        // Stop Daemon transitions cleanly to offline without setting errorMessage
        let stopped = await store.stopDaemon()
        #expect(stopped == true)
        #expect(store.daemonStatus == .offline("Daemon stopped"))
        #expect(store.errorMessage == nil)
        #expect(store.menuBarState.indicator == .offline)
        #expect(store.menuBarState.toggleDaemonTitle == "Start Daemon")

        // Start Daemon brings up a fresh process
        await store.startDaemon()
        #expect(store.daemonStatus == .online(version: "0.1.0", port: 4792))
        #expect(store.menuBarState.indicator == .onlineIdle)

        // Restart Daemon stops port 4792 and launches port 4793
        await store.restartDaemon()
        #expect(store.daemonStatus == .online(version: "0.1.0", port: 4793))
        #expect(store.daemonInfo?.token == "tok-3")

        // External daemon stop is detected by refreshDaemonHealth without crashing
        try await daemonMgr.stopDaemon(timeout: 3.0)
        await store.refreshDaemonHealth()
        #expect(store.daemonStatus.isOnline == false)
        #expect(store.menuBarState.indicator == .offline)
    }

    @Test("Settings write methods return false on API errors, refresh config on deleteSecret, and align fallback model with defaultProviderId (H26, #13-15)")
    func settingsWriteResultsAndDefaultModelFallback() async {
        let api = FakeDaemonAPI()
        let store = AppStore(client: api, daemonManager: nil, userDefaults: makeIsolatedDefaults())
        await store.connectToDaemon()

        // Failure paths return false and populate errorMessage
        let err = NavisClientError.httpError(statusCode: 400, message: "Invalid config", code: "INVALID_CONFIG")
        await api.setWriteErrors(
            patchConfig: err,
            putSecret: err,
            deleteSecret: err,
            addMCP: err,
            patchMCP: err
        )

        let provFailed = await store.saveProviders([], defaultProviderId: nil, defaultModelId: nil)
        #expect(provFailed == false)
        #expect(store.errorMessage?.contains("Invalid config") == true)

        let secretFailed = await store.saveSecret(key: "K", value: "V")
        #expect(secretFailed == false)

        let delSecretFailed = await store.deleteSecret(key: "K")
        #expect(delSecretFailed == false)

        let addMCPFailed = await store.addMCPServer(.stdio(StdioMCPServerConfig(id: "m1", command: "npx")))
        #expect(addMCPFailed == false)

        let updateMCPFailed = await store.updateMCPServer(id: "m1", .stdio(StdioMCPServerConfig(id: "m1", command: "npx")))
        #expect(updateMCPFailed == false)

        // Success paths return true, clear errorMessage, send .clear for nil defaults, and refreshConfig on deleteSecret
        await api.setWriteErrors()
        let provOk = await store.saveProviders([], defaultProviderId: nil, defaultModelId: nil)
        #expect(provOk == true)
        #expect(store.errorMessage == nil)
        let lastPatch = await api.patchedConfigs.last
        #expect(lastPatch?.defaultProviderId == .clear)
        #expect(lastPatch?.defaultModelId == .clear)

        let cfgCallsBeforeDelete = await api.getConfigCallCount
        let delOk = await store.deleteSecret(key: "DEEPSEEK_API_KEY")
        #expect(delOk == true)
        let cfgCallsAfterDelete = await api.getConfigCallCount
        #expect(cfgCallsAfterDelete == cfgCallsBeforeDelete + 1)

        // createNewSession resolves fallback model from defaultProviderId ("anthropic"), NOT providers.first ("deepseek")
        let anthropicOnlyDefault = ConfigResponse(
            config: NavisConfig(
                providers: store.config.providers,
                defaultProviderId: "anthropic",
                defaultModelId: nil
            ),
            secrets: store.secrets
        )
        await api.setConfigResponse(anthropicOnlyDefault)
        await store.refreshConfig()
        await store.createNewSession(workspacePath: "/tmp/ws-default-check")

        let created = await api.createdRequests.last
        #expect(created?.providerId == "anthropic")
        #expect(created?.model == "claude-sonnet-4-5")
    }

    @Test("Compacting status locks composer, keeps composerMode at followup (never steer), and unlocks on idle")
    func compactingStatusLocksComposerWithoutSteer() async {
        let api = FakeDaemonAPI()
        await api.seedSession(makeRootSession())
        let store = AppStore(client: api, daemonManager: nil, userDefaults: makeIsolatedDefaults())
        await store.connectToDaemon()

        store.applySSEEvent(.sessionStatus(.compacting))
        #expect(store.activeSessionStatus == .compacting)
        #expect(store.isActiveSessionCompacting == true)
        #expect(store.isComposerLocked == true)
        #expect(store.composerMode == .followup)
        #expect(store.canCancelActiveTurn == false)
        #expect(store.sessions.first?.status == .compacting)
        #expect(store.activeSession?.status == .compacting)

        // Attempting to submit while compacting is blocked client-side (avoids 409 SESSION_BUSY).
        store.composerText = "Message during compaction"
        await store.sendComposerMessage()
        let postedCount = await api.postedMessages.count
        #expect(postedCount == 0)

        // Returning to idle unlocks composer cleanly.
        store.applySSEEvent(.sessionStatus(.idle))
        #expect(store.activeSessionStatus == .idle)
        #expect(store.isActiveSessionCompacting == false)
        #expect(store.isComposerLocked == false)
    }

    @Test("Blocks allow_session when sessionGrantLabel is nil (compound shell parity with ApprovalGate)")
    func compoundShellApprovalBlocksAllowSession() async {
        let api = FakeDaemonAPI()
        await api.seedSession(makeRootSession())
        let store = AppStore(client: api, daemonManager: nil, userDefaults: makeIsolatedDefaults())
        await store.connectToDaemon()

        let compoundApproval = PendingApproval(
            approvalId: "ap-compound",
            callId: "c-compound",
            toolName: "run_shell",
            args: ["command": "pnpm build && pnpm test"],
            riskTier: .exec,
            nonBypassable: false,
            reason: "Compound shell command",
            sessionGrantLabel: nil
        )
        #expect(compoundApproval.allowsSessionGrant == false)

        store.applySSEEvent(.approvalRequired(compoundApproval))
        await store.resolveApproval(compoundApproval, decision: .allowSession)
        let resolvedAfterBlock = await api.resolvedApprovals.count
        #expect(resolvedAfterBlock == 0)
        #expect(store.pendingApprovals.count == 1)
        #expect(store.errorMessage != nil)

        // Allow Once succeeds and clears the approval.
        await store.resolveApproval(compoundApproval, decision: .allowOnce)
        let resolved = await api.resolvedApprovals
        #expect(resolved.count == 1)
        #expect(resolved[0].decision == .allowOnce)
        #expect(store.pendingApprovals.isEmpty)
    }

    @Test("Repeated clean-EOF SSE closures surface offline daemonStatus and visible errorMessage")
    func repeatedCleanEOFSurfacesOfflineStatus() async {
        let api = FakeDaemonAPI()
        await api.seedSession(makeRootSession())
        await api.setScriptedStream(for: "root-1") { cont in
            cont.finish()
        }

        let store = AppStore(
            client: api,
            daemonManager: nil,
            userDefaults: makeIsolatedDefaults(),
            streamReconnectBaseDelayNanoseconds: 1_000_000
        )
        await store.connectToDaemon()

        // Wait up to 2 seconds for 6 clean-EOF iterations (1ms..4ms delays) to transition offline.
        for _ in 0..<100 {
            if !store.daemonStatus.isOnline { break }
            try? await Task.sleep(nanoseconds: 20_000_000)
        }

        #expect(store.daemonStatus.isOnline == false)
        if case .offline(let reason) = store.daemonStatus {
            #expect(reason.contains("Disconnected"))
        } else {
            Issue.record("Expected daemonStatus to transition to .offline after repeated clean EOFs")
        }
        #expect(store.errorMessage?.contains("Disconnected") == true)
    }
}
