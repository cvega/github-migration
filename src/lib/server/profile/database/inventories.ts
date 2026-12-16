import { z } from "zod";
import type { ProfileInventorySummary } from "$lib/profile/types";
import { VISIBILITIES } from "$lib/repository-visibility";
import { config } from "$lib/server/core/config";
import { getDb, queryAll, queryOne, storedNumber } from "$lib/server/core/db";
import { parseConfiguredSourceInventory as parseSourceNamespaceInventory } from "$lib/server/core/source-url";
import { storedProviderDetails } from "$lib/source/inventory";
import {
  bitbucketActivitySchema,
  parseBitbucketProfileEnrichment,
  parseGitLabProfileEnrichment,
} from "$lib/source/profile";
import type {
  BitbucketProfileEnrichment,
  GitLabProfileEnrichment,
  SourceNamespaceInventory,
} from "$lib/source/types";
import { getSourceProviderAdapter, type SourceProvider } from "$lib/source-provider";
import {
  parseProfileInventorySummary,
  summarizeBitbucketEnrichment,
  summarizeGitLabEnrichment,
  summarizeProfileInventory,
} from "../analysis/overview";
import { withIdentityCounts } from "../collection/identity-counts";
import {
  type RepositoryIdentities,
  repositoryIdentitySchemas,
} from "../collection/identity-records";
import { repositoryNamespace } from "./namespace";
import { failProfileRun, getProfileRun, setProfileRunApiCalls } from "./runs";
import { saveTargetNameExceptions } from "./target-names";

const inventoryCountRow = z
  .object({ project_count: z.string(), identity_counts: z.string().nullable() })
  .describe("profile inventory project count");
export function profiledExportBytes(
  provider: SourceProvider,
  apiUrl: string,
  path: string,
  runId?: string,
) {
  const row = queryOne(
    getDb().query(`SELECT CASE WHEN json_extract(i.payload, '$.repositorySizeBytes.kind') = 'exact'
    THEN json_extract(i.payload, '$.repositorySizeBytes.value') END AS bytes
    FROM profile_source_inventory_projects i JOIN profile_runs r ON r.id = i.run_id
    WHERE r.state = 'completed' AND r.source_provider = ? AND r.source_api_url = ? AND i.path = ? AND (? IS NULL OR r.id = ?)
    ORDER BY r.completed_at DESC, r.id DESC LIMIT 1`),
    z
      .object({ bytes: z.number().int().nonnegative().nullable() })
      .describe("profiled repository size"),
    provider,
    apiUrl,
    path,
    runId ?? null,
    runId ?? null,
  );
  return row?.bytes ?? null;
}

const storedPayloadRow = z.object({ payload: z.string() }).describe("profile project payload");
const inventorySummaryRow = z.object({ summary: z.string() }).describe("profile inventory summary");
const lfsCoverageRow = z
  .object({ found: storedNumber, checked: storedNumber, example: z.string().nullable() })
  .describe("Bitbucket LFS coverage");
const reviewCoverageRow = z
  .object({
    total: storedNumber,
    collected: storedNumber,
    covered: storedNumber,
    open: storedNumber.nullable(),
    withOpen: storedNumber,
  })
  .describe("Bitbucket review coverage");
// A path absent from the stored payload extracts as null; the report keeps it as null.
const lfsReportRow = z
  .object({
    repository: z.string(),
    defaultBranch: z.string().nullable(),
    rootLfsRules: z.string().nullable(),
  })
  .describe("Bitbucket LFS report");
// json_extract returns an object as JSON text, or null when the profile has no activity.
const activityRow = z
  .object({ path: z.string(), activity: z.string().nullable() })
  .describe("Bitbucket project activity");

type SourceProfileEnrichment = GitLabProfileEnrichment | BitbucketProfileEnrichment;

interface ParsedEnrichment {
  projects: SourceProfileEnrichment["projects"];
  /** Fold the enrichment into an inventory summary. */
  summarize(summary: ProfileInventorySummary): ProfileInventorySummary;
}

