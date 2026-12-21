export const GHES_IMPORT_JOB_PHASES = [
  "pending",
  "exporting",
  "archive_ready",
  "archive_review",
  "transferring",
  "preparing",
  "mapping",
  "mapping_review",
  "importing",
  "auditing",
  "awaiting_verification",
  "unlocking",
  "restoring_grants",
  "succeeded",
  "failed",
  "cancelled",
  "reconciliation_required",
] as const;

export type GhesImportJobPhase = (typeof GHES_IMPORT_JOB_PHASES)[number];

export interface GhesImportJob {
  id: string;
  migrationId: string;
  requiresIdentityAudit?: true;
  verificationMappingSha256?: string;
  phase: GhesImportJobPhase;
  exporterJobId: string | null;
  archivePath: string | null;
  archiveSha256: string | null;
  ghesImportId: string | null;
  sourceWasArchived: boolean | null;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export function isGhesImportJobPhase(value: unknown): value is GhesImportJobPhase {
  return typeof value === "string" && GHES_IMPORT_JOB_PHASES.includes(value as GhesImportJobPhase);
}

export const AFTER_IMPORT_PHASES: readonly string[] = [
  "auditing",
  "unlocking",
  "restoring_grants",
  "succeeded",
];

export const MANUAL_IMPORT_REVIEW =
  "The GHES import outcome requires manual verification on the appliance. Restart is unavailable for this attempt.";
