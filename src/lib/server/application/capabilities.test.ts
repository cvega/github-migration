import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { getMigrationTargetProfiles } from "../core/targets";
import { getCapabilityReport, getMigrationCapability, logCapabilityReport } from "./capabilities";
import { setupRoutes } from "./dashboard/setup-routes";

const KEYS = [
  "GITHUB_CLOUD_SOURCE_APP_ID",
  "GHEC_TARGET_APP_PRIVATE_KEY",
  "GITHUB_SOURCE_URL",
  "GITHUB_CLOUD_SOURCE_URL",
  "BITBUCKET_CLOUD_SOURCE_USERNAME",
  "GITLAB_CLOUD_SOURCE_TOKEN",
  "GITLAB_CLOUD_SOURCE_USERNAME",
  "GITLAB_CLOUD_SOURCE_GROUPS",
  "GITHUB_CLOUD_SOURCE_TOKEN",
  "GITHUB_CLOUD_SOURCE_ORGS",
  "GITHUB_SOURCE_TOKEN",
  "GHEC_TARGET_TOKEN",
  "GITLAB_SOURCE_URL",
  "GITLAB_SOURCE_TOKEN",
  "GITLAB_SOURCE_USERNAME",
  "BITBUCKET_SOURCE_URL",
  "BITBUCKET_SOURCE_USERNAME",
  "BITBUCKET_SOURCE_TOKEN",
  "BITBUCKET_SOURCE_SSH_USERNAME",
  "BITBUCKET_SOURCE_SSH_PRIVATE_KEY",
  "BITBUCKET_SOURCE_SSH_HOST_KEY_SHA256",
  "ARCHIVE_DIR",
  "GHES_TARGET_URL",
  "GHES_TARGET_USERNAME",
  "GHES_TARGET_TOKEN",
  "GHES_TARGET_SSH_PRIVATE_KEY",
  "GHES_TARGET_SSH_HOST_KEY_SHA256",
  "GHES_TARGET_SSH_PORT",
  "GITLAB_EXPORTER_IMAGE",
  "BITBUCKET_EXPORTER_IMAGE",
  "EXPORTER_RUNTIME",
  "GL_EXPORTER_RUNTIME",
  "EXPORTER_ARCHIVE_VOLUME",
  "GL_EXPORTER_ARCHIVE_VOLUME",
] as const;

const saved = new Map<string, string | undefined>();

beforeEach(() => {
  for (const key of KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of KEYS) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
});

function configureBitbucketGhes(): void {
  process.env.GHES_TARGET_URL = "https://ghes.example.com";
  process.env.GHES_TARGET_USERNAME = "site-admin";
  process.env.GHES_TARGET_TOKEN = "synthetic-admin-token";
  process.env.GHES_TARGET_SSH_PRIVATE_KEY =
    "-----BEGIN PRIVATE KEY-----\nsynthetic\n-----END PRIVATE KEY-----";
  process.env.GHES_TARGET_SSH_HOST_KEY_SHA256 = "synthetic-fingerprint";
  process.env.ARCHIVE_DIR = "/archives";
  process.env.EXPORTER_ARCHIVE_VOLUME = "gh-migrate-archives";
  process.env.BITBUCKET_SOURCE_URL = "https://bitbucket.example.com";
  process.env.BITBUCKET_SOURCE_USERNAME = "migration-user";
  process.env.BITBUCKET_SOURCE_TOKEN = "synthetic-password";
  process.env.BITBUCKET_EXPORTER_IMAGE = "gh-migrate/bbs-exporter:latest";
}

