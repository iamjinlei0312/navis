import Foundation

// MARK: - Health (`GET /health`)

public struct MCPHealthSummary: Codable, Sendable, Hashable {
    public var total: Int
    public var connected: Int
    public var errored: Int

    public init(total: Int = 0, connected: Int = 0, errored: Int = 0) {
        self.total = total
        self.connected = connected
        self.errored = errored
    }
}

public struct HealthResponse: Codable, Sendable, Hashable {
    public var ok: Bool
    public var version: String
    public var pid: Int
    public var port: Int
    public var activeSessions: Int
    public var mcpSummary: MCPHealthSummary

    public init(
        ok: Bool,
        version: String,
        pid: Int,
        port: Int,
        activeSessions: Int,
        mcpSummary: MCPHealthSummary = MCPHealthSummary()
    ) {
        self.ok = ok
        self.version = version
        self.pid = pid
        self.port = port
        self.activeSessions = activeSessions
        self.mcpSummary = mcpSummary
    }
}

// MARK: - Sessions REST DTOs (Exact match with `@navis/shared/src/protocol.ts`)

public struct CreateSessionRequest: Codable, Sendable, Hashable {
    public var workspacePath: String
    public var title: String?
    public var providerId: String?
    public var model: String?
    public var autoApprove: Bool?

    public init(
        workspacePath: String,
        title: String? = nil,
        providerId: String? = nil,
        model: String? = nil,
        autoApprove: Bool? = nil
    ) {
        self.workspacePath = workspacePath
        self.title = title
        self.providerId = providerId
        self.model = model
        self.autoApprove = autoApprove
    }
}

public struct PatchSessionRequest: Codable, Sendable, Hashable {
    public var title: String?
    public var providerId: String?
    public var model: String?
    public var autoApprove: Bool?

    public init(
        title: String? = nil,
        providerId: String? = nil,
        model: String? = nil,
        autoApprove: Bool? = nil
    ) {
        self.title = title
        self.providerId = providerId
        self.model = model
        self.autoApprove = autoApprove
    }
}

/// Flattened summary matching `@navis/shared` `SessionSummarySchema = SessionMetaSchema.extend({ status, contextUsage })`.
public struct SessionSummary: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var title: String
    public var workspacePath: String
    public var providerId: String
    public var model: String
    public var autoApprove: Bool
    public var parentSessionId: String?
    public var crewMember: MatrixCrewRole?
    public var createdAt: String
    public var updatedAt: String
    public var status: SessionStatus
    public var contextUsage: ContextUsage

    public init(
        id: String,
        title: String,
        workspacePath: String,
        providerId: String,
        model: String,
        autoApprove: Bool = false,
        parentSessionId: String? = nil,
        crewMember: MatrixCrewRole? = nil,
        createdAt: String,
        updatedAt: String,
        status: SessionStatus = .idle,
        contextUsage: ContextUsage = ContextUsage()
    ) {
        self.id = id
        self.title = title
        self.workspacePath = workspacePath
        self.providerId = providerId
        self.model = model
        self.autoApprove = autoApprove
        self.parentSessionId = parentSessionId
        self.crewMember = crewMember
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.status = status
        self.contextUsage = contextUsage
    }

    public init(
        meta: SessionMeta,
        status: SessionStatus = .idle,
        contextUsage: ContextUsage = ContextUsage()
    ) {
        self.id = meta.id
        self.title = meta.title
        self.workspacePath = meta.workspacePath
        self.providerId = meta.providerId
        self.model = meta.model
        self.autoApprove = meta.autoApprove
        self.parentSessionId = meta.parentSessionId
        self.crewMember = meta.crewMember
        self.createdAt = meta.createdAt
        self.updatedAt = meta.updatedAt
        self.status = status
        self.contextUsage = contextUsage
    }

    public var meta: SessionMeta {
        SessionMeta(
            id: id,
            title: title,
            workspacePath: workspacePath,
            providerId: providerId,
            model: model,
            autoApprove: autoApprove,
            parentSessionId: parentSessionId,
            crewMember: crewMember,
            createdAt: createdAt,
            updatedAt: updatedAt
        )
    }

    private enum CodingKeys: String, CodingKey {
        case id, title, workspacePath, providerId, model, autoApprove
        case parentSessionId, crewMember, createdAt, updatedAt
        case status, contextUsage
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.title = try c.decode(String.self, forKey: .title)
        self.workspacePath = try c.decode(String.self, forKey: .workspacePath)
        self.providerId = try c.decode(String.self, forKey: .providerId)
        self.model = try c.decode(String.self, forKey: .model)
        self.autoApprove = try c.decodeIfPresent(Bool.self, forKey: .autoApprove) ?? false
        self.parentSessionId = try c.decodeIfPresent(String.self, forKey: .parentSessionId)
        self.crewMember = try c.decodeIfPresent(MatrixCrewRole.self, forKey: .crewMember)
        self.createdAt = try c.decode(String.self, forKey: .createdAt)
        self.updatedAt = try c.decode(String.self, forKey: .updatedAt)
        self.status = try c.decode(SessionStatus.self, forKey: .status)
        self.contextUsage = try c.decodeIfPresent(ContextUsage.self, forKey: .contextUsage) ?? ContextUsage()
    }
}

