import AppKit
import NavisKit
import SwiftUI

/// Adaptive Light/Dark color tokens harmonized with Gravitas's cool-neutral obsidian/silver palette
/// while guaranteeing WCAG >= 3:1 UI contrast on both Light (`#F5F5F7`/`#FFFFFF`) and Dark (`#111214`/`#24262B`) surfaces.
enum NavisPalette {
    // MARK: - Brand & Accent

    /// Sovereign Prow cool-obsidian (Light) / liquid-silver (Dark) brand mark ink.
    static let brand = adaptive(light: 0x2B2E37, dark: 0xE2E6F0)

    /// Gravitas primary interactive accent.
    static let accent = adaptive(light: 0x007AFF, dark: 0x0A84FF)

    /// Anthropic provider warm copper-amber accent.
    static let anthropic = adaptive(light: 0xB35900, dark: 0xF2994A)

    // MARK: - Matrix Crew Role Tints

    /// `tank` — Operator / Skills (adaptive blue).
    static let tank = adaptive(light: 0x0066D6, dark: 0x4DA3FF)

    /// `trinity` — Coder / Tools (adaptive cobalt-indigo).
    static let trinity = adaptive(light: 0x3B5BDB, dark: 0x748FFC)

    /// `seraph` — Golden Gate & Audit (adaptive warm brass/gold; >= 4.4:1 in Light, >= 7.8:1 in Dark).
    static let seraph = adaptive(light: 0x9A6700, dark: 0xE5B44A)

    /// `keymaker` — MCP & Integration (adaptive violet-purple).
    static let keymaker = adaptive(light: 0x7B3FE4, dark: 0xB78BFA)

    /// `mouse` — Prototype & Sandbox (adaptive teal).
    static let mouse = adaptive(light: 0x0B7A75, dark: 0x38C6BD)

    /// `smith` — Parallel Explorer (adaptive slate-indigo).
    static let smith = adaptive(light: 0x4A5568, dark: 0x9AA8C2)

    /// General crew delegation tint (`delegate_task`).
    static let crew = trinity

    // MARK: - Semantic & Risk Tokens

    static let success = adaptive(light: 0x1F883D, dark: 0x32D74B)
    static let write = adaptive(light: 0xC05A00, dark: 0xFFA033)
    static let exec = adaptive(light: 0xC93B2B, dark: 0xFF6B5A)
    static let warning = write
    static let danger = adaptive(light: 0xD1242F, dark: 0xFF5C66)

    static func color(for tone: NavisSymbolTone) -> Color {
        switch tone {
        case .primary: return .primary
        case .secondary: return .secondary
        case .brand: return brand
        case .anthropic: return anthropic
        case .tank: return tank
        case .trinity: return trinity
        case .seraph: return seraph
        case .keymaker: return keymaker
        case .mouse: return mouse
        case .smith: return smith
        case .crew: return crew
        case .read: return success
        case .write: return write
        case .exec: return exec
        case .external: return keymaker
        case .warning: return warning
        case .danger: return danger
        case .success: return success
        }
    }

    private static func adaptive(light lightHex: UInt32, dark darkHex: UInt32) -> Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            let isDark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            return sRGB(isDark ? darkHex : lightHex)
        })
    }

    private static func sRGB(_ hex: UInt32) -> NSColor {
        let r = CGFloat((hex >> 16) & 0xFF) / 255.0
        let g = CGFloat((hex >> 8) & 0xFF) / 255.0
        let b = CGFloat(hex & 0xFF) / 255.0
        return NSColor(srgbRed: r, green: g, blue: b, alpha: 1.0)
    }
}

/// Crisp monochrome vector template mark rendered from `NavisMarkTemplate.pdf`,
/// adapting automatically to Light/Dark appearance and foreground tinting.
struct NavisBrandMark: View {
    var size: CGFloat = 16
    var tint: Color = NavisPalette.brand
    var accessibilityLabel: String? = nil

