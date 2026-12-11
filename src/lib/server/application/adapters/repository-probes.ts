import { validateProfileCredentialScope } from "$lib/server/core/credential-scope";
import type { GitHubClient } from "$lib/server/core/github";
import { matchSourceEdition } from "$lib/source/editions";
import { getSourceProjectIdentity } from "$lib/source-provider";
import { getServerSourceProviderAdapter, migrationConnectionError } from "./source-providers";

function statusOf(error: unknown) {
  return error instanceof Error && "status" in error ? error.status : undefined;
}

/** Probe repository contents, since being able to see project metadata alone is insufficient. */
export async function probeSourceRepository(
  provider: "gitlab" | "bitbucket-server",
  apiUrl: string,
  path: string,
  signal = AbortSignal.timeout(12000),
): Promise<"readable" | "unreadable" | "unavailable"> {
  try {
    const edition = matchSourceEdition(provider, apiUrl);
    if (!edition || migrationConnectionError(provider, apiUrl)) return "unavailable";
    const { namespace, name } = getSourceProjectIdentity(provider, path);
    if (validateProfileCredentialScope(provider, namespace, edition.hosting)) return "unavailable";
    const adapter = getServerSourceProviderAdapter(provider);
    return (await adapter.branchesReadable?.(edition.hosting, namespace, name, signal))
      ? "readable"
      : "unavailable";
  } catch (error) {
    return [401, 403, 404].some((status) => statusOf(error) === status)
      ? "unreadable"
      : "unavailable";
  }
}

/** Called with the configured client for the admitted GHES organization. */
export async function probeGhesName(
  client: GitHubClient,
  owner: string,
  repo: string,
  signal = AbortSignal.timeout(12000),
  revalidate?: () => void,
): Promise<"available" | "taken" | "unavailable"> {
  if (!/^[a-zA-Z0-9._-]{1,100}$/.test(repo) || repo === "." || repo === "..") return "unavailable";
  const request = { signal, redirect: "manual" as const, retries: 0 };
  try {
    const { data } = await client.repos.get({ owner, repo, request });
    return data.full_name.toLowerCase() === `${owner}/${repo}`.toLowerCase()
      ? "taken"
      : "unavailable";
  } catch (error) {
    if (statusOf(error) !== 404) return "unavailable";
  }
  revalidate?.();
  // GHES hides private repositories behind a 404. Confirm visibility of every repo in this org.
  try {
    const { data, headers } = await client.orgs.getMembershipForAuthenticatedUser({
      org: owner,
      request,
    });
    return data.organization.login.toLowerCase() === owner.toLowerCase() &&
      data.state === "active" &&
      data.role === "admin" &&
      headers["x-oauth-scopes"]?.split(/,\s*/).includes("repo")
      ? "available"
      : "unavailable";
  } catch {
    return "unavailable";
  }
}
