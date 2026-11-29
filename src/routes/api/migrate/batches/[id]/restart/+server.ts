import { json } from "@sveltejs/kit";
import { restartMigrationBatch } from "$lib/server/application/migrations/batch-restart";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = async ({ locals, params, request }) => {
  requireAdminIfAuthEnabled(locals);
  const { data, init } = await restartMigrationBatch(locals, params.id, request);
  return json(data, init);
};
