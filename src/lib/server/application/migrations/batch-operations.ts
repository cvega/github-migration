import { parsePaginationParams } from "$lib/migrate/types";
import { recordOperatorAuditEvent } from "$lib/server/core/auth/audit";
import { batchExists } from "$lib/server/migrate/database/batches";
import {
  BatchCancellationConflict,
  cancelBatch,
  getBatchPaginated,
} from "$lib/server/migrate/manager";
import { operationResult } from "../operation-result";

export function readBatch(id: string, queryParams: URLSearchParams) {
  const batch = getBatchPaginated(id, parsePaginationParams(queryParams));
  return batch
    ? operationResult(batch)
    : operationResult({ error: "Batch not found" }, { status: 404 });
}

export function cancelMigrationBatch(locals: App.Locals, id: string) {
  if (!batchExists(id)) return operationResult({ error: "Batch not found" }, { status: 404 });
  let cancelledCount: number;
  try {
    cancelledCount = cancelBatch(id);
  } catch (error) {
    if (error instanceof BatchCancellationConflict)
      return operationResult({ error: error.message }, { status: 409 });
    throw error;
  }
  recordOperatorAuditEvent(locals, {
    action: "batch.cancelled",
    resourceType: "batch",
    resourceId: id,
    metadata: { cancelledCount },
  });
  return operationResult({ cancelledCount });
}
