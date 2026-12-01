import { json } from "@sveltejs/kit";
import { lookupMapping } from "$lib/server/application/identity-mappings/lookup";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = async ({ url, locals }) => {
  requireAdminIfAuthEnabled(locals);
  return json(await lookupMapping(url.searchParams), { headers: { "cache-control": "no-store" } });
};
