import Foundation

/// Constants matching `@navis/shared` and the navis v0.1 specification.
public enum NavisConstants {
    public static let defaultDaemonPort = 4721
    public static let defaultMaxStepsPerTurn = 25
    public static let autoCompactRatio = 0.80
    public static let maxDelegationDepth = 1
    public static let maxToolOutputBytes = 32_768
    public static let version = "0.1.0"
    public static let matrixCrewRoles = ["trinity", "seraph", "mouse", "keymaker", "smith"]
}

/// Supported LLM provider adapter families.
public enum ProviderType: String, Codable, Sendable, CaseIterable, Hashable {
    case openaiCompat = "openai-compat"
    case anthropic = "anthropic"

    public var displayName: String {
        switch self {
        case .openaiCompat: return "OpenAI-Compatible"
        case .anthropic: return "Anthropic"
        }
    }
}

/// Model entry inside a provider profile.
public struct ModelConfig: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var label: String?
    public var contextWindow: Int

    public init(id: String, label: String? = nil, contextWindow: Int = 128_000) {
        self.id = id
        self.label = label
        self.contextWindow = contextWindow
    }

    public var displayName: String {
        if let label, !label.isEmpty { return label }
        return id
    }
}

/// 1-provider-to-many-models configuration (secrets live in `secrets.json`, referenced by `apiKeySecret`).
public struct ProviderProfile: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var type: ProviderType
    public var baseUrl: String
    public var apiKeySecret: String
    public var models: [ModelConfig]

    public init(
        id: String,
        name: String,
        type: ProviderType,
        baseUrl: String,
        apiKeySecret: String,
        models: [ModelConfig]
    ) {
        self.id = id
        self.name = name
        self.type = type
        self.baseUrl = baseUrl
        self.apiKeySecret = apiKeySecret
        self.models = models
    }
}

/// MCP server transport configuration (`stdio` or Streamable `http`).
public enum MCPServerConfig: Codable, Sendable, Hashable, Identifiable {
    case stdio(StdioMCPServerConfig)
    case http(HttpMCPServerConfig)

    public var id: String {
        switch self {
        case .stdio(let cfg): return cfg.id
        case .http(let cfg): return cfg.id
        }
    }

    public var enabled: Bool {
        get {
            switch self {
            case .stdio(let cfg): return cfg.enabled
            case .http(let cfg): return cfg.enabled
            }
        }
        set {
            switch self {
            case .stdio(var cfg):
                cfg.enabled = newValue
                self = .stdio(cfg)
            case .http(var cfg):
                cfg.enabled = newValue
                self = .http(cfg)
            }
        }
    }

    public var transport: String {
        switch self {
        case .stdio: return "stdio"
        case .http: return "http"
        }
    }

    private enum CodingKeys: String, CodingKey {
        case transport
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let transport = try container.decode(String.self, forKey: .transport)
        switch transport {
        case "stdio":
            self = .stdio(try StdioMCPServerConfig(from: decoder))
        case "http":
            self = .http(try HttpMCPServerConfig(from: decoder))
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .transport,
                in: container,
                debugDescription: "Unknown MCP transport: \(transport)"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        switch self {
        case .stdio(let cfg):
            try cfg.encode(to: encoder)
        case .http(let cfg):
            try cfg.encode(to: encoder)
        }
    }
}

public struct StdioMCPServerConfig: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var transport: String
    public var command: String
    public var args: [String]?
    public var env: [String: String]?
    public var enabled: Bool

    public init(
        id: String,
        command: String,
        args: [String]? = nil,
        env: [String: String]? = nil,
        enabled: Bool = true
    ) {
        self.id = id
        self.transport = "stdio"
        self.command = command
        self.args = args
        self.env = env
        self.enabled = enabled
    }

