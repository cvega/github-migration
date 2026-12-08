import { json } from "@sveltejs/kit";
import { previewBatch } from "$lib/server/application/migrations/batches";
import { parseJsonBody } from "$lib/server/application/request-body";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = async ({ locals, request }) => {
  requireAdminIfAuthEnabled(locals);
  const body = await parseJsonBody(request);
  if ("error" in body) return json({ error: body.error }, { status: body.status });
  const { data, init } = await previewBatch(body.data);
  return json(data, init);
};
