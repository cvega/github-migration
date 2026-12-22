import { error } from "@sveltejs/kit";
import { z } from "zod";
import type { VerificationApprovalRequest } from "$lib/migrate/verification";
import { requireUser } from "$lib/server/core/auth/authorization";
import { getGhesTargetConnectionConfig } from "$lib/server/core/ghes-target";
import { getMigration } from "$lib/server/migrate/database/migrations";
import {
  approveVerification,
  canApproveVerification,
  readVerification,
  verificationReview,
} from "$lib/server/migrate/database/verification-hold";
import { authorizeHeldMigration, drainQueue } from "$lib/server/migrate/manager";
import { getVisibleJob } from "../self-service/visible-jobs";

const approvalInput: z.ZodType<VerificationApprovalRequest> = z.strictObject({
  token: z.string().regex(/^[0-9a-f]{64}$/),
});

function operatorApprovalToken(
  saved: NonNullable<ReturnType<typeof readVerification>>,
  userId: string,
) {
  try {
    if (
      canApproveVerification(
        saved,
        { id: userId, role: "operator" },
        getGhesTargetConnectionConfig,
        authorizeHeldMigration,
      )
    )
      return saved.token;
  } catch {
    // A changed route or assignment removes the action while preserving the scoped receipt.
  }
  return null;
}

export function readMigrationVerification(id: string, locals: App.Locals) {
  requireUser(locals);
  if (!locals.authEnabled) error(403, "Authentication required for verification review.");
  const review = loadMigrationVerification(id, locals);
  if (!review) error(404, "Verification review unavailable.");
  return review;
}

export function loadMigrationVerification(id: string, locals: App.Locals) {
  const user = locals?.user;
  if (!locals?.authEnabled || !user) return null;
  const admin = user.role === "admin";
  const visible = (memberId: string) => admin || !!getVisibleJob(user.id, memberId);
  if (!visible(id)) return null;
  const saved = readVerification(id);
  if (!saved) return null;
  const review = verificationReview(saved, admin, visible);
  if (
    !admin &&
    review.status === "awaiting_verification" &&
    review.target.repositories.length === saved.proof.members.length
  )
    return { ...review, token: operatorApprovalToken(saved, user.id) };
  if (review.status !== "reconciliation_required" || saved.job.phase !== "restoring_grants")
    return review;
  // The restoration checkpoint carries a recovery message before each grant write.
  if (getMigration(saved.job.migrationId)?.state === "running")
    return { ...review, status: "unlocking" as const };
  return { ...review, grantRestorationFailed: true };
}

export function approveMigrationVerification(id: string, locals: App.Locals, body: unknown) {
  const user = requireUser(locals);
  if (!locals.authEnabled) error(403, "Authentication required for verification approval.");
  const input = approvalInput.safeParse(body);
  if (!input.success) error(400, "Supply the verification token.");
  let approved: boolean;
  try {
    approved = approveVerification(
      id,
      input.data.token,
      user,
      getGhesTargetConnectionConfig,
      authorizeHeldMigration,
    );
  } catch {
    approved = false;
  }
  if (!approved) error(409, "Verification approval is no longer available. Reload the import.");
  drainQueue();
  return { queued: true } as const;
}
