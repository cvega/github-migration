import { patchMigrationFromEvent } from "$lib/migrate/events";
import type { Migration, MigrationEvent, PaginatedResult } from "$lib/migrate/types";
import { createReconnectingEventSource, isSseDoneMessage } from "$lib/sse";

let migrationRows = $state<Migration[]>([]);

export const migrations = {
  get value() {
    return migrationRows;
  },
  set value(value: Migration[]) {
    migrationRows = value;
  },
};

export async function refreshMigrations(): Promise<boolean> {
  try {
    const response = await fetch("/api/migrate");
    if (!response.ok) return false;
    const result = (await response.json()) as Migration[] | PaginatedResult<Migration>;
    migrationRows = Array.isArray(result) ? result : result.data;
    return true;
  } catch {
    return false;
  }
}

function applyMigrationEvent(event: MigrationEvent): void {
  migrationRows = migrationRows.map((migration) => patchMigrationFromEvent(migration, event));
}

// After the global stream gives up, try again on this delay while showing stale rows.
const STALE_RECONNECT_DELAY_MS = 5000;
const MIGRATION_EVENT_BUFFER = 500;
const GLOBAL_EVENT_BUFFER = 100;

/** A JSON frame's value, or undefined when the frame is not JSON. */
function parseFrame(data: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(data) };
  } catch {
    return undefined;
  }
}

/**
 * The resume cursor after the server reports the requested one stale: its high
 * water mark, refreshing the rows that the skipped events would have patched.
 * An unreadable frame restarts replay from the beginning instead.
 */
function resumeAfterStaleCursor(event: MessageEvent): number | undefined {
  const frame = parseFrame(event.data);
  if (!frame || frame.value === null) return undefined;
  const highWater = (frame.value as { highWater?: number }).highWater;
  void refreshMigrations();
  return highWater;
}

function advanceCursor(lastEventId: number | undefined, event: MigrationEvent): number | undefined {
  return event.id && event.id > (lastEventId ?? 0) ? event.id : lastEventId;
}

function isTerminalEvent(event: MigrationEvent): boolean {
  return event.eventType === "complete" || event.eventType === "failure";
}

export function createMigrationEventSource(migrationId: string, initialEventId?: number) {
  let events = $state<MigrationEvent[]>([]);
  let connected = $state(false);
  let lastEventId = initialEventId;

  const connection = createReconnectingEventSource({
    url: () =>
      lastEventId !== undefined
        ? `/api/migrate/${migrationId}/events?after=${lastEventId}`
        : `/api/migrate/${migrationId}/events`,
    onConnectionChange: (value) => {
      connected = value;
    },
    onCursorStale: (event) => {
      lastEventId = resumeAfterStaleCursor(event);
    },
    onMessage: (event, controls) => {
      try {
        const message: unknown = JSON.parse(event.data);
        if (isSseDoneMessage(message)) {
          void refreshMigrations();
          controls.destroy();
          return;
        }
        const migrationEvent = message as MigrationEvent;
        lastEventId = advanceCursor(lastEventId, migrationEvent);
        events = [...events.slice(-MIGRATION_EVENT_BUFFER), migrationEvent];
        if (isTerminalEvent(migrationEvent)) void refreshMigrations();
      } catch {
        // Ignore malformed event frames.
      }
    },
  });

  return {
    get events() {
      return events;
    },
    get connected() {
      return connected;
    },
    destroy: connection.destroy,
  };
}

/** Run `action` after `ms`, at most one pending run at a time. */
function delayedOnce(action: () => void, ms: number) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    schedule(): void {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        action();
      }, ms);
    },
    cancel(): void {
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

/**
 * The dashboard-wide event stream. It patches the shared migration rows as
 * events arrive, and when reconnects run out it marks the rows stale and keeps
 * retrying on a slower schedule.
 */
export function createGlobalEventSource() {
  let events = $state<MigrationEvent[]>([]);
  let connected = $state(false);
  let stale = $state(false);
  let lastEventId: number | undefined;
  const staleReconnect = delayedOnce(() => connection.reconnect(), STALE_RECONNECT_DELAY_MS);

  function receive(event: MessageEvent): void {
    try {
      const migrationEvent = JSON.parse(event.data) as MigrationEvent;
      lastEventId = advanceCursor(lastEventId, migrationEvent);
      events = [...events.slice(-GLOBAL_EVENT_BUFFER), migrationEvent];
      applyMigrationEvent(migrationEvent);
    } catch {
      // Ignore malformed event frames.
    }
  }

  const connection = createReconnectingEventSource({
    url: () => (lastEventId ? `/api/migrate/events?after=${lastEventId}` : "/api/migrate/events"),
    onConnectionChange: (value) => {
      connected = value;
      if (value) stale = false;
    },
    onRetriesExhausted: () => {
      stale = true;
      void refreshMigrations();
      staleReconnect.schedule();
    },
    onCursorStale: (event) => {
      lastEventId = resumeAfterStaleCursor(event);
    },
    onMessage: receive,
  });

  return {
    get events() {
      return events;
    },
    get connected() {
      return connected;
    },
    get stale() {
      return stale;
    },
    retry(): void {
      staleReconnect.cancel();
      void refreshMigrations();
      connection.reconnect();
    },
    destroy(): void {
      staleReconnect.cancel();
      connection.destroy();
    },
  };
}
