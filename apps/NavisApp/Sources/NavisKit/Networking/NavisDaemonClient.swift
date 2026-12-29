import Foundation

/// Errors returned by `NavisDaemonClient`.
public enum NavisClientError: Error, LocalizedError, Sendable {
    case invalidURL(String)
    case invalidResponse
    case unauthorized
    case conflict(String, code: String? = nil)
    case httpError(statusCode: Int, message: String, code: String?)
    case decodingError(String)
    case streamClosed

    public var errorDescription: String? {
        switch self {
        case .invalidURL(let path):
            return "Invalid daemon URL path: \(path)"
        case .invalidResponse:
            return "Invalid HTTP response from navisd."
        case .unauthorized:
            return "Unauthorized: Bearer token rejected by navisd."
        case .conflict(let message, _):
            return message.isEmpty ? "Session cannot accept that request right now (409 Conflict)." : message
        case .httpError(let statusCode, let message, _):
            return "HTTP \(statusCode): \(message)"
        case .decodingError(let details):
            return "Failed to decode daemon response: \(details)"
        case .streamClosed:
            return "SSE stream closed."
        }
    }
}

/// Protocol abstraction over the `navisd` HTTP + SSE API so `AppStore` can be cleanly unit-tested.
public protocol NavisDaemonAPI: Sendable {
    func health() async throws -> HealthResponse
    func health(timeout: TimeInterval) async throws -> HealthResponse

    func listSessions(workspacePath: String?) async throws -> [SessionSummary]
    func createSession(_ request: CreateSessionRequest) async throws -> SessionDetailResponse
    func getSession(id: String) async throws -> SessionDetailResponse
    func patchSession(id: String, _ request: PatchSessionRequest) async throws -> SessionDetailResponse
    func deleteSession(id: String) async throws

    @discardableResult
    func postMessage(sessionId: String, text: String, mode: MessageMode) async throws -> PostMessageResponse
    func cancelSession(id: String) async throws
    func compactSession(id: String) async throws -> CompactSessionResponse
    func resolveApproval(
        sessionId: String,
        approvalId: String,
        decision: ApprovalDecision,
        note: String?
    ) async throws

    func streamSession(id: String, afterSeq: Int?) -> AsyncThrowingStream<SSEEvent, Error>

    func listSkills(workspacePath: String?) async throws -> [SkillSummary]
    func getSkill(name: String, workspacePath: String?) async throws -> SkillDetail
    func patchSkill(name: String, enabled: Bool, workspacePath: String?) async throws -> SkillSummary

    func listMCPServers() async throws -> [MCPServerStatus]
    func addMCPServer(_ config: MCPServerConfig) async throws -> MCPServerStatus
    func patchMCPServer(id: String, _ patch: PatchMCPServerRequest) async throws -> MCPServerStatus
    func deleteMCPServer(id: String) async throws
    func reconnectMCPServer(id: String) async throws -> MCPServerStatus

    func getConfig() async throws -> ConfigResponse
    func patchConfig(_ request: PatchConfigRequest) async throws -> ConfigResponse

    func putSecret(key: String, value: String) async throws -> SecretStatus
    func deleteSecret(key: String) async throws
}

public extension NavisDaemonAPI {
    func health(timeout: TimeInterval) async throws -> HealthResponse {
        try await health()
    }
}

/// Native `URLSession` REST + `URLSession.bytes` SSE client for the local `navisd` daemon.
public final class NavisDaemonClient: NavisDaemonAPI, Sendable {
    public let baseURL: URL
    public let token: String

    private static let defaultRequestTimeout: TimeInterval = 30
    private static let longRequestTimeout: TimeInterval = 180

    private let session: URLSession
    private let longSession: URLSession
    private let streamSession: URLSession
    private let ownsSession: Bool
    private let ownsLongSession: Bool
    private let ownsStreamSession: Bool

