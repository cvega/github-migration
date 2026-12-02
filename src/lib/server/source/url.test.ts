import { afterEach, describe, expect, test } from "bun:test";
import {
  assertMigrationSourceApiUrl,
  normalizeBitbucketServerApiUrl,
  normalizeGitLabApiUrl,
  parseConfiguredSourceInventory,
} from "$lib/server/core/source-url";
import type { SourceNamespaceInventory } from "$lib/source/inventory";
import { assertPersistableSourceApiUrl, parseSourceApiUrl } from "$lib/source/url";
import type { SourceProvider } from "$lib/source-provider";

describe("source API URL safety", () => {
  test.each(["127.0.0.1", "[::1]", "localhost"])("rejects loopback source %s", (host) => {
    const url = `http://${host}:8080`;
    const error = new TypeError(
      "Use a hostname for the source URL, such as bitbucket.test mapped to 127.0.0.1 in /etc/hosts; exporters can't reach a loopback address.",
    );
    expect(() => normalizeGitLabApiUrl(url)).toThrow(error);
    expect(() => normalizeBitbucketServerApiUrl(url)).toThrow(error);
    for (const provider of ["gitlab", "bitbucket-server"] as const)
      expect(() => assertMigrationSourceApiUrl(url, provider)).toThrow(error);
  });

  test("accepts credential-free HTTPS URLs and rejects insecure persistence", () => {
    expect(parseSourceApiUrl("https://code.example.com/api/v4").href).toBe(
      "https://code.example.com/api/v4",
    );
    expect(() => assertPersistableSourceApiUrl("http://ghes.example.com/api/v3")).toThrow(
      "must use HTTPS",
    );
  });

  test("rejects non-HTTP and credential-bearing URLs", () => {
    expect(() => assertPersistableSourceApiUrl("not-a-url")).toThrow(
      "Source API URL must be a valid URL",
    );
    expect(() => assertPersistableSourceApiUrl("file:///tmp/source")).toThrow(
      "Source API URL must use HTTP or HTTPS",
    );
    for (const value of [
      "https://token@code.example.com",
      "https://code.example.com?token=secret",
      "https://code.example.com#secret",
    ]) {
      expect(() => assertPersistableSourceApiUrl(value)).toThrow(
        "Source API URL must not include credentials, a query, or a fragment",
      );
    }
  });

  test("uses a caller-provided label for URL errors", () => {
    expect(() => parseSourceApiUrl("not-a-url", { label: "GitLab URL" })).toThrow(
      "GitLab URL must be a valid URL",
    );
  });

  test("can require HTTPS with a provider-specific error", () => {
    expect(() =>
      parseSourceApiUrl("http://code.example.com", {
        label: "GitLab URL",
        requireHttps: true,
        insecureHttpMessage: "GitLab URL must use HTTPS unless insecure HTTP is explicitly enabled",
      }),
    ).toThrow("must use HTTPS unless insecure HTTP is explicitly enabled");
  });
});

describe("configured source URL normalization", () => {
  test.each([
    [" https://CODE.example.com:8443/gitlab/// ", "https://code.example.com:8443/gitlab/api/v4"],
    ["https://gitlab.com/api/v4/", "https://gitlab.com/api/v4"],
    ["https://gitlab.com./", "https://gitlab.com/api/v4"],
  ])("normalizes GitLab URL %s", (input, expected) => {
    expect(normalizeGitLabApiUrl(input)).toBe(expected);
  });

  test.each([
    ["https://gitlab.com:8443", "must be https://gitlab.com"],
    ["https://gitlab.com/prefix", "must be https://gitlab.com"],
    ["http://code.example.com", "must use HTTPS"],
    ["https://user:password@code.example.com", "must not include credentials"],
  ])("rejects GitLab URL %s", (input, reason) => {
    expect(() => normalizeGitLabApiUrl(input)).toThrow(reason);
  });

  test.each([
    [" https://CODE.example.com:8443/scm/// ", "https://code.example.com:8443/scm/rest/api/1.0"],
    ["https://code.example.com/rest/api/1.0/", "https://code.example.com/rest/api/1.0"],
  ])("normalizes Data Center URL %s", (input, expected) => {
    expect(normalizeBitbucketServerApiUrl(input)).toBe(expected);
  });

  test.each([
    ["https://bitbucket.org", "not a Data Center source"],
    ["https://api.bitbucket.org./2.0", "not a Data Center source"],
    ["http://code.example.com", "must use HTTPS"],
    ["https://code.example.com?token=secret", "must not include credentials"],
    ["not-a-url", "must be a valid URL"],
  ])("rejects Data Center URL %s", (input, reason) => {
    expect(() => normalizeBitbucketServerApiUrl(input)).toThrow(reason);
  });

  test("passes the caller's opt-in through to both self-hosted URL normalizers", () => {
    const input = "http://code.example.com/scm/";
    const options = { allowInsecureHttp: true };
    expect(normalizeGitLabApiUrl(input, options)).toBe("http://code.example.com/scm/api/v4");
    expect(normalizeBitbucketServerApiUrl(input, options)).toBe(
      "http://code.example.com/scm/rest/api/1.0",
    );
    expect(() => normalizeGitLabApiUrl("http://gitlab.com", options)).toThrow(
      "must be https://gitlab.com",
    );
  });
});