    private enum CodingKeys: String, CodingKey {
        case id, transport, command, args, env, enabled
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.transport = try c.decode(String.self, forKey: .transport)
        self.command = try c.decode(String.self, forKey: .command)
        self.args = try c.decodeIfPresent([String].self, forKey: .args)
        self.env = try c.decodeIfPresent([String: String].self, forKey: .env)
        self.enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
    }
}

public struct HttpMCPServerConfig: Codable, Sendable, Hashable, Identifiable {
    public var id: String
    public var transport: String
    public var url: String
    public var headers: [String: String]?
    public var enabled: Bool

    public init(
        id: String,
        url: String,
        headers: [String: String]? = nil,
        enabled: Bool = true
    ) {
        self.id = id
        self.transport = "http"
        self.url = url
        self.headers = headers
        self.enabled = enabled
    }

    private enum CodingKeys: String, CodingKey {
        case id, transport, url, headers, enabled
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.transport = try c.decode(String.self, forKey: .transport)
        self.url = try c.decode(String.self, forKey: .url)
        self.headers = try c.decodeIfPresent([String: String].self, forKey: .headers)
        self.enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
    }
}

/// Non-secret local configuration stored in `~/.navis/config.json`.
public struct NavisConfig: Codable, Sendable, Hashable {
    public var providers: [ProviderProfile]
    public var defaultProviderId: String?
    public var defaultModelId: String?
    public var mcpServers: [MCPServerConfig]
    public var skillPaths: [String]
    public var disabledSkills: [String]
    public var defaultAutoApprove: Bool

    public init(
        providers: [ProviderProfile] = [],
        defaultProviderId: String? = nil,
        defaultModelId: String? = nil,
        mcpServers: [MCPServerConfig] = [],
        skillPaths: [String] = [],
        disabledSkills: [String] = [],
        defaultAutoApprove: Bool = false
    ) {
        self.providers = providers
        self.defaultProviderId = defaultProviderId
        self.defaultModelId = defaultModelId
        self.mcpServers = mcpServers
        self.skillPaths = skillPaths
        self.disabledSkills = disabledSkills
        self.defaultAutoApprove = defaultAutoApprove
    }

    private enum CodingKeys: String, CodingKey {
        case providers
        case defaultProviderId
        case defaultModelId
        case mcpServers
        case skillPaths
        case disabledSkills
        case defaultAutoApprove
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        providers = try container.decodeIfPresent([ProviderProfile].self, forKey: .providers) ?? []
        defaultProviderId = try container.decodeIfPresent(String.self, forKey: .defaultProviderId)
        defaultModelId = try container.decodeIfPresent(String.self, forKey: .defaultModelId)
        mcpServers = try container.decodeIfPresent([MCPServerConfig].self, forKey: .mcpServers) ?? []
        skillPaths = try container.decodeIfPresent([String].self, forKey: .skillPaths) ?? []
        disabledSkills = try container.decodeIfPresent([String].self, forKey: .disabledSkills) ?? []
        defaultAutoApprove = try container.decodeIfPresent(Bool.self, forKey: .defaultAutoApprove) ?? false
    }
}

/// Masked status for a named secret in `secrets.json` / environment variables.
public struct SecretStatus: Codable, Sendable, Hashable, Identifiable {
    public var id: String { key }
    public var key: String
    public var configured: Bool
    public var last4: String?

    public init(key: String, configured: Bool, last4: String? = nil) {
        self.key = key
        self.configured = configured
        self.last4 = last4
    }
}

/// Live daemon discovery metadata written to `$NAVIS_HOME/daemon.json`.
public struct DaemonInfo: Codable, Sendable, Hashable {
    public var pid: Int
    public var host: String?
    public var port: Int
    public var token: String
    public var startedAt: String
    public var version: String

    public init(
        pid: Int,
        host: String? = nil,
        port: Int,
        token: String,
        startedAt: String,
        version: String
    ) {
        self.pid = pid
        self.host = host
        self.port = port
        self.token = token
        self.startedAt = startedAt
        self.version = version
    }