    public init(
        baseURL: URL,
        token: String,
        session: URLSession? = nil,
        longSession: URLSession? = nil,
        streamSession: URLSession? = nil
    ) {
        self.baseURL = baseURL
        self.token = token

        if let session {
            self.session = session
            self.ownsSession = false
        } else {
            let config = URLSessionConfiguration.default
            config.timeoutIntervalForRequest = Self.defaultRequestTimeout
            config.timeoutIntervalForResource = 120
            self.session = URLSession(configuration: config)
            self.ownsSession = true
        }

        if let longSession {
            self.longSession = longSession
            self.ownsLongSession = false
        } else if let session {
            // When tests inject a stub URLSession, route long requests through it too so stubs intercept them.
            self.longSession = session
            self.ownsLongSession = false
        } else {
            let config = URLSessionConfiguration.default
            config.timeoutIntervalForRequest = Self.longRequestTimeout
            config.timeoutIntervalForResource = 300
            self.longSession = URLSession(configuration: config)
            self.ownsLongSession = true
        }

        if let streamSession {
            self.streamSession = streamSession
            self.ownsStreamSession = false
        } else {
            let config = URLSessionConfiguration.default
            config.timeoutIntervalForRequest = 300
            config.timeoutIntervalForResource = 0 // long-lived SSE stream
            self.streamSession = URLSession(configuration: config)
            self.ownsStreamSession = true
        }
    }

    public struct SessionTimeoutSnapshot: Sendable, Equatable {
        public let requestTimeout: TimeInterval
        public let resourceTimeout: TimeInterval

        public init(requestTimeout: TimeInterval, resourceTimeout: TimeInterval) {
            self.requestTimeout = requestTimeout
            self.resourceTimeout = resourceTimeout
        }
    }

    public var shortSessionTimeouts: SessionTimeoutSnapshot {
        SessionTimeoutSnapshot(
            requestTimeout: session.configuration.timeoutIntervalForRequest,
            resourceTimeout: session.configuration.timeoutIntervalForResource
        )
    }

    public var longSessionTimeouts: SessionTimeoutSnapshot {
        SessionTimeoutSnapshot(
            requestTimeout: longSession.configuration.timeoutIntervalForRequest,
            resourceTimeout: longSession.configuration.timeoutIntervalForResource
        )
    }

    public var streamSessionTimeouts: SessionTimeoutSnapshot {
        SessionTimeoutSnapshot(
            requestTimeout: streamSession.configuration.timeoutIntervalForRequest,
            resourceTimeout: streamSession.configuration.timeoutIntervalForResource
        )
    }

    public convenience init(daemonInfo: DaemonInfo) throws {
        guard daemonInfo.isValid, let baseURL = daemonInfo.baseURL else {
            throw NavisClientError.invalidURL(daemonInfo.resolvedHost)
        }
        self.init(baseURL: baseURL, token: daemonInfo.token)
    }

    deinit {
        if ownsSession {
            session.finishTasksAndInvalidate()
        }
        if ownsLongSession {
            longSession.finishTasksAndInvalidate()
        }
        if ownsStreamSession {
            streamSession.finishTasksAndInvalidate()
        }
    }

    // MARK: - Health

    public func health() async throws -> HealthResponse {
        try await request(method: "GET", path: "/health", requiresAuth: false)
    }

    public func health(timeout: TimeInterval) async throws -> HealthResponse {
        try await request(
            method: "GET",
            path: "/health",
            requiresAuth: false,
            timeoutInterval: timeout
        )
    }

    // MARK: - Sessions

    public func listSessions(workspacePath: String? = nil) async throws -> [SessionSummary] {
        var query: [URLQueryItem] = []
        if let workspacePath, !workspacePath.isEmpty {
            query.append(URLQueryItem(name: "workspacePath", value: workspacePath))
        }
        return try await request(method: "GET", path: "/sessions", queryItems: query)
    }