describe("migration capability report", () => {
  test.each([
    ["", "GitHub.com"],
    ["https://api.example.ghe.com", "GHE.com"],
  ])("labels both connections for each vendor with GitHub cloud at %s", (apiUrl, githubLabel) => {
    Object.assign(process.env, {
      GITHUB_CLOUD_SOURCE_URL: apiUrl,
      GITHUB_CLOUD_SOURCE_TOKEN: "fixture",
      GITHUB_SOURCE_URL: "https://ghes.example.com",
      GITLAB_SOURCE_URL: "https://gitlab.example.com",
      GITLAB_CLOUD_SOURCE_TOKEN: "fixture",
      BITBUCKET_SOURCE_URL: "https://bitbucket.example.com",
      BITBUCKET_CLOUD_SOURCE_USERNAME: "fixture",
    });
    const [target] = getMigrationTargetProfiles();
    if (!target) throw new Error("Missing default GHEC target");
    const { routes, targetIssues } = setupRoutes(target, getCapabilityReport().migrations);
    expect(routes.map(({ label }) => label)).toEqual([
      githubLabel,
      "GitHub Enterprise Server",
      "GitLab.com",
      "GitLab Self-Managed",
      "Bitbucket Cloud",
      "Bitbucket Data Center",
    ]);
    expect(targetIssues).toHaveLength(2);
    expect(targetIssues).toContain("ARCHIVE_DIR is required");
    expect(routes.flatMap(({ issues }) => issues)).not.toContain("ARCHIVE_DIR is required");
  });

  test("guides partial GitHub App setup and lists each missing source setting once", () => {
    Object.assign(process.env, {
      GITHUB_CLOUD_SOURCE_APP_ID: "configured-id",
      GHEC_TARGET_APP_PRIVATE_KEY: "configured-key",
      GITLAB_SOURCE_URL: "https://gitlab.example.com",
      GHES_TARGET_URL: "https://ghes.example.com",
    });
    const targets = getMigrationTargetProfiles().map((profile) =>
      setupRoutes(
        profile,
        getCapabilityReport().migrations.filter((c) => c.targetProfileId === profile.id),
      ),
    );
    const [cloud, enterprise] = targets;
    expect(cloud?.routes[0]?.issues).toEqual([
      "GitHub.com isn't configured. Set GITHUB_CLOUD_SOURCE_TOKEN or GITHUB_CLOUD_SOURCE_APP_PRIVATE_KEY and GITHUB_CLOUD_SOURCE_APP_INSTALLATION_ID.",
    ]);
    expect(cloud?.targetIssues).toContain(
      "Missing GitHub target authentication. Set GHEC_TARGET_TOKEN or GHEC_TARGET_APP_ID and GHEC_TARGET_APP_INSTALLATION_ID.",
    );
    expect(JSON.stringify(targets)).not.toContain("configured-key");
    expect(enterprise?.targetIssues).toContain("EXPORTER_ARCHIVE_VOLUME is required");
    expect(enterprise?.routes.flatMap(({ issues }) => issues)).not.toContain(
      "EXPORTER_ARCHIVE_VOLUME is required",
    );
    const gitlab = enterprise?.routes.find(({ label }) => label === "GitLab Self-Managed");
    expect(gitlab?.issues).toContain(
      "GitLab Self-Managed isn't configured. Set GITLAB_SOURCE_TOKEN.",
    );
    expect(gitlab?.issues).not.toContain("GITLAB_SOURCE_TOKEN is required");
    expect(gitlab?.issues).toContain("GITLAB_EXPORTER_IMAGE is required");
  });

  test("reports stable blockers for every default-target source route", () => {
    expect(getCapabilityReport().migrations).toEqual([
      {
        sourceProvider: "github",
        targetProfileId: "ghec",
        targetPlatform: "ghec",
        status: "blocked",
        reasons: [
          {
            code: "source-auth-missing",
            message: "Missing GitHub source authentication",
            environment: [
              "GITHUB_SOURCE_TOKEN",
              "GITHUB_SOURCE_APP_ID",
              "GITHUB_SOURCE_APP_PRIVATE_KEY",
              "GITHUB_SOURCE_APP_INSTALLATION_ID",
            ],
          },
          {
            code: "target-auth-missing",
            message: "Missing GitHub target authentication",
            environment: [
              "GHEC_TARGET_TOKEN",
              "GHEC_TARGET_APP_ID",
              "GHEC_TARGET_APP_PRIVATE_KEY",
              "GHEC_TARGET_APP_INSTALLATION_ID",
            ],
          },
        ],
      },
      {
        sourceProvider: "gitlab",
        targetProfileId: "ghec",
        targetPlatform: "ghec",
        status: "blocked",
        reasons: [
          {
            code: "source-auth-missing",
            message: "Missing GitLab source authentication",
            environment: ["GITLAB_SOURCE_URL", "GITLAB_SOURCE_TOKEN"],
          },
          {
            code: "gitlab-archive-storage-missing",
            message: "GitLab migration archive storage is not configured: ARCHIVE_DIR is required",
            environment: ["ARCHIVE_DIR"],
            issues: ["ARCHIVE_DIR is required"],
          },
          {
            code: "target-auth-missing",
            message: "Missing GitHub target authentication",
            environment: [
              "GHEC_TARGET_TOKEN",
              "GHEC_TARGET_APP_ID",
              "GHEC_TARGET_APP_PRIVATE_KEY",
              "GHEC_TARGET_APP_INSTALLATION_ID",
            ],
          },
        ],
      },
      {
        sourceProvider: "bitbucket-server",
        targetProfileId: "ghec",
        targetPlatform: "ghec",
        status: "blocked",
        reasons: [
          {
            code: "source-auth-missing",
            message: "Missing Bitbucket Data Center source authentication",
            environment: [
              "BITBUCKET_SOURCE_URL",
              "BITBUCKET_SOURCE_USERNAME",
              "BITBUCKET_SOURCE_TOKEN",
            ],
          },
          {
            code: "bitbucket-sftp-missing",
            message:
              "Bitbucket migration SFTP is not configured: BITBUCKET_SOURCE_URL is required; BITBUCKET_SOURCE_SSH_USERNAME is required; BITBUCKET_SOURCE_SSH_PRIVATE_KEY is required; BITBUCKET_SOURCE_SSH_HOST_KEY_SHA256 is required; ARCHIVE_DIR is required",
            environment: [
              "BITBUCKET_SOURCE_URL",
              "BITBUCKET_SOURCE_SSH_USERNAME",
              "BITBUCKET_SOURCE_SSH_PRIVATE_KEY",
              "BITBUCKET_SOURCE_SSH_HOST_KEY_SHA256",
              "ARCHIVE_DIR",
            ],
            issues: [
              "BITBUCKET_SOURCE_URL is required",
              "BITBUCKET_SOURCE_SSH_USERNAME is required",
              "BITBUCKET_SOURCE_SSH_PRIVATE_KEY is required",
              "BITBUCKET_SOURCE_SSH_HOST_KEY_SHA256 is required",
              "ARCHIVE_DIR is required",
            ],
          },
          {
            code: "target-auth-missing",
            message: "Missing GitHub target authentication",
            environment: [
              "GHEC_TARGET_TOKEN",
              "GHEC_TARGET_APP_ID",
              "GHEC_TARGET_APP_PRIVATE_KEY",
              "GHEC_TARGET_APP_INSTALLATION_ID",
            ],
          },
        ],
      },
    ]);
  });

  test("reports an unknown target with its remediation setting", () => {
    expect(getMigrationCapability("github", "missing")).toEqual({
      sourceProvider: "github",
      targetProfileId: "missing",
      targetPlatform: null,
      status: "blocked",
      reasons: [
        {
          code: "target-profile-not-configured",
          message: "Migration target profile 'missing' is not configured",
          environment: ["GHES_TARGET_URL"],
        },
      ],
    });
  });

  test("accepts request credentials only for the GitHub-to-GHEC route", () => {
    expect(
      getMigrationCapability("github", "ghec", {
        sourceAuthProvided: true,
        targetAuthProvided: true,
      }),
    ).toMatchObject({ status: "ready", reasons: [] });
    expect(
      getMigrationCapability("gitlab", "ghec", {
        sourceAuthProvided: true,
        targetAuthProvided: true,
      }).reasons.map((reason) => reason.code),
    ).toEqual(["source-auth-missing", "gitlab-archive-storage-missing"]);

    process.env.GITLAB_SOURCE_URL = "https://gitlab.example.com";
    process.env.GITLAB_SOURCE_TOKEN = "gitlab-token";
    process.env.ARCHIVE_DIR = "/archives";
    expect(getMigrationCapability("gitlab", "ghec", { targetAuthProvided: true })).toMatchObject({
      status: "ready",
      reasons: [],
    });
  });

  test("distinguishes supported GHES execution by source provider", () => {
    process.env.GHES_TARGET_URL = "https://ghes.example.com";
    process.env.GHES_TARGET_USERNAME = "site-admin";
    process.env.GHES_TARGET_TOKEN = "admin-token";
    process.env.GHES_TARGET_SSH_PRIVATE_KEY =
      "-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----";
    process.env.GHES_TARGET_SSH_HOST_KEY_SHA256 = "fingerprint";
    process.env.ARCHIVE_DIR = "/archives";
    process.env.EXPORTER_ARCHIVE_VOLUME = "gh-migrate-archives";
    process.env.BITBUCKET_SOURCE_URL = "https://bitbucket.example.com";
    process.env.BITBUCKET_SOURCE_USERNAME = "migration-user";
    process.env.BITBUCKET_SOURCE_TOKEN = "password";
    process.env.BITBUCKET_EXPORTER_IMAGE = "gh-migrate/bbs-exporter:latest";

    const capabilities = getCapabilityReport().migrations.filter(
      (capability) => capability.targetPlatform === "ghes",
    );
    expect(capabilities.map(({ sourceProvider, status }) => [sourceProvider, status])).toEqual([
      ["github", "unsupported"],
      ["gitlab", "blocked"],
      ["bitbucket-server", "ready"],
    ]);
    expect(getMigrationCapability("github", "ghes")).toEqual({
      sourceProvider: "github",
      targetProfileId: "ghes",
      targetPlatform: "ghes",
      status: "unsupported",
      reasons: [
        {
          code: "migration-route-unsupported",
          message: "GitHub migrations to ghes.example.com are not supported",
          environment: [],
        },
      ],
    });
  });

  test("names only the missing setting when GHES execution is nearly configured", () => {
    configureBitbucketGhes();
    delete process.env.EXPORTER_ARCHIVE_VOLUME;

    expect(getMigrationCapability("bitbucket-server", "ghes")).toMatchObject({
      status: "blocked",
      reasons: [
        {
          code: "ghes-execution-invalid",
          message:
            "GHES migration execution is not fully configured for Bitbucket Data Center: EXPORTER_ARCHIVE_VOLUME is required",
          environment: ["EXPORTER_ARCHIVE_VOLUME"],
          issues: ["EXPORTER_ARCHIVE_VOLUME is required"],
        },
      ],
    });
  });

  test("states the violated rule without echoing the configured value", () => {
    configureBitbucketGhes();
    process.env.ARCHIVE_DIR = "relative/synthetic-path-value";
    process.env.GHES_TARGET_SSH_PRIVATE_KEY = "synthetic-not-a-key";
    process.env.GHES_TARGET_SSH_PORT = "70000-synthetic";

    const reason = getMigrationCapability("bitbucket-server", "ghes").reasons[0];
    expect(reason?.issues).toEqual([
      "GHES_TARGET_SSH_PORT must be an integer between 1 and 65535",
      "GHES_TARGET_SSH_PRIVATE_KEY must be PEM or base64-encoded PEM",
      "ARCHIVE_DIR must be an absolute path",
    ]);
    expect(reason?.environment).toEqual([
      "GHES_TARGET_SSH_PORT",
      "GHES_TARGET_SSH_PRIVATE_KEY",
      "ARCHIVE_DIR",
    ]);
    expect(JSON.stringify(reason)).not.toContain("synthetic");
  });

  test.each(["https://gitlab.com", "https://gitlab.example.invalid"])(
    "reports GitLab-to-GHES from %s ready only with the GitLab exporter settings",
    (url) => {
      configureBitbucketGhes();
      const prefix = url === "https://gitlab.com" ? "GITLAB_CLOUD_SOURCE" : "GITLAB_SOURCE";
      if (prefix === "GITLAB_SOURCE") process.env.GITLAB_SOURCE_URL = url;
      process.env[`${prefix}_TOKEN`] = "synthetic-gitlab-token";
      const blocked = getMigrationCapability("gitlab", "ghes");
      expect(blocked.status).toBe("blocked");
      expect(blocked.reasons.flatMap(({ environment }) => environment)).toEqual([
        "GITLAB_EXPORTER_IMAGE",
        `${prefix}_USERNAME`,
      ]);
      expect(JSON.stringify(blocked)).not.toContain("synthetic");

      process.env[`${prefix}_USERNAME`] = "migration-user";
      process.env.GITLAB_EXPORTER_IMAGE = "gh-migrate/gl-exporter:synthetic";
      expect(getMigrationCapability("gitlab", "ghes")).toMatchObject({
        status: "ready",
        reasons: [],
      });
      // The GHEC route does not need the exporter or the GHES appliance.
      delete process.env.GITLAB_EXPORTER_IMAGE;
      delete process.env.GHES_TARGET_SSH_PRIVATE_KEY;
      expect(getMigrationCapability("gitlab", "ghec")).toMatchObject({
        status: "blocked",
        reasons: [{ code: "target-auth-missing" }],
      });
    },
  );

  test("reports migration capabilities with obsolete environment settings present", () => {
    process.env.GL_EXPORTER_RUNTIME = "podman";
    process.env.GL_EXPORTER_ARCHIVE_VOLUME = "old-archives";

    const report = getCapabilityReport();
    expect(Object.keys(report)).toEqual(["migrations"]);
    expect(report.migrations).toHaveLength(3);
  });

  test("logs route reason codes and setting names without credential values or alias warnings", () => {
    process.env.GITHUB_CLOUD_SOURCE_TOKEN = "source-secret";
    process.env.GL_EXPORTER_RUNTIME = "legacy-runtime";
    const messages: string[] = [];
    const logger = {
      info: (message: string) => messages.push(message),
      warn: (message: string) => messages.push(message),
    };
    logCapabilityReport(getCapabilityReport(), logger);

    expect(messages.join("\n")).toContain("github-com->ghec=blocked(target-auth-missing)");
    expect(messages).toHaveLength(1);
    expect(messages.join("\n")).not.toContain("source-secret");
    expect(messages.join("\n")).not.toContain("legacy-runtime");

    process.env.GHEC_TARGET_TOKEN = "target-secret";
    messages.length = 0;
    logCapabilityReport(getCapabilityReport(), logger);
    expect(messages.join("\n")).not.toContain("target-secret");
    expect(messages[0]).toBe(
      "[setup] Migration capabilities: github-com->ghec=ready; gitlab->ghec=blocked(source-auth-missing,gitlab-archive-storage-missing: ARCHIVE_DIR is required); bitbucket-server->ghec=blocked(source-auth-missing,bitbucket-sftp-missing: BITBUCKET_SOURCE_URL is required; BITBUCKET_SOURCE_SSH_USERNAME is required; BITBUCKET_SOURCE_SSH_PRIVATE_KEY is required; BITBUCKET_SOURCE_SSH_HOST_KEY_SHA256 is required; ARCHIVE_DIR is required)",
    );
  });

  test("logs the setting names and rules behind a blocked route without values", () => {
    configureBitbucketGhes();
    delete process.env.EXPORTER_ARCHIVE_VOLUME;
    process.env.GHEC_TARGET_TOKEN = "synthetic-target-token";
    const messages: string[] = [];
    logCapabilityReport(getCapabilityReport(), { info: (message) => messages.push(message) });

    expect(messages[0]).toContain(
      "bitbucket-dc->ghes=blocked(ghes-execution-invalid: EXPORTER_ARCHIVE_VOLUME is required)",
    );
    expect(messages[0]).not.toContain("synthetic");
  });
});
