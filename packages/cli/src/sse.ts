import {
  DurableSessionEventSchema,
  SSEEventSchema,
  type SSEEvent,
} from "@navis/shared";

const DEFAULT_MAX_SSE_BUFFER_CHARS = 16 * 1024 * 1024;

export interface RawSSEFrame {
  event?: string;
  data: string;
  id?: string;
  retry?: number;
}

export interface SSELineParserOptions {
  maxBufferChars?: number;
}

/**
 * Incremental WHATWG EventSource-compliant SSE parser.
 * Handles arbitrary chunk boundaries, CRLF/LF/CR endings, UTF-8 BOM,
 * comment lines (e.g. `: keepalive`), multi-line `data:`, `event:`, `id:`, `retry:`.
 */
export class SSELineParser {
  private readonly maxBufferChars: number;
  private buffer = "";
  private pendingCR = false;
  private hasSeenFirstLine = false;

  private eventType: string | undefined;
  private dataLines: string[] = [];
  private dataLength = 0;
  private lastEventId: string | undefined;
  private currentFrameId: string | undefined;
  private hasExplicitFrameId = false;
  private retryMs: number | undefined;

  constructor(options?: SSELineParserOptions) {
    this.maxBufferChars = options?.maxBufferChars ?? DEFAULT_MAX_SSE_BUFFER_CHARS;
  }

  get latestEventId(): string | undefined {
    return this.lastEventId;
  }

  feed(chunk: string): RawSSEFrame[] {
    if (!chunk) return [];
    let text = chunk;

    if (this.pendingCR) {
      this.pendingCR = false;
      if (text.startsWith("\n")) {
        text = text.slice(1);
      }
    }

    if (this.buffer.length + text.length > this.maxBufferChars) {
      throw new Error(
        `SSE line buffer exceeded maximum limit of ${this.maxBufferChars} characters`,
      );
    }

    this.buffer += text;
    return this.drainLines();
  }

  finish(dispatchPending = false): RawSSEFrame[] {
    const frames: RawSSEFrame[] = [];
    this.pendingCR = false;
    if (this.buffer.length > 0) {
      const remaining = this.buffer;
      this.buffer = "";
      const frame = this.feedLine(remaining);
      if (frame) frames.push(frame);
    }
    if (dispatchPending) {
      const frame = this.dispatchEvent();
      if (frame) frames.push(frame);
    }
    return frames;
  }

  reset(preserveLastEventId = false): void {
    this.buffer = "";
    this.pendingCR = false;
    this.hasSeenFirstLine = false;
    this.eventType = undefined;
    this.dataLines = [];
    this.dataLength = 0;
    this.currentFrameId = undefined;
    this.hasExplicitFrameId = false;
    this.retryMs = undefined;
    if (!preserveLastEventId) {
      this.lastEventId = undefined;
    }
  }

  private drainLines(): RawSSEFrame[] {
    const frames: RawSSEFrame[] = [];
    let lineStart = 0;
    let i = 0;

    while (i < this.buffer.length) {
      const ch = this.buffer.charCodeAt(i);
      if (ch === 0x0a || ch === 0x0d) {
        const line = this.buffer.slice(lineStart, i);
        const frame = this.feedLine(line);
        if (frame) frames.push(frame);

        if (ch === 0x0d) {
          if (i + 1 < this.buffer.length) {
            if (this.buffer.charCodeAt(i + 1) === 0x0a) {
              i += 2;
            } else {
              i += 1;
            }
          } else {
            this.pendingCR = true;
            i += 1;
          }
        } else {
          i += 1;
        }
        lineStart = i;
      } else {
        i += 1;
      }
    }

    if (lineStart > 0) {
      this.buffer = this.buffer.slice(lineStart);
    }

    return frames;
  }

  private feedLine(rawLine: string): RawSSEFrame | null {
    let line = rawLine;
    if (!this.hasSeenFirstLine) {
      this.hasSeenFirstLine = true;
      if (line.startsWith("\uFEFF")) {
        line = line.slice(1);
      }
    }

    if (line.length === 0) {
      return this.dispatchEvent();
    }

    if (line.startsWith(":")) {
      return null;
    }

    const colonIndex = line.indexOf(":");
    let field: string;
    let value: string;
    if (colonIndex === -1) {
      field = line;
      value = "";
    } else {
      field = line.slice(0, colonIndex);
      value = line.slice(colonIndex + 1);
      if (value.startsWith(" ")) {
        value = value.slice(1);
      }
    }

    switch (field) {
      case "event":
        this.eventType = value;
        break;
      case "data":
        this.dataLength += value.length + 1;
        if (this.dataLength > this.maxBufferChars) {
          throw new Error(
            `SSE frame data exceeded maximum limit of ${this.maxBufferChars} characters`,
          );
        }
        this.dataLines.push(value);
        break;
      case "id":
        if (!value.includes("\u0000")) {
          this.lastEventId = value;
          this.currentFrameId = value;
          this.hasExplicitFrameId = true;
        }
        break;
      case "retry":
        if (/^\d+$/.test(value)) {
          this.retryMs = Number.parseInt(value, 10);
        }
        break;
      default:
        break;
    }

    return null;
  }

  private dispatchEvent(): RawSSEFrame | null {
    const event = this.eventType;
    const dataLines = this.dataLines;
    const id = this.hasExplicitFrameId ? this.currentFrameId : this.lastEventId;
    const retry = this.retryMs;

    this.eventType = undefined;
    this.dataLines = [];
    this.dataLength = 0;
    this.currentFrameId = undefined;
    this.hasExplicitFrameId = false;
    this.retryMs = undefined;

    if (dataLines.length === 0) {
      return null;
    }

    const frame: RawSSEFrame = {
      data: dataLines.join("\n"),
    };
    if (event !== undefined) frame.event = event;
    if (id !== undefined) frame.id = id;
    if (retry !== undefined) frame.retry = retry;
    return frame;
  }
}

export function parseSSEEvent(frame: RawSSEFrame): SSEEvent | null {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(frame.data);
  } catch {
    return null;
  }

  const sseResult = SSEEventSchema.safeParse(parsedJson);
  if (sseResult.success) {
    return sseResult.data;
  }

  // Fallback for bare durable SessionEvent JSON on `data:`
  const durableResult = DurableSessionEventSchema.safeParse(parsedJson);
  if (durableResult.success) {
    return {
      type: "session.event",
      event: durableResult.data,
    };
  }

  return null;
}

export async function* iterateSSEStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  options?: { onMalformedFrame?: (frame: RawSSEFrame) => void; maxBufferChars?: number },
): AsyncGenerator<SSEEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  const parser = new SSELineParser({ maxBufferChars: options?.maxBufferChars });

  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal) {
    if (signal.aborted) {
      void reader.cancel().catch(() => {});
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }

  const emitFrames = function* (frames: RawSSEFrame[]) {
    for (const frame of frames) {
      const event = parseSSEEvent(frame);
      if (event) {
        yield event;
      } else {
        options?.onMalformedFrame?.(frame);
      }
    }
  };

  let finished = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      const chunk = decoder.decode(value, { stream: true });
      yield* emitFrames(parser.feed(chunk));
    }

    if (signal?.aborted) {
      return;
    }

    const trailing = decoder.decode();
    if (trailing) {
      yield* emitFrames(parser.feed(trailing));
    }

    yield* emitFrames(parser.finish(false));
  } catch (err) {
    if (signal?.aborted) {
      return;
    }
    throw err;
  } finally {
    if (signal) {
      signal.removeEventListener("abort", onAbort);
    }
    if (!finished) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}
