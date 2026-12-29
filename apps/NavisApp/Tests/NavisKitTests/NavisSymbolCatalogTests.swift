import Foundation
import NavisKit
import Testing

@Suite("NavisSymbolCatalog Mapping & Boundary Tests")
struct NavisSymbolCatalogTests {
    @Test("Maps all 7 Matrix Crew identities to verified macOS 15+ SF Symbols and distinct tones")
    func matrixCrewMappings() {
        let expected: [(NavisCrewIdentity, String, NavisSymbolTone, Bool)] = [
            (.morpheus, "helm", .brand, true),
            (.tank, "books.vertical.fill", .tank, false),
            (.trinity, "chevron.left.forwardslash.chevron.right", .trinity, false),
            (.seraph, "shield.lefthalf.filled", .seraph, false),
            (.keymaker, "key.horizontal.fill", .keymaker, false),
            (.mouse, "flask.fill", .mouse, false),
            (.smith, "square.stack.3d.up.fill", .smith, false),
        ]

        #expect(NavisCrewIdentity.allCases.count == 7)
        for (identity, symbol, tone, usesBrandMark) in expected {
            let spec = NavisSymbolCatalog.crew(identity)
            #expect(spec.symbolName == symbol)
            #expect(spec.tone == tone)
            #expect(spec.usesBrandMark == usesBrandMark)

            // Verify case-insensitive / trimmed speakerName lookup
            let byName = NavisSymbolCatalog.crew(named: "  \(identity.rawValue.uppercased())  ")
            #expect(byName == spec)
        }

        // Verify all 5 MatrixCrewRole specialist cases bridge identically
        for role in MatrixCrewRole.allCases {
            #expect(NavisSymbolCatalog.crew(role) == NavisSymbolCatalog.crew(NavisCrewIdentity(role)))
        }

        // Verify unknown speaker fallback
        let unknown = NavisSymbolCatalog.crew(named: "oracle")
        #expect(unknown.symbolName == "person.2.wave.2.fill")
        #expect(unknown.tone == .secondary)
        #expect(unknown.usesBrandMark == false)
    }

    @Test("Maps all built-in tools, MCP tools, and unknown fallback cleanly")
    func toolMappings() {
        let builtinCases: [(String, ToolSource?, String, NavisSymbolTone)] = [
            ("list_dir", .builtin, "folder", .secondary),
            ("read_file", .builtin, "doc.text", .secondary),
            ("grep_search", .builtin, "doc.text.magnifyingglass", .secondary),
            ("write_file", .builtin, "doc.badge.plus", .write),
            ("edit_file", .builtin, "pencil.line", .write),
            ("run_shell", .builtin, "terminal.fill", .exec),
            ("load_skill", .skill, "book.closed.fill", .tank),
            ("delegate_task", .crew, "arrow.triangle.branch", .crew),
        ]

        for (name, source, expectedSymbol, expectedTone) in builtinCases {
            let spec = NavisSymbolCatalog.tool(name: name, source: source)
            #expect(spec.symbolName == expectedSymbol)
            #expect(spec.tone == expectedTone)

            // Also verify mapping works when source is omitted
            let specNoSource = NavisSymbolCatalog.tool(name: name)
            #expect(specNoSource == spec)
        }

        // MCP via explicit source or `mcp__` prefix
        let mcpByPrefix = NavisSymbolCatalog.tool(name: "mcp__git__status", source: nil)
        #expect(mcpByPrefix.symbolName == "puzzlepiece.extension.fill")
        #expect(mcpByPrefix.tone == .keymaker)

        let mcpBySource = NavisSymbolCatalog.tool(name: "custom_tool", source: .mcp)
        #expect(mcpBySource.symbolName == "puzzlepiece.extension.fill")
        #expect(mcpBySource.tone == .keymaker)

        // Unknown built-in fallback
        let fallback = NavisSymbolCatalog.tool(name: "future_unknown_tool", source: .builtin)
        #expect(fallback.symbolName == "wrench.and.screwdriver")
        #expect(fallback.tone == .secondary)
    }

