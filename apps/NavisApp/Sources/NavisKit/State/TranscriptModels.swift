import Foundation

/// Live ephemeral streaming buffers for an in-flight assistant step.
public struct StreamingToolCall: Sendable, Hashable, Identifiable {
    public var id: String { callId }
    public var callId: String
    public var toolName: String
    public var argsBuffer: String

    public init(callId: String, toolName: String = "", argsBuffer: String = "") {
        self.callId = callId
        self.toolName = toolName
        self.argsBuffer = argsBuffer
    }
}

public struct LiveStreamingState: Sendable, Hashable {
    public var thinkingText: String = ""
    public var assistantText: String = ""
    public var toolCalls: [StreamingToolCall] = []

    public init(
        thinkingText: String = "",
        assistantText: String = "",
        toolCalls: [StreamingToolCall] = []
    ) {
        self.thinkingText = thinkingText
        self.assistantText = assistantText
        self.toolCalls = toolCalls
    }

    public var isEmpty: Bool {
        thinkingText.isEmpty && assistantText.isEmpty && toolCalls.isEmpty
    }

    public mutating func reset() {
        thinkingText = ""
        assistantText = ""
        toolCalls.removeAll()
    }
}

public struct AssistantTranscriptItem: Sendable, Hashable, Identifiable {
    public var id: String { "assistant-\(seq)" }
    public var seq: Int
    public var ts: String
    public var text: String
    public var thinking: String?
    public var thinkingProvider: ProviderType?
    public var providerId: String
    public var model: String
    public var usage: TokenUsage?

    public init(
        seq: Int,
        ts: String,
        text: String,
        thinking: String?,
        thinkingProvider: ProviderType?,
        providerId: String,
        model: String,
        usage: TokenUsage?
    ) {
        self.seq = seq
        self.ts = ts
        self.text = text
        self.thinking = thinking
        self.thinkingProvider = thinkingProvider
        self.providerId = providerId
        self.model = model
        self.usage = usage
    }
}

/// Terminal state applied to unresolved tool calls or subagents when a turn ends without their result.
public enum InvocationTerminationState: String, Sendable, Hashable {
    case cancelled
    case error
    case aborted
}

public struct ToolInvocationItem: Sendable, Hashable, Identifiable {
    public var id: String { "tool-\(seq)-\(callId)" }
    public var seq: Int
    public var ts: String
    public var callId: String
    public var toolName: String
    public var args: [String: JSONValue]
    public var source: ToolSource
    public var riskTier: RiskTier
    public var result: ToolResultPayload?
    public var approvalDecision: ApprovalDecision?
    public var approvalNote: String?
    public var terminationState: InvocationTerminationState?

    public init(
        seq: Int,
        ts: String,
        callId: String,
        toolName: String,
        args: [String: JSONValue],
        source: ToolSource,
        riskTier: RiskTier,
        result: ToolResultPayload? = nil,
        approvalDecision: ApprovalDecision? = nil,
        approvalNote: String? = nil,
        terminationState: InvocationTerminationState? = nil
    ) {
        self.seq = seq
        self.ts = ts
        self.callId = callId
        self.toolName = toolName
        self.args = args
        self.source = source
        self.riskTier = riskTier
        self.result = result
        self.approvalDecision = approvalDecision
        self.approvalNote = approvalNote
        self.terminationState = terminationState
    }

    /// Parses `mcp__<serverId>__<toolName>` into `(serverId, shortToolName)` when applicable.
    public var mcpDisplayParts: (serverId: String, toolName: String)? {
        guard source == .mcp || toolName.hasPrefix("mcp__") else { return nil }
        let parts = toolName.split(separator: "__", maxSplits: 2, omittingEmptySubsequences: false)
        if parts.count == 3, parts[0] == "mcp" {
            return (String(parts[1]), String(parts[2]))
        }
        return nil
    }
}

public struct SkillLoadedItem: Sendable, Hashable, Identifiable {
    public var id: String { "skill-\(seq)-\(name)" }
    public var seq: Int
    public var ts: String
    public var name: String
    public var path: String
    public var content: String

    public init(seq: Int, ts: String, name: String, path: String, content: String) {
        self.seq = seq
        self.ts = ts
        self.name = name
        self.path = path
        self.content = content
    }
}

public struct SubagentCardItem: Sendable, Hashable, Identifiable {
    public var id: String { "subagent-\(childSessionId)" }
    public var seq: Int
    public var ts: String
    public var childSessionId: String
    public var crewMember: MatrixCrewRole
    public var prompt: String
    public var progressUpdates: [String]
    public var isCompleted: Bool
    public var ok: Bool?
    public var summary: String?
    public var usage: TokenUsage?
    public var terminationState: InvocationTerminationState?

