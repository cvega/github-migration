import { existsSync } from "node:fs";
import { join } from "node:path";
import { parsePaginationParams } from "$lib/migrate/types";
import { visibleDashboard } from "$lib/server/application/self-service/visible-jobs";
import {
  listBatchItemsPaginated,
  searchBatchItemsPaginated,
} from "$lib/server/migrate/database/batches";
import {
  listMigrationsPaginated,
  searchMigrationsPaginated,
} from "$lib/server/migrate/database/migrations";
import { getStateCounts } from "$lib/server/migrate/database/stats";

const MAX_QUERY_LEN = 100;

function resolveLogoUrl(): string | null {
  for (const name of ["logo.svg", "logo.webp", "logo.png"]) {
    if (existsSync(join("static", "imgs", name))) return `/imgs/${name}`;
  }
  return null;
}

export function migrationHistory(queryParams: URLSearchParams, locals: App.Locals) {
  const { page, limit } = parsePaginationParams(queryParams);
  const batchParams = new URLSearchParams({
    page: queryParams.get("bp") ?? "1",
    limit: "10",
  });
  const batchPage = parsePaginationParams(batchParams).page;
  const q = (queryParams.get("q") ?? "").trim().slice(0, MAX_QUERY_LEN);

  if (locals?.user?.role === "operator")
    return {
      scoped: true,
      q,
      ...visibleDashboard(locals.user.id, q, { page, limit }, batchPage),
      logoUrl: resolveLogoUrl(),
    };

  if (q) {
    return {
      scoped: false,
      q,
      migrations: searchMigrationsPaginated({ q, page, limit }),
      batches: searchBatchItemsPaginated({ q, page: batchPage, limit: 10 }),
      stateCounts: null,
      logoUrl: resolveLogoUrl(),
    };
  }

  return {
    scoped: false,
    q: "",
    migrations: listMigrationsPaginated({ page, limit }),
    batches: listBatchItemsPaginated({ page: batchPage, limit: 10 }),
    stateCounts: getStateCounts(),
    logoUrl: resolveLogoUrl(),
  };
}
