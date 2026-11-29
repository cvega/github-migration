import { readMigrationEvents } from "$lib/server/application/migrations/job-events";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = ({ params, url, request, locals }) => {
  return readMigrationEvents(params.id, url, request, locals);
};
