import Foundation

/// Structured errors thrown by `SSEParser` when an incoming stream violates framing safety limits.
public enum SSEParserError: Error, LocalizedError, Sendable, Equatable {
    case bufferLimitExceeded(limitBytes: Int)

    public var errorDescription: String? {
        switch self {
        case .bufferLimitExceeded(let limitBytes):
            return "SSE stream line or frame exceeded maximum buffer size of \(limitBytes) bytes."
        }
    }
}

/// A parsed Server-Sent Events (SSE) message frame per the WHATWG EventSource specification.
public struct SSEFrame: Sendable, Equatable {
    /// Event type from `event:` field (nil if omitted; EventSource default is `"message"`).
    public var event: String?
    /// Combined payload from one or more `data:` lines joined with `"\n"`.
    public var data: String
    /// Optional event ID from `id:` field (persisted across frames per SSE spec when present).
    public var id: String?
    /// Optional reconnection interval in milliseconds from `retry:`.
    public var retry: Int?

    public init(event: String? = nil, data: String, id: String? = nil, retry: Int? = nil) {
        self.event = event
        self.data = data
        self.id = id
        self.retry = retry
    }

    /// Convenience parsed sequence number if `id` is an integer.
    public var sequenceNumber: Int? {
        guard let id else { return nil }
        return Int(id)
    }
}

/// Spec-compliant incremental Server-Sent Events (SSE) parser with bounded O(N) cursor framing.
///
/// Handles:
/// - Arbitrary chunk boundaries (including multi-byte UTF-8 sequences split across chunks)
/// - `\r\n`, `\n`, and standalone `\r` line endings (including `\r` split from `\n` across chunks)
/// - UTF-8 BOM (`\u{FEFF}`) on the first line
/// - Comment lines starting with `:` (e.g., heartbeat keepalives)
/// - Multi-line `data:` concatenation joined by `\n`
/// - `event:`, `id:` (ignoring values containing NUL `\0` per WHATWG spec), and `retry:` fields
/// - Optional single leading space stripped after `:` in field value
/// - 16 MB line & accumulated frame cap matching `@navis/shared` `SSELineParser`
public struct SSEParser: Sendable {
    /// Default 16 MB cap for a single line or accumulated event data buffer.
    public static let defaultMaxBufferBytes = 16 * 1024 * 1024
    private static let compactionThresholdBytes = 64 * 1024
    private static let shrinkCapacityThresholdBytes = 1024 * 1024

    public let maxBufferBytes: Int

    private var byteBuffer = Data()
    private var readOffset: Int = 0
    private var scanOffset: Int = 0
    private var pendingCR = false
    private var hasSeenFirstLine = false

    private var eventType: String?
    private var dataLines: [String] = []
    private var pendingDataBytes: Int = 0
    private var lastEventID: String?
    private var currentFrameID: String?
    private var hasExplicitFrameID = false
    private var retryMs: Int?

    /// The last valid `id:` received on the stream (for `?afterSeq=` / `Last-Event-ID` reconnects).
    public var latestEventID: String? { lastEventID }

    public init(maxBufferBytes: Int = SSEParser.defaultMaxBufferBytes) {
        self.maxBufferBytes = max(1, maxBufferBytes)
    }

    /// Feed a raw `Data` chunk into the parser and return any complete SSE frames dispatched.
    public mutating func feed(_ chunk: Data) throws -> [SSEFrame] {
        guard !chunk.isEmpty else { return [] }

        // Fast-fail if appending an unterminated chunk with no line breaks would exceed maxBufferBytes.
        let bufferedUnread = byteBuffer.count - readOffset
        if bufferedUnread + chunk.count > maxBufferBytes,
           chunk.firstIndex(where: { $0 == 0x0A || $0 == 0x0D }) == nil
        {
            clearByteBuffer()
            throw SSEParserError.bufferLimitExceeded(limitBytes: maxBufferBytes)
        }

        byteBuffer.append(chunk)
        return try drainLines()
    }

