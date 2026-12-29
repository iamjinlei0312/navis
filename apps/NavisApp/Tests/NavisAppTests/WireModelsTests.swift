import Foundation
import NavisKit
import Testing

@Suite("Wire Models Alignment Tests")
struct WireModelsTests {
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    @Test("Round-trips all 17 durable SessionEvent variants matching @navis/shared")
    func allDurableSessionEventsRoundTrip() throws {
        let ts = "2026-12-29T03:00:00.000Z"
        let events: [SessionEvent] = [
            SessionEvent(seq: 1, ts: ts, payload: .sessionCreated(SessionCreatedPayload(
                title: "Audit repo",
                workspacePath: "/tmp/demo",
                providerId: "deepseek",
                model: "deepseek-chat",
                autoApprove: false,
                parentSessionId: nil,
                crewMember: nil
            ))),
            SessionEvent(seq: 2, ts: ts, payload: .sessionModelChanged(SessionModelChangedPayload(
                providerId: "anthropic",
                model: "claude-sonnet-4-5",
                previousProviderId: "deepseek",
                previousModel: "deepseek-chat"
            ))),
            SessionEvent(seq: 3, ts: ts, payload: .turnStart(TurnStartPayload(turnId: "turn-1"))),
            SessionEvent(seq: 4, ts: ts, payload: .userMessage(UserMessagePayload(text: "Scan repo", source: .user))),
            SessionEvent(seq: 5, ts: ts, payload: .assistantMessage(AssistantMessagePayload(
                text: "Scanning now",
                thinking: "I should list files first",
                thinkingProvider: .anthropic,
                toolCalls: [ToolCallRecord(callId: "c1", toolName: "list_dir", args: ["path": "."])],
                usage: TokenUsage(promptTokens: 100, completionTokens: 25, totalTokens: 125, reasoningTokens: 10),
                providerId: "anthropic",
                model: "claude-sonnet-4-5"
            ))),
            SessionEvent(seq: 6, ts: ts, payload: .toolCall(ToolCallPayload(
                callId: "c1",
                toolName: "run_shell",
                args: ["command": "pnpm test"],
                source: .builtin,
                riskTier: .exec
            ))),
            SessionEvent(seq: 7, ts: ts, payload: .toolApprovalRequested(ToolApprovalRequestedPayload(
                approvalId: "ap-1",
                callId: "c1",
                toolName: "run_shell",
                args: ["command": "pnpm test"],
                source: .builtin,
                riskTier: .exec,
                nonBypassable: false,
                reason: "Shell execution",
                preview: "$ pnpm test",
                sessionGrantLabel: "pnpm",
                childSessionId: "child-1",
                crewMember: .trinity
            ))),
            SessionEvent(seq: 8, ts: ts, payload: .toolApprovalResolved(ToolApprovalResolvedPayload(
                approvalId: "ap-1",
                decision: .allowOnce,
                note: nil
            ))),
            SessionEvent(seq: 9, ts: ts, payload: .toolResult(ToolResultPayload(
                callId: "c1",
                toolName: "run_shell",
                ok: true,
                output: "all green",
                truncated: false,
                durationMs: 142.5
            ))),
            SessionEvent(seq: 10, ts: ts, payload: .skillLoaded(SkillLoadedPayload(
                name: "repo-audit",
                path: "/tmp/demo/.navis/skills/repo-audit/SKILL.md",
                content: "# Repo Audit"
            ))),
            SessionEvent(seq: 11, ts: ts, payload: .subagentSpawned(SubagentSpawnedPayload(
                callId: "c2",
                childSessionId: "child-1",
                crewMember: .smith,
                prompt: "Find all tests"
            ))),
            SessionEvent(seq: 12, ts: ts, payload: .subagentProgress(SubagentProgressPayload(
                callId: "c2",
                childSessionId: "child-1",
                crewMember: .smith,
                statusText: "Searching packages/",
                step: 2
            ))),
            SessionEvent(seq: 13, ts: ts, payload: .subagentCompleted(SubagentCompletedPayload(
                callId: "c2",
                childSessionId: "child-1",
                crewMember: .smith,
                ok: true,
                summary: "Found 4 test suites",
                usage: TokenUsage(promptTokens: 50, completionTokens: 20, totalTokens: 70),
                durationMs: 850
            ))),
            SessionEvent(seq: 14, ts: ts, payload: .contextCompacted(ContextCompactedPayload(
                summary: "Goal: audit repo",
                compactedThroughSeq: 13,
                tokensBefore: 105_000,
                tokensAfter: 12_000
            ))),
            SessionEvent(seq: 15, ts: ts, payload: .turnEnd(TurnEndPayload(
                turnId: "turn-1",
                steps: 3,
                usage: TokenUsage(promptTokens: 300, completionTokens: 80, totalTokens: 380),
                contextUsage: ContextUsage(usedTokens: 12_400, contextWindow: 128_000, ratio: 0.096875),
                finishReason: "stop"
            ))),
            SessionEvent(seq: 16, ts: ts, payload: .turnError(TurnErrorPayload(
                turnId: "turn-2",
                message: "Rate limited",
                code: "RATE_LIMIT"
            ))),
            SessionEvent(seq: 17, ts: ts, payload: .turnCancelled(TurnCancelledPayload(
                turnId: "turn-3",
                reason: "User pressed stop"
            ))),
        ]

        let data = try encoder.encode(events)
        let decoded = try decoder.decode([SessionEvent].self, from: data)
        #expect(decoded == events)
        #expect(decoded.count == 17)
    }

