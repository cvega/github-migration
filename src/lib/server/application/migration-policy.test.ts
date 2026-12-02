import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { validateAuthAvailable } from "./migration-policy";

const KEYS = [
  "GITLAB_CLOUD_SOURCE_TOKEN",
  "GITLAB_CLOUD_SOURCE_USERNAME",
  "GITLAB_CLOUD_SOURCE_GROUPS",
  "GITHUB_CLOUD_SOURCE_TOKEN",
  "GITHUB_CLOUD_SOURCE_ORGS",
  "GITHUB_SOURCE_TOKEN",
  "GHEC_TARGET_TOKEN",
  "GITHUB_SOURCE_APP_ID",
  "GITHUB_SOURCE_APP_PRIVATE_KEY",
  "GITHUB_SOURCE_APP_INSTALLATION_ID",
  "GHEC_TARGET_APP_ID",
  "GHEC_TARGET_APP_PRIVATE_KEY",
  "GHEC_TARGET_APP_INSTALLATION_ID",
  "GITHUB_ALLOW_CREDENTIAL_OVERRIDE",
  "GITHUB_SOURCE_ALLOWED_URLS",
  "GITHUB_SOURCE_URL",
  "GITHUB_SOURCE_ORGS",
  "GHEC_TARGET_ORGS",
  "GITLAB_SOURCE_URL",
  "GITLAB_SOURCE_TOKEN",
  "GITLAB_SOURCE_GROUPS",
  "BITBUCKET_CLOUD_SOURCE_TOKEN",
  "BITBUCKET_CLOUD_SOURCE_USERNAME",
  "BITBUCKET_CLOUD_SOURCE_WORKSPACE",
  "BITBUCKET_CLOUD_SOURCE_TOKEN_EXPIRES_AT",
  "BITBUCKET_SOURCE_URL",
  "BITBUCKET_SOURCE_USERNAME",
  "BITBUCKET_SOURCE_TOKEN",
  "BITBUCKET_SOURCE_PROJECTS",
  "BITBUCKET_SOURCE_SSH_USERNAME",
  "BITBUCKET_SOURCE_SSH_PRIVATE_KEY",
  "BITBUCKET_SOURCE_SSH_HOST_KEY_SHA256",
  "BITBUCKET_SOURCE_ALLOW_INSECURE_HTTP",
  "ARCHIVE_DIR",
  "GHES_TARGET_URL",
  "GHES_TARGET_USERNAME",
  "GHES_TARGET_TOKEN",
  "GHES_TARGET_SSH_PRIVATE_KEY",
  "GHES_TARGET_SSH_HOST_KEY_SHA256",
  "EXPORTER_ARCHIVE_VOLUME",
  "GITLAB_SOURCE_USERNAME",
  "GITLAB_EXPORTER_IMAGE",
];
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  for (const key of KEYS) delete process.env[key];
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function configureGitLab(): void {
  process.env.GITLAB_SOURCE_URL = "https://gitlab.example.com";
  process.env.GITLAB_SOURCE_TOKEN = "synthetic-gitlab";
  process.env.ARCHIVE_DIR = "/archives";
  process.env.GHEC_TARGET_TOKEN = "synthetic-target";
}

/** GitLab plus the GHES appliance and gl-exporter settings, all synthetic. */
function configureGitLabGhes(sourceUrl: string): void {
  configureGitLab();
  const prefix = sourceUrl === "https://gitlab.com" ? "GITLAB_CLOUD_SOURCE" : "GITLAB_SOURCE";
  if (prefix === "GITLAB_CLOUD_SOURCE") {
    delete process.env.GITLAB_SOURCE_URL;
    delete process.env.GITLAB_SOURCE_TOKEN;
    process.env.GITLAB_CLOUD_SOURCE_TOKEN = "synthetic-cloud";
  }
  process.env[`${prefix}_GROUPS`] = "acme";
  process.env[`${prefix}_USERNAME`] = "migration-user";
  process.env.GITLAB_EXPORTER_IMAGE = "gh-migrate/gl-exporter:synthetic";
  process.env.GHES_TARGET_URL = "https://ghes.example.com";
  process.env.GHES_TARGET_USERNAME = "site-admin";
  process.env.GHES_TARGET_TOKEN = "synthetic-admin";
  process.env.GHES_TARGET_SSH_PRIVATE_KEY =
    "-----BEGIN PRIVATE KEY-----\nsynthetic\n-----END PRIVATE KEY-----";
  process.env.GHES_TARGET_SSH_HOST_KEY_SHA256 = "synthetic-fingerprint";
  process.env.EXPORTER_ARCHIVE_VOLUME = "gh-migrate-archives";
}