function enrichmentReader<T extends SourceProfileEnrichment>(
  parse: (value: unknown) => T,
  summarize: (summary: ProfileInventorySummary, enrichment: T) => ProfileInventorySummary,
) {
  return (value: unknown): ParsedEnrichment => {
    const parsed = parse(value);
    return { projects: parsed.projects, summarize: (summary) => summarize(summary, parsed) };
  };
}

/** Each inventory source's enrichment parser and the summary it contributes. */
const ENRICHMENT_READERS: Record<SourceProvider, ((value: unknown) => ParsedEnrichment) | null> = {
  github: null,
  gitlab: enrichmentReader(parseGitLabProfileEnrichment, summarizeGitLabEnrichment),
  "bitbucket-server": enrichmentReader(
    parseBitbucketProfileEnrichment,
    summarizeBitbucketEnrichment,
  ),
};

function readEnrichment(provider: SourceProvider, value: unknown): ParsedEnrichment {
  const read = ENRICHMENT_READERS[provider];
  if (!read) throw new Error("Profile enrichment is not collected for this source provider");
  return read(value);
}

/** An inventory may only be saved to the running profile run it was collected for. */
function assertInventoryBelongsToRun(runId: string, inventory: SourceNamespaceInventory): void {
  const run = getProfileRun(runId);
  if (!run) throw new Error(`Profile run '${runId}' does not exist`);
  if (run.state !== "running") throw new Error("Inventory can only be saved to a running run");
  if (run.sourceProvider !== inventory.provider) {
    throw new Error("Inventory provider does not match the profile run");
  }
  if (run.sourceApiUrl !== inventory.sourceApiUrl) {
    throw new Error("Inventory source API URL does not match the profile run");
  }
  if (run.org !== inventory.namespace) {
    throw new Error("Inventory namespace does not match the profile run");
  }
}

/** The write re-checks the run state so a run settled after the pre-check is never overwritten. */
function upsertInventorySummary(
  runId: string,
  parsed: SourceNamespaceInventory,
  nowMs: number | undefined,
): void {
  const result = getDb()
    .prepare(
      `INSERT INTO profile_source_inventories
				 (run_id, project_count, identity_counts, summary, fetched_at)
			 SELECT $run_id, $project_count, $identity_counts, $summary, $fetched_at
			 WHERE EXISTS (
				 SELECT 1 FROM profile_runs
				 WHERE profile_runs.id = $id AND profile_runs.state = 'running'
			 )
			 ON CONFLICT(run_id) DO UPDATE SET
				 project_count = excluded.project_count,
         identity_counts = excluded.identity_counts,
				 summary = excluded.summary,
				 fetched_at = excluded.fetched_at`,
    )
    .run({
      $run_id: runId,
      $identity_counts: parsed.identityCounts ? JSON.stringify(parsed.identityCounts) : null,
      $project_count: JSON.stringify(parsed.projectCount),
      $summary: serializeSummary(summarizeProfileInventory(parsed)),
      $fetched_at: new Date(nowMs ?? Date.now()).toISOString(),
      $id: runId,
    });
  if (result.changes === 0) throw new Error("Inventory can only be saved to a running run");
}

/** Stores projects in source order and with only their durable provider details. */
function replaceInventoryProjects(
  runId: string,
  parsed: SourceNamespaceInventory,
  identities?: ReadonlyMap<string, RepositoryIdentities>,
): void {
  const database = getDb();
  database.prepare("DELETE FROM profile_source_inventory_projects WHERE run_id = ?").run(runId);
  const insertProject = database.prepare(
    `INSERT INTO profile_source_inventory_projects
			 (run_id, position, source_id, path, payload, identities)
		 VALUES ($run_id, $position, $source_id, $path, $payload, $identities)`,
  );
  for (const [position, project] of parsed.projects.entries()) {
    const providerDetails = storedProviderDetails(project);
    if (providerDetails !== project.providerDetails) project.providerDetails = providerDetails;
    const records = identities?.get(project.sourceId);
    insertProject.run({
      $identities: records
        ? JSON.stringify(repositoryIdentitySchemas[parsed.provider].parse(records))
        : null,
      $run_id: runId,
      $position: position,
      $source_id: project.sourceId,
      $path: project.path,
      $payload: JSON.stringify(project),
    });
  }
}

