import { recentActivity } from "$lib/server/migrate/manager";

export function readActivity(queryParams: URLSearchParams) {
  const limit = Math.min(
    50,
    Math.max(1, Number.parseInt(queryParams.get("limit") ?? "20", 10) || 20),
  );
  return { items: recentActivity(limit) };
}
