/**
 * Characterizes how settings are interpreted where they are consumed: which
 * values are trimmed, which blank values count as configured, how lists split,
 * and which defaults apply. These pin the behavior the typed configuration
 * module must preserve.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  getAuthConfig,
  getFormDefaults,
  getGitHubSourceConfig,
  isCredentialOverrideAllowed,
  isSourceAuthAvailable,
  isTargetAuthAvailable,
  resolveSourceAuth,
  resolveTargetAuth,
} from "$lib/server/core/auth";
import { configIssueOf } from "$lib/server/core/config-issue";
import { validateProfileCredentialScope } from "$lib/server/core/credential-scope";
import { sourceTlsPolicyError } from "$lib/server/core/github";
import { assertMigrationSourceApiUrl } from "$lib/server/core/source-url";
import {
  getMigrationTargetClient,
  getMigrationTargetProfiles,
  migrationTargetCredentialError,
} from "$lib/server/core/targets";
import { getRepositoryAnalysisSourceToken } from "$lib/server/profile/repository-analysis/source-auth";
import {
  BitbucketServerSourceConfigurationError,
  getBitbucketServerSourceClient,
  getBitbucketServerSourceConfig,
} from "$lib/server/source/bitbucket/config";
import {
  GitLabSourceConfigurationError,
  getGitLabProfileRequestBudget,
  getGitLabSourceClient,
  getGitLabSourceConfig,
} from "$lib/server/source/gitlab/config";
import { isMannequinTargetAuthAvailable } from "./mannequins";

let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if (/^(GH_|GITHUB_|GHEC_|GHES_|GITLAB_|BITBUCKET_|PROFILE_)/.test(key)) delete process.env[key];
  }
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  for (const [key, value] of Object.entries(saved)) process.env[key] = value;
});

const PEM = "-----BEGIN PRIVATE KEY-----\nsynthetic\n-----END PRIVATE KEY-----";

function set(values: Record<string, string>): void {
  Object.assign(process.env, values);
}

describe("GitHub source and target credentials", () => {
  test("a non-empty PAT counts as configured without trimming", () => {
    set({ GITHUB_SOURCE_TOKEN: "  ", GHEC_TARGET_TOKEN: " target-token " });
    expect(isSourceAuthAvailable()).toBe(true);
    expect(isTargetAuthAvailable()).toBe(true);
    expect(resolveSourceAuth()).toEqual({ token: "  " });
    expect(resolveTargetAuth()).toEqual({ token: " target-token " });
  });

  test("an App needs all three values and is reported without trimming", () => {
    set({ GITHUB_SOURCE_APP_ID: " 7 ", GITHUB_SOURCE_APP_INSTALLATION_ID: " 9 " });
    expect(getAuthConfig().source).toEqual({ mode: "pat", hasEnvPat: false, rateLimit: 5_000 });
    set({
      GITHUB_SOURCE_APP_PRIVATE_KEY: Buffer.from(PEM).toString("base64"),
      GITHUB_SOURCE_TOKEN: "p",
    });
    expect(getAuthConfig().source).toEqual({
      mode: "github-app",
      appId: " 7 ",
      installationId: " 9 ",
      hasEnvPat: true,
      rateLimit: 15_000,
    });
    expect(resolveSourceAuth()).toEqual({ appId: " 7 ", privateKey: PEM, installationId: 9 });
  });

  test("a target App takes precedence over the target PAT", () => {
    set({
      GHEC_TARGET_APP_ID: "11",
      GHEC_TARGET_APP_PRIVATE_KEY: PEM,
      GHEC_TARGET_APP_INSTALLATION_ID: "12",
      GHEC_TARGET_TOKEN: "target-token",
    });
    expect(resolveTargetAuth()).toEqual({ appId: "11", privateKey: PEM, installationId: 12 });
    expect(resolveTargetAuth("request-token")).toEqual({ token: "request-token" });
  });

  test.each([
    [undefined, true],
    ["", true],
    ["yes", true],
    ["false", false],
    [" OFF ", false],
    ["0", false],
    ["No", false],
  ])("credential override %p is allowed: %p", (value, allowed) => {
    if (value !== undefined) set({ GITHUB_ALLOW_CREDENTIAL_OVERRIDE: value });
    expect(isCredentialOverrideAllowed()).toBe(allowed);
  });

  test("form defaults drop an invalid source URL and de-duplicate organizations", () => {
    set({
      GITHUB_SOURCE_URL: "not a url",
      GITHUB_SOURCE_ORGS: "acme, tools\nacme",
      GHEC_TARGET_ORGS: "cloud,,cloud labs",
    });
    expect(getFormDefaults()).toEqual({
      sourceApiUrl: "",
      sourceOrgs: ["acme", "tools"],
      targetOrgs: ["cloud", "labs"],
    });
  });

  test("a blank source URL falls back to GitHub.com", () => {
    set({ GITHUB_SOURCE_URL: "   " });
    expect(getGitHubSourceConfig()).toEqual({
      apiUrl: "https://api.github.com",
      authAvailable: false,
    });
  });

  test("repository analysis trims recoverable source credentials", async () => {
    set({ GITHUB_SOURCE_TOKEN: "  source-token  ", GITHUB_SOURCE_APP_ID: "  " });
    expect(await getRepositoryAnalysisSourceToken("https://api.github.com", "acme/widget")).toBe(
      "source-token",
    );
  });
});

describe("migration targets", () => {
  test("the cloud target lists unique configured organizations", () => {
    set({ GHEC_TARGET_ORGS: "cloud,,labs cloud" });
    expect(getMigrationTargetProfiles()).toEqual([
      expect.objectContaining({ id: "ghec", platform: "ghec", organizations: ["cloud", "labs"] }),
    ]);
  });

  test("a GHES target uses defaults for a blank id and name", () => {
    set({
      GHES_TARGET_URL: "https://ghes.example.com",
      GHES_TARGET_ID: "  ",
      GHES_TARGET_NAME: " ",
      GHES_TARGET_ORGS: "eng eng,ops",
    });
    expect(getMigrationTargetProfiles()[1]).toEqual({
      id: "ghes",
      platform: "ghes",
      displayName: "ghes.example.com",
      apiUrl: "https://ghes.example.com/api/v3",
      webUrl: "https://ghes.example.com",
      organizations: ["eng", "ops"],
    });
  });

  test.each([
    ["an invalid id", { GHES_TARGET_ID: "Bad_ID" }],
    ["the cloud id", { GHES_TARGET_ID: "ghec" }],
    ["a GitHub.com URL", { GHES_TARGET_URL: "https://api.github.com" }],
    ["an invalid URL", { GHES_TARGET_URL: "ghes" }],
  ])("a GHES target is not offered for %s", (_name, values) => {
    set({ GHES_TARGET_URL: "https://ghes.example.com", ...values });
    expect(getMigrationTargetProfiles().map((profile) => profile.id)).toEqual(["ghec"]);
  });

  test("the cloud PAT may not equal the GHES administrator token after trimming", () => {
    set({ GHEC_TARGET_TOKEN: " shared ", GHES_TARGET_TOKEN: "shared  " });
    const [cloud] = getMigrationTargetProfiles();
    if (!cloud) throw new Error("Expected the cloud target");
    expect(migrationTargetCredentialError(cloud)).toContain("GHEC_TARGET_TOKEN matches");
  });

  test("GHES target access requires a non-blank administrator token", () => {
    set({ GHES_TARGET_URL: "https://ghes.example.com", GHES_TARGET_TOKEN: "  " });
    const ghes = getMigrationTargetProfiles()[1];
    if (!ghes) throw new Error("Expected the GHES target");
    expect(() => getMigrationTargetClient(ghes)).toThrow(
      "GHES_TARGET_TOKEN is required for GHES target operations",
    );
    expect(isMannequinTargetAuthAvailable(ghes)).toBe(false);
  });
});

describe("source scopes and transport policy", () => {
  test("profile connection scope exempts listed providers", () => {
    set({ GITLAB_SOURCE_GROUPS: "group", PROFILE_CONNECTION_SCOPE: "bitbucket-server" });
    expect(validateProfileCredentialScope("gitlab", "group/sub")).toBeNull();
    expect(validateProfileCredentialScope("gitlab", "other")).toContain("not configured");
    set({ PROFILE_CONNECTION_SCOPE: "gitlab, bitbucket-server" });
    expect(validateProfileCredentialScope("gitlab", "other")).toBeNull();
  });

  test("insecure TLS exceptions are trimmed, exact entries", () => {
    set({ GITHUB_SOURCE_INSECURE_TLS_URLS: "bad, https://ghes.example.com/api/v3 " });
    expect(sourceTlsPolicyError("https://ghes.example.com/api/v3")).toBeNull();
    expect(sourceTlsPolicyError("https://other.example.com/api/v3")).toContain(
      "GITHUB_SOURCE_INSECURE_TLS_URLS",
    );
  });

  test("insecure Bitbucket HTTP requires exactly 'true' and the configured URL", () => {
    set({ BITBUCKET_SOURCE_URL: "http://bitbucket.example.com" });
    const configured = "http://bitbucket.example.com/rest/api/1.0";
    set({ BITBUCKET_SOURCE_ALLOW_INSECURE_HTTP: "TRUE" });
    expect(() => assertMigrationSourceApiUrl(configured, "bitbucket-server")).toThrow();
    set({ BITBUCKET_SOURCE_ALLOW_INSECURE_HTTP: "true" });
    expect(() => assertMigrationSourceApiUrl(configured, "bitbucket-server")).not.toThrow();
    expect(getBitbucketServerSourceConfig().apiUrl).toBe(configured);
  });
});

describe("GitLab and Bitbucket source credentials", () => {
  test("a Bitbucket password is not trimmed but the username is", () => {
    set({
      BITBUCKET_SOURCE_URL: "https://bitbucket.example.com",
      BITBUCKET_SOURCE_USERNAME: "  ",
      BITBUCKET_SOURCE_TOKEN: "  ",
    });
    expect(getBitbucketServerSourceConfig().authAvailable).toBe(false);
    expect(() => getBitbucketServerSourceClient()).toThrow(BitbucketServerSourceConfigurationError);
    set({ BITBUCKET_SOURCE_USERNAME: "reader" });
    expect(getBitbucketServerSourceConfig().authAvailable).toBe(true);
    expect(() => getBitbucketServerSourceClient()).not.toThrow();
  });

  test("a blank GitLab token is not configured", () => {
    set({ GITLAB_SOURCE_URL: "https://gitlab.example.com", GITLAB_SOURCE_TOKEN: "  " });
    expect(getGitLabSourceConfig()).toEqual({
      apiUrl: "https://gitlab.example.com/api/v4",
      authAvailable: false,
    });
    expect(() => getGitLabSourceClient()).toThrow(GitLabSourceConfigurationError);
  });

  test("the GitLab request budget defaults when blank and names its rule when invalid", () => {
    set({ GITLAB_SOURCE_PROFILE_REQUEST_BUDGET: " " });
    expect(getGitLabProfileRequestBudget()).toBe(100_000);
    set({ GITLAB_SOURCE_PROFILE_REQUEST_BUDGET: "0" });
    let failure: unknown;
    try {
      getGitLabProfileRequestBudget();
    } catch (error) {
      failure = error;
    }
    expect(configIssueOf(failure)).toEqual({
      variable: "GITLAB_SOURCE_PROFILE_REQUEST_BUDGET",
      text: "GITLAB_SOURCE_PROFILE_REQUEST_BUDGET must be a positive integer",
    });
  });
});
