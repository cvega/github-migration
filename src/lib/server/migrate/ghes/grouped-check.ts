import { tryParsePersistedRequestOptions } from "$lib/migrate/request-options";
import type { Migration, MigrationEvent } from "$lib/migrate/types";
import { getDb } from "$lib/server/core/db";
import { insertEvent } from "../database/events";
import { groupedImportMembers, pauseGroupedMapping } from "../database/grouped-imports";
import { discoverIdentityMapping, listIdentityMappings } from "../database/identity-mappings";
import {
  getGhesImportJobByMigrationId,
  updateGhesImportJobCheckpoint,
} from "../database/import-jobs";
import {
  getMigration,
  hasContradictoryRouteEvidence,
  hasSavedRemoteWork,
  updateMigrationState,
} from "../database/migrations";
import type { ExporterSourceProvider } from "../exporters/worker";
import { activeMigrationRuns, type Claims } from "../runs/active";
import { broadcastMigrationEvent } from "../runs/events";
import {
  type ArchivedIdentity,
  archiveIdentity,
  archiveReviewMessage,
  identitySourceKind,
  missingArchiveDecisions,
} from "./archive-identities";
import { checkGroupedArchive } from "./grouped-archive";
import type { GhesImportJob } from "./job";

export function claimedGroupMembers(claims: Claims, provider: ExporterSourceProvider) {
  const ids = groupedImportMembers(claims[0]?.id ?? "");
  if (!ids.length || ids.length !== claims.length)
    throw new Error("Shared import claim is missing");
  return ids.map((id, index) => {
    const claim = claims[index]!;
    const member = getMigration(id);
    if (
      claim.id !== id ||
      !activeMigrationRuns.owns(id, claim.token) ||
      member?.sourceProvider !== provider ||
      !["pending", "running"].includes(member.state)
    )
      throw new Error("Shared import claim changed");
    return member;
  });
}

export function groupedRepositories(members: Migration[]) {
  return members.map((member) => ({
    path: `${member.sourceOrg}/${member.sourceRepo}`,
    visibility:
      tryParsePersistedRequestOptions(member.requestOptions)?.targetRepoVisibility ??
      ("private" as const),
  }));
}

function requireLocalCheckpoint(leader: string, job: GhesImportJob, members: Migration[]) {
  const current = getGhesImportJobByMigrationId(leader);
  if (
    current?.id !== job.id ||
    !["archive_ready", "archive_review"].includes(current.phase) ||
    current.ghesImportId !== null ||
    current.archivePath !== job.archivePath ||
    current.archiveSha256 !== job.archiveSha256 ||
    members.some(
      (m) => hasContradictoryRouteEvidence(m.id) || (m.id !== leader && hasSavedRemoteWork(m.id)),
    ) ||
    !getDb()
      .query(`SELECT 1 FROM migrations WHERE id = ? AND
        (pipeline_step IS NULL OR pipeline_step IN ('preflight','source_export','source_export_ready'))`)
      .get(leader)
  )
    throw new Error("Shared import checkpoint changed before upload");
}

function unreadableArchive(signal: AbortSignal) {
  signal.throwIfAborted();
  return {
    message: "The shared export could not be read. Nothing was uploaded. Restart the import.",
    problems: new Map<string, string>(),
    missing: [] as string[],
  };
}

function recordArchiveFailure(
  job: GhesImportJob,
  members: Migration[],
  result: ReturnType<typeof unreadableArchive>,
  events: MigrationEvent[],
) {
  updateGhesImportJobCheckpoint(job.id, "failed", { failureReason: result.message });
  const completedAt = new Date().toISOString();
  for (const m of members) {
    const path = `${m.sourceOrg}/${m.sourceRepo}`;
    const problem = result.problems.get(path) ?? null;
    getDb()
      .query(
        "UPDATE migration_batch_items SET archive_missing = ?, archive_problem = ? WHERE migration_id = ?",
      )
      .run(Number(result.missing.includes(path)), problem, m.id);
    const event: MigrationEvent = {
      migrationId: m.id,
      eventType: "failure",
      phase: "FAILED",
      payload: { error: problem ?? result.message },
      createdAt: completedAt,
    };
    event.id = insertEvent(event);
    events.push(event);
    updateMigrationState(m.id, "failed", {
      failureReason: problem ?? result.message,
      completedAt,
    });
  }
}

