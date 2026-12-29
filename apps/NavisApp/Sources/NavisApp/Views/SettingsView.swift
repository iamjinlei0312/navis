import NavisKit
import SwiftUI

struct SettingsView: View {
    @Bindable var store: AppStore

    var body: some View {
        VStack(spacing: 0) {
            if let error = store.errorMessage {
                HStack(spacing: 8) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .symbolRenderingMode(.hierarchical)
                        .foregroundStyle(NavisPalette.danger)
                    Text(error)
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
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(NavisPalette.danger.opacity(0.09))
                Divider()
            }

            TabView(selection: $store.selectedSettingsTab) {
                ProvidersSettingsTab(store: store, draft: store.providerSettingsDraft)
                    .tabItem {
                        Label("Providers", systemImage: "cpu")
                    }
                    .tag(SettingsTab.providers)

                SkillsSettingsTab(store: store)
                    .tabItem {
                        Label("Skills (tank)", systemImage: "book.closed")
                    }
                    .tag(SettingsTab.skills)

                MCPSettingsTab(store: store)
                    .tabItem {
                        Label("MCP (keymaker)", systemImage: "puzzlepiece.extension")
                    }
                    .tag(SettingsTab.mcp)
            }
            .padding(14)
        }
        .task {
            await store.refreshConfig()
            await store.refreshSkills()
            await store.refreshMCPServers()
        }
    }
}

// MARK: - Providers Tab

private struct ProvidersSettingsTab: View {
    @Bindable var store: AppStore
    @Bindable var draft: ProviderSettingsDraft

    @State private var apiKeyInput: String = ""
    @State private var newModelId: String = ""
    @State private var newModelLabel: String = ""
    @State private var newModelContextWindow: String = "128000"

