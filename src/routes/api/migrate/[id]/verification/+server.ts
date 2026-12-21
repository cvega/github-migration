import { json } from "@sveltejs/kit";
import {
  approveMigrationVerification,
  readMigrationVerification,
} from "$lib/server/application/migrations/verification";
import { parseJsonBody } from "$lib/server/application/request-body";
import { requireAdmin } from "$lib/server/core/auth/authorization";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = ({ locals, params }) =>
  json(readMigrationVerification(params.id, locals));

export const POST: RequestHandler = async ({ locals, params, request }) => {
  requireAdmin(locals);
  const body = await parseJsonBody(request);
  if ("error" in body) return json({ error: body.error }, { status: body.status });
  return json(approveMigrationVerification(params.id, locals, body.data), { status: 202 });
};