export function saveProfileInventory(
  runId: string,
  inventory: SourceNamespaceInventory,
  nowMs?: number,
  identities?: ReadonlyMap<string, RepositoryIdentities>,
): void {
  assertInventoryBelongsToRun(runId, inventory);
  const parsed = parseSourceNamespaceInventory(
    identities ? withIdentityCounts(inventory, identities) : inventory,
  );
  getDb().transaction(() => {
    upsertInventorySummary(runId, parsed, nowMs);
    replaceInventoryProjects(runId, parsed, identities);
  })();
}

const identityRow = z
  .object({ path: z.string(), identities: z.string().nullable() })
  .describe("private repository identities");

// A newer project run supersedes the whole inventory, even if it no longer lists this repo.
export function profiledTeamGrants(
  api: string,
  project: string,
  repo: string,
  admitted: string,
  selected?: string,
) {
  const days = config.retention.profileDays();
  const cutoff = days ? new Date(Date.now() - days * 86_400_000).toISOString() : "";
  const row = queryOne(
    getDb().query(`WITH latest AS (
    SELECT id, state, completed_at FROM profile_runs WHERE source_provider = 'bitbucket-server'
    AND source_api_url = ? AND org = ? ORDER BY started_at DESC, id DESC LIMIT 1
  ) SELECT i.path, i.identities FROM latest JOIN profile_source_inventory_projects i ON i.run_id = latest.id
    WHERE latest.state = 'completed' AND latest.completed_at BETWEEN ? AND ?
    AND latest.id = COALESCE(?,latest.id) AND i.path = ?`),
    identityRow,
    api,
    project,
    cutoff,
    admitted,
    selected ?? null,
    `${project}/${repo}`,
  );
  return row?.identities
    ? repositoryIdentitySchemas["bitbucket-server"].parse(JSON.parse(row.identities)).teamGrants
    : undefined;
}

export type ProfileRunSelection = string | ReadonlyMap<string, string>;

/** A bound path must match its completed run. Only unbound planning uses the latest observation. */
export function selectedRepositoryIdentities(
  provider: SourceProvider,
  apiUrl: string,
  paths: string[],
  runs?: ProfileRunSelection,
) {
  return selectedRepositoryProfiles(provider, apiUrl, paths, runs).map((row) => row.identities);
}

export function selectedRepositoryProfiles(
  provider: SourceProvider,
  apiUrl: string,
  paths: string[],
  runs?: ProfileRunSelection,
) {
  const selected = Object.fromEntries(
    paths.map((path) => [path, typeof runs === "string" ? runs : (runs?.get(path) ?? null)]),
  );
  return queryAll(
    getDb().query(`SELECT path, identities, runId, visibility, exportBytes FROM (
    SELECT i.path, i.identities, i.run_id AS runId, json_extract(i.payload, '$.visibility') AS visibility,
    CASE WHEN json_extract(i.payload, '$.repositorySizeBytes.kind') = 'exact' THEN json_extract(i.payload, '$.repositorySizeBytes.value') END AS exportBytes,
    row_number() OVER (PARTITION BY i.path ORDER BY r.completed_at DESC, r.id DESC) AS rank
    FROM profile_source_inventory_projects i JOIN profile_runs r ON r.id = i.run_id
    JOIN json_each(?) selected ON selected.key = i.path
    WHERE r.state = 'completed' AND r.source_provider = ? AND r.source_api_url = ?
    AND (? OR r.id = selected.value)
  ) WHERE rank = 1`),
    identityRow
      .extend({
        runId: z.string(),
        visibility: z.enum(VISIBILITIES).nullable(),
        exportBytes: z.number().int().nonnegative().nullable(),
      })
      .describe("selected repository profile"),
    JSON.stringify(selected),
    provider,
    apiUrl,
    runs === undefined ? 1 : 0,
  ).map(({ identities, ...row }) => ({
    ...row,
    identities:
      identities === null
        ? null
        : repositoryIdentitySchemas[provider].parse(JSON.parse(identities)),
  }));
}