    @Test("Decodes flattened SessionSummary and nested SessionDetailResponse from @navis/shared JSON")
    func sessionDTOsDecoding() throws {
        let summaryJSON = """
        {
          "id": "sess-1",
          "title": "梳理项目并检查依赖",
          "workspacePath": "/Users/demo/project",
          "providerId": "deepseek",
          "model": "deepseek-chat",
          "autoApprove": false,
          "createdAt": "2026-12-29T03:00:00Z",
          "updatedAt": "2026-12-29T03:05:00Z",
          "status": "awaiting_approval",
          "contextUsage": { "usedTokens": 23040, "contextWindow": 128000, "ratio": 0.18 }
        }
        """
        let summary = try decoder.decode(SessionSummary.self, from: Data(summaryJSON.utf8))
        #expect(summary.id == "sess-1")
        #expect(summary.status == .awaitingApproval)
        #expect(summary.contextUsage.percentageInt == 18)
        #expect(summary.meta.workspacePath == "/Users/demo/project")

        let detailJSON = """
        {
          "meta": {
            "id": "sess-1",
            "title": "梳理项目并检查依赖",
            "workspacePath": "/Users/demo/project",
            "providerId": "deepseek",
            "model": "deepseek-chat",
            "autoApprove": false,
            "createdAt": "2026-12-29T03:00:00Z",
            "updatedAt": "2026-12-29T03:05:00Z"
          },
          "status": "awaiting_approval",
          "pendingApprovals": [
            {
              "approvalId": "ap-9",
              "callId": "call-9",
              "toolName": "read_file",
              "args": { "path": "/Users/demo/.navis/secrets.json" },
              "riskTier": "read",
              "nonBypassable": true,
              "reason": "Protected NAVIS_HOME file",
              "crewMember": "seraph"
            }
          ],
          "contextUsage": { "usedTokens": 23040, "contextWindow": 128000, "ratio": 0.18 },
          "events": []
        }
        """
        let detail = try decoder.decode(SessionDetailResponse.self, from: Data(detailJSON.utf8))
        #expect(detail.meta.id == "sess-1")
        #expect(detail.pendingApprovals.count == 1)
        #expect(detail.pendingApprovals[0].isNonBypassable == true)
        #expect(detail.pendingApprovals[0].crewMember == .seraph)
    }