    public func createSession(_ body: CreateSessionRequest) async throws -> SessionDetailResponse {
        let data = try await executeRaw(try buildJSONRequest(method: "POST", path: "/sessions", body: body))
        let decoder = JSONDecoder()
        if let detail = try? decoder.decode(SessionDetailResponse.self, from: data) {
            return detail
        }
        // Gracefully accept SessionSummary response shape if daemon returns summary on create.
        if let summary = try? decoder.decode(SessionSummary.self, from: data) {
            return SessionDetailResponse(
                meta: summary.meta,
                status: summary.status,
                pendingApprovals: [],
                contextUsage: summary.contextUsage,
                events: []
            )
        }
        let preview = String(data: data.prefix(500), encoding: .utf8) ?? "<binary>"
        throw NavisClientError.decodingError("Unexpected createSession payload: \(preview)")
    }

    public func getSession(id: String) async throws -> SessionDetailResponse {
        let encoded = encodePathComponent(id)
        return try await request(method: "GET", path: "/sessions/\(encoded)")
    }

    public func patchSession(id: String, _ body: PatchSessionRequest) async throws -> SessionDetailResponse {
        let encoded = encodePathComponent(id)
        let data = try await executeRaw(try buildJSONRequest(method: "PATCH", path: "/sessions/\(encoded)", body: body))
        let decoder = JSONDecoder()
        if let detail = try? decoder.decode(SessionDetailResponse.self, from: data) {
            return detail
        }
        if let summary = try? decoder.decode(SessionSummary.self, from: data) {
            return SessionDetailResponse(
                meta: summary.meta,
                status: summary.status,
                pendingApprovals: [],
                contextUsage: summary.contextUsage,
                events: []
            )
        }
        let preview = String(data: data.prefix(500), encoding: .utf8) ?? "<binary>"
        throw NavisClientError.decodingError("Unexpected patchSession payload: \(preview)")
    }

    public func deleteSession(id: String) async throws {
        let encoded = encodePathComponent(id)
        try await requestNoContent(method: "DELETE", path: "/sessions/\(encoded)")
    }

    @discardableResult
    public func postMessage(sessionId: String, text: String, mode: MessageMode = .followup) async throws -> PostMessageResponse {
        let encoded = encodePathComponent(sessionId)
        return try await request(
            method: "POST",
            path: "/sessions/\(encoded)/messages",
            body: PostMessageRequest(text: text, mode: mode)
        )
    }

    public func cancelSession(id: String) async throws {
        let encoded = encodePathComponent(id)
        try await requestNoContent(method: "POST", path: "/sessions/\(encoded)/cancel")
    }

    public func compactSession(id: String) async throws -> CompactSessionResponse {
        let encoded = encodePathComponent(id)
        return try await request(
            method: "POST",
            path: "/sessions/\(encoded)/compact",
            useLongSession: true,
            timeoutInterval: Self.longRequestTimeout
        )
    }

    public func resolveApproval(
        sessionId: String,
        approvalId: String,
        decision: ApprovalDecision,
        note: String? = nil
    ) async throws {
        let encodedSession = encodePathComponent(sessionId)
        let encodedApproval = encodePathComponent(approvalId)
        let cleanedNote = note?.trimmingCharacters(in: .whitespacesAndNewlines)
        try await requestNoContent(
            method: "POST",
            path: "/sessions/\(encodedSession)/approvals/\(encodedApproval)",
            body: ResolveApprovalRequest(
                decision: decision,
                note: (cleanedNote?.isEmpty == false) ? cleanedNote : nil
            )
        )
    }

    // MARK: - SSE Stream (`GET /sessions/:id/stream?afterSeq=N`)

