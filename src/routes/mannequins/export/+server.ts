import { exportMappingsCsv } from "$lib/server/application/identity-mappings/csv-export";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import type { RequestHandler } from "./$types";

/** Mappings CSV download: an administrator page, so the export carries the same access rule. */
export const GET: RequestHandler = ({ url, locals }) => {
  requireAdminIfAuthEnabled(locals);
  return exportMappingsCsv(url, locals);
};
