import { ConfigIssueError } from "../config-issue";
import { catalogDefault, type SettingReader } from "./read";

export function gitlabSourceSettings(read: SettingReader) {
  return {
    apiUrl: (): string | undefined => read.raw("GITLAB_SOURCE_API_URL"),
    token: (): string | undefined => read.trimmed("GITLAB_SOURCE_PAT"),
    requiredToken: (): string => read.required("GITLAB_SOURCE_PAT"),
    requiredUsername: (): string => read.required("GITLAB_SOURCE_USERNAME"),
    namespaces: (): string[] => read.tokens("GITLAB_SOURCE_NAMESPACE"),
    defaultProfileRequestBudget: catalogDefault("GITLAB_SOURCE_PROFILE_REQUEST_BUDGET"),
    profileRequestBudget: (): number =>
      read.positiveInteger("GITLAB_SOURCE_PROFILE_REQUEST_BUDGET"),
    maxArchiveBytes: (): number => read.positiveInteger("GITLAB_SOURCE_MAX_ARCHIVE_BYTES"),
  };
}

function decodeSftpPrivateKey(value: string): string {
  if (value.startsWith("-----BEGIN")) return value;
  return Buffer.from(value, "base64").toString("utf8");
}

export function bitbucketSourceSettings(read: SettingReader) {
  return {
    edition: () => read.trimmed("BITBUCKET_SOURCE_EDITION") ?? "data-center",
    cloudWorkspace: () => read.trimmed("BITBUCKET_CLOUD_WORKSPACE"),
    cloudCredentials: () => ({
      workspace: read.trimmed("BITBUCKET_CLOUD_WORKSPACE") ?? "",
      email: read.trimmed("BITBUCKET_CLOUD_EMAIL") ?? "",
      apiToken: read.trimmed("BITBUCKET_CLOUD_API_TOKEN") ?? "",
      expiresAt: Date.parse(read.trimmed("BITBUCKET_CLOUD_TOKEN_EXPIRES_AT") ?? ""),
    }),
    url: (): string | undefined => read.raw("BITBUCKET_SERVER_URL"),
    /** The server URL required for SFTP archive transfer. */
    sftpUrl(): URL {
      const value = read.required("BITBUCKET_SERVER_URL");
      try {
        return new URL(value);
      } catch {
        throw new ConfigIssueError("BITBUCKET_SERVER_URL", "valid-url");
      }
    },
    username: (): string | undefined => read.trimmed("BITBUCKET_SERVER_USERNAME"),
    requiredUsername: (): string => read.required("BITBUCKET_SERVER_USERNAME"),
    /** Passwords are used exactly as configured for the source API. */
    password: (): string | undefined => read.raw("BITBUCKET_SERVER_PASSWORD"),
    requiredPassword: (): string => read.required("BITBUCKET_SERVER_PASSWORD"),
    allowInsecureHttp: (): boolean => read.flag("BITBUCKET_SERVER_ALLOW_INSECURE_HTTP"),
    projectKeys: (): string[] =>
      read.trimmed("BITBUCKET_SOURCE_EDITION") === "cloud"
        ? [read.trimmed("BITBUCKET_CLOUD_WORKSPACE") ?? ""]
        : read.tokens("BITBUCKET_SERVER_PROJECT_KEYS"),
    sshHost: (): string | undefined => read.trimmed("BITBUCKET_SERVER_SSH_HOST"),
    sshPort: (): number => read.positiveInteger("BITBUCKET_SERVER_SSH_PORT"),
    sshUsername: (): string => read.required("BITBUCKET_SERVER_SSH_USERNAME"),
    sshPrivateKey: (): string =>
      decodeSftpPrivateKey(read.required("BITBUCKET_SERVER_SSH_PRIVATE_KEY")),
    sshHostFingerprint: (): string =>
      read.required("BITBUCKET_SERVER_SSH_HOST_KEY_SHA256").replace(/^SHA256:/i, ""),
    sharedHome: (): string => read.remoteDirectory("BITBUCKET_SERVER_SHARED_HOME"),
    maxArchiveBytes: (): number => read.positiveInteger("BITBUCKET_SERVER_MAX_ARCHIVE_BYTES"),
  };
}

export function profileSourceSettings(read: SettingReader) {
  return {
    /** Providers whose profiles may cover the connection's full readable scope. */
    connectionScope: (): string[] => read.tokens("PROFILE_CONNECTION_SCOPE"),
  };
}
