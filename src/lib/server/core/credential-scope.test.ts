import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  getInputSourceProvider,
  validateCredentialScope,
  validateProfileCredentialScope,
} from "./credential-scope";

const SCOPE_KEYS = [
  "GH_SOURCE_ORG",
  "GH_TARGET_ORG",
  "GITLAB_SOURCE_NAMESPACE",
  "BITBUCKET_SERVER_PROJECT_KEYS",
  "PROFILE_CONNECTION_SCOPE",
  "GHES_TARGET_API_URL",
];
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(SCOPE_KEYS.map((key) => [key, process.env[key]]));
  for (const key of SCOPE_KEYS) delete process.env[key];
  process.env.GH_SOURCE_ORG = "acme";
  process.env.GITLAB_SOURCE_NAMESPACE = "platform";
  process.env.BITBUCKET_SERVER_PROJECT_KEYS = "TEST";
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("source provider of a request", () => {
  test("defaults a missing or unknown provider to GitHub", () => {
    expect(getInputSourceProvider({})).toBe("github");
    expect(getInputSourceProvider({ sourceProvider: "svn" })).toBe("github");
    expect(getInputSourceProvider({ sourceProvider: "gitlab" })).toBe("gitlab");
    expect(getInputSourceProvider({ sourceProvider: "bitbucket-server" })).toBe("bitbucket-server");
  });
});

describe("migration credential scope per provider", () => {
  test.each([
    ["github", "other/widget", "Source organization 'other' is not configured"],
    ["gitlab", "other/widget", "GitLab namespace 'other' is not configured"],
    ["bitbucket-server", "OTHER/widget", "Bitbucket project key 'OTHER' is not configured"],
  ])("%s names its namespace kind when %s is out of scope", (provider, sourceRepo, message) => {
    expect(validateCredentialScope({ sourceProvider: provider, sourceRepo })).toBe(
      `${message} for server credentials`,
    );
  });

  test.each([
    ["github", "ACME/widget"],
    ["gitlab", "Platform/widget"],
    ["bitbucket-server", "test/widget"],
  ])("%s matches its configured namespace case-insensitively", (provider, sourceRepo) => {
    expect(validateCredentialScope({ sourceProvider: provider, sourceRepo })).toBeNull();
  });

  test("only GitLab accepts projects in descendants of a configured namespace", () => {
    expect(
      validateCredentialScope({ sourceProvider: "gitlab", sourceRepo: "platform/team/widget" }),
    ).toBeNull();
    expect(
      validateCredentialScope({ sourceProvider: "gitlab", sourceRepo: "platformer/widget" }),
    ).toBe("GitLab namespace 'platformer' is not configured for server credentials");
  });

  test("request source credentials skip the source namespace scope", () => {
    expect(
      validateCredentialScope({
        sourceProvider: "github",
        sourceRepo: "other/a",
        sourceToken: "t",
      }),
    ).toBeNull();
  });

  test("an invalid path is rejected in the provider's own syntax", () => {
    expect(
      validateCredentialScope({ sourceProvider: "bitbucket-server", sourceRepo: "A/B/C" }),
    ).toBe("Invalid source repository path for server credentials");
    expect(validateCredentialScope({ sourceProvider: "gitlab", sourceRepo: 7 })).toBe(
      "Invalid source repository path for server credentials",
    );
  });
});

describe("profile credential scope per provider", () => {
  test.each([
    ["github", "other", "Source organization 'other'"],
    ["gitlab", "other", "Namespace 'other'"],
    ["bitbucket-server", "OTHER", "Project key 'OTHER'"],
  ] as const)("%s names its namespace kind", (provider, namespace, message) => {
    expect(validateProfileCredentialScope(provider, namespace)).toBe(
      `${message} is not configured for server credentials`,
    );
  });

  test("GitLab descendants are in scope and other providers need an exact match", () => {
    expect(validateProfileCredentialScope("gitlab", "platform/team")).toBeNull();
    process.env.GH_SOURCE_ORG = "acme";
    expect(validateProfileCredentialScope("github", "acme")).toBeNull();
    expect(validateProfileCredentialScope("bitbucket-server", "test")).toBeNull();
    expect(validateProfileCredentialScope("bitbucket-server", "TEST2")).toContain("not configured");
  });

  test("an unconfigured scope or connection-wide profiling allows any namespace", () => {
    delete process.env.GITLAB_SOURCE_NAMESPACE;
    expect(validateProfileCredentialScope("gitlab", "anything")).toBeNull();
    process.env.PROFILE_CONNECTION_SCOPE = "github";
    expect(validateProfileCredentialScope("github", "other")).toBeNull();
  });
});
