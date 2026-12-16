import { tryParsePersistedRequestOptions } from "$lib/migrate/request-options";
import type { Migration, MigrationEvent } from "$lib/migrate/types";
import { getDb } from "$lib/server/core/db";
import { insertEvent } from "../database/events";
import { groupedImportMembers, pauseGroupedMapping } from "../database/grouped-imports";
import { discoverIdentityMapping } from "../database/identity-mappings";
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
import { grantArchiveDigest, recordMissingTeamGrants } from "./bitbucket-grants";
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
  sha?: string,
) {
  const missing = missingArchiveDecisions(migration, all);
  if (!missing.length) return null;
  for (const row of missing) {
    if (row.key && !row.adminRequired)
      discoverIdentityMapping(
        migration.targetApiUrl,
        migration.targetOrg,
        identitySourceKind(migration, row.kind),
        row.key,
      );
  }
  const reason = archiveReviewMessage(missing);
  pauseGroupedMapping(
    migration.id,
    null,
    reason,
    all,
    standalone,
    migration.ownerUserId ? sha : undefined,
  );
  return reason;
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

function groupIdentities(leader: Migration, sourceWebUrl: string) {
  const identities = new Map<string, ArchivedIdentity>();
  const grants = grantArchiveDigest(leader);
  const digest = grants ?? (leader.ownerUserId ? new Bun.CryptoHasher("sha256") : undefined);
  const teams = new Map<unknown, unknown>();
  function visitIdentity(kind: ArchivedIdentity["kind"], url: unknown, record: unknown) {
    if (grants && kind === "team") teams.set(url, teams.has(url) ? null : record);
    const row = archiveIdentity(leader, sourceWebUrl, kind, url);
    identities.set(`${kind}\0${row.key ?? url}`, row);
  }
  return { grants, digest, teams, visitIdentity, identities };
}

// Separate from the prepared-GUID mapping check: only the leader's local archive
// may establish that nothing was uploaded. Recheck claims and checkpoints after I/O.
export async function checkGroupedExportBeforeUpload(
  claims: Claims,
  sourceProvider: ExporterSourceProvider,
  sourceWebUrl: string,
  targetWebUrl: string,
) {
  const members = claimedGroupMembers(claims, sourceProvider);
  const leader = members[0]!.id;
  const job = localArchiveJob(leader);
  const signal = AbortSignal.any(claims.map((claim) => claim.signal));
  const archive = groupIdentities(members[0]!, sourceWebUrl);
  const result = await checkGroupedArchive(
    job.archivePath!,
    {
      sourceProvider,
      sourceWebUrl,
      targetWebUrl,
      visitIdentity: archive.visitIdentity,
      digest: archive.digest,
      repositories: groupedRepositories(members),
    },
    signal,
  ).catch(() => unreadableArchive(signal));
  const archiveHash = archive.digest?.digest("hex");
  function validate() {
    signal.throwIfAborted();
    claimedGroupMembers(claims, sourceProvider);
    requireLocalCheckpoint(leader, job, members);
  }
  const check = () => {
    if (job.phase === "archive_review" && archiveHash && archiveHash !== job.archiveSha256)
      throw new Error("The kept export changed before upload");
    return checkDecisions(members[0]!, [...archive.identities.values()], false, archiveHash);
  };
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
  const repositories = "members" in result ? result.members.map((m) => m.repository) : [];
  function allowUpload() {
    return getDb()
      .transaction(() => {
        validate();
        if (check()) return false;
        if (archiveHash && archive.grants)
          recordMissingTeamGrants(job, archiveHash, members, repositories, archive.teams);
        return true;
      })
      .immediate();
  }
  return { ...result, allowUpload };
}
