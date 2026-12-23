import { z } from "zod";
import type { AuthUser, UserRole } from "$lib/auth-user";
import { tryParsePersistedRequestOptions } from "$lib/migrate/request-options";
import type { Migration, MigrationEvent } from "$lib/migrate/types";
import type { VerificationReview } from "$lib/migrate/verification";
import { recordAuditEvent } from "$lib/server/core/auth/audit";
import { findUserById } from "$lib/server/core/auth/users";
import { getDb, queryOne } from "$lib/server/core/db";
import type { GhesTargetConnectionConfig } from "$lib/server/core/ghes-target";
import type { GhesImportJob } from "../ghes/job";
import { type recordedGrants, verifiedGrant } from "../ghes/restore-team-grants";
import { activeMigrationRuns, type Claims } from "../runs/active";
import { insertEvent } from "./events";
import {
  groupedImportMembers,
  hasAdmittedImportMembership,
  isGroupedImportMember,
  ownedImportDigest,
} from "./grouped-imports";
import { getGhesImportJobByMigrationId } from "./import-jobs";
import { getMigration, hasContradictoryRouteEvidence, hasSavedRemoteWork } from "./migrations";

function verificationTarget(leader: Migration, config: GhesTargetConnectionConfig) {
  return {
    profileId: leader.targetProfileId,
    apiUrl: leader.targetApiUrl,
    org: leader.targetOrg,
    webUrl: config.profile.webUrl,
    sshHost: config.sshHost,
    sshPort: config.sshPort,
    sshHostFingerprint: config.sshHostFingerprint,
    remoteDirectory: config.remoteDirectory,
  };
}

export function holdsForVerification(migration: Migration): boolean {
  return tryParsePersistedRequestOptions(migration.requestOptions)?.holdForVerification === true;
}

const VERIFICATION_HOLD_MESSAGE =
  "GHES import passed its checks and is awaiting verification before unlock.";

function verificationProof(
  job: GhesImportJob,
  attempt: string,
  config: GhesTargetConnectionConfig,
  remoteArchivePath: string,
  members: Migration[],
  grants: ReturnType<typeof recordedGrants>,
) {
  const leader = members[0]!;
  const { archivePath, archiveSha256, ghesImportId, verificationMappingSha256 } = job;
  if (!archivePath || !archiveSha256 || !ghesImportId || !verificationMappingSha256)
    throw new Error("GHES verification evidence is incomplete");
  const checkedAt = new Date().toISOString();
  const memberDigest = ownedImportDigest(members);
  return {
    attempt,
    checkedAt,
    guid: ghesImportId,
    target: verificationTarget(leader, config),
    members: members.map(({ id, startedAt, sourceOrg, sourceRepo, targetRepo }) => ({
      id,
      startedAt,
      sourceOrg,
      sourceRepo,
      targetRepo,
    })),
    memberDigest,
    archive: { path: archivePath, sha256: archiveSha256, remotePath: remoteArchivePath },
    audit: {
      failedRecords: 0,
      mappingSha256: verificationMappingSha256,
      checkedTeams: !!job.requiresIdentityAudit,
    },
    grants,
    sourceWasArchived: job.sourceWasArchived,
  };
}

