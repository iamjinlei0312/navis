import Darwin
import Foundation

/// Errors thrown by `DaemonProcessManager` during discovery, launch, or shutdown.
public enum DaemonLaunchError: Error, LocalizedError, Sendable {
    case daemonBinaryNotFound(searchedPaths: [String])
    case unsupportedNodeVersion(found: String, minimumMajor: Int, executablePath: String)
    case launchFailed(String)
    case healthCheckTimedOut(seconds: TimeInterval)
    case stopTimedOut(pid: Int, seconds: TimeInterval)

    public var errorDescription: String? {
        switch self {
        case .daemonBinaryNotFound(let paths):
            return "Could not locate navisd executable. Checked: \(paths.joined(separator: ", "))"
        case .unsupportedNodeVersion(let found, let minimumMajor, let executablePath):
            return "navisd requires Node.js >= \(minimumMajor), but found \(found) at \(executablePath). Please install Node.js \(minimumMajor)+ or set NODE_BIN."
        case .launchFailed(let message):
            return "Failed to start navisd: \(message)"
        case .healthCheckTimedOut(let seconds):
            return "Timed out waiting for navisd /health after \(Int(seconds))s."
        case .stopTimedOut(let pid, let seconds):
            return "Timed out waiting for navisd (pid \(pid)) to stop after \(Int(seconds))s."
        }
    }
}

/// Parsed semantic version for `node -v` validation and nvm directory ordering.
public struct NodeVersion: Sendable, Equatable, Comparable, CustomStringConvertible {
    public let major: Int
    public let minor: Int
    public let patch: Int

    public init(major: Int, minor: Int, patch: Int) {
        self.major = major
        self.minor = minor
        self.patch = patch
    }

    public static func < (lhs: NodeVersion, rhs: NodeVersion) -> Bool {
        if lhs.major != rhs.major { return lhs.major < rhs.major }
        if lhs.minor != rhs.minor { return lhs.minor < rhs.minor }
        return lhs.patch < rhs.patch
    }

    public var description: String {
        "v\(major).\(minor).\(patch)"
    }
}

/// Resolution result for how to launch `navisd`.
public struct DaemonLaunchCommand: Sendable, Equatable {
    public var executableURL: URL
    public var arguments: [String]
    public var workingDirectory: URL?

    public init(executableURL: URL, arguments: [String] = [], workingDirectory: URL? = nil) {
        self.executableURL = executableURL
        self.arguments = arguments
        self.workingDirectory = workingDirectory
    }
}

private final class LockedDataBox: @unchecked Sendable {
    private let lock = NSLock()
    private var value = Data()

    func set(_ data: Data) {
        lock.lock()
        value = data
        lock.unlock()
    }

