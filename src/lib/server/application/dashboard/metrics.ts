import { createHash, timingSafeEqual } from "node:crypto";
import { config } from "$lib/server/core/config";
import { getMigrationMetrics } from "$lib/server/migrate/database/metrics";
import { operationResult } from "../operation-result";

const noStore = { "Cache-Control": "no-store" };

export function readMetrics(authorization: string | null) {
  const token = config.instance.metricsToken();
  if (!token) return operationResult("Not found\n", { status: 404, headers: noStore });
  if (/\s/u.test(token)) {
    console.error("[metrics] GH_MIGRATE_METRICS_TOKEN must not contain whitespace");
    return operationResult("Metrics configuration error\n", { status: 503, headers: noStore });
  }

  const supplied = /^Bearer ([^\s]+)$/i.exec(authorization ?? "")?.[1];
  const hash = (value: string) => createHash("sha256").update(value).digest();
  if (!supplied || !timingSafeEqual(hash(supplied), hash(token))) {
    return operationResult("Unauthorized\n", {
      status: 401,
      headers: { ...noStore, "WWW-Authenticate": "Bearer" },
    });
  }

  return operationResult(getMigrationMetrics(), {
    headers: {
      ...noStore,
      "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
    },
  });
}
