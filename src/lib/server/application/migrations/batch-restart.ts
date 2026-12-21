import { tryParsePersistedRequestOptions } from "$lib/migrate/request-options";
import {
  parseValidatedBody,
  rejectUnauthenticatedHold,
  validateAuthAvailable,
} from "$lib/server/application/migration-policy";
import { recordOperatorAuditEvent } from "$lib/server/core/auth/audit";
import { batchExists, getBatchMigrations } from "$lib/server/migrate/database/batches";
import { restartBatch } from "$lib/server/migrate/manager";
import { restartMigrationSchema, validateBody } from "$lib/server/migrate/schemas";
import { operationResult } from "../operation-result";

export async function restartMigrationBatch(locals: App.Locals, id: string, request: Request) {
  if (!batchExists(id)) return operationResult({ error: "Batch not found" }, { status: 404 });
  const parsed = await parseValidatedBody(request, (data) =>
    validateBody(restartMigrationSchema, data),
  );
  if ("failure" in parsed) return parsed.failure;
  if (!locals?.authEnabled || !locals.user) {
    const holds = getBatchMigrations(id, "restart").some(
      (member) => tryParsePersistedRequestOptions(member.requestOptions)?.holdForVerification,
    );
    const denied = rejectUnauthenticatedHold(locals, holds);
    if (denied) return denied;
  }
  const result = restartBatch(id, parsed.body, validateAuthAvailable, locals?.user?.id ?? null);
  recordOperatorAuditEvent(locals, {
    action: "batch.restarted",
    resourceType: "batch",
    resourceId: id,
    metadata: { restartedCount: result.restarted },
  });
  return operationResult(result);
}
