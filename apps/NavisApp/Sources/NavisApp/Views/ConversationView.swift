import AppKit
import NavisKit
import SwiftUI

struct ConversationView: View {
    @Bindable var store: AppStore
    @State private var scrollPinning = AutoScrollPinningState()
    @State private var isUserScrolling = false

    private struct ScrollGeometryMetrics: Equatable {
        let contentHeight: CGFloat
        let visibleMaxY: CGFloat
    }

    var body: some View {
        VStack(spacing: 0) {
            if let session = store.activeSession {
                sessionHeader(meta: session.meta)
                Divider()
            }

            if let error = store.errorMessage {
                errorBar(error)
                Divider()
            }

            // Main scrollable conversation transcript
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 12) {
                        if let session = store.activeSession {
                            if store.transcriptItems.isEmpty
                                && store.liveStream.isEmpty
                                && !store.isActiveSessionCompacting
                            {
                                emptySessionPromptView(meta: session.meta)
                            } else {
                                ForEach(store.transcriptItems) { item in
                                    TranscriptItemView(item: item, store: store)
                                        .id(item.id)
                                }

                                if store.activeSessionStatus == .running
                                    || store.isActiveSessionCompacting
                                    || !store.liveStream.isEmpty
                                {
                                    LiveStreamingBubbleView(
                                        stream: store.liveStream,
                                        status: store.isActiveSessionCompacting ? .compacting : store.activeSessionStatus
                                    )
                                    .id("live-stream-bubble")
                                }
                            }
                        } else {
                            noActiveSessionView
                        }

                        Color.clear
                            .frame(height: 1)
                            .id("bottom-anchor")
                    }
                    .padding(.horizontal, 18)
                    .padding(.vertical, 14)
                }
                .onScrollPhaseChange { _, newPhase in
                    isUserScrolling = (newPhase == .interacting || newPhase == .decelerating)
                }
                .onScrollGeometryChange(for: ScrollGeometryMetrics.self) { geometry in
                    ScrollGeometryMetrics(
                        contentHeight: geometry.contentSize.height,
                        visibleMaxY: geometry.visibleRect.maxY
                    )
                } action: { _, metrics in
                    scrollPinning.update(
                        contentHeight: Double(metrics.contentHeight),
                        visibleMaxY: Double(metrics.visibleMaxY),
                        isUserScrolling: isUserScrolling
                    )
                }
                .onChange(of: store.selectedSessionId) { _, _ in
                    scrollPinning.resetToBottom()
                    proxy.scrollTo("bottom-anchor", anchor: .bottom)
                }
                .onChange(of: store.transcriptItems.count) { _, _ in
                    guard scrollPinning.isPinnedToBottom else { return }
                    withAnimation(.easeOut(duration: 0.15)) {
                        proxy.scrollTo("bottom-anchor", anchor: .bottom)
                    }
                }
                .onChange(of: store.liveStream.assistantText.count) { _, _ in
                    guard scrollPinning.isPinnedToBottom else { return }
                    proxy.scrollTo("bottom-anchor", anchor: .bottom)
                }
                .onChange(of: store.liveStream.thinkingText.count) { _, _ in
                    guard scrollPinning.isPinnedToBottom else { return }
                    proxy.scrollTo("bottom-anchor", anchor: .bottom)
                }
            }

            // Sticky inline `seraph` Approval Banner above composer
            if let approval = store.currentPendingApproval {
                ApprovalBannerView(
                    approval: approval,
                    queueCount: store.pendingApprovals.count
                ) { decision, note in
                    await store.resolveApproval(approval, decision: decision, note: note)
                }
                .id(approval.approvalId)
                .padding(.horizontal, 16)
                .padding(.bottom, 10)
            }

            Divider()

            ComposerView(store: store)
        }
    }

    // MARK: - Subviews

    private func sessionHeader(meta: SessionMeta) -> some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(meta.title.isEmpty ? "Untitled Session" : meta.title)
                    .font(.headline)
                    .lineLimit(1)

                HStack(spacing: 6) {
                    Image(systemName: "folder")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    Text(meta.workspacePath)
                        .font(.system(.caption, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .textSelection(.enabled)

                    Button {
                        NSWorkspace.shared.selectFile(nil, inFileViewerRootedAtPath: meta.workspacePath)
                    } label: {
                        Image(systemName: "arrow.up.right.square")
                            .font(.caption2)
                            .frame(minWidth: 28, minHeight: 28)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .foregroundStyle(.secondary)
                    .accessibilityLabel("Reveal workspace folder in Finder")
                    .help("Reveal workspace folder in Finder")
                }
            }

            Spacer()

            statusPill(store.activeSessionStatus)
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 10)
        .background(.background)
    }

    private func statusPill(_ status: SessionStatus) -> some View {
        let (label, color): (String, Color) = switch status {
        case .idle: ("Idle", .secondary)
        case .running: ("Running", .blue)
        case .awaitingApproval: ("Awaiting Approval", .orange)
        case .compacting: ("Compacting", NavisPalette.mouse)
        }

        return HStack(spacing: 5) {
            if status == .running || status == .compacting {
                ProgressView()
                    .controlSize(.mini)
            } else {
                Circle()
                    .fill(color)
                    .frame(width: 6, height: 6)
            }
            Text(label)
                .font(.caption.weight(.medium))
                .foregroundStyle(color)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(Capsule().fill(color.opacity(0.12)))
    }

    private func errorBar(_ message: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .symbolRenderingMode(.hierarchical)
                .foregroundStyle(NavisPalette.danger)
            Text(message)
                .font(.caption)
                .foregroundStyle(.primary)
                .lineLimit(3)
                .textSelection(.enabled)
            Spacer()
            Button {
                store.errorMessage = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.caption)
                    .frame(minWidth: 28, minHeight: 28)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .foregroundStyle(.secondary)
            .accessibilityLabel("Dismiss error")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(NavisPalette.danger.opacity(0.09))
    }

    private func emptySessionPromptView(meta: SessionMeta) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                NavisBrandMark(size: 26, tint: NavisPalette.brand)
                VStack(alignment: .leading, spacing: 2) {
                    Text("morpheus ready")
                        .font(.title3.weight(.semibold))
                    Text("One vessel, a crew of specialists.")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                }
            }

            Text("Bound workspace: \(meta.workspacePath)")
                .font(.system(.caption, design: .monospaced))
                .foregroundStyle(.secondary)

            if store.config.providers.isEmpty {
                HStack(spacing: 8) {
                    Image(systemName: "key.fill")
                        .symbolRenderingMode(.hierarchical)
                        .foregroundStyle(NavisPalette.seraph)
                    Text("No LLM providers configured yet.")
                        .font(.callout)
                    Button("Configure Provider") {
                        store.openSettings(tab: .providers)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                }
                .padding(10)
                .background(
                    RoundedRectangle(cornerRadius: 8)
                        .fill(NavisPalette.seraph.opacity(0.08))
                )
            }
        }
        .padding(24)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var noActiveSessionView: some View {
        VStack(spacing: 12) {
            Spacer(minLength: 80)
            NavisBrandMark(size: 44, tint: .secondary)
            Text("Navis")
                .font(.title2.weight(.semibold))
            Text("Select a session on the left or start a new session bound to a local folder.")
                .font(.callout)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 420)

            HStack(spacing: 10) {
                Button {
                    Task { await store.createNewSession() }
                } label: {
                    Label("New Session", systemImage: "plus")
                }
                .buttonStyle(.borderedProminent)
                .disabled(!store.daemonStatus.isOnline)

                Button {
                    store.openSettings(tab: .providers)
                } label: {
                    Label("Settings", systemImage: "gearshape")
                }
                .buttonStyle(.bordered)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(32)
    }
}
