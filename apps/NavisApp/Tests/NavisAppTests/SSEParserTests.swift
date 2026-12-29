import Foundation
import NavisKit
import Testing

@Suite("SSEParser Tests")
struct SSEParserTests {
    @Test("Parses multi-line data fields joined with newline")
    func multiLineData() throws {
        var parser = SSEParser()
        let raw = "id: 42\nevent: session.event\ndata: {\"line\": 1,\ndata: \"line2\": true}\n\n"
        let frames = try parser.feed(raw)
        try #require(frames.count == 1)
        #expect(frames[0].id == "42")
        #expect(frames[0].sequenceNumber == 42)
        #expect(frames[0].event == "session.event")
        #expect(frames[0].data == "{\"line\": 1,\n\"line2\": true}")
        #expect(parser.latestEventID == "42")
    }

    @Test("Ignores comments and heartbeat blank lines")
    func commentsAndHeartbeats() throws {
        var parser = SSEParser()
        let raw = ": keepalive\n\n: another comment\nevent: text.delta\ndata: {\"type\":\"text.delta\",\"turnId\":\"t1\",\"delta\":\"hi\"}\n\n"
        let frames = try parser.feed(raw)
        #expect(frames.count == 1)
        #expect(frames[0].event == "text.delta")
        #expect(frames[0].data == "{\"type\":\"text.delta\",\"turnId\":\"t1\",\"delta\":\"hi\"}")
    }

    @Test("Handles arbitrary byte-by-byte chunks including multi-byte UTF-8 CJK characters")
    func byteByByteUTF8Chunks() throws {
        var parser = SSEParser()
        let payload = "id: 7\nevent: text.delta\ndata: 你好，navis 🚢\n\n"
        let bytes = Array(payload.utf8)

        var collected: [SSEFrame] = []
        for byte in bytes {
            if let frame = try parser.feed(byte: byte) {
                collected.append(frame)
            }
        }

        #expect(collected.count == 1)
        #expect(collected[0].id == "7")
        #expect(collected[0].data == "你好，navis 🚢")
    }

    @Test("Handles CRLF split across chunk boundaries and standalone CR")
    func crlfAcrossChunkBoundaries() throws {
        var parser = SSEParser()
        var frames: [SSEFrame] = []
        frames += try parser.feed("id: 1\r")
        frames += try parser.feed("\ndata: first\r\n\r")
        frames += try parser.feed("\ndata: second\r\r")

        #expect(frames.count == 2)
        #expect(frames[0].id == "1")
        #expect(frames[0].data == "first")
        // Per WHATWG SSE spec, lastEventID persists when subsequent frame omits `id:`.
        #expect(frames[1].id == "1")
        #expect(frames[1].data == "second")
    }

    @Test("Strips single leading space after colon and UTF-8 BOM on first line")
    func bomAndLeadingSpace() throws {
        var parser = SSEParser()
        let raw = "\u{FEFF}data:  two spaces\ndata:no space\nretry: 2500\n\n"
        let frames = try parser.feed(raw)
        #expect(frames.count == 1)
        #expect(frames[0].data == " two spaces\nno space")
        #expect(frames[0].retry == 2500)
    }

    @Test("Ignores id containing NUL per WHATWG spec and preserves prior event ID")
    func ignoresNulInID() throws {
        var parser = SSEParser()
        let frames = try parser.feed("id: 10\ndata: one\n\nid: bad\u{0000}id\ndata: two\n\n")
        #expect(frames.count == 2)
        #expect(frames[0].id == "10")
        #expect(frames[1].id == "10")
        #expect(parser.latestEventID == "10")
    }

    @Test("Does not dispatch unterminated event on EOF unless requested")
    func unterminatedEventAtEOF() throws {
        var parser = SSEParser()
        let initial = try parser.feed("data: incomplete")
        #expect(initial.isEmpty)
        let flushedDefault = try parser.finish(dispatchPending: false)
        #expect(flushedDefault.isEmpty)

        var parser2 = SSEParser()
        _ = try parser2.feed("data: forced")
        let forced = try parser2.finish(dispatchPending: true)
        #expect(forced.count == 1)
        #expect(forced[0].data == "forced")
    }

    @Test("Enforces 16 MB default cap and throws structured bufferLimitExceeded on oversized lines or frames (E-P1-5)")
    func enforcesBufferCapOnOversizedLinesAndFrames() throws {
        #expect(SSEParser.defaultMaxBufferBytes == 16 * 1024 * 1024)

        // 1. Single unterminated line exceeding configured limit throws immediately.
        var lineParser = SSEParser(maxBufferBytes: 128)
        let chunkA = Data(repeating: 0x61, count: 80) // 'a' x 80
        let chunkB = Data(repeating: 0x62, count: 80) // 'b' x 80 -> 160 > 128
        _ = try lineParser.feed(chunkA)
        do {
            _ = try lineParser.feed(chunkB)
            Issue.record("Expected SSEParserError.bufferLimitExceeded for unterminated oversized line")
        } catch let error as SSEParserError {
            #expect(error == .bufferLimitExceeded(limitBytes: 128))
        }

        // 2. Multi-line `data:` accumulation exceeding limit throws structured error.
        var frameParser = SSEParser(maxBufferBytes: 64)
        let line1 = "data: " + String(repeating: "x", count: 40) + "\n"
        let line2 = "data: " + String(repeating: "y", count: 40) + "\n"
        _ = try frameParser.feed(line1)
        do {
            _ = try frameParser.feed(line2)
            Issue.record("Expected SSEParserError.bufferLimitExceeded for accumulated multi-line data")
        } catch let error as SSEParserError {
            #expect(error == .bufferLimitExceeded(limitBytes: 64))
        }
    }

    @Test("O(N) incremental cursor handles large multi-chunk payloads and compaction cleanly (E-P1-5)")
    func incrementalCursorLargeMultiChunkStream() throws {
        var parser = SSEParser()
        // Build 300 KB of single-line JSON payload delivered in 4 KB chunks, followed by many small frames.
        let largeBody = String(repeating: "A", count: 300_000)
        var raw = "id: 1\nevent: text.delta\ndata: \(largeBody)\n\n"
        for i in 2...200 {
            raw += "id: \(i)\ndata: msg-\(i)\n\n"
        }

        let allBytes = Data(raw.utf8)
        var frames: [SSEFrame] = []
        var offset = 0
        let chunkSize = 4096
        while offset < allBytes.count {
            let end = min(offset + chunkSize, allBytes.count)
            frames += try parser.feed(allBytes[offset..<end])
            offset = end
        }
        frames += try parser.finish(dispatchPending: false)

        try #require(frames.count == 200)
        #expect(frames[0].id == "1")
        #expect(frames[0].data.count == 300_000)
        #expect(frames[199].id == "200")
        #expect(frames[199].data == "msg-200")
    }
}
