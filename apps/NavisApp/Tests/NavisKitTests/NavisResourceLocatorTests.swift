import Foundation
import NavisKit
import Testing

@Suite("NavisResourceLocator Crash-Proof Tests")
struct NavisResourceLocatorTests {
    private func makeTempDir(prefix: String) throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("\(prefix)-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    @Test("Never evaluates Bundle.module fallback inside a .app bundle when resource bundle is missing")
    func appBundleMissingResourceBundleReturnsNilWithoutEvaluatingFallback() throws {
        let tmp = try makeTempDir(prefix: "navis-res-app-missing")
        defer { try? FileManager.default.removeItem(at: tmp) }

        let appBundleURL = tmp.appendingPathComponent("Navis.app", isDirectory: true)
        let resourcesURL = appBundleURL.appendingPathComponent("Contents/Resources", isDirectory: true)
        try FileManager.default.createDirectory(at: resourcesURL, withIntermediateDirectories: true)

        var fallbackEvaluated = false
        let resolved = NavisResourceLocator.resourceURL(
            name: "MenuBarIconTemplate",
            ext: "pdf",
            mainBundle: nil,
            mainBundleURL: appBundleURL,
            mainResourceURL: resourcesURL,
            fallbackModuleBundle: {
                fallbackEvaluated = true
                return nil
            }
        )

        #expect(resolved == nil)
        #expect(fallbackEvaluated == false)
    }

    @Test("Resolves embedded .app resource bundle assets and returns nil without fallback when an asset is absent")
    func appBundleEmbeddedResourceBundleResolvesAndDegradesSafely() throws {
        let tmp = try makeTempDir(prefix: "navis-res-app-embedded")
        defer { try? FileManager.default.removeItem(at: tmp) }

        let appBundleURL = tmp.appendingPathComponent("Navis.app", isDirectory: true)
        let resourcesURL = appBundleURL.appendingPathComponent("Contents/Resources", isDirectory: true)
        let embeddedBundle = resourcesURL.appendingPathComponent("NavisApp_NavisApp.bundle", isDirectory: true)
        let iconsDir = embeddedBundle.appendingPathComponent("Icons", isDirectory: true)
        try FileManager.default.createDirectory(at: iconsDir, withIntermediateDirectories: true)

        let iconFile = iconsDir.appendingPathComponent("MenuBarIconTemplate.pdf")
        try Data("%PDF-1.4\n".utf8).write(to: iconFile)

        var fallbackEvaluated = false
        let found = NavisResourceLocator.resourceURL(
            name: "MenuBarIconTemplate",
            ext: "pdf",
            mainBundle: nil,
            mainBundleURL: appBundleURL,
            mainResourceURL: resourcesURL,
            fallbackModuleBundle: {
                fallbackEvaluated = true
                return nil
            }
        )
        #expect(found?.standardizedFileURL == iconFile.standardizedFileURL)
        #expect(fallbackEvaluated == false)

        // Missing asset in an existing embedded resource bundle must ALSO return nil without touching Bundle.module.
        let missing = NavisResourceLocator.resourceURL(
            name: "NonExistentAsset",
            ext: "png",
            mainBundle: nil,
            mainBundleURL: appBundleURL,
            mainResourceURL: resourcesURL,
            fallbackModuleBundle: {
                fallbackEvaluated = true
                return nil
            }
        )
        #expect(missing == nil)
        #expect(fallbackEvaluated == false)
    }

    @Test("Unbundled swift run layout uses adjacent resource bundle and skips fallback when bundle exists")
    func unbundledAdjacentResourceBundleDoesNotInvokeFallbackOnMissingAsset() throws {
        let tmp = try makeTempDir(prefix: "navis-res-unbundled")
        defer { try? FileManager.default.removeItem(at: tmp) }

        let buildDir = tmp.appendingPathComponent("debug", isDirectory: true)
        let adjacentBundle = buildDir.appendingPathComponent("NavisApp_NavisApp.bundle", isDirectory: true)
        try FileManager.default.createDirectory(at: adjacentBundle, withIntermediateDirectories: true)

        let brandMark = adjacentBundle.appendingPathComponent("NavisMarkTemplate.pdf")
        try Data("%PDF-1.4\n".utf8).write(to: brandMark)

        var fallbackEvaluated = false
        let found = NavisResourceLocator.resourceURL(
            name: "NavisMarkTemplate",
            ext: "pdf",
            mainBundle: nil,
            mainBundleURL: buildDir,
            mainResourceURL: nil,
            fallbackModuleBundle: {
                fallbackEvaluated = true
                return nil
            }
        )
        #expect(found?.standardizedFileURL == brandMark.standardizedFileURL)
        #expect(fallbackEvaluated == false)

        let missing = NavisResourceLocator.resourceURL(
            name: "MissingIcon",
            ext: "pdf",
            mainBundle: nil,
            mainBundleURL: buildDir,
            mainResourceURL: nil,
            fallbackModuleBundle: {
                fallbackEvaluated = true
                return nil
            }
        )
        #expect(missing == nil)
        #expect(fallbackEvaluated == false)
    }

    @Test("Unbundled layout without any embedded or adjacent bundle evaluates fallback cleanly")
    func unbundledWithoutDedicatedBundleUsesFallback() throws {
        let tmp = try makeTempDir(prefix: "navis-res-fallback")
        defer { try? FileManager.default.removeItem(at: tmp) }

        let runDir = tmp.appendingPathComponent("runner", isDirectory: true)
        let fallbackDir = tmp.appendingPathComponent("Fallback.bundle", isDirectory: true)
        try FileManager.default.createDirectory(at: runDir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: fallbackDir, withIntermediateDirectories: true)

        let asset = fallbackDir.appendingPathComponent("AppIconPreview.png")
        try Data([0x89, 0x50, 0x4E, 0x47]).write(to: asset)

        var fallbackEvaluated = false
        let found = NavisResourceLocator.resourceURL(
            name: "AppIconPreview",
            ext: "png",
            mainBundle: nil,
            mainBundleURL: runDir,
            mainResourceURL: nil,
            fallbackModuleBundle: {
                fallbackEvaluated = true
                return Bundle(url: fallbackDir)
            }
        )

        #expect(fallbackEvaluated == true)
        #expect(found?.standardizedFileURL == asset.standardizedFileURL)
    }
}