export function saveVerificationHold(
  job: GhesImportJob,
  attempt: string,
  config: GhesTargetConnectionConfig,
  remoteArchivePath: string,
  members: Migration[],
  grants: ReturnType<typeof recordedGrants>,
) {
  const proof = verificationProof(job, attempt, config, remoteArchivePath, members, grants);
  const db = getDb();
  // Keep the settled proof and all member states atomic. Live claims continue to
  // occupy the appliance until the executor disconnects and its promise settles.
  return db
    .transaction(() => {
      const current = members.map(({ id }) => getMigration(id));
      if (
        !current.every(
          (m): m is Migration => m !== null && (m.state === "pending" || m.state === "running"),
        ) ||
        ownedImportDigest(current) !== proof.memberDigest ||
        current.some((m, i) => m.startedAt !== members[i]!.startedAt)
      )
        throw new Error("GHES verification membership changed");
      const saved = db
        .query(`UPDATE ghes_import_jobs SET phase = 'awaiting_verification',
      verification_hold = ?, updated_at = ?, failure_reason = NULL
      WHERE id = ? AND migration_id = ? AND phase = 'auditing' AND slot_attempt = ?
        AND runner_binding IS NULL AND ghes_import_id = ? AND archive_path = ?
        AND archive_sha256 = ? AND verification_mapping_sha256 = ? AND requires_identity_audit = ?`)
        .run(
          JSON.stringify(proof),
          proof.checkedAt,
          job.id,
          job.migrationId,
          attempt,
          proof.guid,
          proof.archive.path,
          proof.archive.sha256,
          proof.audit.mappingSha256,
          Number(proof.audit.checkedTeams),
        );
      if (saved.changes !== 1) throw new Error("GHES verification checkpoint changed");
      const holdMember = db.query(
        "UPDATE migrations SET state = 'awaiting_verification', failure_reason = NULL WHERE id = ?",
      );
      return members.map(({ id }) => {
        holdMember.run(id);
        const event: MigrationEvent = {
          migrationId: id,
          eventType: "step",
          phase: null,
          payload: { executorPhase: "awaiting_verification", message: VERIFICATION_HOLD_MESSAGE },
          createdAt: proof.checkedAt,
        };
        event.id = insertEvent(event);
        return event;
      });
    })
    .immediate();
}

const proofSchema = z.object({
  attempt: z.string().min(1),
  checkedAt: z.iso.datetime(),
  guid: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{7,127}$/),
  target: z.object({
    profileId: z.string(),
    apiUrl: z.string(),
    org: z.string(),
    webUrl: z.url(),
    sshHost: z.string(),
    sshPort: z.number().int(),
    sshHostFingerprint: z.string(),
    remoteDirectory: z.string(),
  }),
  members: z
    .array(
      z.object({
        id: z.string(),
        startedAt: z.string(),
        sourceOrg: z.string(),
        sourceRepo: z.string(),
        targetRepo: z.string(),
      }),
    )
    .nonempty(),
  memberDigest: z.string(),
  archive: z.object({ path: z.string(), sha256: z.string(), remotePath: z.string() }),
  audit: z.object({
    failedRecords: z.literal(0),
    mappingSha256: z.string(),
    checkedTeams: z.boolean(),
  }),
  grants: z.array(verifiedGrant),
  sourceWasArchived: z.boolean().nullable(),
});
const approvalSchema = z.object({
  token: z.string(),
  actorUserId: z.string(),
  approvedAt: z.iso.datetime(),
});
const rowSchema = z.object({
  verification_hold: z.string(),
  verification_approval: z.string().nullable(),
  verification_unlock_claimed_at: z.string().nullable(),
  slot_attempt: z.string().nullable(),
  runner_binding: z.string().nullable(),
});

export function nextVerification() {
  return queryOne(
    getDb().query(`SELECT migration_id AS id FROM ghes_import_jobs
    WHERE phase = 'awaiting_verification' AND verification_approval IS NOT NULL
      AND verification_unlock_claimed_at IS NULL AND failure_reason IS NULL
    ORDER BY updated_at, migration_id LIMIT 1`),
    z.object({ id: z.string() }),
  )?.id;
}

export function readVerification(id: string) {
  const leader = isGroupedImportMember(id) ? groupedImportMembers(id)[0] : id;
  if (!leader) return null;
  const job = getGhesImportJobByMigrationId(leader);
  const row = queryOne(
    getDb().query(`SELECT verification_hold, verification_approval,
    verification_unlock_claimed_at, slot_attempt, runner_binding FROM ghes_import_jobs
    WHERE migration_id = ? AND verification_hold IS NOT NULL`),
    rowSchema,
    leader,
  );
  if (!job || !row) return null;
  const proof = proofSchema.parse(JSON.parse(row.verification_hold));
  if (proof.members[0]?.id !== leader || !proof.members.some((member) => member.id === id))
    return null;
  return {
    job,
    proof,
    row,
    token: Bun.SHA256.hash(row.verification_hold, "hex"),
    approval: row.verification_approval
      ? approvalSchema.parse(JSON.parse(row.verification_approval))
      : null,
  };
}

