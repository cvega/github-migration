import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { authStore } from "$lib/server/core/auth/schema";
import { ConfigIssueError } from "$lib/server/core/config-issue";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { KnownFailure } from "$lib/server/core/known-failure";
import { migrateStore } from "$lib/server/migrate/database/schema";
import { POST as startMigration } from "./migrate/+server";
import { POST as confirmRestart } from "./migrate/[id]/confirm-restart/+server";
import { POST as restart } from "./migrate/[id]/restart/+server";
import { POST as startBatch } from "./migrate/batches/+server";
import { __setProfileRouteDependenciesForTests, POST as startProfile } from "./profile/+server";

// Diagnostics are inert fixtures shaped like the secrets that must never be echoed.
const TOKEN_SHAPED = "ghp_inertFixture0123456789abcdefghijkl";

const GITHUB_REQUEST = {
  sourceRepo: "acme/widget",
  targetOrg: "target",
};

function jsonRequest(url: string, body: unknown) {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function seedMigration(id: string, state: string) {
  getDb()
    .prepare(
      `INSERT INTO migrations(id,source_provider,source_api_url,source_org,source_repo,target_org,target_repo,target_profile_id,target_platform,target_api_url,state,started_at)
       VALUES (?,'github','https://api.github.com','acme','widget','target','widget','ghec','ghec','https://api.github.com',?,CURRENT_TIMESTAMP)`,
    )
    .run(id, state);
}

/** Make SQLite itself fail with a token-shaped diagnostic so tests prove it is never echoed. */
function failWrites() {
  for (const event of ["INSERT", "UPDATE"]) {
    getDb().exec(
      `CREATE TRIGGER fail_${event} BEFORE ${event} ON migrations BEGIN SELECT RAISE(ABORT, '${TOKEN_SHAPED}'); END`,
    );
  }
}

let targetRead: ReturnType<typeof spyOn>;
let errors: ReturnType<typeof spyOn>;
let savedTargetToken: string | undefined;
let savedSourceToken: string | undefined;

beforeEach(() => {
  savedTargetToken = process.env.GHEC_TARGET_TOKEN;
  process.env.GHEC_TARGET_TOKEN = "configured";
  savedSourceToken = process.env.GITHUB_CLOUD_SOURCE_TOKEN;
  process.env.GITHUB_CLOUD_SOURCE_TOKEN = "fixture-source";
  targetRead = spyOn(globalThis, "fetch").mockImplementation((async (_url) =>
    Response.json(
      {
        state: "active",
        role: "admin",
        organization: { login: "target" },
      },
      { headers: { "x-oauth-scopes": "admin:org" } },
    )) as typeof fetch);
  errors = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  errors.mockRestore();
  targetRead.mockRestore();
  if (savedTargetToken === undefined) delete process.env.GHEC_TARGET_TOKEN;
  else process.env.GHEC_TARGET_TOKEN = savedTargetToken;
  if (savedSourceToken === undefined) delete process.env.GITHUB_CLOUD_SOURCE_TOKEN;
  else process.env.GITHUB_CLOUD_SOURCE_TOKEN = savedSourceToken;
  closeStore();
});

describe("unexpected failures in API routes", () => {
  test("profile start hides an unexpected provider error behind a fixed message", async () => {
    const restore = __setProfileRouteDependenciesForTests({
      startOrgProfile: () => {
        throw new Error(`upstream rejected ${TOKEN_SHAPED}`);
      },
    });
    try {
      const response = await startProfile({
        request: jsonRequest("http://local/api/profile", { sourceProvider: "github", org: "acme" }),
      } as never);
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "Internal server error" });
      expect(JSON.stringify(errors.mock.calls)).not.toContain(TOKEN_SHAPED);
    } finally {
      restore();
    }
  });

  test("migration, batch and restart routes report a fixed message when the store fails", async () => {
    initStore(":memory:", [migrateStore, authStore]);
    getDb().run(
      "INSERT INTO target_organizations VALUES ('ghec','https://api.github.com','target')",
    );
    seedMigration("failed-one", "failed");
    failWrites();

    const responses = await Promise.all([
      startMigration({
        locals: {},
        request: jsonRequest("http://local/api/migrate", GITHUB_REQUEST),
      } as never),
      startBatch({
        locals: {},
        request: jsonRequest("http://local/api/migrate/batches", {
          repos: ["acme/widget"],
          targetProfileId: "ghec",
          targetOrg: "target",
        }),
      } as never),
      restart({
        locals: {},
        params: { id: "failed-one" },
        request: jsonRequest("http://local/api/migrate/failed-one/restart", {
          targetRepoVisibility: "private",
        }),
      } as never),
    ]);
    for (const response of responses) {
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "Internal server error" });
    }
    expect(JSON.stringify(errors.mock.calls)).not.toContain(TOKEN_SHAPED);
  });

  test("restart confirmation names the operation, not the cause", async () => {
    initStore(":memory:", [migrateStore, authStore]);
    getDb().run(
      "INSERT INTO target_organizations VALUES ('ghec','https://api.github.com','target')",
    );
    seedMigration("uncertain", "reconciliation_required");
    failWrites();
    const response = await confirmRestart({
      locals: {},
      params: { id: "uncertain" },
      request: jsonRequest("http://local/api/migrate/uncertain/confirm-restart", {
        confirmation: "target/widget",
      }),
    } as never);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Migration restart confirmation failed" });
  });
});

