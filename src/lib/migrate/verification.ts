import type { BatchListItem } from "./types";

export interface VerificationApprovalRequest {
  token: string;
}

export interface VerificationReview {
  status:
    | "awaiting_verification"
    | "approved"
    | "unlocking"
    | "succeeded"
    | "reconciliation_required";
  guid: string;
  checkedAt: string;
  target: { host: string; organization: string; repositories: string[] };
  audit: { failedRecords: number; checkedTeams: boolean };
  pendingGrants: { repository: string; team: string; permission: "pull" | "push" | "admin" }[];
  approval: { actorUserId: string; approvedAt: string } | null;
  token: string | null;
  grantRestorationFailed?: boolean;
}

export function destinationUnlockMessage(hold: boolean): string {
  return hold
    ? "After the import passes its checks, the destination stays locked until an administrator approves unlock."
    : "After the import passes its checks, the destination unlocks automatically.";
}

export const verificationLabels: Record<VerificationReview["status"], string> = {
  awaiting_verification: "Awaiting verification",
  approved: "Unlock approved and queued",
  unlocking: "Unlock in progress",
  succeeded: "Verification complete",
  reconciliation_required: "Needs an administrator",
};

export function awaitingVerificationCount(batch: BatchListItem): number {
  if (batch.targetPlatform !== "ghes") return 0;
  return (
    batch.totalCount -
    (batch.queuedCount +
      batch.pendingCount +
      batch.runningCount +
      batch.cancellingCount +
      batch.succeededCount +
      batch.failedCount +
      batch.cancelledCount +
      batch.reconciliationRequiredCount)
  );
}
