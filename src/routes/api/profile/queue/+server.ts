import { json } from "@sveltejs/kit";
import { queueEnterpriseProfiles, readProfileQueue } from "$lib/server/application/profiles/queue";
import { parseJsonBody } from "$lib/server/application/request-body";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = ({ url, locals }) => {
  requireAdminIfAuthEnabled(locals);
  const { data, init } = readProfileQueue(url.searchParams);
  return json(data, init);
};

export const POST: RequestHandler = async ({ request, locals }) => {
  requireAdminIfAuthEnabled(locals);
  const body = await parseJsonBody(request);
  if ("error" in body) return json({ error: body.error }, { status: body.status });
  const { data, init } = await queueEnterpriseProfiles(body.data, request.signal, locals);
  return json(data, init);
};
