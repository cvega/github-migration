import { streamProfileEvents } from "$lib/server/application/profiles/events";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import type { RequestHandler } from "./$types";

export { __setProfileEventDependenciesForTests } from "$lib/server/application/profiles/events";

export const GET: RequestHandler = ({ params, locals }) => {
  requireAdminIfAuthEnabled(locals);
  return streamProfileEvents(params.id, locals);
};
