import { z } from "zod";
import {
  parseValidatedBody,
  rejectUnauthenticatedHold,
  validateAuthAvailable,
} from "$lib/server/application/migration-policy";
import { parseJsonBody } from "$lib/server/application/request-body";
import { restartOwnJob } from "$lib/server/application/self-service/jobs";
import { recordOperatorAuditEvent } from "$lib/server/core/auth/audit";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import { publicFailureMessage, safeErrorReason } from "$lib/server/core/safe-error";
import { VisibilityError } from "$lib/server/core/target-visibility";
import { isGroupedImportMember } from "$lib/server/migrate/database/grouped-imports";
import { getMigration } from "$lib/server/migrate/database/migrations";
import { MigrationRestartConflict, restart } from "$lib/server/migrate/manager";
import { restartMigrationSchema, validateBody } from "$lib/server/migrate/schemas";
import { restartValidationInput } from "$lib/server/migrate/validate";
import { operationResult } from "../operation-result";

const ownedRestartSchema = restartMigrationSchema
  .pick({ targetRepoVisibility: true })
  .extend({ withoutMissing: z.boolean().optional() })
  .strict();

export async function restartMigration(locals: App.Locals, id: string, request: Request) {
  if (locals?.user?.role === "operator")
    return restartAssignedMigration(locals.user.id, id, request);
  requireAdminIfAuthEnabled(locals);
  const existing = getMigration(id);
  const schema =
    existing?.ownerUserId && isGroupedImportMember(id)
      ? ownedRestartSchema
      : restartMigrationSchema.extend({ withoutMissing: z.boolean().optional() });
  const parsed = await parseValidatedBody(request, (data) => validateBody(schema, data));
  if ("failure" in parsed) return parsed.failure;
  if (!existing) return operationResult({ error: "Migration not found" }, { status: 404 });
  const { withoutMissing, ...options } = parsed.body;
  const input = restartValidationInput(existing, options);
  const denied = rejectUnauthenticatedHold(locals, input.holdForVerification);
  if (denied) return denied;
  const authError = validateAuthAvailable(input);
  if (authError) return operationResult({ error: authError }, { status: 400 });
  try {
    const migration = restart(id, options, locals?.user?.id ?? null, withoutMissing);
    recordOperatorAuditEvent(locals, {
      action: "migration.restarted",
      resourceType: "migration",
      resourceId: migration.id,
    });
    return operationResult(migration);
  } catch (error) {
    if (error instanceof VisibilityError)
      return operationResult({ error: error.message }, { status: 400 });
    if (error instanceof MigrationRestartConflict)
      return operationResult({ error: error.message }, { status: 409 });
    if (error instanceof Error && error.message === "Migration not found") {
      return operationResult({ error: "Migration not found" }, { status: 404 });
    }
    console.error(`[api] Failed to restart migration ${id}:`, safeErrorReason(error));
    return operationResult(
      { error: publicFailureMessage(error, "Internal server error") },
      { status: 500 },
    );
  }
}

async function restartAssignedMigration(userId: string, id: string, request: Request) {
  const parsed = await parseJsonBody(request);
  if ("error" in parsed) return operationResult({ error: parsed.error }, { status: parsed.status });
  const options = ownedRestartSchema.safeParse(parsed.data);
  if (!options.success)
    return operationResult(
      { error: "Operator restarts use only the assigned route" },
      { status: 400 },
    );
  try {
    restartOwnJob(userId, id, options.data.targetRepoVisibility, options.data.withoutMissing);
    return operationResult({ status: "restarted" });
  } catch (error) {
    if (error instanceof VisibilityError)
      return operationResult({ error: error.message }, { status: 400 });
    return operationResult({ error: "Migration is unavailable for restart" }, { status: 404 });
  }
}
