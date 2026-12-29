import Foundation
import Observation

/// A single malformed line encountered while parsing key-value settings text.
public struct InvalidKeyValueLine: Sendable, Equatable {
    public let lineNumber: Int
    public let line: String
    public let reason: String

    public init(lineNumber: Int, line: String, reason: String) {
        self.lineNumber = lineNumber
        self.line = line
        self.reason = reason
    }
}

/// Structured output of parsing multiline env / HTTP header key-value pairs without silent drops.
public struct KeyValueParseResult: Sendable, Equatable {
    public var entries: [String: String]
    public var invalidLines: [InvalidKeyValueLine]

    public init(entries: [String: String] = [:], invalidLines: [InvalidKeyValueLine] = []) {
        self.entries = entries
        self.invalidLines = invalidLines
    }

    public var hasWarnings: Bool {
        !invalidLines.isEmpty
    }

    public var warningSummary: String? {
        guard !invalidLines.isEmpty else { return nil }
        return invalidLines
            .map { "Line \($0.lineNumber): \($0.reason)" }
            .joined(separator: "\n")
    }
}

/// Pure, unit-testable form helpers shared by `SettingsView` and `NavisKit`.
public enum SettingsFormHelpers {
    /// Returns the smallest unused positive integer `N` such that `"provider-\(N)"` is not in `existingIDs`.
    public static func nextUniqueProviderSuffix<S: Sequence>(existingIDs: S) -> Int where S.Element == String {
        let used = Set(existingIDs.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) })
        var suffix = 1
        while used.contains("provider-\(suffix)") {
            suffix += 1
        }
        return suffix
    }

    /// Trims whitespace/newlines around provider identifiers, URLs, and secret names so
    /// `PUT /secrets/:key` and `PATCH /config` (`apiKeySecret`) always reference identical keys.
    public static func normalizedProviderProfile(_ profile: ProviderProfile) -> ProviderProfile {
        var copy = profile
        copy.id = profile.id.trimmingCharacters(in: .whitespacesAndNewlines)
        copy.name = profile.name.trimmingCharacters(in: .whitespacesAndNewlines)
        copy.baseUrl = profile.baseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        copy.apiKeySecret = profile.apiKeySecret.trimmingCharacters(in: .whitespacesAndNewlines)
        return copy
    }

    /// Parses multiline `KEY=VALUE` pairs (and optionally HTTP `Header: Value` pairs when
    /// `allowColonHeaderSyntax` is `true`), reporting any unparseable or empty-key lines instead
    /// of silently dropping them.
    public static func parseKeyValues(
        _ raw: String,
        allowColonHeaderSyntax: Bool = false
    ) -> KeyValueParseResult {
        var entries: [String: String] = [:]
        var invalidLines: [InvalidKeyValueLine] = []

        let lines = raw.components(separatedBy: .newlines)
        for (index, rawLine) in lines.enumerated() {
            let lineNumber = index + 1
            let trimmed = rawLine.trimmingCharacters(in: .whitespaces)
            guard !trimmed.isEmpty else { continue }

            let eqIndex = trimmed.firstIndex(of: "=")
            let colonIndex = allowColonHeaderSyntax ? trimmed.firstIndex(of: ":") : nil

            // For HTTP headers, allow `Header-Name: Value` (including values that contain `=`, e.g. base64/tokens)
            // when `:` precedes `=` (or there is no `=`) and the key segment has no internal whitespace.
            if let colon = colonIndex {
                let candidateHeaderKey = String(trimmed[..<colon]).trimmingCharacters(in: .whitespaces)
                let colonPrecedesEquals = eqIndex.map { colon < $0 } ?? true
                let hasWhitespaceInKey = candidateHeaderKey.contains(where: \.isWhitespace)
                if colonPrecedesEquals && !hasWhitespaceInKey {
                    if candidateHeaderKey.isEmpty {
                        invalidLines.append(InvalidKeyValueLine(
                            lineNumber: lineNumber,
                            line: trimmed,
                            reason: "Missing header name before ':'."
                        ))
                        continue
                    }
                    let value = String(trimmed[trimmed.index(after: colon)...]).trimmingCharacters(in: .whitespaces)
                    entries[candidateHeaderKey] = value
                    continue
                }
            }

            if let eq = eqIndex {
                let key = String(trimmed[..<eq]).trimmingCharacters(in: .whitespaces)
                let value = String(trimmed[trimmed.index(after: eq)...]).trimmingCharacters(in: .whitespaces)
                if key.isEmpty {
                    invalidLines.append(InvalidKeyValueLine(
                        lineNumber: lineNumber,
                        line: trimmed,
                        reason: "Missing key before '='."
                    ))
                    continue
                }
                entries[key] = value
            } else {
                let expectedFormat = allowColonHeaderSyntax
                    ? "Expected KEY=VALUE or Header: Value"
                    : "Expected KEY=VALUE (use '=' instead of ':' or bare text)"
                invalidLines.append(InvalidKeyValueLine(
                    lineNumber: lineNumber,
                    line: trimmed,
                    reason: "\(expectedFormat): '\(trimmed)'"
                ))
            }
        }

        return KeyValueParseResult(entries: entries, invalidLines: invalidLines)
    }

    public static func formatKeyValues(_ dict: [String: String]?) -> String {
        guard let dict, !dict.isEmpty else { return "" }
        return dict.keys.sorted().map { "\($0)=\(dict[$0] ?? "")" }.joined(separator: "\n")
    }
}

