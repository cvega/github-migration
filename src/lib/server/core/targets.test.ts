import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  getMigrationTargetClient,
  getMigrationTargetProfile,
  getMigrationTargetProfiles,
  migrationTargetCredentialError,
  requireMigrationTargetProfile,
} from "./targets";

const KEYS = [
  "GHEC_TARGET_URL",
  "GHEC_TARGET_ORGS",
  "GHES_TARGET_ID",
  "GHES_TARGET_NAME",
  "GHES_TARGET_URL",
  "GHES_TARGET_ORGS",
  "GHEC_TARGET_TOKEN",
  "GHEC_TARGET_APP_ID",
  "GHEC_TARGET_APP_PRIVATE_KEY",
  "GHEC_TARGET_APP_INSTALLATION_ID",
  "GHES_TARGET_TOKEN",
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

describe("migration target profiles", () => {
  test("always exposes GHEC as the default target", () => {
    process.env.GHEC_TARGET_ORGS = "  acme,, platform\tacme  ";
    expect(getMigrationTargetProfiles()).toEqual([
      {
        id: "ghec",
        platform: "ghec",
        displayName: "GitHub Enterprise Cloud",
        apiUrl: "https://api.github.com",
        webUrl: "https://github.com",
        organizations: ["acme", "platform"],
      },
    ]);
    expect(getMigrationTargetProfile()).toEqual(getMigrationTargetProfile("ghec"));
    expect(getMigrationTargetProfile("  ghec  ")).toEqual(getMigrationTargetProfile("ghec"));
    expect(requireMigrationTargetProfile()).toEqual(getMigrationTargetProfile("ghec")!);
  });

  test("routes the target client and web links to the configured tenant", () => {
    process.env.GHEC_TARGET_URL = "https://api.acme.ghe.com/";
    process.env.GHEC_TARGET_TOKEN = "fixture-token";
    const target = requireMigrationTargetProfile();
    expect(target.apiUrl).toBe("https://api.acme.ghe.com");
    expect(target.webUrl).toBe("https://acme.ghe.com");
    expect(String(getMigrationTargetClient(target).request.endpoint("GET /user").url)).toBe(
      "https://api.acme.ghe.com/user",
    );
  });

  test("adds a normalized server-owned GHES profile", () => {
    process.env.GHES_TARGET_ID = " production ";
    process.env.GHES_TARGET_NAME = " Production GHES ";
    process.env.GHES_TARGET_URL = "https://ghes.example.com";
    process.env.GHES_TARGET_ORGS = "engineering, platform";

    expect(getMigrationTargetProfile("production")).toEqual({
      id: "production",
      platform: "ghes",
      displayName: "Production GHES",
      apiUrl: "https://ghes.example.com/api/v3",
      webUrl: "https://ghes.example.com",
      organizations: ["engineering", "platform"],
    });
  });

  test("uses stable GHES identity defaults", () => {
    process.env.GHES_TARGET_URL = "https://ghes.example.com";

    expect(getMigrationTargetProfile("ghes")).toEqual({
      id: "ghes",
      platform: "ghes",
      displayName: "ghes.example.com",
      apiUrl: "https://ghes.example.com/api/v3",
      webUrl: "https://ghes.example.com",
      organizations: [],
    });
  });

  test("rejects invalid, colliding, and cloud GHES configuration", () => {
    for (const [id, url] of [
      ["ghec", "https://ghes.example.com"],
      ["INVALID ID", "https://ghes.example.com"],
      ["!production", "https://ghes.example.com"],
      ["production!", "https://ghes.example.com"],
      ["a".repeat(64), "https://ghes.example.com"],
      ["production", "https://api.github.com"],
      ["production", "https://user:secret@ghes.example.com"],
    ]) {
      process.env.GHES_TARGET_ID = id;
      process.env.GHES_TARGET_URL = url;
      expect(getMigrationTargetProfiles()).toHaveLength(1);
    }
  });

  test("fails closed for an unknown target profile", () => {
    expect(getMigrationTargetProfile("missing")).toBeNull();
    expect(() => requireMigrationTargetProfile("missing")).toThrow(/not configured/);
  });
});

const SHARED_TOKEN = "synthetic-shared-token";
const CREDENTIAL_ERROR =
  "GHEC_TARGET_TOKEN matches the GHES administrator token. Configure a separate GHEC credential for the cloud target.";

function ghecTarget() {
  return requireMigrationTargetProfile("ghec");
}

function ghesTarget() {
  process.env.GHES_TARGET_URL = "https://ghes.example.com";
  return requireMigrationTargetProfile("ghes");
}

describe("target credential guard", () => {
  test("rejects a GHEC credential that reuses the GHES administrator token", () => {
    process.env.GHEC_TARGET_TOKEN = SHARED_TOKEN;
    process.env.GHES_TARGET_TOKEN = SHARED_TOKEN;
    expect(migrationTargetCredentialError(ghecTarget())).toBe(CREDENTIAL_ERROR);
    expect(() => getMigrationTargetClient(ghecTarget())).toThrow(CREDENTIAL_ERROR);
  });

  test("compares trimmed tokens", () => {
    process.env.GHEC_TARGET_TOKEN = `  ${SHARED_TOKEN}  `;
    process.env.GHES_TARGET_TOKEN = ` ${SHARED_TOKEN}`;
    expect(migrationTargetCredentialError(ghecTarget())).toBe(CREDENTIAL_ERROR);
  });

  test("accepts distinct GHEC and GHES tokens", () => {
    process.env.GHEC_TARGET_TOKEN = "synthetic-cloud-token";
    process.env.GHES_TARGET_TOKEN = "synthetic-admin-token";
    expect(migrationTargetCredentialError(ghecTarget())).toBeNull();
  });

  test("accepts a GHEC PAT when no GHES administrator token is configured", () => {
    process.env.GHEC_TARGET_TOKEN = SHARED_TOKEN;
    expect(migrationTargetCredentialError(ghecTarget())).toBeNull();
  });

  test("accepts a GHES administrator token when no GHEC PAT is configured", () => {
    process.env.GHES_TARGET_TOKEN = SHARED_TOKEN;
    expect(migrationTargetCredentialError(ghecTarget())).toBeNull();
  });

  test("does not apply the guard when a GHEC GitHub App is configured", () => {
    process.env.GHEC_TARGET_TOKEN = SHARED_TOKEN;
    process.env.GHES_TARGET_TOKEN = SHARED_TOKEN;
    process.env.GHEC_TARGET_APP_ID = "333";
    process.env.GHEC_TARGET_APP_PRIVATE_KEY =
      "-----BEGIN PRIVATE KEY-----\nsynthetic\n-----END PRIVATE KEY-----";
    process.env.GHEC_TARGET_APP_INSTALLATION_ID = "444";
    expect(migrationTargetCredentialError(ghecTarget())).toBeNull();
  });

  test("does not apply the guard to the GHES target itself", () => {
    process.env.GHEC_TARGET_TOKEN = SHARED_TOKEN;
    process.env.GHES_TARGET_TOKEN = SHARED_TOKEN;
    expect(migrationTargetCredentialError(ghesTarget())).toBeNull();
  });
});

describe("target clients", () => {
  test("builds a GHEC client from the target PAT against the cloud API", async () => {
    process.env.GHEC_TARGET_TOKEN = "synthetic-cloud-token";
    const client = getMigrationTargetClient(ghecTarget());
    expect(client.request.endpoint.DEFAULTS.baseUrl).toBe("https://api.github.com");
    expect(await client.auth()).toMatchObject({ token: "synthetic-cloud-token" });
  });

  test("builds a GHES client from the administrator token against the GHES API", async () => {
    process.env.GHEC_TARGET_TOKEN = "synthetic-cloud-token";
    process.env.GHES_TARGET_TOKEN = " synthetic-admin-token ";
    const client = getMigrationTargetClient(ghesTarget());
    expect(client.request.endpoint.DEFAULTS.baseUrl).toBe("https://ghes.example.com/api/v3");
    expect(await client.auth()).toMatchObject({ token: "synthetic-admin-token" });
  });

  test("names the missing GHES administrator token", () => {
    expect(() => getMigrationTargetClient(ghesTarget())).toThrow(
      "GHES_TARGET_TOKEN is required for GHES target operations",
    );
  });

  test("names the missing GHEC credential when no PAT or GitHub App is configured", () => {
    expect(() => getMigrationTargetClient(ghecTarget())).toThrow(
      "No target token provided and no target GitHub App configured",
    );
  });
});
