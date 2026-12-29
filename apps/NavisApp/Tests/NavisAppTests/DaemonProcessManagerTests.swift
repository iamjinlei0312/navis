import Foundation
import NavisKit
import Testing

private final class DaemonStubURLProtocol: URLProtocol, @unchecked Sendable {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var _handler: (@Sendable (URLRequest) throws -> (HTTPURLResponse, Data))?

    static func setHandler(_ handler: (@Sendable (URLRequest) throws -> (HTTPURLResponse, Data))?) {
        lock.lock()
        _handler = handler
        lock.unlock()
    }

    private static func currentHandler() -> (@Sendable (URLRequest) throws -> (HTTPURLResponse, Data))? {
        lock.lock()
        defer { lock.unlock() }
        return _handler
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.currentHandler() else {
            client?.urlProtocol(self, didFailWithError: URLError(.unknown))
            return
        }
        do {
            let (response, data) = try handler(request)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            if !data.isEmpty {
                client?.urlProtocol(self, didLoad: data)
            }
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

@Suite("DaemonProcessManager Tests", .serialized)
struct DaemonProcessManagerTests {
    private func makeStubSession() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [DaemonStubURLProtocol.self]
        return URLSession(configuration: config)
    }

    @Test("Reads valid daemon.json from NAVIS_HOME")
    func readsDaemonInfo() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("navis-daemon-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let info = DaemonInfo(
            pid: 99999,
            host: "::1",
            port: 4721,
            token: "secret-token-abc",
            startedAt: "2026-12-29T03:00:00Z",
            version: "0.1.0"
        )
        let data = try JSONEncoder().encode(info)
        try data.write(to: tmpDir.appendingPathComponent("daemon.json"))

        let manager = DaemonProcessManager(navisHomeURL: tmpDir, environment: [:])
        let read = await manager.readDaemonInfo()
        #expect(read == info)
        #expect(read?.baseURL.absoluteString == "http://[::1]:4721")
    }

    @Test("Resolves launch command in priority order: NAVIS_DAEMON_BIN -> Bundle -> Repo dev entry")
    func launchResolutionOrder() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("navis-resolve-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        // Create fake executable for NAVIS_DAEMON_BIN
        let envBin = tmpDir.appendingPathComponent("custom-navisd")
        try "#!/bin/sh\nexit 0\n".write(to: envBin, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: envBin.path)

        // Create fake bundled executable
        let bundleRes = tmpDir.appendingPathComponent("Resources", isDirectory: true)
        try FileManager.default.createDirectory(at: bundleRes, withIntermediateDirectories: true)
        let bundledBin = bundleRes.appendingPathComponent("navisd")
        try "#!/bin/sh\nexit 0\n".write(to: bundledBin, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: bundledBin.path)

        // Create fake dev entry packages/daemon/dist/index.js
        let devRoot = tmpDir.appendingPathComponent("repo", isDirectory: true)
        let devDist = devRoot.appendingPathComponent("packages/daemon/dist", isDirectory: true)
        try FileManager.default.createDirectory(at: devDist, withIntermediateDirectories: true)
        let devEntry = devDist.appendingPathComponent("index.js")
        try "console.log('navisd');\n".write(to: devEntry, atomically: true, encoding: .utf8)

        // 1. NAVIS_DAEMON_BIN wins over bundle & dev
        let mgr1 = DaemonProcessManager(
            navisHomeURL: tmpDir,
            environment: ["NAVIS_DAEMON_BIN": envBin.path],
            bundleResourceURL: bundleRes,
            devRepoRootURL: devRoot
        )
        let cmd1 = try await mgr1.resolveLaunchCommand()
        #expect(cmd1.executableURL.path == envBin.path)

        // 2. Bundle resource wins over dev when NAVIS_DAEMON_BIN unset
        let mgr2 = DaemonProcessManager(
            navisHomeURL: tmpDir,
            environment: [:],
            bundleResourceURL: bundleRes,
            devRepoRootURL: devRoot
        )
        let cmd2 = try await mgr2.resolveLaunchCommand()
        #expect(cmd2.executableURL.path == bundledBin.path)

        // 3. Repo dev entry via node when neither env nor bundle exists
        let emptyBundle = tmpDir.appendingPathComponent("EmptyResources", isDirectory: true)
        let mgr3 = DaemonProcessManager(
            navisHomeURL: tmpDir,
            environment: ProcessInfo.processInfo.environment.filter { $0.key != "NAVIS_DAEMON_BIN" },
            bundleResourceURL: emptyBundle,
            devRepoRootURL: devRoot
        )
        let cmd3 = try await mgr3.resolveLaunchCommand()
        #expect(cmd3.arguments.last == devEntry.path)
        if cmd3.executableURL.path == "/usr/bin/env" {
            #expect(cmd3.arguments == ["node", devEntry.path])
        } else {
            #expect(cmd3.arguments == [devEntry.path])
        }
        #expect(cmd3.workingDirectory?.path == devRoot.path)
    }

    @Test("Checks .js suffix before executable bit and resolves Resources/navisd/index.js when navisd is a directory")
    func jsResolutionBeforeExecutableBitAndBundledDirectory() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("navis-js-resolve-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let fakeNode = tmpDir.appendingPathComponent("fake-node")
        try "#!/bin/sh\nexit 0\n".write(to: fakeNode, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: fakeNode.path)

        // Executable .js file in NAVIS_DAEMON_BIN must still route through NODE_BIN
        let execJS = tmpDir.appendingPathComponent("daemon.js")
        try "#!/usr/bin/env node\nconsole.log('hi');\n".write(to: execJS, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: execJS.path)

        let mgr1 = DaemonProcessManager(
            navisHomeURL: tmpDir,
            environment: ["NAVIS_DAEMON_BIN": execJS.path, "NODE_BIN": fakeNode.path],
            bundleResourceURL: nil,
            devRepoRootURL: nil
        )
        let cmd1 = try await mgr1.resolveLaunchCommand()
        #expect(cmd1.executableURL.path == fakeNode.path)
        #expect(cmd1.arguments == [execJS.path])

        // Bundled Resources/navisd/ directory with index.js must NOT treat the directory as an executable binary
        let bundleRes = tmpDir.appendingPathComponent("Resources", isDirectory: true)
        let navisdDir = bundleRes.appendingPathComponent("navisd", isDirectory: true)
        try FileManager.default.createDirectory(at: navisdDir, withIntermediateDirectories: true)
        let bundledJS = navisdDir.appendingPathComponent("index.js")
        try "#!/usr/bin/env node\n".write(to: bundledJS, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: bundledJS.path)

        let mgr2 = DaemonProcessManager(
            navisHomeURL: tmpDir,
            environment: ["NODE_BIN": fakeNode.path],
            bundleResourceURL: bundleRes,
            devRepoRootURL: nil
        )
        let cmd2 = try await mgr2.resolveLaunchCommand()
        #expect(cmd2.executableURL.path == fakeNode.path)
        #expect(cmd2.arguments == [bundledJS.path])
        #expect(cmd2.workingDirectory?.path == navisdDir.path)
    }

    @Test("inferDevRepoRoot ignores unrelated pnpm-workspace.yaml and requires packages/daemon")
    func inferDevRepoRootTightDetection() throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("navis-root-detect-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        // Unrelated pnpm workspace without packages/daemon must return nil
        let unrelated = tmpDir.appendingPathComponent("other-repo", isDirectory: true)
        let nested = unrelated.appendingPathComponent("apps/demo", isDirectory: true)
        try FileManager.default.createDirectory(at: nested, withIntermediateDirectories: true)
        try "packages:\n  - apps/*\n".write(
            to: unrelated.appendingPathComponent("pnpm-workspace.yaml"),
            atomically: true,
            encoding: .utf8
        )
        #expect(DaemonProcessManager.inferDevRepoRoot(startingAt: nested) == nil)

        // Matching navis repo with packages/daemon/package.json succeeds
        let navisRepo = tmpDir.appendingPathComponent("navis-repo", isDirectory: true)
        let daemonDir = navisRepo.appendingPathComponent("packages/daemon", isDirectory: true)
        let appSubdir = navisRepo.appendingPathComponent("apps/NavisApp", isDirectory: true)
        try FileManager.default.createDirectory(at: daemonDir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: appSubdir, withIntermediateDirectories: true)
        try #"{"name":"@navis/daemon"}"#.write(
            to: daemonDir.appendingPathComponent("package.json"),
            atomically: true,
            encoding: .utf8
        )
        #expect(DaemonProcessManager.inferDevRepoRoot(startingAt: appSubdir)?.standardizedFileURL == navisRepo.standardizedFileURL)
    }

