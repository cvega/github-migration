import type { BatchProject, BatchProjectRepository } from "$lib/migrate/batch-projects";
import { validateCredentialScope } from "$lib/server/core/credential-scope";
import { getProfileInventory } from "$lib/server/profile/database/inventories";
import { getRunRepoProfiles } from "$lib/server/profile/database/repos";
import { getProfileRun, latestSourceReports } from "$lib/server/profile/database/runs";
import {
  getSourceProviderAdapter,
  isNamespaceInScope,
  SOURCE_PROVIDERS,
  type SourceProvider,
} from "$lib/source-provider";

function profileRepositories(id: string, sourceProvider: SourceProvider): BatchProjectRepository[] {
  if (getSourceProviderAdapter(sourceProvider).profileKind === "github-readiness") {
    return getRunRepoProfiles(id).map(({ nameWithOwner, signals }) => ({
      path: nameWithOwner,
      sizeKb: signals.diskUsageKb,
    }));
  }
  return (getProfileInventory(id)?.projects ?? []).map(({ path, repositorySizeBytes: size }) => ({
    path,
    sizeKb: size.kind === "unavailable" ? null : size.value / 1024,
    lowerBound: size.kind === "at-least",
  }));
}

type SourceConnection = { apiUrl: string; namespaces: string[] };

export function loadBatchProjects(sources: Record<SourceProvider, SourceConnection>) {
  const reports = latestSourceReports(null);
  const entries = SOURCE_PROVIDERS.map(
    (provider) => [provider, projectsForSource(provider, sources[provider], reports)] as const,
  );
  return Object.fromEntries(entries);
}

function projectsForSource(
  sourceProvider: SourceProvider,
  { apiUrl, namespaces }: SourceConnection,
  reports: ReturnType<typeof latestSourceReports>,
): BatchProject[] {
  if (!apiUrl) return [];
  const projects = new Map<string, BatchProject>(
    namespaces.map((namespace) => [namespace, { namespace, profiledAt: null, repositories: [] }]),
  );
  const snapshots = reports
    .filter((report) => report.sourceProvider === sourceProvider && report.sourceApiUrl === apiUrl)
    .map((report) => ({ ...report, profiledAt: getProfileRun(report.id)?.completedAt ?? "" }))
    .sort((a, b) => b.profiledAt.localeCompare(a.profiledAt));

  for (const snapshot of snapshots) {
    const groups = new Map<string, BatchProjectRepository[]>([[snapshot.namespace, []]]);
    for (const repo of profileRepositories(snapshot.id, sourceProvider)) {
      const namespace = repo.path.slice(0, repo.path.lastIndexOf("/"));
      if (validateCredentialScope({ sourceProvider, sourceApiUrl: apiUrl, sourceRepo: repo.path }))
        continue;
      const repos = groups.get(namespace) ?? [];
      repos.push(repo);
      groups.set(namespace, repos);
    }
    // A newer ancestor can supersede even a subgroup that no longer has repositories.
    for (const [namespace, repositories] of groups) {
      const covers = (scope: string) => isNamespaceInScope(sourceProvider, namespace, scope);
      if (
        !covers(snapshot.namespace) ||
        snapshots.find((other) => covers(other.namespace)) !== snapshot
      )
        continue;
      if (
        !repositories.length &&
        validateCredentialScope({
          sourceProvider,
          sourceApiUrl: apiUrl,
          sourceRepo: `${namespace}/repository`,
        })
      )
        continue;
      projects.set(namespace, { namespace, profiledAt: snapshot.profiledAt, repositories });
    }
  }
  return [...projects.values()].sort((a, b) => a.namespace.localeCompare(b.namespace));
}