/// Full session state returned by `GET /sessions/:id` (and `POST`/`PATCH /sessions/:id`).
public struct SessionDetailResponse: Codable, Sendable, Hashable {
    public var meta: SessionMeta
    public var status: SessionStatus
    public var pendingApprovals: [PendingApproval]
    public var contextUsage: ContextUsage
    public var events: [SessionEvent]

    public init(
        meta: SessionMeta,
        status: SessionStatus = .idle,
        pendingApprovals: [PendingApproval] = [],
        contextUsage: ContextUsage = ContextUsage(),
        events: [SessionEvent] = []
    ) {
        self.meta = meta
        self.status = status
        self.pendingApprovals = pendingApprovals
        self.contextUsage = contextUsage
        self.events = events
    }

    private enum CodingKeys: String, CodingKey {
        case meta, status, pendingApprovals, contextUsage, events
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.meta = try c.decode(SessionMeta.self, forKey: .meta)
        self.status = try c.decode(SessionStatus.self, forKey: .status)
        self.pendingApprovals = try c.decodeIfPresent([PendingApproval].self, forKey: .pendingApprovals) ?? []
        self.contextUsage = try c.decodeIfPresent(ContextUsage.self, forKey: .contextUsage) ?? ContextUsage()
        self.events = try c.decodeIfPresent([SessionEvent].self, forKey: .events) ?? []
    }
}

public enum MessageMode: String, Codable, Sendable, Hashable {
    case followup
    case steer
}

public struct PostMessageRequest: Codable, Sendable, Hashable {
    public var text: String
    public var mode: MessageMode

    public init(text: String, mode: MessageMode = .followup) {
        self.text = text
        self.mode = mode
    }
}

public struct PostMessageResponse: Codable, Sendable, Hashable {
    public var accepted: Bool
    public var mode: MessageMode
    public var turnId: String?

    public init(accepted: Bool, mode: MessageMode, turnId: String? = nil) {
        self.accepted = accepted
        self.mode = mode
        self.turnId = turnId
    }
}

public struct CompactSessionResponse: Codable, Sendable, Hashable {
    public var compacted: Bool
    public var event: SessionEvent?
    public var contextUsage: ContextUsage

    public init(compacted: Bool, event: SessionEvent? = nil, contextUsage: ContextUsage) {
        self.compacted = compacted
        self.event = event
        self.contextUsage = contextUsage
    }
}

public struct ResolveApprovalRequest: Codable, Sendable, Hashable {
    public var decision: ApprovalDecision
    public var note: String?

    public init(decision: ApprovalDecision, note: String? = nil) {
        self.decision = decision
        self.note = note
    }
}

// MARK: - Skills DTOs (`tank`)

public enum SkillScope: String, Codable, Sendable, Hashable {
    case workspace
    case global
    case custom
}

public struct SkillSummary: Codable, Sendable, Hashable, Identifiable {
    public var id: String { name }
    public var name: String
    public var description: String
    public var path: String
    public var enabled: Bool
    public var scope: SkillScope?

    public init(
        name: String,
        description: String,
        path: String,
        enabled: Bool = true,
        scope: SkillScope? = nil
    ) {
        self.name = name
        self.description = description
        self.path = path
        self.enabled = enabled
        self.scope = scope
    }
}

