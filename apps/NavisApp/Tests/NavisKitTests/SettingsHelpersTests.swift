import Foundation
import NavisKit
import Testing

@Suite("Settings Form Helpers, Draft Coordination & AutoScrollPinning Tests")
struct SettingsHelpersTests {
    @Test("nextUniqueProviderSuffix never produces duplicate IDs after deleting non-last providers")
    func uniqueProviderSuffixAfterNonLastDeletion() {
        #expect(SettingsFormHelpers.nextUniqueProviderSuffix(existingIDs: []) == 1)
        #expect(SettingsFormHelpers.nextUniqueProviderSuffix(existingIDs: ["provider-1", "provider-2"]) == 3)
        // Deleting provider-1 leaves ["provider-2"]; naive count+1 would duplicate "provider-2"!
        #expect(SettingsFormHelpers.nextUniqueProviderSuffix(existingIDs: ["provider-2"]) == 1)
        #expect(SettingsFormHelpers.nextUniqueProviderSuffix(existingIDs: ["provider-1", "provider-3"]) == 2)
    }

    @Test("ProviderSettingsDraft coordinates shared edits, avoids duplicate IDs, and trims apiKeySecret consistently")
    @MainActor
    func providerDraftCoordinationAndNormalization() {
        let draft = ProviderSettingsDraft()
        let initialConfig = NavisConfig(
            providers: [
                ProviderProfile(
                    id: "provider-1",
                    name: "First",
                    type: .openaiCompat,
                    baseUrl: "https://api.example.com/v1",
                    apiKeySecret: "FIRST_KEY",
                    models: [ModelConfig(id: "m1")]
                ),
                ProviderProfile(
                    id: "provider-2",
                    name: "Second",
                    type: .anthropic,
                    baseUrl: "https://api.anthropic.com",
                    apiKeySecret: "  SECOND_KEY  \n",
                    models: [ModelConfig(id: "m2")]
                ),
            ],
            defaultProviderId: "provider-2",
            defaultModelId: "m2"
        )

        draft.syncFromConfig(initialConfig)
        #expect(draft.rows.count == 2)

        // Delete first (non-last) provider, then add a new provider -> must NOT collide with "provider-2".
        draft.deleteProvider(at: 0)
        #expect(draft.rows.map(\.profile.id) == ["provider-2"])
        let added = draft.addProvider()
        #expect(added.profile.id == "provider-1")
        #expect(Set(draft.rows.map(\.profile.id)).count == 2)

        // External non-forced config sync must not clobber dirty in-flight edits.
        draft.syncFromConfig(initialConfig)
        #expect(draft.isDirty == true)
        #expect(draft.rows.count == 2)
        #expect(draft.rows.last?.profile.name == "New Provider 1")

        // Normalized save payload trims apiKeySecret and whitespace so PUT /secrets & PATCH /config match.
        let payload = draft.normalizedSavePayload()
        let second = payload.providers.first(where: { $0.id == "provider-2" })
        #expect(second?.apiKeySecret == "SECOND_KEY")
        #expect(payload.defaultProviderId == "provider-2")
        #expect(payload.defaultModelId == "m2")
    }

    @Test("parseKeyValues warns on non-equals env lines instead of silently dropping and supports HTTP Header: Value")
    func parseKeyValuesWarningsAndHeaderColonSupport() {
        // 1. Env mode: `Authorization: Bearer ...` and bare tokens must warn instead of silently disappearing.
        let envRaw = """
        API_TOKEN=secret-123
        Authorization: Bearer should-warn
        BARE_KEY_ONLY
        =missing-key
        """
        let envParsed = SettingsFormHelpers.parseKeyValues(envRaw, allowColonHeaderSyntax: false)
        #expect(envParsed.entries == ["API_TOKEN": "secret-123"])
        #expect(envParsed.hasWarnings == true)
        #expect(envParsed.invalidLines.count == 3)
        #expect(envParsed.invalidLines.map(\.lineNumber) == [2, 3, 4])
        #expect(envParsed.warningSummary?.contains("Line 2") == true)

        // 2. HTTP Headers mode: supports both `KEY=VALUE` and `Authorization: Bearer tok=abc` while warning on bad lines.
        let headersRaw = """
        Authorization: Bearer ${MCP_TOKEN}=suffix
        X-Custom=value-1
        MalformedHeaderWithoutSeparator
        : empty-header-name
        """
        let headersParsed = SettingsFormHelpers.parseKeyValues(headersRaw, allowColonHeaderSyntax: true)
        #expect(headersParsed.entries == [
            "Authorization": "Bearer ${MCP_TOKEN}=suffix",
            "X-Custom": "value-1",
        ])
        #expect(headersParsed.hasWarnings == true)
        #expect(headersParsed.invalidLines.count == 2)
        #expect(headersParsed.invalidLines.map(\.lineNumber) == [3, 4])
    }

    @Test("AutoScrollPinningState stays pinned on streaming growth, unpins on upward user scroll, and re-pins at bottom")
    func autoScrollPinningRespectsUpwardScroll() {
        var state = AutoScrollPinningState(bottomThreshold: 48)

        // Initial settled at bottom (contentHeight == visibleMaxY == 1000)
        state.update(contentHeight: 1000, visibleMaxY: 1000, isUserScrolling: false)
        #expect(state.isPinnedToBottom == true)

        // Streaming chunk expands content height by 120pt before programmatic scroll catches up -> stay pinned
        state.update(contentHeight: 1120, visibleMaxY: 1000, isUserScrolling: false)
        #expect(state.isPinnedToBottom == true)

        // Programmatic scroll catches up to bottom
        state.update(contentHeight: 1120, visibleMaxY: 1120, isUserScrolling: false)
        #expect(state.isPinnedToBottom == true)

        // User scrolls upward away from bottom -> must unpin so streaming doesn't yank viewport down
        state.update(contentHeight: 1120, visibleMaxY: 850, isUserScrolling: true)
        #expect(state.isPinnedToBottom == false)

        // More streaming text arrives while user reads history -> remains unpinned
        state.update(contentHeight: 1400, visibleMaxY: 850, isUserScrolling: false)
        #expect(state.isPinnedToBottom == false)

        // User scrolls back within 48pt of bottom -> re-pins
        state.update(contentHeight: 1400, visibleMaxY: 1365, isUserScrolling: true)
        #expect(state.isPinnedToBottom == true)

        // Unpin again, then switching sessions resets to bottom
        state.update(contentHeight: 1400, visibleMaxY: 900, isUserScrolling: true)
        #expect(state.isPinnedToBottom == false)
        state.resetToBottom()
        #expect(state.isPinnedToBottom == true)
    }
}
