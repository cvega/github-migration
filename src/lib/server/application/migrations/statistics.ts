import { stats } from "$lib/server/migrate/manager";
import { parseMigrationStatsFilters } from "$lib/server/migrate/statistics-filters";

export function migrationStatistics(queryParams: URLSearchParams) {
  const filters = parseMigrationStatsFilters(queryParams);
  return { filters, stats: stats(filters) };
}
