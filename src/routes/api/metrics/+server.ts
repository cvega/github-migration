import { readMetrics } from "$lib/server/application/dashboard/metrics";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = ({ request }) => {
  const { data, init } = readMetrics(request.headers.get("authorization"));
  return new Response(data, init);
};
