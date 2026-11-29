import { json } from "@sveltejs/kit";
import { restartMigration } from "$lib/server/application/migrations/restart";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = async ({ locals, params, request }) => {
  const { data, init } = await restartMigration(locals, params.id, request);
  return json(data, init);
};