    var body: some View {
        HStack(spacing: 14) {
            // Left: Provider list
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text("Providers")
                        .font(.headline)
                    Spacer()
                    Button {
                        draft.addProvider()
                    } label: {
                        Image(systemName: "plus")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .accessibilityLabel("Add Provider Profile")
                    .help("Add Provider Profile")
                }

                List(selection: $draft.selectedRowId) {
                    ForEach(draft.rows) { row in
                        HStack(spacing: 8) {
                            NavisIcons.provider(row.profile.type, baseUrl: row.profile.baseUrl)
                                .font(.callout)
                                .frame(width: 18)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(row.profile.name.isEmpty ? row.profile.id : row.profile.name)
                                    .font(.callout.weight(.medium))
                                Text("\(row.profile.type.rawValue) · \(row.profile.models.count) models")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .tag(row.id)
                    }
                }
                .listStyle(.bordered)

                Toggle("Default Auto-Approve for New Sessions", isOn: Binding(
                    get: { store.config.defaultAutoApprove },
                    set: { val in Task { await store.updateDefaultAutoApprove(val) } }
                ))
                .font(.caption)
            }
            .frame(width: 220)

            // Right: Selected provider editor + persistent save footer
            VStack(alignment: .leading, spacing: 12) {
                if let index = draft.selectedProviderIndex {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 12) {
                            GroupBox("Provider Profile") {
                                Grid(alignment: .leading, horizontalSpacing: 10, verticalSpacing: 8) {
                                    GridRow {
                                        Text("ID").foregroundStyle(.secondary)
                                        TextField("deepseek", text: Binding(
                                            get: { draft.rows[index].profile.id },
                                            set: { newId in
                                                let oldId = draft.rows[index].profile.id
                                                draft.rows[index].profile.id = newId
                                                if draft.defaultProviderId == oldId {
                                                    draft.defaultProviderId = newId
                                                }
                                                draft.isDirty = true
                                            }
                                        ))
                                        .textFieldStyle(.roundedBorder)
                                    }
                                    GridRow {
                                        Text("Name").foregroundStyle(.secondary)
                                        TextField("DeepSeek", text: Binding(
                                            get: { draft.rows[index].profile.name },
                                            set: {
                                                draft.rows[index].profile.name = $0
                                                draft.isDirty = true
                                            }
                                        ))
                                        .textFieldStyle(.roundedBorder)
                                    }
                                    GridRow {
                                        Text("Type").foregroundStyle(.secondary)
                                        Picker("", selection: Binding(
                                            get: { draft.rows[index].profile.type },
                                            set: {
                                                draft.rows[index].profile.type = $0
                                                draft.isDirty = true
                                            }
                                        )) {
                                            ForEach(ProviderType.allCases, id: \.self) { t in
                                                Text(t.displayName).tag(t)
                                            }
                                        }
                                        .labelsHidden()
                                    }
                                    GridRow {
                                        Text("Base URL").foregroundStyle(.secondary)
                                        TextField("https://api.deepseek.com/v1", text: Binding(
                                            get: { draft.rows[index].profile.baseUrl },
                                            set: {
                                                draft.rows[index].profile.baseUrl = $0
                                                draft.isDirty = true
                                            }
                                        ))
                                        .textFieldStyle(.roundedBorder)
                                    }
                                    GridRow {
                                        Text("Secret Key").foregroundStyle(.secondary)
                                        TextField("DEEPSEEK_API_KEY", text: Binding(
                                            get: { draft.rows[index].profile.apiKeySecret },
                                            set: {
                                                draft.rows[index].profile.apiKeySecret = $0
                                                draft.isDirty = true
                                            }
                                        ))
                                        .textFieldStyle(.roundedBorder)
                                    }
                                }
                                .padding(6)
                            }

                            // Write-only API Key entry (`PUT /secrets/:key`)
                            GroupBox("API Key (Write-Only via secrets.json)") {
                                VStack(alignment: .leading, spacing: 8) {
                                    let secretKey = draft.rows[index].profile.apiKeySecret.trimmingCharacters(in: .whitespacesAndNewlines)
                                    let status = store.secretStatus(for: secretKey)
                                    HStack {
                                        if let status, status.configured {
                                            Label(
                                                "Configured (\(status.last4.map { "••••\($0)" } ?? "set"))",
                                                systemImage: "checkmark.circle.fill"
                                            )
                                            .font(.caption)
                                            .symbolRenderingMode(.hierarchical)
                                            .foregroundStyle(NavisPalette.success)
                                        } else {
                                            Label("Not configured", systemImage: "key")
                                                .font(.caption)
                                                .symbolRenderingMode(.hierarchical)
                                                .foregroundStyle(.secondary)
                                        }
                                        Spacer()
                                        if status?.configured == true {
                                            Button("Remove Key", role: .destructive) {
                                                draft.statusBanner = nil
                                                Task {
                                                    let ok = await store.deleteSecret(key: secretKey)
                                                    if ok {
                                                        draft.statusBanner = "Removed secret \(secretKey)"
                                                    } else {
                                                        draft.statusBanner = nil
                                                    }
                                                }
                                            }
                                            .buttonStyle(.bordered)
                                            .controlSize(.mini)
                                        }
                                    }

                                    HStack(spacing: 8) {
                                        SecureField("Enter new API key for \(secretKey)", text: $apiKeyInput)
                                            .textFieldStyle(.roundedBorder)
                                        Button("Save Key") {
                                            let keyName = secretKey
                                            let secretValue = apiKeyInput
                                            let rowIdAtSubmit = draft.selectedRowId
                                            draft.statusBanner = nil
                                            Task {
                                                let ok = await store.saveSecret(key: keyName, value: secretValue)
                                                if ok {
                                                    if draft.selectedRowId == rowIdAtSubmit {
                                                        apiKeyInput = ""
                                                    }
                                                    draft.statusBanner = "Saved secret \(keyName)"
                                                } else {
                                                    draft.statusBanner = nil
                                                }
                                            }
                                        }
                                        .buttonStyle(.borderedProminent)
                                        .controlSize(.small)
                                        .disabled(secretKey.isEmpty || apiKeyInput.isEmpty)
                                    }
                                }
                                .padding(6)
                            }

                            // Models (1-to-many)
                            GroupBox("Models (\(draft.rows[index].profile.models.count))") {
                                VStack(alignment: .leading, spacing: 8) {
                                    ForEach(Array(draft.rows[index].profile.models.enumerated()), id: \.offset) { mIdx, model in
                                        HStack {
                                            VStack(alignment: .leading, spacing: 1) {
                                                Text(model.displayName)
                                                    .font(.callout.weight(.medium))
                                                Text("\(model.id) · \(model.contextWindow.formatted()) tokens")
                                                    .font(.system(.caption2, design: .monospaced))
                                                    .foregroundStyle(.secondary)
                                            }
                                            Spacer()
                                            let isDefault = draft.defaultProviderId == draft.rows[index].profile.id
                                                && draft.defaultModelId == model.id
                                            if isDefault {
                                                Text("Default")
                                                    .font(.caption2.weight(.semibold))
                                                    .foregroundStyle(Color.accentColor)
                                            } else {
                                                Button("Set Default") {
                                                    draft.defaultProviderId = draft.rows[index].profile.id
                                                    draft.defaultModelId = model.id
                                                    draft.isDirty = true
                                                }
                                                .buttonStyle(.bordered)
                                                .controlSize(.mini)
                                            }

                                            Button(role: .destructive) {
                                                let removed = draft.rows[index].profile.models.remove(at: mIdx)
                                                if draft.defaultProviderId == draft.rows[index].profile.id,
                                                   draft.defaultModelId == removed.id
                                                {
                                                    if let fallbackModel = draft.rows[index].profile.models.first?.id {
                                                        draft.defaultModelId = fallbackModel
                                                    } else {
                                                        draft.defaultProviderId = ""
                                                        draft.defaultModelId = ""
                                                    }
                                                }
                                                draft.isDirty = true
                                                draft.modelValidationError = nil
                                            } label: {
                                                Image(systemName: "trash")
                                                    .font(.caption)
                                                    .frame(minWidth: 28, minHeight: 28)
                                                    .contentShape(Rectangle())
                                            }
                                            .buttonStyle(.plain)
                                            .foregroundStyle(NavisPalette.danger)
                                            .accessibilityLabel("Delete model \(model.displayName)")
                                            .help("Delete model \(model.displayName)")
                                        }
                                        Divider()
                                    }

                                    let trimmedNewModelId = newModelId.trimmingCharacters(in: .whitespacesAndNewlines)
                                    let isDuplicateModelId = !trimmedNewModelId.isEmpty
                                        && draft.rows[index].profile.models.contains(where: { $0.id == trimmedNewModelId })

                                    HStack(spacing: 6) {
                                        TextField("Model ID (e.g. deepseek-chat)", text: $newModelId)
                                            .textFieldStyle(.roundedBorder)
                                            .onChange(of: newModelId) { _, _ in
                                                draft.modelValidationError = nil
                                            }
                                        TextField("Label (optional)", text: $newModelLabel)
                                            .textFieldStyle(.roundedBorder)
                                            .frame(width: 120)
                                        TextField("Context", text: $newModelContextWindow)
                                            .textFieldStyle(.roundedBorder)
                                            .frame(width: 80)
                                        Button("Add") {
                                            let id = newModelId.trimmingCharacters(in: .whitespacesAndNewlines)
                                            guard !id.isEmpty else { return }
                                            if draft.rows[index].profile.models.contains(where: { $0.id == id }) {
                                                draft.modelValidationError = "Model ID '\(id)' already exists in this provider."
                                                return
                                            }
                                            let ctx = Int(newModelContextWindow) ?? 128_000
                                            let label = newModelLabel.trimmingCharacters(in: .whitespacesAndNewlines)
                                            draft.rows[index].profile.models.append(ModelConfig(
                                                id: id,
                                                label: label.isEmpty ? nil : label,
                                                contextWindow: max(1024, ctx)
                                            ))
                                            newModelId = ""
                                            newModelLabel = ""
                                            draft.modelValidationError = nil
                                            draft.isDirty = true
                                        }
                                        .buttonStyle(.bordered)
                                        .controlSize(.small)
                                        .disabled(trimmedNewModelId.isEmpty || isDuplicateModelId)
                                    }

                                    if let validationErr = draft.modelValidationError ?? (isDuplicateModelId ? "Model ID '\(trimmedNewModelId)' already exists in this provider." : nil) {
                                        Text(validationErr)
                                            .font(.caption2)
                                            .foregroundStyle(.red)
                                    }
                                }
                                .padding(6)
                            }
                        }
                    }
                } else {
                    ContentUnavailableView(
                        "No Provider Selected",
                        systemImage: "cpu",
                        description: Text("Add an OpenAI-compatible or Anthropic provider profile to connect navisd to your models.")
                    )
                    .symbolRenderingMode(.hierarchical)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }

                Divider()

                HStack {
                    if let index = draft.selectedProviderIndex {
                        Button("Delete Provider", role: .destructive) {
                            draft.deleteProvider(at: index)
                            apiKeyInput = ""
                        }
                        .buttonStyle(.bordered)
                        .disabled(draft.isSaving)
                    }

                    if let statusBanner = draft.statusBanner {
                        Text(statusBanner)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }

                    Spacer()

                    Button("Save Providers") {
                        saveDraftProviders()
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(draft.isSaving)
                }
            }
        }
        .onAppear {
            draft.syncFromConfig(store.config)
        }
        .onChange(of: store.config) { _, newConfig in
            draft.syncFromConfig(newConfig)
        }
        .onChange(of: draft.selectedRowId) { _, _ in
            apiKeyInput = ""
            draft.modelValidationError = nil
            draft.statusBanner = nil
        }
    }

    private func saveDraftProviders() {
        guard !draft.isSaving else { return }
        let payload = draft.normalizedSavePayload()

        draft.isSaving = true
        draft.statusBanner = nil
        Task {
            let ok = await store.saveProviders(
                payload.providers,
                defaultProviderId: payload.defaultProviderId,
                defaultModelId: payload.defaultModelId
            )
            draft.isSaving = false
            if ok {
                draft.statusBanner = "Saved provider configuration."
            } else {
                draft.statusBanner = nil
            }
        }
    }
}

