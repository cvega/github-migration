import { json } from "@sveltejs/kit";
import { readActivity } from "$lib/server/application/migrations/activity";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = ({ url, locals }) => {
  requireAdminIfAuthEnabled(locals);
  return json(readActivity(url.searchParams));
};