    @Test("Decodes HealthResponse, ConfigResponse, MCPServerStatus, Skills, and ApiErrorResponse")
    func restDTOsDecoding() throws {
        let healthJSON = """
        {
          "ok": true,
          "version": "0.1.0",
          "pid": 12345,
          "port": 4721,
          "activeSessions": 2,
          "mcpSummary": { "total": 2, "connected": 1, "errored": 1 }
        }
        """
        let health = try decoder.decode(HealthResponse.self, from: Data(healthJSON.utf8))
        #expect(health.ok == true)
        #expect(health.mcpSummary.connected == 1)
        #expect(health.mcpSummary.errored == 1)

        let configJSON = """
        {
          "config": {
            "providers": [
              {
                "id": "deepseek",
                "name": "DeepSeek",
                "type": "openai-compat",
                "baseUrl": "https://api.deepseek.com/v1",
                "apiKeySecret": "DEEPSEEK_API_KEY",
                "models": [
                  { "id": "deepseek-chat", "label": "DeepSeek V3", "contextWindow": 128000 },
                  { "id": "deepseek-reasoner", "contextWindow": 128000 }
                ]
              }
            ],
            "defaultProviderId": "deepseek",
            "defaultModelId": "deepseek-chat",
            "mcpServers": [
              { "id": "git", "transport": "stdio", "command": "npx", "args": ["-y", "mcp-git"], "enabled": true },
              { "id": "remote", "transport": "http", "url": "http://127.0.0.1:8080/mcp", "headers": { "Authorization": "Bearer ${MCP_TOKEN}" }, "enabled": false }
            ],
            "skillPaths": [],
            "disabledSkills": ["old-skill"],
            "defaultAutoApprove": false
          },
          "secrets": [
            { "key": "DEEPSEEK_API_KEY", "configured": true, "last4": "9f2a" }
          ]
        }
        """
        let cfg = try decoder.decode(ConfigResponse.self, from: Data(configJSON.utf8))
        #expect(cfg.config.providers.count == 1)
        #expect(cfg.config.providers[0].models.count == 2)
        #expect(cfg.config.mcpServers.count == 2)
        if case .http(let httpCfg) = cfg.config.mcpServers[1] {
            #expect(httpCfg.headers?["Authorization"] == "Bearer ${MCP_TOKEN}")
            #expect(httpCfg.enabled == false)
        } else {
            Issue.record("Expected HTTP MCP config at index 1")
        }
        #expect(cfg.secrets[0].last4 == "9f2a")

        let mcpStatusJSON = """
        [
          {
            "config": { "id": "git", "transport": "stdio", "command": "npx", "enabled": true },
            "status": "connected",
            "tools": [
              { "name": "status", "registeredName": "mcp__git__status", "description": "Git status" }
            ]
          }
        ]
        """
        let mcpList = try decoder.decode([MCPServerStatus].self, from: Data(mcpStatusJSON.utf8))
        #expect(mcpList.count == 1)
        #expect(mcpList[0].tools[0].registeredName == "mcp__git__status")

        let apiErrJSON = """
        { "error": { "code": "SESSION_BUSY", "message": "Session is awaiting approval" } }
        """
        let apiErr = try decoder.decode(ApiErrorResponse.self, from: Data(apiErrJSON.utf8))
        #expect(apiErr.error.code == "SESSION_BUSY")
        #expect(apiErr.error.message == "Session is awaiting approval")
    }

