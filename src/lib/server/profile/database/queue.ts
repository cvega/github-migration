import { z } from "zod";
import { configIssueOf } from "$lib/server/core/config-issue";
import { getDb, queryOne, storedNumber } from "$lib/server/core/db";
import { SOURCE_PROVIDERS, type SourceProvider } from "$lib/source-provider";
import { BitbucketProfileCapacityError, GitLabProfileCapacityError } from "../service";
import { ProfileRunCapacityError } from "./runs";

const queueStatusRow = z
  .object({ pending: storedNumber, failed: storedNumber })
  .describe("profile queue status");
const queuedProfileRow = z
  .object({ id: storedNumber, namespace: z.string(), source_api_url: z.string() })
  .describe("queued profile");

export function enqueueProfiles(
  provider: SourceProvider,
  namespaces: string[],
  sourceApiUrl: string,
) {
  const db = getDb();
  const insert = db.prepare(`INSERT INTO profile_queue(provider,source_api_url,namespace)
    SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM profile_runs WHERE state='running'
    AND source_provider=? AND source_api_url=? AND org=? COLLATE NOCASE)
    ON CONFLICT(provider,source_api_url,namespace) DO UPDATE SET failure=NULL WHERE failure IS NOT NULL`);
  return db.transaction(() =>
    namespaces.reduce(
      (count, ns) =>
        count + insert.run(provider, sourceApiUrl, ns, provider, sourceApiUrl, ns).changes,
      0,
    ),
  )();
}

export function profileQueueStatus(provider?: SourceProvider) {
  return queryOne(
    getDb().query(`SELECT
    count(*) FILTER(WHERE failure IS NULL) AS pending,
    count(*) FILTER(WHERE failure IS NOT NULL) AS failed FROM profile_queue
    WHERE (? IS NULL OR provider = ?)`),
    queueStatusRow,
    provider ?? null,
    provider ?? null,
  );
}

export function dispatchProfiles(
  start: (provider: SourceProvider, namespace: string, sourceApiUrl: string) => void,
) {
  const db = getDb();
  for (const provider of SOURCE_PROVIDERS) {
    db.transaction(() => {
      const item = queryOne(
        db.query(`SELECT id,namespace,source_api_url FROM profile_queue
      WHERE provider=? AND failure IS NULL AND NOT EXISTS
      (SELECT 1 FROM profile_runs WHERE state='running' AND source_provider=?) ORDER BY id LIMIT 1`),
        queuedProfileRow,
        provider,
        provider,
      );
      if (!item) return;
      try {
        start(provider, item.namespace, item.source_api_url);
      } catch (error) {
        if (
          error instanceof ProfileRunCapacityError ||
          error instanceof BitbucketProfileCapacityError ||
          error instanceof GitLabProfileCapacityError
        )
          return;
        const failure =
          configIssueOf(error)?.text ??
          "Failed to start; check source configuration and permissions";
        console.warn(`[profile queue] Could not start ${provider}/${item.namespace}: ${failure}`);
        db.prepare("UPDATE profile_queue SET failure=? WHERE id=?").run(failure, item.id);
        return;
      }
      db.prepare("DELETE FROM profile_queue WHERE id=?").run(item.id);
    })();
  }
}