    /// Strict loopback host allowlist (`127.0.0.1`, `localhost`, `::1`, `[::1]`) preventing
    /// Bearer tokens or secrets from ever being sent to non-loopback / LAN addresses.
    public static let allowedLoopbackHosts: Set<String> = [
        "127.0.0.1",
        "localhost",
        "::1",
        "[::1]",
    ]

    /// Loopback host defaulted to `"127.0.0.1"` when absent or blank.
    public var resolvedHost: String {
        let trimmed = host?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? "127.0.0.1" : trimmed
    }

    /// Whether `resolvedHost` is in the strict loopback allowlist.
    public var isLoopbackHost: Bool {
        Self.allowedLoopbackHosts.contains(resolvedHost.lowercased())
    }

    /// Host formatted for HTTP URLs (brackets bare IPv6 literals such as `::1`).
    public var urlHost: String {
        let h = resolvedHost
        if h.contains(":"), !(h.hasPrefix("[") && h.hasSuffix("]")) {
            return "[\(h)]"
        }
        return h
    }

    /// Safe, validated loopback base URL (`nil` if host is non-loopback/malformed or port is out of `1...65535`).
    public var baseURL: URL? {
        guard isLoopbackHost, (1...65535).contains(port) else {
            return nil
        }
        let normalized = resolvedHost.lowercased()
        let hostComponent = (normalized == "::1" || normalized == "[::1]") ? "[::1]" : normalized
        return URL(string: "http://\(hostComponent):\(port)")
    }

    /// Validates that `daemon.json` describes a safe local daemon:
    /// strict loopback host, valid port (`1...65535`), positive PID, non-empty token, and constructible URL.
    public var isValid: Bool {
        pid > 0
            && (1...65535).contains(port)
            && !token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && isLoopbackHost
            && baseURL != nil
    }
}

/// Shell-style argument tokenizer/formatter used for MCP `stdio` server args.
public enum ShellArgumentParser {
    /// Splits a command-line argument string respecting single quotes, double quotes, and backslash escapes.
    public static func parse(_ raw: String) -> [String] {
        var result: [String] = []
        var current = ""
        var hasToken = false
        var inSingleQuote = false
        var inDoubleQuote = false
        var isEscaping = false

        for ch in raw {
            if isEscaping {
                current.append(ch)
                hasToken = true
                isEscaping = false
                continue
            }

            if inSingleQuote {
                if ch == "'" {
                    inSingleQuote = false
                } else {
                    current.append(ch)
                    hasToken = true
                }
                continue
            }

            if inDoubleQuote {
                if ch == "\"" {
                    inDoubleQuote = false
                } else if ch == "\\" {
                    isEscaping = true
                } else {
                    current.append(ch)
                    hasToken = true
                }
                continue
            }

            if ch == "\\" {
                isEscaping = true
                hasToken = true
            } else if ch == "'" {
                inSingleQuote = true
                hasToken = true
            } else if ch == "\"" {
                inDoubleQuote = true
                hasToken = true
            } else if ch.isWhitespace {
                if hasToken {
                    result.append(current)
                    current = ""
                    hasToken = false
                }
            } else {
                current.append(ch)
                hasToken = true
            }
        }

        if isEscaping {
            current.append("\\")
            hasToken = true
        }
        if hasToken {
            result.append(current)
        }
        return result
    }

    /// Formats an argument array back into a shell-quoted string for form display.
    public static func format(_ args: [String]) -> String {
        args.map { arg in
            if arg.isEmpty {
                return "\"\""
            }
            let needsQuotes = arg.contains(where: { $0.isWhitespace || $0 == "\"" || $0 == "'" || $0 == "\\" })
            guard needsQuotes else { return arg }
            let escaped = arg
                .replacingOccurrences(of: "\\", with: "\\\\")
                .replacingOccurrences(of: "\"", with: "\\\"")
            return "\"\(escaped)\""
        }.joined(separator: " ")
    }
}