    /// Feed a single byte into the parser (useful with `URLSession.AsyncBytes`).
    public mutating func feed(byte: UInt8) throws -> SSEFrame? {
        byteBuffer.append(byte)
        let frames = try drainLines()
        return frames.first
    }

    /// Feed a UTF-8 string chunk into the parser and return any complete SSE frames dispatched.
    public mutating func feed(_ string: String) throws -> [SSEFrame] {
        try feed(Data(string.utf8))
    }

    /// Feed a single already-delimited line (without trailing line break) and return a frame if
    /// the line is empty and dispatches accumulated data.
    public mutating func feedLine(_ rawLine: String) throws -> SSEFrame? {
        if rawLine.utf8.count > maxBufferBytes {
            throw SSEParserError.bufferLimitExceeded(limitBytes: maxBufferBytes)
        }
        var line = rawLine
        if !hasSeenFirstLine {
            hasSeenFirstLine = true
            if line.hasPrefix("\u{FEFF}") {
                line.removeFirst()
            }
        }
        return try processLine(line)
    }

    /// Flush any pending buffered bytes at EOF (does not dispatch an unterminated event without
    /// a blank line per WHATWG spec, unless `dispatchPending` is explicitly requested).
    public mutating func finish(dispatchPending: Bool = false) throws -> [SSEFrame] {
        var frames: [SSEFrame] = []
        if pendingCR {
            pendingCR = false
        }
        if readOffset < byteBuffer.count {
            let unreadStart = byteBuffer.index(byteBuffer.startIndex, offsetBy: readOffset)
            let unreadCount = byteBuffer.count - readOffset
            if unreadCount > maxBufferBytes {
                clearByteBuffer()
                throw SSEParserError.bufferLimitExceeded(limitBytes: maxBufferBytes)
            }
            let remaining = String(decoding: byteBuffer[unreadStart..<byteBuffer.endIndex], as: UTF8.self)
            clearByteBuffer()
            if let frame = try feedLine(remaining) {
                frames.append(frame)
            }
        } else {
            clearByteBuffer()
        }
        if dispatchPending, let frame = dispatchEvent() {
            frames.append(frame)
        }
        return frames
    }

    /// Reset parser state cleanly (keeping `latestEventID` only if requested).
    public mutating func reset(preserveLastEventID: Bool = false) {
        byteBuffer.removeAll(keepingCapacity: false)
        readOffset = 0
        scanOffset = 0
        pendingCR = false
        hasSeenFirstLine = false
        eventType = nil
        dataLines.removeAll(keepingCapacity: false)
        pendingDataBytes = 0
        currentFrameID = nil
        hasExplicitFrameID = false
        retryMs = nil
        if !preserveLastEventID {
            lastEventID = nil
        }
    }

    // MARK: - Internal Line Framing (O(N) Incremental Cursor)

    private mutating func clearByteBuffer() {
        let shouldRelease = byteBuffer.count > Self.shrinkCapacityThresholdBytes
        byteBuffer.removeAll(keepingCapacity: !shouldRelease)
        readOffset = 0
        scanOffset = 0
    }