type Verification = NonNullable<ReturnType<typeof readVerification>>;
type TargetConfig = (profile: string) => GhesTargetConnectionConfig;
type Authorize = (member: Migration) => boolean;
type VerificationActor = Pick<AuthUser, "id" | "role">;

function attestedMembers(saved: Verification) {
  const { job, proof } = saved;
  const grouped = isGroupedImportMember(job.migrationId);
  const ids = grouped ? groupedImportMembers(job.migrationId) : [job.migrationId];
  const members = ids.map(getMigration);
  if (
    ids.length !== proof.members.length ||
    !members.every((m, i): m is Migration => {
      const recorded = proof.members[i]!;
      return (
        m?.state === "awaiting_verification" &&
        m.id === recorded.id &&
        m.startedAt === recorded.startedAt &&
        !hasContradictoryRouteEvidence(m.id) &&
        (i === 0 || !hasSavedRemoteWork(m.id))
      );
    }) ||
    ownedImportDigest(members) !== proof.memberDigest ||
    (grouped && !hasAdmittedImportMembership(members))
  )
    return null;
  return checkpointMatches(saved) ? members : null;
}

function checkpointMatches({ job, proof, row }: Verification) {
  return (
    job.phase === "awaiting_verification" &&
    !job.failureReason &&
    !row.runner_binding &&
    !row.verification_unlock_claimed_at &&
    row.slot_attempt === proof.attempt &&
    job.ghesImportId === proof.guid &&
    job.archivePath === proof.archive.path &&
    job.archiveSha256 === proof.archive.sha256 &&
    job.sourceWasArchived === proof.sourceWasArchived &&
    job.verificationMappingSha256 === proof.audit.mappingSha256 &&
    !!job.requiresIdentityAudit === proof.audit.checkedTeams
  );
}

function exactTarget(saved: Verification, leader: Migration, config: GhesTargetConnectionConfig) {
  return (
    config.profile.apiUrl === leader.targetApiUrl &&
    JSON.stringify(verificationTarget(leader, config)) === JSON.stringify(saved.proof.target)
  );
}

function authorizedMembers(
  saved: Verification,
  actor: string,
  authorize: Authorize,
  sessionRole?: UserRole,
) {
  const user = findUserById(actor);
  const members = attestedMembers(saved);
  if (
    !user?.isActive ||
    user.mustChangePassword ||
    (sessionRole !== undefined && sessionRole !== user.role) ||
    !members
  )
    return null;
  return members.every(
    (member) => (user.role === "admin" || member.ownerUserId === actor) && authorize(member),
  )
    ? members
    : null;
}

export function canApproveVerification(
  saved: Verification,
  actor: VerificationActor,
  config: TargetConfig,
  authorize: Authorize,
) {
  if (saved.approval || activeMigrationRuns.retiring) return false;
  const leader = authorizedMembers(saved, actor.id, authorize, actor.role)?.[0];
  return !!leader && exactTarget(saved, leader, config(leader.targetProfileId));
}

export function approvedVerificationMembers(saved: Verification, authorize: Authorize) {
  return saved.approval?.token === saved.token
    ? authorizedMembers(saved, saved.approval.actorUserId, authorize)
    : null;
}

export function approveVerification(
  id: string,
  token: string,
  actor: VerificationActor,
  config: TargetConfig,
  authorize: Authorize,
) {
  const db = getDb();
  return db
    .transaction(() => {
      const saved = readVerification(id);
      if (
        !saved ||
        saved.token !== token ||
        !canApproveVerification(saved, actor, config, authorize)
      )
        return false;
      const approvedAt = new Date().toISOString();
      db.run("UPDATE ghes_import_jobs SET verification_approval = ?, updated_at = ? WHERE id = ?", [
        JSON.stringify({ token, actorUserId: actor.id, approvedAt }),
        approvedAt,
        saved.job.id,
      ]);
      recordAuditEvent(
        {
          actorUserId: actor.id,
          action: "migration.verification.approved",
          resourceType: "migration",
          resourceId: saved.job.migrationId,
          createdAt: new Date(approvedAt),
        },
        db,
      );
      return true;
    })
    .immediate();
}