    var body: some View {
        Group {
            if let templateImage = NavisIcons.brandMarkTemplateImage() {
                Image(nsImage: templateImage)
                    .renderingMode(.template)
                    .resizable()
                    .interpolation(.high)
                    .aspectRatio(contentMode: .fit)
                    .frame(width: size, height: size)
                    .foregroundStyle(tint)
            } else {
                Image(systemName: NavisSymbolCatalog.crew(.morpheus).symbolName)
                    .font(.system(size: max(11, size * 0.85), weight: .regular))
                    .symbolRenderingMode(.hierarchical)
                    .frame(width: size, height: size)
                    .foregroundStyle(tint)
            }
        }
        .accessibilityHidden(accessibilityLabel == nil)
        .modifier(OptionalAccessibilityLabelModifier(label: accessibilityLabel))
    }
}

private struct OptionalAccessibilityLabelModifier: ViewModifier {
    let label: String?

    func body(content: Content) -> some View {
        if let label {
            content.accessibilityLabel(label)
        } else {
            content
        }
    }
}

/// Centralized icon loader and SwiftUI symbol factory for `NavisApp`.
@MainActor
enum NavisIcons {
    private static let resourceBundleName = "NavisApp_NavisApp.bundle"
    private static var cachedTemplateImages: [String: NSImage] = [:]
    private static var cachedDockFallbackImage: NSImage?
    private static var didAttemptDockFallbackLoad = false

    // MARK: - Crash-Proof SwiftPM Resource Bundle Lookup

    /// Resolves a resource file across:
    /// 1. `Navis.app/Contents/Resources/NavisApp_NavisApp.bundle` (bundled macOS `.app`)
    /// 2. `Bundle.main.bundleURL/NavisApp_NavisApp.bundle` (`swift run` build output dir)
    /// 3. `Bundle.main` (direct app Resources fallback)
    /// 4. `Bundle.module` (ONLY when NOT running in a `.app` bundle and no embedded/adjacent
    ///    resource bundle was already found — never risks SwiftPM `fatalError` in `.app` bundles)
    private static func resourceURL(name: String, ext: String) -> URL? {
        NavisResourceLocator.resourceURL(
            name: name,
            ext: ext,
            subdirectories: ["Icons"],
            resourceBundleName: resourceBundleName,
            mainBundle: .main,
            fallbackModuleBundle: { Bundle.module }
        )
    }

    // MARK: - Cached PDF Templates & Dock Preview Fallback

    private static func templatePDFImage(named name: String, pointSize: NSSize? = nil) -> NSImage? {
        let cacheKey = "\(name):\(pointSize.map { "\($0.width)x\($0.height)" } ?? "native")"
        if let cached = cachedTemplateImages[cacheKey] {
            return cached
        }
        guard let url = resourceURL(name: name, ext: "pdf"),
              let image = NSImage(contentsOf: url)
        else {
            return nil
        }
        image.isTemplate = true
        if let pointSize {
            image.size = pointSize
        }
        cachedTemplateImages[cacheKey] = image
        return image
    }

    /// Cached vector PDF template (`isTemplate = true`) for the Sovereign Prow vessel mark.
    static func brandMarkTemplateImage() -> NSImage? {
        templatePDFImage(named: "NavisMarkTemplate")
    }

    /// Cached 18pt vector PDF template (`isTemplate = true`) for macOS menu bar / `MenuBarExtra`.
    static func menuBarTemplateImage() -> NSImage? {
        templatePDFImage(named: "MenuBarIconTemplate", pointSize: NSSize(width: 18, height: 18))
    }

    /// Cached 512px Liquid Glass Dock preview PNG used ONLY when running unbundled (`swift run NavisApp`).
    static func dockFallbackImage() -> NSImage? {
        if didAttemptDockFallbackLoad {
            return cachedDockFallbackImage
        }
        didAttemptDockFallbackLoad = true
        guard let url = resourceURL(name: "AppIconPreview", ext: "png"),
              let image = NSImage(contentsOf: url)
        else {
            return nil
        }
        cachedDockFallbackImage = image
        return image
    }

    // MARK: - SwiftUI Icon Helpers

    static func brandMark(size: CGFloat = 16, tint: Color = NavisPalette.brand) -> NavisBrandMark {
        NavisBrandMark(size: size, tint: tint)
    }

