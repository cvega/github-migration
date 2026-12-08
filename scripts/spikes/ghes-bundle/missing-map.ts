// Read a real prepared GUID's reports and withhold one mapping before any import call.
import { readFileSync } from "node:fs";
import {
  type ApprovedIdentity,
  getGhesIdentityConflicts,
  getGhesPendingDecisions,
} from "../../../src/lib/server/migrate/ghes/mapping";

const [prefix, provider] = process.argv.slice(2);
const conflicts = readFileSync(`${prefix}.conflicts`, "utf8");
const records = readFileSync(`${prefix}.records`, "utf8");
function decisions(kind: "user" | "team") {
  const approved = new Map<string, ApprovedIdentity>();
  for (const csv of [records, conflicts]) {
    for (const key of getGhesIdentityConflicts(csv, kind))
      approved.set(key, { target: "fixture-target", decision: "map" });
  }
  return approved;
}
const users = decisions("user"),
  teams = decisions("team");
const kind = provider === "gitlab" ? "ghe-migrator:gitlab" : "ghe-migrator:bitbucket-server";
const before = getGhesPendingDecisions(conflicts, records, users, teams, kind);
const withheld = users.keys().next().value;
if (!withheld || before.length !== 0) throw Error("Could not establish complete input");
users.delete(withheld);
const after = getGhesPendingDecisions(conflicts, records, users, teams, kind);
if (after.length !== 1 || after[0]?.sourceIdentity !== withheld)
  throw Error("Expected one missing mapping");
console.log("Pending decisions: 0 with all recorded identities, 1 with one user withheld");
