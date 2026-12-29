import Foundation

/// Token accounting matching `@navis/shared` `TokenUsageSchema`.
public struct TokenUsage: Codable, Sendable, Hashable {
    public var promptTokens: Int
    public var completionTokens: Int
    public var totalTokens: Int
    public var reasoningTokens: Int?
    public var cacheReadTokens: Int?
    public var cacheWriteTokens: Int?

    public init(
        promptTokens: Int = 0,
        completionTokens: Int = 0,
        totalTokens: Int? = nil,
        reasoningTokens: Int? = nil,
        cacheReadTokens: Int? = nil,
        cacheWriteTokens: Int? = nil
    ) {
        self.promptTokens = promptTokens
        self.completionTokens = completionTokens
        self.totalTokens = totalTokens ?? (promptTokens + completionTokens)
        self.reasoningTokens = reasoningTokens
        self.cacheReadTokens = cacheReadTokens
        self.cacheWriteTokens = cacheWriteTokens
    }

    private enum CodingKeys: String, CodingKey {
        case promptTokens
        case completionTokens
        case totalTokens
        case reasoningTokens
        case cacheReadTokens
        case cacheWriteTokens
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let prompt = try container.decodeIfPresent(Int.self, forKey: .promptTokens) ?? 0
        let completion = try container.decodeIfPresent(Int.self, forKey: .completionTokens) ?? 0
        let total = try container.decodeIfPresent(Int.self, forKey: .totalTokens) ?? (prompt + completion)
        self.promptTokens = prompt
        self.completionTokens = completion
        self.totalTokens = total
        self.reasoningTokens = try container.decodeIfPresent(Int.self, forKey: .reasoningTokens)
        self.cacheReadTokens = try container.decodeIfPresent(Int.self, forKey: .cacheReadTokens)
        self.cacheWriteTokens = try container.decodeIfPresent(Int.self, forKey: .cacheWriteTokens)
    }
}

/// Live context window utilization matching `@navis/shared` `ContextUsageSchema`.
public struct ContextUsage: Codable, Sendable, Hashable {
    public var usedTokens: Int
    public var contextWindow: Int
    public var ratio: Double

    public init(usedTokens: Int = 0, contextWindow: Int = 128_000, ratio: Double? = nil) {
        self.usedTokens = usedTokens
        self.contextWindow = contextWindow
        if let ratio {
            self.ratio = ratio
        } else if contextWindow > 0 {
            self.ratio = Double(usedTokens) / Double(contextWindow)
        } else {
            self.ratio = 0
        }
    }

    public var percentageInt: Int {
        min(100, max(0, Int((ratio * 100).rounded())))
    }
}

/// Origin of a tool in the unified tool registry.
public enum ToolSource: String, Codable, Sendable, Hashable {
    case builtin
    case skill
    case mcp
    case crew
}

/// Risk tier classified by `trinity` and enforced by `seraph`.
public enum RiskTier: String, Codable, Sendable, Hashable {
    case read
    case write
    case exec
    case external
}

/// User decision for a pending `seraph` approval request.
public enum ApprovalDecision: String, Codable, Sendable, Hashable {
    case allowOnce = "allow_once"
    case allowSession = "allow_session"
    case deny = "deny"
}

/// Runtime state of a session in `navisd`.
public enum SessionStatus: String, Codable, Sendable, Hashable {
    case idle
    case running
    case awaitingApproval = "awaiting_approval"
    case compacting
}

/// Built-in Matrix Crew specialist identifiers.
public enum MatrixCrewRole: String, Codable, Sendable, CaseIterable, Hashable {
    case trinity
    case seraph
    case mouse
    case keymaker
    case smith

    public var roleSummary: String {
        switch self {
        case .trinity: return "Implementation & Edits"
        case .seraph: return "Review & Security Audit"
        case .mouse: return "Prototyping & Tests"
        case .keymaker: return "MCP & Integration"
        case .smith: return "Parallel Exploration"
        }
    }
}

/// Tool invocation embedded in an `assistant.message` event.
public struct ToolCallRecord: Codable, Sendable, Hashable, Identifiable {
    public var id: String { callId }
    public var callId: String
    public var toolName: String
    public var args: [String: JSONValue]

