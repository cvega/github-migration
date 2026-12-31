import { json } from "@sveltejs/kit";
import { countVisibleProfiles } from "$lib/server/application/profiles/catalog";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = ({ locals }) =>
  json({ count: countVisibleProfiles(locals) }, { headers: { "cache-control": "no-store" } });
