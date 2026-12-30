import { afterEach, beforeEach, expect, test } from "bun:test";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { mappingKey } from "$lib/source/mapping-key";
import { saveDryRun, savedDryRun } from "./dry-run-results";
import { migrateStore } from "./schema";

beforeEach(() => initStore(":memory:", [migrateStore]));
afterEach(closeStore);

const member = {
  sourceRepo: "group/repo",
  targetRepo: "repo",
  source: "readable",
  targetName: "available",
  visibility: "allowed",
  people: { coverage: "exact", missing: 1, lookupUnavailable: false },
  teams: { coverage: "exact", missing: 0 },
  status: "blocked",
};
const mappingEvidence = [
  {
    repositories: [member.sourceRepo],
    identities: [
      { kind: "user" as const, key: mappingKey("https://gitlab.example/api/v4", "commenter") },
    ],
  },
];

test("stores mapping keys for the owner without retaining archive paths", () => {
  const id = saveDryRun("owner", {}, "route", [member], mappingEvidence);
  expect(savedDryRun(id, "owner").mappingEvidence).toEqual(mappingEvidence);
  expect(() => savedDryRun(id, "other")).toThrow("Dry run unavailable");
  expect(() =>
    saveDryRun(
      "owner",
      {},
      "route",
      [member],
      [{ ...mappingEvidence[0], archivePath: "/tmp/archive.tar.gz" }],
    ),
  ).toThrow();
});

test("refuses evidence for different or repeated repositories on write and read", () => {
  const wrong = [{ ...mappingEvidence[0], repositories: ["group/other"] }];
  expect(() => saveDryRun("owner", {}, "route", [member], wrong)).toThrow("selection mismatch");
  expect(() =>
    saveDryRun("owner", {}, "route", [member], [...mappingEvidence, ...mappingEvidence]),
  ).toThrow("selection mismatch");
  const id = saveDryRun("owner", {}, "route", [member], mappingEvidence);
  getDb()
    .query("UPDATE dry_run_results SET mapping_evidence=? WHERE id=?")
    .run(JSON.stringify(wrong), id);
  expect(() => savedDryRun(id, "owner")).toThrow("selection mismatch");
});