describe("known failures in API routes", () => {
  test("profile start names a known cause, even when its text mentions configuration", async () => {
    const restore = __setProfileRouteDependenciesForTests({
      startOrgProfile: () => {
        throw KnownFailure.permission("ARCHIVE_DIR");
      },
    });
    try {
      const response = await startProfile({
        request: jsonRequest("http://local/api/profile", { sourceProvider: "github", org: "acme" }),
      } as never);
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        error: "Permission denied for the resource configured in ARCHIVE_DIR",
      });
    } finally {
      restore();
    }
  });

  test("restart confirmation, restart, start and batch routes name a known cause", async () => {
    initStore(":memory:", [migrateStore, authStore]);
    getDb().run(
      "INSERT INTO target_organizations VALUES ('ghec','https://api.github.com','target')",
    );
    seedMigration("failed-one", "failed");
    seedMigration("uncertain", "reconciliation_required");
    const known = KnownFailure.filesystemMissing("ARCHIVE_DIR");
    const manager = await import("$lib/server/migrate/manager");
    const spies = [
      spyOn(manager, "start").mockImplementation(() => {
        throw known;
      }),
      spyOn(manager, "startBatch").mockImplementation(() => {
        throw known;
      }),
      spyOn(manager, "restart").mockImplementation(() => {
        throw known;
      }),
      spyOn(manager, "confirmRestart").mockImplementation(() => {
        throw known;
      }),
    ];
    try {
      const responses = await Promise.all([
        startMigration({
          locals: {},
          request: jsonRequest("http://local/api/migrate", GITHUB_REQUEST),
        } as never),
        startBatch({
          locals: {},
          request: jsonRequest("http://local/api/migrate/batches", {
            repos: ["acme/widget"],
            targetProfileId: "ghec",
            targetOrg: "target",
          }),
        } as never),
        restart({
          locals: {},
          params: { id: "failed-one" },
          request: jsonRequest("http://local/api/migrate/failed-one/restart", {
            targetRepoVisibility: "private",
          }),
        } as never),
      ]);
      for (const response of responses) {
        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({
          error: "The path configured in ARCHIVE_DIR does not exist",
        });
      }
      const confirmed = await confirmRestart({
        locals: {},
        params: { id: "uncertain" },
        request: jsonRequest("http://local/api/migrate/uncertain/confirm-restart", {
          confirmation: "target/widget",
        }),
      } as never);
      expect(confirmed.status).toBe(500);
      expect(await confirmed.json()).toEqual({
        error:
          "Migration restart confirmation failed: The path configured in ARCHIVE_DIR does not exist",
      });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe("look-alike failures in API routes", () => {
  test("profile start ignores spoofed or rewritten failure classes", async () => {
    const spoofs = [
      Object.assign(Object.create(KnownFailure.prototype), {
        code: "permission",
        message: `credential ${TOKEN_SHAPED}`,
      }),
      Object.assign(Object.create(ConfigIssueError.prototype), {
        issue: { variable: "ARCHIVE_DIR", text: `ARCHIVE_DIR is ${TOKEN_SHAPED}` },
      }),
    ];
    for (const spoof of spoofs) {
      const restore = __setProfileRouteDependenciesForTests({
        startOrgProfile: () => {
          throw spoof;
        },
      });
      try {
        const response = await startProfile({
          request: jsonRequest("http://local/api/profile", {
            sourceProvider: "github",
            org: "acme",
          }),
        } as never);
        expect(JSON.stringify(await response.json())).not.toContain(TOKEN_SHAPED);
        expect(JSON.stringify(errors.mock.calls)).not.toContain(TOKEN_SHAPED);
      } finally {
        restore();
      }
    }
  });
});
