import Foundation

/// Crash-proof resource locator for `NavisApp` that NEVER invokes SwiftPM's `Bundle.module`
/// (which calls `Swift.fatalError` if the bundle is missing) when running inside a `.app` bundle
/// or when an embedded/adjacent resource bundle was already found.
public enum NavisResourceLocator {
    public static let defaultResourceBundleName = "NavisApp_NavisApp.bundle"

    /// Resolves a resource file across:
    /// 1. `<mainResourceURL>/<resourceBundleName>` (bundled `Navis.app/Contents/Resources/NavisApp_NavisApp.bundle`)
    /// 2. `<mainBundleURL>/<resourceBundleName>` (`swift run` build output directory)
    /// 3. `mainBundle` (direct app Resources fallback)
    /// 4. `fallbackModuleBundle` (ONLY when NOT running from a `.app` bundle AND no embedded/adjacent
    ///    resource bundle was found — e.g. Xcode Previews / unbundled dev layouts).
    public static func resourceURL(
        name: String,
        ext: String,
        subdirectories: [String] = ["Icons"],
        resourceBundleName: String = defaultResourceBundleName,
        mainBundle: Bundle? = .main,
        mainBundleURL: URL? = nil,
        mainResourceURL: URL? = nil,
        fallbackModuleBundle: (() -> Bundle?)? = nil
    ) -> URL? {
        let resolvedBundleURL = mainBundleURL ?? mainBundle?.bundleURL
        let resolvedResourceURL = mainResourceURL ?? (mainBundleURL == nil ? mainBundle?.resourceURL : nil)

        var directCandidates: [Bundle] = []
        var foundDedicatedResourceBundle = false

        if let resourcesURL = resolvedResourceURL {
            let embeddedBundleURL = resourcesURL.appendingPathComponent(resourceBundleName, isDirectory: true)
            if let bundle = Bundle(url: embeddedBundleURL) {
                foundDedicatedResourceBundle = true
                directCandidates.append(bundle)
            }
        }

        if let bundleURL = resolvedBundleURL {
            let adjacentBundleURL = bundleURL.appendingPathComponent(resourceBundleName, isDirectory: true)
            if let bundle = Bundle(url: adjacentBundleURL) {
                foundDedicatedResourceBundle = true
                if !directCandidates.contains(where: { $0.bundleURL.standardizedFileURL == bundle.bundleURL.standardizedFileURL }) {
                    directCandidates.append(bundle)
                }
            }
        }

        if let mainBundle,
           mainBundleURL == nil || mainBundle.bundleURL.standardizedFileURL == resolvedBundleURL?.standardizedFileURL
        {
            directCandidates.append(mainBundle)
        } else if let resourcesURL = resolvedResourceURL,
                  let resourceContainerBundle = Bundle(url: resourcesURL),
                  !directCandidates.contains(where: { $0.bundleURL.standardizedFileURL == resourceContainerBundle.bundleURL.standardizedFileURL })
        {
            directCandidates.append(resourceContainerBundle)
        }

        for bundle in directCandidates {
            if let url = lookup(name: name, ext: ext, subdirectories: subdirectories, in: bundle) {
                return url
            }
        }

        let isAppBundle = resolvedBundleURL?.pathExtension.caseInsensitiveCompare("app") == .orderedSame
        // CRITICAL: Never evaluate SwiftPM's generated `Bundle.module` in a `.app` bundle or after
        // a dedicated resource bundle was already inspected — return `nil` so callers degrade cleanly to SF Symbols.
        guard !isAppBundle, !foundDedicatedResourceBundle else {
            return nil
        }

        guard let moduleBundle = fallbackModuleBundle?() else {
            return nil
        }
        return lookup(name: name, ext: ext, subdirectories: subdirectories, in: moduleBundle)
    }

    public static func lookup(
        name: String,
        ext: String,
        subdirectories: [String] = ["Icons"],
        in bundle: Bundle
    ) -> URL? {
        if let url = bundle.url(forResource: name, withExtension: ext) {
            return url
        }
        for subdirectory in subdirectories where !subdirectory.isEmpty {
            if let url = bundle.url(forResource: name, withExtension: ext, subdirectory: subdirectory) {
                return url
            }
        }
        return nil
    }
}
