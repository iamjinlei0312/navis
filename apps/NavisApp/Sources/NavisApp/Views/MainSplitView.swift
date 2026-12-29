import AppKit
import NavisKit
import SwiftUI

struct MainSplitView: View {
    @Bindable var store: AppStore

    var body: some View {
        NavigationSplitView {
            SidebarView(store: store)
                .navigationSplitViewColumnWidth(min: 230, ideal: 265, max: 320)
        } detail: {
            ConversationView(store: store)
        }
        .toolbar {
            ToolbarItem(placement: .navigation) {
                workspaceFolderMenu
            }

            ToolbarItem(placement: .principal) {
                modelPickerMenu
            }

            ToolbarItemGroup(placement: .primaryAction) {
                contextUsagePill
                Button {
                    store.openSettings(tab: .providers)
                } label: {
                    Label {
                        Text("Settings")
                    } icon: {
                        Image(systemName: "gearshape")
                            .fontWeight(.regular)
                    }
                }
                .help("Open Settings & Inspector (⌘,)")
            }
        }
        .sheet(isPresented: $store.isSettingsPresented) {
            VStack(spacing: 0) {
                HStack {
                    Text("Navis Settings & Inspector")
                        .font(.headline)
                    Spacer()
                    Button("Done") {
                        store.isSettingsPresented = false
                    }
                    .keyboardShortcut(.cancelAction)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                Divider()
                SettingsView(store: store)
            }
            .frame(minWidth: 780, minHeight: 540)
        }
    }

    // MARK: - Top Toolbar Controls

    private var workspaceFolderMenu: some View {
        Menu {
            Button {
                Task { await store.setWorkspaceFilter(nil) }
            } label: {
                if store.selectedWorkspaceFilter == nil {
                    Label("All Folders", systemImage: "checkmark")
                } else {
                    Text("All Folders")
                }
            }

            if !store.recentWorkspaces.isEmpty {
                Divider()
                ForEach(store.recentWorkspaces, id: \.self) { folder in
                    Button {
                        Task { await store.setWorkspaceFilter(folder) }
                    } label: {
                        if store.selectedWorkspaceFilter == folder {
                            Label(abbreviateHome(folder), systemImage: "checkmark")
                        } else {
                            Text(abbreviateHome(folder))
                        }
                    }
                }
            }

            Divider()
            Button {
                chooseWorkspaceFolder()
            } label: {
                Label("Choose Folder…", systemImage: "folder.badge.plus")
            }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "folder")
                    .fontWeight(.regular)
                    .foregroundStyle(.secondary)
                Text(workspaceFilterLabel)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .frame(maxWidth: 190, alignment: .leading)
            }
        }
        .help("Filter sessions by folder and set the default folder for + New (existing sessions keep their immutable workspacePath)")
    }

    private var modelPickerMenu: some View {
        Menu {
            if store.config.providers.isEmpty {
                Text("No providers configured")
                Divider()
                Button("Configure Providers…") {
                    store.openSettings(tab: .providers)
                }
            } else {
                ForEach(store.config.providers) { provider in
                    let providerSymbol = NavisSymbolCatalog.provider(provider.type, baseUrl: provider.baseUrl).symbolName
                    Section(provider.name) {
                        ForEach(provider.models) { model in
                            Button {
                                Task {
                                    await store.switchModel(providerId: provider.id, modelId: model.id)
                                }
                            } label: {
                                let isSelected = store.currentModelSelection?.providerId == provider.id
                                    && store.currentModelSelection?.modelId == model.id
                                let labelText = "\(model.displayName) (\(formatContextWindow(model.contextWindow)))"
                                Label(labelText, systemImage: isSelected ? "checkmark" : providerSymbol)
                            }
                        }
                    }
                }
                Divider()
                Button("Manage Providers & Models…") {
                    store.openSettings(tab: .providers)
                }
            }
        } label: {
            HStack(spacing: 5) {
                if let provider = activeSelectedProvider {
                    NavisIcons.provider(provider.type, baseUrl: provider.baseUrl)
                } else {
                    Image(systemName: "cpu")
                        .fontWeight(.regular)
                        .foregroundStyle(.secondary)
                }
                Text(currentModelLabel)
                    .lineLimit(1)
            }
        }
        .disabled(store.activeSession != nil && store.activeSessionStatus != .idle)
        .help(
            store.activeSession != nil && store.activeSessionStatus != .idle
                ? "Wait for the active turn or compaction to finish before switching models"
                : "Switch active session model mid-session (PATCH /sessions/:id)"
        )
    }

    private var contextUsagePill: some View {
        let pct = store.activeContextUsage.percentageInt
        let tint = NavisIcons.contextGaugeColor(percent: pct)

        return Button {
            Task { await store.compactActiveSession() }
        } label: {
            HStack(spacing: 4) {
                if store.isActiveSessionCompacting {
                    ProgressView()
                        .controlSize(.mini)
                } else {
                    NavisIcons.contextGauge(percent: pct)
                }
                Text("Ctx \(pct)%")
                    .font(.system(.caption, design: .monospaced).weight(.medium))
                    .foregroundStyle(pct >= 60 ? tint : .primary)
            }
        }
        .buttonStyle(.bordered)
        .tint(pct >= 80 ? NavisPalette.danger : nil)
        .disabled(!store.canCompactActiveSession)
        .accessibilityLabel("Compact context, \(pct) percent used")
        .help(
            "Context usage: \(store.activeContextUsage.usedTokens.formatted()) / " +
            "\(store.activeContextUsage.contextWindow.formatted()) tokens. Click to compact."
        )
    }

    // MARK: - Helpers

    private var activeSelectedProvider: ProviderProfile? {
        guard let sel = store.currentModelSelection else { return nil }
        return store.config.providers.first(where: { $0.id == sel.providerId })
    }

    private var workspaceFilterLabel: String {
        if let filter = store.selectedWorkspaceFilter {
            return abbreviateHome(filter)
        }
        return "All Folders"
    }

    private var currentModelLabel: String {
        guard let sel = store.currentModelSelection else {
            return "Select Model"
        }
        if let provider = store.config.providers.first(where: { $0.id == sel.providerId }),
           let model = provider.models.first(where: { $0.id == sel.modelId })
        {
            return "\(provider.name) / \(model.displayName)"
        }
        if sel.modelId.isEmpty {
            return "Select Model"
        }
        return sel.providerId.isEmpty ? sel.modelId : "\(sel.providerId) / \(sel.modelId)"
    }

    private func chooseWorkspaceFolder() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = true
        panel.prompt = "Select Workspace"
        if let current = store.selectedWorkspaceFilter {
            panel.directoryURL = URL(fileURLWithPath: current, isDirectory: true)
        }
        if panel.runModal() == .OK, let url = panel.url {
            Task { await store.setWorkspaceFilter(url.path) }
        }
    }

    private func abbreviateHome(_ path: String) -> String {
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        if path == home { return "~" }
        if path.hasPrefix(home + "/") {
            return "~" + path.dropFirst(home.count)
        }
        return path
    }

    private func formatContextWindow(_ tokens: Int) -> String {
        if tokens >= 1_000_000 {
            return String(format: "%.1fM", Double(tokens) / 1_000_000.0)
        }
        if tokens >= 1_000 {
            return "\(tokens / 1_000)k"
        }
        return "\(tokens)"
    }
}
