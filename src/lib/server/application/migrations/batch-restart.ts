import {
  parseValidatedBody,
  validateAuthAvailable,
} from "$lib/server/application/migration-policy";
import { recordOperatorAuditEvent } from "$lib/server/core/auth/audit";
import { batchExists } from "$lib/server/migrate/database/batches";
import { restartBatch } from "$lib/server/migrate/manager";
import { restartMigrationSchema, validateBody } from "$lib/server/migrate/schemas";
import { operationResult } from "../operation-result";

export async function restartMigrationBatch(locals: App.Locals, id: string, request: Request) {
  if (!batchExists(id)) return operationResult({ error: "Batch not found" }, { status: 404 });
  const parsed = await parseValidatedBody(request, (data) =>
    validateBody(restartMigrationSchema, data),
  );
  if ("failure" in parsed) return parsed.failure;
  const result = restartBatch(id, parsed.body, validateAuthAvailable, locals?.user?.id ?? null);
  recordOperatorAuditEvent(locals, {
    action: "batch.restarted",
    resourceType: "batch",
    resourceId: id,
    metadata: { restartedCount: result.restarted },
  });
  return operationResult(result);
}
