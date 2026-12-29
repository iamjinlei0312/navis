import Foundation

/// Full set of 7 Matrix Crew identities in navis (`morpheus` orchestrator, `tank` skills operator,
/// plus the 5 specialist subagent roles defined in `MatrixCrewRole`).
public enum NavisCrewIdentity: String, Codable, Sendable, CaseIterable, Hashable {
    case morpheus
    case tank
    case trinity
    case seraph
    case keymaker
    case mouse
    case smith

    public init(_ role: MatrixCrewRole) {
        switch role {
        case .trinity: self = .trinity
        case .seraph: self = .seraph
        case .mouse: self = .mouse
        case .keymaker: self = .keymaker
        case .smith: self = .smith
        }
    }

    public init?(speakerName: String) {
        let normalized = speakerName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        self.init(rawValue: normalized)
    }
}

/// Framework-free semantic color tone keys resolved to adaptive Light/Dark colors by the UI layer.
public enum NavisSymbolTone: String, Codable, Sendable, CaseIterable, Hashable {
    case primary
    case secondary
    case brand
    case anthropic
    case tank
    case trinity
    case seraph
    case keymaker
    case mouse
    case smith
    case crew
    case read
    case write
    case exec
    case external
    case warning
    case danger
    case success
}

/// Pure Foundation descriptor mapping a navis domain concept to a macOS 15+ SF Symbol name and tone.
public struct NavisSymbolSpec: Sendable, Hashable {
    public let symbolName: String
    public let tone: NavisSymbolTone
    public let usesBrandMark: Bool

    public init(symbolName: String, tone: NavisSymbolTone, usesBrandMark: Bool = false) {
        self.symbolName = symbolName
        self.tone = tone
        self.usesBrandMark = usesBrandMark
    }
}

/// Pure Foundation-only symbol catalog verified for macOS 15.0+ SF Symbols availability.
public enum NavisSymbolCatalog {
    /// SF Symbols 6 native compaction symbol (macOS 15.0+).
    public static let contextCompactedSymbol = "arrow.trianglehead.2.clockwise.rotate.90"

    /// Subtle user avatar badge anchoring user bubbles against `morpheus` / crew bubbles.
    public static let userAvatarSymbol = "person.circle.fill"

    // MARK: - Matrix Crew Identities (All 7 Roles)

    public static func crew(_ identity: NavisCrewIdentity) -> NavisSymbolSpec {
        switch identity {
        case .morpheus:
            return NavisSymbolSpec(symbolName: "helm", tone: .brand, usesBrandMark: true)
        case .tank:
            return NavisSymbolSpec(symbolName: "books.vertical.fill", tone: .tank)
        case .trinity:
            return NavisSymbolSpec(symbolName: "chevron.left.forwardslash.chevron.right", tone: .trinity)
        case .seraph:
            return NavisSymbolSpec(symbolName: "shield.lefthalf.filled", tone: .seraph)
        case .keymaker:
            return NavisSymbolSpec(symbolName: "key.horizontal.fill", tone: .keymaker)
        case .mouse:
            return NavisSymbolSpec(symbolName: "flask.fill", tone: .mouse)
        case .smith:
            return NavisSymbolSpec(symbolName: "square.stack.3d.up.fill", tone: .smith)
        }
    }

    public static func crew(_ role: MatrixCrewRole) -> NavisSymbolSpec {
        crew(NavisCrewIdentity(role))
    }

    public static func crew(named rawName: String) -> NavisSymbolSpec {
        if let identity = NavisCrewIdentity(speakerName: rawName) {
            return crew(identity)
        }
        return NavisSymbolSpec(symbolName: "person.2.wave.2.fill", tone: .secondary)
    }

    // MARK: - Built-In & External Tools

    public static func tool(name: String, source: ToolSource? = nil) -> NavisSymbolSpec {
        let normalized = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if source == .mcp || normalized.hasPrefix("mcp__") {
            return NavisSymbolSpec(symbolName: "puzzlepiece.extension.fill", tone: .keymaker)
        }

        switch normalized {
        case "list_dir":
            return NavisSymbolSpec(symbolName: "folder", tone: .secondary)
        case "read_file":
            return NavisSymbolSpec(symbolName: "doc.text", tone: .secondary)
        case "grep_search":
            return NavisSymbolSpec(symbolName: "doc.text.magnifyingglass", tone: .secondary)
        case "write_file":
            return NavisSymbolSpec(symbolName: "doc.badge.plus", tone: .write)
        case "edit_file":
            return NavisSymbolSpec(symbolName: "pencil.line", tone: .write)
        case "run_shell":
            return NavisSymbolSpec(symbolName: "terminal.fill", tone: .exec)
        case "load_skill":
            return NavisSymbolSpec(symbolName: "book.closed.fill", tone: .tank)
        case "delegate_task":
            return NavisSymbolSpec(symbolName: "arrow.triangle.branch", tone: .crew)
        default:
            return NavisSymbolSpec(symbolName: "wrench.and.screwdriver", tone: .secondary)
        }
    }

