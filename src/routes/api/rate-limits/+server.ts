import { json } from "@sveltejs/kit";
import { dashboardStatus } from "$lib/server/application/dashboard/status";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = async ({ locals }) => {
  requireAdminIfAuthEnabled(locals);
  return json(await dashboardStatus());
};