// MARK: - Skills Tab (`tank`)

private struct SkillsSettingsTab: View {
    @Bindable var store: AppStore
    @State private var selectedSkillName: String?

    var body: some View {
        HStack(spacing: 14) {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text("Discovered Skills (tank)")
                        .font(.headline)
                    Spacer()
                    Button {
                        Task { await store.refreshSkills() }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .accessibilityLabel("Refresh Skills")
                    .help("Refresh Skills")
                }

                if store.skills.isEmpty {
                    ContentUnavailableView(
                        "No Skills Found",
                        systemImage: "book.closed",
                        description: Text("Add SKILL.md folders under ~/.navis/skills/ or <workspace>/.navis/skills/.")
                    )
                    .symbolRenderingMode(.hierarchical)
                } else {
                    List(selection: $selectedSkillName) {
                        ForEach(store.skills) { skill in
                            HStack(spacing: 8) {
                                Toggle("", isOn: Binding(
                                    get: { skill.enabled },
                                    set: { enabled in
                                        Task { await store.setSkillEnabled(name: skill.name, enabled: enabled) }
                                    }
                                ))
                                .labelsHidden()
                                .toggleStyle(.switch)
                                .controlSize(.mini)

                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 5) {
                                        Text(skill.name)
                                            .font(.callout.weight(.medium))
                                        if let scope = skill.scope {
                                            Text(scope.rawValue)
                                                .font(.caption2)
                                                .padding(.horizontal, 5)
                                                .padding(.vertical, 1)
                                                .background(Capsule().fill(Color.secondary.opacity(0.14)))
                                        }
                                    }
                                    Text(skill.description)
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(2)
                                }
                            }
                            .tag(skill.name)
                        }
                    }
                    .listStyle(.bordered)
                }
            }
            .frame(width: 270)

            // Right: Raw SKILL.md inspector
            VStack(alignment: .leading, spacing: 8) {
                if let detail = store.selectedSkillDetail {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(detail.name)
                                .font(.headline)
                            Text(detail.path)
                                .font(.system(.caption2, design: .monospaced))
                                .foregroundStyle(.secondary)
                                .textSelection(.enabled)
                        }
                        Spacer()
                        Toggle("Enabled", isOn: Binding(
                            get: { detail.enabled },
                            set: { val in Task { await store.setSkillEnabled(name: detail.name, enabled: val) } }
                        ))
                        .toggleStyle(.switch)
                        .controlSize(.small)
                    }

                    ScrollView {
                        Text(detail.content)
                            .font(.system(.caption, design: .monospaced))
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(10)
                    }
                    .background(RoundedRectangle(cornerRadius: 8).fill(Color(nsColor: .textBackgroundColor)))
                    .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Color.secondary.opacity(0.2)))
                } else {
                    ContentUnavailableView(
                        "Inspect SKILL.md",
                        systemImage: "doc.text.magnifyingglass",
                        description: Text("Select a skill on the left to inspect its full SKILL.md instructions.")
                    )
                    .symbolRenderingMode(.hierarchical)
                }
            }
        }
        .onChange(of: selectedSkillName) { _, newName in
            if let newName {
                Task { await store.inspectSkill(name: newName) }
            }
        }
    }
}

