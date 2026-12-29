import NavisKit
import SwiftUI

struct SidebarView: View {
    @Bindable var store: AppStore

    var body: some View {
        VStack(spacing: 0) {
            // Sessions header + New button
            HStack {
                Text("Sessions")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.secondary)
                Spacer()
                Button {
                    Task { await store.createNewSession() }
                } label: {
                    Label("New", systemImage: "plus")
                        .font(.caption.weight(.medium))
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(!store.daemonStatus.isOnline)
                .help("Create a new session in \(store.defaultWorkspaceForNewSession)")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)

            Divider()

            // Sessions list
            if store.sessions.isEmpty {
                VStack(spacing: 8) {
                    Spacer()
                    Image(systemName: "bubble.left.and.bubble.right")
                        .font(.title2)
                        .symbolRenderingMode(.hierarchical)
                        .foregroundStyle(.tertiary)
                    Text("No sessions yet")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                    if store.daemonStatus.isOnline {
                        Button("Start New Session") {
                            Task { await store.createNewSession() }
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                    }
                    Spacer()
                }
                .frame(maxWidth: .infinity)
                .padding()
            } else {
                List(selection: Binding(
                    get: { store.selectedSessionId },
                    set: { newId in
                        if let newId {
                            Task { await store.selectSession(id: newId) }
                        }
                    }
                )) {
                    ForEach(store.sessions) { session in
                        SessionRowView(session: session)
                            .tag(session.id)
                            .contextMenu {
                                Button(role: .destructive) {
                                    Task { await store.deleteSession(id: session.id) }
                                } label: {
                                    Label("Delete Session", systemImage: "trash")
                                }
                            }
                    }
                }
                .listStyle(.sidebar)
            }

            Divider()

            // Extensions section (Skills, MCP Servers, per-session Auto-Approve)
            VStack(alignment: .leading, spacing: 8) {
                Text("Extensions")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)

                Button {
                    store.openSettings(tab: .skills)
                } label: {
                    HStack {
                        Image(systemName: "book.closed")
                            .symbolRenderingMode(.hierarchical)
                            .foregroundStyle(NavisPalette.tank)
                            .frame(width: 16)
                        Text("Skills (\(store.enabledSkillsCount)/\(store.skills.count))")
                            .font(.callout)
                        Spacer()
                        Image(systemName: "chevron.right")
                            .font(.caption2)
                            .foregroundStyle(.tertiary)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                Button {
                    store.openSettings(tab: .mcp)
                } label: {
                    HStack {
                        Image(systemName: "puzzlepiece.extension")
                            .symbolRenderingMode(.hierarchical)
                            .foregroundStyle(NavisPalette.keymaker)
                            .frame(width: 16)
                        Text("MCP Servers (\(store.connectedMCPCount)/\(store.mcpServers.count))")
                            .font(.callout)
                        Spacer()
                        Image(systemName: "chevron.right")
                            .font(.caption2)
                            .foregroundStyle(.tertiary)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                Toggle(isOn: Binding(
                    get: { store.activeAutoApprove },
                    set: { newValue in
                        Task { await store.toggleActiveAutoApprove(newValue) }
                    }
                )) {
                    HStack(spacing: 6) {
                        Image(systemName: "checkmark.shield")
                            .symbolRenderingMode(.hierarchical)
                            .foregroundStyle(store.activeAutoApprove ? NavisPalette.seraph : .secondary)
                            .frame(width: 16)
                        Text("Auto-Approve")
                            .font(.callout)
                    }
                }
                .toggleStyle(.checkbox)
                .disabled(store.activeSession == nil)
                .help("Per-session auto-approve for in-workspace write/exec/MCP tools. Boundary escapes always require explicit approval.")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)

            Divider()

            // Daemon health status footer
            daemonFooterView
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
        }
    }

    private var daemonFooterView: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(statusDotColor)
                .frame(width: 8, height: 8)

            VStack(alignment: .leading, spacing: 1) {
                Text("Daemon: \(store.daemonStatus.label)")
                    .font(.caption.weight(.medium))
                switch store.daemonStatus {
                case .online(let version, let port):
                    Text("\(store.daemonInfo?.urlHost ?? "127.0.0.1"):\(port) · v\(version)")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                case .starting:
                    Text("Connecting to navisd…")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                case .offline(let reason):
                    Text(reason)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }

            Spacer()

            if !store.daemonStatus.isOnline {
                Button("Retry") {
                    Task { await store.connectToDaemon() }
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
                .disabled(store.daemonStatus == .starting)
            } else {
                Button {
                    Task { await store.refreshAll() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.caption)
                        .frame(minWidth: 28, minHeight: 28)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(.secondary)
                .accessibilityLabel("Refresh")
                .help("Refresh sessions, skills, and MCP status")
            }
        }
    }

    private var statusDotColor: Color {
        switch store.daemonStatus {
        case .online: return .green
        case .starting: return .orange
        case .offline: return .red
        }
    }
}

private struct SessionRowView: View {
    let session: SessionSummary

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                statusDot
                Text(session.title.isEmpty ? "Untitled Session" : session.title)
                    .font(.callout.weight(.medium))
                    .lineLimit(1)
                Spacer(minLength: 2)
                if session.autoApprove {
                    Image(systemName: "bolt.shield.fill")
                        .font(.caption2)
                        .symbolRenderingMode(.hierarchical)
                        .foregroundStyle(NavisPalette.seraph)
                        .accessibilityLabel("Auto-Approve enabled")
                        .help("Auto-Approve enabled for this session")
                }
            }

            HStack(spacing: 6) {
                Text(folderBasename(session.workspacePath))
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                if !session.model.isEmpty {
                    Text("·")
                        .font(.caption2)
                        .foregroundStyle(.tertiary)
                    Text(session.model)
                        .font(.caption2)
                        .foregroundStyle(.tertiary)
                        .lineLimit(1)
                }
            }
        }
        .padding(.vertical, 2)
    }

    @ViewBuilder
    private var statusDot: some View {
        switch session.status {
        case .running:
            Circle()
                .fill(.blue)
                .frame(width: 7, height: 7)
        case .awaitingApproval:
            Circle()
                .fill(.orange)
                .frame(width: 7, height: 7)
        case .compacting:
            Circle()
                .fill(NavisPalette.mouse)
                .frame(width: 7, height: 7)
        case .idle:
            Circle()
                .fill(.secondary.opacity(0.35))
                .frame(width: 6, height: 6)
        }
    }

    private func folderBasename(_ path: String) -> String {
        URL(fileURLWithPath: path).lastPathComponent
    }
}
