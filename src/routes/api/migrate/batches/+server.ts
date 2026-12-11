import { json } from "@sveltejs/kit";
import { listBatches, submitBatch } from "$lib/server/application/migrations/batches";
import { parseJsonBody } from "$lib/server/application/request-body";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import type { RequestHandler } from "./$types";

export { __setBatchRouteDependenciesForTests } from "$lib/server/application/migrations/batches";

export const POST: RequestHandler = async ({ locals, request }) => {
  if (locals?.user?.role !== "operator") requireAdminIfAuthEnabled(locals);
  const body = await parseJsonBody(request);
  if ("error" in body) return json({ error: body.error }, { status: body.status });
  const { data, init } = await submitBatch(locals, body.data);
  return json(data, init);
};

export const GET: RequestHandler = ({ url, locals }) => {
  requireAdminIfAuthEnabled(locals);
  return json(listBatches(url.searchParams));
};
