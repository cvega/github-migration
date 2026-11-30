import { json } from "@sveltejs/kit";
import { approveIdentityGroup } from "$lib/server/application/identity-mappings/preflight-decisions";
import { parseJsonBody } from "$lib/server/application/request-body";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = async ({ locals, request }) => {
  requireAdminIfAuthEnabled(locals);
  const body = await parseJsonBody(request);
  if ("error" in body) return json({ error: body.error }, { status: body.status });
  const { data, init } = approveIdentityGroup(locals, body.data);
  return json(data, init);
};
