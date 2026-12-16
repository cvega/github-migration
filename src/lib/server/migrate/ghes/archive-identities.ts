import { z } from "zod";
import { tryParsePersistedRequestOptions } from "$lib/migrate/request-options";
import type { Migration } from "$lib/migrate/types";
import { listIdentityMappings } from "../database/identity-mappings";
import { reportedKey, sourceIdentityText } from "../source-identity";
import { archiveApprovals } from "./archive-approvals";

export const archivedIdentity = z.object({
  kind: z.enum(["user", "team"]),
  key: z.string().nullable(),
});
export type ArchivedIdentity = z.infer<typeof archivedIdentity>;

export function archiveIdentity(
  migration: Migration,
  base: string,
  kind: ArchivedIdentity["kind"],
  url: unknown,
): ArchivedIdentity {
  const sourceKind = identitySourceKind(migration, kind);
  const key =
    typeof url === "string" ? reportedKey(sourceKind, migration.sourceApiUrl, url, base) : null;
  return { kind, key };
}

export function identitySourceKind(migration: Migration, kind: ArchivedIdentity["kind"]) {
  return `ghe-migrator:${migration.sourceProvider}${kind === "team" ? ":team" : ""}`;
}

export const teamReview =
  "Ask an administrator to approve people. This export contains teams that could grant access.";

type Person = { target: string; requireSuspended?: boolean; assigned?: boolean };
export function admittedPeople(migration: Migration) {
  const saved = tryParsePersistedRequestOptions(migration.requestOptions);
  const people = new Map<string, Person>();
  for (const [source, target] of archiveApprovals(migration)?.people ?? [])
    people.set(source, { target, assigned: true });
  if (migration.ownerUserId)
    for (const [source, target] of saved?.assignedPeople ?? [])
      people.set(source, { target, assigned: true });
  for (const [source, target] of saved?.policyPeople ?? [])
    people.set(source, { target, requireSuspended: target !== "ghost" });
  return people;
}

export function missingArchiveDecisions(migration: Migration, identities: ArchivedIdentity[]) {
  const teams = identities.some((row) => row.kind === "team");
  const approved = new Set(
    listIdentityMappings(
      migration.targetApiUrl,
      migration.targetOrg,
      new URL(migration.sourceApiUrl).origin,
    )
      .filter((row) => row.status === "approved" && row.targetLogin)
      .map((row) => `${row.sourceKind}\0${row.sourceIdentity}`),
  );
  // A team requires independent approval of every delegated key, even if a member
  // appears only in team records. Keep the actual archive evidence unchanged.
  const missing: MissingIdentity[] = [];
  for (const [key, person] of admittedPeople(migration)) {
    const id = `${identitySourceKind(migration, "user")}\0${key}`;
    if (teams && person.assigned && !approved.has(id))
      missing.push({ kind: "user", key, adminRequired: true });
    approved.add(id);
  }
  for (const row of identities)
    if (!row.key || !approved.has(`${identitySourceKind(migration, row.kind)}\0${row.key}`))
      missing.push(row);
  return missing;
}

type MissingIdentity = ArchivedIdentity & { adminRequired?: boolean };
export function archiveReviewMessage(missing: MissingIdentity[]) {
  if (missing.some((row) => row.adminRequired)) return teamReview;
  const names = (["user", "team"] as const).flatMap((kind) => {
    const rows = missing.filter((row) => row.kind === kind);
    if (!rows.length) return [];
    const subject =
      kind === "team"
        ? rows.length === 1
          ? "team"
          : "teams"
        : rows.length === 1
          ? "person"
          : "people";
    return [
      `${rows.length} ${subject} in this export ${rows.length === 1 ? "has" : "have"} no decision: ${rows.map((row) => sourceIdentityText("ghe-migrator:", row.key ?? "")).join(", ")}.`,
    ];
  });
  return `${names.join(" ")} Nothing was uploaded and the export is kept. Decide on them, then continue.`;
}