// MARK: - MCP Tab (`keymaker`)

private struct MCPSettingsTab: View {
    @Bindable var store: AppStore

    @State private var selectedServerId: String?
    @State private var isAddingServer: Bool = false

    private enum MCPServerMutation {
        case saving
        case reconnecting
        case deleting
    }

    // Add / Edit server form state
    @State private var formId: String = ""
    @State private var formTransport: String = "stdio"
    @State private var formCommand: String = ""
    @State private var formArgsText: String = ""
    @State private var formUrl: String = ""
    @State private var formEnvText: String = ""
    @State private var formHeadersText: String = ""
    @State private var formEnabled: Bool = true
    @State private var activeMutation: MCPServerMutation?
    @State private var mcpStatusBanner: String?

    private var isMutatingServer: Bool {
        activeMutation != nil
    }

    // Named secrets form state (`${SECRET_NAME}`)
    @State private var newSecretKey: String = ""
    @State private var newSecretValue: String = ""

    var body: some View {
        HStack(spacing: 14) {
            // Left: Server list + Named secrets
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text("MCP Servers (keymaker)")
                        .font(.headline)
                    Spacer()
                    Button {
                        startNewServerForm()
                    } label: {
                        Image(systemName: "plus")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(isMutatingServer)
                    .accessibilityLabel("Add MCP Server")
                    .help("Add MCP Server")

                    Button {
                        Task { await store.refreshMCPServers() }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .accessibilityLabel("Refresh MCP Servers")
                    .help("Refresh MCP Servers")
                }

                List(selection: $selectedServerId) {
                    ForEach(store.mcpServers) { server in
                        HStack(spacing: 8) {
                            Circle()
                                .fill(mcpStatusColor(server.status))
                                .frame(width: 8, height: 8)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(server.id)
                                    .font(.callout.weight(.medium))
                                Text("\(server.config.transport) · \(server.status.rawValue) · \(server.tools.count) tools")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                        }
                        .tag(server.id)
                    }
                }
                .listStyle(.bordered)

                // Named secrets manager for `${SECRET_NAME}` interpolation
                GroupBox("Named Secrets (${SECRET_NAME})") {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 6) {
                            TextField("SECRET_NAME", text: $newSecretKey)
                                .textFieldStyle(.roundedBorder)
                                .font(.caption)
                            SecureField("Value", text: $newSecretValue)
                                .textFieldStyle(.roundedBorder)
                                .font(.caption)
                            Button("Set") {
                                let k = newSecretKey
                                let v = newSecretValue
                                Task {
                                    let ok = await store.saveSecret(key: k, value: v)
                                    if ok {
                                        newSecretKey = ""
                                        newSecretValue = ""
                                    }
                                }
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.mini)
                            .disabled(newSecretKey.trimmingCharacters(in: .whitespaces).isEmpty || newSecretValue.isEmpty)
                        }

                        if !store.secrets.isEmpty {
                            ScrollView {
                                VStack(alignment: .leading, spacing: 4) {
                                    ForEach(store.secrets) { secret in
                                        HStack {
                                            Text(secret.key)
                                                .font(.system(.caption2, design: .monospaced))
                                            Spacer()
                                            Text(secret.configured ? (secret.last4.map { "••••\($0)" } ?? "set") : "unset")
                                                .font(.caption2)
                                                .foregroundStyle(.secondary)
                                            Button(role: .destructive) {
                                                Task { await store.deleteSecret(key: secret.key) }
                                            } label: {
                                                Image(systemName: "xmark.circle")
                                                    .font(.caption2)
                                                    .frame(minWidth: 28, minHeight: 28)
                                                    .contentShape(Rectangle())
                                            }
                                            .buttonStyle(.plain)
                                            .foregroundStyle(.secondary)
                                            .accessibilityLabel("Remove secret \(secret.key)")
                                            .help("Remove secret \(secret.key)")
                                        }
                                    }
                                }
                            }
                            .frame(maxHeight: 90)
                        }
                    }
                    .padding(4)
                }
            }
            .frame(width: 280)

