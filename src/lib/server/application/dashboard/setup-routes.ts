import type { MigrationTargetProfile } from "$lib/migration-target";
import { config } from "$lib/server/core/config";
import { getGhesArchiveConfigIssues } from "$lib/server/core/ghes-target";
import { SOURCE_EDITIONS, type SourceEdition } from "$lib/source/editions";
import { getServerSourceProviderAdapter } from "../adapters/source-providers";
import { type MigrationCapability, TARGET_AUTH_ENV } from "../capabilities";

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

function credentialChoices(missing: string[]) {
  const token = missing.find((name) => name.endsWith("_TOKEN"));
  const app = missing.filter((name) => name.includes("_APP_"));
  return token && app.length ? `${token} or ${app.join(" and ")}` : missing.join(", ");
}

function setupRoute(capability: MigrationCapability, targetIssues: Set<string>) {
  const provider = capability.sourceProvider;
  const edition = capability.sourceEdition ?? fallbackEdition[provider];
  const label = editionLabels[edition];
  const issues = new Set<string>();
  const sourceAuth = capability.reasons.find((reason) => reason.code === "source-auth-missing");
  const covered = new Set<string>();
  if (sourceAuth) {
    const hosting = SOURCE_EDITIONS[provider].find((entry) => entry.id === edition)?.hosting;
    const settings = getServerSourceProviderAdapter(provider).sourceAuthSettings(hosting);
    const missing = config.auth.missingSettings(settings);
    for (const name of missing) covered.add(`${name} is required`);
    issues.add(
      missing.length
        ? `${label} isn't configured. Set ${credentialChoices(missing)}.`
        : sourceAuth.message,
    );
  }
  for (const reason of capability.reasons) {
    if (reason.code === "source-auth-missing") continue;
    if (reason.code === "target-auth-missing") {
      targetIssues.add(
        `${reason.message}. Set ${credentialChoices(config.auth.missingSettings(TARGET_AUTH_ENV))}.`,
      );
      continue;
    }
    for (const issue of reason.issues ?? [reason.message]) {
      // Promote shared storage only on cards whose routes actually require it.
      if (issue.startsWith("ARCHIVE_DIR ") || issue.startsWith("EXPORTER_ARCHIVE_VOLUME ")) {
        targetIssues.add(issue);
      } else if (!covered.has(issue) && !targetIssues.has(issue)) {
        issues.add(issue);
      }
    }
  }
  return { edition, label, status: capability.status, issues: [...issues] };
}

export function setupRoutes(profile: MigrationTargetProfile, capabilities: MigrationCapability[]) {
  const targetIssues = new Set(
    profile.platform === "ghes"
      ? getGhesArchiveConfigIssues(profile.id).map((issue) => issue.text)
      : [],
  );
  const routes = capabilities.map((capability) => setupRoute(capability, targetIssues));
  return { routes, targetIssues: [...targetIssues] };
}