    public init(
        seq: Int,
        ts: String,
        childSessionId: String,
        crewMember: MatrixCrewRole,
        prompt: String,
        progressUpdates: [String] = [],
        isCompleted: Bool = false,
        ok: Bool? = nil,
        summary: String? = nil,
        usage: TokenUsage? = nil,
        terminationState: InvocationTerminationState? = nil
    ) {
        self.seq = seq
        self.ts = ts
        self.childSessionId = childSessionId
        self.crewMember = crewMember
        self.prompt = prompt
        self.progressUpdates = progressUpdates
        self.isCompleted = isCompleted
        self.ok = ok
        self.summary = summary
        self.usage = usage
        self.terminationState = terminationState
    }
}

public struct ContextCompactedItem: Sendable, Hashable, Identifiable {
    public var id: String { "compact-\(seq)" }
    public var seq: Int
    public var ts: String
    public var summary: String
    public var compactedThroughSeq: Int
    public var tokensBefore: Int
    public var tokensAfter: Int

    public init(
        seq: Int,
        ts: String,
        summary: String,
        compactedThroughSeq: Int,
        tokensBefore: Int,
        tokensAfter: Int
    ) {
        self.seq = seq
        self.ts = ts
        self.summary = summary
        self.compactedThroughSeq = compactedThroughSeq
        self.tokensBefore = tokensBefore
        self.tokensAfter = tokensAfter
    }
}

/// Renderable item in the conversation timeline derived deterministically from durable `SessionEvent`s.
public enum TranscriptItem: Sendable, Hashable, Identifiable {
    case userMessage(seq: Int, ts: String, text: String, source: UserMessageSource)
    case assistant(AssistantTranscriptItem)
    case toolInvocation(ToolInvocationItem)
    case skillLoaded(SkillLoadedItem)
    case subagent(SubagentCardItem)
    case contextCompacted(ContextCompactedItem)
    case modelChanged(seq: Int, ts: String, providerId: String, model: String)
    case turnError(seq: Int, ts: String, message: String, code: String?)
    case turnCancelled(seq: Int, ts: String, reason: String?)

    public var id: String {
        switch self {
        case .userMessage(let seq, _, _, _): return "user-\(seq)"
        case .assistant(let item): return item.id
        case .toolInvocation(let item): return item.id
        case .skillLoaded(let item): return item.id
        case .subagent(let item): return item.id
        case .contextCompacted(let item): return item.id
        case .modelChanged(let seq, _, _, _): return "model-\(seq)"
        case .turnError(let seq, _, _, _): return "error-\(seq)"
        case .turnCancelled(let seq, _, _): return "cancelled-\(seq)"
        }
    }
}

/// On-demand expanded state for a child Matrix Crew subagent session.
public struct SubagentTranscriptState: Sendable, Hashable {
    public var childSessionId: String
    public var isExpanded: Bool = false
    public var isLoading: Bool = false
    public var status: SessionStatus = .idle
    public var events: [SessionEvent] = []
    public var items: [TranscriptItem] = []
    public var liveStream: LiveStreamingState = LiveStreamingState()
    public var errorMessage: String?

    public init(childSessionId: String) {
        self.childSessionId = childSessionId
    }
}

