import type { Counts, MigrationEvent, MigrationState, Snapshot } from "$lib/migrate/types";
import { isTerminalMigrationState } from "$lib/migration-state";
import { getDb } from "$lib/server/core/db";
import { insertEvent } from "../database/events";
import { getMigration, updateMigrationState } from "../database/migrations";
import type { MigrationEventEmitter } from "../github/monitor";
import { activeMigrationRuns, type Claims } from "./active";

export function emitNativeStep(
  emit: MigrationEventEmitter,
  migrationId: string,
  message: string,
): void {
  emit({
    migrationId,
    eventType: "step",
    phase: null,
    payload: { message },
    createdAt: new Date().toISOString(),
  });
}

const migrationSubscribers = new Map<string, Set<ReadableStreamDefaultController<string>>>();
const globalSubscribers = new Set<ReadableStreamDefaultController<string>>();

export function insertLifecycleStep(migrationId: string, message: string): MigrationEvent {
  const event: MigrationEvent = {
    migrationId,
    eventType: "step",
    phase: null,
    payload: { message },
    createdAt: new Date().toISOString(),
  };
  event.id = insertEvent(event);
  return event;
}

export function subscribeToMigrationEvents(
  migrationId: string,
  controller: ReadableStreamDefaultController<string>,
): () => void {
  let subscribers = migrationSubscribers.get(migrationId);
  if (!subscribers) {
    subscribers = new Set();
    migrationSubscribers.set(migrationId, subscribers);
  }
  subscribers.add(controller);
  return () => {
    migrationSubscribers.get(migrationId)?.delete(controller);
    if (migrationSubscribers.get(migrationId)?.size === 0) {
      migrationSubscribers.delete(migrationId);
    }
  };
}

export function subscribeToGlobalMigrationEvents(
  controller: ReadableStreamDefaultController<string>,
): () => void {
  globalSubscribers.add(controller);
  return () => globalSubscribers.delete(controller);
}

export function broadcastMigrationEvent(migrationId: string, event: MigrationEvent): void {
  const idLine = event.id != null ? `id: ${event.id}\n` : "";
  const data = `${idLine}data: ${JSON.stringify(event)}\n\n`;
  const subscribers = migrationSubscribers.get(migrationId);
  if (subscribers) {
    for (const controller of subscribers) {
      try {
        controller.enqueue(data);
      } catch {
        subscribers.delete(controller);
      }
    }
  }
  for (const controller of globalSubscribers) {
    try {
      controller.enqueue(data);
    } catch {
      globalSubscribers.delete(controller);
    }
  }
}

export function closeMigrationEventStream(migrationId: string, state: MigrationState): void {
  const subscribers = migrationSubscribers.get(migrationId);
  if (!subscribers) return;
  const data = `data: ${JSON.stringify({ type: "done", state })}\n\n`;
  for (const controller of subscribers) {
    try {
      controller.enqueue(data);
      controller.close();
    } catch {
      // The client already disconnected.
    }
  }
  migrationSubscribers.delete(migrationId);
}

type Payload<T extends MigrationEvent["eventType"]> = Extract<
  MigrationEvent,
  { eventType: T }
>["payload"];

function targetCounts(snapshot: Snapshot): Counts {
  const { commits, branches, tags, issues, pullRequests, releases } = snapshot;
  return { commits, branches, tags, issues, pullRequests, releases };
}

function projectCompletion(id: string, payload: Payload<"complete">): void {
  const snapshot = payload.progress.current;
  updateMigrationState(id, "succeeded", {
    completedAt: new Date().toISOString(),
    elapsedSeconds: payload.elapsed,
    sourceCounts: payload.sourceCounts ?? undefined,
    warningsCount: snapshot.warningsCount,
    migrationLogUrl: snapshot.migrationLogUrl || undefined,
    targetCounts: snapshot.countsAuthoritative ? targetCounts(snapshot) : null,
  });
}

function projectFailure(id: string, payload: Payload<"failure">): void {
  updateMigrationState(id, "failed", {
    failureReason:
      payload.detail?.failureReason ||
      payload.error ||
      "Migration executor reported failure without a reason",
    completedAt: new Date().toISOString(),
  });
}

function projectStep(
  id: string,
  state: MigrationState | undefined,
  payload: Payload<"step">,
): void {
  if (state === "cancelling") return;
  const next = state === "pending" ? "running" : (state ?? "running");
  if (next !== state || payload.counts)
    updateMigrationState(id, next, payload.counts ? { sourceCounts: payload.counts } : {});
}

function projectSnapshot(
  id: string,
  state: MigrationState | undefined,
  payload: Payload<"snapshot">,
): void {
  if (state && (state === "cancelling" || isTerminalMigrationState(state))) return;
  const snapshot = payload.progress.current;
  const extra: Parameters<typeof updateMigrationState>[2] = {};
  if (snapshot.warningsCount > 0) extra.warningsCount = snapshot.warningsCount;
  if (snapshot.migrationLogUrl) extra.migrationLogUrl = snapshot.migrationLogUrl;
  if (snapshot.countsAuthoritative) extra.targetCounts = targetCounts(snapshot);
  if (payload.sourceCounts) extra.sourceCounts = payload.sourceCounts;
  updateMigrationState(id, "running", extra);
}

function persistEvent(id: string, event: MigrationEvent): void {
  event.id = insertEvent(event);
  const state = getMigration(id)?.state;
  if (state === "cancelling" && (event.eventType === "complete" || event.eventType === "failure")) {
    updateMigrationState(id, "reconciliation_required", {
      failureReason: "Migration settled remotely while cancellation was pending",
      completedAt: new Date().toISOString(),
    });
    return;
  }
  switch (event.eventType) {
    case "complete":
      projectCompletion(id, event.payload);
      break;
    case "failure":
      projectFailure(id, event.payload);
      break;
    case "step":
      projectStep(id, state, event.payload);
      break;
    case "snapshot":
      projectSnapshot(id, state, event.payload);
      break;
  }
}

export function emitGroupedStep(claims: Claims, event: MigrationEvent) {
  if (
    event.eventType !== "step" ||
    claims.some(
      (c) =>
        !activeMigrationRuns.owns(c.id, c.token) || activeMigrationRuns.isRetired(c.id, c.token),
    )
  )
    return;
  const events = claims.map(({ id }) => ({ ...event, migrationId: id }));
  getDb()
    .transaction(() => {
      for (const step of events) persistEvent(step.migrationId, step);
    })
    .immediate();
  for (const step of events) broadcastMigrationEvent(step.migrationId, step);
}

export function createMigrationEventHandler(
  id: string,
  runToken: symbol,
): (event: MigrationEvent) => void {
  return (event: MigrationEvent) => {
    if (!activeMigrationRuns.owns(id, runToken)) return;
    // An executor unwinding from retirement is not reporting a real outcome.
    if (activeMigrationRuns.isRetired(id, runToken) && event.eventType !== "complete") return;

    const current = getMigration(id);
    const postSuccessArchive =
      event.eventType === "step" && event.payload.postTerminal?.operation === "source_archive";
    if (
      current &&
      isTerminalMigrationState(current.state) &&
      !(current.state === "succeeded" && postSuccessArchive)
    ) {
      return;
    }

    getDb().transaction(() => persistEvent(id, event))();
    broadcastMigrationEvent(id, event);
  };
}
