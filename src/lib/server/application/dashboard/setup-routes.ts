import type { MigrationTargetProfile } from "$lib/migration-target";
import { getGhesArchiveConfigIssues } from "$lib/server/core/ghes-target";
import type { SourceEdition } from "$lib/source/editions";
import { getServerSourceProviderAdapter } from "../adapters/source-providers";
import type { MigrationCapability } from "../capabilities";

const editionLabels: Record<SourceEdition["id"], string> = {
  "github-com": "GitHub.com",
  "ghe-com": "GHE.com",
  ghes: "GitHub Enterprise Server",
  "gitlab-com": "GitLab.com",
  "gitlab-self-managed": "GitLab Self-Managed",
  "bitbucket-cloud": "Bitbucket Cloud",
  "bitbucket-dc": "Bitbucket Data Center",
};

const fallbackEdition = {
  github: "github-com",
  gitlab: "gitlab-self-managed",
  "bitbucket-server": "bitbucket-dc",
} as const;

export function setupRoutes(profile: MigrationTargetProfile, capabilities: MigrationCapability[]) {
  const targetIssues = new Set(
    profile.platform === "ghes"
      ? getGhesArchiveConfigIssues(profile.id).map((issue) => issue.text)
      : [],
  );
  const routes = capabilities.map((capability) => {
    const edition = capability.sourceEdition ?? fallbackEdition[capability.sourceProvider];
    const label = editionLabels[edition];
    const issues = capability.reasons.flatMap((reason) => {
      if (reason.code === "source-auth-missing") {
        // The generic GitHub fallback represents the default GitHub.com connection.
        const settings =
          !capability.sourceEdition && edition === "github-com"
            ? getServerSourceProviderAdapter("github").sourceAuthSettings("cloud")
            : reason.environment;
        return [`${label} isn't configured. Set ${settings.join(", ")}.`];
      }
      if (reason.code === "target-auth-missing") {
        targetIssues.add(`${reason.message}. Set ${reason.environment.join(", ")}.`);
        return [];
      }
      return (reason.issues ?? [reason.message]).filter((issue) => !targetIssues.has(issue));
    });
    return { edition, label, status: capability.status, issues };
  });
  return { routes, targetIssues: [...targetIssues] };
}