public struct SkillDetail: Codable, Sendable, Hashable, Identifiable {
    public var id: String { name }
    public var name: String
    public var description: String
    public var path: String
    public var enabled: Bool
    public var scope: SkillScope?
    public var content: String

    public init(
        name: String,
        description: String,
        path: String,
        enabled: Bool = true,
        scope: SkillScope? = nil,
        content: String
    ) {
        self.name = name
        self.description = description
        self.path = path
        self.enabled = enabled
        self.scope = scope
        self.content = content
    }
}

public struct PatchSkillRequest: Codable, Sendable, Hashable {
    public var enabled: Bool

    public init(enabled: Bool) {
        self.enabled = enabled
    }
}

// MARK: - MCP DTOs (`keymaker`)

public enum MCPConnectionState: String, Codable, Sendable, Hashable {
    case disconnected
    case connecting
    case connected
    case error
}

public struct MCPToolSummary: Codable, Sendable, Hashable, Identifiable {
    public var id: String { registeredName }
    public var name: String
    public var registeredName: String
    public var description: String?

    public init(name: String, registeredName: String, description: String? = nil) {
        self.name = name
        self.registeredName = registeredName
        self.description = description
    }
}

public struct MCPServerStatus: Codable, Sendable, Hashable, Identifiable {
    public var id: String { config.id }
    public var config: MCPServerConfig
    public var status: MCPConnectionState
    public var error: String?
    public var tools: [MCPToolSummary]

    public init(
        config: MCPServerConfig,
        status: MCPConnectionState = .disconnected,
        error: String? = nil,
        tools: [MCPToolSummary] = []
    ) {
        self.config = config
        self.status = status
        self.error = error
        self.tools = tools
    }

    private enum CodingKeys: String, CodingKey {
        case config, status, error, tools
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.config = try c.decode(MCPServerConfig.self, forKey: .config)
        self.status = try c.decode(MCPConnectionState.self, forKey: .status)
        self.error = try c.decodeIfPresent(String.self, forKey: .error)
        self.tools = try c.decodeIfPresent([MCPToolSummary].self, forKey: .tools) ?? []
    }
}

public struct PatchMCPServerRequest: Codable, Sendable, Hashable {
    public var transport: String?
    public var command: String?
    public var args: [String]?
    public var env: [String: String]?
    public var url: String?
    public var headers: [String: String]?
    public var enabled: Bool?

    public init(
        transport: String? = nil,
        command: String? = nil,
        args: [String]? = nil,
        env: [String: String]? = nil,
        url: String? = nil,
        headers: [String: String]? = nil,
        enabled: Bool? = nil
    ) {
        self.transport = transport
        self.command = command
        self.args = args
        self.env = env
        self.url = url
        self.headers = headers
        self.enabled = enabled
    }

    public init(from config: MCPServerConfig) {
        switch config {
        case .stdio(let cfg):
            self.transport = "stdio"
            self.command = cfg.command
            self.args = cfg.args ?? []
            self.env = cfg.env ?? [:]
            self.url = nil
            self.headers = nil
            self.enabled = cfg.enabled
        case .http(let cfg):
            self.transport = "http"
            self.command = nil
            self.args = nil
            self.env = nil
            self.url = cfg.url
            self.headers = cfg.headers ?? [:]
            self.enabled = cfg.enabled
        }
    }
}

// MARK: - Config & Secrets DTOs

public struct ConfigResponse: Codable, Sendable, Hashable {
    public var config: NavisConfig
    public var secrets: [SecretStatus]

    public init(config: NavisConfig = NavisConfig(), secrets: [SecretStatus] = []) {
        self.config = config
        self.secrets = secrets
    }
}

/// Tri-state JSON PATCH value distinguishing omitted (`.unchanged`), explicit JSON `null` (`.clear`),
/// and a concrete replacement value (`.set`).
public enum NullablePatch<Value: Codable & Sendable & Hashable>: Sendable, Hashable {
    case unchanged
    case clear
    case set(Value)

    public init(optionalValue: Value?) {
        if let value = optionalValue {
            self = .set(value)
        } else {
            self = .clear
        }
    }
}

