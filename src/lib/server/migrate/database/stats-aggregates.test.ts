import { expect, test } from "bun:test";
import {
  bandSizes,
  countBatchMigrations,
  countByState,
  recentWindow,
  summarizeDirections,
  summarizeDurations,
  summarizeFailures,
  summarizeSizes,
  summarizeWarnings,
  throughputByDay,
  topOrganizations,
} from "./stats-aggregates";
import type { StatisticsRow } from "./stats-rows";

const success: StatisticsRow = {
  id: "one",
  started_at: "2026-08-01",
  completed_at: "2026-08-02",
  state: "succeeded",
  source_provider: "gitlab",
  source_api_url: "https://gitlab.example/api/v4",
  target_platform: "ghes",
  source_org: "org",
  source_repo: "repo",
  warnings_count: 2,
  source_size_kb: 102400,
  elapsed_seconds: 12,
  failure_reason: null,
  batch_id: "batch",
};
const failed: StatisticsRow = {
  ...success,
  id: "two",
  state: "failed",
  completed_at: "2026-08-04",
  failure_reason: "error",
  warnings_count: 0,
};
const rows = [success, failed];

test("state rates exclude runs awaiting reconciliation", () => {
  expect(countByState([...rows, { ...success, state: "reconciliation_required" }])).toMatchObject({
    total: 3,
    outcomes: 2,
    needsReview: 1,
    successRate: 50,
  });
});
test("warnings distinguish affected runs from the total", () => {
  expect(summarizeWarnings(rows)).toEqual({ total: 2, withWarnings: 1 });
});
test("organizations on separate instances have distinct counts", () => {
  expect(
    topOrganizations([...rows, { ...success, source_api_url: "other" }]).map(({ host, count }) => ({
      host,
      count,
    })),
  ).toEqual([
    { host: "gitlab.example", count: 2 },
    { host: "other", count: 1 },
  ]);
});
test("directions count cancelled runs as finished and exclude their durations", () => {
  expect(summarizeDirections([...rows, { ...success, state: "cancelled" }])[0]).toMatchObject({
    total: 3,
    finished: 3,
    outcomes: 2,
    rate: 50,
    duration: { timedCount: 1 },
  });
});
test("successful durations track timing coverage and repository records", () => {
  const result = summarizeDurations([...rows, { ...success, elapsed_seconds: null }], 2);
  expect(result.duration).toMatchObject({ totalSeconds: 12, timedCount: 1, eligibleCount: 2 });
  expect(result.records.fastest).toEqual({ repo: "org/repo", seconds: 12 });
});
test("successful size totals exclude invalid values", () => {
  expect(summarizeSizes([...rows, { ...success, source_size_kb: -1 }], 2)).toMatchObject({
    sizeUnavailableCount: 1,
    data: { totalKb: 102400, eligibleCount: 2, sizedCount: 1 },
  });
});
test("size band cutoffs include failures in rates", () => {
  expect(bandSizes(rows).find((group) => group.band === "M")).toMatchObject({
    outcomes: 2,
    rate: 50,
    duration: { timedCount: 1 },
  });
});
test("untimed failure reasons have no measured duration", () => {
  expect(
    summarizeFailures([{ ...failed, elapsed_seconds: null }], 1).failuresByReason[0],
  ).toMatchObject({ reason: "error", totalSeconds: null, timedCount: 0, share: 100 });
});
test("batch counts distinguish distinct IDs from failed members", () => {
  expect(countBatchMigrations([...rows, { ...failed, batch_id: null }])).toEqual({
    batches: 1,
    batchFailures: 1,
  });
});
test("daily throughput includes intervening idle days", () => {
  expect(
    throughputByDay(rows).throughput.map((day) => [day.date, day.succeeded, day.failed]),
  ).toEqual([
    ["2026-08-02", 1, 0],
    ["2026-08-03", 0, 0],
    ["2026-08-04", 0, 1],
  ]);
});
test("recent volume compares UTC calendar windows", () => {
  expect(recentWindow(rows, new Date("2026-08-09"))).toMatchObject({
    completed: 1,
    failed: 1,
    previousCompleted: 1,
    volumeChangePct: 0,
  });
});
