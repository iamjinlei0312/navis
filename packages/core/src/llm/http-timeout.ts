import { NavisError } from "../errors.js";

export const DEFAULT_LLM_FIRST_BYTE_TIMEOUT_MS = 60_000;
export const DEFAULT_LLM_STREAM_IDLE_TIMEOUT_MS = 60_000;

export function normalizeTimeoutMs(
  value: number | undefined,
  fallback: number,
): number | undefined {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return value;
}

export interface TimedFetchResult {
  response: Response;
  remainingFirstByteMs: number | undefined;
  cleanup: () => void;
}

export async function fetchWithFirstByteTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: Omit<RequestInit, "signal">,
  callerSignal: AbortSignal,
  firstByteTimeoutMs: number | undefined,
): Promise<TimedFetchResult> {
  if (callerSignal.aborted) {
    throw callerSignal.reason instanceof Error
      ? callerSignal.reason
      : new Error(String(callerSignal.reason ?? "Request aborted"));
  }

  const startMs = Date.now();
  if (firstByteTimeoutMs === undefined) {
    const response = await fetchImpl(url, { ...init, signal: callerSignal });
    return {
      response,
      remainingFirstByteMs: undefined,
      cleanup: () => undefined,
    };
  }

  const controller = new AbortController();
  let timedOut = false;

  const onCallerAbort = () => {
    controller.abort(callerSignal.reason);
  };
  callerSignal.addEventListener("abort", onCallerAbort, { once: true });

  const cleanup = () => {
    callerSignal.removeEventListener("abort", onCallerAbort);
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await new Promise<Response>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        fn();
      };

      const onAbort = () => {
        finish(() => {
          if (timedOut) {
            reject(
              new NavisError(
                504,
                "LLM_FIRST_BYTE_TIMEOUT",
                `LLM request timed out waiting for first byte after ${firstByteTimeoutMs}ms`,
              ),
            );
          } else {
            reject(
              callerSignal.reason instanceof Error
                ? callerSignal.reason
                : new Error(String(callerSignal.reason ?? "Request aborted")),
            );
          }
        });
      };

      controller.signal.addEventListener("abort", onAbort, { once: true });

      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(
          new NavisError(
            504,
            "LLM_FIRST_BYTE_TIMEOUT",
            `LLM request timed out waiting for first byte after ${firstByteTimeoutMs}ms`,
          ),
        );
      }, firstByteTimeoutMs);

      Promise.resolve()
        .then(() => fetchImpl(url, { ...init, signal: controller.signal }))
        .then(
          (res) => {
            controller.signal.removeEventListener("abort", onAbort);
            finish(() => resolve(res));
          },
          (err) => {
            controller.signal.removeEventListener("abort", onAbort);
            finish(() => {
              if (timedOut) {
                reject(
                  new NavisError(
                    504,
                    "LLM_FIRST_BYTE_TIMEOUT",
                    `LLM request timed out waiting for first byte after ${firstByteTimeoutMs}ms`,
                  ),
                );
              } else {
                reject(err);
              }
            });
          },
        );
    });

    const elapsed = Date.now() - startMs;
    const remainingFirstByteMs = Math.max(1, firstByteTimeoutMs - elapsed);
    return { response, remainingFirstByteMs, cleanup };
  } catch (err) {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    cleanup();
    throw err;
  }
}

export async function readTextWithTimeout(
  response: Response,
  callerSignal: AbortSignal,
  timeoutMs: number | undefined,
  timeoutCode: "LLM_FIRST_BYTE_TIMEOUT" | "LLM_STREAM_IDLE_TIMEOUT",
): Promise<string> {
  if (timeoutMs === undefined) {
    return response.text();
  }
  if (callerSignal.aborted) {
    throw callerSignal.reason instanceof Error
      ? callerSignal.reason
      : new Error(String(callerSignal.reason ?? "Request aborted"));
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        fn();
      };

      onAbort = () => {
        void response.body?.cancel().catch(() => undefined);
        finish(() =>
          reject(
            callerSignal.reason instanceof Error
              ? callerSignal.reason
              : new Error(String(callerSignal.reason ?? "Request aborted")),
          ),
        );
      };
      callerSignal.addEventListener("abort", onAbort, { once: true });

      timer = setTimeout(() => {
        void response.body?.cancel().catch(() => undefined);
        finish(() =>
          reject(
            new NavisError(
              504,
              timeoutCode,
              timeoutCode === "LLM_FIRST_BYTE_TIMEOUT"
                ? `LLM request timed out waiting for response body after ${timeoutMs}ms`
                : `LLM response body timed out after ${timeoutMs}ms`,
            ),
          ),
        );
      }, timeoutMs);

      response.text().then(
        (text) => finish(() => resolve(text)),
        (err) => finish(() => reject(err)),
      );
    });
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (onAbort) {
      callerSignal.removeEventListener("abort", onAbort);
    }
  }
}
