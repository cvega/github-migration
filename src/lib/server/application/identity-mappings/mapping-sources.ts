import { error } from "@sveltejs/kit";
import { getServerSourceProviderAdapter } from "$lib/server/application/adapters/source-providers";
import { matchSourceEdition, sourceEditionLabel } from "$lib/source/editions";
import { SOURCE_PROVIDERS, type SourceProvider } from "$lib/source-provider";

function connections<P extends SourceProvider>(providers: readonly P[]) {
  return providers.flatMap((provider) => {
    const adapter = getServerSourceProviderAdapter(provider);
    return (["self-hosted", "cloud"] as const).flatMap((hosting) => {
      if (hosting === "cloud" && !adapter.cloudConfigured()) return [];
      const { apiUrl } = adapter.connection(hosting);
      if (matchSourceEdition(provider, apiUrl)?.hosting !== hosting) return [];
      const { label, host } = sourceEditionLabel(provider, apiUrl);
      return [{ provider, origin: new URL(apiUrl).origin, label: `${label} · ${host}`, apiUrl }];
    });
  });
}

export function configuredMappingSources() {
  return connections(SOURCE_PROVIDERS);
}

export function ghesSources() {
  return connections(["bitbucket-server", "gitlab"] as const);
}

export function selectedGhesSource(kind: string, origin: FormDataEntryValue | null) {
  const sources = ghesSources().filter(
    ({ provider }) =>
      kind === `ghe-migrator:${provider}` || kind === `ghe-migrator:${provider}:team`,
  );
  const source =
    origin === null && sources.length === 1 ? sources[0] : sources.find((s) => s.origin === origin);
  if (!source) error(400, "Choose a configured source.");
  return source;
}