/** Read private identity observations for server-side mapping. A namespace selects direct repositories only. */
export function getProfileRepositoryIdentities(runId: string, namespace?: string) {
  const run = getProfileRun(runId);
  if (!run) return [];
  const scope = repositoryNamespace("path", namespace);
  return queryAll(
    getDb().query(`SELECT path, identities FROM profile_source_inventory_projects
    WHERE run_id = $id${scope.sql} ORDER BY position`),
    identityRow,
    { $id: runId, ...scope.params },
  ).map((row) => ({
    path: row.path,
    ...(row.identities === null
      ? ({
          people: { kind: "unavailable", reason: "not-reported" },
          teams: { kind: "unavailable", reason: "not-reported" },
        } as const)
      : repositoryIdentitySchemas[run.sourceProvider].parse(JSON.parse(row.identities))),
  }));
}

export function getProfileInventory(
  runId: string,
  namespace?: string,
): SourceNamespaceInventory | null {
  const row = queryOne(
    getDb().prepare(
      "SELECT project_count, identity_counts FROM profile_source_inventories WHERE run_id = $run_id",
    ),
    inventoryCountRow,
    { $run_id: runId },
  );
  if (!row) return null;
  try {
    const run = getProfileRun(runId);
    if (!run) throw new Error("Stored inventory has no owning profile run");
    const scope = repositoryNamespace("path", namespace);
    const projects = queryAll(
      getDb().prepare(
        `SELECT payload FROM profile_source_inventory_projects
				 WHERE run_id = $run_id${scope.sql} ORDER BY position`,
      ),
      storedPayloadRow,
      { $run_id: runId, ...scope.params },
    );
    const projectCount = JSON.parse(row.project_count);
    const totals = row.identity_counts && JSON.parse(row.identity_counts);
    // Scoped profiles cover direct repositories only, excluding nested GitLab groups.
    const identityCounts =
      namespace === undefined
        ? totals
        : namespace === run.org && totals
          ? { all: totals.direct, direct: totals.direct }
          : undefined;
    return parseSourceNamespaceInventory({
      ...(identityCounts && { identityCounts }),
      version: 1,
      provider: run.sourceProvider,
      sourceApiUrl: run.sourceApiUrl,
      namespace: run.org,
      projectCount:
        namespace !== undefined && projectCount.kind !== "unavailable"
          ? { kind: projectCount.kind, value: projects.length }
          : projectCount,
      projects: projects.map((project) => JSON.parse(project.payload)),
    });
  } catch (cause) {
    throw new Error(`Invalid stored source inventory for profile run '${runId}'`, { cause });
  }
}