    @Test("Decodes all 7 SSEEvent variants from SSEFrames")
    func sseEventFramesDecoding() throws {
        let samples: [(String?, String)] = [
            ("thinking.delta", #"{"type":"thinking.delta","turnId":"t1","delta":"hmm"}"#),
            ("text.delta", #"{"type":"text.delta","turnId":"t1","delta":"hello"}"#),
            ("tool.call.delta", #"{"type":"tool.call.delta","turnId":"t1","callId":"c1","toolName":"read_file","argsDelta":"{\"path\":"}"#),
            ("approval.required", #"{"type":"approval.required","approval":{"approvalId":"a1","callId":"c1","toolName":"run_shell","args":{"command":"ls"},"riskTier":"exec","nonBypassable":false}}"#),
            ("session.status", #"{"type":"session.status","status":"running"}"#),
            ("context.usage", #"{"type":"context.usage","usage":{"usedTokens":500,"contextWindow":1000,"ratio":0.5}}"#),
            ("session.event", #"{"type":"session.event","event":{"seq":3,"ts":"2026-12-29T03:00:00Z","type":"turn.start","payload":{"turnId":"t1"}}}"#),
        ]

        var decoded: [SSEEvent] = []
        for (idx, sample) in samples.enumerated() {
            let frame = SSEFrame(event: sample.0, data: sample.1, id: "\(idx + 1)")
            decoded.append(try SSEEvent.decode(from: frame))
        }

        guard case .thinkingDelta(let td) = decoded[0] else {
            Issue.record("Expected thinkingDelta"); return
        }
        #expect(td.delta == "hmm")

        guard case .textDelta(let txt) = decoded[1] else {
            Issue.record("Expected textDelta"); return
        }
        #expect(txt.delta == "hello")

        guard case .toolCallDelta(let tc) = decoded[2] else {
            Issue.record("Expected toolCallDelta"); return
        }
        #expect(tc.toolName == "read_file")

        guard case .approvalRequired(let ap) = decoded[3] else {
            Issue.record("Expected approvalRequired"); return
        }
        #expect(ap.approvalId == "a1")

        guard case .sessionStatus(let st) = decoded[4] else {
            Issue.record("Expected sessionStatus"); return
        }
        #expect(st == .running)

        guard case .contextUsage(let cu) = decoded[5] else {
            Issue.record("Expected contextUsage"); return
        }
        #expect(cu.percentageInt == 50)

        guard case .sessionEvent(let se) = decoded[6] else {
            Issue.record("Expected sessionEvent"); return
        }
        #expect(se.seq == 3)
        #expect(se.type == "turn.start")
    }

    @Test("PatchConfigRequest tri-state encodes unchanged (omitted), clear (explicit null), and set values")
    func patchConfigRequestTriStateEncoding() throws {
        let unchangedReq = PatchConfigRequest(defaultAutoApprove: true)
        let unchangedObj = try JSONSerialization.jsonObject(with: try encoder.encode(unchangedReq)) as? [String: Any]
        #expect(unchangedObj?["defaultAutoApprove"] as? Bool == true)
        #expect(unchangedObj?.keys.contains("defaultProviderId") == false)
        #expect(unchangedObj?.keys.contains("defaultModelId") == false)

        let clearReq = PatchConfigRequest(
            providers: [],
            defaultProviderId: .clear,
            defaultModelId: .clear
        )
        let clearData = try encoder.encode(clearReq)
        let clearObj = try JSONSerialization.jsonObject(with: clearData) as? [String: Any]
        #expect(clearObj?.keys.contains("defaultProviderId") == true)
        #expect(clearObj?["defaultProviderId"] is NSNull)
        #expect(clearObj?.keys.contains("defaultModelId") == true)
        #expect(clearObj?["defaultModelId"] is NSNull)

        let decodedClear = try decoder.decode(PatchConfigRequest.self, from: clearData)
        #expect(decodedClear.defaultProviderId == .clear)
        #expect(decodedClear.defaultModelId == .clear)

        let setReq = PatchConfigRequest(
            defaultProviderId: .set("deepseek"),
            defaultModelId: .set("deepseek-chat")
        )
        let setData = try encoder.encode(setReq)
        let decodedSet = try decoder.decode(PatchConfigRequest.self, from: setData)
        #expect(decodedSet.defaultProviderId == .set("deepseek"))
        #expect(decodedSet.defaultModelId == .set("deepseek-chat"))
    }

    @Test("PatchMCPServerRequest encodes explicit empty args/env/headers on edit so cleared fields do not resurrect")
    func patchMCPServerRequestExplicitEmptyCollections() throws {
        let stdioPatch = PatchMCPServerRequest(from: .stdio(StdioMCPServerConfig(
            id: "git",
            command: "npx",
            args: nil,
            env: nil,
            enabled: true
        )))
        let stdioObj = try JSONSerialization.jsonObject(with: try encoder.encode(stdioPatch)) as? [String: Any]
        #expect((stdioObj?["args"] as? [String])?.isEmpty == true)
        #expect((stdioObj?["env"] as? [String: String])?.isEmpty == true)

        let httpPatch = PatchMCPServerRequest(from: .http(HttpMCPServerConfig(
            id: "remote",
            url: "http://127.0.0.1:8080/mcp",
            headers: nil,
            enabled: true
        )))
        let httpObj = try JSONSerialization.jsonObject(with: try encoder.encode(httpPatch)) as? [String: Any]
        #expect((httpObj?["headers"] as? [String: String])?.isEmpty == true)
    }

    @Test("DaemonInfo decodes optional host, defaults to 127.0.0.1, and brackets IPv6 literals")
    func daemonInfoHostAndIPv6BaseURL() throws {
        let legacyJSON = #"{"pid":10,"port":4721,"token":"t","startedAt":"2026-12-29T00:00:00Z","version":"0.1.0"}"#
        let legacy = try decoder.decode(DaemonInfo.self, from: Data(legacyJSON.utf8))
        #expect(legacy.host == nil)
        #expect(legacy.resolvedHost == "127.0.0.1")
        #expect(legacy.baseURL?.absoluteString == "http://127.0.0.1:4721")

        let ipv6JSON = #"{"pid":10,"host":"::1","port":4721,"token":"t","startedAt":"2026-12-29T00:00:00Z","version":"0.1.0"}"#
        let ipv6 = try decoder.decode(DaemonInfo.self, from: Data(ipv6JSON.utf8))
        #expect(ipv6.host == "::1")
        #expect(ipv6.urlHost == "[::1]")
        #expect(ipv6.baseURL?.absoluteString == "http://[::1]:4721")

        let bracketed = DaemonInfo(pid: 10, host: "[::1]", port: 4721, token: "t", startedAt: "now", version: "0.1.0")
        #expect(bracketed.urlHost == "[::1]")
        #expect(bracketed.baseURL?.absoluteString == "http://[::1]:4721")
    }

    @Test("TranscriptBuilder marks unresolved tool calls and subagents terminated on turn.cancelled / turn.error / turn.end")
    func transcriptBuilderFinalizesCancelledAndErroredInvocations() {
        let ts = "2026-12-29T04:00:00Z"
        let events: [SessionEvent] = [
            SessionEvent(seq: 1, ts: ts, payload: .toolCall(ToolCallPayload(
                callId: "c-done",
                toolName: "list_dir",
                args: [:],
                source: .builtin,
                riskTier: .read
            ))),
            SessionEvent(seq: 2, ts: ts, payload: .toolResult(ToolResultPayload(
                callId: "c-done",
                toolName: "list_dir",
                ok: true,
                output: "ok",
                durationMs: 12
            ))),
            SessionEvent(seq: 3, ts: ts, payload: .toolCall(ToolCallPayload(
                callId: "c-cancel",
                toolName: "run_shell",
                args: ["command": "sleep 60"],
                source: .builtin,
                riskTier: .exec
            ))),
            SessionEvent(seq: 4, ts: ts, payload: .subagentSpawned(SubagentSpawnedPayload(
                childSessionId: "child-cancel",
                crewMember: .smith,
                prompt: "Explore repo"
            ))),
            SessionEvent(seq: 5, ts: ts, payload: .turnCancelled(TurnCancelledPayload(turnId: "t1", reason: "User stopped"))),
            SessionEvent(seq: 6, ts: ts, payload: .toolCall(ToolCallPayload(
                callId: "c-err",
                toolName: "edit_file",
                args: [:],
                source: .builtin,
                riskTier: .write
            ))),
            SessionEvent(seq: 7, ts: ts, payload: .turnError(TurnErrorPayload(turnId: "t2", message: "LLM error"))),
            SessionEvent(seq: 8, ts: ts, payload: .toolCall(ToolCallPayload(
                callId: "c-end",
                toolName: "read_file",
                args: [:],
                source: .builtin,
                riskTier: .read
            ))),
            SessionEvent(seq: 9, ts: ts, payload: .turnEnd(TurnEndPayload(turnId: "t3", steps: 1))),
        ]

        let items = TranscriptBuilder.build(from: events)
        let tools: [String: ToolInvocationItem] = Dictionary(uniqueKeysWithValues: items.compactMap {
            if case .toolInvocation(let item) = $0 { return (item.callId, item) }
            return nil
        })

        #expect(tools["c-done"]?.result != nil)
        #expect(tools["c-done"]?.terminationState == nil)
        #expect(tools["c-cancel"]?.result == nil)
        #expect(tools["c-cancel"]?.terminationState == .cancelled)
        #expect(tools["c-err"]?.terminationState == .error)
        #expect(tools["c-end"]?.terminationState == .aborted)

        let subagent = items.compactMap { item -> SubagentCardItem? in
            if case .subagent(let card) = item { return card }
            return nil
        }.first
        #expect(subagent?.isCompleted == false)
        #expect(subagent?.terminationState == .cancelled)
    }

    @Test("ShellArgumentParser parses quoted arguments with spaces and round-trips cleanly")
    func shellArgumentParserRoundTrip() {
        let parsed = ShellArgumentParser.parse(#"-y "@modelcontextprotocol/server-filesystem" '/Users/me/My Projects' --flag=a\ b"#)
        #expect(parsed == ["-y", "@modelcontextprotocol/server-filesystem", "/Users/me/My Projects", "--flag=a b"])

        let formatted = ShellArgumentParser.format(parsed)
        #expect(ShellArgumentParser.parse(formatted) == parsed)
    }

    @Test("Decodes 4-state SessionStatus including compacting across DTOs and SSE frames")
    func compactingSessionStatusWireParity() throws {
        let summaryJSON = """
        {
          "id": "sess-compact",
          "title": "Compacting Session",
          "workspacePath": "/tmp/demo",
          "providerId": "deepseek",
          "model": "deepseek-chat",
          "autoApprove": false,
          "createdAt": "2026-12-29T03:00:00Z",
          "updatedAt": "2026-12-29T03:05:00Z",
          "status": "compacting",
          "contextUsage": { "usedTokens": 102400, "contextWindow": 128000, "ratio": 0.8 }
        }
        """
        let summary = try decoder.decode(SessionSummary.self, from: Data(summaryJSON.utf8))
        #expect(summary.status == .compacting)

        let frame = SSEFrame(event: "session.status", data: #"{"type":"session.status","status":"compacting"}"#, id: nil)
        let decoded = try SSEEvent.decode(from: frame)
        guard case .sessionStatus(let status) = decoded else {
            Issue.record("Expected .sessionStatus(.compacting)")
            return
        }
        #expect(status == .compacting)

        let roundTrip = try decoder.decode(SessionStatus.self, from: try encoder.encode(SessionStatus.compacting))
        #expect(roundTrip == .compacting)
    }

    @Test("PendingApproval.allowsSessionGrant enforces nonBypassable and non-empty sessionGrantLabel parity")
    func pendingApprovalSessionGrantPolicy() {
        let allowed = PendingApproval(
            approvalId: "ap-1",
            callId: "c-1",
            toolName: "run_shell",
            args: ["command": "pnpm test"],
            riskTier: .exec,
            nonBypassable: false,
            sessionGrantLabel: "pnpm"
        )
        #expect(allowed.allowsSessionGrant == true)

        let compoundShell = PendingApproval(
            approvalId: "ap-2",
            callId: "c-2",
            toolName: "run_shell",
            args: ["command": "pnpm build && pnpm test"],
            riskTier: .exec,
            nonBypassable: false,
            sessionGrantLabel: nil
        )
        #expect(compoundShell.allowsSessionGrant == false)

        let blankLabel = PendingApproval(
            approvalId: "ap-3",
            callId: "c-3",
            toolName: "run_shell",
            args: ["command": "ls | wc -l"],
            riskTier: .exec,
            nonBypassable: false,
            sessionGrantLabel: "   "
        )
        #expect(blankLabel.allowsSessionGrant == false)

        let nonBypassableWithLabel = PendingApproval(
            approvalId: "ap-4",
            callId: "c-4",
            toolName: "read_file",
            args: ["path": "/etc/hosts"],
            riskTier: .read,
            nonBypassable: true,
            sessionGrantLabel: "read_file"
        )
        #expect(nonBypassableWithLabel.allowsSessionGrant == false)
    }

    @Test("ToolInvocationItem.id includes seq to disambiguate duplicate callIds across turns (E-P1-6)")
    func duplicateCallIdsHaveDistinctTranscriptItemIds() {
        let ts = "2026-12-29T04:10:00Z"
        let events: [SessionEvent] = [
            SessionEvent(seq: 1, ts: ts, payload: .toolCall(ToolCallPayload(
                callId: "call_0",
                toolName: "read_file",
                args: ["path": "a.txt"],
                source: .builtin,
                riskTier: .read
            ))),
            SessionEvent(seq: 2, ts: ts, payload: .toolResult(ToolResultPayload(
                callId: "call_0",
                toolName: "read_file",
                ok: true,
                output: "A",
                durationMs: 5
            ))),
            SessionEvent(seq: 3, ts: ts, payload: .toolCall(ToolCallPayload(
                callId: "call_0",
                toolName: "read_file",
                args: ["path": "b.txt"],
                source: .builtin,
                riskTier: .read
            ))),
            SessionEvent(seq: 4, ts: ts, payload: .toolCall(ToolCallPayload(
                callId: "call_0",
                toolName: "read_file",
                args: ["path": "c.txt"],
                source: .builtin,
                riskTier: .read
            ))),
            SessionEvent(seq: 5, ts: ts, payload: .turnCancelled(TurnCancelledPayload(turnId: "t1", reason: "Stopped"))),
        ]

        let items = TranscriptBuilder.build(from: events)
        let toolItems = items.compactMap { item -> ToolInvocationItem? in
            if case .toolInvocation(let inv) = item { return inv }
            return nil
        }
        #expect(toolItems.count == 3)
        #expect(toolItems.map(\.id) == ["tool-1-call_0", "tool-3-call_0", "tool-4-call_0"])
        #expect(Set(toolItems.map(\.id)).count == 3)
        // Both unresolved calls sharing callId "call_0" must be marked cancelled
        #expect(toolItems[0].result?.output == "A")
        #expect(toolItems[0].terminationState == nil)
        #expect(toolItems[1].terminationState == .cancelled)
        #expect(toolItems[2].terminationState == .cancelled)
    }
}
