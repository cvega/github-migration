import { lookup, resolve4, resolve6 } from "node:dns/promises";
import { isIP } from "node:net";
import { assertExporterHostname } from "$lib/source/url";

export class ExporterSourceResolutionError extends Error {
  constructor(hostname: string) {
    super(`Can't resolve ${hostname} from the dashboard; check the source URL.`);
  }
}

export async function exporterHostOverride(
  sourceUrl: string,
  systemAddress = async (host: string) => (await lookup(host)).address,
  dnsAddresses = (host: string, family: number) => (family === 6 ? resolve6(host) : resolve4(host)),
): Promise<string | null> {
  const url = new URL(sourceUrl);
  assertExporterHostname(url);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const address = await systemAddress(hostname).catch(() => {
    throw new ExporterSourceResolutionError(hostname);
  });
  const family = isIP(address);
  if ((family === 4 && address.startsWith("127.")) || address === "::1")
    return `${hostname}:host-gateway`;
  if (isIP(hostname)) return null;
  // A system resolver may select a hosts-file entry even when DNS has a different answer.
  const records: string[] = await dnsAddresses(hostname, family).catch(() => []);
  return records.includes(address) ? null : `${hostname}:${address}`;
}