describe("migration source URL admission", () => {
  const configuredUrl = "http://code.example.com/scm/rest/api/1.0";
  const originalUrl = process.env.BITBUCKET_SERVER_URL;
  const originalOptIn = process.env.BITBUCKET_SERVER_ALLOW_INSECURE_HTTP;

  afterEach(() => {
    if (originalUrl === undefined) delete process.env.BITBUCKET_SERVER_URL;
    else process.env.BITBUCKET_SERVER_URL = originalUrl;
    if (originalOptIn === undefined) delete process.env.BITBUCKET_SERVER_ALLOW_INSECURE_HTTP;
    else process.env.BITBUCKET_SERVER_ALLOW_INSECURE_HTTP = originalOptIn;
  });

  test.each([
    ["Bitbucket Server", "bitbucket-server"],
    ["GitLab", "gitlab"],
    ["GitHub", "github"],
    ["unspecified provider", undefined],
  ] satisfies [string, SourceProvider?][])("admits HTTPS for %s", (_, provider) => {
    process.env.BITBUCKET_SERVER_ALLOW_INSECURE_HTTP = "true";
    delete process.env.BITBUCKET_SERVER_URL;
    expect(() =>
      assertMigrationSourceApiUrl("https://code.example.com/api", provider),
    ).not.toThrow();
  });

  test.each([
    ["Data Center without opt-in", undefined, "bitbucket-server"],
    ["Data Center with opt-in disabled", "false", "bitbucket-server"],
    ["GitLab with the Bitbucket opt-in enabled", "true", "gitlab"],
    ["GitHub with the Bitbucket opt-in enabled", "true", "github"],
    ["unspecified providers with the Bitbucket opt-in enabled", "true", undefined],
  ] satisfies [string, string | undefined, SourceProvider | undefined][])(
    "rejects HTTP for %s",
    (_, optIn, provider) => {
      process.env.BITBUCKET_SERVER_URL = configuredUrl;
      if (optIn === undefined) delete process.env.BITBUCKET_SERVER_ALLOW_INSECURE_HTTP;
      else process.env.BITBUCKET_SERVER_ALLOW_INSECURE_HTTP = optIn;
      expect(() => assertMigrationSourceApiUrl(configuredUrl, provider)).toThrow("must use HTTPS");
    },
  );

  test("limits opted-in HTTP to the exact normalized Data Center API URL", () => {
    process.env.BITBUCKET_SERVER_URL = " http://code.example.com/scm/ ";
    process.env.BITBUCKET_SERVER_ALLOW_INSECURE_HTTP = "true";
    expect(() => assertMigrationSourceApiUrl(configuredUrl, "bitbucket-server")).not.toThrow();
    for (const input of [`${configuredUrl}/`, "http://other.example.com/scm/rest/api/1.0"]) {
      expect(() => assertMigrationSourceApiUrl(input, "bitbucket-server")).toThrow(
        "must match the configured Bitbucket Server URL",
      );
    }
    expect(() =>
      assertMigrationSourceApiUrl(`${configuredUrl}?token=secret`, "bitbucket-server"),
    ).toThrow("must not include credentials");
    delete process.env.BITBUCKET_SERVER_URL;
    expect(() => assertMigrationSourceApiUrl(configuredUrl, "bitbucket-server")).toThrow(TypeError);
  });

  test("applies the migration URL rules when parsing configured inventory", () => {
    process.env.BITBUCKET_SERVER_URL = configuredUrl;
    process.env.BITBUCKET_SERVER_ALLOW_INSECURE_HTTP = "true";
    const inventory: SourceNamespaceInventory = {
      version: 1,
      provider: "bitbucket-server",
      sourceApiUrl: configuredUrl,
      namespace: "PROJECT",
      projectCount: { kind: "exact", value: 0 },
      projects: [],
    };
    expect(parseConfiguredSourceInventory(inventory)).toEqual(inventory);
    expect(() =>
      parseConfiguredSourceInventory({
        ...inventory,
        sourceApiUrl: "http://other.example.com/rest/api/1.0",
      }),
    ).toThrow("must match the configured Bitbucket Server URL");
  });
});
