import { json } from "@sveltejs/kit";
import { runIdentityPreflight } from "$lib/server/application/identity-mappings/preflight";
import { parseJsonBody } from "$lib/server/application/request-body";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import type { RequestHandler } from "./$types";

/** Names and evidence are for administrators only, like Mappings. */
export const POST: RequestHandler = async ({ locals, request }) => {
  requireAdminIfAuthEnabled(locals);
  const body = await parseJsonBody(request);
  if ("error" in body) return json({ error: body.error }, { status: body.status });
  const { data, init } = await runIdentityPreflight(locals, body.data);
  return json(data, init);
};
