import { json } from "@sveltejs/kit";
import { cancelMigration, readMigration } from "$lib/server/application/migrations/jobs";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = ({ params, locals }) => {
  const { data, init } = readMigration(params.id, locals);
  return json(data, init);
};

export const DELETE: RequestHandler = ({ locals, params }) => {
  const { data, init } = cancelMigration(locals, params.id);
  return json(data, init);
};