/// Pure function projecting durable `SessionEvent`s into conversation cards.
public enum TranscriptBuilder {
    public static func build(from events: [SessionEvent]) -> [TranscriptItem] {
        var items: [TranscriptItem] = []
        var toolIndexByCallId: [String: Int] = [:]
        var callIdByApprovalId: [String: String] = [:]
        var subagentIndexByChildId: [String: Int] = [:]

        func finalizeUnresolvedItems(as state: InvocationTerminationState) {
            for idx in items.indices {
                switch items[idx] {
                case .toolInvocation(var item) where item.result == nil && item.terminationState == nil:
                    item.terminationState = state
                    items[idx] = .toolInvocation(item)
                case .subagent(var card) where !card.isCompleted && card.terminationState == nil:
                    card.terminationState = state
                    items[idx] = .subagent(card)
                default:
                    break
                }
            }
        }

        for event in events {
            switch event.payload {
            case .userMessage(let payload):
                items.append(.userMessage(seq: event.seq, ts: event.ts, text: payload.text, source: payload.source))

            case .assistantMessage(let payload):
                let hasText = !payload.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                let hasThinking = !(payload.thinking?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
                if hasText || hasThinking {
                    items.append(.assistant(AssistantTranscriptItem(
                        seq: event.seq,
                        ts: event.ts,
                        text: payload.text,
                        thinking: payload.thinking,
                        thinkingProvider: payload.thinkingProvider,
                        providerId: payload.providerId,
                        model: payload.model,
                        usage: payload.usage
                    )))
                }

            case .toolCall(let payload):
                let invocation = ToolInvocationItem(
                    seq: event.seq,
                    ts: event.ts,
                    callId: payload.callId,
                    toolName: payload.toolName,
                    args: payload.args,
                    source: payload.source,
                    riskTier: payload.riskTier
                )
                toolIndexByCallId[payload.callId] = items.count
                items.append(.toolInvocation(invocation))

            case .toolApprovalRequested(let payload):
                callIdByApprovalId[payload.approvalId] = payload.callId

            case .toolApprovalResolved(let payload):
                if let callId = callIdByApprovalId[payload.approvalId],
                   let idx = toolIndexByCallId[callId],
                   case .toolInvocation(var item) = items[idx]
                {
                    item.approvalDecision = payload.decision
                    item.approvalNote = payload.note
                    items[idx] = .toolInvocation(item)
                }

            case .toolResult(let payload):
                if let idx = toolIndexByCallId[payload.callId],
                   case .toolInvocation(var item) = items[idx]
                {
                    item.result = payload
                    items[idx] = .toolInvocation(item)
                } else {
                    // Orphan result fallback (e.g. partial replay).
                    let inferredSource: ToolSource = payload.toolName.hasPrefix("mcp__") ? .mcp : .builtin
                    let item = ToolInvocationItem(
                        seq: event.seq,
                        ts: event.ts,
                        callId: payload.callId,
                        toolName: payload.toolName,
                        args: [:],
                        source: inferredSource,
                        riskTier: .read,
                        result: payload
                    )
                    toolIndexByCallId[payload.callId] = items.count
                    items.append(.toolInvocation(item))
                }

            case .skillLoaded(let payload):
                items.append(.skillLoaded(SkillLoadedItem(
                    seq: event.seq,
                    ts: event.ts,
                    name: payload.name,
                    path: payload.path,
                    content: payload.content
                )))

            case .subagentSpawned(let payload):
                let card = SubagentCardItem(
                    seq: event.seq,
                    ts: event.ts,
                    childSessionId: payload.childSessionId,
                    crewMember: payload.crewMember,
                    prompt: payload.prompt
                )
                subagentIndexByChildId[payload.childSessionId] = items.count
                items.append(.subagent(card))

            case .subagentProgress(let payload):
                if let idx = subagentIndexByChildId[payload.childSessionId],
                   case .subagent(var card) = items[idx]
                {
                    card.progressUpdates.append(payload.statusText)
                    items[idx] = .subagent(card)
                } else {
                    let card = SubagentCardItem(
                        seq: event.seq,
                        ts: event.ts,
                        childSessionId: payload.childSessionId,
                        crewMember: payload.crewMember,
                        prompt: "",
                        progressUpdates: [payload.statusText]
                    )
                    subagentIndexByChildId[payload.childSessionId] = items.count
                    items.append(.subagent(card))
                }

            case .subagentCompleted(let payload):
                if let idx = subagentIndexByChildId[payload.childSessionId],
                   case .subagent(var card) = items[idx]
                {
                    card.isCompleted = true
                    card.ok = payload.ok
                    card.summary = payload.summary
                    card.usage = payload.usage
                    items[idx] = .subagent(card)
                } else {
                    let card = SubagentCardItem(
                        seq: event.seq,
                        ts: event.ts,
                        childSessionId: payload.childSessionId,
                        crewMember: payload.crewMember,
                        prompt: "",
                        isCompleted: true,
                        ok: payload.ok,
                        summary: payload.summary,
                        usage: payload.usage
                    )
                    subagentIndexByChildId[payload.childSessionId] = items.count
                    items.append(.subagent(card))
                }

            case .contextCompacted(let payload):
                items.append(.contextCompacted(ContextCompactedItem(
                    seq: event.seq,
                    ts: event.ts,
                    summary: payload.summary,
                    compactedThroughSeq: payload.compactedThroughSeq,
                    tokensBefore: payload.tokensBefore,
                    tokensAfter: payload.tokensAfter
                )))

            case .sessionModelChanged(let payload):
                items.append(.modelChanged(
                    seq: event.seq,
                    ts: event.ts,
                    providerId: payload.providerId,
                    model: payload.model
                ))

            case .turnError(let payload):
                finalizeUnresolvedItems(as: .error)
                items.append(.turnError(
                    seq: event.seq,
                    ts: event.ts,
                    message: payload.message,
                    code: payload.code
                ))

            case .turnCancelled(let payload):
                finalizeUnresolvedItems(as: .cancelled)
                items.append(.turnCancelled(
                    seq: event.seq,
                    ts: event.ts,
                    reason: payload.reason
                ))

            case .turnEnd:
                finalizeUnresolvedItems(as: .aborted)

            case .sessionCreated, .turnStart, .unknown:
                break
            }
        }

        return items
    }
}
