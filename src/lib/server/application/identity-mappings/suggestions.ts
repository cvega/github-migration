import { createHash } from "node:crypto";
import { error, fail } from "@sveltejs/kit";
import { exportedTeamSlug, type GhesDecision } from "$lib/migrate/ghes-decisions";
import { recordOperatorAuditEvent } from "$lib/server/core/auth/audit";
import { getDb } from "$lib/server/core/db";
import { getListedTarget } from "$lib/server/core/target-list";
import { getMigrationTargetClient } from "$lib/server/core/targets";
import { saveIdentityMappings } from "$lib/server/migrate/database/identity-mappings";
import { validateIdentityInput } from "$lib/server/migrate/identity-input";
import { getProfileRun, latestSourceReports } from "$lib/server/profile/database/runs";
import { mappingParts, mappingSource } from "$lib/source/mapping-key";
import { groupedImportProvider } from "$lib/source-provider";
import { undecidedTeams } from "../migrations/profile-decisions";
import { classifyGhesPeople } from "./classify-people";
import { selectedGhesSource } from "./mapping-sources";
import { authorizedRepositories } from "./profile-draft";

type Person = Awaited<ReturnType<typeof classifyGhesPeople>>["people"][number];
type Row = {
  sourceIdentity: string;
  name: string;
  login: string;
  group: string;
  detail: string;
  targetLogin: string | null;
  decision: GhesDecision;
};

function personRow(p: Person): Row {
  const left =
    p.policySuspended || ["ghost", "needs-suspended-account", "choose-policy"].includes(p.result);
  const group = left
    ? "Left the company"
    : p.result === "same-login"
      ? "Matched to an existing GHES account"
      : "Needs your choice";
  const detail =
    p.result === "same-login"
      ? `Map to @${p.targetLogin}${p.suspended ? " (suspended)" : ""} · Same login: ${p.login}`
      : {
          ghost: "Map to ghost",
          "needs-suspended-account": "Needs a suspended account on GHES",
          "choose-policy": "Choose how this target maps people who left",
          unavailable: "GHES account lookup unavailable",
          "needs-choice": "Choose an existing GHES account",
          approved: "Already mapped",
        }[p.result];
  return {
    sourceIdentity: p.sourceIdentity,
    name: p.displayName,
    login: p.login ?? "",
    group,
    detail,
    targetLogin: p.targetLogin ?? null,
    decision: "map",
  };
}

function reviewScope(params: URLSearchParams) {
  const target = getListedTarget(params.get("target") ?? "");
  const org = params.get("org") ?? "";
  if (target?.platform !== "ghes" || !target.organizations.includes(org))
    error(400, "Choose a configured GHES target and organization.");
  const source = selectedGhesSource(
    `ghe-migrator:${params.get("provider")}`,
    params.get("sourceOrigin"),
  );
  if (!groupedImportProvider(source.provider, "ghes", source.apiUrl))
    error(400, "Choose a supported GHES source.");
  const runId = params.get("run") ?? undefined;
  const report = runId ? latestSourceReports(null).find((r) => r.id === runId) : undefined;
  if (
    runId &&
    (report?.sourceApiUrl !== source.apiUrl || report.sourceProvider !== source.provider)
  )
    error(409, "The profile changed. Review the latest profile.");
  const repos = new Set(params.getAll("repo"));
  if (!repos.size && report)
    for (const row of authorizedRepositories(report, target, org, false) ?? []) repos.add(row.path);
  if (!repos.size) error(400, "Choose profiled repositories in the configured scope.");
  return { target, org, source, repos, runId };
}
type Scope = ReturnType<typeof reviewScope>;

async function teamRows({ target, org, source, repos, runId }: Scope) {
  const kind = `ghe-migrator:${source.provider}:team` as const;
  const { teams: keys, status } = undecidedTeams(
    target.apiUrl,
    org,
    source.provider,
    source.apiUrl,
    repos,
    runId,
  );
  const rows: Row[] = [];
  for (const key of keys) {
    const name = mappingParts(key)?.name ?? "";
    const slug = exportedTeamSlug(name, kind, source.apiUrl);
    let decision: GhesDecision | null = null;
    if (slug) {
      try {
        const { data } = await getMigrationTargetClient(target).teams.getByName({
          org,
          team_slug: slug,
        });
        if (data.slug === slug) decision = "map";
      } catch (cause) {
        if (cause && typeof cause === "object" && "status" in cause && cause.status === 404)
          decision = "create";
      }
    }
    rows.push({
      sourceIdentity: key,
      name,
      login: name,
      group: "Teams",
      targetLogin: decision ? slug : null,
      decision: decision ?? "map",
      detail: decision
        ? `${decision === "create" ? "Create" : "Merge into"} ${org}/${slug}`
        : "GHES team lookup unavailable",
    });
  }
  return { rows, complete: status === "exact" };
}

export async function suggestionReview(params: URLSearchParams) {
  const scope = reviewScope(params);
  const { target, org, source, repos, runId } = scope;
  const classified = await classifyGhesPeople(target.id, org, source, repos, runId);
  const teams = await teamRows(scope);
  const rows = [
    ...classified.people.filter((p) => p.result !== "approved").map(personRow),
    ...teams.rows,
  ].filter((row) => mappingParts(row.sourceIdentity)?.api === new URL(source.apiUrl).href);
  const suggestions = rows.filter((r) => r.targetLogin);
  const intent = createHash("sha256")
    .update(JSON.stringify([target.apiUrl, org, source.apiUrl, [...repos], runId, suggestions]))
    .digest("hex");
  return {
    rows,
    intent,
    count: suggestions.length,
    complete: classified.status === "exact" && teams.complete,
    repos: [...repos],
    date: runId ? getProfileRun(runId)?.completedAt : null,
    source: mappingSource(source.provider, source.apiUrl),
  };
}

export async function approveSuggestions(data: FormData, locals: App.Locals, url: URL) {
  const { target, org, source } = reviewScope(url.searchParams);
  const review = await suggestionReview(url.searchParams);
  if (!review.count || review.intent !== data.get("intent"))
    return fail(409, { error: "Suggestions changed. Review them again before approving." });
  try {
    getDb().transaction(() => {
      for (const row of review.rows) {
        if (!row.targetLogin) continue;
        const kind =
          `ghe-migrator:${source.provider}${row.group === "Teams" ? ":team" : ""}` as const;
        const mapping = validateIdentityInput(kind, { ...row, targetLogin: row.targetLogin });
        saveIdentityMappings(target.apiUrl, org, kind, [mapping]);
      }
      recordOperatorAuditEvent(locals, {
        action: "migration.identity_mappings_saved",
        resourceType: "migration_identity",
        resourceId: org,
        metadata: {
          targetProfileId: target.id,
          organization: org,
          sourceOrigin: source.origin,
          count: review.count,
        },
      });
    })();
  } catch {
    return fail(409, {
      error: "Could not save the reviewed suggestions. Reload and review the mappings.",
    });
  }
  return { success: `Approved ${review.count} suggestion${review.count === 1 ? "" : "s"}.` };
}
