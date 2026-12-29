import NavisKit
import SwiftUI

/// Renders a single durable `TranscriptItem` inside the conversation scroll view.
struct TranscriptItemView: View {
    let item: TranscriptItem
    @Bindable var store: AppStore
    var speakerName: String = "morpheus"

    var body: some View {
        switch item {
        case .userMessage(_, _, let text, let source):
            UserBubbleView(text: text, source: source)

        case .assistant(let assistant):
            AssistantBubbleView(item: assistant, speakerName: speakerName)

        case .toolInvocation(let invocation):
            ToolCallCardView(item: invocation)

        case .skillLoaded(let skill):
            SkillLoadedCardView(item: skill)

        case .subagent(let card):
            SubagentCardView(card: card, store: store)

        case .contextCompacted(let compacted):
            ContextCompactedCardView(item: compacted)

        case .modelChanged(_, _, let providerId, let model):
            NoticePillView(
                icon: "cpu",
                color: .secondary,
                text: "Switched model to \(providerId) / \(model)"
            )

        case .turnError(_, _, let message, let code):
            NoticePillView(
                icon: "exclamationmark.triangle.fill",
                color: NavisPalette.danger,
                text: code.map { "[\($0)] \(message)" } ?? message
            )

        case .turnCancelled(_, _, let reason):
            NoticePillView(
                icon: "stop.circle",
                color: NavisPalette.warning,
                text: reason.map { "Turn cancelled: \($0)" } ?? "Turn cancelled"
            )
        }
    }
}

// MARK: - Markdown Renderer

struct MarkdownContentView: View {
    let markdown: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                switch block {
                case .code(let language, let code):
                    VStack(alignment: .leading, spacing: 4) {
                        if !language.isEmpty {
                            Text(language)
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.secondary)
                        }
                        ScrollView(.horizontal, showsIndicators: true) {
                            Text(code)
                                .font(.system(.callout, design: .monospaced))
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                    .padding(10)
                    .background(
                        RoundedRectangle(cornerRadius: 7)
                            .fill(Color(nsColor: .textBackgroundColor))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 7)
                            .strokeBorder(Color.secondary.opacity(0.2), lineWidth: 1)
                    )

                case .prose(let text):
                    if let attributed = try? AttributedString(
                        markdown: text,
                        options: AttributedString.MarkdownParsingOptions(
                            interpretedSyntax: .inlineOnlyPreservingWhitespace
                        )
                    ) {
                        Text(attributed)
                            .font(.body)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    } else {
                        Text(text)
                            .font(.body)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            }
        }
    }

    private enum MarkdownBlock {
        case prose(String)
        case code(language: String, content: String)
    }

    private var blocks: [MarkdownBlock] {
        var result: [MarkdownBlock] = []
        let lines = markdown.components(separatedBy: "\n")
        var proseBuffer: [String] = []
        var codeBuffer: [String] = []
        var inCodeFence = false
        var codeLang = ""

        func flushProse() {
            let joined = proseBuffer.joined(separator: "\n")
            if !joined.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                result.append(.prose(joined))
            }
            proseBuffer.removeAll()
        }

        for line in lines {
            if line.hasPrefix("```") {
                if !inCodeFence {
                    flushProse()
                    inCodeFence = true
                    codeLang = String(line.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                    codeBuffer.removeAll()
                } else {
                    result.append(.code(language: codeLang, content: codeBuffer.joined(separator: "\n")))
                    inCodeFence = false
                    codeLang = ""
                    codeBuffer.removeAll()
                }
            } else if inCodeFence {
                codeBuffer.append(line)
            } else {
                proseBuffer.append(line)
            }
        }

        if inCodeFence {
            result.append(.code(language: codeLang, content: codeBuffer.joined(separator: "\n")))
        } else {
            flushProse()
        }

        if result.isEmpty && !markdown.isEmpty {
            return [.prose(markdown)]
        }
        return result
    }
}

// MARK: - User & Assistant Bubbles

