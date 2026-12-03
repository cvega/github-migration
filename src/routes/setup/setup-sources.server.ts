import { getServerSourceProviderAdapter } from "$lib/server/application/adapters/source-providers";
import { isSourceAppConfigured } from "$lib/server/core/auth";
import { config } from "$lib/server/core/config";
import type { Hosting } from "$lib/server/core/config/hosting";
import { sourceEditionLabel } from "$lib/source/editions";

interface SourceFacts {
  scope: string;
  fact: [label: string, value: string];
}

function githubFacts(hosting: Hosting): SourceFacts {
  const app = isSourceAppConfigured(hosting);
  const siteAdmin = hosting === "self-hosted" && !app;
  const names = config.sources.github.organizations(hosting);
  return {
    scope:
      names.join(", ") ||
      (siteAdmin
        ? "All organizations on this appliance"
        : "All organizations this token can reach"),
    fact: [
      "Credential",
      app ? "GitHub App" : siteAdmin ? "Site administrator token" : "Personal access token",
    ],
  };
}

function gitlabFacts(hosting: Hosting, transferReady: boolean): SourceFacts {
  return {
    scope:
      config.sources.gitlab.namespaces(hosting).join(", ") ||
      (hosting === "cloud" ? "Select a group when profiling" : "All groups this token can reach"),
    fact: ["Archive storage", transferReady ? "Configured" : "Required for migration"],
  };
}

function bitbucketFacts(hosting: Hosting, transferReady: boolean): SourceFacts {
  const cloud = hosting === "cloud";
  return {
    scope:
      config.sources.bitbucket.projectKeys(hosting).join(", ") ||
      (cloud ? "Select a workspace when profiling" : "All projects this account can reach"),
    fact: cloud
      ? ["Archive storage", transferReady ? "Configured" : "Required for migration"]
      : ["Export transfer", transferReady ? "SFTP configured" : "SFTP required for migration"],
  };
}

const vendors = [
  {
    provider: "github",
    name: "GitHub",
    icon: "mark-github",
    facts: githubFacts,
  },
  {
    provider: "gitlab",
    name: "GitLab",
    icon: "gitlab-logo",
    facts: gitlabFacts,
  },
  {
    provider: "bitbucket-server",
    name: "Bitbucket",
    icon: "bitbucket-logo",
    facts: bitbucketFacts,
  },
] as const;

function sourceRow(vendor: (typeof vendors)[number], hosting: Hosting) {
  const { provider } = vendor;
  const adapter = getServerSourceProviderAdapter(provider);
  const { apiUrl, authAvailable } = adapter.connection(hosting);
  const edition = sourceEditionLabel(provider, apiUrl);
  if (!edition.host || edition.hosting !== hosting || !authAvailable) return null;
  const transferReady = !adapter.ghecArchive(hosting)?.issues().length;
  return {
    id: edition.id,
    label: edition.label,
    hosting,
    host: edition.host,
    transferReady,
    facts: vendor.facts(hosting, transferReady),
  };
}

export function setupSourceGroups() {
  return vendors
    .map((vendor) => ({
      provider: vendor.provider,
      name: vendor.name,
      icon: vendor.icon,
      sources: [sourceRow(vendor, "cloud"), sourceRow(vendor, "self-hosted")].filter(
        (source) => source !== null,
      ),
    }))
    .filter(({ sources }) => sources.length > 0);
}
