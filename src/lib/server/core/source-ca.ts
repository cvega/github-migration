import { config } from "./config";

/** Keep additional trust on the source origin, including across redirects. */
export function sourceFetch(baseUrl: string, transport: typeof fetch = globalThis.fetch) {
  const bundle = config.sources.caBundle();
  if (!bundle) return transport;
  const origin = new URL(baseUrl).origin;
  return (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(input instanceof Request ? input.url : input).origin !== origin)
      return transport(input, init);
    return transport(input, {
      ...init,
      redirect: init?.redirect === "manual" ? "manual" : "error",
      tls: { ca: bundle.ca },
    });
  };
}
