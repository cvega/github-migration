import { z } from "zod";
import {
  type ActivityItem,
  type ActivityKind,
  type EventType,
  MIGRATION_PHASES,
  type MigrationEvent,
} from "$lib/migrate/types";
import { countRow, getDb, parseRow, queryAggregate, storedNumber } from "$lib/server/core/db";
import { EVENTS_THIS_ATTEMPT_SQL } from "./columns";
import { EXECUTABLE_PROVIDER_SQL, parsePersistedEventPayload } from "./migrations";

const EVENT_COLS = "id, migration_id, event_type, phase, payload, created_at";
const VALID_EVENT_TYPES: ReadonlySet<string> = new Set<EventType>([
  "banner",
  "step",
  "phase_change",
  "milestone",
  "snapshot",
  "complete",
  "failure",
  "restart",
]);
const ACTIVITY_EVENT_TYPES = ["complete", "failure", "restart", "banner"] as const;

const storedEventRow = z.object({
  id: storedNumber,
  migration_id: z.string(),
  event_type: z.string(),
  // An unrecognized phase is dropped rather than hiding the event it labels.
  phase: z.enum(MIGRATION_PHASES).nullable().catch(null),
  payload: z.string(),
  created_at: z.string(),
});

type StoredEvent = z.output<typeof storedEventRow>;

const activityRow = storedEventRow
  .omit({ phase: true })
  .extend({ source_org: z.string(), source_repo: z.string() });

const eventCursorRow = z.object({ id: storedNumber }).describe("migration event cursor");
const eventHighWaterRow = z.object({ id: storedNumber }).describe("migration event high water");
const lastEventRow = z.object({ last: storedNumber }).describe("migration event download bound");

function isEventType(value: string): value is EventType {
  return VALID_EVENT_TYPES.has(value);
}

function readEventPayload(
  row: Pick<StoredEvent, "event_type" | "payload">,
): MigrationEvent["payload"] | null {
  if (!isEventType(row.event_type)) return null;
  try {
    return parsePersistedEventPayload(row.event_type, row.payload);
  } catch {
    // A malformed row must not prevent reading the rest of the history.
    return null;
  }
}

function rowsToEvents(rows: unknown[]): MigrationEvent[] {
  const events: MigrationEvent[] = [];
  for (const candidate of rows) {
    // Like an unreadable payload, an unreadable row is skipped rather than ending the history.
    const parsed = storedEventRow.safeParse(candidate);
    if (!parsed.success || !isEventType(parsed.data.event_type)) continue;
    const row = parsed.data;
    const payload = readEventPayload(row);
    if (!payload) continue;
    events.push({
      id: row.id,
      migrationId: row.migration_id,
      eventType: row.event_type,
      phase: row.phase,
      payload,
      createdAt: row.created_at,
    } as MigrationEvent);
  }
  return events;
}

export function insertEvent(event: MigrationEvent): number {
  const result = getDb()
    .prepare(
      `INSERT INTO events (migration_id, event_type, phase, payload, created_at)
			 SELECT $id, $event_type, $phase, $payload, $created_at
			 FROM migrations WHERE id = $id`,
    )
    .run({
      $id: event.migrationId,
      $event_type: event.eventType,
      $phase: event.phase,
      $payload: JSON.stringify(event.payload),
      $created_at: event.createdAt,
    });
  return Number(result.lastInsertRowid);
}

const HAS_STEP_SINCE_RESTART = `EXISTS (SELECT 1 FROM events e WHERE ${EVENTS_THIS_ATTEMPT_SQL}
  AND CASE WHEN json_valid(e.payload) THEN json_extract(e.payload, '$.message') = $message END)`;

export function hasStepSinceRestart(migrationId: string, message: string): boolean {
  return !!getDb()
    .prepare(`SELECT 1 FROM migrations WHERE id = $id AND ${HAS_STEP_SINCE_RESTART}`)
    .get({ $id: migrationId, $message: message });
}

export function insertQueuedGhesWaitSteps(message: string): void {
  getDb()
    .prepare(`INSERT INTO events (migration_id, event_type, phase, payload, created_at)
    SELECT id, 'step', NULL, json_object('message', $message), $now FROM migrations
    WHERE target_platform = 'ghes' AND state = 'queued' AND NOT ${HAS_STEP_SINCE_RESTART}`)
    .run({ $message: message, $now: new Date().toISOString() });
}

export function getEvents(migrationId: string, afterId?: number): MigrationEvent[] {
  const rows =
    afterId !== undefined
      ? getDb()
          .prepare(
            `SELECT ${EVENT_COLS} FROM events WHERE migration_id = ? AND id > ? ORDER BY id ASC`,
          )
          .all(migrationId, afterId)
      : getDb()
          .prepare(`SELECT ${EVENT_COLS} FROM events WHERE migration_id = ? ORDER BY id ASC`)
          .all(migrationId);
  return rowsToEvents(rows);
}

export const GLOBAL_EVENT_REPLAY_LIMIT = 1_000;

