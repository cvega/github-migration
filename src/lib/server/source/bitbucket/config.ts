import { config } from "$lib/server/core/config";
import { BITBUCKET_CLOUD_API_URL } from "$lib/source/editions";
import { BitbucketServerClient, normalizeBitbucketServerApiUrl } from "./client";
import { BitbucketCloudDiscovery } from "./cloud-discovery";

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
  if (settings.edition() !== "data-center") return { apiUrl: "", authAvailable: false };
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
  if (settings.edition() !== "data-center") throw new BitbucketServerSourceConfigurationError();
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

export function getActiveBitbucketSourceConfig(): BitbucketServerSourceConfig {
  if (settings.edition() !== "cloud") return getBitbucketServerSourceConfig();
  const connection = settings.cloudCredentials();
  const apiUrl = BITBUCKET_CLOUD_API_URL;
  try {
    new BitbucketCloudDiscovery(connection).request(connection.workspace);
    return { apiUrl, authAvailable: true };
  } catch {
    return { apiUrl, authAvailable: false };
  }
}