            // Right: Editor + Live Status + Discovered Tools
            VStack(alignment: .leading, spacing: 10) {
                if isAddingServer || selectedServer != nil {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 12) {
                            GroupBox(isAddingServer ? "Add MCP Server" : "Edit MCP Server: \(formId)") {
                                Grid(alignment: .leading, horizontalSpacing: 10, verticalSpacing: 8) {
                                    GridRow {
                                        Text("Server ID").foregroundStyle(.secondary)
                                        TextField("filesystem", text: $formId)
                                            .textFieldStyle(.roundedBorder)
                                            .disabled(!isAddingServer)
                                    }
                                    GridRow {
                                        Text("Transport").foregroundStyle(.secondary)
                                        Picker("", selection: $formTransport) {
                                            Text("stdio").tag("stdio")
                                            Text("Streamable HTTP").tag("http")
                                        }
                                        .labelsHidden()
                                        .pickerStyle(.segmented)
                                    }

                                    if formTransport == "stdio" {
                                        GridRow {
                                            Text("Command").foregroundStyle(.secondary)
                                            TextField("npx", text: $formCommand)
                                                .textFieldStyle(.roundedBorder)
                                        }
                                        GridRow {
                                            Text("Args").foregroundStyle(.secondary)
                                            TextField("-y @modelcontextprotocol/server-everything", text: $formArgsText)
                                                .textFieldStyle(.roundedBorder)
                                        }
                                        GridRow {
                                            Text("Env").foregroundStyle(.secondary)
                                            TextEditor(text: $formEnvText)
                                                .font(.system(.caption, design: .monospaced))
                                                .frame(height: 54)
                                                .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(Color.secondary.opacity(0.25)))
                                        }
                                    } else {
                                        GridRow {
                                            Text("URL").foregroundStyle(.secondary)
                                            TextField("http://127.0.0.1:8080/mcp", text: $formUrl)
                                                .textFieldStyle(.roundedBorder)
                                        }
                                        GridRow {
                                            Text("Headers").foregroundStyle(.secondary)
                                            TextEditor(text: $formHeadersText)
                                                .font(.system(.caption, design: .monospaced))
                                                .frame(height: 54)
                                                .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(Color.secondary.opacity(0.25)))
                                        }
                                    }

                                    GridRow {
                                        Text("Enabled").foregroundStyle(.secondary)
                                        Toggle("", isOn: $formEnabled)
                                            .labelsHidden()
                                    }
                                }
                                .padding(6)
                            }

