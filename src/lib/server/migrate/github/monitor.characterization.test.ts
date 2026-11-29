import { afterEach, expect, spyOn, test } from "bun:test";
import type { Counts, MigrationEvent } from "$lib/migrate/types";
import type { GitHubClients } from "$lib/server/core/github";
import { __setMonitorDependenciesForTests, monitorRepositoryMigration } from "./monitor";

// Characterization of monitorRepositoryMigration: event order across phases,
// the terminal result for each outcome and the poll-failure limit. These pin
// current behavior before the monitor loop is split into named steps.

const counts: Counts = {
  commits: 5,
  branches: 1,
  tags: 0,
  issues: 0,
  pullRequests: 0,
  releases: 0,
};
const clients = {
  target: {},
  targetGraphql: async () => ({}),
  getTargetToken: async () => "inert-target-token",
} as unknown as GitHubClients;
let restore = () => {};
afterEach(() => restore());

function remote(state: string, migrationLogUrl = "") {
  return {
    state,
    repositoryName: "widget",
    warningsCount: 0,
    failureReason: "bad",
    migrationLogUrl,
  };
}

function config(events: MigrationEvent[], signal?: AbortSignal) {
  return {
    targetApiUrl: "https://api.github.com",
    clients,
    migrationId: "monitored",
    githubMigrationId: "RM_1",
    targetOrg: "acme",
    targetRepo: "widget",
    sourceCounts: counts,
    pollInterval: 0,
    signal,
    emit: (event: MigrationEvent) => events.push(event),
  };
}

test("emits snapshots and one phase change per transition, then a failure with its detail", async () => {
  const states = ["QUEUED", "QUEUED", "IN_PROGRESS", "FAILED"];
  const waits: number[] = [];
  restore = __setMonitorDependenciesForTests({
    getRepositoryMigration: async () => remote(states.shift()!, ""),
    doesRepoExist: async () => false,
    wait: async (milliseconds) => {
      waits.push(milliseconds);
    },
  });
  const events: MigrationEvent[] = [];
  const result = await monitorRepositoryMigration(config(events));
  expect(result).toEqual({ phase: "FAILED", finalCounts: null });
  expect(waits).toEqual([0, 0, 0]);
  expect(events.map((event) => [event.eventType, event.phase])).toEqual([
    ["snapshot", "QUEUED"],
    ["snapshot", "QUEUED"],
    ["phase_change", "EXPORTING"],
    ["snapshot", "EXPORTING"],
    ["phase_change", "FAILED"],
    ["failure", "FAILED"],
  ]);
  expect(events[2]?.payload).toEqual({ from: "QUEUED", to: "EXPORTING" });
  const snapshot = events[1]?.payload as { progress: { previous: unknown }; sourceCounts: Counts };
  expect(snapshot.progress.previous).toMatchObject({ phase: "QUEUED" });
  expect(snapshot.sourceCounts).toEqual(counts);
  expect(events[5]?.payload).toMatchObject({
    detail: { migrationId: "monitored", state: "FAILED", failureReason: "bad", logEntries: [] },
    progress: { previous: { phase: "EXPORTING" } },
  });
});

test("reports an unreadable failure log as a step before the failure event", async () => {
  restore = __setMonitorDependenciesForTests({
    getRepositoryMigration: async () =>
      remote("FAILED", "https://github.com/acme/widget/migration.log"),
    doesRepoExist: async () => false,
    fetch: async () => {
      throw new Error("network");
    },
  });
  const events: MigrationEvent[] = [];
  await monitorRepositoryMigration(config(events));
  expect(events.map((event) => event.eventType)).toEqual(["step", "failure"]);
  expect(events[0]?.payload).toEqual({ message: "Migration log could not be read." });
});

test("a success without authoritative counts keeps the final counts unknown", async () => {
  using warn = spyOn(console, "warn").mockImplementation(() => {});
  restore = __setMonitorDependenciesForTests({
    getRepositoryMigration: async () => remote("SUCCEEDED"),
    doesRepoExist: async () => true,
    getRepoCounts: async () => {
      throw new Error("indexing");
    },
  });
  const events: MigrationEvent[] = [];
  expect(await monitorRepositoryMigration(config(events))).toEqual({
    phase: "SUCCEEDED",
    finalCounts: null,
  });
  expect(events.map((event) => event.eventType)).toEqual(["complete"]);
  expect(warn).toHaveBeenCalledTimes(1);
});

test("stops without a terminal phase when the run is aborted between polls", async () => {
  const controller = new AbortController();
  let polls = 0;
  restore = __setMonitorDependenciesForTests({
    getRepositoryMigration: async () => {
      polls += 1;
      return remote("QUEUED");
    },
    doesRepoExist: async () => false,
    wait: async () => controller.abort(),
  });
  const events: MigrationEvent[] = [];
  expect(await monitorRepositoryMigration(config(events, controller.signal))).toEqual({
    phase: "UNKNOWN",
    finalCounts: null,
  });
  expect(polls).toBe(1);
  expect(events.map((event) => event.eventType)).toEqual(["snapshot"]);
});

test("gives up after ten consecutive poll failures without emitting events", async () => {
  using warn = spyOn(console, "warn").mockImplementation(() => {});
  let polls = 0;
  restore = __setMonitorDependenciesForTests({
    getRepositoryMigration: async () => {
      polls += 1;
      throw new Error("inert upstream diagnostic");
    },
    wait: async () => {},
  });
  const events: MigrationEvent[] = [];
  await expect(monitorRepositoryMigration(config(events))).rejects.toThrow(
    "Monitor: 10 consecutive poll failures; check the target migration ID",
  );
  expect(polls).toBe(10);
  expect(events).toEqual([]);
  expect(warn.mock.calls.at(-1)).toEqual(["Monitor poll error (10/10) - will retry"]);
});
