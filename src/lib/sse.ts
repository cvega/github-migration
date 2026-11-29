/**
 * Framework-agnostic reconnecting EventSource client.
 *
 * Owns the SSE connection lifecycle and the exponential-backoff reconnect
 * policy; the caller supplies the URL (re-read on every (re)connect, so it can
 * carry a resumption cursor), a message handler, and optional connection-state
 * and cleanup callbacks. Deliberately rune-free so the reconnect logic is
 * unit-testable — the reactive state ($state) lives in the calling stores.
 */

// Exponential backoff with jitter: 1s → 2s → 4s → ... capped at 30s.
// Gives up after MAX_RETRIES to avoid hammering a dead server forever.
const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 30_000;
const MAX_RETRIES = 20;

/** Backoff delay (ms) for a 0-based retry attempt: capped exponential, 50-100% jitter. */
export function backoffDelay(attempt: number): number {
  const exponential = Math.min(BASE_DELAY_MS * 2 ** attempt, MAX_DELAY_MS);
  const jitter = exponential * (0.5 + Math.random() * 0.5); // 50-100% of delay
  return Math.round(jitter);
}

/** Controls handed to the message handler so it can tear down on terminal events. */
interface EventSourceControls {
  destroy: () => void;
}

export interface ReconnectingEventSourceOptions {
  /** Returns the URL to connect to; re-read on every (re)connect. */
  url: () => string;
  /** Handle an incoming message. Receives controls to stop the stream. */
  onMessage: (event: MessageEvent, controls: EventSourceControls) => void;
  /** Handle a server control frame indicating that the requested replay cursor is stale. */
  onCursorStale?: (event: MessageEvent, controls: EventSourceControls) => void;
  /** Notified whenever the connected state changes (open → true, error/destroy → false). */
  onConnectionChange?: (connected: boolean) => void;
  /** Called once after the final reconnect attempt fails. */
  onRetriesExhausted?: () => void;
  /** Extra cleanup to run on destroy (e.g. clearing a debounce timer). */
  onDestroy?: () => void;
}

export interface ReconnectingEventSource {
  destroy: () => void;
  reconnect: () => void;
}

export function isSseDoneMessage(value: unknown): value is { type: "done"; state: string } {
  if (typeof value !== "object" || value === null) return false;
  const message = value as Record<string, unknown>;
  return message.type === "done" && typeof message.state === "string";
}

/** One SSE connection and its retry schedule; each method is one lifecycle step. */
class ReconnectingConnection {
  private source: EventSource | null = null;
  private destroyed = false;
  private retryCount = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly controls: EventSourceControls = { destroy: () => this.destroy() };

  constructor(private readonly opts: ReconnectingEventSourceOptions) {}

  connect(): void {
    if (this.destroyed) return;
    const source = new EventSource(this.opts.url());
    this.source = source;
    source.onopen = () => {
      this.opts.onConnectionChange?.(true);
    };
    source.onmessage = (event) => {
      // Only a delivered message proves the stream healthy; an open alone does not.
      this.retryCount = 0;
      this.opts.onMessage(event, this.controls);
    };
    source.addEventListener("session-ended", this.controls.destroy);
    source.addEventListener("cursor-stale", (event) =>
      this.opts.onCursorStale?.(event as MessageEvent, this.controls),
    );
    source.onerror = () => this.handleError();
  }

  private handleError(): void {
    this.source?.close();
    this.opts.onConnectionChange?.(false);
    if (this.destroyed) return;
    if (this.retryCount < MAX_RETRIES) this.scheduleRetry();
    else this.opts.onRetriesExhausted?.();
  }

  private scheduleRetry(): void {
    this.retryTimer = setTimeout(
      () => {
        this.retryTimer = null;
        this.connect();
      },
      backoffDelay(this.retryCount++),
    );
  }

  private cancelRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  reconnect(): void {
    if (this.destroyed) return;
    this.cancelRetry();
    this.source?.close();
    this.source = null;
    this.retryCount = 0;
    this.connect();
  }

  destroy(): void {
    this.destroyed = true;
    this.cancelRetry();
    this.opts.onConnectionChange?.(false);
    this.opts.onDestroy?.();
    this.source?.close();
    this.source = null;
  }
}

/**
 * Open an EventSource that automatically reconnects with capped exponential
 * backoff until {@link ReconnectingEventSourceOptions.onMessage} (via its
 * controls) or {@link ReconnectingEventSource.destroy} stops it.
 */
export function createReconnectingEventSource(
  opts: ReconnectingEventSourceOptions,
): ReconnectingEventSource {
  const connection = new ReconnectingConnection(opts);
  connection.connect();
  return { destroy: () => connection.destroy(), reconnect: () => connection.reconnect() };
}