    public init(callId: String, toolName: String, args: [String: JSONValue]) {
        self.callId = callId
        self.toolName = toolName
        self.args = args
    }
}

/// Pending `seraph` confirmation awaiting user action (root or bubbled from child subagent).
/// Matches `@navis/shared` `PendingApprovalSchema`.
public struct PendingApproval: Codable, Sendable, Hashable, Identifiable {
    public var id: String { approvalId }
    public var approvalId: String
    public var callId: String
    public var toolName: String
    public var args: [String: JSONValue]
    public var source: ToolSource?
    public var riskTier: RiskTier
    public var nonBypassable: Bool
    public var reason: String?
    public var preview: String?
    public var sessionGrantLabel: String?
    public var childSessionId: String?
    public var crewMember: MatrixCrewRole?
    public var requestedAt: String?

    public init(
        approvalId: String,
        callId: String,
        toolName: String,
        args: [String: JSONValue],
        source: ToolSource? = nil,
        riskTier: RiskTier,
        nonBypassable: Bool = false,
        reason: String? = nil,
        preview: String? = nil,
        sessionGrantLabel: String? = nil,
        childSessionId: String? = nil,
        crewMember: MatrixCrewRole? = nil,
        requestedAt: String? = nil
    ) {
        self.approvalId = approvalId
        self.callId = callId
        self.toolName = toolName
        self.args = args
        self.source = source
        self.riskTier = riskTier
        self.nonBypassable = nonBypassable
        self.reason = reason
        self.preview = preview
        self.sessionGrantLabel = sessionGrantLabel
        self.childSessionId = childSessionId
        self.crewMember = crewMember
        self.requestedAt = requestedAt
    }

    private enum CodingKeys: String, CodingKey {
        case approvalId
        case callId
        case toolName
        case args
        case source
        case riskTier
        case nonBypassable
        case reason
        case preview
        case sessionGrantLabel
        case childSessionId
        case crewMember
        case requestedAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.approvalId = try container.decode(String.self, forKey: .approvalId)
        self.callId = try container.decode(String.self, forKey: .callId)
        self.toolName = try container.decode(String.self, forKey: .toolName)
        self.args = try container.decodeIfPresent([String: JSONValue].self, forKey: .args) ?? [:]
        self.source = try container.decodeIfPresent(ToolSource.self, forKey: .source)
        self.riskTier = try container.decode(RiskTier.self, forKey: .riskTier)
        self.nonBypassable = try container.decodeIfPresent(Bool.self, forKey: .nonBypassable) ?? false
        self.reason = try container.decodeIfPresent(String.self, forKey: .reason)
        self.preview = try container.decodeIfPresent(String.self, forKey: .preview)
        self.sessionGrantLabel = try container.decodeIfPresent(String.self, forKey: .sessionGrantLabel)
        self.childSessionId = try container.decodeIfPresent(String.self, forKey: .childSessionId)
        self.crewMember = try container.decodeIfPresent(MatrixCrewRole.self, forKey: .crewMember)
        self.requestedAt = try container.decodeIfPresent(String.self, forKey: .requestedAt)
    }

    public var isNonBypassable: Bool { nonBypassable }

    /// Exact parity with `ApprovalGate` and CLI: session-wide grants are only permitted when
    /// the action is not non-bypassable and carries a non-empty `sessionGrantLabel`.
    public var allowsSessionGrant: Bool {
        guard !nonBypassable, let label = sessionGrantLabel else { return false }
        return !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}

/// Durable session metadata persisted in `~/.navis/sessions/<id>/meta.json`.
/// Matches `@navis/shared` `SessionMetaSchema`.
public struct SessionMeta: Codable, Sendable, Hashable, Identifiable {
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
        updatedAt: String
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
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case title
        case workspacePath
        case providerId
        case model
        case autoApprove
        case parentSessionId
        case crewMember
        case createdAt
        case updatedAt
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try container.decode(String.self, forKey: .id)
        self.title = try container.decode(String.self, forKey: .title)
        self.workspacePath = try container.decode(String.self, forKey: .workspacePath)
        self.providerId = try container.decode(String.self, forKey: .providerId)
        self.model = try container.decode(String.self, forKey: .model)
        self.autoApprove = try container.decodeIfPresent(Bool.self, forKey: .autoApprove) ?? false
        self.parentSessionId = try container.decodeIfPresent(String.self, forKey: .parentSessionId)
        self.crewMember = try container.decodeIfPresent(MatrixCrewRole.self, forKey: .crewMember)
        self.createdAt = try container.decode(String.self, forKey: .createdAt)
        self.updatedAt = try container.decode(String.self, forKey: .updatedAt)
    }
}

