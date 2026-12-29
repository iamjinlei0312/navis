import Foundation
import NavisKit
import Testing

/// Custom `URLProtocol` for testing `NavisDaemonClient` REST + SSE streaming without network sockets.
private final class StubURLProtocol: URLProtocol, @unchecked Sendable {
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

@Suite("NavisDaemonClient HTTP & SSE Tests", .serialized)
struct NavisDaemonClientTests {
    private func makeStubSession() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubURLProtocol.self]
        return URLSession(configuration: config)
    }

    private func withStubHandler<T>(
        _ handler: @escaping @Sendable (URLRequest) throws -> (HTTPURLResponse, Data),
        operation: () async throws -> T
    ) async rethrows -> T {
        StubURLProtocol.setHandler(handler)
        defer { StubURLProtocol.setHandler(nil) }
        return try await operation()
    }

    @Test("Sends Authorization Bearer header on protected routes and omits it on /health")
    func authHeaderAndHealth() async throws {
        let session = makeStubSession()
        defer { session.invalidateAndCancel() }
        let client = NavisDaemonClient(
            baseURL: URL(string: "http://127.0.0.1:4721")!,
            token: "tok-secret-123",
            session: session,
            streamSession: session
        )

        try await withStubHandler({ req in
            let url = req.url!
            if url.path == "/health" {
                #expect(req.value(forHTTPHeaderField: "Authorization") == nil)
                let body = #"{"ok":true,"version":"0.1.0","pid":101,"port":4721,"activeSessions":0,"mcpSummary":{"total":0,"connected":0,"errored":0}}"#
                let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                return (resp, Data(body.utf8))
            }
            #expect(req.value(forHTTPHeaderField: "Authorization") == "Bearer tok-secret-123")
            #expect(url.path == "/sessions")
            #expect(url.query == "workspacePath=/tmp/demo")
            let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (resp, Data("[]".utf8))
        }) {
            let health = try await client.health()
            #expect(health.ok == true)
            let sessions = try await client.listSessions(workspacePath: "/tmp/demo")
            #expect(sessions.isEmpty)
        }
    }

    @Test("Maps 409 Conflict ApiErrorResponse to NavisClientError.conflict")
    func maps409Conflict() async {
        let session = makeStubSession()
        defer { session.invalidateAndCancel() }
        let client = NavisDaemonClient(
            baseURL: URL(string: "http://127.0.0.1:4721")!,
            token: "tok",
            session: session,
            streamSession: session
        )

        await withStubHandler({ req in
            let body = #"{"error":{"code":"SESSION_BUSY","message":"Awaiting approval"}}"#
            let resp = HTTPURLResponse(url: req.url!, statusCode: 409, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (resp, Data(body.utf8))
        }) {
            do {
                _ = try await client.postMessage(sessionId: "s1", text: "hi", mode: .followup)
                Issue.record("Expected NavisClientError.conflict")
            } catch let error as NavisClientError {
                if case .conflict(let msg, let code) = error {
                    #expect(msg == "Awaiting approval")
                    #expect(code == "SESSION_BUSY")
                } else {
                    Issue.record("Unexpected NavisClientError: \(error)")
                }
            } catch {
                Issue.record("Unexpected error: \(error)")
            }
        }
    }

    @Test("Streams SSE frames with ?afterSeq and Last-Event-ID headers")
    func streamsSSEWithAfterSeq() async throws {
        let session = makeStubSession()
        defer { session.invalidateAndCancel() }
        let client = NavisDaemonClient(
            baseURL: URL(string: "http://127.0.0.1:4721")!,
            token: "tok-sse",
            session: session,
            streamSession: session
        )

        try await withStubHandler({ req in
            let url = req.url!
            #expect(url.path == "/sessions/s1/stream")
            #expect(url.query == "afterSeq=5")
            #expect(req.value(forHTTPHeaderField: "Authorization") == "Bearer tok-sse")
            #expect(req.value(forHTTPHeaderField: "Last-Event-ID") == "5")
            let sseBody =
                ": keepalive\n\n"
                + "event: text.delta\n"
                + "data: {\"type\":\"text.delta\",\"turnId\":\"t1\",\"delta\":\"Hello\"}\n\n"
                + "id: 6\n"
                + "event: session.event\n"
                + "data: {\"type\":\"session.event\",\"event\":{\"seq\":6,\"ts\":\"2026-12-29T03:00:00Z\",\"type\":\"turn.end\",\"payload\":{\"turnId\":\"t1\",\"steps\":1}}}\n\n"
            let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "text/event-stream"])!
            return (resp, Data(sseBody.utf8))
        }) {
            var received: [SSEEvent] = []
            for try await event in client.streamSession(id: "s1", afterSeq: 5) {
                received.append(event)
            }

            try #require(received.count == 2)
            if case .textDelta(let d) = received[0] {
                #expect(d.delta == "Hello")
            } else {
                Issue.record("Expected textDelta first")
            }
            if case .sessionEvent(let e) = received[1] {
                #expect(e.seq == 6)
                #expect(e.type == "turn.end")
            } else {
                Issue.record("Expected sessionEvent second")
            }
        }
    }

    @Test("Forwards ?workspacePath query parameter on PATCH /skills/:name")
    func patchSkillForwardsWorkspacePath() async throws {
        let session = makeStubSession()
        defer { session.invalidateAndCancel() }
        let client = NavisDaemonClient(
            baseURL: URL(string: "http://127.0.0.1:4721")!,
            token: "tok-skill",
            session: session,
            streamSession: session
        )

        try await withStubHandler({ req in
            let url = req.url!
            #expect(req.httpMethod == "PATCH")
            #expect(url.path == "/skills/ws-audit")
            #expect(url.query == "workspacePath=/tmp/my-repo")
            #expect(req.value(forHTTPHeaderField: "Authorization") == "Bearer tok-skill")
            let body = #"{"name":"ws-audit","description":"Workspace audit","path":"/tmp/my-repo/.navis/skills/ws-audit/SKILL.md","enabled":false,"scope":"workspace"}"#
            let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
            return (resp, Data(body.utf8))
        }) {
            let updated = try await client.patchSkill(name: "ws-audit", enabled: false, workspacePath: "/tmp/my-repo")
            #expect(updated.name == "ws-audit")
            #expect(updated.enabled == false)
            #expect(updated.scope == .workspace)
        }
    }

    @Test("Single-percent-encodes special and non-ASCII path segments without double-encoding (H21)")
    func singlePercentEncodesSpecialAndNonASCIIPaths() async throws {
        let session = makeStubSession()
        defer { session.invalidateAndCancel() }
        let client = NavisDaemonClient(
            baseURL: URL(string: "http://127.0.0.1:4721")!,
            token: "tok-enc",
            session: session,
            streamSession: session
        )

        let lock = NSLock()
        nonisolated(unsafe) var capturedPaths: [String] = []

        try await withStubHandler({ req in
            let url = req.url!
            let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)!
            lock.lock()
            capturedPaths.append(comps.percentEncodedPath)
            lock.unlock()

            if comps.percentEncodedPath.hasPrefix("/skills/") {
                let body = #"{"name":"x","description":"d","path":"/tmp/SKILL.md","enabled":true,"content":"ok"}"#
                return (HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(body.utf8))
            }
            return (HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(#"{"ok":true}"#.utf8))
        }) {
            _ = try await client.getSkill(name: "code review")
            _ = try await client.getSkill(name: "中文/技能?a=1#b+c%20d")
            try await client.deleteMCPServer(id: "srv#1+2")
        }

        try #require(capturedPaths.count == 3)
        #expect(capturedPaths[0] == "/skills/code%20review")
        #expect(!capturedPaths[0].contains("%2520"))
        #expect(capturedPaths[1] == "/skills/%E4%B8%AD%E6%96%87%2F%E6%8A%80%E8%83%BD%3Fa%3D1%23b%2Bc%2520d")
        #expect(!capturedPaths[1].contains("%25E4"))
        #expect(capturedPaths[2] == "/mcp/servers/srv%231%2B2")
    }

    @Test("Percent-encodes '+' and query delimiters in query parameters (#13-12)")
    func percentEncodesPlusInQueryParameters() async throws {
        let session = makeStubSession()
        defer { session.invalidateAndCancel() }
        let client = NavisDaemonClient(
            baseURL: URL(string: "http://127.0.0.1:4721")!,
            token: "tok-query",
            session: session,
            streamSession: session
        )

        let lock = NSLock()
        nonisolated(unsafe) var capturedQuery: String?

        try await withStubHandler({ req in
            let url = req.url!
            let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)!
            lock.lock()
            capturedQuery = comps.percentEncodedQuery
            lock.unlock()
            return (HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data("[]".utf8))
        }) {
            _ = try await client.listSessions(workspacePath: "/Users/me/C++ & demo?x=1#top")
        }

        let query = try #require(capturedQuery)
        #expect(query.contains("%2B%2B"))
        #expect(!query.contains("+"))
        #expect(query.contains("%26"))
        #expect(query.contains("%3F"))
        #expect(query.contains("%23"))
        #expect(query.contains("workspacePath=/Users/me/C%2B%2B%20%26%20demo%3Fx%3D1%23top"))
    }

    @Test("Applies extended timeouts for compactSession and MCP mutations and short timeout for health(timeout:)")
    func extendedAndShortTimeouts() async throws {
        let session = makeStubSession()
        defer { session.invalidateAndCancel() }
        let client = NavisDaemonClient(
            baseURL: URL(string: "http://127.0.0.1:4721")!,
            token: "tok-timeout",
            session: session,
            streamSession: session
        )

        let lock = NSLock()
        nonisolated(unsafe) var timeoutsByPath: [String: TimeInterval] = [:]

        try await withStubHandler({ req in
            let url = req.url!
            lock.lock()
            timeoutsByPath[url.path] = req.timeoutInterval
            lock.unlock()

            if url.path == "/health" {
                let body = #"{"ok":true,"version":"0.1.0","pid":1,"port":4721,"activeSessions":0,"mcpSummary":{"total":0,"connected":0,"errored":0}}"#
                return (HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(body.utf8))
            }
            if url.path.hasSuffix("/compact") {
                let body = #"{"compacted":true,"contextUsage":{"usedTokens":100,"contextWindow":1000,"ratio":0.1}}"#
                return (HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(body.utf8))
            }
            let mcpBody = #"{"config":{"id":"git","transport":"stdio","command":"npx","enabled":true},"status":"connected","tools":[]}"#
            return (HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(mcpBody.utf8))
        }) {
            _ = try await client.health(timeout: 1.5)
            _ = try await client.compactSession(id: "s1")
            _ = try await client.addMCPServer(.stdio(StdioMCPServerConfig(id: "git", command: "npx")))
            _ = try await client.reconnectMCPServer(id: "git")
        }

        #expect(timeoutsByPath["/health"] == 1.5)
        #expect((timeoutsByPath["/sessions/s1/compact"] ?? 0) >= 120)
        #expect((timeoutsByPath["/mcp/servers"] ?? 0) >= 120)
        #expect((timeoutsByPath["/mcp/servers/git/reconnect"] ?? 0) >= 120)
    }

    @Test("Configures 3 isolated URLSessions with distinct short/long/stream timeout profiles (E-P1-7)")
    func defaultThreeURLSessionTimeoutIsolation() {
        let client = NavisDaemonClient(
            baseURL: URL(string: "http://127.0.0.1:4721")!,
            token: "tok-iso"
        )

        #expect(client.shortSessionTimeouts.requestTimeout == 30)
        #expect(client.shortSessionTimeouts.resourceTimeout == 120)
        #expect(client.longSessionTimeouts.requestTimeout == 180)
        #expect(client.longSessionTimeouts.resourceTimeout == 300)
        #expect(client.streamSessionTimeouts.requestTimeout == 300)
        #expect(client.streamSessionTimeouts.resourceTimeout == 0)
    }

    @Test("Routes putSecret and deleteSecret through 180s longSession and encodes '.' / '..' path segments (E-P1-5, P2)")
    func secretMutationsUseLongSessionAndEncodeDotSegments() async throws {
        let shortSession = makeStubSession()
        let longSession = makeStubSession()
        defer {
            shortSession.invalidateAndCancel()
            longSession.invalidateAndCancel()
        }

        // Tag custom headers on each URLSession configuration so we verify which URLSession executes each request!
        let shortCfg = URLSessionConfiguration.ephemeral
        shortCfg.protocolClasses = [StubURLProtocol.self]
        shortCfg.httpAdditionalHeaders = ["X-Test-Session-Kind": "short"]
        let taggedShort = URLSession(configuration: shortCfg)

        let longCfg = URLSessionConfiguration.ephemeral
        longCfg.protocolClasses = [StubURLProtocol.self]
        longCfg.httpAdditionalHeaders = ["X-Test-Session-Kind": "long"]
        let taggedLong = URLSession(configuration: longCfg)
        defer {
            taggedShort.invalidateAndCancel()
            taggedLong.invalidateAndCancel()
        }

        let client = NavisDaemonClient(
            baseURL: URL(string: "http://127.0.0.1:4721")!,
            token: "tok-sec",
            session: taggedShort,
            longSession: taggedLong,
            streamSession: taggedShort
        )

        let lock = NSLock()
        nonisolated(unsafe) var records: [(method: String, encodedPath: String, sessionKind: String?, timeout: TimeInterval)] = []

        try await withStubHandler({ req in
            let url = req.url!
            let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)!
            lock.lock()
            records.append((
                method: req.httpMethod ?? "",
                encodedPath: comps.percentEncodedPath,
                sessionKind: req.value(forHTTPHeaderField: "X-Test-Session-Kind"),
                timeout: req.timeoutInterval
            ))
            lock.unlock()

            if req.httpMethod == "PUT" {
                let body = #"{"key":"MCP_TOKEN","configured":true,"last4":"9999"}"#
                return (HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(body.utf8))
            }
            if comps.percentEncodedPath.hasPrefix("/skills/") {
                let body = #"{"name":"dot","description":"d","path":"/tmp/SKILL.md","enabled":true,"content":"ok"}"#
                return (HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(body.utf8))
            }
            return (HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(#"{"ok":true}"#.utf8))
        }) {
            _ = try await client.putSecret(key: "MCP_TOKEN", value: "sk-9999")
            try await client.deleteSecret(key: "MCP_TOKEN")
            _ = try await client.getSkill(name: ".")
            _ = try await client.getSkill(name: "..")
            try await client.deleteSecret(key: "..")
        }

        try #require(records.count == 5)
        // putSecret & deleteSecret MUST route through longSession with 180s timeout
        #expect(records[0].method == "PUT")
        #expect(records[0].sessionKind == "long")
        #expect(records[0].timeout == 180)
        #expect(records[1].method == "DELETE")
        #expect(records[1].sessionKind == "long")
        #expect(records[1].timeout == 180)

        // '.' and '..' MUST be percent-encoded to prevent path traversal normalization
        #expect(records[2].encodedPath == "/skills/%2E")
        #expect(records[2].sessionKind == "short")
        #expect(records[3].encodedPath == "/skills/%2E%2E")
        #expect(records[4].encodedPath == "/secrets/%2E%2E")
        #expect(records[4].sessionKind == "long")
    }
}