                            if let warningSummary = activeKeyValueParseResult.warningSummary {
                                HStack(alignment: .top, spacing: 6) {
                                    Image(systemName: "exclamationmark.triangle.fill")
                                        .font(.caption)
                                        .symbolRenderingMode(.hierarchical)
                                        .foregroundStyle(NavisPalette.warning)
                                    Text(warningSummary)
                                        .font(.caption2)
                                        .foregroundStyle(NavisPalette.warning)
                                }
                            }

                            Text(
                                formTransport == "stdio"
                                    ? "Tip: Enter one `KEY=VALUE` per line for env; use `${SECRET_NAME}` placeholders to reference secrets from `secrets.json`."
                                    : "Tip: Enter one `KEY=VALUE` or `Header: Value` per line for HTTP headers; use `${SECRET_NAME}` placeholders to reference secrets from `secrets.json`."
                            )
                            .font(.caption2)
                            .foregroundStyle(.secondary)

                            HStack(spacing: 8) {
                                if !isAddingServer, let server = selectedServer {
                                    Button(activeMutation == .reconnecting ? "Reconnecting…" : "Reconnect") {
                                        guard !isMutatingServer else { return }
                                        let id = server.id
                                        activeMutation = .reconnecting
                                        mcpStatusBanner = nil
                                        Task {
                                            defer { activeMutation = nil }
                                            let ok = await store.reconnectMCPServer(id: id)
                                            if ok {
                                                mcpStatusBanner = "Reconnected \(id)."
                                            }
                                        }
                                    }
                                    .buttonStyle(.bordered)
                                    .disabled(isMutatingServer)

                                    Button(activeMutation == .deleting ? "Deleting…" : "Delete", role: .destructive) {
                                        guard !isMutatingServer else { return }
                                        let id = server.id
                                        activeMutation = .deleting
                                        mcpStatusBanner = nil
                                        Task {
                                            defer { activeMutation = nil }
                                            let ok = await store.deleteMCPServer(id: id)
                                            if ok {
                                                selectedServerId = nil
                                            }
                                        }
                                    }
                                    .buttonStyle(.bordered)
                                    .disabled(isMutatingServer)
                                }

                                if let mcpStatusBanner {
                                    Text(mcpStatusBanner)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }

                                Spacer()

                                if isAddingServer {
                                    Button("Cancel") {
                                        isAddingServer = false
                                        mcpStatusBanner = nil
                                    }
                                    .buttonStyle(.bordered)
                                    .disabled(isMutatingServer)
                                }

                                Button(isAddingServer ? "Add Server" : "Save Changes") {
                                    saveServerForm()
                                }
                                .buttonStyle(.borderedProminent)
                                .disabled(!isServerFormValid || isMutatingServer)
                            }