export function checkDecisions(
  migration: Migration,
  all: ArchivedIdentity[],
  standalone = false,
  occupied?: string | null,
) {
  const missing = missingArchiveDecisions(migration, all);
  if (!missing.length && !occupied) return null;
  for (const row of missing) {
    if (row.key)
      discoverIdentityMapping(
        migration.targetApiUrl,
        migration.targetOrg,
        identitySourceKind(migration, row.kind),
        row.key,
      );
  }
  const reason = occupied ?? archiveReviewMessage(missing);
  pauseGroupedMapping(migration.id, null, reason, all, standalone);
  return reason;
}

function separateTargets(migration: Migration, identities: ArchivedIdentity[]) {
  const keys = new Set(identities.filter((row) => row.kind === "user").map((row) => row.key));
  const mappings = listIdentityMappings(
    migration.targetApiUrl,
    migration.targetOrg,
    new URL(migration.sourceApiUrl).origin,
  );
  return new Set(
    mappings.flatMap((m) =>
      m.status === "approved" &&
      m.decision === "separate" &&
      m.sourceKind === identitySourceKind(migration, "user") &&
      keys.has(m.sourceIdentity) &&
      m.targetLogin
        ? [m.targetLogin]
        : [],
    ),
  );
}

// Only logins actually checked against the target can pass the final synchronous upload guard.
export async function checkSeparateTargets(
  migration: Migration,
  identities: ArchivedIdentity[],
  exists: (login: string) => Promise<boolean>,
) {
  const free = new Set<string>();
  for (const login of separateTargets(migration, identities))
    if ((await exists(login).catch(() => undefined)) === false) free.add(login);
  return () => {
    for (const login of separateTargets(migration, identities)) {
      if (free.has(login)) continue;
      return `The kept-separate login ${login} was not confirmed free on GHES. Review its mapping before upload. The export is kept.`;
    }
    return null;
  };
}

function localArchiveJob(leader: string) {
  const job = getGhesImportJobByMigrationId(leader);
  if (
    !job ||
    !["archive_ready", "archive_review"].includes(job.phase) ||
    !job.archivePath ||
    job.ghesImportId !== null
  )
    throw new Error("Shared import requires a local archive before upload");
  return job;
}

// Separate from the prepared-GUID mapping check: only the leader's local archive
// may establish that nothing was uploaded. Recheck claims and checkpoints after I/O.
export async function checkGroupedExportBeforeUpload(
  claims: Claims,
  sourceProvider: ExporterSourceProvider,
  sourceWebUrl: string,
  targetWebUrl: string,
  exists: (login: string) => Promise<boolean>,
) {
  const members = claimedGroupMembers(claims, sourceProvider);
  const leader = members[0]!.id;
  const job = localArchiveJob(leader);
  const signal = AbortSignal.any(claims.map((claim) => claim.signal));
  const identities = new Map<string, ArchivedIdentity>();
  function visitIdentity(kind: ArchivedIdentity["kind"], url: unknown) {
    const row = archiveIdentity(members[0]!, sourceWebUrl, kind, url);
    identities.set(`${kind}\0${row.key ?? url}`, row);
  }
  const result = await checkGroupedArchive(
    job.archivePath!,
    {
      sourceProvider,
      sourceWebUrl,
      targetWebUrl,
      visitIdentity,
      repositories: groupedRepositories(members),
    },
    signal,
  ).catch(() => unreadableArchive(signal));
  function validate() {
    signal.throwIfAborted();
    claimedGroupMembers(claims, sourceProvider);
    requireLocalCheckpoint(leader, job, members);
  }
  const all = [...identities.values()];
  const checkFree = !result.message
    ? await checkSeparateTargets(members[0]!, all, exists)
    : undefined;
  const check = () => checkDecisions(members[0]!, all, false, checkFree?.());
  const events: MigrationEvent[] = [];
  getDb()
    .transaction(() => {
      validate();
      if (!result.message) {
        result.message = check();
        return;
      }
      recordArchiveFailure(job, members, { ...result, message: result.message }, events);
    })
    .immediate();
  for (const event of events) broadcastMigrationEvent(event.migrationId, event);
  function allowUpload() {
    return getDb()
      .transaction(() => {
        validate();
        return !check();
      })
      .immediate();
  }
  return { ...result, allowUpload };
}