function configureBitbucket(): void {
  process.env.BITBUCKET_SOURCE_URL = "https://bitbucket.example.com";
  process.env.BITBUCKET_SOURCE_USERNAME = "migration-user";
  process.env.BITBUCKET_SOURCE_TOKEN = "synthetic-password";
  process.env.BITBUCKET_SOURCE_SSH_USERNAME = "git";
  process.env.BITBUCKET_SOURCE_SSH_PRIVATE_KEY =
    "-----BEGIN PRIVATE KEY-----\nsynthetic\n-----END PRIVATE KEY-----";
  process.env.BITBUCKET_SOURCE_SSH_HOST_KEY_SHA256 = "synthetic-fingerprint";
  process.env.ARCHIVE_DIR = "/archives";
  process.env.GHEC_TARGET_TOKEN = "synthetic-target";
}

describe("migration admission by source provider", () => {
  test("Cloud admission binds one workspace, credential and GHEC target", () => {
    configureBitbucket();
    Object.assign(process.env, {
      BITBUCKET_SOURCE_TOKEN: "",
      BITBUCKET_CLOUD_SOURCE_WORKSPACE: "work",
      BITBUCKET_CLOUD_SOURCE_USERNAME: "worker@example.invalid",
      BITBUCKET_CLOUD_SOURCE_TOKEN: "",
      BITBUCKET_CLOUD_SOURCE_TOKEN_EXPIRES_AT: "2099-01-01",
      GHES_TARGET_URL: "https://appliance.example/api/v3",
    });
    const admit = (sourceRepo: string, sourceApiUrl?: string, targetProfileId = "ghec") =>
      validateAuthAvailable({
        sourceProvider: "bitbucket-server",
        sourceRepo,
        sourceApiUrl,
        targetProfileId,
      });
    expect(admit("work/repo")).not.toBeNull();
    process.env.BITBUCKET_CLOUD_SOURCE_TOKEN = "local-test";
    expect(admit("work/repo")).toBeNull();
    expect(admit("work/Repo")).not.toBeNull();
    expect(admit("WORK/repo")).not.toBeNull();
    expect(admit("work-extra/repo")).not.toBeNull();
    expect(admit("work/repo", "https://dc.example/rest/api/1.0")).not.toBeNull();
    expect(admit("work/repo", undefined, "ghes")).not.toBeNull();
    process.env.BITBUCKET_CLOUD_SOURCE_TOKEN_EXPIRES_AT = "2000-01-01";
    expect(admit("work/repo")).not.toBeNull();
  });
  test.each(["127.0.0.1", "localhost", "[::1]"])(
    "reports the configured loopback source %s",
    (host) => {
      configureBitbucket();
      configureGitLab();
      process.env.BITBUCKET_SOURCE_URL = process.env.GITLAB_SOURCE_URL = `https://${host}`;
      for (const sourceProvider of ["bitbucket-server", "gitlab"] as const)
        expect(validateAuthAvailable({ sourceProvider })).toBe(
          "Use a hostname for the source URL, such as bitbucket.test mapped to 127.0.0.1 in /etc/hosts; exporters can't reach a loopback address.",
        );
    },
  );
  test("rejects Bitbucket Cloud even with a fully configured Data Center connection", () => {
    configureBitbucket();
    process.env.BITBUCKET_SOURCE_URL = "https://api.bitbucket.org/2.0";
    expect(validateAuthAvailable({ sourceProvider: "bitbucket-server" })).toBe(
      "Source API URL is invalid",
    );
  });
  test("admits a configured GitLab.com source through the shared GHEC route", () => {
    configureGitLab();
    delete process.env.GITLAB_SOURCE_URL;
    process.env.GITLAB_CLOUD_SOURCE_TOKEN = "fixture";
    expect(validateAuthAvailable({ sourceProvider: "gitlab" })).toBeNull();
  });
  test("keeps GitLab.com server credentials on the configured namespace and origin", () => {
    configureGitLab();
    delete process.env.GITLAB_SOURCE_URL;
    process.env.GITLAB_CLOUD_SOURCE_TOKEN = "fixture";
    process.env.GITLAB_CLOUD_SOURCE_GROUPS = "acme";
    const admit = (sourceRepo: string, sourceApiUrl?: string) =>
      validateAuthAvailable({ sourceProvider: "gitlab", sourceRepo, sourceApiUrl });
    expect(admit("acme/team/widget")).toBeNull();
    expect(admit("acme/team/widget", "https://gitlab.com/api/v4")).toBeNull();
    expect(admit("gitlab-org/gitlab")).toBe(
      "GitLab namespace 'gitlab-org' is not configured for server credentials",
    );
    expect(admit("acme/widget", "https://gitlab.example.com")).toBe(
      "Selected migration connection is unavailable. Check GITLAB_SOURCE_*.",
    );
    for (const url of ["http://gitlab.com", "https://gitlab.com:8443", "https://gitlab.com/x"]) {
      expect(admit("acme/widget", url)).toBe("Source API URL is invalid");
    }
  });
  test("blocks a hosted GitLab source whose configured URL cannot be GitLab.com", () => {
    configureGitLab();
    process.env.GITLAB_SOURCE_URL = "http://gitlab.com";
    expect(validateAuthAvailable({ sourceProvider: "gitlab" })).toBe("Source API URL is invalid");
  });
  describe.each([
    ["GitLab.com", "https://gitlab.com", "https://gitlab.example.com"],
    ["self-managed GitLab", "https://gitlab.example.com", "https://gitlab.com"],
  ])("%s to GHES", (_edition, sourceUrl, otherEditionUrl) => {
    const admit = (overrides: Record<string, unknown> = {}) =>
      validateAuthAvailable({
        sourceProvider: "gitlab",
        targetProfileId: "ghes",
        sourceRepo: "acme/team/widget",
        ...overrides,
      });

    test("admits only the configured source, namespace and server credentials", () => {
      configureGitLabGhes(sourceUrl);
      expect(admit()).toBeNull();
      expect(admit({ sourceApiUrl: `${sourceUrl}/api/v4` })).toBeNull();
      expect(admit({ sourceRepo: "other/widget" })).toBe(
        "GitLab namespace 'other' is not configured for server credentials",
      );
      expect(admit({ sourceApiUrl: otherEditionUrl })).toContain(
        otherEditionUrl === "https://gitlab.com" ? "GITLAB_CLOUD_SOURCE_*" : "GITLAB_SOURCE_*",
      );
      expect(admit({ sourceToken: "request" })).toBe(
        "GitLab source credentials must be configured on the server",
      );
      process.env.GITHUB_ALLOW_CREDENTIAL_OVERRIDE = "true";
      expect(admit({ targetToken: "request" })).toBe(
        "GHES target credentials must be configured on the server",
      );
    });

    test("is not ready until the GitLab exporter can authenticate", () => {
      configureGitLabGhes(sourceUrl);
      const setting =
        sourceUrl === "https://gitlab.com"
          ? "GITLAB_CLOUD_SOURCE_USERNAME"
          : "GITLAB_SOURCE_USERNAME";
      delete process.env[setting];
      expect(admit()).toBe(
        `GHES migration execution is not fully configured for GitLab: ${setting} is required`,
      );
      // The GHEC route is unaffected by the GHES exporter settings.
      expect(admit({ targetProfileId: undefined })).toBeNull();
    });
  });

  test.each([
    ["gitlab", "GitLab"],
    ["bitbucket-server", "Bitbucket"],
  ])("%s rejects request source credentials", (sourceProvider, label) => {
    expect(validateAuthAvailable({ sourceProvider, sourceToken: "request" })).toBe(
      `${label} source credentials must be configured on the server`,
    );
    expect(validateAuthAvailable({ sourceProvider, sourceApp: { appId: "1" } })).toBe(
      `${label} source credentials must be configured on the server`,
    );
  });

  test.each([
    ["gitlab", "GitLab"],
    ["bitbucket-server", "Bitbucket"],
  ])("%s rejects every GitHub-only source option", (sourceProvider, label) => {
    for (const option of [
      "noSslVerify",
      "lockSource",
      "archiveSource",
      "directPassthrough",
      "gitArchivePath",
      "metadataArchivePath",
    ]) {
      expect(validateAuthAvailable({ sourceProvider, [option]: true })).toBe(
        `${label} migrations do not support GitHub source archive, lock, passthrough, or SSL override options`,
      );
    }
  });

  test("reports the first capability blocker of a server-credential source", () => {
    expect(validateAuthAvailable({ sourceProvider: "gitlab" })).toBe("Source API URL is invalid");
    process.env.GITLAB_SOURCE_URL = "https://gitlab.example.com";
    process.env.BITBUCKET_SOURCE_URL = "https://bitbucket.example.com";
    expect(validateAuthAvailable({ sourceProvider: "gitlab" })).toBe(
      "Selected migration connection is unavailable. Check GITLAB_SOURCE_*.",
    );
    expect(validateAuthAvailable({ sourceProvider: "bitbucket-server" })).toBe(
      "Selected migration connection is unavailable. Check BITBUCKET_SOURCE_*.",
    );
  });

  test("a GitHub source cannot target GHES", () => {
    process.env.GHES_TARGET_URL = "https://ghes.example.com";
    expect(validateAuthAvailable({ targetProfileId: "ghes" })).toBe(
      "GitHub migrations to ghes.example.com are not supported",
    );
  });

  test("a GitLab source must use the server-configured GitLab URL and scope", () => {
    configureGitLab();
    expect(validateAuthAvailable({ sourceProvider: "gitlab" })).toBeNull();
    expect(
      validateAuthAvailable({
        sourceProvider: "gitlab",
        sourceApiUrl: "https://gitlab.other.example/api/v4",
      }),
    ).toBe("Selected migration connection is unavailable. Check GITLAB_SOURCE_*.");
    process.env.GITLAB_SOURCE_GROUPS = "platform";
    expect(validateAuthAvailable({ sourceProvider: "gitlab", sourceRepo: "other/app" })).toBe(
      "GitLab namespace 'other' is not configured for server credentials",
    );
  });

  test("a Bitbucket source must use the server-configured Bitbucket URL and scope", () => {
    configureBitbucket();
    expect(validateAuthAvailable({ sourceProvider: "bitbucket-server" })).toBeNull();
    expect(
      validateAuthAvailable({
        sourceProvider: "bitbucket-server",
        sourceApiUrl: "https://bitbucket.other.example",
      }),
    ).toBe("Selected migration connection is unavailable. Check BITBUCKET_SOURCE_*.");
    expect(
      validateAuthAvailable({ sourceProvider: "bitbucket-server", sourceApiUrl: "not a url" }),
    ).toBe("Source API URL is invalid");
  });

  test("a GitHub source with server credentials must use the configured GitHub URL", () => {
    process.env.GITHUB_CLOUD_SOURCE_TOKEN = "synthetic-source";
    process.env.GHEC_TARGET_TOKEN = "synthetic-target";
    expect(validateAuthAvailable({})).toBeNull();
    expect(validateAuthAvailable({ sourceApiUrl: "https://ghes.example.com/api/v3" })).toBe(
      "Selected migration connection is unavailable. Check GITHUB_SOURCE_*.",
    );
  });
});
