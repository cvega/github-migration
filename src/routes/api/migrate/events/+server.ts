import { streamGlobalEvents } from "$lib/server/application/migrations/global-events";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = ({ url, request, locals }) => {
  requireAdminIfAuthEnabled(locals);
  return streamGlobalEvents(url.searchParams, request, locals);
};