    func get() -> Data {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
}

/// Discovers an already-running local `navisd` via `$NAVIS_HOME/daemon.json` and auto-launches it
/// if absent or stale, polling `GET /health` up to `healthTimeout` (default 15s for cold starts).
public actor DaemonProcessManager {
    public static let minimumNodeMajorVersion = 26
    public static let defaultHealthTimeout: TimeInterval = 15.0
    public static let defaultNodeProbeTimeout: TimeInterval = 3.0
    public static let defaultEarlyExitGraceTimeout: TimeInterval = 0.5

    public let navisHomeURL: URL
    private let session: URLSession
    private let environment: [String: String]
    private let bundleResourceURL: URL?
    private let devRepoRootURL: URL?
    private let healthTimeout: TimeInterval
    private let earlyExitGraceTimeout: TimeInterval
    private let pollIntervalNanoseconds: UInt64

    private var spawnedProcess: Process?
    private var currentDaemon: DaemonInfo?
    private var inFlightEnsureTask: Task<(DaemonInfo, HealthResponse), Error>?

    public init(
        navisHomeURL: URL? = nil,
        session: URLSession = .shared,
        environment: [String: String] = ProcessInfo.processInfo.environment,
        bundleResourceURL: URL? = Bundle.main.resourceURL,
        devRepoRootURL: URL? = nil,
        healthTimeout: TimeInterval = DaemonProcessManager.defaultHealthTimeout,
        earlyExitGraceTimeout: TimeInterval = DaemonProcessManager.defaultEarlyExitGraceTimeout,
        pollIntervalNanoseconds: UInt64 = 150_000_000
    ) {
        if let navisHomeURL {
            self.navisHomeURL = navisHomeURL
        } else if let envHome = environment["NAVIS_HOME"], !envHome.isEmpty {
            self.navisHomeURL = URL(fileURLWithPath: Self.expandTilde(envHome, environment: environment), isDirectory: true)
        } else {
            self.navisHomeURL = FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent(".navis", isDirectory: true)
        }
        self.session = session
        self.environment = environment
        self.bundleResourceURL = bundleResourceURL
        #if DEBUG
        self.devRepoRootURL = devRepoRootURL ?? Self.inferDevRepoRoot()
        #else
        self.devRepoRootURL = devRepoRootURL
        #endif
        self.healthTimeout = healthTimeout
        self.earlyExitGraceTimeout = max(0, earlyExitGraceTimeout)
        self.pollIntervalNanoseconds = pollIntervalNanoseconds
    }

    public var daemonInfoFileURL: URL {
        navisHomeURL.appendingPathComponent("daemon.json", isDirectory: false)
    }

    public var daemonLogsDirectoryURL: URL {
        navisHomeURL.appendingPathComponent("logs", isDirectory: true)
    }

    public var daemonLogFileURL: URL {
        daemonLogsDirectoryURL.appendingPathComponent("navisd.log", isDirectory: false)
    }

    /// Ensures `$NAVIS_HOME/logs/navisd.log` exists with hardened `0700` directory and atomic `0600` file permissions.
    @discardableResult
    public func ensureDaemonLogFileExists() throws -> URL {
        let handle = try openDaemonLogFileHandle()
        try? handle.close()
        return daemonLogFileURL
    }

    /// Atomically creates/opens `$NAVIS_HOME/logs/navisd.log` with `0o600` mode (`O_WRONLY|O_CREAT|O_APPEND|O_CLOEXEC`)
    /// so there is no TOCTOU permission window and the parent FD can be closed cleanly after spawning.
    private func openDaemonLogFileHandle() throws -> FileHandle {
        let fm = FileManager.default
        try fm.createDirectory(
            at: navisHomeURL,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        let logDir = daemonLogsDirectoryURL
        try fm.createDirectory(
            at: logDir,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: logDir.path)

        let logFileURL = daemonLogFileURL
        let fd = Darwin.open(
            logFileURL.path,
            O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC,
            mode_t(0o600)
        )
        guard fd >= 0 else {
            let err = errno
            throw DaemonLaunchError.launchFailed(
                "Could not open daemon log file \(logFileURL.path): \(String(cString: strerror(err)))"
            )
        }
        // Enforce 0600 even if the file pre-existed with looser permissions.
        _ = Darwin.fchmod(fd, mode_t(0o600))
        return FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    }

    /// Non-mutating probe for an already-running `navisd` listed in `$NAVIS_HOME/daemon.json`.
    public func probeCurrentDaemon() async -> (DaemonInfo, HealthResponse)? {
        guard let info = readDaemonInfo(), let health = await probeHealth(for: info) else {
            return nil
        }
        currentDaemon = info
        return (info, health)
    }

    /// Reads `$NAVIS_HOME/daemon.json` if present and passes strict loopback/port/pid/token validation.
    public func readDaemonInfo() -> DaemonInfo? {
        guard let data = try? Data(contentsOf: daemonInfoFileURL),
              let info = try? JSONDecoder().decode(DaemonInfo.self, from: data),
              info.isValid
        else {
            return nil
        }
        return info
    }

    /// Probes `GET http://<host>:<port>/health` for the given `DaemonInfo` and verifies loopback validity, PID, and port match.
    public func probeHealth(for info: DaemonInfo) async -> HealthResponse? {
        guard info.isValid, let baseURL = info.baseURL else {
            return nil
        }
        let url = baseURL.appendingPathComponent("health")
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.timeoutInterval = 1.5
        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
                return nil
            }
            let health = try JSONDecoder().decode(HealthResponse.self, from: data)
            guard health.ok, health.pid == info.pid, health.port == info.port else {
                return nil
            }
            return health
        } catch {
            return nil
        }
    }

