import NavisKit
import SwiftUI

/// Bottom multiline prompt composer with `followup` / `steer` mode switching,
/// `cancel` button while running, and locked state while awaiting `seraph` approval.
struct ComposerView: View {
    @Bindable var store: AppStore

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if store.isAwaitingApproval {
                HStack(spacing: 6) {
                    Image(systemName: "lock.fill")
                        .font(.caption)
                        .symbolRenderingMode(.hierarchical)
                        .foregroundStyle(NavisPalette.seraph)
                    Text("等待 seraph 权限确认后继续输入，或在上方审批栏填写拒绝说明以引导 Agent。")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 4)
            } else if store.isActiveSessionCompacting {
                HStack(spacing: 6) {
                    ProgressView()
                        .controlSize(.mini)
                    Text("正在压缩上下文 — 压缩完成后即可继续输入。")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 4)
            } else if store.activeSessionStatus == .running {
                HStack(spacing: 6) {
                    ProgressView()
                        .controlSize(.mini)
                    Text("Agent 正在执行 — 输入消息将以 Steer 模式在下一步边界注入。")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 4)
            }

            HStack(alignment: .bottom, spacing: 10) {
                ZStack(alignment: .topLeading) {
                    TextEditor(text: $store.composerText)
                        .font(.body)
                        .scrollContentBackground(.hidden)
                        .padding(6)
                        .frame(minHeight: 44, maxHeight: 130)
                        .disabled(store.isComposerLocked || !store.daemonStatus.isOnline)

                    if store.composerText.isEmpty {
                        Text(placeholderText)
                            .font(.body)
                            .foregroundStyle(.tertiary)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 12)
                            .allowsHitTesting(false)
                    }
                }
                .background(
                    RoundedRectangle(cornerRadius: 8)
                        .fill(Color(nsColor: .textBackgroundColor))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 8)
                        .strokeBorder(
                            composerBorderColor,
                            lineWidth: 1
                        )
                )

                VStack(spacing: 6) {
                    if store.canCancelActiveTurn {
                        Button(role: .destructive) {
                            Task { await store.cancelActiveSession() }
                        } label: {
                            Label {
                                Text("停止")
                                    .fixedSize(horizontal: true, vertical: false)
                            } icon: {
                                Image(systemName: "stop.fill")
                                    .fontWeight(.medium)
                            }
                            .frame(minWidth: 76)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.regular)
                        .help("Abort current turn, running tools, and active subagents")
                    }

                    Button {
                        Task { await store.sendComposerMessage() }
                    } label: {
                        if store.isSendingMessage {
                            ProgressView()
                                .controlSize(.small)
                                .frame(minWidth: 76)
                        } else {
                            Label {
                                Text(store.composerMode == .steer ? "Steer" : "发送")
                                    .fixedSize(horizontal: true, vertical: false)
                            } icon: {
                                Image(systemName: store.composerMode == .steer ? "arrow.turn.up.right" : "paperplane.fill")
                                    .fontWeight(.medium)
                            }
                            .frame(minWidth: 76)
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.regular)
                    .keyboardShortcut(.return, modifiers: .command)
                    .disabled(isSendDisabled)
                    .help("Send message (⌘↩)")
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .background(.bar)
    }

    private var composerBorderColor: Color {
        if store.isAwaitingApproval {
            return NavisPalette.seraph.opacity(0.45)
        }
        if store.isActiveSessionCompacting {
            return NavisPalette.mouse.opacity(0.45)
        }
        return Color.secondary.opacity(0.28)
    }

    private var placeholderText: String {
        if !store.daemonStatus.isOnline {
            return "正在连接本地 navisd…"
        }
        if store.isAwaitingApproval {
            return "审批确认中…"
        }
        if store.isActiveSessionCompacting {
            return "正在压缩上下文…"
        }
        if store.activeSessionStatus == .running {
            return "输入 Steer 引导指令 (⌘↩ 发送)…"
        }
        return "向 morpheus 发送任务指令 (⌘↩ 发送)…"
    }

    private var isSendDisabled: Bool {
        !store.daemonStatus.isOnline
            || store.isComposerLocked
            || store.isSendingMessage
            || store.composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}
