import { getServerSourceProviderAdapter } from "$lib/server/application/adapters/source-providers";
import { matchSourceEdition, sourceEditionLabel } from "$lib/source/editions";
import { SOURCE_PROVIDERS } from "$lib/source-provider";

export function configuredReclaimSources() {
  return SOURCE_PROVIDERS.flatMap((provider) => {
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