    /// Ensures a live `navisd` daemon is running and reachable, spawning one if needed.
    /// Concurrent callers share a single in-flight launch/probe task so duplicate daemons are never spawned.
    public func ensureDaemonRunning() async throws -> (DaemonInfo, HealthResponse) {
        if let existingTask = inFlightEnsureTask {
            return try await existingTask.value
        }

        let task = Task {
            try await self.performEnsureDaemonRunning()
        }
        inFlightEnsureTask = task
        return try await task.value
    }

    private func performEnsureDaemonRunning() async throws -> (DaemonInfo, HealthResponse) {
        defer { inFlightEnsureTask = nil }

        if let existing = readDaemonInfo(), let health = await probeHealth(for: existing) {
            currentDaemon = existing
            return (existing, health)
        }

        stopSpawnedDaemonIfRunning()

        let command = try resolveLaunchCommand()
        let process = try spawnDaemon(command)

        let deadline = Date().addingTimeInterval(healthTimeout)
        while Date() < deadline {
            if let info = readDaemonInfo(), let health = await probeHealth(for: info) {
                currentDaemon = info
                return (info, health)
            }
            if !process.isRunning {
                // Early-exit grace probe: if another daemon (e.g. CLI) won the startup race and is
                // finishing its daemon.json write / listen bind, briefly probe before failing fast.
                let graceDeadline = min(deadline, Date().addingTimeInterval(earlyExitGraceTimeout))
                while true {
                    if let info = readDaemonInfo(), let health = await probeHealth(for: info) {
                        spawnedProcess = nil
                        currentDaemon = info
                        return (info, health)
                    }
                    if Date() >= graceDeadline {
                        break
                    }
                    try await Task.sleep(nanoseconds: min(pollIntervalNanoseconds, 50_000_000))
                }
                spawnedProcess = nil
                throw DaemonLaunchError.launchFailed(
                    "navisd exited prematurely with status \(process.terminationStatus)."
                )
            }
            try await Task.sleep(nanoseconds: pollIntervalNanoseconds)
        }

        stopSpawnedDaemonIfRunning()
        throw DaemonLaunchError.healthCheckTimedOut(seconds: healthTimeout)
    }