/// Stable row identity wrapper for editing provider profiles without breaking `List` selection on ID edits.
public struct DraftProviderRow: Identifiable, Hashable, Sendable {
    public let id: UUID
    public var profile: ProviderProfile

    public init(id: UUID = UUID(), profile: ProviderProfile) {
        self.id = id
        self.profile = profile
    }
}

/// Shared observable draft state owned by `AppStore` so the macOS `Settings` scene (`⌘,`)
/// and the in-window Settings `.sheet` coordinate edits instead of clobbering each other.
@MainActor
@Observable
public final class ProviderSettingsDraft {
    public var rows: [DraftProviderRow] = []
    public var selectedRowId: UUID?
    public var defaultProviderId: String = ""
    public var defaultModelId: String = ""
    public var isDirty: Bool = false
    public var isSaving: Bool = false
    public var statusBanner: String?
    public var modelValidationError: String?

    public init() {}

    public var selectedProviderIndex: Int? {
        guard let selectedRowId else { return nil }
        return rows.firstIndex { $0.id == selectedRowId }
    }

    public func syncFromConfig(_ config: NavisConfig, force: Bool = false) {
        guard force || !isDirty else { return }
        let previousSelectedProviderId = selectedProviderIndex.map { rows[$0].profile.id }
        rows = config.providers.map { DraftProviderRow(profile: $0) }
        defaultProviderId = config.defaultProviderId ?? ""
        defaultModelId = config.defaultModelId ?? ""
        isDirty = false
        if let prevId = previousSelectedProviderId,
           let matched = rows.first(where: { $0.profile.id == prevId })
        {
            selectedRowId = matched.id
        } else {
            selectedRowId = rows.first?.id
        }
    }

    @discardableResult
    public func addProvider() -> DraftProviderRow {
        let suffix = SettingsFormHelpers.nextUniqueProviderSuffix(existingIDs: rows.map(\.profile.id))
        let profile = ProviderProfile(
            id: "provider-\(suffix)",
            name: "New Provider \(suffix)",
            type: .openaiCompat,
            baseUrl: "https://api.openai.com/v1",
            apiKeySecret: "OPENAI_API_KEY",
            models: [
                ModelConfig(id: "gpt-4.1", label: "GPT-4.1", contextWindow: 128_000),
            ]
        )
        let row = DraftProviderRow(profile: profile)
        rows.append(row)
        selectedRowId = row.id
        isDirty = true
        return row
    }

    public func deleteProvider(at index: Int) {
        guard rows.indices.contains(index) else { return }
        let removed = rows.remove(at: index)
        if defaultProviderId == removed.profile.id {
            defaultProviderId = ""
            defaultModelId = ""
        }
        selectedRowId = rows.first?.id
        isDirty = true
    }

    /// Produces normalized provider profiles (with trimmed `id`/`name`/`baseUrl`/`apiKeySecret`)
    /// and valid default provider/model references ready for `PATCH /config`.
    public func normalizedSavePayload() -> (
        providers: [ProviderProfile],
        defaultProviderId: String?,
        defaultModelId: String?
    ) {
        let profiles = rows.map { SettingsFormHelpers.normalizedProviderProfile($0.profile) }

        var normalizedDefaultProvider: String? = defaultProviderId.trimmingCharacters(in: .whitespacesAndNewlines)
        var normalizedDefaultModel: String? = defaultModelId.trimmingCharacters(in: .whitespacesAndNewlines)
        if normalizedDefaultProvider?.isEmpty == true { normalizedDefaultProvider = nil }
        if normalizedDefaultModel?.isEmpty == true { normalizedDefaultModel = nil }

        if let providerId = normalizedDefaultProvider,
           let provider = profiles.first(where: { $0.id == providerId })
        {
            if let modelId = normalizedDefaultModel,
               !provider.models.contains(where: { $0.id == modelId })
            {
                normalizedDefaultModel = provider.models.first?.id
            }
        } else {
            normalizedDefaultProvider = nil
            normalizedDefaultModel = nil
        }

        return (profiles, normalizedDefaultProvider, normalizedDefaultModel)
    }
}

/// Pure scroll-pinning state machine so `ConversationView` auto-scrolls during streaming ONLY
/// when already pinned near the bottom and respects upward user scrolling.
public struct AutoScrollPinningState: Sendable, Equatable {
    public var isPinnedToBottom: Bool
    public var lastContentHeight: Double
    public var lastVisibleMaxY: Double
    public let bottomThreshold: Double

    public init(isPinnedToBottom: Bool = true, bottomThreshold: Double = 48.0) {
        self.isPinnedToBottom = isPinnedToBottom
        self.lastContentHeight = 0
        self.lastVisibleMaxY = 0
        self.bottomThreshold = bottomThreshold
    }

    public mutating func update(
        contentHeight: Double,
        visibleMaxY: Double,
        isUserScrolling: Bool = false
    ) {
        let distanceFromBottom = contentHeight - visibleMaxY
        if distanceFromBottom <= bottomThreshold {
            isPinnedToBottom = true
        } else if isUserScrolling {
            isPinnedToBottom = false
        } else if isPinnedToBottom {
            let userMovedUp = visibleMaxY < lastVisibleMaxY - 2.0
            let wasNearPreviousBottom = (lastContentHeight - visibleMaxY) <= bottomThreshold
            if userMovedUp || !wasNearPreviousBottom {
                isPinnedToBottom = false
            }
        }
        lastContentHeight = contentHeight
        lastVisibleMaxY = visibleMaxY
    }

    public mutating func resetToBottom() {
        isPinnedToBottom = true
    }
}
