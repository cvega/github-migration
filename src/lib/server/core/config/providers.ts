import { BITBUCKET_CLOUD_API_URL } from "$lib/source/editions";
import { ConfigIssueError } from "../config-issue";
import { gitlabHosting, type Hosting } from "./hosting";
import { catalogDefault, type SettingReader } from "./read";

export function gitlabSourceSettings(read: SettingReader) {
  return {
    apiUrl: (hosting = gitlabHosting(read)): string | undefined =>
      hosting === "cloud" ? "https://gitlab.com/api/v4" : read.raw("GITLAB_SOURCE_URL"),
    token: (hosting = gitlabHosting(read)): string | undefined =>
      read.trimmed(hosting === "cloud" ? "GITLAB_CLOUD_SOURCE_TOKEN" : "GITLAB_SOURCE_TOKEN"),
    requiredToken: (hosting = gitlabHosting(read)): string =>
      read.required(hosting === "cloud" ? "GITLAB_CLOUD_SOURCE_TOKEN" : "GITLAB_SOURCE_TOKEN"),
    requiredUsername: (hosting = gitlabHosting(read)): string =>
      read.required(
        hosting === "cloud" ? "GITLAB_CLOUD_SOURCE_USERNAME" : "GITLAB_SOURCE_USERNAME",
      ),
    namespaces: (hosting = gitlabHosting(read)): string[] =>
      read.tokens(hosting === "cloud" ? "GITLAB_CLOUD_SOURCE_GROUPS" : "GITLAB_SOURCE_GROUPS"),
    defaultProfileRequestBudget: catalogDefault("GITLAB_SOURCE_PROFILE_REQUEST_BUDGET"),
    profileRequestBudget: (hosting = gitlabHosting(read)): number =>
      read.positiveInteger(
        hosting === "cloud"
          ? "GITLAB_CLOUD_SOURCE_PROFILE_REQUEST_BUDGET"
          : "GITLAB_SOURCE_PROFILE_REQUEST_BUDGET",
      ),
    maxArchiveBytes: (hosting = gitlabHosting(read)): number =>
      read.positiveInteger(
        hosting === "cloud"
          ? "GITLAB_CLOUD_SOURCE_MAX_ARCHIVE_BYTES"
          : "GITLAB_SOURCE_MAX_ARCHIVE_BYTES",
      ),
  };
}

function decodeSftpPrivateKey(value: string): string {
  if (value.startsWith("-----BEGIN")) return value;
  return Buffer.from(value, "base64").toString("utf8");
}

export function bitbucketSourceSettings(read: SettingReader) {
  const hosting = (): Hosting =>
    read.trimmed("BITBUCKET_CLOUD_SOURCE_TOKEN") ? "cloud" : "self-hosted";
  const username = (edition: Hosting = "self-hosted") =>
    read.trimmed(
      edition === "cloud" ? "BITBUCKET_CLOUD_SOURCE_USERNAME" : "BITBUCKET_SOURCE_USERNAME",
    );
  const password = (edition: Hosting = "self-hosted") =>
    edition === "cloud"
      ? read.trimmed("BITBUCKET_CLOUD_SOURCE_TOKEN")
      : read.raw("BITBUCKET_SOURCE_TOKEN");
  return {
    edition: () => (hosting() === "cloud" ? "cloud" : "data-center"),
    cloudWorkspace: () => read.trimmed("BITBUCKET_CLOUD_SOURCE_WORKSPACE"),
    cloudCredentials: () => ({
      workspace: read.trimmed("BITBUCKET_CLOUD_SOURCE_WORKSPACE") ?? "",
      email: username("cloud") ?? "",
      apiToken: password("cloud") ?? "",
      expiresAt: Date.parse(read.trimmed("BITBUCKET_CLOUD_SOURCE_TOKEN_EXPIRES_AT") ?? ""),
    }),
    url: (edition: Hosting = "self-hosted"): string | undefined =>
      edition === "cloud" ? BITBUCKET_CLOUD_API_URL : read.raw("BITBUCKET_SOURCE_URL"),
    /** The server URL required for SFTP archive transfer. */
    sftpUrl(): URL {
      const value = read.required("BITBUCKET_SOURCE_URL");
      try {
        return new URL(value);
      } catch {
        throw new ConfigIssueError("BITBUCKET_SOURCE_URL", "valid-url");
      }
    },
    username,
    requiredUsername: (): string => read.required("BITBUCKET_SOURCE_USERNAME"),
    /** Passwords are used exactly as configured for the source API. */
    password,
    requiredPassword: (): string => read.required("BITBUCKET_SOURCE_TOKEN"),
    allowInsecureHttp: (): boolean => read.flag("BITBUCKET_SOURCE_ALLOW_INSECURE_HTTP"),
    projectKeys: (edition = hosting()): string[] =>
      edition === "cloud"
        ? [read.trimmed("BITBUCKET_CLOUD_SOURCE_WORKSPACE")].filter((key): key is string => !!key)
        : read.tokens("BITBUCKET_SOURCE_PROJECTS"),
    sshHost: (): string | undefined => read.trimmed("BITBUCKET_SOURCE_SSH_HOST"),
    sshPort: (): number => read.positiveInteger("BITBUCKET_SOURCE_SSH_PORT"),
    sshUsername: (): string => read.required("BITBUCKET_SOURCE_SSH_USERNAME"),
    sshPrivateKey: (): string =>
      decodeSftpPrivateKey(read.required("BITBUCKET_SOURCE_SSH_PRIVATE_KEY")),
    sshHostFingerprint: (): string =>
      read.required("BITBUCKET_SOURCE_SSH_HOST_KEY_SHA256").replace(/^SHA256:/i, ""),
    sharedHome: (): string => read.remoteDirectory("BITBUCKET_SOURCE_SHARED_HOME"),
    maxArchiveBytes: (): number => read.positiveInteger("BITBUCKET_SOURCE_MAX_ARCHIVE_BYTES"),
  };
}
