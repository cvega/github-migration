import { recordOperatorAuditEvent } from "$lib/server/core/auth/audit";
import { safeErrorReason } from "$lib/server/core/safe-error";
import { confirmRestart, MigrationRestartConflict } from "$lib/server/migrate/manager";
import { confirmRestartSchema, validateBody } from "$lib/server/migrate/schemas";
import { operationResult } from "../operation-result";

export function confirmMigrationRestart(
  locals: App.Locals,
  id: string,
  input: Record<string, unknown>,
) {
  const validated = validateBody(confirmRestartSchema, input);
  if (!validated.ok) return operationResult({ error: validated.error }, { status: 400 });
  try {
    const migration = confirmRestart(id, validated.value.confirmation);
    recordOperatorAuditEvent(locals, {
      action: "migration.restart_confirmed",
      resourceType: "migration",
      resourceId: migration.id,
    });
    return operationResult(migration);
  } catch (error) {
    if (error instanceof Error && error.message === "Migration not found") {
      return operationResult({ error: "Migration not found" }, { status: 404 });
    }
    if (error instanceof MigrationRestartConflict)
      return operationResult({ error: error.message }, { status: 409 });
    return operationResult(
      { error: safeErrorReason(error, "Migration restart confirmation failed") },
      { status: 500 },
    );
  }
}
