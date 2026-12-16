import { z } from "zod";
import { recordAuditEvent } from "$lib/server/core/auth/audit";
import { getDb } from "$lib/server/core/db";
import { getMigrationTargetClient, requireMigrationTargetProfile } from "$lib/server/core/targets";
import { LOCAL_ARCHIVE_REVIEW_SQL } from "$lib/server/migrate/database/columns";
import { localReviewDecisions } from "$lib/server/migrate/database/grouped-imports";
import { getOwnedMigration } from "$lib/server/migrate/database/migrations";
import { hashArchive } from "$lib/server/migrate/exporters/docker";
import { archiveApprovals } from "$lib/server/migrate/ghes/archive-approvals";
import { activeMigrationRuns } from "$lib/server/migrate/runs/active";
import { confirmedUser } from "../identity-mappings/profile-draft";
import { personAction } from "./assigned-review";

const input = z.union([
  z.strictObject({}),
  z.strictObject({ binding: z.string(), person: personAction }),
]);

function review(owner: string, id: string) {
  const leader = getOwnedMigration(owner, id);
  if (
    !leader ||
    activeMigrationRuns.retiring ||
    !getDb()
      .query(`SELECT 1 FROM migrations JOIN ghes_import_jobs job ON job.migration_id=migrations.id
      WHERE migrations.id=? AND state='reconciliation_required'
      AND (migrations.owned_import_digest IS NULL OR job.source_was_archived IS NULL)
      AND job.slot_attempt IS NULL AND ${LOCAL_ARCHIVE_REVIEW_SQL}`)
      .get(id)
  )
    throw new Error("Unavailable");
  const archive = archiveApprovals(leader);
  if (archive?.job.phase !== "archive_review") throw new Error("Unavailable");
  const { binding, active, repositories, job } = archive;
  const missing = localReviewDecisions(leader)!;
  const people = missing.flatMap((row) =>
    row.kind === "user" && row.key
      ? [{ sourceIdentity: row.key, editable: archive.teamFree && active.has(row.key) }]
      : [],
  );
  const target = requireMigrationTargetProfile(leader.targetProfileId);
  const data = {
    binding,
    repositories,
    host: new URL(target.apiUrl).host,
    organization: leader.targetOrg,
    people,
    adminRequired:
      !archive.teamFree || people.length !== missing.length || people.some((p) => !p.editable),
  };
  return { data, job, target, approved: archive.people };
}

// Page data carries only the opaque checkpoint. Verify the bytes and disclose
// unresolved identities only when the operator opens the review.
export function archiveReviewBinding(owner: string, id: string) {
  try {
    const { data } = review(owner, id);
    return data.people.some((person) => person.editable) ? data.binding : undefined;
  } catch {
    return undefined;
  }
}

export async function reviewArchive(owner: string, id: string, body: unknown, signal: AbortSignal) {
  const parsed = input.parse(body);
  const initial = review(owner, id);
  const { job, data } = initial;
  function revalidate() {
    const current = review(owner, id);
    if (JSON.stringify(current.data) !== JSON.stringify(data)) throw new Error("Review changed");
    return current;
  }
  if (
    "person" in parsed &&
    (parsed.binding !== data.binding ||
      !data.people.some((p) => p.editable && p.sourceIdentity === parsed.person.sourceIdentity))
  )
    throw new Error("Person unavailable");
  async function verifyExport() {
    if ((await hashArchive(job.archivePath!, signal)) !== job.archiveSha256)
      throw new Error("Export changed");
    revalidate();
  }
  await verifyExport();
  if (!("person" in parsed)) return data;
  const { person } = parsed;
  const candidate = await confirmedUser(getMigrationTargetClient(initial.target), person.login);
  if (!candidate) throw new Error("Account unavailable");
  revalidate();
  if (person.action === "approve") await verifyExport();
  getDb()
    .transaction(() => {
      const { approved } = revalidate();
      if (person.action !== "approve") return;
      approved.set(person.sourceIdentity, candidate.login);
      getDb().run("UPDATE ghes_import_jobs SET archive_approvals=? WHERE id=?", [
        JSON.stringify({ binding: data.binding, people: [...approved] }),
        job.id,
      ]);
      recordAuditEvent({
        actorUserId: owner,
        action: "operator.person.approved",
        resourceType: "migration",
        resourceId: id,
      });
    })
    .immediate();
  return { candidate };
}