    /// Resolves how to launch `navisd` in priority order per Spec Section 7:
    /// 1. `NAVIS_DAEMON_BIN` environment override (throws explicitly if set to a missing/invalid path)
    /// 2. Bundled helper inside `Navis.app/Contents/Resources/navisd` (binary or `navisd/index.js`)
    /// 3. Repo dev entry `packages/daemon/dist/index.js` via `node` (DEBUG only unless injected)
    public func resolveLaunchCommand() throws -> DaemonLaunchCommand {
        var searched: [String] = []

        // 1. NAVIS_DAEMON_BIN env override: fail explicitly if configured to a missing or non-executable path.
        if let rawEnvBin = environment["NAVIS_DAEMON_BIN"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawEnvBin.isEmpty
        {
            let expanded = expandTilde(rawEnvBin)
            guard isRegularFile(atPath: expanded) else {
                throw DaemonLaunchError.daemonBinaryNotFound(searchedPaths: [expanded])
            }
            if Self.isJavaScriptEntry(expanded) {
                return resolveNodeCommand(scriptPath: expanded)
            }
            guard isExecutableRegularFile(atPath: expanded) else {
                throw DaemonLaunchError.launchFailed("NAVIS_DAEMON_BIN is not executable: \(expanded)")
            }
            return DaemonLaunchCommand(executableURL: URL(fileURLWithPath: expanded))
        }

        // 2. Bundled helper inside Bundle.main.resourceURL/navisd
        if let resourceURL = bundleResourceURL {
            let bundledBin = resourceURL.appendingPathComponent("navisd")
            searched.append(bundledBin.path)
            if isRegularFile(atPath: bundledBin.path) {
                if Self.isJavaScriptEntry(bundledBin.path) {
                    return resolveNodeCommand(
                        scriptPath: bundledBin.path,
                        workingDirectory: bundledBin.deletingLastPathComponent()
                    )
                }
                if isExecutableRegularFile(atPath: bundledBin.path) {
                    return DaemonLaunchCommand(executableURL: bundledBin)
                }
            }
            let bundledJS = resourceURL.appendingPathComponent("navisd/index.js")
            searched.append(bundledJS.path)
            if isRegularFile(atPath: bundledJS.path) {
                return resolveNodeCommand(
                    scriptPath: bundledJS.path,
                    workingDirectory: bundledJS.deletingLastPathComponent()
                )
            }
        }

        // 3. Repo dev entry packages/daemon/dist/index.js via node
        if let repoRoot = devRepoRootURL {
            let devEntry = repoRoot
                .appendingPathComponent("packages", isDirectory: true)
                .appendingPathComponent("daemon", isDirectory: true)
                .appendingPathComponent("dist", isDirectory: true)
                .appendingPathComponent("index.js", isDirectory: false)
            searched.append(devEntry.path)
            if isRegularFile(atPath: devEntry.path) {
                return resolveNodeCommand(scriptPath: devEntry.path, workingDirectory: repoRoot)
            }
        }

        throw DaemonLaunchError.daemonBinaryNotFound(searchedPaths: searched)
    }

    /// Terminates the daemon process if it was spawned by this manager and the caller confirms idle shutdown.
    public func stopSpawnedDaemonIfRunning() {
        guard let process = spawnedProcess, process.isRunning else { return }
        process.terminate()
        spawnedProcess = nil
    }

    /// Gracefully stops the local `navisd` daemon via `SIGTERM` and waits for process exit.
    /// Handles both daemons spawned by this manager and previously/externally started daemons
    /// whose PID & port are verified against live `GET /health` (never signals unverified PIDs).
    public func stopDaemon(timeout: TimeInterval = 5.5) async throws {
        if let inflight = inFlightEnsureTask {
            inflight.cancel()
            _ = try? await inflight.value
            inFlightEnsureTask = nil
        }

        if let process = spawnedProcess, process.isRunning {
            let pid = process.processIdentifier
            process.terminate()
            let deadline = Date().addingTimeInterval(timeout)
            while process.isRunning && Date() < deadline {
                try await Task.sleep(nanoseconds: 50_000_000)
            }
            if process.isRunning {
                throw DaemonLaunchError.stopTimedOut(pid: Int(pid), seconds: timeout)
            }
            spawnedProcess = nil
            currentDaemon = nil
            return
        }
        spawnedProcess = nil

        guard let info = readDaemonInfo() ?? currentDaemon else {
            currentDaemon = nil
            return
        }

        // Verify live /health pid & port match before sending SIGTERM so stale/recycled PIDs are never touched.
        guard await probeHealth(for: info) != nil else {
            currentDaemon = nil
            return
        }

        let selfPid = Int(ProcessInfo.processInfo.processIdentifier)
        guard info.pid > 0, info.pid != selfPid else {
            currentDaemon = nil
            return
        }

        let targetPid = pid_t(info.pid)
        if Darwin.kill(targetPid, SIGTERM) != 0 {
            let err = errno
            if err == ESRCH {
                currentDaemon = nil
                return
            }
            throw DaemonLaunchError.launchFailed(
                "Could not send SIGTERM to navisd (pid \(info.pid)): \(String(cString: strerror(err)))"
            )
        }

        let deadline = Date().addingTimeInterval(timeout)
        while Self.isProcessAlive(pid: targetPid) && Date() < deadline {
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        if Self.isProcessAlive(pid: targetPid) {
            throw DaemonLaunchError.stopTimedOut(pid: info.pid, seconds: timeout)
        }
        currentDaemon = nil
    }

    private static func isProcessAlive(pid: pid_t) -> Bool {
        guard pid > 0 else { return false }
        if Darwin.kill(pid, 0) == 0 {
            return true
        }
        return errno == EPERM
    }

    /// Returns whether this manager spawned the currently active daemon process.
    public var didSpawnCurrentDaemon: Bool {
        spawnedProcess?.isRunning == true
    }

    /// Parses `node -v` output or an nvm version directory name (e.g. `v26.13.0`, `26.0.0-rc.1`).
    public static func parseNodeVersion(_ rawOutput: String) -> NodeVersion? {
        let trimmed = rawOutput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let firstToken = trimmed.split(whereSeparator: \.isWhitespace).first.map(String.init) ?? trimmed
        let withoutV = firstToken.hasPrefix("v") || firstToken.hasPrefix("V")
            ? String(firstToken.dropFirst())
            : firstToken
        let coreVersion = withoutV.split(whereSeparator: { $0 == "-" || $0 == "+" }).first.map(String.init) ?? withoutV
        let parts = coreVersion.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 2 || parts.count == 3,
              let major = Int(parts[0]), major >= 0,
              let minor = Int(parts[1]), minor >= 0
        else {
            return nil
        }
        let patch: Int
        if parts.count == 3 {
            guard let parsedPatch = Int(parts[2]), parsedPatch >= 0 else { return nil }
            patch = parsedPatch
        } else {
            patch = 0
        }
        return NodeVersion(major: major, minor: minor, patch: patch)
    }

    /// Returns true when the launch command runs a JavaScript entry via `node`.
    public static func isNodeLaunchCommand(_ command: DaemonLaunchCommand) -> Bool {
        if command.executableURL.path == "/usr/bin/env", command.arguments.first == "node" {
            return true
        }
        if let lastArg = command.arguments.last, isJavaScriptEntry(lastArg) {
            return true
        }
        return false
    }

    /// Validates that the resolved `node` executable satisfies `>= minimumNodeMajorVersion` before spawning `navisd`.
    /// Drains stdout and stderr concurrently with a bounded timeout (default 3s) to eliminate 64 KB pipe deadlocks
    /// and hanging version-manager shims.
    @discardableResult
    public func validateNodeVersion(
        for command: DaemonLaunchCommand,
        minimumMajor: Int = DaemonProcessManager.minimumNodeMajorVersion,
        timeout: TimeInterval = DaemonProcessManager.defaultNodeProbeTimeout
    ) throws -> NodeVersion? {
        guard Self.isNodeLaunchCommand(command) else {
            return nil
        }
        let probe = Process()
        probe.executableURL = command.executableURL
        let displayPath: String
        if command.executableURL.path == "/usr/bin/env" {
            probe.arguments = ["node", "-v"]
            displayPath = "/usr/bin/env node"
        } else {
            probe.arguments = ["-v"]
            displayPath = command.executableURL.path
        }
        probe.environment = buildChildEnvironment(for: command)

        let stdoutPipe = Pipe()
        let stderrPipe = Pipe()
        probe.standardOutput = stdoutPipe
        probe.standardError = stderrPipe
        probe.standardInput = FileHandle.nullDevice

        let exitSemaphore = DispatchSemaphore(value: 0)
        probe.terminationHandler = { _ in
            exitSemaphore.signal()
        }

        do {
            try probe.run()
        } catch {
            try? stdoutPipe.fileHandleForWriting.close()
            try? stderrPipe.fileHandleForWriting.close()
            try? stdoutPipe.fileHandleForReading.close()
            try? stderrPipe.fileHandleForReading.close()
            throw DaemonLaunchError.launchFailed("Could not execute \(displayPath) -v: \(error.localizedDescription)")
        }

        // Close parent's write ends immediately so EOF propagates cleanly once child exits.
        try? stdoutPipe.fileHandleForWriting.close()
        try? stderrPipe.fileHandleForWriting.close()

        let stdoutBox = LockedDataBox()
        let stderrBox = LockedDataBox()
        let ioGroup = DispatchGroup()
        let ioQueue = DispatchQueue.global(qos: .userInitiated)
        let stdoutReader = stdoutPipe.fileHandleForReading
        let stderrReader = stderrPipe.fileHandleForReading

        ioGroup.enter()
        ioQueue.async {
            defer {
                try? stdoutReader.close()
                ioGroup.leave()
            }
            stdoutBox.set(stdoutReader.readDataToEndOfFile())
        }

        ioGroup.enter()
        ioQueue.async {
            defer {
                try? stderrReader.close()
                ioGroup.leave()
            }
            stderrBox.set(stderrReader.readDataToEndOfFile())
        }

        let boundedTimeout = max(0.05, timeout)
        if exitSemaphore.wait(timeout: .now() + boundedTimeout) == .timedOut {
            probe.terminate()
            if exitSemaphore.wait(timeout: .now() + 0.25) == .timedOut, probe.isRunning {
                _ = Darwin.kill(probe.processIdentifier, SIGKILL)
                _ = exitSemaphore.wait(timeout: .now() + 0.25)
            }
            _ = ioGroup.wait(timeout: .now() + 0.5)
            throw DaemonLaunchError.launchFailed(
                "Timed out checking Node.js version at \(displayPath) after \(String(format: "%.1f", boundedTimeout))s."
            )
        }

        _ = ioGroup.wait(timeout: .now() + 1.0)

        let rawStdout = String(data: stdoutBox.get(), encoding: .utf8) ?? ""
        let rawStderr = String(data: stderrBox.get(), encoding: .utf8) ?? ""
        let trimmed = rawStdout.trimmingCharacters(in: .whitespacesAndNewlines)

        guard probe.terminationStatus == 0, let parsed = Self.parseNodeVersion(trimmed) else {
            let detail = !trimmed.isEmpty
                ? trimmed
                : rawStderr.trimmingCharacters(in: .whitespacesAndNewlines)
            let foundText = detail.isEmpty ? "unknown (exit \(probe.terminationStatus))" : detail
            throw DaemonLaunchError.unsupportedNodeVersion(
                found: foundText,
                minimumMajor: minimumMajor,
                executablePath: displayPath
            )
        }

        guard parsed.major >= minimumMajor else {
            throw DaemonLaunchError.unsupportedNodeVersion(
                found: parsed.description,
                minimumMajor: minimumMajor,
                executablePath: displayPath
            )
        }

        return parsed
    }

    // MARK: - Private Helpers

    private var homeDirectoryURL: URL {
        Self.homeDirectoryURL(from: environment)
    }

    private static func homeDirectoryURL(from environment: [String: String]) -> URL {
        if let envHome = environment["HOME"], !envHome.isEmpty {
            return URL(fileURLWithPath: envHome, isDirectory: true)
        }
        return FileManager.default.homeDirectoryForCurrentUser
    }

    private func expandTilde(_ rawPath: String) -> String {
        Self.expandTilde(rawPath, environment: environment)
    }

    private static func expandTilde(_ rawPath: String, environment: [String: String]) -> String {
        if rawPath == "~" {
            return homeDirectoryURL(from: environment).path
        }
        if rawPath.hasPrefix("~/") {
            return homeDirectoryURL(from: environment).path + String(rawPath.dropFirst(1))
        }
        return (rawPath as NSString).expandingTildeInPath
    }

    private func buildChildEnvironment(for command: DaemonLaunchCommand) -> [String: String] {
        var childEnv = environment
        childEnv["NAVIS_HOME"] = navisHomeURL.path
        // Append standard Homebrew / local bin fallbacks AFTER existing PATH so nvm/fnm/volta/mise take precedence.
        let existingPath = childEnv["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"
        var entries = existingPath.split(separator: ":").map(String.init)
        if Self.isNodeLaunchCommand(command), command.executableURL.path != "/usr/bin/env" {
            let nodeDir = command.executableURL.deletingLastPathComponent().path
            if !nodeDir.isEmpty && !entries.contains(nodeDir) {
                entries.insert(nodeDir, at: 0)
            }
        }
        let fallbackPaths = ["/opt/homebrew/bin", "/usr/local/bin"].filter { !entries.contains($0) }
        childEnv["PATH"] = (entries + fallbackPaths).joined(separator: ":")
        return childEnv
    }

    @discardableResult
    private func spawnDaemon(_ command: DaemonLaunchCommand) throws -> Process {
        try validateNodeVersion(for: command)

        let process = Process()
        process.executableURL = command.executableURL
        process.arguments = command.arguments
        if let cwd = command.workingDirectory {
            process.currentDirectoryURL = cwd
        }
        process.environment = buildChildEnvironment(for: command)

        // Atomically open daemon log with 0600 permissions and close parent FD immediately after launch
        // so the GUI process never leaks file descriptors across restarts.
        var parentLogHandle: FileHandle?
        if let logHandle = try? openDaemonLogFileHandle() {
            let stamp = ISO8601DateFormatter().string(from: Date())
            let banner = "--- [\(stamp)] Launching navisd (\(command.executableURL.path)) ---\n"
            if let bannerData = banner.data(using: .utf8) {
                try? logHandle.write(contentsOf: bannerData)
            }
            process.standardOutput = logHandle
            process.standardError = logHandle
            parentLogHandle = logHandle
        } else {
            process.standardOutput = FileHandle.nullDevice
            process.standardError = FileHandle.nullDevice
        }
        process.standardInput = FileHandle.nullDevice

        defer {
            try? parentLogHandle?.close()
        }

        do {
            try process.run()
            spawnedProcess = process
            return process
        } catch {
            throw DaemonLaunchError.launchFailed(error.localizedDescription)
        }
    }

    private static func isJavaScriptEntry(_ path: String) -> Bool {
        path.hasSuffix(".js") || path.hasSuffix(".mjs") || path.hasSuffix(".cjs")
    }

    private func isRegularFile(atPath path: String) -> Bool {
        var isDir: ObjCBool = false
        return FileManager.default.fileExists(atPath: path, isDirectory: &isDir) && !isDir.boolValue
    }

    private func isExecutableRegularFile(atPath path: String) -> Bool {
        isRegularFile(atPath: path) && FileManager.default.isExecutableFile(atPath: path)
    }

    /// Scans `~/.nvm/versions/node/*/bin/node` and returns all executable candidates sorted highest semver first.
    private func sortedNVMNodeExecutablePaths() -> [String] {
        let nvmRoot = homeDirectoryURL
            .appendingPathComponent(".nvm", isDirectory: true)
            .appendingPathComponent("versions", isDirectory: true)
            .appendingPathComponent("node", isDirectory: true)
        guard let entries = try? FileManager.default.contentsOfDirectory(
            at: nvmRoot,
            includingPropertiesForKeys: [.isDirectoryKey],
            options: [.skipsHiddenFiles]
        ) else {
            return []
        }

        let candidates: [(version: NodeVersion, path: String)] = entries.compactMap { dirURL in
            guard let version = Self.parseNodeVersion(dirURL.lastPathComponent) else {
                return nil
            }
            let nodePath = dirURL
                .appendingPathComponent("bin", isDirectory: true)
                .appendingPathComponent("node", isDirectory: false)
                .path
            guard isExecutableRegularFile(atPath: nodePath) else {
                return nil
            }
            return (version, nodePath)
        }

        return candidates
            .sorted(by: { $0.version > $1.version })
            .map(\.path)
    }

    /// Collects all candidate executable `node` paths in priority order (deduplicated).
    private func collectNodeCandidates(searchCommonPaths: Bool) -> [String] {
        var rawCandidates: [String] = []

        if let pathValue = environment["PATH"] {
            for dir in pathValue.split(separator: ":") {
                let dirPath = expandTilde(String(dir))
                let candidate = URL(fileURLWithPath: dirPath, isDirectory: true)
                    .appendingPathComponent("node", isDirectory: false)
                    .path
                if isExecutableRegularFile(atPath: candidate) {
                    rawCandidates.append(candidate)
                }
            }
        }

        if searchCommonPaths {
            rawCandidates.append(contentsOf: sortedNVMNodeExecutablePaths())

            let homePath = homeDirectoryURL.path
            let commonCandidates = [
                "\(homePath)/Library/Application Support/fnm/aliases/default/bin/node",
                "\(homePath)/.fnm/aliases/default/bin/node",
                "\(homePath)/.volta/bin/node",
                "\(homePath)/.local/share/mise/shims/node",
                "/opt/homebrew/bin/node",
                "/usr/local/bin/node",
                "/usr/bin/node",
            ]
            for path in commonCandidates where isExecutableRegularFile(atPath: path) {
                rawCandidates.append(path)
            }
        }

        var seenStandardized = Set<String>()
        var unique: [String] = []
        for candidate in rawCandidates {
            let key = URL(fileURLWithPath: candidate).standardizedFileURL.path
            if seenStandardized.insert(key).inserted {
                unique.append(candidate)
            }
        }
        return unique
    }

    /// Builds a `DaemonLaunchCommand` that runs a JS entry via `node`.
    /// - Respects explicit `NODE_BIN` (expanding `~`).
    /// - Otherwise iterates ALL executable `node` candidates across `PATH` and version managers
    ///   (nvm, macOS fnm `~/Library/Application Support/fnm`, `~/.fnm`, volta, mise, Homebrew, system)
    ///   and picks the first satisfying `>= minimumNodeMajorVersion` instead of stopping at an older system node.
    public func resolveNodeCommand(
        scriptPath: String,
        workingDirectory: URL? = nil,
        searchCommonPaths: Bool = true
    ) -> DaemonLaunchCommand {
        if let rawEnvNode = environment["NODE_BIN"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawEnvNode.isEmpty
        {
            let envNode = expandTilde(rawEnvNode)
            if isExecutableRegularFile(atPath: envNode) {
                return DaemonLaunchCommand(
                    executableURL: URL(fileURLWithPath: envNode),
                    arguments: [scriptPath],
                    workingDirectory: workingDirectory
                )
            }
        }

        let candidates = collectNodeCandidates(searchCommonPaths: searchCommonPaths)
        for candidate in candidates {
            let command = DaemonLaunchCommand(
                executableURL: URL(fileURLWithPath: candidate),
                arguments: [scriptPath],
                workingDirectory: workingDirectory
            )
            if (try? validateNodeVersion(for: command, minimumMajor: Self.minimumNodeMajorVersion)) != nil {
                return command
            }
        }

        if let firstCandidate = candidates.first {
            return DaemonLaunchCommand(
                executableURL: URL(fileURLWithPath: firstCandidate),
                arguments: [scriptPath],
                workingDirectory: workingDirectory
            )
        }

        return DaemonLaunchCommand(
            executableURL: URL(fileURLWithPath: "/usr/bin/env"),
            arguments: ["node", scriptPath],
            workingDirectory: workingDirectory
        )
    }

    /// Walks upwards looking for the navis monorepo daemon package (`packages/daemon/dist/index.js` or `packages/daemon/package.json`).
    /// Compile-time `#filePath` traversal is strictly guarded under `#if DEBUG` so Release `.app` bundles never embed dev checkout paths.
    public static func inferDevRepoRoot(startingAt startURL: URL? = nil) -> URL? {
        let fm = FileManager.default
        var candidates: [URL] = []
        if let startURL {
            candidates.append(startURL)
        } else {
            #if DEBUG
            candidates.append(URL(fileURLWithPath: fm.currentDirectoryPath, isDirectory: true))
            if let execURL = Bundle.main.executableURL {
                candidates.append(execURL.deletingLastPathComponent())
            }
            let sourceURL = URL(fileURLWithPath: #filePath)
            candidates.append(sourceURL.deletingLastPathComponent())
            #else
            return nil
            #endif
        }

        for base in candidates {
            var current = base.standardizedFileURL
            for _ in 0..<10 {
                let daemonDir = current
                    .appendingPathComponent("packages", isDirectory: true)
                    .appendingPathComponent("daemon", isDirectory: true)
                let distEntry = daemonDir
                    .appendingPathComponent("dist", isDirectory: true)
                    .appendingPathComponent("index.js", isDirectory: false)
                if fm.fileExists(atPath: distEntry.path) {
                    return current
                }
                let daemonPkg = daemonDir.appendingPathComponent("package.json", isDirectory: false)
                if fm.fileExists(atPath: daemonPkg.path) {
                    return current
                }
                let parent = current.deletingLastPathComponent()
                if parent.path == current.path { break }
                current = parent
            }
        }
        return nil
    }
}