struct UserBubbleView: View {
    let text: String
    let source: UserMessageSource

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Image(systemName: NavisSymbolCatalog.userAvatarSymbol)
                    .font(.caption)
                    .symbolRenderingMode(.hierarchical)
                    .foregroundStyle(Color.accentColor)
                Text("You")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Color.accentColor)
                if source == .steer {
                    Text("Steer")
                        .font(.caption2.weight(.semibold))
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(Capsule().fill(Color.accentColor.opacity(0.15)))
                        .foregroundStyle(Color.accentColor)
                }
            }
            Text(text)
                .font(.body)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 10)
                .fill(Color.accentColor.opacity(0.08))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .strokeBorder(Color.accentColor.opacity(0.2), lineWidth: 1)
        )
    }
}

struct AssistantBubbleView: View {
    let item: AssistantTranscriptItem
    var speakerName: String = "morpheus"

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                NavisIcons.speakerIcon(for: speakerName, size: 13)
                Text(speakerName)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                if !item.model.isEmpty {
                    Text(item.model)
                        .font(.caption2)
                        .foregroundStyle(.tertiary)
                }
                Spacer()
                if let usage = item.usage {
                    Text("\(usage.totalTokens.formatted()) tok")
                        .font(.system(.caption2, design: .monospaced))
                        .foregroundStyle(.tertiary)
                }
            }

            if let thinking = item.thinking, !thinking.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                ThinkingCardView(thinking: thinking, isStreaming: false)
            }

            if !item.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                MarkdownContentView(markdown: item.text)
            }
        }
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 10)
                .fill(Color(nsColor: .controlBackgroundColor))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .strokeBorder(Color.secondary.opacity(0.16), lineWidth: 1)
        )
    }
}

struct LiveStreamingBubbleView: View {
    let stream: LiveStreamingState
    let status: SessionStatus
    var speakerName: String = "morpheus"

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                ProgressView()
                    .controlSize(.mini)
                NavisIcons.speakerIcon(for: speakerName, size: 12)
                Text(liveStatusLabel)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(status == .compacting ? NavisPalette.mouse : NavisPalette.accent)
            }

            if !stream.thinkingText.isEmpty {
                ThinkingCardView(thinking: stream.thinkingText, isStreaming: true)
            }

            if !stream.assistantText.isEmpty {
                MarkdownContentView(markdown: stream.assistantText)
            }

            ForEach(stream.toolCalls) { call in
                HStack(spacing: 6) {
                    ProgressView()
                        .controlSize(.mini)
                    Text("Preparing tool: \(call.toolName.isEmpty ? call.callId : call.toolName)")
                        .font(.system(.caption, design: .monospaced))
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(
                    RoundedRectangle(cornerRadius: 6)
                        .fill(Color.secondary.opacity(0.08))
                )
            }
        }
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 10)
                .fill((status == .compacting ? NavisPalette.mouse : Color.blue).opacity(0.05))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .strokeBorder((status == .compacting ? NavisPalette.mouse : Color.blue).opacity(0.25), lineWidth: 1)
        )
    }

    private var liveStatusLabel: String {
        switch status {
        case .awaitingApproval:
            return "\(speakerName) (Awaiting approval…)"
        case .compacting:
            return "\(speakerName) (Compacting…)"
        case .idle, .running:
            return "\(speakerName) (Streaming…)"
        }
    }
}

// MARK: - Collapsible Cards

struct ThinkingCardView: View {
    let thinking: String
    let isStreaming: Bool
    @State private var isExpanded: Bool = false

    var body: some View {
        DisclosureGroup(isExpanded: $isExpanded) {
            Text(thinking)
                .font(.system(.caption, design: .monospaced))
                .foregroundStyle(.secondary)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, 6)
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "brain")
                    .font(.caption)
                    .symbolRenderingMode(.hierarchical)
                    .foregroundStyle(.secondary)
                Text(isStreaming ? "Thinking…" : "Thinking")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(.secondary)
                Text("(\(thinking.count) chars)")
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
        }
        .padding(8)
        .background(
            RoundedRectangle(cornerRadius: 7)
                .fill(Color.secondary.opacity(0.07))
        )
    }
}