    public func streamSession(id: String, afterSeq: Int? = nil) -> AsyncThrowingStream<SSEEvent, Error> {
        let encoded = encodePathComponent(id)
        let queryItems: [URLQueryItem] = if let afterSeq, afterSeq > 0 {
            [URLQueryItem(name: "afterSeq", value: String(afterSeq))]
        } else {
            []
        }

        return AsyncThrowingStream { continuation in
            let task = Task {
                do {
                    var req = try buildURLRequest(
                        method: "GET",
                        path: "/sessions/\(encoded)/stream",
                        queryItems: queryItems,
                        requiresAuth: true
                    )
                    req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                    req.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
                    if let afterSeq, afterSeq > 0 {
                        req.setValue(String(afterSeq), forHTTPHeaderField: "Last-Event-ID")
                    }

                    let (bytes, response) = try await streamSession.bytes(for: req)
                    guard let http = response as? HTTPURLResponse else {
                        throw NavisClientError.invalidResponse
                    }
                    if http.statusCode == 401 {
                        throw NavisClientError.unauthorized
                    }
                    guard (200..<300).contains(http.statusCode) else {
                        var errorData = Data()
                        for try await byte in bytes {
                            errorData.append(byte)
                            if errorData.count > 16_384 { break }
                        }
                        throw parseHTTPError(statusCode: http.statusCode, data: errorData)
                    }

                    var parser = SSEParser()
                    var chunk = Data()
                    chunk.reserveCapacity(4096)
                    let streamDecoder = JSONDecoder()

                    for try await byte in bytes {
                        if Task.isCancelled { break }
                        chunk.append(byte)
                        // Feed on line terminators or bounded 16 KB batches so SSEParser enforces its
                        // 16 MB cap promptly and stays O(N) via incremental scan cursor.
                        if byte == 0x0A || byte == 0x0D || chunk.count >= 16_384 {
                            let frames = try parser.feed(chunk)
                            chunk.removeAll(keepingCapacity: true)
                            for frame in frames {
                                let event = try SSEEvent.decode(from: frame, decoder: streamDecoder)
                                continuation.yield(event)
                            }
                        }
                    }

                    if !chunk.isEmpty {
                        for frame in try parser.feed(chunk) {
                            let event = try SSEEvent.decode(from: frame, decoder: streamDecoder)
                            continuation.yield(event)
                        }
                    }
                    for frame in try parser.finish(dispatchPending: false) {
                        let event = try SSEEvent.decode(from: frame, decoder: streamDecoder)
                        continuation.yield(event)
                    }

                    continuation.finish()
                } catch is CancellationError {
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }

            continuation.onTermination = { _ in
                task.cancel()
            }
        }
    }

    // MARK: - Skills (`tank`)

    public func listSkills(workspacePath: String? = nil) async throws -> [SkillSummary] {
        var query: [URLQueryItem] = []
        if let workspacePath, !workspacePath.isEmpty {
            query.append(URLQueryItem(name: "workspacePath", value: workspacePath))
        }
        return try await request(method: "GET", path: "/skills", queryItems: query)
    }

    public func getSkill(name: String, workspacePath: String? = nil) async throws -> SkillDetail {
        let encoded = encodePathComponent(name)
        var query: [URLQueryItem] = []
        if let workspacePath, !workspacePath.isEmpty {
            query.append(URLQueryItem(name: "workspacePath", value: workspacePath))
        }
        return try await request(method: "GET", path: "/skills/\(encoded)", queryItems: query)
    }

    public func patchSkill(name: String, enabled: Bool, workspacePath: String? = nil) async throws -> SkillSummary {
        let encoded = encodePathComponent(name)
        var query: [URLQueryItem] = []
        if let workspacePath, !workspacePath.isEmpty {
            query.append(URLQueryItem(name: "workspacePath", value: workspacePath))
        }
        return try await request(
            method: "PATCH",
            path: "/skills/\(encoded)",
            queryItems: query,
            body: PatchSkillRequest(enabled: enabled)
        )
    }

    // MARK: - MCP Servers (`keymaker`)

    public func listMCPServers() async throws -> [MCPServerStatus] {
        try await request(method: "GET", path: "/mcp/servers")
    }

    public func addMCPServer(_ config: MCPServerConfig) async throws -> MCPServerStatus {
        try await request(
            method: "POST",
            path: "/mcp/servers",
            body: config,
            useLongSession: true,
            timeoutInterval: Self.longRequestTimeout
        )
    }

    public func patchMCPServer(id: String, _ patch: PatchMCPServerRequest) async throws -> MCPServerStatus {
        let encoded = encodePathComponent(id)
        return try await request(
            method: "PATCH",
            path: "/mcp/servers/\(encoded)",
            body: patch,
            useLongSession: true,
            timeoutInterval: Self.longRequestTimeout
        )
    }

    public func deleteMCPServer(id: String) async throws {
        let encoded = encodePathComponent(id)
        try await requestNoContent(method: "DELETE", path: "/mcp/servers/\(encoded)")
    }

    public func reconnectMCPServer(id: String) async throws -> MCPServerStatus {
        let encoded = encodePathComponent(id)
        return try await request(
            method: "POST",
            path: "/mcp/servers/\(encoded)/reconnect",
            useLongSession: true,
            timeoutInterval: Self.longRequestTimeout
        )
    }

    // MARK: - Config & Secrets

    public func getConfig() async throws -> ConfigResponse {
        try await request(method: "GET", path: "/config")
    }

    public func patchConfig(_ body: PatchConfigRequest) async throws -> ConfigResponse {
        try await request(method: "PATCH", path: "/config", body: body)
    }

    public func putSecret(key: String, value: String) async throws -> SecretStatus {
        let encoded = encodePathComponent(key)
        return try await request(
            method: "PUT",
            path: "/secrets/\(encoded)",
            body: PutSecretRequest(value: value),
            useLongSession: true,
            timeoutInterval: Self.longRequestTimeout
        )
    }

    public func deleteSecret(key: String) async throws {
        let encoded = encodePathComponent(key)
        try await requestNoContent(
            method: "DELETE",
            path: "/secrets/\(encoded)",
            useLongSession: true,
            timeoutInterval: Self.longRequestTimeout
        )
    }

    // MARK: - HTTP Core

    private func buildURLRequest(
        method: String,
        path: String,
        queryItems: [URLQueryItem] = [],
        requiresAuth: Bool = true,
        timeoutInterval: TimeInterval? = nil
    ) throws -> URLRequest {
        guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
            throw NavisClientError.invalidURL(path)
        }
        // Use percentEncodedPath directly because `path` already contains percent-encoded path segments.
        let baseEncodedPath = components.percentEncodedPath
        let normalizedBase = baseEncodedPath.hasSuffix("/") ? String(baseEncodedPath.dropLast()) : baseEncodedPath
        components.percentEncodedPath = normalizedBase + path

        // Explicitly encode query components (including `+` -> `%2B`) so Node's URLSearchParams never turns `+` into space.
        if !queryItems.isEmpty {
            components.percentEncodedQuery = queryItems.map { item in
                let encodedName = encodeQueryComponent(item.name)
                if let value = item.value {
                    return "\(encodedName)=\(encodeQueryComponent(value))"
                }
                return encodedName
            }.joined(separator: "&")
        }
        guard let url = components.url else {
            throw NavisClientError.invalidURL(path)
        }

        var req = URLRequest(url: url)
        req.httpMethod = method
        if let timeoutInterval {
            req.timeoutInterval = timeoutInterval
        }
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if requiresAuth {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        return req
    }

    private func buildJSONRequest<Body: Encodable>(
        method: String,
        path: String,
        queryItems: [URLQueryItem] = [],
        body: Body,
        requiresAuth: Bool = true,
        timeoutInterval: TimeInterval? = nil
    ) throws -> URLRequest {
        var req = try buildURLRequest(
            method: method,
            path: path,
            queryItems: queryItems,
            requiresAuth: requiresAuth,
            timeoutInterval: timeoutInterval
        )
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(body)
        return req
    }

    private func request<Response: Decodable>(
        method: String,
        path: String,
        queryItems: [URLQueryItem] = [],
        requiresAuth: Bool = true,
        useLongSession: Bool = false,
        timeoutInterval: TimeInterval? = nil
    ) async throws -> Response {
        let req = try buildURLRequest(
            method: method,
            path: path,
            queryItems: queryItems,
            requiresAuth: requiresAuth,
            timeoutInterval: timeoutInterval
        )
        return try await execute(req, useLongSession: useLongSession)
    }

    private func request<Body: Encodable, Response: Decodable>(
        method: String,
        path: String,
        queryItems: [URLQueryItem] = [],
        body: Body,
        requiresAuth: Bool = true,
        useLongSession: Bool = false,
        timeoutInterval: TimeInterval? = nil
    ) async throws -> Response {
        let req = try buildJSONRequest(
            method: method,
            path: path,
            queryItems: queryItems,
            body: body,
            requiresAuth: requiresAuth,
            timeoutInterval: timeoutInterval
        )
        return try await execute(req, useLongSession: useLongSession)
    }

    private func requestNoContent(
        method: String,
        path: String,
        queryItems: [URLQueryItem] = [],
        requiresAuth: Bool = true,
        useLongSession: Bool = false,
        timeoutInterval: TimeInterval? = nil
    ) async throws {
        let req = try buildURLRequest(
            method: method,
            path: path,
            queryItems: queryItems,
            requiresAuth: requiresAuth,
            timeoutInterval: timeoutInterval
        )
        _ = try await executeRaw(req, useLongSession: useLongSession)
    }

    private func requestNoContent<Body: Encodable>(
        method: String,
        path: String,
        queryItems: [URLQueryItem] = [],
        body: Body,
        requiresAuth: Bool = true,
        useLongSession: Bool = false,
        timeoutInterval: TimeInterval? = nil
    ) async throws {
        let req = try buildJSONRequest(
            method: method,
            path: path,
            queryItems: queryItems,
            body: body,
            requiresAuth: requiresAuth,
            timeoutInterval: timeoutInterval
        )
        _ = try await executeRaw(req, useLongSession: useLongSession)
    }

    private func execute<Response: Decodable>(_ req: URLRequest, useLongSession: Bool = false) async throws -> Response {
        let data = try await executeRaw(req, useLongSession: useLongSession)
        do {
            return try JSONDecoder().decode(Response.self, from: data)
        } catch {
            let preview = String(data: data.prefix(500), encoding: .utf8) ?? "<binary>"
            throw NavisClientError.decodingError("\(error.localizedDescription) [payload: \(preview)]")
        }
    }

    private func executeRaw(_ req: URLRequest, useLongSession: Bool = false) async throws -> Data {
        let targetSession = useLongSession ? longSession : session
        let (data, response) = try await targetSession.data(for: req)
        guard let http = response as? HTTPURLResponse else {
            throw NavisClientError.invalidResponse
        }
        guard (200..<300).contains(http.statusCode) else {
            throw parseHTTPError(statusCode: http.statusCode, data: data)
        }
        return data
    }

    private func parseHTTPError(statusCode: Int, data: Data) -> NavisClientError {
        if let apiErr = try? JSONDecoder().decode(ApiErrorResponse.self, from: data) {
            switch statusCode {
            case 401:
                return .unauthorized
            case 409:
                return .conflict(apiErr.error.message, code: apiErr.error.code)
            default:
                return .httpError(statusCode: statusCode, message: apiErr.error.message, code: apiErr.error.code)
            }
        }
        let fallbackMessage = String(data: data, encoding: .utf8)
            ?? HTTPURLResponse.localizedString(forStatusCode: statusCode)
        switch statusCode {
        case 401:
            return .unauthorized
        case 409:
            return .conflict(fallbackMessage, code: nil)
        default:
            return .httpError(statusCode: statusCode, message: fallbackMessage, code: nil)
        }
    }

    private func encodePathComponent(_ raw: String) -> String {
        if raw == "." {
            return "%2E"
        }
        if raw == ".." {
            return "%2E%2E"
        }
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/?&=#+%;:@")
        return raw.addingPercentEncoding(withAllowedCharacters: allowed) ?? raw
    }

    private func encodeQueryComponent(_ raw: String) -> String {
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "+&=;#%?")
        return raw.addingPercentEncoding(withAllowedCharacters: allowed) ?? raw
    }
}
