/**
 * One-line text for a migration event, as the detail page's event log shows it
 * and as the copied failure report records it. The two differ on purpose: the
 * log is read on screen, while the report keeps raw counts and pull requests
 * for a services engineer.
 */
import { formatElapsed } from "$lib/format";
import type { MigrationEvent } from "$lib/migrate/types";

type EventOf<Type extends MigrationEvent["eventType"]> = Extract<
  MigrationEvent,
  { eventType: Type }
>;

// The importer's audit step reads as an error to operators; the log names what it checks.
const LOG_STEP_WORDING = new Map([
  ["Auditing failed GHES import records", "Checking for GHES import errors"],
]);

function failureText(event: EventOf<"failure">): string {
  return event.payload.error || event.payload.detail?.failureReason || "Migration failed";
}

function restartText(event: EventOf<"restart">): string {
  return event.payload.message || "Migration restarted";
}

function logSnapshotText(event: EventOf<"snapshot">): string {
  const current = event.payload.progress.current;
  return `${event.phase ?? ""}: ${current.commits.toLocaleString()} commits, ${current.issues.toLocaleString()} issues`;
}

/** The event-log line for an event on the migration detail page. */
export function describeLogEvent(event: MigrationEvent): string {
  switch (event.eventType) {
    case "step":
      return LOG_STEP_WORDING.get(event.payload.message) ?? (event.payload.message || "");
    case "phase_change":
      return `${event.payload.from} to ${event.payload.to}`;
    case "snapshot":
      return logSnapshotText(event);
    case "complete":
      return `Migration succeeded in ${formatElapsed(event.payload.elapsed)}`;
    case "failure":
      return failureText(event);
    case "banner":
    case "milestone":
      return event.payload.message ?? "";
    case "restart":
      return restartText(event);
  }
}

function reportSnapshotText(event: EventOf<"snapshot">): string {
  const snapshot = event.payload.progress?.current;
  if (!snapshot) return event.phase ?? "";
  return `${event.phase ?? ""} - ${snapshot.commits} commits, ${snapshot.issues} issues, ${snapshot.pullRequests} PRs`;
}

function reportCompleteText(event: EventOf<"complete">): string {
  const elapsed = event.payload.elapsed;
  return `Migration succeeded${elapsed ? ` in ${formatElapsed(elapsed)}` : ""}`;
}

/** The failure-report line for an event; banners carry no detail worth copying. */
export function summarizeReportEvent(event: MigrationEvent): string {
  switch (event.eventType) {
    case "step":
    case "milestone":
      return event.payload.message || "";
    case "phase_change":
      return `${event.payload.from} -> ${event.payload.to}`;
    case "snapshot":
      return reportSnapshotText(event);
    case "complete":
      return reportCompleteText(event);
    case "failure":
      return failureText(event);
    case "restart":
      return restartText(event);
    case "banner":
      return "";
  }
}
