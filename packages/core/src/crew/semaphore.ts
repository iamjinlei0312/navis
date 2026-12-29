import { DEFAULT_SUBAGENT_CONCURRENCY } from "@navis/shared";

interface Waiter {
  resolve: () => void;
  reject: (err: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/**
 * FIFO async semaphore supporting AbortSignal cancellation while queued.
 */
export class ConcurrencySemaphore {
  private readonly maxConcurrency: number;
  private active = 0;
  private readonly queue: Waiter[] = [];

  constructor(maxConcurrency: number = DEFAULT_SUBAGENT_CONCURRENCY) {
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
      throw new RangeError("maxConcurrency must be a positive integer");
    }
    this.maxConcurrency = maxConcurrency;
  }

  async acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error("Operation aborted while waiting for subagent slot");
    }

    if (this.active < this.maxConcurrency) {
      this.active++;
      return;
    }

    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, signal };

      if (signal) {
        const onAbort = () => {
          const idx = this.queue.indexOf(waiter);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
          }
          reject(
            signal.reason instanceof Error
              ? signal.reason
              : new Error("Operation aborted while waiting for subagent slot"),
          );
        };
        waiter.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.queue.push(waiter);
    });
  }

  release(): void {
    while (this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener("abort", next.onAbort);
      }
      if (next.signal?.aborted) {
        next.reject(
          next.signal.reason instanceof Error
            ? next.signal.reason
            : new Error("Operation aborted while waiting for subagent slot"),
        );
        continue;
      }
      next.resolve();
      return;
    }

    if (this.active > 0) {
      this.active--;
    }
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.acquire(signal);
    try {
      if (signal?.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new Error("Operation aborted while waiting for subagent slot");
      }
      return await fn();
    } finally {
      this.release();
    }
  }
}

/**
 * Executes an array of async tasks with bounded concurrency while preserving
 * input order in the returned array.
 */
export async function runBoundedParallel<T>(
  tasks: Array<() => Promise<T>>,
  concurrency: number = DEFAULT_SUBAGENT_CONCURRENCY,
  signal?: AbortSignal,
): Promise<T[]> {
  if (tasks.length === 0) {
    return [];
  }

  const semaphore = new ConcurrencySemaphore(concurrency);
  return Promise.all(tasks.map((task) => semaphore.run(task, signal)));
}
