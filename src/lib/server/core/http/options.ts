import { sleep } from "../polling";

type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Transport settings every source API client accepts, all optional. */
export interface HttpClientOptions {
  fetch?: Fetcher;
  maxRetries?: number;
  maxPages?: number;
  requestTimeoutMs?: number;
  maxRetryDelayMs?: number;
  maxResponseBytes?: number;
  random?: () => number;
  now?: () => number;
  sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
}

export interface HttpSettings {
  fetch: Fetcher;
  maxRetries: number;
  maxPages: number;
  requestTimeoutMs: number;
  maxRetryDelayMs: number;
  maxResponseBytes: number;
  random: () => number;
  now: () => number;
  sleep: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
}

/** Largest delay `setTimeout` honors; a longer one fires immediately. */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Page and item cap the source APIs accept per request. */
export const MAX_PAGE_SIZE = 100;

const DEFAULTS = {
  maxRetries: 2,
  maxPages: 100,
  requestTimeoutMs: 30_000,
  maxRetryDelayMs: 30_000,
  maxResponseBytes: 8 * 1024 * 1024,
};

export function assertIntegerOption(name: string, value: number, minimum: number): void {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new TypeError(`${name} must be an integer greater than or equal to ${minimum}`);
  }
}

/** Apply defaults and reject out-of-range transport options before any request is made. */
export function resolveHttpSettings(options: HttpClientOptions): HttpSettings {
  const settings = {
    maxRetries: options.maxRetries ?? DEFAULTS.maxRetries,
    maxPages: options.maxPages ?? DEFAULTS.maxPages,
    requestTimeoutMs: options.requestTimeoutMs ?? DEFAULTS.requestTimeoutMs,
    maxRetryDelayMs: options.maxRetryDelayMs ?? DEFAULTS.maxRetryDelayMs,
    maxResponseBytes: options.maxResponseBytes ?? DEFAULTS.maxResponseBytes,
  };
  assertIntegerOption("maxRetries", settings.maxRetries, 0);
  assertIntegerOption("maxPages", settings.maxPages, 1);
  assertIntegerOption("requestTimeoutMs", settings.requestTimeoutMs, 1);
  assertIntegerOption("maxRetryDelayMs", settings.maxRetryDelayMs, 1);
  assertIntegerOption("maxResponseBytes", settings.maxResponseBytes, 1);
  return {
    ...settings,
    fetch: options.fetch ?? globalThis.fetch,
    // setTimeout runs immediately when its delay exceeds the signed 32-bit range.
    maxRetryDelayMs: Math.min(settings.maxRetryDelayMs, MAX_TIMER_DELAY_MS),
    random: options.random ?? Math.random,
    now: options.now ?? Date.now,
    sleep: options.sleep ?? sleep,
  };
}

/** The request's own timeout, combined with the caller's cancellation when there is one. */
export function requestSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