/** Page a finite snapshot without holding a SQLite read cursor during network writes. */
export function eventDownloadPages(migrationId: string) {
  const db = getDb();
  const { last } = queryAggregate(
    db.query("SELECT COALESCE(MAX(id), 0) AS last FROM events WHERE migration_id = ?"),
    lastEventRow,
    migrationId,
  );
  return (function* () {
    let cursor = 0;
    const query = db.query(
      `SELECT ${EVENT_COLS} FROM events WHERE migration_id = ? AND id > ? AND id <= ? ORDER BY id LIMIT 128`,
    );
    while (cursor < last) {
      const rows = query.all(migrationId, cursor, last);
      if (!rows.length) return;
      // Advance past every row on the page, including any that are skipped as unreadable.
      cursor = parseRow(eventCursorRow, rows.at(-1)).id;
      yield rowsToEvents(rows);
    }
  })();
}

export interface EventReplayWindow {
  events: MigrationEvent[];
  highWater: number;
  stale: "replay_limit" | "cursor_ahead" | null;
  replayFrom: number | null;
}

function eventReplayWindow(migrationId: string | null, afterId: number): EventReplayWindow {
  return getDb().transaction(() => {
    const highWater = parseRow(
      eventHighWaterRow,
      migrationId === null
        ? getDb().prepare("SELECT COALESCE(MAX(id), 0) AS id FROM events").get()
        : getDb()
            .prepare("SELECT COALESCE(MAX(id), 0) AS id FROM events WHERE migration_id = ?")
            .get(migrationId),
    ).id;
    const rows =
      migrationId === null
        ? getDb()
            .prepare(
              `SELECT * FROM (
								SELECT ${EVENT_COLS} FROM events
								WHERE id > ? AND id <= ?
								ORDER BY id DESC LIMIT ?
							) ORDER BY id ASC`,
            )
            .all(afterId, highWater, GLOBAL_EVENT_REPLAY_LIMIT)
        : getDb()
            .prepare(
              `SELECT * FROM (
								SELECT ${EVENT_COLS} FROM events
								WHERE id > ? AND id <= ? AND migration_id = ?
								ORDER BY id DESC LIMIT ?
							) ORDER BY id ASC`,
            )
            .all(afterId, highWater, migrationId, GLOBAL_EVENT_REPLAY_LIMIT);
    const events = rowsToEvents(rows);
    const replayCountRow = parseRow(
      countRow,
      migrationId === null
        ? getDb()
            .prepare("SELECT COUNT(*) AS count FROM events WHERE id > ? AND id <= ?")
            .get(afterId, highWater)
        : getDb()
            .prepare(
              "SELECT COUNT(*) AS count FROM events WHERE id > ? AND id <= ? AND migration_id = ?",
            )
            .get(afterId, highWater, migrationId),
    );
    const stale: EventReplayWindow["stale"] =
      afterId > highWater
        ? "cursor_ahead"
        : replayCountRow.count > GLOBAL_EVENT_REPLAY_LIMIT
          ? "replay_limit"
          : null;
    return {
      events,
      highWater,
      stale,
      replayFrom: events[0]?.id ?? null,
    };
  })();
}

export function getMigrationEventReplayWindow(
  migrationId: string,
  afterId: number,
): EventReplayWindow {
  return eventReplayWindow(migrationId, afterId);
}

export function getGlobalEventReplayWindow(afterId: number): EventReplayWindow {
  return eventReplayWindow(null, afterId);
}

function activityKind(eventType: string): ActivityKind {
  switch (eventType) {
    case "complete":
      return "succeeded";
    case "failure":
      return "failed";
    case "restart":
      return "restarted";
    default:
      return "notice";
  }
}

function activitySummary(eventType: string, payload: MigrationEvent["payload"]): string {
  if (eventType === "failure") {
    const detail = "detail" in payload ? payload.detail : undefined;
    return ("error" in payload && payload.error) || detail?.failureReason || "Migration failed";
  }
  if ((eventType === "restart" || eventType === "banner") && "message" in payload) {
    return payload.message;
  }
  return "";
}

export function getRecentActivity(limit = 20): ActivityItem[] {
  const placeholders = ACTIVITY_EVENT_TYPES.map(() => "?").join(", ");
  const rows = getDb()
    .prepare(
      `SELECT e.id AS id, e.migration_id AS migration_id, e.event_type AS event_type,
							e.payload AS payload, e.created_at AS created_at,
							m.source_org AS source_org, m.source_repo AS source_repo
			 FROM events e
			 JOIN migrations m ON m.id = e.migration_id
			 WHERE e.event_type IN (${placeholders})
				 AND m.source_provider IN (${EXECUTABLE_PROVIDER_SQL})
			 ORDER BY e.id DESC LIMIT ?`,
    )
    .all(...ACTIVITY_EVENT_TYPES, limit);
  const activity: ActivityItem[] = [];
  for (const candidate of rows) {
    const parsed = activityRow.safeParse(candidate);
    if (!parsed.success) continue;
    const row = parsed.data;
    const payload = readEventPayload(row);
    if (!payload) continue;
    activity.push({
      id: row.id,
      migrationId: row.migration_id,
      kind: activityKind(row.event_type),
      repo: `${row.source_org}/${row.source_repo}`,
      summary: activitySummary(row.event_type, payload),
      createdAt: row.created_at,
    });
  }
  return activity;
}
