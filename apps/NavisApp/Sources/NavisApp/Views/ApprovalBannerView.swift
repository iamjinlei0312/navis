import NavisKit
import SwiftUI

/// Sticky inline `seraph` approval confirmation banner anchored above the composer.
struct ApprovalBannerView: View {
    let approval: PendingApproval
    let queueCount: Int
    let onResolve: (ApprovalDecision, String?) async -> Void

    @State private var denialNote: String = ""
    @State private var isPreviewExpanded: Bool = true
    @State private var isSubmitting: Bool = false

    var body: some View {
        let bannerAccent = approval.isNonBypassable ? NavisPalette.danger : NavisPalette.seraph

        VStack(alignment: .leading, spacing: 10) {
            // Header row
            HStack(alignment: .center, spacing: 8) {
                NavisIcons.seraphApprovalHeader(isNonBypassable: approval.isNonBypassable)

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text("权限确认 (seraph)")
                            .font(.callout.weight(.semibold))
                        Text(approval.toolName)
                            .font(.system(.callout, design: .monospaced).weight(.semibold))
                            .foregroundStyle(.primary)

                        riskBadge

                        if let crew = approval.crewMember {
                            let crewTint = NavisIcons.crewColor(crew)
                            HStack(spacing: 4) {
                                NavisIcons.crew(crew, font: .caption2)
                                Text("Subagent: \(crew.rawValue)")
                                    .font(.caption2.weight(.semibold))
                            }
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Capsule().fill(crewTint.opacity(0.16)))
                            .foregroundStyle(crewTint)
                        }

                        if approval.isNonBypassable {
                            Text("Non-Bypassable")
                                .font(.caption2.weight(.semibold))
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(Capsule().fill(NavisPalette.danger.opacity(0.18)))
                                .foregroundStyle(NavisPalette.danger)
                        }
                    }

                    if let reason = approval.reason, !reason.isEmpty {
                        Text(reason)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }

                Spacer()

                if queueCount > 1 {
                    Text("+\(queueCount - 1) pending")
                        .font(.caption2.weight(.medium))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(Color.secondary.opacity(0.15)))
                }

                Button {
                    withAnimation(.easeInOut(duration: 0.15)) {
                        isPreviewExpanded.toggle()
                    }
                } label: {
                    Image(systemName: isPreviewExpanded ? "chevron.up" : "chevron.down")
                        .font(.caption)
                        .frame(minWidth: 28, minHeight: 28)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(.secondary)
                .accessibilityLabel(isPreviewExpanded ? "Collapse approval preview" : "Expand approval preview")
                .help(isPreviewExpanded ? "Collapse preview" : "Expand preview")
            }

            // Command / Diff / Args preview
            if isPreviewExpanded {
                ScrollView {
                    Text(previewText)
                        .font(.system(.caption, design: .monospaced))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(8)
                }
                .frame(maxHeight: 150)
                .background(
                    RoundedRectangle(cornerRadius: 6)
                        .fill(Color(nsColor: .textBackgroundColor))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 6)
                        .strokeBorder(Color.secondary.opacity(0.25), lineWidth: 1)
                )
            }

            // Denial note input + Action buttons
            HStack(spacing: 8) {
                TextField("拒绝原因或引导说明（可选）", text: $denialNote)
                    .textFieldStyle(.roundedBorder)
                    .font(.caption)
                    .disabled(isSubmitting)

                Button("允许本次") {
                    submit(.allowOnce, note: nil)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .fixedSize(horizontal: true, vertical: false)
                .disabled(isSubmitting)

                Button(sessionGrantButtonTitle) {
                    submit(.allowSession, note: nil)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .fixedSize(horizontal: true, vertical: false)
                .disabled(!approval.allowsSessionGrant || isSubmitting)
                .help(sessionGrantHelpText)

                Button("拒绝", role: .destructive) {
                    let note = denialNote.trimmingCharacters(in: .whitespacesAndNewlines)
                    submit(.deny, note: note.isEmpty ? nil : note)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .fixedSize(horizontal: true, vertical: false)
                .disabled(isSubmitting)
            }
        }
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 10)
                .fill(bannerAccent.opacity(0.09))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .strokeBorder(bannerAccent.opacity(0.45), lineWidth: 1)
        )
    }

    private func submit(_ decision: ApprovalDecision, note: String?) {
        guard !isSubmitting else { return }
        isSubmitting = true
        Task {
            await onResolve(decision, note)
            isSubmitting = false
            denialNote = ""
        }
    }

    private var sessionGrantButtonTitle: String {
        if approval.allowsSessionGrant,
           let label = approval.sessionGrantLabel?.trimmingCharacters(in: .whitespacesAndNewlines),
           !label.isEmpty,
           label.count <= 18
        {
            return "本会话允许 (\(label))"
        }
        return "本会话允许"
    }

    private var sessionGrantHelpText: String {
        if approval.isNonBypassable {
            return "已禁用：越界路径或受保护的 $NAVIS_HOME 文件不可使用本会话允许"
        }
        if let label = approval.sessionGrantLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty {
            return "本会话允许范围：\(label)"
        }
        return "已禁用：复合命令或无会话授权标签的操作仅支持本次允许"
    }

    private var previewText: String {
        if let preview = approval.preview, !preview.isEmpty {
            return preview
        }
        return JSONValue.object(approval.args).prettyPrinted
    }

    private var riskBadge: some View {
        let color = NavisIcons.riskColor(approval.riskTier)
        return HStack(spacing: 3) {
            NavisIcons.risk(approval.riskTier)
            Text(approval.riskTier.rawValue)
                .font(.caption2.weight(.medium))
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .background(Capsule().fill(color.opacity(0.15)))
        .foregroundStyle(color)
    }
}
