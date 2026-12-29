import { NavisError } from "../errors.js";

export const DEFAULT_MAX_SSE_BUFFER_BYTES = 16 * 1024 * 1024; // 16 MiB

export interface RawSSEMessage {
  event?: string;
  data: string;
  id?: string;
}

export interface ParseSSEStreamOptions {
  /** Maximum buffered bytes allowed per incomplete line or accumulated SSE frame (default: 16 MiB). */
  maxBufferBytes?: number;
  /** Optional timeout (ms) waiting for the first non-empty chunk from the stream. */
  firstByteTimeoutMs?: number;
  /** Optional timeout (ms) waiting for subsequent chunks before aborting as idle. */
  idleTimeoutMs?: number;
}

/**
 * Parses a text/event-stream ReadableStream into discrete SSE messages.
 * Handles arbitrary UTF-8 chunk boundaries, CRLF/LF line endings, comments, AbortSignal,
 * per-frame/buffer byte limits, and optional first-byte / stream-idle timeouts.
 * Skips trailing partial-frame flushes when aborted, and cancels unexhausted readers on early exit.
 */
export async function* parseSSEStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  options?: ParseSSEStreamOptions,
): AsyncGenerator<RawSSEMessage> {
  const rawMaxBytes = options?.maxBufferBytes ?? DEFAULT_MAX_SSE_BUFFER_BYTES;
  const maxBufferBytes =
    typeof rawMaxBytes === "number" &&
    Number.isFinite(rawMaxBytes) &&
    rawMaxBytes > 0
      ? Math.floor(rawMaxBytes)
      : DEFAULT_MAX_SSE_BUFFER_BYTES;

  const firstByteTimeoutMs =
    typeof options?.firstByteTimeoutMs === "number" &&
    Number.isFinite(options.firstByteTimeoutMs) &&
    options.firstByteTimeoutMs > 0
      ? options.firstByteTimeoutMs
      : undefined;

  const idleTimeoutMs =
    typeof options?.idleTimeoutMs === "number" &&
    Number.isFinite(options.idleTimeoutMs) &&
    options.idleTimeoutMs > 0
      ? options.idleTimeoutMs
      : undefined;

  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");

  let buffer = "";
  let currentEvent: string | undefined;
  let currentId: string | undefined;
  let dataLines: string[] = [];
  let currentFrameBytes = 0;
  let currentEventBytes = 0;
  let currentIdBytes = 0;

  const assertWithinLimit = (totalBytes: number): void => {
    if (totalBytes > maxBufferBytes) {
      throw new NavisError(
        502,
        "LLM_STREAM_TOO_LARGE",
        `SSE stream buffer exceeded maximum frame size of ${maxBufferBytes} bytes`,
      );
    }
  };

  const flushMessage = (): RawSSEMessage | null => {
    if (dataLines.length === 0) {
      currentEvent = undefined;
      currentId = undefined;
      currentFrameBytes = 0;
      currentEventBytes = 0;
      currentIdBytes = 0;
      return null;
    }
    const msg: RawSSEMessage = {
      ...(currentEvent !== undefined ? { event: currentEvent } : {}),
      ...(currentId !== undefined ? { id: currentId } : {}),
      data: dataLines.join("\n"),
    };
    currentEvent = undefined;
    currentId = undefined;
    dataLines = [];
    currentFrameBytes = 0;
    currentEventBytes = 0;
    currentIdBytes = 0;
    return msg;
  };

  const processLine = (rawLine: string): RawSSEMessage | null => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    assertWithinLimit(Buffer.byteLength(line, "utf8"));
    if (line === "") {
      return flushMessage();
    }
    if (line.startsWith(":")) {
      return null;
    }
    const colonIdx = line.indexOf(":");
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }

    if (field === "event") {
      const valueBytes = Buffer.byteLength(value, "utf8");
      currentFrameBytes = currentFrameBytes - currentEventBytes + valueBytes;
      currentEventBytes = valueBytes;
      assertWithinLimit(currentFrameBytes);
      currentEvent = value;
    } else if (field === "data") {
      const valueBytes = Buffer.byteLength(value, "utf8");
      currentFrameBytes += valueBytes + (dataLines.length > 0 ? 1 : 0);
      assertWithinLimit(currentFrameBytes);
      dataLines.push(value);
    } else if (field === "id") {
      const valueBytes = Buffer.byteLength(value, "utf8");
      currentFrameBytes = currentFrameBytes - currentIdBytes + valueBytes;
      currentIdBytes = valueBytes;
      assertWithinLimit(currentFrameBytes);
      currentId = value;
    }
    return null;
  };

  let activeTimer: ReturnType<typeof setTimeout> | undefined;
  let activeAbortResolve: (() => void) | undefined;

  const clearActiveTimer = () => {
    if (activeTimer !== undefined) {
      clearTimeout(activeTimer);
      activeTimer = undefined;
    }
  };

  const onAbort = () => {
    clearActiveTimer();
    const resolveAbort = activeAbortResolve;
    activeAbortResolve = undefined;
    resolveAbort?.();
    void reader.cancel().catch(() => undefined);
  };

  if (signal) {
    if (signal.aborted) {
      await reader.cancel().catch(() => undefined);
      try {
        reader.releaseLock();
      } catch {
        // already released
      }
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }

  type ReadChunkResult = Awaited<ReturnType<typeof reader.read>>;

  const readChunkWithTimeout = (
    timeoutMs: number | undefined,
    timeoutCode: "LLM_FIRST_BYTE_TIMEOUT" | "LLM_STREAM_IDLE_TIMEOUT",
  ): Promise<ReadChunkResult> => {
    const readPromise = reader.read();
    if (timeoutMs === undefined) {
      return readPromise;
    }

    return new Promise<ReadChunkResult>(
      (resolve, reject) => {
        let settled = false;
        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearActiveTimer();
          activeAbortResolve = undefined;
          fn();
        };

        activeAbortResolve = () => {
          finish(() => resolve({ value: undefined, done: true }));
        };

        activeTimer = setTimeout(() => {
          finish(() => {
            void reader.cancel().catch(() => undefined);
            reject(
              new NavisError(
                504,
                timeoutCode,
                timeoutCode === "LLM_FIRST_BYTE_TIMEOUT"
                  ? `LLM stream timed out waiting for first byte after ${timeoutMs}ms`
                  : `LLM stream timed out after ${timeoutMs}ms of inactivity`,
              ),
            );
          });
        }, timeoutMs);

        readPromise.then(
          (res) => finish(() => resolve(res)),
          (err) => finish(() => reject(err)),
        );
      },
    );
  };

  let streamDone = false;
  let receivedFirstByte = false;

  try {
    while (true) {
      if (signal?.aborted) break;

      const activeTimeoutMs = !receivedFirstByte
        ? (firstByteTimeoutMs ?? idleTimeoutMs)
        : idleTimeoutMs;
      const activeTimeoutCode:
        | "LLM_FIRST_BYTE_TIMEOUT"
        | "LLM_STREAM_IDLE_TIMEOUT" =
        !receivedFirstByte && firstByteTimeoutMs !== undefined
          ? "LLM_FIRST_BYTE_TIMEOUT"
          : "LLM_STREAM_IDLE_TIMEOUT";

      const { value, done } = await readChunkWithTimeout(
        activeTimeoutMs,
        activeTimeoutCode,
      );
      if (done) {
        streamDone = true;
        break;
      }
      if (signal?.aborted) break;

      if (value && value.byteLength > 0) {
        receivedFirstByte = true;
        if (value.byteLength > maxBufferBytes && !value.includes(0x0a)) {
          assertWithinLimit(
            Buffer.byteLength(buffer, "utf8") +
              value.byteLength +
              currentFrameBytes,
          );
        }
        buffer += decoder.decode(value, { stream: true });
      }

      let newlineIdx = buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        if (signal?.aborted) break;
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        const msg = processLine(line);
        if (msg) {
          yield msg;
        }
        newlineIdx = buffer.indexOf("\n");
      }

      if (!signal?.aborted) {
        assertWithinLimit(
          Buffer.byteLength(buffer, "utf8") + currentFrameBytes,
        );
      }
    }

    if (!signal?.aborted) {
      buffer += decoder.decode();
      if (buffer.length > 0) {
        assertWithinLimit(
          Buffer.byteLength(buffer, "utf8") + currentFrameBytes,
        );
        const msg = processLine(buffer);
        if (msg) {
          yield msg;
        }
      }
      const trailing = flushMessage();
      if (trailing) {
        yield trailing;
      }
    }
  } finally {
    clearActiveTimer();
    activeAbortResolve = undefined;
    if (signal) {
      signal.removeEventListener("abort", onAbort);
    }
    if (!streamDone) {
      await reader.cancel().catch(() => undefined);
    }
    try {
      reader.releaseLock();
    } catch {
      // already released
    }
  }
}