    // MARK: - Dynamic 5-Step Context Gauge

    /// Maps context utilization percentage (`0...100`) to a 5-step SF Symbol gauge and semantic tone:
    /// - `0–12%` → `gauge.with.dots.needle.0percent` (`.secondary`)
    /// - `13–37%` → `gauge.with.dots.needle.33percent` (`.secondary`)
    /// - `38–62%` → `gauge.with.dots.needle.50percent` (`<60%` `.secondary`, `>=60%` `.warning`)
    /// - `63–84%` → `gauge.with.dots.needle.67percent` (`<80%` `.warning`, `>=80%` `.danger`)
    /// - `85–100%` → `gauge.with.dots.needle.100percent` (`.danger`)
    public static func contextGauge(percent: Int) -> NavisSymbolSpec {
        let clamped = min(100, max(0, percent))
        switch clamped {
        case ...12:
            return NavisSymbolSpec(symbolName: "gauge.with.dots.needle.0percent", tone: .secondary)
        case 13...37:
            return NavisSymbolSpec(symbolName: "gauge.with.dots.needle.33percent", tone: .secondary)
        case 38...62:
            return NavisSymbolSpec(
                symbolName: "gauge.with.dots.needle.50percent",
                tone: clamped >= 60 ? .warning : .secondary
            )
        case 63...84:
            return NavisSymbolSpec(
                symbolName: "gauge.with.dots.needle.67percent",
                tone: clamped >= 80 ? .danger : .warning
            )
        default:
            return NavisSymbolSpec(symbolName: "gauge.with.dots.needle.100percent", tone: .danger)
        }
    }

    public static func contextGauge(for usage: ContextUsage) -> NavisSymbolSpec {
        contextGauge(percent: usage.percentageInt)
    }

    // MARK: - Provider Family Icons

    public static func provider(_ type: ProviderType, baseUrl: String) -> NavisSymbolSpec {
        switch type {
        case .anthropic:
            return NavisSymbolSpec(symbolName: "sparkles", tone: .anthropic)
        case .openaiCompat:
            if isLoopbackURL(baseUrl) {
                return NavisSymbolSpec(symbolName: "server.rack", tone: .secondary)
            }
            return NavisSymbolSpec(symbolName: "cpu", tone: .secondary)
        }
    }

    /// Returns `true` when `rawURL` targets a local loopback host (`127.0.0.1`, `localhost`, or `::1`).
    public static func isLoopbackURL(_ rawURL: String) -> Bool {
        let trimmed = rawURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }

        let parsedURL: URL?
        if trimmed.contains("://") {
            parsedURL = URL(string: trimmed)
        } else {
            parsedURL = URL(string: "http://\(trimmed)")
        }

        guard let rawHost = parsedURL?.host?.lowercased(), !rawHost.isEmpty else {
            return false
        }
        let host = rawHost
            .trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        return host == "127.0.0.1"
            || host == "localhost"
            || host == "::1"
            || host.hasSuffix(".localhost")
    }

    // MARK: - Seraph Approval & Risk Tier Micro-Icons

    public static func approvalHeader(isNonBypassable: Bool) -> NavisSymbolSpec {
        if isNonBypassable {
            return NavisSymbolSpec(symbolName: "exclamationmark.octagon.fill", tone: .danger)
        }
        return NavisSymbolSpec(symbolName: "exclamationmark.shield.fill", tone: .seraph)
    }

    public static func risk(_ tier: RiskTier) -> NavisSymbolSpec {
        switch tier {
        case .read:
            return NavisSymbolSpec(symbolName: "eye.fill", tone: .read)
        case .write:
            return NavisSymbolSpec(symbolName: "pencil", tone: .write)
        case .exec:
            return NavisSymbolSpec(symbolName: "terminal.fill", tone: .exec)
        case .external:
            return NavisSymbolSpec(symbolName: "globe", tone: .external)
        }
    }
}
