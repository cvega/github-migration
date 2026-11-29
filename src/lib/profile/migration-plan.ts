import type { SourceProvider } from "$lib/source/types";
import { getSourceProviderAdapter } from "$lib/source-provider";
import type { ProfileMigrationPlan, ProfilePlanRepo } from "./types";

export const MAX_PROFILE_PLAN_REPOS = 500;
const MAX_TARGET_REPO_LENGTH = 100;

export type { ProfileMigrationPlan, ProfilePlanRepo } from "./types";

export function defaultProfilePlanSelection(repos: ProfilePlanRepo[]): string[] {
  return repos
    .filter((repo) => repo.blockers === 0)
    .slice(0, MAX_PROFILE_PLAN_REPOS)
    .map((repo) => repo.nameWithOwner);
}

function sanitizeTargetName(name: string): string {
  const sanitized = name
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .slice(0, MAX_TARGET_REPO_LENGTH)
    .replace(/(?:\.git)+$/i, "");
  return sanitized === "." || sanitized === ".." || (name && !sanitized) ? "repository" : sanitized;
}

export function defaultProfileTargetNames(
  sourceProvider: SourceProvider,
  sourceOrg: string,
  catalog: Iterable<string>,
): ReadonlyMap<string, string> {
  const adapter = getSourceProviderAdapter(sourceProvider);
  const defaults = new Map<string, string>();
  const counts = new Map<string, number>();
  const validCounts = new Map<string, number>();
  for (const path of catalog) {
    if (defaults.has(path)) continue;
    const leaf = adapter.projectName(path);
    const name = sanitizeTargetName(leaf);
    defaults.set(path, name);
    const key = name.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if (leaf === name) validCounts.set(key, (validCounts.get(key) ?? 0) + 1);
  }

  // Reserve unique leaves first, then resolve collisions in source-path order.
  const used = new Set<string>();
  const collisions: string[] = [];
  for (const [path, name] of defaults) {
    const key = name.toLowerCase();
    if (counts.get(key) === 1 || (validCounts.get(key) === 1 && adapter.projectName(path) === name))
      used.add(key);
    else if (name) collisions.push(path);
  }
  const namespacePrefix = `${sourceOrg}/`;
  for (const path of collisions.sort()) {
    const relativePath = path.startsWith(namespacePrefix)
      ? path.slice(namespacePrefix.length)
      : path;
    const base = sanitizeTargetName(relativePath);
    let name = base;
    for (let index = 2; used.has(name.toLowerCase()); index++) {
      const suffix = `-${index}`;
      name = `${base.slice(0, MAX_TARGET_REPO_LENGTH - suffix.length)}${suffix}`;
    }
    defaults.set(path, name);
    used.add(name.toLowerCase());
  }
  return defaults;
}

interface ProfileMigrationPlanInput {
  profileRunId: string;
  targetProfileId: string;
  sourceProvider?: SourceProvider;
  sourceApiUrl: string;
  sourceOrg: string;
  targetOrg: string;
  repos: ProfilePlanRepo[];
  selectedRepos: Iterable<string>;
  targetNames?: Readonly<Record<string, string>>;
  acceptBlockers?: boolean;
  nowMs?: number;
}

function validatedTargetOrg(targetOrg: string): string {
  const trimmed = targetOrg.trim();
  if (!trimmed || trimmed.includes("/") || /\s/.test(trimmed)) {
    throw new TypeError("Target organization must be a non-empty organization name");
  }
  return trimmed;
}

/** Selection is deduplicated and must name repositories from this profile run. */
function selectedPlanRepos(
  selectedRepos: Iterable<string>,
  byName: ReadonlyMap<string, ProfilePlanRepo>,
): ProfilePlanRepo[] {
  const selected = [...new Set(selectedRepos)];
  if (selected.length === 0) throw new TypeError("Select at least one repository");
  if (selected.length > MAX_PROFILE_PLAN_REPOS) {
    throw new RangeError(
      `A migration batch can contain at most ${MAX_PROFILE_PLAN_REPOS} repositories`,
    );
  }
  return selected.map((name) => {
    const repo = byName.get(name);
    if (!repo) throw new TypeError(`Repository '${name}' is not part of this profile run`);
    return repo;
  });
}

/** GitHub repository names are case-insensitive, so duplicates are compared in lower case. */
function assertDistinctTargetRepos(items: ProfileMigrationPlan["items"]): void {
  const targetNames = new Set<string>();
  for (const item of items) {
    if (!item.targetRepo || item.targetRepo.includes("/") || /\s/.test(item.targetRepo)) {
      throw new TypeError(`Target repository '${item.targetRepo}' must be a repository name`);
    }
    const normalized = item.targetRepo.toLowerCase();
    if (targetNames.has(normalized)) {
      throw new TypeError(`Target repository '${item.targetRepo}' is used more than once`);
    }
    targetNames.add(normalized);
  }
}

/** Defaults are resolved against the whole profile so names stay stable as the selection changes. */
function planItems(
  input: ProfileMigrationPlanInput,
  sourceProvider: SourceProvider,
  byName: ReadonlyMap<string, ProfilePlanRepo>,
  repos: ProfilePlanRepo[],
): ProfileMigrationPlan["items"] {
  const defaults = defaultProfileTargetNames(sourceProvider, input.sourceOrg, byName.keys());
  const items = repos.map((repo) => ({
    sourceRepo: repo.nameWithOwner,
    targetRepo:
      input.targetNames?.[repo.nameWithOwner]?.trim() ?? defaults.get(repo.nameWithOwner)!,
  }));
  assertDistinctTargetRepos(items);
  return items;
}

export function buildProfileMigrationPlan(input: ProfileMigrationPlanInput): ProfileMigrationPlan {
  const sourceProvider = input.sourceProvider ?? "github";
  const byName = new Map(input.repos.map((repo) => [repo.nameWithOwner, repo]));
  const targetOrg = validatedTargetOrg(input.targetOrg);
  const repos = selectedPlanRepos(input.selectedRepos, byName);
  const items = planItems(input, sourceProvider, byName, repos);
  const reposWithBlockers = repos.filter((repo) => repo.blockers > 0).length;
  if (reposWithBlockers > 0 && !input.acceptBlockers) {
    throw new TypeError("Accept the unresolved blockers before creating this migration plan");
  }
  const createdAt = new Date(input.nowMs ?? Date.now()).toISOString();
  return {
    version: 3,
    profileRunId: input.profileRunId,
    targetProfileId: input.targetProfileId,
    sourceProvider,
    sourceApiUrl: input.sourceApiUrl,
    sourceOrg: input.sourceOrg,
    targetOrg,
    items,
    reposWithBlockers,
    reposWithWarnings: repos.filter((repo) => repo.warnings > 0).length,
    blockersAcceptedAt: reposWithBlockers > 0 ? createdAt : null,
    createdAt,
  };
}