struct ToolCallCardView: View {
    let item: ToolInvocationItem
    @State private var isExpanded: Bool = false

    var body: some View {
        let isMCP = item.mcpDisplayParts != nil

        DisclosureGroup(isExpanded: $isExpanded) {
            VStack(alignment: .leading, spacing: 8) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("Arguments")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                    ScrollView {
                        Text(JSONValue.object(item.args).prettyPrinted)
                            .font(.system(.caption, design: .monospaced))
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(6)
                    }
                    .frame(maxHeight: 220)
                    .background(RoundedRectangle(cornerRadius: 5).fill(Color(nsColor: .textBackgroundColor)))
                }

                if let note = item.approvalNote, !note.isEmpty {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("Approval Note")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.secondary)
                        Text(note)
                            .font(.caption)
                            .textSelection(.enabled)
                    }
                }

                if let result = item.result {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack {
                            Text("Output")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.secondary)
                            if result.truncated == true {
                                Text("Truncated")
                                    .font(.caption2)
                                    .foregroundStyle(.orange)
                            }
                            Spacer()
                            Text("\(Int(result.durationMs.rounded())) ms")
                                .font(.system(.caption2, design: .monospaced))
                                .foregroundStyle(.tertiary)
                        }
                        ScrollView {
                            Text(result.output.isEmpty ? "(empty output)" : result.output)
                                .font(.system(.caption, design: .monospaced))
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(6)
                        }
                        .frame(maxHeight: 220)
                        .background(RoundedRectangle(cornerRadius: 5).fill(Color(nsColor: .textBackgroundColor)))
                    }
                }
            }
            .padding(.top, 6)
        } label: {
            HStack(spacing: 6) {
                NavisIcons.tool(name: item.toolName, source: item.source)

                Text(headerTitle)
                    .font(.system(.caption, design: .monospaced).weight(.semibold))

                let summary = JSONValue.object(item.args).compactSummary
                if !summary.isEmpty {
                    Text(summary)
                        .font(.system(.caption, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }

                Spacer()

                if let decision = item.approvalDecision {
                    Text(decision.rawValue)
                        .font(.caption2)
                        .foregroundStyle(decision == .deny ? NavisPalette.danger : .secondary)
                }

                statusBadge
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: 8)
                .fill((isMCP ? NavisPalette.keymaker : Color.secondary).opacity(0.07))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8)
                .strokeBorder((isMCP ? NavisPalette.keymaker : Color.secondary).opacity(0.2), lineWidth: 1)
        )
    }

    private var headerTitle: String {
        if let mcp = item.mcpDisplayParts {
            return "MCP Call (keymaker): \(mcp.serverId).\(mcp.toolName)"
        }
        return "Tool Call: \(item.toolName)"
    }

    @ViewBuilder
    private var statusBadge: some View {
        if let result = item.result {
            Text(result.ok ? "OK" : "Error")
                .font(.caption2.weight(.semibold))
                .padding(.horizontal, 6)
                .padding(.vertical, 1)
                .background(Capsule().fill((result.ok ? Color.green : Color.red).opacity(0.16)))
                .foregroundStyle(result.ok ? .green : .red)
        } else if let termination = item.terminationState {
            let (label, color): (String, Color) = switch termination {
            case .cancelled: ("Cancelled", .orange)
            case .error: ("Error", .red)
            case .aborted: ("Aborted", .secondary)
            }
            Text(label)
                .font(.caption2.weight(.semibold))
                .padding(.horizontal, 6)
                .padding(.vertical, 1)
                .background(Capsule().fill(color.opacity(0.16)))
                .foregroundStyle(color)
        } else {
            HStack(spacing: 4) {
                ProgressView()
                    .controlSize(.mini)
                Text("Running")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        }
    }
}

struct SkillLoadedCardView: View {
    let item: SkillLoadedItem
    @State private var isExpanded: Bool = false