    private mutating func drainLines() throws -> [SSEFrame] {
        var frames: [SSEFrame] = []
        let base = byteBuffer.startIndex
        var lineStart = base + readOffset
        var cursor = base + scanOffset

        // If previous chunk ended with '\r' and this chunk begins with '\n', consume '\n' as part of CRLF.
        if pendingCR, cursor < byteBuffer.endIndex {
            pendingCR = false
            if byteBuffer[cursor] == 0x0A { // '\n'
                cursor += 1
                lineStart = cursor
            }
        }

        while cursor < byteBuffer.endIndex {
            let byte = byteBuffer[cursor]
            if byte == 0x0A || byte == 0x0D { // '\n' or '\r'
                let lineLength = cursor - lineStart
                if lineLength > maxBufferBytes {
                    clearByteBuffer()
                    throw SSEParserError.bufferLimitExceeded(limitBytes: maxBufferBytes)
                }

                let lineData = byteBuffer[lineStart..<cursor]
                let line = String(decoding: lineData, as: UTF8.self)
                if let frame = try feedLine(line) {
                    frames.append(frame)
                }

                let next = cursor + 1
                if byte == 0x0D {
                    if next < byteBuffer.endIndex {
                        if byteBuffer[next] == 0x0A {
                            cursor = next + 1
                        } else {
                            cursor = next
                        }
                    } else {
                        // Trailing '\r' at end of chunk: defer checking for '\n' until next chunk.
                        pendingCR = true
                        cursor = next
                    }
                } else {
                    cursor = next
                }
                lineStart = cursor
            } else {
                cursor += 1
            }
        }

        let remainingCount = byteBuffer.endIndex - lineStart
        if remainingCount > maxBufferBytes {
            clearByteBuffer()
            throw SSEParserError.bufferLimitExceeded(limitBytes: maxBufferBytes)
        }

        readOffset = lineStart - base
        scanOffset = byteBuffer.endIndex - base

        if readOffset == byteBuffer.count {
            clearByteBuffer()
        } else if readOffset >= Self.compactionThresholdBytes && readOffset * 2 >= byteBuffer.count {
            // Amortized O(N) compaction: shift only once consumed prefix reaches >= 50% of buffer.
            byteBuffer = Data(byteBuffer[lineStart..<byteBuffer.endIndex])
            readOffset = 0
            scanOffset = byteBuffer.count
        }

        return frames
    }

    private mutating func processLine(_ line: String) throws -> SSEFrame? {
        // Empty line dispatches accumulated event.
        if line.isEmpty {
            return dispatchEvent()
        }

        // Comment line (e.g., `: keepalive`) is ignored.
        if line.hasPrefix(":") {
            return nil
        }

        let field: String
        let value: String

        if let colonIndex = line.firstIndex(of: ":") {
            field = String(line[..<colonIndex])
            var valueStart = line.index(after: colonIndex)
            if valueStart < line.endIndex, line[valueStart] == " " {
                valueStart = line.index(after: valueStart)
            }
            value = String(line[valueStart...])
        } else {
            field = line
            value = ""
        }

        switch field {
        case "event":
            eventType = value
        case "data":
            let separatorBytes = dataLines.isEmpty ? 0 : 1
            let addedBytes = value.utf8.count + separatorBytes
            if pendingDataBytes + addedBytes > maxBufferBytes {
                eventType = nil
                dataLines.removeAll(keepingCapacity: false)
                pendingDataBytes = 0
                currentFrameID = nil
                hasExplicitFrameID = false
                retryMs = nil
                throw SSEParserError.bufferLimitExceeded(limitBytes: maxBufferBytes)
            }
            pendingDataBytes += addedBytes
            dataLines.append(value)
        case "id":
            // WHATWG spec: ignore `id` field if value contains U+0000 NULL.
            if !value.contains("\u{0000}") {
                lastEventID = value
                currentFrameID = value
                hasExplicitFrameID = true
            }
        case "retry":
            if !value.isEmpty, value.allSatisfy(\.isASCII), value.allSatisfy(\.isNumber),
               let parsed = Int(value)
            {
                retryMs = parsed
            }
        default:
            // Ignore unknown fields per SSE spec.
            break
        }

        return nil
    }

    private mutating func dispatchEvent() -> SSEFrame? {
        defer {
            eventType = nil
            dataLines.removeAll(keepingCapacity: true)
            pendingDataBytes = 0
            currentFrameID = nil
            hasExplicitFrameID = false
            retryMs = nil
        }

        guard !dataLines.isEmpty else {
            return nil
        }

        let joinedData = dataLines.joined(separator: "\n")
        let frameID = hasExplicitFrameID ? currentFrameID : lastEventID
        return SSEFrame(
            event: eventType,
            data: joinedData,
            id: frameID,
            retry: retryMs
        )
    }
}
