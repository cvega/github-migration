import { getMigrationStats } from "$lib/server/migrate/database/stats";
import { parseMigrationStatsFilters } from "$lib/server/migrate/statistics-filters";

export function migrationStatistics(queryParams: URLSearchParams) {
  const filters = parseMigrationStatsFilters(queryParams);
  return { filters, stats: getMigrationStats(filters) };
}