public struct PatchConfigRequest: Codable, Sendable, Hashable {
    public var providers: [ProviderProfile]?
    public var defaultProviderId: NullablePatch<String>
    public var defaultModelId: NullablePatch<String>
    public var skillPaths: [String]?
    public var disabledSkills: [String]?
    public var defaultAutoApprove: Bool?

    public init(
        providers: [ProviderProfile]? = nil,
        defaultProviderId: NullablePatch<String> = .unchanged,
        defaultModelId: NullablePatch<String> = .unchanged,
        skillPaths: [String]? = nil,
        disabledSkills: [String]? = nil,
        defaultAutoApprove: Bool? = nil
    ) {
        self.providers = providers
        self.defaultProviderId = defaultProviderId
        self.defaultModelId = defaultModelId
        self.skillPaths = skillPaths
        self.disabledSkills = disabledSkills
        self.defaultAutoApprove = defaultAutoApprove
    }

    private enum CodingKeys: String, CodingKey {
        case providers
        case defaultProviderId
        case defaultModelId
        case skillPaths
        case disabledSkills
        case defaultAutoApprove
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.providers = try c.decodeIfPresent([ProviderProfile].self, forKey: .providers)
        if !c.contains(.defaultProviderId) {
            self.defaultProviderId = .unchanged
        } else if try c.decodeNil(forKey: .defaultProviderId) {
            self.defaultProviderId = .clear
        } else {
            self.defaultProviderId = .set(try c.decode(String.self, forKey: .defaultProviderId))
        }
        if !c.contains(.defaultModelId) {
            self.defaultModelId = .unchanged
        } else if try c.decodeNil(forKey: .defaultModelId) {
            self.defaultModelId = .clear
        } else {
            self.defaultModelId = .set(try c.decode(String.self, forKey: .defaultModelId))
        }
        self.skillPaths = try c.decodeIfPresent([String].self, forKey: .skillPaths)
        self.disabledSkills = try c.decodeIfPresent([String].self, forKey: .disabledSkills)
        self.defaultAutoApprove = try c.decodeIfPresent(Bool.self, forKey: .defaultAutoApprove)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(providers, forKey: .providers)
        switch defaultProviderId {
        case .unchanged:
            break
        case .clear:
            try c.encodeNil(forKey: .defaultProviderId)
        case .set(let value):
            try c.encode(value, forKey: .defaultProviderId)
        }
        switch defaultModelId {
        case .unchanged:
            break
        case .clear:
            try c.encodeNil(forKey: .defaultModelId)
        case .set(let value):
            try c.encode(value, forKey: .defaultModelId)
        }
        try c.encodeIfPresent(skillPaths, forKey: .skillPaths)
        try c.encodeIfPresent(disabledSkills, forKey: .disabledSkills)
        try c.encodeIfPresent(defaultAutoApprove, forKey: .defaultAutoApprove)
    }
}

public struct PutSecretRequest: Codable, Sendable, Hashable {
    public var value: String

    public init(value: String) {
        self.value = value
    }
}

public struct OkResponse: Codable, Sendable, Hashable {
    public var ok: Bool

    public init(ok: Bool = true) {
        self.ok = ok
    }
}

// MARK: - API Errors (`ApiErrorResponseSchema`)

public struct ApiErrorDetail: Codable, Sendable, Hashable {
    public var code: String
    public var message: String
    public var details: JSONValue?

    public init(code: String, message: String, details: JSONValue? = nil) {
        self.code = code
        self.message = message
        self.details = details
    }
}

public struct ApiErrorResponse: Codable, Sendable, Hashable {
    public var error: ApiErrorDetail

    public init(error: ApiErrorDetail) {
        self.error = error
    }
}

// MARK: - SSE Wire Events (Exact match with `@navis/shared` `SSEEventSchema`)

public struct SSEThinkingDelta: Codable, Sendable, Hashable {
    public var type: String
    public var turnId: String
    public var delta: String

    public init(turnId: String, delta: String) {
        self.type = "thinking.delta"
        self.turnId = turnId
        self.delta = delta
    }
}

public struct SSETextDelta: Codable, Sendable, Hashable {
    public var type: String
    public var turnId: String
    public var delta: String

    public init(turnId: String, delta: String) {
        self.type = "text.delta"
        self.turnId = turnId
        self.delta = delta
    }
}

