import { cancelOwnJob } from "$lib/server/application/self-service/jobs";
import { getVisibleJob } from "$lib/server/application/self-service/visible-jobs";
import { recordOperatorAuditEvent } from "$lib/server/core/auth/audit";
import { getMigration } from "$lib/server/migrate/database/migrations";
import { cancel } from "$lib/server/migrate/manager";
import { operationResult } from "../operation-result";

export function readMigration(id: string, locals: App.Locals) {
  const migration =
    locals?.user?.role === "operator" ? getVisibleJob(locals.user.id, id) : getMigration(id);
  return migration
    ? operationResult(migration)
    : operationResult({ error: "Not found" }, { status: 404 });
}

export function cancelMigration(locals: App.Locals, id: string) {
  if (locals?.user?.role === "operator") {
    return cancelOwnJob(locals.user.id, id)
      ? operationResult({ status: "cancelled" })
      : operationResult({ error: "Migration is unavailable for cancellation" }, { status: 404 });
  }
  const migration = getMigration(id);
  if (!migration) return operationResult({ error: "Not found" }, { status: 404 });
  if (!cancel(id)) {
    return operationResult(
      { error: `Cannot cancel migration in state "${migration.state}"` },
      { status: 409 },
    );
  }
  recordOperatorAuditEvent(locals, {
    action: "migration.cancelled",
    resourceType: "migration",
    resourceId: id,
  });
  return operationResult({ status: "cancelled" });
}
