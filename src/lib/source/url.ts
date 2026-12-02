import type { SourceProvider } from "./types";

export class LoopbackSourceError extends TypeError {
  constructor() {
    super(
      "Use a hostname for the source URL, such as bitbucket.test mapped to 127.0.0.1 in /etc/hosts; exporters can't reach a loopback address.",
    );
  }
}

export function assertExporterHostname(url: URL): void {
  if (
    url.hostname === "localhost" ||
    url.hostname === "[::1]" ||
    /^127(?:\.\d+){3}$/.test(url.hostname)
  )
    throw new LoopbackSourceError();
}

export function validateProviderSourceHost(url: URL, provider?: SourceProvider): void {
  if (provider === "gitlab" || provider === "bitbucket-server") assertExporterHostname(url);
}

export interface ParseSourceApiUrlOptions {
  label?: string;
  requireHttps?: boolean;
  insecureHttpMessage?: string;
}

export function parseSourceApiUrl(value: string, options: ParseSourceApiUrlOptions = {}): URL {
  const label = options.label ?? "Source API URL";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError(`${label} must be a valid URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new TypeError(`${label} must use HTTP or HTTPS`);
  }
  if (options.requireHttps && url.protocol !== "https:") {
    throw new TypeError(options.insecureHttpMessage ?? `${label} must use HTTPS`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new TypeError(`${label} must not include credentials, a query, or a fragment`);
  }
  return url;
}

export function assertPersistableSourceApiUrl(value: string): void {
  parseSourceApiUrl(value, { requireHttps: true });
}
