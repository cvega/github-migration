import { config } from "$lib/server/core/config";
import { BitbucketServerClient, normalizeBitbucketServerApiUrl } from "./client";

export interface BitbucketServerSourceConfig {
  apiUrl: string;
  authAvailable: boolean;
}

export class BitbucketServerSourceConfigurationError extends Error {
  constructor() {
    super(
      "BITBUCKET_SERVER_URL, BITBUCKET_SERVER_USERNAME, and BITBUCKET_SERVER_PASSWORD must be configured",
    );
    this.name = "BitbucketServerSourceConfigurationError";
  }
}

const settings = config.sources.bitbucket;

export function getBitbucketServerSourceConfig(): BitbucketServerSourceConfig {
  let apiUrl: string;
  try {
    apiUrl = normalizeBitbucketServerApiUrl(settings.url() ?? "", {
      allowInsecureHttp: settings.allowInsecureHttp(),
    });
  } catch {
    return { apiUrl: "", authAvailable: false };
  }
  return {
    apiUrl,
    authAvailable: Boolean(settings.username() && settings.password()),
  };
}

export function getBitbucketServerSourceClient(): BitbucketServerClient {
  const baseUrl = settings.url()?.trim();
  const username = settings.username();
  const password = settings.password();
  if (!baseUrl || !username || !password) throw new BitbucketServerSourceConfigurationError();
  return new BitbucketServerClient({
    baseUrl,
    username,
    password,
    allowInsecureHttp: settings.allowInsecureHttp(),
  });
}