// MARK: - Durable Event Payloads (Exact match with `@navis/shared/src/events.ts`)

public struct SessionCreatedPayload: Codable, Sendable, Hashable {
    public var title: String?
    public var workspacePath: String
    public var providerId: String
    public var model: String
    public var autoApprove: Bool
    public var parentSessionId: String?
    public var crewMember: MatrixCrewRole?

    public init(
        title: String? = nil,
        workspacePath: String,
        providerId: String,
        model: String,
        autoApprove: Bool = false,
        parentSessionId: String? = nil,
        crewMember: MatrixCrewRole? = nil
    ) {
        self.title = title
        self.workspacePath = workspacePath
        self.providerId = providerId
        self.model = model
        self.autoApprove = autoApprove
        self.parentSessionId = parentSessionId
        self.crewMember = crewMember
    }

    private enum CodingKeys: String, CodingKey {
        case title, workspacePath, providerId, model, autoApprove, parentSessionId, crewMember
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.title = try c.decodeIfPresent(String.self, forKey: .title)
        self.workspacePath = try c.decode(String.self, forKey: .workspacePath)
        self.providerId = try c.decode(String.self, forKey: .providerId)
        self.model = try c.decode(String.self, forKey: .model)
        self.autoApprove = try c.decodeIfPresent(Bool.self, forKey: .autoApprove) ?? false
        self.parentSessionId = try c.decodeIfPresent(String.self, forKey: .parentSessionId)
        self.crewMember = try c.decodeIfPresent(MatrixCrewRole.self, forKey: .crewMember)
    }
}

public struct SessionModelChangedPayload: Codable, Sendable, Hashable {
    public var providerId: String
    public var model: String
    public var previousProviderId: String?
    public var previousModel: String?

    public init(
        providerId: String,
        model: String,
        previousProviderId: String? = nil,
        previousModel: String? = nil
    ) {
        self.providerId = providerId
        self.model = model
        self.previousProviderId = previousProviderId
        self.previousModel = previousModel
    }
}

public struct TurnStartPayload: Codable, Sendable, Hashable {
    public var turnId: String

    public init(turnId: String) {
        self.turnId = turnId
    }
}

public struct TurnEndPayload: Codable, Sendable, Hashable {
    public var turnId: String
    public var steps: Int
    public var usage: TokenUsage?
    public var contextUsage: ContextUsage?
    public var finishReason: String?

    public init(
        turnId: String,
        steps: Int = 0,
        usage: TokenUsage? = nil,
        contextUsage: ContextUsage? = nil,
        finishReason: String? = nil
    ) {
        self.turnId = turnId
        self.steps = steps
        self.usage = usage
        self.contextUsage = contextUsage
        self.finishReason = finishReason
    }
}

public struct TurnErrorPayload: Codable, Sendable, Hashable {
    public var turnId: String
    public var message: String
    public var code: String?

    public init(turnId: String, message: String, code: String? = nil) {
        self.turnId = turnId
        self.message = message
        self.code = code
    }
}

public struct TurnCancelledPayload: Codable, Sendable, Hashable {
    public var turnId: String
    public var reason: String?

    public init(turnId: String, reason: String? = nil) {
        self.turnId = turnId
        self.reason = reason
    }
}

public enum UserMessageSource: String, Codable, Sendable, Hashable {
    case user
    case steer
}

public struct UserMessagePayload: Codable, Sendable, Hashable {
    public var text: String
    public var source: UserMessageSource

    public init(text: String, source: UserMessageSource = .user) {
        self.text = text
        self.source = source
    }

    private enum CodingKeys: String, CodingKey {
        case text, source
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.text = try c.decode(String.self, forKey: .text)
        self.source = try c.decodeIfPresent(UserMessageSource.self, forKey: .source) ?? .user
    }
}

public struct AssistantMessagePayload: Codable, Sendable, Hashable {
    public var text: String
    public var thinking: String?
    public var thinkingProvider: ProviderType?
    public var toolCalls: [ToolCallRecord]?
    public var usage: TokenUsage?
    public var providerId: String
    public var model: String

