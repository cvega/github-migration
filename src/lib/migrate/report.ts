/**
 * Builds the plain-text "failure report" a user can copy to share migration
 * context with a services engineer. Shared by the migration card and the
 * failure-detail panel so the format stays identical.
 */
import { formatDateTime, formatElapsed, formatRepoSize } from "$lib/format";
import { summarizeReportEvent } from "$lib/migrate/event-summary";
import type { FailureDetail, LogEntry, Migration, MigrationEvent } from "$lib/migrate/types";

/**
 * The shared header block: repo identity, IDs, timing, auth, and failure
 * reason. Callers may append extra sections (errors, warnings, event log).
 */
export function buildMigrationReportLines(m: Migration): string[] {
  return [
    "GitHub Migration — Failure Report",
    "==================================",
    `Source repo:        ${m.sourceOrg}/${m.sourceRepo}`,
    `Target repo:        ${m.targetOrg}/${m.targetRepo}`,
    `Source API URL:     ${m.sourceApiUrl}`,
    `Migration ID:       ${m.id}`,
    `GHEC migration ID:  ${m.githubMigrationId ?? "(not assigned)"}`,
    `Batch ID:           ${m.batchId ?? "(none)"}`,
    `State:              ${m.state}`,
    `Failure reason:     ${m.failureReason ?? "(none)"}`,
    `Started:            ${formatDateTime(m.startedAt)}`,
    `Completed:          ${m.completedAt ? formatDateTime(m.completedAt) : "(n/a)"}`,
    `Elapsed:            ${formatElapsed(m.elapsedSeconds)}`,
    `Source size:        ${m.sourceSizeKb != null ? formatRepoSize(m.sourceSizeKb) : "(unknown)"}`,
    `Auth mode:          ${m.authMode ?? "(unknown)"}`,
    `Warnings:           ${m.warningsCount}`,
    `Migration log:      ${m.migrationLogUrl ?? "(none)"}`,
  ];
}

/** Convenience: the header block joined into a ready-to-copy string. */
export function buildMigrationReport(m: Migration): string {
  return buildMigrationReportLines(m).join("\n");
}

/** Importer log entries of one severity, as the failure panel lists them. */
export function logEntriesOfSeverity(
  detail: FailureDetail,
  severity: "ERROR" | "WARNING",
): LogEntry[] {
  return (detail.logEntries || []).filter((entry) => entry.severity === severity);
}

function logEntrySection(title: string, entries: LogEntry[]): string[] {
  if (entries.length === 0) return [];
  return [
    "",
    `${title} (${entries.length}):`,
    ...entries.map((entry) => `  [${entry.modelName}] ${entry.message}`),
  ];
}

function eventLogSection(events: MigrationEvent[]): string[] {
  if (events.length === 0) return [];
  return [
    "",
    `Event log (${events.length}):`,
    ...events.map((event) => {
      const message = summarizeReportEvent(event);
      return `  ${formatDateTime(event.createdAt)}  ${event.eventType}${message ? `: ${message}` : ""}`;
    }),
  ];
}

/** The full failure report: the header block, importer errors and warnings, and the event log. */
export function buildFailureDetailReport(
  migration: Migration,
  detail: FailureDetail,
  events: MigrationEvent[],
): string {
  return [
    ...buildMigrationReportLines(migration),
    ...logEntrySection("Errors", logEntriesOfSeverity(detail, "ERROR")),
    ...logEntrySection("Warnings", logEntriesOfSeverity(detail, "WARNING")),
    ...eventLogSection(events),
  ].join("\n");
}
