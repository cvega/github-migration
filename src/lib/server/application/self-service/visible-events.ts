import type { MigrationEvent, Snapshot } from "$lib/migrate/types";
import { MIGRATION_PHASES } from "$lib/migrate/types";
import { getMigrationEventReplayWindow } from "$lib/server/migrate/database/events";
import { getVisibleJob } from "./visible-jobs";

function snapshot(value: Snapshot): Snapshot {
  return { ...value, failureReason: "", migrationLogUrl: "", migrationState: value.phase };
}

type EventOf<T extends MigrationEvent["eventType"]> = Extract<MigrationEvent, { eventType: T }>;
type Common = Pick<MigrationEvent, "id" | "createdAt" | "migrationId" | "phase">;

const KNOWN_EXECUTOR_PHASES = [
  "archive_ready",
  "transferring",
  "preparing",
  "mapping",
  "auditing",
  "awaiting_verification",
  "unlocking",
];

/** Snapshots keep their counts but drop provider state text and signed log URLs. */
function presentProgress(event: EventOf<"snapshot" | "complete">) {
  const { progress } = event.payload;
  return {
    sourceCounts: event.payload.sourceCounts,
    progress: {
      ...progress,
      current: snapshot(progress.current),
      previous: progress.previous && snapshot(progress.previous),
    },
  };
}

/** Only executor phases we name are shown; any other step text is replaced. */
function presentStep(common: Common, event: EventOf<"step">): MigrationEvent {
  const phase = event.payload.executorPhase;
  const known = phase && KNOWN_EXECUTOR_PHASES.includes(phase);
  return {
    ...common,
    eventType: "step",
    payload: known
      ? { executorPhase: phase, message: phase.replace("_", " ") }
      : { message: "Migration step recorded" },
  };
}

// Preserve the progress rail and quantitative snapshots without exposing arbitrary
// provider text, credentials in errors, or pre-signed artifact URLs.
function present(event: MigrationEvent): MigrationEvent {
  const common: Common = {
    id: event.id,
    createdAt: event.createdAt,
    migrationId: event.migrationId,
    phase: event.phase && MIGRATION_PHASES.includes(event.phase) ? event.phase : null,
  };
  switch (event.eventType) {
    case "snapshot":
      return { ...common, eventType: "snapshot", payload: presentProgress(event) };
    case "complete":
      return {
        ...common,
        eventType: "complete",
        payload: { ...presentProgress(event), elapsed: event.payload.elapsed },
      };
    case "phase_change":
      return { ...common, eventType: "phase_change", payload: event.payload };
    case "failure":
      return { ...common, eventType: "failure", payload: {} };
    case "step":
      return presentStep(common, event);
    case "restart":
      return {
        ...common,
        eventType: "restart",
        payload: { message: "Migration restarted", previousState: event.payload.previousState },
      };
    case "banner":
      return { ...common, eventType: "banner", payload: { message: "Migration update" } };
    case "milestone":
      return {
        ...common,
        eventType: "milestone",
        payload: { message: "Migration milestone reached" },
      };
  }
}

export function getVisibleDetail(userId: string, id: string) {
  const migration = getVisibleJob(userId, id);
  if (!migration) return null;
  const { events, highWater } = getMigrationEventReplayWindow(id, 0);
  return { migration, events: events.map(present), eventCursor: highWater };
}
