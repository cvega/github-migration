import { error, fail } from "@sveltejs/kit";
import { requireAdmin } from "$lib/server/core/auth/authorization";
import { acknowledgeBatchRunnerRelease } from "$lib/server/migrate/database/runner-acknowledgement";
import { drainQueue } from "$lib/server/migrate/manager";

export async function acknowledgeRunnerRelease(
  batchId: string,
  request: Request,
  locals: App.Locals,
) {
  if (!locals.authEnabled) error(401, "Authentication required");
  const actor = requireAdmin(locals);
  const fields = await request.formData();
  const leader = fields.get("leader");
  const token = fields.get("token");
  if (
    typeof leader !== "string" ||
    typeof token !== "string" ||
    !acknowledgeBatchRunnerRelease(batchId, leader, token, actor)
  )
    return fail(409, {
      error: "The saved runner release changed. Refresh the batch and review the import again.",
    });
  drainQueue();
  return { acknowledged: true };
}
