import { json } from "@sveltejs/kit";
import { rejectUnauthenticatedHold } from "$lib/server/application/migration-policy";
import { previewAssignedBatch, previewBatch } from "$lib/server/application/migrations/batches";
import { parseJsonBody } from "$lib/server/application/request-body";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = async ({ locals, request }) => {
  const operator = locals?.user?.role === "operator" ? locals.user : null;
  if (!operator) requireAdminIfAuthEnabled(locals);
  const body = await parseJsonBody(request);
  if ("error" in body) return json({ error: body.error }, { status: body.status });
  const denied = rejectUnauthenticatedHold(locals, body.data.holdForVerification);
  if (denied) return json(denied.data, denied.init);
  const { data, init } = operator
    ? await previewAssignedBatch(locals, body.data)
    : await previewBatch(body.data);
  return json(data, init);
};