function saveSourceProfileEnrichment(runId: string, enrichment: SourceProfileEnrichment): void {
  const run = getProfileRun(runId);
  if (!run) throw new Error(`Profile run '${runId}' does not exist`);
  if (run.state !== "running") throw new Error("Enrichment can only be saved to a running run");
  if (enrichment.provider !== run.sourceProvider) {
    throw new Error("Enrichment provider does not match the profile run");
  }
  if (run.sourceApiUrl !== enrichment.sourceApiUrl) {
    throw new Error("Enrichment source API URL does not match the profile run");
  }
  if (run.org !== enrichment.namespace) {
    throw new Error("Enrichment namespace does not match the profile run");
  }
  const parsed = readEnrichment(enrichment.provider, enrichment);
  const inventory = getProfileInventory(runId);
  if (!inventory) throw new Error("Enrichment requires a persisted source inventory");
  if (parsed.projects.length !== inventory.projects.length) {
    throw new Error("Enrichment projects do not match the source inventory");
  }
  for (const [position, project] of parsed.projects.entries()) {
    const inventoryProject = inventory.projects[position];
    if (
      !inventoryProject ||
      project.sourceId !== inventoryProject.sourceId ||
      project.path !== inventoryProject.path
    ) {
      throw new Error("Enrichment projects do not match the source inventory");
    }
  }

  const database = getDb();
  database.transaction(() => {
    database.prepare("DELETE FROM profile_source_project_profiles WHERE run_id = ?").run(runId);
    const insert = database.prepare(
      `INSERT INTO profile_source_project_profiles (run_id, source_id, path, payload)
			 VALUES ($run_id, $source_id, $path, $payload)`,
    );
    for (const project of parsed.projects) {
      insert.run({
        $run_id: runId,
        $source_id: project.sourceId,
        $path: project.path,
        $payload: JSON.stringify(project),
      });
    }
    const summary = getProfileInventorySummary(runId);
    if (!summary) throw new Error("Enrichment requires a persisted inventory summary");
    database
      .prepare("UPDATE profile_source_inventories SET summary = $summary WHERE run_id = $run_id")
      .run({
        $run_id: runId,
        $summary: serializeSummary(parsed.summarize(summary)),
      });
  })();
}

/** Validate before storing so an unreadable summary is never persisted. */
function serializeSummary(summary: ProfileInventorySummary): string {
  return JSON.stringify(parseProfileInventorySummary(summary));
}

export function getProfileInventorySummary(runId: string): ProfileInventorySummary | null {
  const row = queryOne(
    getDb().prepare("SELECT summary FROM profile_source_inventories WHERE run_id = $run_id"),
    inventorySummaryRow,
    { $run_id: runId },
  );
  if (!row) return null;
  return parseProfileInventorySummary(JSON.parse(row.summary));
}

/** Stored summaries may include GitLab descendants; aggregate only direct projects. */
export function getScopedInventorySummary(runId: string, namespace: string) {
  const inventory = getProfileInventory(runId, namespace);
  if (!inventory) return null;
  const summary = summarizeProfileInventory(inventory);
  const scope = repositoryNamespace("path", namespace);
  const rows = queryAll(
    getDb().query(
      `SELECT payload FROM profile_source_project_profiles WHERE run_id = $id${scope.sql}`,
    ),
    storedPayloadRow,
    { $id: runId, ...scope.params },
  );
  const enrichment = {
    version: 2,
    provider: inventory.provider,
    namespace,
    sourceApiUrl: inventory.sourceApiUrl,
    projects: rows.map((row) => JSON.parse(row.payload)),
  };
  const enriched = rows.length
    ? readEnrichment(inventory.provider, enrichment).summarize(summary)
    : summary;
  return getSourceProviderAdapter(inventory.provider).profileFeatures.lfsTrackingReport
    ? { ...enriched, lfsTracking: getBitbucketLfsTracking(runId, namespace) }
    : enriched;
}

export function getBitbucketLfsTracking(runId: string, namespace?: string) {
  const scope = repositoryNamespace("path", namespace);
  const coverage = queryOne(
    getDb().query(
      `SELECT count(*) FILTER (WHERE status = 'found') AS found,
        count(*) FILTER (WHERE status IN ('found', 'none')) AS checked,
        min(path) FILTER (WHERE status = 'found') AS example
       FROM (SELECT path, json_extract(payload, '$.providerDetails.rootLfsRules') AS status
             FROM profile_source_inventory_projects WHERE run_id = $id${scope.sql})`,
    ),
    lfsCoverageRow,
    { $id: runId, ...scope.params },
  );
  if (!coverage) throw new Error("Could not read LFS tracking coverage");
  return coverage;
}