    var body: some View {
        DisclosureGroup(isExpanded: $isExpanded) {
            VStack(alignment: .leading, spacing: 6) {
                Text(item.path)
                    .font(.system(.caption2, design: .monospaced))
                    .foregroundStyle(.secondary)
                    .textSelection(.enabled)

                ScrollView {
                    Text(item.content)
                        .font(.system(.caption, design: .monospaced))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(8)
                }
                .frame(maxHeight: 240)
                .background(RoundedRectangle(cornerRadius: 6).fill(Color(nsColor: .textBackgroundColor)))
            }
            .padding(.top, 6)
        } label: {
            HStack(spacing: 6) {
                NavisIcons.tool(name: "load_skill", source: .skill)
                Text("Skill Loaded (tank): \(item.name)")
                    .font(.caption.weight(.semibold))
                Spacer()
                Text("SKILL.md")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: 8)
                .fill(NavisPalette.tank.opacity(0.07))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8)
                .strokeBorder(NavisPalette.tank.opacity(0.22), lineWidth: 1)
        )
    }
}

/// Matrix Crew subagent card showing coarse progress live and fetching the full child transcript on expand.
struct SubagentCardView: View {
    let card: SubagentCardItem
    @Bindable var store: AppStore

    private var state: SubagentTranscriptState {
        store.subagentStates[card.childSessionId] ?? SubagentTranscriptState(childSessionId: card.childSessionId)
    }

    var body: some View {
        let crewTint = NavisIcons.crewColor(card.crewMember)

        VStack(alignment: .leading, spacing: 8) {
            Button {
                Task {
                    await store.toggleSubagentExpanded(childSessionId: card.childSessionId)
                }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: state.isExpanded ? "chevron.down" : "chevron.right")
                        .font(.caption2)
                        .foregroundStyle(.secondary)

                    NavisIcons.crew(card.crewMember)

                    Text("Subagent (\(card.crewMember.rawValue))")
                        .font(.caption.weight(.semibold))

                    if let latest = card.summary ?? card.progressUpdates.last ?? (card.prompt.isEmpty ? nil : card.prompt) {
                        Text(latest)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }

                    Spacer()

                    subagentStatusBadge
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if state.isExpanded {
                VStack(alignment: .leading, spacing: 8) {
                    if !card.prompt.isEmpty {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Delegated Task")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.secondary)
                            Text(card.prompt)
                                .font(.caption)
                                .textSelection(.enabled)
                        }
                    }

                    if !card.progressUpdates.isEmpty {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Progress")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.secondary)
                            ForEach(Array(card.progressUpdates.enumerated()), id: \.offset) { _, line in
                                Text("• \(line)")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }

                    if let summary = card.summary, !summary.isEmpty {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Summary")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.secondary)
                            MarkdownContentView(markdown: summary)
                        }
                    }

                    Divider()

                    // On-demand child session transcript fetched via GET /sessions/:childId
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text("Child Session Transcript (\(card.childSessionId))")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.secondary)
                            Spacer()
                            Button {
                                Task {
                                    await store.loadChildSessionTranscript(childSessionId: card.childSessionId)
                                }
                            } label: {
                                Image(systemName: "arrow.clockwise")
                                    .font(.caption2)
                                    .frame(minWidth: 28, minHeight: 28)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .foregroundStyle(.secondary)
                            .accessibilityLabel("Refresh child session transcript")
                            .help("Refresh child session transcript")
                        }

                        if let error = state.errorMessage {
                            HStack(alignment: .top, spacing: 6) {
                                Image(systemName: "exclamationmark.triangle.fill")
                                    .font(.caption)
                                    .symbolRenderingMode(.hierarchical)
                                    .foregroundStyle(NavisPalette.danger)
                                Text(
                                    state.items.isEmpty
                                        ? "Failed to load child transcript: \(error)"
                                        : "Child stream error: \(error)"
                                )
                                .font(.caption)
                                .foregroundStyle(NavisPalette.danger)
                                .textSelection(.enabled)
                            }
                        }

                        if state.isLoading && state.items.isEmpty {
                            HStack(spacing: 6) {
                                ProgressView().controlSize(.mini)
                                Text("Loading child transcript…")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        } else if state.items.isEmpty && state.liveStream.isEmpty {
                            if state.errorMessage == nil {
                                Text("No child transcript events yet.")
                                    .font(.caption)
                                    .foregroundStyle(.tertiary)
                            }
                        } else {
                            if state.isLoading {
                                HStack(spacing: 6) {
                                    ProgressView().controlSize(.mini)
                                    Text("Refreshing child transcript…")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                            }
                            ForEach(state.items) { childItem in
                                TranscriptItemView(
                                    item: childItem,
                                    store: store,
                                    speakerName: card.crewMember.rawValue
                                )
                            }
                            if !state.liveStream.isEmpty {
                                LiveStreamingBubbleView(
                                    stream: state.liveStream,
                                    status: state.status,
                                    speakerName: card.crewMember.rawValue
                                )
                            }
                        }
                    }
                    .padding(8)
                    .background(
                        RoundedRectangle(cornerRadius: 6)
                            .fill(Color(nsColor: .textBackgroundColor).opacity(0.7))
                    )
                }
                .padding(.top, 4)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(
            RoundedRectangle(cornerRadius: 8)
                .fill(crewTint.opacity(0.07))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8)
                .strokeBorder(crewTint.opacity(0.24), lineWidth: 1)
        )
    }

