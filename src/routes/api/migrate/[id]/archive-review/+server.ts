import { json } from "@sveltejs/kit";
import { reviewArchive } from "$lib/server/application/migrations/archive-review";
import { parseJsonBody } from "$lib/server/application/request-body";
import { requireUser } from "$lib/server/core/auth/authorization";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = async ({ locals, params, request }) => {
  const user = requireUser(locals);
  const body = await parseJsonBody(request);
  if ("error" in body) return json({ error: body.error }, { status: body.status });
  try {
    if (locals.authEnabled && user.role === "operator")
      return json(await reviewArchive(user.id, params.id, body.data, request.signal));
  } catch {
    // Keep inaccessible imports and account lookup failures private.
  }
  return json({ error: "Archive review unavailable." }, { status: 403 });
};
