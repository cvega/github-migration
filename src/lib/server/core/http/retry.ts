import type { HttpSettings } from "./options";

export function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/** Delay named by `Retry-After` (seconds or an HTTP date), or null when absent or unusable. */
export function retryAfterDelayMs(value: string | null, nowMs: number): number | null {
  if (!value) return null;
  if (/^\d+$/.test(value)) return Number(value) * 1_000;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - nowMs) : null;
}

export type RetrySettings = Pick<
  HttpSettings,
  "maxRetries" | "maxRetryDelayMs" | "random" | "now" | "sleep"
>;

/** Outcome of one attempt: a finished value, or a delay before the next attempt. */
export type AttemptResult<T> = { value: T } | { retryAfterMs: number };

export interface CooldownDelay {
  delayMs: number;
  withinBudget: boolean;
}

/**
 * Retry timing shared by the source clients. Whether an outcome is retryable
 * stays with the provider; this owns the bounded backoff, the server-directed
 * cooldown, and an abortable wait that reports the provider's own abort error.
 */
export class RetryPolicy {
  readonly #settings: RetrySettings;
  readonly #abortError: () => Error;

  constructor(settings: RetrySettings, abortError: () => Error) {
    this.#settings = settings;
    this.#abortError = abortError;
  }

  now(): number {
    return this.#settings.now();
  }

  canRetry(attempt: number): boolean {
    return attempt < this.#settings.maxRetries;
  }

  /** 250 ms doubled per attempt with ±20% jitter, capped by the delay budget. */
  backoffDelayMs(attempt: number): number {
    const jittered = 250 * 2 ** attempt * (0.8 + this.#settings.random() * 0.4);
    return Math.min(Math.round(jittered), this.#settings.maxRetryDelayMs);
  }

  /**
   * Honor the server's `Retry-After`, then the provider's own hint, then backoff.
   * A cooldown beyond the budget must not be waited out.
   */
  cooldown(
    headers: Headers,
    attempt: number,
    hint: (nowMs: number) => number | null = () => null,
  ): CooldownDelay {
    const nowMs = this.now();
    const delayMs =
      retryAfterDelayMs(headers.get("retry-after"), nowMs) ??
      hint(nowMs) ??
      this.backoffDelayMs(attempt);
    return { delayMs, withinBudget: delayMs <= this.#settings.maxRetryDelayMs };
  }

  async wait(milliseconds: number, signal?: AbortSignal): Promise<void> {
    try {
      await this.#settings.sleep(milliseconds, signal);
    } catch {
      throw this.#abortError();
    }
  }

  /** Run attempts until one finishes; each retry waits the delay its predecessor asked for. */
  async run<T>(
    signal: AbortSignal | undefined,
    attempt: (index: number) => Promise<AttemptResult<T>>,
  ): Promise<T> {
    for (let index = 0; ; index += 1) {
      const result = await attempt(index);
      if ("value" in result) return result.value;
      await this.wait(result.retryAfterMs, signal);
    }
  }
}
