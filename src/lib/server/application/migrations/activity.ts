import { getRecentActivity } from "$lib/server/migrate/database/events";

export function readActivity(queryParams: URLSearchParams) {
  const limit = Math.min(
    50,
    Math.max(1, Number.parseInt(queryParams.get("limit") ?? "20", 10) || 20),
  );
  return { items: getRecentActivity(limit) };
}