    @Test("probeHealth verifies matching pid and port against daemon.json (#13-10)")
    func probeHealthVerifiesPidAndPort() async {
        let session = makeStubSession()
        defer { session.invalidateAndCancel() }
        let manager = DaemonProcessManager(
            navisHomeURL: FileManager.default.temporaryDirectory,
            session: session,
            environment: [:]
        )

        DaemonStubURLProtocol.setHandler { req in
            let body = #"{"ok":true,"version":"0.1.0","pid":555,"port":4721,"activeSessions":0,"mcpSummary":{"total":0,"connected":0,"errored":0}}"#
            return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(body.utf8))
        }
        defer { DaemonStubURLProtocol.setHandler(nil) }

        let matching = DaemonInfo(pid: 555, host: "::1", port: 4721, token: "t", startedAt: "now", version: "0.1.0")
        let wrongPid = DaemonInfo(pid: 999, host: "127.0.0.1", port: 4721, token: "t", startedAt: "now", version: "0.1.0")
        let wrongPort = DaemonInfo(pid: 555, host: "127.0.0.1", port: 4722, token: "t", startedAt: "now", version: "0.1.0")

        #expect(await manager.probeHealth(for: matching)?.pid == 555)
        #expect(await manager.probeHealth(for: wrongPid) == nil)
        #expect(await manager.probeHealth(for: wrongPort) == nil)
    }

    @Test("ensureDaemonRunning deduplicates concurrent spawns and fails fast on premature exit (#13-10)")
    func ensureDaemonRunningDeduplicatesAndFailsFast() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("navis-ensure-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        // 1. Premature exit fails fast without waiting out a 5s timeout
        let crashScript = tmpDir.appendingPathComponent("crash-navisd.sh")
        try "#!/bin/sh\nexit 2\n".write(to: crashScript, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: crashScript.path)

        let crashSession = makeStubSession()
        defer { crashSession.invalidateAndCancel() }
        DaemonStubURLProtocol.setHandler { _ in throw URLError(.cannotConnectToHost) }
        defer { DaemonStubURLProtocol.setHandler(nil) }

        let crashMgr = DaemonProcessManager(
            navisHomeURL: tmpDir,
            session: crashSession,
            environment: ["NAVIS_DAEMON_BIN": crashScript.path],
            bundleResourceURL: nil,
            devRepoRootURL: nil,
            healthTimeout: 5.0,
            pollIntervalNanoseconds: 50_000_000
        )

        let started = Date()
        do {
            _ = try await crashMgr.ensureDaemonRunning()
            Issue.record("Expected DaemonLaunchError.launchFailed")
        } catch let error as DaemonLaunchError {
            if case .launchFailed = error {
                #expect(Date().timeIntervalSince(started) < 2.5)
            } else {
                Issue.record("Expected launchFailed, got \(error)")
            }
        }

        // 2. Concurrent ensureDaemonRunning calls spawn only once
        let countFile = tmpDir.appendingPathComponent("spawn-count.txt")
        let goodScript = tmpDir.appendingPathComponent("good-navisd.sh")
        let scriptBody = """
        #!/bin/sh
        echo 1 >> "\(countFile.path)"
        sleep 0.15
        printf '{"pid":%d,"host":"127.0.0.1","port":4799,"token":"tok-dedup","startedAt":"2026-12-29T00:00:00Z","version":"0.1.0"}' "$$" > "$NAVIS_HOME/daemon.json"
        exec sleep 30
        """
        try scriptBody.write(to: goodScript, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: goodScript.path)

        let daemonJSONURL = tmpDir.appendingPathComponent("daemon.json")
        DaemonStubURLProtocol.setHandler { req in
            guard let data = try? Data(contentsOf: daemonJSONURL),
                  let info = try? JSONDecoder().decode(DaemonInfo.self, from: data)
            else {
                throw URLError(.cannotConnectToHost)
            }
            let body = #"{"ok":true,"version":"0.1.0","pid":\#(info.pid),"port":\#(info.port),"activeSessions":0,"mcpSummary":{"total":0,"connected":0,"errored":0}}"#
            return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(body.utf8))
        }

        let dedupSession = makeStubSession()
        defer { dedupSession.invalidateAndCancel() }
        let dedupMgr = DaemonProcessManager(
            navisHomeURL: tmpDir,
            session: dedupSession,
            environment: ["NAVIS_DAEMON_BIN": goodScript.path],
            bundleResourceURL: nil,
            devRepoRootURL: nil,
            healthTimeout: 5.0,
            pollIntervalNanoseconds: 50_000_000
        )
        defer { Task { await dedupMgr.stopSpawnedDaemonIfRunning() } }

        async let first = dedupMgr.ensureDaemonRunning()
        async let second = dedupMgr.ensureDaemonRunning()
        async let third = dedupMgr.ensureDaemonRunning()
        let results = try await (first, second, third)

        #expect(results.0.0.token == "tok-dedup")
        #expect(results.1.0.pid == results.0.0.pid)
        #expect(results.2.0.pid == results.0.0.pid)

        let spawnLines = try String(contentsOf: countFile, encoding: .utf8)
            .split(whereSeparator: \.isNewline)
        #expect(spawnLines.count == 1)

        await dedupMgr.stopSpawnedDaemonIfRunning()
    }

    @Test("Falls back to /usr/bin/env node <script> when no node binary is found")
    func envNodeFallbackIncludesNodeArgument() async {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("navis-node-fallback-\(UUID().uuidString)", isDirectory: true)
        let manager = DaemonProcessManager(
            navisHomeURL: tmpDir,
            environment: ["PATH": "/nonexistent-dir-1:/nonexistent-dir-2"]
        )
        let cmd = await manager.resolveNodeCommand(
            scriptPath: "/tmp/navis/packages/daemon/dist/index.js",
            workingDirectory: URL(fileURLWithPath: "/tmp/navis"),
            searchCommonPaths: false
        )
        #expect(cmd.executableURL.path == "/usr/bin/env")
        #expect(cmd.arguments == ["node", "/tmp/navis/packages/daemon/dist/index.js"])
        #expect(cmd.workingDirectory?.path == "/tmp/navis")
    }

    @Test("Parses Node semver strings and compares versions numerically")
    func parseNodeVersionSemver() {
        let v26_13 = DaemonProcessManager.parseNodeVersion("v26.13.0\n")
        let v26_2 = DaemonProcessManager.parseNodeVersion("v26.2.0")
        let v26_rc = DaemonProcessManager.parseNodeVersion("26.0.0-nightly.1")
        let v22 = DaemonProcessManager.parseNodeVersion("v22.14.3")

        #expect(v26_13 == NodeVersion(major: 26, minor: 13, patch: 0))
        #expect(v26_2 == NodeVersion(major: 26, minor: 2, patch: 0))
        #expect(v26_rc == NodeVersion(major: 26, minor: 0, patch: 0))
        #expect(v22 == NodeVersion(major: 22, minor: 14, patch: 3))
        #expect(v26_2! < v26_13!)
        #expect(v22! < v26_rc!)
        #expect(DaemonProcessManager.parseNodeVersion("not-a-version") == nil)
        #expect(DaemonProcessManager.parseNodeVersion("") == nil)
    }

    @Test("Resolves Node for Finder cold starts across nvm (highest semver), fnm, volta, and mise")
    func resolveNodeCommandVersionManagers() async throws {
        let tmpHome = FileManager.default.temporaryDirectory
            .appendingPathComponent("navis-home-node-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpHome, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpHome) }

        func makeFakeNode(relativePath: String) throws -> URL {
            let url = tmpHome.appendingPathComponent(relativePath)
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try "#!/bin/sh\necho v26.13.0\n".write(to: url, atomically: true, encoding: .utf8)
            try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: url.path)
            return url
        }

        // 1. mise shims found when nothing higher in priority exists
        let miseNode = try makeFakeNode(relativePath: ".local/share/mise/shims/node")
        let mgrMise = DaemonProcessManager(navisHomeURL: tmpHome, environment: ["HOME": tmpHome.path, "PATH": ""])
        let cmdMise = await mgrMise.resolveNodeCommand(scriptPath: "/tmp/index.js")
        #expect(cmdMise.executableURL.path == miseNode.path)

        // 2. volta takes priority over mise
        let voltaNode = try makeFakeNode(relativePath: ".volta/bin/node")
        let cmdVolta = await mgrMise.resolveNodeCommand(scriptPath: "/tmp/index.js")
        #expect(cmdVolta.executableURL.path == voltaNode.path)

        // 3. fnm default alias takes priority over volta
        let fnmNode = try makeFakeNode(relativePath: ".fnm/aliases/default/bin/node")
        let cmdFnm = await mgrMise.resolveNodeCommand(scriptPath: "/tmp/index.js")
        #expect(cmdFnm.executableURL.path == fnmNode.path)

        // 4. nvm picks highest numeric semver (v26.13.0 > v26.2.0 > v22.14.0) over fnm
        _ = try makeFakeNode(relativePath: ".nvm/versions/node/v22.14.0/bin/node")
        _ = try makeFakeNode(relativePath: ".nvm/versions/node/v26.2.0/bin/node")
        let nvmHighest = try makeFakeNode(relativePath: ".nvm/versions/node/v26.13.0/bin/node")
        let cmdNvm = await mgrMise.resolveNodeCommand(scriptPath: "/tmp/index.js")
        #expect(cmdNvm.executableURL.resolvingSymlinksInPath().path == nvmHighest.resolvingSymlinksInPath().path)
    }

    @Test("Validates node -v >= 26 before spawning and enforces 0700/0600 permissions on daemon log")
    func validatesNodeVersionAndHardensLogPermissions() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("navis-node-ver-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let oldNode = tmpDir.appendingPathComponent("node-v22")
        try "#!/bin/sh\nif [ \"$1\" = \"-v\" ]; then echo v22.12.0; exit 0; fi\nexit 0\n".write(
            to: oldNode, atomically: true, encoding: .utf8
        )
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: oldNode.path)

        let newNode = tmpDir.appendingPathComponent("node-v26")
        try "#!/bin/sh\nif [ \"$1\" = \"-v\" ]; then echo v26.13.0; exit 0; fi\nexit 0\n".write(
            to: newNode, atomically: true, encoding: .utf8
        )
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: newNode.path)

        let entryJS = tmpDir.appendingPathComponent("index.js")
        try "console.log('daemon');\n".write(to: entryJS, atomically: true, encoding: .utf8)

        let stubSession = makeStubSession()
        defer { stubSession.invalidateAndCancel() }
        DaemonStubURLProtocol.setHandler { _ in throw URLError(.cannotConnectToHost) }
        defer { DaemonStubURLProtocol.setHandler(nil) }

        // 1. Node 22 fails fast with actionable unsupportedNodeVersion error before spawning
        let oldMgr = DaemonProcessManager(
            navisHomeURL: tmpDir,
            session: stubSession,
            environment: ["NAVIS_DAEMON_BIN": entryJS.path, "NODE_BIN": oldNode.path],
            bundleResourceURL: nil,
            devRepoRootURL: nil,
            healthTimeout: 2.0,
            pollIntervalNanoseconds: 50_000_000
        )
        do {
            _ = try await oldMgr.ensureDaemonRunning()
            Issue.record("Expected DaemonLaunchError.unsupportedNodeVersion for Node 22")
        } catch let error as DaemonLaunchError {
            if case .unsupportedNodeVersion(let found, let minimumMajor, let execPath) = error {
                #expect(found == "v22.12.0")
                #expect(minimumMajor == 26)
                #expect(execPath == oldNode.path)
                #expect(error.localizedDescription.contains("Node.js >= 26"))
            } else {
                Issue.record("Expected unsupportedNodeVersion, got \(error)")
            }
        }

        // 2. Node 26 passes version validation cleanly
        let newMgr = DaemonProcessManager(
            navisHomeURL: tmpDir,
            session: stubSession,
            environment: ["NAVIS_DAEMON_BIN": entryJS.path, "NODE_BIN": newNode.path],
            bundleResourceURL: nil,
            devRepoRootURL: nil
        )
        let cmd26 = try await newMgr.resolveLaunchCommand()
        let parsed = try await newMgr.validateNodeVersion(for: cmd26)
        #expect(parsed == NodeVersion(major: 26, minor: 13, patch: 0))

        // 3. Spawning daemon creates logs/ (0700) and logs/navisd.log (0600)
        let logHome = tmpDir.appendingPathComponent("home-perms", isDirectory: true)
        let quickExit = tmpDir.appendingPathComponent("quick-exit.sh")
        try "#!/bin/sh\nexit 1\n".write(to: quickExit, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: quickExit.path)

        let permMgr = DaemonProcessManager(
            navisHomeURL: logHome,
            session: stubSession,
            environment: ["NAVIS_DAEMON_BIN": quickExit.path],
            bundleResourceURL: nil,
            devRepoRootURL: nil,
            healthTimeout: 1.0,
            pollIntervalNanoseconds: 25_000_000
        )
        _ = try? await permMgr.ensureDaemonRunning()

        let logDir = logHome.appendingPathComponent("logs", isDirectory: true)
        let logFile = logDir.appendingPathComponent("navisd.log")
        let dirAttrs = try FileManager.default.attributesOfItem(atPath: logDir.path)
        let fileAttrs = try FileManager.default.attributesOfItem(atPath: logFile.path)
        let dirPerms = (dirAttrs[.posixPermissions] as? NSNumber)?.intValue ?? 0
        let filePerms = (fileAttrs[.posixPermissions] as? NSNumber)?.intValue ?? 0
        #expect((dirPerms & 0o777) == 0o700)
        #expect((filePerms & 0o777) == 0o600)
    }

    @Test("Creates hardened 0700/0600 daemon log at $NAVIS_HOME/logs/navisd.log and captures stdout/stderr")
    func daemonLogFilePathAndCapture() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("navis-log-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let script = tmpDir.appendingPathComponent("log-navisd.sh")
        let body = """
        #!/bin/sh
        trap 'rm -f "$NAVIS_HOME/daemon.json"; exit 0' TERM INT
        echo "navisd-stdout-ready"
        echo "navisd-stderr-line" >&2
        printf '{"pid":%d,"host":"127.0.0.1","port":4785,"token":"tok-log","startedAt":"2026-12-29T00:00:00Z","version":"0.1.0"}' "$$" > "$NAVIS_HOME/daemon.json"
        while true; do sleep 0.1; done
        """
        try body.write(to: script, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: script.path)

        let daemonJSONURL = tmpDir.appendingPathComponent("daemon.json")
        let session = makeStubSession()
        defer { session.invalidateAndCancel() }
        DaemonStubURLProtocol.setHandler { req in
            guard let data = try? Data(contentsOf: daemonJSONURL),
                  let info = try? JSONDecoder().decode(DaemonInfo.self, from: data)
            else {
                throw URLError(.cannotConnectToHost)
            }
            let json = #"{"ok":true,"version":"0.1.0","pid":\#(info.pid),"port":\#(info.port),"activeSessions":0,"mcpSummary":{"total":0,"connected":0,"errored":0}}"#
            return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(json.utf8))
        }
        defer { DaemonStubURLProtocol.setHandler(nil) }

        let manager = DaemonProcessManager(
            navisHomeURL: tmpDir,
            session: session,
            environment: ["NAVIS_DAEMON_BIN": script.path],
            bundleResourceURL: nil,
            devRepoRootURL: nil,
            healthTimeout: 5.0,
            pollIntervalNanoseconds: 50_000_000
        )

        let ensuredURL = try await manager.ensureDaemonLogFileExists()
        #expect(ensuredURL.path == tmpDir.appendingPathComponent("logs/navisd.log").path)
        #expect(FileManager.default.fileExists(atPath: ensuredURL.path))

        let dirAttrs = try FileManager.default.attributesOfItem(atPath: ensuredURL.deletingLastPathComponent().path)
        let fileAttrs = try FileManager.default.attributesOfItem(atPath: ensuredURL.path)
        #expect(((dirAttrs[.posixPermissions] as? NSNumber)?.intValue ?? 0) & 0o777 == 0o700)
        #expect(((fileAttrs[.posixPermissions] as? NSNumber)?.intValue ?? 0) & 0o777 == 0o600)

        _ = try await manager.ensureDaemonRunning()
        try await manager.stopDaemon(timeout: 3.0)

        let logText = try String(contentsOf: ensuredURL, encoding: .utf8)
        #expect(logText.contains("navisd-stdout-ready"))
        #expect(logText.contains("navisd-stderr-line"))
    }

    @Test("stopDaemon terminates both spawned and externally discovered verified daemons, ignoring unverified PIDs")
    func stopDaemonHandlesSpawnedExternalAndUnverifiedPids() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("navis-stop-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        // Spawn an "external" fake navisd process outside DaemonProcessManager
        let externalScript = tmpDir.appendingPathComponent("external-navisd.sh")
        let scriptBody = """
        #!/bin/sh
        trap 'rm -f "$NAVIS_HOME/daemon.json"; exit 0' TERM INT
        printf '{"pid":%d,"host":"127.0.0.1","port":4786,"token":"tok-ext","startedAt":"2026-12-29T00:00:00Z","version":"0.1.0"}' "$$" > "$NAVIS_HOME/daemon.json"
        while true; do sleep 0.1; done
        """
        try scriptBody.write(to: externalScript, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: externalScript.path)

        let extProc = Process()
        extProc.executableURL = externalScript
        extProc.environment = ["NAVIS_HOME": tmpDir.path]
        extProc.standardOutput = FileHandle.nullDevice
        extProc.standardError = FileHandle.nullDevice
        try extProc.run()
        defer { if extProc.isRunning { extProc.terminate() } }

        let daemonJSONURL = tmpDir.appendingPathComponent("daemon.json")
        for _ in 0..<40 where !FileManager.default.fileExists(atPath: daemonJSONURL.path) {
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        #expect(FileManager.default.fileExists(atPath: daemonJSONURL.path))

        let session = makeStubSession()
        defer { session.invalidateAndCancel() }

        // 1. When /health verification fails (mismatched/offline), stopDaemon MUST NOT kill the PID
        DaemonStubURLProtocol.setHandler { _ in throw URLError(.cannotConnectToHost) }
        defer { DaemonStubURLProtocol.setHandler(nil) }

        let manager = DaemonProcessManager(
            navisHomeURL: tmpDir,
            session: session,
            environment: [:],
            bundleResourceURL: nil,
            devRepoRootURL: nil
        )

        #expect(await manager.probeCurrentDaemon() == nil)
        try await manager.stopDaemon(timeout: 2.0)
        #expect(extProc.isRunning == true)

        // 2. When /health verifies matching pid & port, stopDaemon sends SIGTERM and waits for clean exit
        DaemonStubURLProtocol.setHandler { req in
            guard let data = try? Data(contentsOf: daemonJSONURL),
                  let info = try? JSONDecoder().decode(DaemonInfo.self, from: data)
            else {
                throw URLError(.cannotConnectToHost)
            }
            let json = #"{"ok":true,"version":"0.1.0","pid":\#(info.pid),"port":\#(info.port),"activeSessions":0,"mcpSummary":{"total":0,"connected":0,"errored":0}}"#
            return (HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, Data(json.utf8))
        }

        let probed = await manager.probeCurrentDaemon()
        #expect(probed?.0.pid == Int(extProc.processIdentifier))
        #expect(await manager.didSpawnCurrentDaemon == false)

        try await manager.stopDaemon(timeout: 3.0)
        #expect(extProc.isRunning == false)
        #expect(await manager.probeCurrentDaemon() == nil)
    }
}