    public init(
        text: String,
        thinking: String? = nil,
        thinkingProvider: ProviderType? = nil,
        toolCalls: [ToolCallRecord]? = nil,
        usage: TokenUsage? = nil,
        providerId: String,
        model: String
    ) {
        self.text = text
        self.thinking = thinking
        self.thinkingProvider = thinkingProvider
        self.toolCalls = toolCalls
        self.usage = usage
        self.providerId = providerId
        self.model = model
    }
}

public struct ToolCallPayload: Codable, Sendable, Hashable {
    public var callId: String
    public var toolName: String
    public var args: [String: JSONValue]
    public var source: ToolSource
    public var riskTier: RiskTier

    public init(
        callId: String,
        toolName: String,
        args: [String: JSONValue],
        source: ToolSource,
        riskTier: RiskTier
    ) {
        self.callId = callId
        self.toolName = toolName
        self.args = args
        self.source = source
        self.riskTier = riskTier
    }
}

public struct ToolApprovalRequestedPayload: Codable, Sendable, Hashable {
    public var approvalId: String
    public var callId: String
    public var toolName: String
    public var args: [String: JSONValue]
    public var source: ToolSource?
    public var riskTier: RiskTier
    public var nonBypassable: Bool?
    public var reason: String?
    public var preview: String?
    public var sessionGrantLabel: String?
    public var childSessionId: String?
    public var crewMember: MatrixCrewRole?

    public init(
        approvalId: String,
        callId: String,
        toolName: String,
        args: [String: JSONValue],
        source: ToolSource? = nil,
        riskTier: RiskTier,
        nonBypassable: Bool? = nil,
        reason: String? = nil,
        preview: String? = nil,
        sessionGrantLabel: String? = nil,
        childSessionId: String? = nil,
        crewMember: MatrixCrewRole? = nil
    ) {
        self.approvalId = approvalId
        self.callId = callId
        self.toolName = toolName
        self.args = args
        self.source = source
        self.riskTier = riskTier
        self.nonBypassable = nonBypassable
        self.reason = reason
        self.preview = preview
        self.sessionGrantLabel = sessionGrantLabel
        self.childSessionId = childSessionId
        self.crewMember = crewMember
    }

    public func asPendingApproval(requestedAt: String? = nil) -> PendingApproval {
        PendingApproval(
            approvalId: approvalId,
            callId: callId,
            toolName: toolName,
            args: args,
            source: source,
            riskTier: riskTier,
            nonBypassable: nonBypassable ?? false,
            reason: reason,
            preview: preview,
            sessionGrantLabel: sessionGrantLabel,
            childSessionId: childSessionId,
            crewMember: crewMember,
            requestedAt: requestedAt
        )
    }
}

public struct ToolApprovalResolvedPayload: Codable, Sendable, Hashable {
    public var approvalId: String
    public var decision: ApprovalDecision
    public var note: String?

    public init(approvalId: String, decision: ApprovalDecision, note: String? = nil) {
        self.approvalId = approvalId
        self.decision = decision
        self.note = note
    }
}

public struct ToolResultPayload: Codable, Sendable, Hashable {
    public var callId: String
    public var toolName: String
    public var ok: Bool
    public var output: String
    public var truncated: Bool?
    public var durationMs: Double

    public init(
        callId: String,
        toolName: String,
        ok: Bool,
        output: String,
        truncated: Bool? = nil,
        durationMs: Double
    ) {
        self.callId = callId
        self.toolName = toolName
        self.ok = ok
        self.output = output
        self.truncated = truncated
        self.durationMs = durationMs
    }
}

public struct SkillLoadedPayload: Codable, Sendable, Hashable {
    public var name: String
    public var path: String
    public var content: String

    public init(name: String, path: String, content: String) {
        self.name = name
        self.path = path
        self.content = content
    }
}

public struct SubagentSpawnedPayload: Codable, Sendable, Hashable {
    public var callId: String?
    public var childSessionId: String
    public var crewMember: MatrixCrewRole
    public var prompt: String

    public init(
        callId: String? = nil,
        childSessionId: String,
        crewMember: MatrixCrewRole,
        prompt: String
    ) {
        self.callId = callId
        self.childSessionId = childSessionId
        self.crewMember = crewMember
        self.prompt = prompt
    }
}