export function getBitbucketLfsReportRows(runId: string, namespace?: string) {
  const scope = repositoryNamespace("path", namespace);
  return queryAll(
    getDb().query(
      `SELECT path AS repository, json_extract(payload, '$.defaultBranch') AS defaultBranch,
        json_extract(payload, '$.providerDetails.rootLfsRules') AS rootLfsRules
       FROM profile_source_inventory_projects WHERE run_id = $id${scope.sql} ORDER BY position`,
    ),
    lfsReportRow,
    { $id: runId, ...scope.params },
  );
}

export function getBitbucketActivityPage(runId: string, requested: number, namespace?: string) {
  const db = getDb();
  const scope = repositoryNamespace("i.path", namespace);
  const bindings = { $id: runId, ...scope.params };
  const from = `FROM profile_source_inventory_projects i LEFT JOIN profile_source_project_profiles p
      ON p.run_id=i.run_id AND p.source_id=i.source_id AND p.path=i.path WHERE i.run_id=$id${scope.sql}`;
  const coverage = queryOne(
    db.query(`SELECT count(*) AS total,
      count(p.source_id) AS collected,
      count(json_extract(p.payload,'$.activity.review.open')) AS covered,
      sum(json_extract(p.payload,'$.activity.review.open')) AS open,
      count(*) FILTER (WHERE json_extract(p.payload,'$.activity.review.open')>0) AS withOpen ${from}`),
    reviewCoverageRow,
    bindings,
  );
  if (!coverage) throw new Error("Could not read review coverage");
  const limit = 10,
    totalPages = Math.max(1, Math.ceil(coverage.total / limit));
  const page = Math.max(1, Math.min(requested, totalPages));
  const rows = queryAll(
    db.query(
      `SELECT i.path,json_extract(p.payload,'$.activity') AS activity ${from} ORDER BY i.position LIMIT $limit OFFSET $offset`,
    ),
    activityRow,
    { ...bindings, $limit: limit, $offset: (page - 1) * limit },
  );
  return {
    coverage,
    pagination: { page, totalPages, total: coverage.total, limit },
    rows: rows.map((row) => ({
      path: row.path,
      activity:
        row.activity === null ? null : bitbucketActivitySchema.parse(JSON.parse(row.activity)),
    })),
  };
}

export function settleProfileInventoryRun(
  runId: string,
  inventory: SourceNamespaceInventory,
  apiCalls: number,
  nowMs?: number,
  enrichment?: SourceProfileEnrichment,
  identities?: ReadonlyMap<string, RepositoryIdentities>,
): void {
  getDb().transaction(() => {
    saveProfileInventory(runId, inventory, nowMs, identities);
    if (enrichment) saveSourceProfileEnrichment(runId, enrichment);
    setProfileRunApiCalls(runId, apiCalls);
    if (inventory.projectCount.kind === "unavailable") {
      failProfileRun(
        runId,
        `${getSourceProviderAdapter(inventory.provider).displayName} namespace inventory unavailable: ${inventory.projectCount.reason}`,
        nowMs,
      );
      return;
    }
    const result = getDb()
      .prepare(
        `UPDATE profile_runs SET
					 total_repos = $count,
					 profiled_repos = $count,
					 state = 'completed',
					 completed_at = $completed_at
				 WHERE id = $id AND state = 'running'`,
      )
      .run({
        $id: runId,
        $count: inventory.projects.length,
        $completed_at: new Date(nowMs ?? Date.now()).toISOString(),
      });
    if (result.changes === 0) throw new Error("Inventory can only settle a running run");
    saveTargetNameExceptions(getDb(), runId, inventory.provider, inventory.namespace);
  })();
}

export function failProfileInventoryRun(
  runId: string,
  reason: string,
  apiCalls: number,
  nowMs?: number,
): void {
  getDb().transaction(() => {
    setProfileRunApiCalls(runId, apiCalls);
    failProfileRun(runId, reason, nowMs);
  })();
}
