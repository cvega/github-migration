import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  getInputSourceProvider,
  validateCredentialScope,
  validateProfileCredentialScope,
} from "./credential-scope";

const SCOPE_KEYS = [
  "GITHUB_SOURCE_ORGS",
  "GHEC_TARGET_ORGS",
  "GITLAB_SOURCE_GROUPS",
  "BITBUCKET_SOURCE_PROJECTS",
  "GHES_TARGET_URL",
];
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(SCOPE_KEYS.map((key) => [key, process.env[key]]));
  for (const key of SCOPE_KEYS) delete process.env[key];
  process.env.GITHUB_SOURCE_ORGS = "acme";
  process.env.GITLAB_SOURCE_GROUPS = "platform";
  process.env.BITBUCKET_SOURCE_PROJECTS = "TEST";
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
    process.env.GITHUB_SOURCE_ORGS = "acme";
    expect(validateProfileCredentialScope("github", "acme")).toBeNull();
    expect(validateProfileCredentialScope("bitbucket-server", "test")).toBeNull();
    expect(validateProfileCredentialScope("bitbucket-server", "TEST2")).toContain("not configured");
  });

  test("an unconfigured scope allows any namespace", () => {
    delete process.env.GITLAB_SOURCE_GROUPS;
    expect(validateProfileCredentialScope("gitlab", "anything")).toBeNull();
    delete process.env.GITHUB_SOURCE_ORGS;
    expect(validateProfileCredentialScope("github", "other")).toBeNull();
  });
});

describe("characterization: migration credential scope rules", () => {
  const CLOUD_KEYS = ["BITBUCKET_CLOUD_SOURCE_TOKEN", "BITBUCKET_CLOUD_SOURCE_WORKSPACE"];
  let cloudSaved: Record<string, string | undefined>;
  beforeEach(() => {
    cloudSaved = Object.fromEntries(CLOUD_KEYS.map((key) => [key, process.env[key]]));
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(cloudSaved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function useBitbucketCloud() {
    process.env.BITBUCKET_CLOUD_SOURCE_TOKEN = "cloud";
    process.env.BITBUCKET_CLOUD_SOURCE_WORKSPACE = "acme-ws";
  }

  test("checks every repository from sourceRepo, repos and items and reports the first outside scope", () => {
    expect(
      validateCredentialScope({
        sourceRepo: "acme/one",
        repos: ["acme/two", "first/out"],
        items: [{ sourceRepo: "second/out" }, null, { other: true }],
      }),
    ).toBe("Source organization 'first' is not configured for server credentials");
    expect(
      validateCredentialScope({
        items: [{ other: true }, { sourceRepo: "second/out" }],
      }),
    ).toBe("Source organization 'second' is not configured for server credentials");
    expect(validateCredentialScope({ repos: "other/not-a-list" })).toBeNull();
  });

  test("a request source app also skips the source namespace scope", () => {
    expect(validateCredentialScope({ sourceRepo: "other/a", sourceApp: { id: 1 } })).toBeNull();
  });

  test("an unconfigured source scope allows any repository", () => {
    delete process.env.GITHUB_SOURCE_ORGS;
    expect(validateCredentialScope({ sourceRepo: "anyone/widget" })).toBeNull();
  });

  test("server target credentials reach only configured target organizations", () => {
    process.env.GHEC_TARGET_ORGS = "dest";
    expect(validateCredentialScope({ sourceRepo: "acme/a", targetOrg: "other" })).toBe(
      "Target organization 'other' is not configured for server credentials",
    );
    expect(validateCredentialScope({ sourceRepo: "acme/a", targetOrg: "DEST" })).toBeNull();
    expect(
      validateCredentialScope({
        sourceRepo: "acme/a",
        targetOrg: "other",
        targetToken: "t",
      }),
    ).toBeNull();
    expect(
      validateCredentialScope({
        sourceRepo: "acme/a",
        targetOrg: "other",
        targetApp: { id: 1 },
      }),
    ).toBeNull();
    expect(validateCredentialScope({ sourceRepo: "acme/a", targetOrg: 7 })).toBeNull();
    delete process.env.GHEC_TARGET_ORGS;
    expect(validateCredentialScope({ sourceRepo: "acme/a", targetOrg: "other" })).toBeNull();
  });

  test("a source scope error takes precedence over a target scope error", () => {
    process.env.GHEC_TARGET_ORGS = "dest";
    expect(validateCredentialScope({ sourceRepo: "other/a", targetOrg: "other" })).toBe(
      "Source organization 'other' is not configured for server credentials",
    );
  });

  test("Bitbucket Cloud binds server credentials to the exact workspace and a valid slug", () => {
    useBitbucketCloud();
    const scope = (sourceRepo: string) =>
      validateCredentialScope({
        sourceProvider: "bitbucket-server",
        sourceRepo,
      });
    expect(scope("acme-ws/good-repo")).toBeNull();
    expect(scope("other/good-repo")).toBe("Bitbucket Cloud workspace is outside configured scope");
    expect(scope("ACME-WS/good-repo")).toBe(
      "Bitbucket Cloud workspace is outside configured scope",
    );
    expect(scope("acme-ws/Bad-Slug")).toBe("Invalid Bitbucket Cloud repository slug");
  });

  test("an empty Cloud workspace admits reachable workspaces for profiles and migrations", () => {
    useBitbucketCloud();
    delete process.env.BITBUCKET_CLOUD_SOURCE_WORKSPACE;
    for (const namespace of ["first", "second"]) {
      expect(validateProfileCredentialScope("bitbucket-server", namespace)).toBeNull();
      expect(
        validateCredentialScope({
          sourceProvider: "bitbucket-server",
          sourceRepo: `${namespace}/repo`,
        }),
      ).toBeNull();
    }
  });

  test("Bitbucket Cloud binds profiles to the workspace", () => {
    useBitbucketCloud();
    expect(validateProfileCredentialScope("bitbucket-server", "acme-ws")).toBeNull();
    expect(validateProfileCredentialScope("bitbucket-server", "other")).toBe(
      "Bitbucket Cloud workspace is outside configured scope",
    );
    expect(validateProfileCredentialScope("github", "other")).toBe(
      "Source organization 'other' is not configured for server credentials",
    );
  });
});
