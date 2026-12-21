import type { PipelineStep } from "$lib/migrate/types";
import type { GhesImportJobPhase } from "../ghes/job";

// Classify the entire durable vocabulary. Adding a checkpoint to an executor
// requires a decision here, including read-only steps reached after a write.
const pipeline = {
  preflight: "local",
  archiving: "local", // Cloud-source placeholder. GHES exports checkpoint source_export first.
  source_export: "native-export",
  source_export_ready: "native-export",
  archive_upload: "ghec-write",
  ghec_starting: "ghec-write",
  monitoring: "review",
  post_migration: "review",
} satisfies Record<PipelineStep, "local" | "ghec-write" | "native-export" | "review">;

// Every exporter job is evidence. Its phase determines which remote identity,
// if any, is sufficient to continue without starting a new export or import.
const appliance = {
  pending: "review",
  exporting: "exporter",
  archive_review: "review",
  archive_ready: "exporter",
  transferring: "exporter",
  preparing: "guid",
  mapping_review: "review",
  mapping: "review",
  importing: "review",
  auditing: "guid",
  awaiting_verification: "held",
  unlocking: "guid",
  restoring_grants: "review",
  succeeded: "guid",
  failed: "review",
  cancelled: "review",
  reconciliation_required: "review",
} satisfies Record<GhesImportJobPhase, "exporter" | "guid" | "review" | "held">;

function keysWithValue<T>(steps: Record<string, T>, value: T): string {
  return Object.entries(steps)
    .filter(([, classification]) => classification === value)
    .map(([key]) => `'${key}'`)
    .join(", ");
}

export const NATIVE_EXPORT_STEP_SQL = `pipeline_step IN (${keysWithValue(pipeline, "native-export")})`;
export const GHEC_WRITE_STEP_SQL = `pipeline_step IN (${keysWithValue(pipeline, "ghec-write")})`;
export const REMOTE_WRITE_STEP_SQL = `(pipeline_step IN (${keysWithValue(pipeline, "review")}) OR ${NATIVE_EXPORT_STEP_SQL} OR ${GHEC_WRITE_STEP_SQL})`;
export const RESUMABLE_GHES_JOB_SQL = `(
  (job.phase IN (${keysWithValue(appliance, "exporter")}) AND COALESCE(job.exporter_job_id, '') != '')
  OR (job.phase IN (${keysWithValue(appliance, "guid")}) AND COALESCE(job.ghes_import_id, '') != '')
)`;