                            // Live status, error details, and discovered tools
                            if !isAddingServer, let server = selectedServer {
                                if let error = server.error, !error.isEmpty {
                                    HStack(alignment: .top, spacing: 6) {
                                        Image(systemName: "exclamationmark.triangle.fill")
                                            .symbolRenderingMode(.hierarchical)
                                            .foregroundStyle(NavisPalette.danger)
                                        Text(error)
                                            .font(.system(.caption, design: .monospaced))
                                            .foregroundStyle(NavisPalette.danger)
                                            .textSelection(.enabled)
                                    }
                                    .padding(8)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .background(RoundedRectangle(cornerRadius: 6).fill(NavisPalette.danger.opacity(0.08)))
                                }

                                GroupBox("Discovered Tools (\(server.tools.count))") {
                                    if server.tools.isEmpty {
                                        Text("No tools discovered yet.")
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                            .padding(6)
                                    } else {
                                        VStack(alignment: .leading, spacing: 6) {
                                            ForEach(server.tools) { tool in
                                                VStack(alignment: .leading, spacing: 2) {
                                                    Text(tool.registeredName)
                                                        .font(.system(.caption, design: .monospaced).weight(.semibold))
                                                    if let desc = tool.description, !desc.isEmpty {
                                                        Text(desc)
                                                            .font(.caption2)
                                                            .foregroundStyle(.secondary)
                                                    }
                                                }
                                                Divider()
                                            }
                                        }
                                        .padding(6)
                                    }
                                }
                            }
                        }
                    }
                } else {
                    ContentUnavailableView(
                        "Manage MCP Servers",
                        systemImage: "puzzlepiece.extension",
                        description: Text("Select an MCP server or click + to connect a stdio or Streamable HTTP MCP server.")
                    )
                    .symbolRenderingMode(.hierarchical)
                }
            }
        }
        .onChange(of: selectedServerId) { _, newId in
            if let newId, let server = store.mcpServers.first(where: { $0.id == newId }) {
                isAddingServer = false
                loadForm(from: server.config)
            }
        }
    }

    private var selectedServer: MCPServerStatus? {
        guard let selectedServerId else { return nil }
        return store.mcpServers.first { $0.id == selectedServerId }
    }

    private var activeKeyValueParseResult: KeyValueParseResult {
        if formTransport == "stdio" {
            return SettingsFormHelpers.parseKeyValues(formEnvText, allowColonHeaderSyntax: false)
        } else {
            return SettingsFormHelpers.parseKeyValues(formHeadersText, allowColonHeaderSyntax: true)
        }
    }

    private var isServerFormValid: Bool {
        let trimmedId = formId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedId.isEmpty, !activeKeyValueParseResult.hasWarnings else { return false }
        if formTransport == "stdio" {
            return !formCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        } else {
            return !formUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }

    private func startNewServerForm() {
        guard !isMutatingServer else { return }
        selectedServerId = nil
        isAddingServer = true
        mcpStatusBanner = nil
        formId = ""
        formTransport = "stdio"
        formCommand = ""
        formArgsText = ""
        formUrl = ""
        formEnvText = ""
        formHeadersText = ""
        formEnabled = true
    }

    private func loadForm(from config: MCPServerConfig) {
        mcpStatusBanner = nil
        switch config {
        case .stdio(let cfg):
            formId = cfg.id
            formTransport = "stdio"
            formCommand = cfg.command
            formArgsText = ShellArgumentParser.format(cfg.args ?? [])
            formUrl = ""
            formEnvText = SettingsFormHelpers.formatKeyValues(cfg.env)
            formHeadersText = ""
            formEnabled = cfg.enabled
        case .http(let cfg):
            formId = cfg.id
            formTransport = "http"
            formCommand = ""
            formArgsText = ""
            formUrl = cfg.url
            formEnvText = ""
            formHeadersText = SettingsFormHelpers.formatKeyValues(cfg.headers)
            formEnabled = cfg.enabled
        }
    }

    private func saveServerForm() {
        guard !isMutatingServer else { return }
        let parseResult = activeKeyValueParseResult
        guard !parseResult.hasWarnings else { return }

        let id = formId.trimmingCharacters(in: .whitespacesAndNewlines)
        let adding = isAddingServer

        let config: MCPServerConfig
        if formTransport == "stdio" {
            let args = ShellArgumentParser.parse(formArgsText)
            let env = parseResult.entries
            config = .stdio(StdioMCPServerConfig(
                id: id,
                command: formCommand.trimmingCharacters(in: .whitespacesAndNewlines),
                args: adding ? (args.isEmpty ? nil : args) : args,
                env: adding ? (env.isEmpty ? nil : env) : env,
                enabled: formEnabled
            ))
        } else {
            let headers = parseResult.entries
            config = .http(HttpMCPServerConfig(
                id: id,
                url: formUrl.trimmingCharacters(in: .whitespacesAndNewlines),
                headers: adding ? (headers.isEmpty ? nil : headers) : headers,
                enabled: formEnabled
            ))
        }

        activeMutation = .saving
        mcpStatusBanner = nil
        Task {
            defer { activeMutation = nil }
            if adding {
                let ok = await store.addMCPServer(config)
                if ok {
                    isAddingServer = false
                    selectedServerId = id
                    mcpStatusBanner = "Added MCP server \(id)."
                } else {
                    mcpStatusBanner = nil
                }
            } else {
                let ok = await store.updateMCPServer(id: id, config)
                if ok {
                    mcpStatusBanner = "Saved MCP server \(id)."
                } else {
                    mcpStatusBanner = nil
                }
            }
        }
    }

    private func mcpStatusColor(_ state: MCPConnectionState) -> Color {
        switch state {
        case .connected: return .green
        case .connecting: return .orange
        case .disconnected: return .secondary
        case .error: return .red
        }
    }
}