public struct SubagentProgressPayload: Codable, Sendable, Hashable {
    public var callId: String?
    public var childSessionId: String
    public var crewMember: MatrixCrewRole
    public var statusText: String
    public var step: Int?

    public init(
        callId: String? = nil,
        childSessionId: String,
        crewMember: MatrixCrewRole,
        statusText: String,
        step: Int? = nil
    ) {
        self.callId = callId
        self.childSessionId = childSessionId
        self.crewMember = crewMember
        self.statusText = statusText
        self.step = step
    }
}

public struct SubagentCompletedPayload: Codable, Sendable, Hashable {
    public var callId: String?
    public var childSessionId: String
    public var crewMember: MatrixCrewRole
    public var ok: Bool
    public var summary: String
    public var usage: TokenUsage?
    public var durationMs: Double?

    public init(
        callId: String? = nil,
        childSessionId: String,
        crewMember: MatrixCrewRole,
        ok: Bool,
        summary: String,
        usage: TokenUsage? = nil,
        durationMs: Double? = nil
    ) {
        self.callId = callId
        self.childSessionId = childSessionId
        self.crewMember = crewMember
        self.ok = ok
        self.summary = summary
        self.usage = usage
        self.durationMs = durationMs
    }
}

public struct ContextCompactedPayload: Codable, Sendable, Hashable {
    public var summary: String
    public var compactedThroughSeq: Int
    public var tokensBefore: Int
    public var tokensAfter: Int

    public init(summary: String, compactedThroughSeq: Int, tokensBefore: Int, tokensAfter: Int) {
        self.summary = summary
        self.compactedThroughSeq = compactedThroughSeq
        self.tokensBefore = tokensBefore
        self.tokensAfter = tokensAfter
    }
}

// MARK: - Discriminated SessionEvent

public enum SessionEventPayload: Sendable, Hashable {
    case sessionCreated(SessionCreatedPayload)
    case sessionModelChanged(SessionModelChangedPayload)
    case turnStart(TurnStartPayload)
    case turnEnd(TurnEndPayload)
    case turnError(TurnErrorPayload)
    case turnCancelled(TurnCancelledPayload)
    case userMessage(UserMessagePayload)
    case assistantMessage(AssistantMessagePayload)
    case toolCall(ToolCallPayload)
    case toolApprovalRequested(ToolApprovalRequestedPayload)
    case toolApprovalResolved(ToolApprovalResolvedPayload)
    case toolResult(ToolResultPayload)
    case skillLoaded(SkillLoadedPayload)
    case subagentSpawned(SubagentSpawnedPayload)
    case subagentProgress(SubagentProgressPayload)
    case subagentCompleted(SubagentCompletedPayload)
    case contextCompacted(ContextCompactedPayload)
    case unknown(type: String, raw: JSONValue)

    public var eventType: String {
        switch self {
        case .sessionCreated: return "session.created"
        case .sessionModelChanged: return "session.model_changed"
        case .turnStart: return "turn.start"
        case .turnEnd: return "turn.end"
        case .turnError: return "turn.error"
        case .turnCancelled: return "turn.cancelled"
        case .userMessage: return "user.message"
        case .assistantMessage: return "assistant.message"
        case .toolCall: return "tool.call"
        case .toolApprovalRequested: return "tool.approval_requested"
        case .toolApprovalResolved: return "tool.approval_resolved"
        case .toolResult: return "tool.result"
        case .skillLoaded: return "skill.loaded"
        case .subagentSpawned: return "subagent.spawned"
        case .subagentProgress: return "subagent.progress"
        case .subagentCompleted: return "subagent.completed"
        case .contextCompacted: return "context.compacted"
        case .unknown(let type, _): return type
        }
    }
}

/// Durable append-only JSONL event record matching `@navis/shared` `DurableSessionEventSchema`.
public struct SessionEvent: Codable, Sendable, Hashable, Identifiable {
    public var id: Int { seq }
    public var seq: Int
    public var ts: String
    public var type: String
    public var payload: SessionEventPayload

    public init(seq: Int, ts: String, payload: SessionEventPayload) {
        self.seq = seq
        self.ts = ts
        self.type = payload.eventType
        self.payload = payload
    }