export function claimVerificationSend(
  id: string,
  claims: Claims,
  config: GhesTargetConnectionConfig,
  authorize: Authorize,
  send: boolean,
  currentConfig: TargetConfig,
) {
  const db = getDb();
  return db
    .transaction(() => {
      const saved = readVerification(id);
      const members = saved && approvedVerificationMembers(saved, authorize);
      const leader = members?.[0];
      if (
        !saved ||
        !members ||
        !leader ||
        !exactTarget(saved, leader, currentConfig(leader.targetProfileId)) ||
        !exactTarget(saved, leader, config) ||
        claims.length !== members.length ||
        claims.some(
          (claim, i) =>
            claim.id !== members[i]!.id ||
            claim.signal.aborted ||
            activeMigrationRuns.signalFor(claim.id, claim.token) !== claim.signal,
        )
      )
        throw new Error("Verification authorization or import changed");

      if (!send) return { job: saved.job, proof: saved.proof };

      // Once committed, even a process loss before SSH/runner receives the
      // request cannot establish that unlock was never sent.
      const now = new Date().toISOString();
      db.run(
        `UPDATE ghes_import_jobs SET verification_unlock_claimed_at = ?, phase = 'unlocking',
      updated_at = ? WHERE id = ?`,
        [now, now, saved.job.id],
      );
      const running = db.query("UPDATE migrations SET state = 'running' WHERE id = ?");
      for (const member of members) running.run(member.id);
      return { job: saved.job, proof: saved.proof };
    })
    .immediate();
}

export function retainUnclaimedVerification(claims: Claims) {
  const db = getDb();
  return db
    .transaction(() => {
      const saved = readVerification(claims[0]!.id);
      const members = saved && attestedMembers(saved);
      if (
        !saved?.approval ||
        saved.approval.token !== saved.token ||
        !members ||
        members.length !== claims.length ||
        members.some((member, i) => member.id !== claims[i]!.id)
      )
        return false;

      // Only an intact hold with no durable send claim can accept a new
      // approval. Rotate its token and retain the original approval in audit.
      db.run(
        `UPDATE ghes_import_jobs SET verification_approval = NULL,
        verification_hold = json_set(verification_hold, '$.approvalNonce', ?),
        updated_at = ? WHERE id = ?`,
        [crypto.randomUUID(), new Date().toISOString(), saved.job.id],
      );
      return true;
    })
    .immediate();
}

export function verificationMemberIds(id: string) {
  const saved = readVerification(id);
  const members = saved && attestedMembers(saved);
  if (members) return members.map((member) => member.id);
  getDb().run("UPDATE ghes_import_jobs SET failure_reason = ? WHERE migration_id = ?", [
    "GHES verification checkpoint changed before unlock.",
    id,
  ]);
  return [];
}

export function verificationReview(
  saved: Verification,
  canApprove: boolean,
  visible = (_id: string) => true,
): VerificationReview {
  const { job, proof, row, approval } = saved;
  const leader = getMigration(job.migrationId);
  let status: VerificationReview["status"] = "awaiting_verification";
  if (leader?.state === "succeeded") status = "succeeded";
  else if (leader?.state === "reconciliation_required" || job.failureReason)
    status = "reconciliation_required";
  else if (row.verification_unlock_claimed_at) status = "unlocking";
  else if (approval) status = "approved";
  return {
    status,
    guid: proof.guid,
    checkedAt: proof.checkedAt,
    target: {
      host: new URL(proof.target.webUrl).host,
      organization: proof.target.org,
      repositories: proof.members
        .filter((member) => visible(member.id))
        .map((member) => member.targetRepo),
    },
    audit: { failedRecords: proof.audit.failedRecords, checkedTeams: proof.audit.checkedTeams },
    pendingGrants:
      status === "succeeded"
        ? []
        : proof.grants
            .filter((g) => visible(g.migrationId))
            .map((g) => ({
              repository: g.targetRepo,
              team: g.targetTeam,
              permission: g.permission,
            })),
    approval:
      canApprove && approval
        ? { actorUserId: approval.actorUserId, approvedAt: approval.approvedAt }
        : null,
    token: canApprove && status === "awaiting_verification" ? saved.token : null,
  };
}