    @ViewBuilder
    static func crew(_ role: MatrixCrewRole, font: Font = .caption) -> some View {
        let spec = NavisSymbolCatalog.crew(role)
        Image(systemName: spec.symbolName)
            .font(font)
            .symbolRenderingMode(.hierarchical)
            .foregroundStyle(NavisPalette.color(for: spec.tone))
    }

    @ViewBuilder
    static func crew(_ identity: NavisCrewIdentity, size: CGFloat = 13) -> some View {
        let spec = NavisSymbolCatalog.crew(identity)
        if spec.usesBrandMark {
            NavisBrandMark(size: size, tint: NavisPalette.color(for: spec.tone))
        } else {
            Image(systemName: spec.symbolName)
                .font(.system(size: size, weight: .regular))
                .symbolRenderingMode(.hierarchical)
                .foregroundStyle(NavisPalette.color(for: spec.tone))
        }
    }

    @ViewBuilder
    static func speakerIcon(for speakerName: String, size: CGFloat = 13) -> some View {
        if let identity = NavisCrewIdentity(speakerName: speakerName) {
            crew(identity, size: size)
        } else {
            NavisBrandMark(size: size, tint: NavisPalette.brand)
        }
    }

    static func crewColor(_ role: MatrixCrewRole) -> Color {
        NavisPalette.color(for: NavisSymbolCatalog.crew(role).tone)
    }

    static func crewColor(_ identity: NavisCrewIdentity) -> Color {
        NavisPalette.color(for: NavisSymbolCatalog.crew(identity).tone)
    }

    @ViewBuilder
    static func tool(name: String, source: ToolSource? = nil, font: Font = .caption) -> some View {
        let spec = NavisSymbolCatalog.tool(name: name, source: source)
        Image(systemName: spec.symbolName)
            .font(font)
            .symbolRenderingMode(.hierarchical)
            .foregroundStyle(NavisPalette.color(for: spec.tone))
    }

    static func toolColor(name: String, source: ToolSource? = nil) -> Color {
        NavisPalette.color(for: NavisSymbolCatalog.tool(name: name, source: source).tone)
    }

    @ViewBuilder
    static func contextGauge(percent: Int) -> some View {
        let spec = NavisSymbolCatalog.contextGauge(percent: percent)
        Image(systemName: spec.symbolName)
            .fontWeight(.regular)
            .symbolRenderingMode(.hierarchical)
            .foregroundStyle(NavisPalette.color(for: spec.tone))
            .contentTransition(.symbolEffect(.replace))
    }

    static func contextGaugeColor(percent: Int) -> Color {
        NavisPalette.color(for: NavisSymbolCatalog.contextGauge(percent: percent).tone)
    }

    @ViewBuilder
    static func provider(_ type: ProviderType, baseUrl: String) -> some View {
        let spec = NavisSymbolCatalog.provider(type, baseUrl: baseUrl)
        Image(systemName: spec.symbolName)
            .fontWeight(.regular)
            .symbolRenderingMode(.hierarchical)
            .foregroundStyle(NavisPalette.color(for: spec.tone))
    }

    @ViewBuilder
    static func risk(_ tier: RiskTier) -> some View {
        let spec = NavisSymbolCatalog.risk(tier)
        Image(systemName: spec.symbolName)
            .font(.caption2)
            .symbolRenderingMode(.hierarchical)
            .foregroundStyle(NavisPalette.color(for: spec.tone))
    }

    static func riskColor(_ tier: RiskTier) -> Color {
        NavisPalette.color(for: NavisSymbolCatalog.risk(tier).tone)
    }

    @ViewBuilder
    static func seraphApprovalHeader(isNonBypassable: Bool) -> some View {
        let spec = NavisSymbolCatalog.approvalHeader(isNonBypassable: isNonBypassable)
        Image(systemName: spec.symbolName)
            .font(.title3)
            .symbolRenderingMode(.hierarchical)
            .foregroundStyle(NavisPalette.color(for: spec.tone))
    }
}