public struct SSEToolCallDelta: Codable, Sendable, Hashable {
    public var type: String
    public var turnId: String
    public var callId: String
    public var toolName: String
    public var argsDelta: String

    public init(turnId: String, callId: String, toolName: String, argsDelta: String) {
        self.type = "tool.call.delta"
        self.turnId = turnId
        self.callId = callId
        self.toolName = toolName
        self.argsDelta = argsDelta
    }
}

public struct SSEApprovalRequired: Codable, Sendable, Hashable {
    public var type: String
    public var approval: PendingApproval

    public init(approval: PendingApproval) {
        self.type = "approval.required"
        self.approval = approval
    }
}

public struct SSESessionStatus: Codable, Sendable, Hashable {
    public var type: String
    public var status: SessionStatus

    public init(status: SessionStatus) {
        self.type = "session.status"
        self.status = status
    }
}

public struct SSEContextUsage: Codable, Sendable, Hashable {
    public var type: String
    public var usage: ContextUsage

    public init(usage: ContextUsage) {
        self.type = "context.usage"
        self.usage = usage
    }
}

public struct SSESessionEvent: Codable, Sendable, Hashable {
    public var type: String
    public var event: SessionEvent

    public init(event: SessionEvent) {
        self.type = "session.event"
        self.event = event
    }
}

/// Decoded application-level SSE wire event emitted by `GET /sessions/:id/stream`.
/// Matches `@navis/shared` `SSEEventSchema`.
public enum SSEEvent: Codable, Sendable, Hashable {
    case thinkingDelta(SSEThinkingDelta)
    case textDelta(SSETextDelta)
    case toolCallDelta(SSEToolCallDelta)
    case approvalRequired(PendingApproval)
    case sessionStatus(SessionStatus)
    case contextUsage(ContextUsage)
    case sessionEvent(SessionEvent)
    case unknown(event: String?, rawData: String)

    private struct TypeProbe: Decodable {
        let type: String
    }

    public init(from decoder: Decoder) throws {
        let probe = try TypeProbe(from: decoder)
        switch probe.type {
        case "thinking.delta":
            self = .thinkingDelta(try SSEThinkingDelta(from: decoder))
        case "text.delta":
            self = .textDelta(try SSETextDelta(from: decoder))
        case "tool.call.delta":
            self = .toolCallDelta(try SSEToolCallDelta(from: decoder))
        case "approval.required":
            self = .approvalRequired(try SSEApprovalRequired(from: decoder).approval)
        case "session.status":
            self = .sessionStatus(try SSESessionStatus(from: decoder).status)
        case "context.usage":
            self = .contextUsage(try SSEContextUsage(from: decoder).usage)
        case "session.event":
            self = .sessionEvent(try SSESessionEvent(from: decoder).event)
        default:
            let raw = try JSONValue(from: decoder)
            self = .unknown(event: probe.type, rawData: raw.prettyPrinted)
        }
    }

    public func encode(to encoder: Encoder) throws {
        switch self {
        case .thinkingDelta(let payload):
            try payload.encode(to: encoder)
        case .textDelta(let payload):
            try payload.encode(to: encoder)
        case .toolCallDelta(let payload):
            try payload.encode(to: encoder)
        case .approvalRequired(let approval):
            try SSEApprovalRequired(approval: approval).encode(to: encoder)
        case .sessionStatus(let status):
            try SSESessionStatus(status: status).encode(to: encoder)
        case .contextUsage(let usage):
            try SSEContextUsage(usage: usage).encode(to: encoder)
        case .sessionEvent(let event):
            try SSESessionEvent(event: event).encode(to: encoder)
        case .unknown(_, let rawData):
            var container = encoder.singleValueContainer()
            try container.encode(rawData)
        }
    }

    /// Decode an `SSEFrame` into a typed `SSEEvent`.
    public static func decode(from frame: SSEFrame, decoder: JSONDecoder = JSONDecoder()) throws -> SSEEvent {
        let data = Data(frame.data.utf8)
        if let decoded = try? decoder.decode(SSEEvent.self, from: data) {
            return decoded
        }
        // Fallback: bare durable SessionEvent JSON on `data:`.
        if let durable = try? decoder.decode(SessionEvent.self, from: data) {
            return .sessionEvent(durable)
        }
        return .unknown(event: frame.event, rawData: frame.data)
    }
}