    @Test("Maps dynamic 5-step Context Gauge across every threshold boundary and out-of-range values")
    func contextGaugeBoundaries() {
        let cases: [(Int, String, NavisSymbolTone)] = [
            // Out-of-range low clamp
            (-10, "gauge.with.dots.needle.0percent", .secondary),
            // Step 1: 0–12%
            (0, "gauge.with.dots.needle.0percent", .secondary),
            (12, "gauge.with.dots.needle.0percent", .secondary),
            // Step 2: 13–37%
            (13, "gauge.with.dots.needle.33percent", .secondary),
            (25, "gauge.with.dots.needle.33percent", .secondary),
            (37, "gauge.with.dots.needle.33percent", .secondary),
            // Step 3: 38–62% (<60% secondary, >=60% warning)
            (38, "gauge.with.dots.needle.50percent", .secondary),
            (59, "gauge.with.dots.needle.50percent", .secondary),
            (60, "gauge.with.dots.needle.50percent", .warning),
            (62, "gauge.with.dots.needle.50percent", .warning),
            // Step 4: 63–84% (<80% warning, >=80% danger)
            (63, "gauge.with.dots.needle.67percent", .warning),
            (79, "gauge.with.dots.needle.67percent", .warning),
            (80, "gauge.with.dots.needle.67percent", .danger),
            (84, "gauge.with.dots.needle.67percent", .danger),
            // Step 5: 85–100%
            (85, "gauge.with.dots.needle.100percent", .danger),
            (100, "gauge.with.dots.needle.100percent", .danger),
            // Out-of-range high clamp
            (150, "gauge.with.dots.needle.100percent", .danger),
        ]

        for (pct, expectedSymbol, expectedTone) in cases {
            let spec = NavisSymbolCatalog.contextGauge(percent: pct)
            #expect(spec.symbolName == expectedSymbol, "Expected \(expectedSymbol) for \(pct)%")
            #expect(spec.tone == expectedTone, "Expected \(expectedTone) for \(pct)%")
        }

        // Verify ContextUsage helper bridge
        let usage = ContextUsage(usedTokens: 90_000, contextWindow: 100_000)
        #expect(NavisSymbolCatalog.contextGauge(for: usage).symbolName == "gauge.with.dots.needle.100percent")
        #expect(NavisSymbolCatalog.contextGauge(for: usage).tone == .danger)
    }

    @Test("Maps provider family icons for Anthropic, loopback OpenAI-compatible, and remote OpenAI-compatible")
    func providerFamilyMappings() {
        let anthropic = NavisSymbolCatalog.provider(.anthropic, baseUrl: "https://api.anthropic.com")
        #expect(anthropic.symbolName == "sparkles")
        #expect(anthropic.tone == .anthropic)

        let anthropicLocal = NavisSymbolCatalog.provider(.anthropic, baseUrl: "http://127.0.0.1:4000")
        #expect(anthropicLocal.symbolName == "sparkles")
        #expect(anthropicLocal.tone == .anthropic)

        let loopbackUrls = [
            "http://127.0.0.1:11434/v1",
            "http://localhost:8000/v1",
            "http://LOCALHOST:1234/v1",
            "http://[::1]:8080/v1",
            "127.0.0.1:11434/v1",
            "http://ollama.localhost:11434/v1",
        ]
        for url in loopbackUrls {
            let spec = NavisSymbolCatalog.provider(.openaiCompat, baseUrl: url)
            #expect(spec.symbolName == "server.rack", "Expected server.rack for loopback \(url)")
            #expect(spec.tone == .secondary)
        }

        let remoteUrls = [
            "https://api.openai.com/v1",
            "https://api.deepseek.com/v1",
            "https://not-localhost.example.com/v1",
            "https://api.example.com/v1?host=localhost",
            "",
        ]
        for url in remoteUrls {
            let spec = NavisSymbolCatalog.provider(.openaiCompat, baseUrl: url)
            #expect(spec.symbolName == "cpu", "Expected cpu for remote \(url)")
            #expect(spec.tone == .secondary)
        }
    }

    @Test("Maps risk tiers and seraph approval header icons cleanly")
    func riskTierAndApprovalHeaderMappings() {
        let readSpec = NavisSymbolCatalog.risk(.read)
        #expect(readSpec.symbolName == "eye.fill")
        #expect(readSpec.tone == .read)

        let writeSpec = NavisSymbolCatalog.risk(.write)
        #expect(writeSpec.symbolName == "pencil")
        #expect(writeSpec.tone == .write)

        let execSpec = NavisSymbolCatalog.risk(.exec)
        #expect(execSpec.symbolName == "terminal.fill")
        #expect(execSpec.tone == .exec)

        let externalSpec = NavisSymbolCatalog.risk(.external)
        #expect(externalSpec.symbolName == "globe")
        #expect(externalSpec.tone == .external)

        let standardApproval = NavisSymbolCatalog.approvalHeader(isNonBypassable: false)
        #expect(standardApproval.symbolName == "exclamationmark.shield.fill")
        #expect(standardApproval.tone == .seraph)

        let boundaryEscape = NavisSymbolCatalog.approvalHeader(isNonBypassable: true)
        #expect(boundaryEscape.symbolName == "exclamationmark.octagon.fill")
        #expect(boundaryEscape.tone == .danger)

        #expect(NavisSymbolCatalog.contextCompactedSymbol == "arrow.trianglehead.2.clockwise.rotate.90")
        #expect(NavisSymbolCatalog.userAvatarSymbol == "person.circle.fill")
    }
}
