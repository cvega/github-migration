import type { parsePaginationParams } from "$lib/migrate/types";
import {
  parseValidatedBody,
  rejectUnauthenticatedHold,
  validateAuthAvailable,
} from "$lib/server/application/migration-policy";
import { recordOperatorAuditEvent } from "$lib/server/core/auth/audit";
import { publicFailureMessage, safeErrorReason } from "$lib/server/core/safe-error";
import { targetAdministrationError } from "$lib/server/core/target-organizations";
import { VisibilityError } from "$lib/server/core/target-visibility";
import {
  listMigrationsPaginated,
  searchMigrationsPaginated,
} from "$lib/server/migrate/database/migrations";
import { start } from "$lib/server/migrate/manager";
import { createMigrationSchema, validateBody } from "$lib/server/migrate/schemas";
import { operationResult } from "../operation-result";
import { profileDecisions } from "./profile-decisions";

export async function submitMigration(locals: App.Locals, request: Request) {
  const parsed = await parseValidatedBody(request, (data) =>
    validateBody(createMigrationSchema, data),
  );
  if ("failure" in parsed) return parsed.failure;
  const denied = rejectUnauthenticatedHold(locals, parsed.body.holdForVerification);
  if (denied) return denied;
  const authError = validateAuthAvailable(parsed.body);
  if (authError) return operationResult({ error: authError }, { status: 400 });
  const targetError = await targetAdministrationError(parsed.body);
  if (targetError) return operationResult({ error: targetError }, { status: 403 });
  try {
    const policy = await profileDecisions(parsed.body);
    const blocked = policy?.decisions.message;
    if (blocked) return operationResult({ error: blocked }, { status: 409 });
    const migration = start(
      { ...parsed.body, policyPeople: policy?.policyPeople },
      undefined,
      locals?.user?.id ?? null,
      undefined,
      policy?.roleSnapshot,
    );
    recordOperatorAuditEvent(locals, {
      action: "migration.started",
      resourceType: "migration",
      resourceId: migration.id,
    });
    return operationResult(migration, { status: 201 });
  } catch (error) {
    if (error instanceof VisibilityError)
      return operationResult({ error: error.message }, { status: 400 });
    console.error("[api] POST /api/migrate failed:", safeErrorReason(error));
    return operationResult(
      { error: publicFailureMessage(error, "Internal server error") },
      { status: 500 },
    );
  }
}

export function searchPaginatedMigrations(
  pagination: ReturnType<typeof parsePaginationParams>,
  query: string,
) {
  return query
    ? searchMigrationsPaginated({ ...pagination, q: query })
    : listMigrationsPaginated(pagination);
}
