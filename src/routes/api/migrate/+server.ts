import { json } from "@sveltejs/kit";
import { parsePaginationParams } from "$lib/migrate/types";
import {
  searchPaginatedMigrations,
  submitMigration,
} from "$lib/server/application/migrations/submission";
import { requireAdminIfAuthEnabled } from "$lib/server/core/auth/authorization";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = async ({ locals, request }) => {
  requireAdminIfAuthEnabled(locals);
  const { data, init } = await submitMigration(locals, request);
  return json(data, init);
};

export const GET: RequestHandler = ({ url, locals }) => {
  requireAdminIfAuthEnabled(locals);
  const pagination = parsePaginationParams(url.searchParams);
  const query = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
  return json(searchPaginatedMigrations(pagination, query));
};
