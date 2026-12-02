import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  BitbucketServerSourceConfigurationError,
  getActiveBitbucketSourceConfig,
  getBitbucketServerSourceClient,
  getBitbucketServerSourceConfig,
} from "./config";

const ENV_KEYS = [
  "BITBUCKET_SOURCE_URL",
  "BITBUCKET_SOURCE_USERNAME",
  "BITBUCKET_SOURCE_TOKEN",
  "BITBUCKET_SOURCE_ALLOW_INSECURE_HTTP",
  "BITBUCKET_SOURCE_EDITION",
  "BITBUCKET_SOURCE_WORKSPACE",
  "BITBUCKET_SOURCE_TOKEN_EXPIRES_AT",
] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("Bitbucket Server source credentials", () => {
  beforeEach(() => {
    process.env.BITBUCKET_SOURCE_EDITION = "data-center";
    delete process.env.BITBUCKET_SOURCE_ALLOW_INSECURE_HTTP;
  });

  test("requires an explicit URL, username, and password", () => {
    for (const [url, username, password] of [
      [undefined, "migration-user", "password"],
      ["https://bitbucket.example.com", undefined, "password"],
      ["https://bitbucket.example.com", "migration-user", undefined],
      ["   ", "migration-user", "password"],
      ["https://bitbucket.example.com", "   ", "password"],
    ] as const) {
      if (url === undefined) delete process.env.BITBUCKET_SOURCE_URL;
      else process.env.BITBUCKET_SOURCE_URL = url;
      if (username === undefined) delete process.env.BITBUCKET_SOURCE_USERNAME;
      else process.env.BITBUCKET_SOURCE_USERNAME = username;
      if (password === undefined) delete process.env.BITBUCKET_SOURCE_TOKEN;
      else process.env.BITBUCKET_SOURCE_TOKEN = password;

      expect(getBitbucketServerSourceConfig().authAvailable).toBe(false);
      try {
        getBitbucketServerSourceClient();
        throw new Error("expected Bitbucket configuration failure");
      } catch (error) {
        expect(error).toBeInstanceOf(BitbucketServerSourceConfigurationError);
        expect((error as Error).name).toBe("BitbucketServerSourceConfigurationError");
        expect((error as Error).message).toBe(
          "BITBUCKET_SOURCE_URL, BITBUCKET_SOURCE_USERNAME, and BITBUCKET_SOURCE_TOKEN must be configured",
        );
      }
    }
  });

  test("normalizes safe configuration without exposing credentials", () => {
    process.env.BITBUCKET_SOURCE_URL = " https://bitbucket.example.com/ ";
    process.env.BITBUCKET_SOURCE_USERNAME = " migration-user ";
    process.env.BITBUCKET_SOURCE_TOKEN = "never-print-this";

    expect(getBitbucketServerSourceConfig()).toEqual({
      apiUrl: "https://bitbucket.example.com/rest/api/1.0",
      authAvailable: true,
    });
    const client = getBitbucketServerSourceClient();
    expect(client.apiUrl).toBe("https://bitbucket.example.com/rest/api/1.0");
    expect(JSON.stringify(client)).not.toContain("never-print-this");
  });

  test("requires HTTPS unless the administrator explicitly opts out", () => {
    process.env.BITBUCKET_SOURCE_URL = "http://bitbucket.local";
    process.env.BITBUCKET_SOURCE_USERNAME = "migration-user";
    process.env.BITBUCKET_SOURCE_TOKEN = "password";
    expect(getBitbucketServerSourceConfig()).toEqual({ apiUrl: "", authAvailable: false });
    expect(() => getBitbucketServerSourceClient()).toThrow("HTTPS");

    process.env.BITBUCKET_SOURCE_ALLOW_INSECURE_HTTP = "TRUE";
    expect(getBitbucketServerSourceConfig()).toEqual({ apiUrl: "", authAvailable: false });

    process.env.BITBUCKET_SOURCE_ALLOW_INSECURE_HTTP = "true";
    expect(getBitbucketServerSourceConfig()).toEqual({
      apiUrl: "http://bitbucket.local/rest/api/1.0",
      authAvailable: true,
    });
    expect(getBitbucketServerSourceClient().apiUrl).toBe("http://bitbucket.local/rest/api/1.0");
  });
});

describe("active Bitbucket source edition", () => {
  const cloudApiUrl = "https://api.bitbucket.org/2.0";
  const unavailable = { apiUrl: "", authAvailable: false };

  function configureDataCenter() {
    process.env.BITBUCKET_SOURCE_URL = "https://bitbucket.example.com/scm/";
    process.env.BITBUCKET_SOURCE_USERNAME = "migration-user";
    process.env.BITBUCKET_SOURCE_TOKEN = "fixture-password";
  }

  function configureCloud() {
    process.env.BITBUCKET_SOURCE_WORKSPACE = "migration-workspace";
    process.env.BITBUCKET_SOURCE_USERNAME = "migration@example.com";
    process.env.BITBUCKET_SOURCE_TOKEN = "fixture-token";
    process.env.BITBUCKET_SOURCE_TOKEN_EXPIRES_AT = new Date(
      Date.now() + 60 * 60 * 1_000,
    ).toISOString();
  }

  test.each([
    ["unset", undefined],
    ["data-center", "data-center"],
  ])("selects Data Center with edition %s", (_, edition) => {
    configureDataCenter();
    configureCloud();
    if (edition === undefined) delete process.env.BITBUCKET_SOURCE_EDITION;
    else process.env.BITBUCKET_SOURCE_EDITION = edition;

    expect(getActiveBitbucketSourceConfig()).toEqual({
      apiUrl: "https://bitbucket.example.com/scm/rest/api/1.0",
      authAvailable: true,
    });
  });

  test("selects Cloud and disables Data Center even with valid Data Center credentials", () => {
    configureDataCenter();
    configureCloud();
    process.env.BITBUCKET_SOURCE_EDITION = "cloud";

    expect(getActiveBitbucketSourceConfig()).toEqual({ apiUrl: cloudApiUrl, authAvailable: true });
    expect(getBitbucketServerSourceConfig()).toEqual(unavailable);
    expect(() => getBitbucketServerSourceClient()).toThrow(BitbucketServerSourceConfigurationError);
  });

  test.each([
    ["BITBUCKET_SOURCE_WORKSPACE", "invalid/workspace"],
    ["BITBUCKET_SOURCE_USERNAME", "invalid-email"],
    ["BITBUCKET_SOURCE_TOKEN", ""],
    ["BITBUCKET_SOURCE_TOKEN_EXPIRES_AT", "2000-01-01T00:00:00Z"],
    ["BITBUCKET_SOURCE_TOKEN_EXPIRES_AT", "invalid-expiry"],
  ])("marks Cloud authentication unavailable with %s set to %s", (key, value) => {
    configureDataCenter();
    configureCloud();
    process.env.BITBUCKET_SOURCE_EDITION = "cloud";
    process.env[key] = value;

    expect(getActiveBitbucketSourceConfig()).toEqual({ apiUrl: cloudApiUrl, authAvailable: false });
  });

  test("leaves the active source unavailable for an unknown edition", () => {
    configureDataCenter();
    configureCloud();
    process.env.BITBUCKET_SOURCE_EDITION = "unknown";
    expect(getActiveBitbucketSourceConfig()).toEqual(unavailable);
    expect(() => getBitbucketServerSourceClient()).toThrow(BitbucketServerSourceConfigurationError);
  });
});
