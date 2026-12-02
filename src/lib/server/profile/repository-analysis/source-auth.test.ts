import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { getRepositoryAnalysisSourceToken } from "./source-auth";

const AUTH_ENV_KEYS = [
  "GITHUB_CLOUD_SOURCE_TOKEN",
  "GITHUB_SOURCE_APP_ID",
  "GITHUB_SOURCE_APP_PRIVATE_KEY",
  "GITHUB_SOURCE_APP_INSTALLATION_ID",
  "GITHUB_SOURCE_URL",
  "GITHUB_CLOUD_SOURCE_ORGS",
] as const;
const originalFetch = globalThis.fetch;
const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ format: "pem", type: "pkcs8" })
  .toString();
let savedEnvironment: Record<(typeof AUTH_ENV_KEYS)[number], string | undefined>;

beforeEach(() => {
  savedEnvironment = {} as typeof savedEnvironment;
  for (const key of AUTH_ENV_KEYS) {
    savedEnvironment[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of AUTH_ENV_KEYS) {
    const value = savedEnvironment[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("repository analysis source authentication", () => {
  test("requests a GitHub App installation token from the GHES API", async () => {
    process.env.GITHUB_CLOUD_SOURCE_TOKEN = "cloud";
    process.env.GITHUB_CLOUD_SOURCE_ORGS = "other";
    process.env.GITHUB_SOURCE_URL = "https://ghes.example.com/";
    process.env.GITHUB_SOURCE_APP_ID = "111";
    process.env.GITHUB_SOURCE_APP_PRIVATE_KEY = Buffer.from(privateKey).toString("base64");
    process.env.GITHUB_SOURCE_APP_INSTALLATION_ID = "222";
    let requestedUrl = "";
    globalThis.fetch = (async (input) => {
      requestedUrl = input instanceof Request ? input.url : input.toString();
      return new Response(
        JSON.stringify({
          token: "installation-token",
          expires_at: "2026-08-30T13:00:00Z",
          permissions: {},
          repository_selection: "all",
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    await expect(
      getRepositoryAnalysisSourceToken("https://ghes.example.com/api/v3", "acme/repo"),
    ).resolves.toBe("installation-token");
    expect(requestedUrl).toBe(
      "https://ghes.example.com/api/v3/app/installations/222/access_tokens",
    );
  });

  test("falls back to the configured source PAT", async () => {
    process.env.GITHUB_CLOUD_SOURCE_TOKEN = "source-pat";
    await expect(
      getRepositoryAnalysisSourceToken("https://api.github.com", "acme/repo"),
    ).resolves.toBe("source-pat");
  });

  test("fails when no recoverable source credentials are configured", async () => {
    await expect(
      getRepositoryAnalysisSourceToken("https://api.github.com", "acme/repo"),
    ).rejects.toThrow("Repository analysis requires recoverable source credentials");
  });

  test("a queued profile cannot use credentials after the source instance or organization changes", async () => {
    process.env.GITHUB_CLOUD_SOURCE_TOKEN = "fixture";
    process.env.GITHUB_CLOUD_SOURCE_ORGS = "acme";
    await expect(
      getRepositoryAnalysisSourceToken("https://old.example/api/v3", "acme/repo"),
    ).rejects.toThrow("configured GitHub source");
    await expect(
      getRepositoryAnalysisSourceToken("https://api.github.com", "former/repo"),
    ).rejects.toThrow("scope");
    delete process.env.GITHUB_CLOUD_SOURCE_ORGS;
    await expect(
      getRepositoryAnalysisSourceToken("https://api.github.com", "former/repo"),
    ).resolves.toBe("fixture");
    await expect(
      getRepositoryAnalysisSourceToken("https://old.example/api/v3", "former/repo"),
    ).rejects.toThrow("configured GitHub source");
  });
});