    private enum CodingKeys: String, CodingKey {
        case seq
        case ts
        case type
        case payload
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.seq = try container.decode(Int.self, forKey: .seq)
        self.ts = try container.decode(String.self, forKey: .ts)
        let eventType = try container.decode(String.self, forKey: .type)
        self.type = eventType

        switch eventType {
        case "session.created":
            self.payload = .sessionCreated(try container.decode(SessionCreatedPayload.self, forKey: .payload))
        case "session.model_changed":
            self.payload = .sessionModelChanged(try container.decode(SessionModelChangedPayload.self, forKey: .payload))
        case "turn.start":
            self.payload = .turnStart(try container.decode(TurnStartPayload.self, forKey: .payload))
        case "turn.end":
            self.payload = .turnEnd(try container.decode(TurnEndPayload.self, forKey: .payload))
        case "turn.error":
            self.payload = .turnError(try container.decode(TurnErrorPayload.self, forKey: .payload))
        case "turn.cancelled":
            self.payload = .turnCancelled(try container.decode(TurnCancelledPayload.self, forKey: .payload))
        case "user.message":
            self.payload = .userMessage(try container.decode(UserMessagePayload.self, forKey: .payload))
        case "assistant.message":
            self.payload = .assistantMessage(try container.decode(AssistantMessagePayload.self, forKey: .payload))
        case "tool.call":
            self.payload = .toolCall(try container.decode(ToolCallPayload.self, forKey: .payload))
        case "tool.approval_requested":
            self.payload = .toolApprovalRequested(try container.decode(ToolApprovalRequestedPayload.self, forKey: .payload))
        case "tool.approval_resolved":
            self.payload = .toolApprovalResolved(try container.decode(ToolApprovalResolvedPayload.self, forKey: .payload))
        case "tool.result":
            self.payload = .toolResult(try container.decode(ToolResultPayload.self, forKey: .payload))
        case "skill.loaded":
            self.payload = .skillLoaded(try container.decode(SkillLoadedPayload.self, forKey: .payload))
        case "subagent.spawned":
            self.payload = .subagentSpawned(try container.decode(SubagentSpawnedPayload.self, forKey: .payload))
        case "subagent.progress":
            self.payload = .subagentProgress(try container.decode(SubagentProgressPayload.self, forKey: .payload))
        case "subagent.completed":
            self.payload = .subagentCompleted(try container.decode(SubagentCompletedPayload.self, forKey: .payload))
        case "context.compacted":
            self.payload = .contextCompacted(try container.decode(ContextCompactedPayload.self, forKey: .payload))
        default:
            let raw = try container.decodeIfPresent(JSONValue.self, forKey: .payload) ?? .null
            self.payload = .unknown(type: eventType, raw: raw)
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(seq, forKey: .seq)
        try container.encode(ts, forKey: .ts)
        try container.encode(type, forKey: .type)

        switch payload {
        case .sessionCreated(let p): try container.encode(p, forKey: .payload)
        case .sessionModelChanged(let p): try container.encode(p, forKey: .payload)
        case .turnStart(let p): try container.encode(p, forKey: .payload)
        case .turnEnd(let p): try container.encode(p, forKey: .payload)
        case .turnError(let p): try container.encode(p, forKey: .payload)
        case .turnCancelled(let p): try container.encode(p, forKey: .payload)
        case .userMessage(let p): try container.encode(p, forKey: .payload)
        case .assistantMessage(let p): try container.encode(p, forKey: .payload)
        case .toolCall(let p): try container.encode(p, forKey: .payload)
        case .toolApprovalRequested(let p): try container.encode(p, forKey: .payload)
        case .toolApprovalResolved(let p): try container.encode(p, forKey: .payload)
        case .toolResult(let p): try container.encode(p, forKey: .payload)
        case .skillLoaded(let p): try container.encode(p, forKey: .payload)
        case .subagentSpawned(let p): try container.encode(p, forKey: .payload)
        case .subagentProgress(let p): try container.encode(p, forKey: .payload)
        case .subagentCompleted(let p): try container.encode(p, forKey: .payload)
        case .contextCompacted(let p): try container.encode(p, forKey: .payload)
        case .unknown(_, let raw): try container.encode(raw, forKey: .payload)
        }
    }
}
