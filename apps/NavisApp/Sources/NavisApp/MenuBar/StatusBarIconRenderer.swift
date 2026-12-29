import AppKit
import NavisKit

/// Renders the monochrome Sovereign Prow vector menu bar template (`NavisIcons.menuBarTemplateImage()`)
/// composited with a discrete bottom-right status dot (`macos.tray.stable`).
///
/// Uses an `NSImage(size:flipped:drawingHandler:)` (`isTemplate = false`) so the vector template
/// dynamically adapts to Light/Dark macOS menu bar appearances at Retina resolution via `NSColor.labelColor`
/// while keeping the status indicator dot vibrant and un-washed-out.
@MainActor
enum StatusBarIconRenderer {
    private static var cachedImages: [MenuBarStatusIndicator: NSImage] = [:]

    static func image(for indicator: MenuBarStatusIndicator) -> NSImage {
        if let cached = cachedImages[indicator] {
            return cached
        }

        let size = NSSize(width: 18, height: 18)
        let baseTemplate = NavisIcons.menuBarTemplateImage()
            ?? fallbackSymbolTemplateImage()
        let dotColor = color(for: indicator)

        let composed = NSImage(size: size, flipped: false) { rect in
            guard let cgContext = NSGraphicsContext.current?.cgContext else {
                return false
            }

            // Outer transparency layer isolates the halo cutout from the macOS menu bar backdrop.
            cgContext.saveGState()
            cgContext.beginTransparencyLayer(auxiliaryInfo: nil)

            // 1. Draw the monochrome template tinted to the active menu bar appearance ink.
            if let baseTemplate {
                cgContext.saveGState()
                cgContext.beginTransparencyLayer(auxiliaryInfo: nil)
                baseTemplate.draw(
                    in: rect,
                    from: .zero,
                    operation: .sourceOver,
                    fraction: 1.0,
                    respectFlipped: true,
                    hints: [.interpolation: NSImageInterpolation.high.rawValue]
                )
                NSColor.labelColor.setFill()
                rect.fill(using: .sourceIn)
                cgContext.endTransparencyLayer()
                cgContext.restoreGState()
            }

            // 2. Carve a crisp 1pt clear halo ONLY out of the icon silhouette around the bottom-right dot.
            let dotDiameter: CGFloat = 5.5
            let dotRect = NSRect(
                x: rect.maxX - dotDiameter - 0.5,
                y: rect.minY + 0.5,
                width: dotDiameter,
                height: dotDiameter
            )
            let haloRect = dotRect.insetBy(dx: -1.0, dy: -1.0)

            cgContext.saveGState()
            cgContext.setBlendMode(.clear)
            NSBezierPath(ovalIn: haloRect).fill()
            cgContext.restoreGState()

            // 3. Draw vibrant semantic indicator dot.
            cgContext.saveGState()
            dotColor.setFill()
            NSBezierPath(ovalIn: dotRect).fill()
            cgContext.restoreGState()

            cgContext.endTransparencyLayer()
            cgContext.restoreGState()

            return true
        }
        composed.isTemplate = false
        composed.accessibilityDescription = accessibilityDescription(for: indicator)

        cachedImages[indicator] = composed
        return composed
    }

    private static func color(for indicator: MenuBarStatusIndicator) -> NSColor {
        switch indicator {
        case .onlineIdle:
            return .systemGreen
        case .running:
            return .systemBlue
        case .attention:
            return .systemOrange
        case .offline:
            return .systemRed
        }
    }

    private static func accessibilityDescription(for indicator: MenuBarStatusIndicator) -> String {
        switch indicator {
        case .onlineIdle:
            return "Navis: Daemon online and ready"
        case .running:
            return "Navis: Session running"
        case .attention:
            return "Navis: Starting or awaiting approval"
        case .offline:
            return "Navis: Daemon offline"
        }
    }

    private static func fallbackSymbolTemplateImage() -> NSImage? {
        let config = NSImage.SymbolConfiguration(pointSize: 15, weight: .regular)
        let image = NSImage(systemSymbolName: "helm", accessibilityDescription: "Navis")?
            .withSymbolConfiguration(config)
        image?.isTemplate = true
        return image
    }
}