    @ViewBuilder
    private var subagentStatusBadge: some View {
        if card.isCompleted {
            let ok = card.ok ?? true
            Text(ok ? "Completed" : "Failed")
                .font(.caption2.weight(.semibold))
                .padding(.horizontal, 6)
                .padding(.vertical, 1)
                .background(Capsule().fill((ok ? NavisPalette.success : NavisPalette.danger).opacity(0.16)))
                .foregroundStyle(ok ? NavisPalette.success : NavisPalette.danger)
        } else if let termination = card.terminationState {
            let (label, color): (String, Color) = switch termination {
            case .cancelled: ("Cancelled", NavisPalette.warning)
            case .error: ("Failed", NavisPalette.danger)
            case .aborted: ("Aborted", .secondary)
            }
            Text(label)
                .font(.caption2.weight(.semibold))
                .padding(.horizontal, 6)
                .padding(.vertical, 1)
                .background(Capsule().fill(color.opacity(0.16)))
                .foregroundStyle(color)
        } else {
            HStack(spacing: 4) {
                ProgressView()
                    .controlSize(.mini)
                Text("Running")
                    .font(.caption2)
                    .foregroundStyle(NavisIcons.crewColor(card.crewMember))
            }
        }
    }
}

struct ContextCompactedCardView: View {
    let item: ContextCompactedItem
    @State private var isExpanded: Bool = false

    var body: some View {
        DisclosureGroup(isExpanded: $isExpanded) {
            MarkdownContentView(markdown: item.summary)
                .padding(.top, 6)
        } label: {
            HStack(spacing: 6) {
                Image(systemName: NavisSymbolCatalog.contextCompactedSymbol)
                    .font(.caption)
                    .symbolRenderingMode(.hierarchical)
                    .foregroundStyle(NavisPalette.mouse)
                Text("Context Compacted")
                    .font(.caption.weight(.semibold))
                Text("(\(item.tokensBefore.formatted()) → \(item.tokensAfter.formatted()) tokens)")
                    .font(.system(.caption2, design: .monospaced))
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(
            RoundedRectangle(cornerRadius: 8)
                .fill(NavisPalette.mouse.opacity(0.08))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8)
                .strokeBorder(NavisPalette.mouse.opacity(0.22), lineWidth: 1)
        )
    }
}

struct NoticePillView: View {
    let icon: String
    let color: Color
    let text: String

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: icon)
                .font(.caption)
                .symbolRenderingMode(.hierarchical)
                .foregroundStyle(color)
            Text(text)
                .font(.caption)
                .foregroundStyle(color == .secondary ? .secondary : color)
                .textSelection(.enabled)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
            RoundedRectangle(cornerRadius: 7)
                .fill(color.opacity(0.09))
        )
    }
}
