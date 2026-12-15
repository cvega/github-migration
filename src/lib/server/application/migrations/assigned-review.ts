import { createHash } from "node:crypto";
import { z } from "zod";
import { assignedLogin } from "$lib/migrate/request-options";
import type { MigrationTargetProfile } from "$lib/migration-target";
import { confirmedUser } from "$lib/server/application/identity-mappings/profile-draft";
import { recordAuditEvent } from "$lib/server/core/auth/audit";
import { getDb } from "$lib/server/core/db";
import { getMigrationTargetClient } from "$lib/server/core/targets";
import type { savedDryRun } from "$lib/server/migrate/database/dry-run-results";

export const personAction = z.strictObject({
  action: z.enum(["lookup", "approve"]),
  sourceIdentity: z.string(),
  login: assignedLogin,
});

type Review = {
  binding: string;
  editable: Set<string>;
  approvals: Map<string, string>;
  expires: number;
  repositories?: ReturnType<typeof savedDryRun>["repositories"];
};

// Only admitted decisions survive a restart. Bound the number and lifetime of open reviews.
const reviews = new Map<string, Review>();

export function boundReview(binding: string, id?: string, person?: z.infer<typeof personAction>) {
  const digest = createHash("sha256").update(binding).digest("hex");
  const saved = id ? reviews.get(id) : undefined;
  if (id && (!saved || saved.binding !== digest || saved.expires <= Date.now()))
    throw new Error("Review mappings again");
  if (person && !saved?.editable.has(person.sourceIdentity)) throw new Error("Person unavailable");
  return { digest, saved };
}

type ReviewPerson = { sourceIdentity: string; editable: boolean };
export function openReview(binding: string, people: ReviewPerson[], existing?: string) {
  if (existing) return existing;
  const reviewId = crypto.randomUUID();
  const editable = new Set(people.filter((p) => p.editable).map((p) => p.sourceIdentity));
  if (reviews.size >= 128) reviews.delete(reviews.keys().next().value!);
  reviews.set(reviewId, { binding, editable, approvals: new Map(), expires: Date.now() + 3600000 });
  return reviewId;
}

export function consumeReview(id?: string) {
  if (id) reviews.delete(id);
}

export async function reviewPerson(
  actorUserId: string,
  review: Review,
  person: z.infer<typeof personAction>,
  target: MigrationTargetProfile,
  revalidate: () => void,
) {
  const candidate = await confirmedUser(getMigrationTargetClient(target), person.login);
  revalidate();
  if (!candidate) throw new Error("Account unavailable");
  if (person.action === "approve") {
    getDb()
      .transaction(() => {
        revalidate();
        recordAuditEvent({
          actorUserId,
          action: "operator.person.approved",
          resourceType: "target",
          resourceId: target.id,
        });
      })
      .immediate();
    review.repositories = undefined;
    review.approvals.set(person.sourceIdentity, candidate.login);
  }
  return { candidate };
}

export async function verifyAssignedPeople(
  target: MigrationTargetProfile,
  people: [string, string][],
  revalidate: () => void,
) {
  const client = getMigrationTargetClient(target);
  for (const login of new Set(people.map(([, login]) => login))) {
    const candidate = await confirmedUser(client, login);
    revalidate();
    if (!candidate) throw new Error("Account unavailable");
  }
}
