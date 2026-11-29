import { json } from "@sveltejs/kit";
import {
  cancelMigrationBatch,
  readBatch,
} from "$lib/server/application/migrations/batch-operations";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = ({ params, url, locals }) => {
  requireAdminIfAuthEnabled(locals);
  const { data, init } = readBatch(params.id, url.searchParams);
  return json(data, init);
};

export const DELETE: RequestHandler = ({ locals, params }) => {
  requireAdminIfAuthEnabled(locals);
  const { data, init } = cancelMigrationBatch(locals, params.id);
  return json(data, init);
};
