import { expect, test } from "bun:test";
import { type BatchImport, importFailureMessage } from "./batch-imports";

const entry: BatchImport = {
  number: 1,
  status: "Failed",
  steps: {
    Export: "Complete",
    Check: "Failed",
    Upload: "Pending",
    Map: "Pending",
    Import: "Pending",
    Unlock: "Pending",
  },
  projects: ["platform"],
  targetOrganization: "engineering",
  host: "ghes.example",
  sizeKb: 1000,
  repositories: [
    { migrationId: "first", source: "platform/first", sizeKb: 500, status: "Failed" },
    { migrationId: "second", source: "platform/second", sizeKb: 500, status: "In export" },
  ],
};

test("uses singular and plural copy for missing repositories", () => {
  expect(importFailureMessage({ kind: "missing", repositories: ["platform/first"] }, entry)).toBe(
    "platform/first was requested but isn't in the export, so nothing from this import was uploaded. Check that the source credential can read platform/first, then restart the import, or restart it without platform/first.",
  );
  expect(
    importFailureMessage(
      { kind: "missing", repositories: ["platform/first", "platform/second"] },
      entry,
    ),
  ).toBe(
    "2 requested repositories aren't in the export, so nothing from this import was uploaded. Check that the source credential can read them, then restart the import, or restart it without them.",
  );
});

test("reports the offending extra repository or points to preflight errors on rows", () => {
  expect(importFailureMessage({ kind: "unexpected", repository: "platform/extra" }, entry)).toBe(
    "The export for this import contains platform/extra, which wasn't requested, so nothing was uploaded. Restart the import. If this repeats, the export is incomplete; report it.",
  );
  expect(importFailureMessage({ kind: "preflight", count: 1 }, entry)).toBe(
    "Nothing from this import was uploaded because 1 of its repositories can't be imported. Each one's reason is on its row.",
  );
});

test("limits mapping names to five and reports locked repositories from confirmed outcomes", () => {
  expect(
    importFailureMessage(
      { kind: "mapping", subject: "people", names: ["a", "b", "c", "d", "e", "f"] },
      entry,
    ),
  ).toBe(
    "6 people in this import aren't mapped on ghes.example: a, b, c, d, e and 1 more. Nothing has been imported. Map them, then continue the import.",
  );
  expect(importFailureMessage({ kind: "mapping", subject: "teams", names: ["ops"] }, entry)).toBe(
    "1 team in this import isn't mapped on ghes.example: ops. Nothing has been imported. Map them, then continue the import.",
  );
  expect(importFailureMessage({ kind: "after-start", lockedCount: 1 }, entry)).toBe(
    "This import stopped after it started on ghes.example. 1 of 2 repositories exist there and stay locked. Ask an administrator to check the import on ghes.example before continuing.",
  );
});
