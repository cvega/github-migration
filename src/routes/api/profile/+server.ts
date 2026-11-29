import { json } from "@sveltejs/kit";
import { listProfiles, startProfile } from "$lib/server/application/profiles/runs";
import { parseJsonBody } from "$lib/server/application/request-body";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import type { RequestHandler } from "./$types";

export { __setProfileRouteDependenciesForTests } from "$lib/server/application/profiles/runs";

export const POST: RequestHandler = async ({ locals, request }) => {
  requireAdminIfAuthEnabled(locals);
  const body = await parseJsonBody(request);
  if ("error" in body) return json({ error: body.error }, { status: body.status });
  const { data, init } = startProfile(locals, body.data);
  return json(data, init);
};

export const GET: RequestHandler = ({ url, locals }) => {
  requireAdminIfAuthEnabled(locals);
  return json(listProfiles(url.searchParams));
};
