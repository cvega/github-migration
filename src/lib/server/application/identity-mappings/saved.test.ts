import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { listAuditEvents } from "$lib/server/core/auth/audit";
import { closeStore, initStore } from "$lib/server/core/db";
import { listIdentityMappings } from "$lib/server/migrate/database/identity-mappings";
import {
  bytesOf,
  INVALID_UTF8,
  MULTIBYTE_SPLITS,
  splitAt,
  utf8,
} from "$lib/server/migrate/ghes/ssh-bytes.fixture";
import { DOMAIN_STORES } from "$lib/server/schemas";
import { saveMappingInput } from "./saved";

const keys = [
  "GH_TARGET_PAT",
  "GH_TARGET_ORG",
  "GHES_TARGET_API_URL",
  "GHES_TARGET_ORG",
  "GHES_TARGET_ADMIN_PAT",
  "BITBUCKET_SOURCE_EDITION",
  "BITBUCKET_SERVER_URL",
] as const;
const original = new Map(keys.map((key) => [key, process.env[key]]));
const GHES_API = "https://ghes.example.com/api/v3";
const locals = { authEnabled: false } as App.Locals;

beforeEach(() => {
  initStore(":memory:", [...DOMAIN_STORES]);
  for (const key of keys) delete process.env[key];
  process.env.GH_TARGET_ORG = "cloud-org";
  process.env.GH_TARGET_PAT = "cloud-token";
  process.env.GHES_TARGET_API_URL = "https://ghes.example.com";
  process.env.GHES_TARGET_ORG = "server-org";
  process.env.GHES_TARGET_ADMIN_PAT = "server-token";
  process.env.BITBUCKET_SERVER_URL = "https://bitbucket.example.com";
});

afterEach(() => {
  closeStore();
  for (const key of keys) {
    const value = original.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function form(fields: Record<string, string | File>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

const ghes = { target: "ghes", organization: " server-org " };

describe("saving identity mappings", () => {
  test.each([
    [
      "an unknown target",
      { target: "unknown", organization: "server-org", sourceKind: "mannequin-id" },
    ],
    ["no target", { organization: "server-org", sourceKind: "mannequin-id" }],
    [
      "another target's organization",
      { target: "ghes", organization: "cloud-org", sourceKind: "mannequin-id" },
    ],
    ["an unknown identity type", { ...ghes, sourceKind: "email" }],
    [
      "a GHES identity type on a GHEC target",
      { target: "ghec", organization: "cloud-org", sourceKind: "ghe-migrator:gitlab" },
    ],
  ])("rejects %s before reading any mapping", async (_name, fields) => {
    const result = await saveMappingInput(
      form({ ...fields, sourceIdentity: "M1", targetLogin: "octocat" }),
      locals,
    );
    expect(result).toMatchObject({
      status: 400,
      data: { error: "Choose a configured target, organization, and identity type." },
    });
  });

  test("saves one form mapping and records the audit event", async () => {
    const result = await saveMappingInput(
      form({
        target: "ghec",
        organization: "cloud-org",
        sourceKind: "mannequin-id",
        sourceIdentity: "M_1",
        targetLogin: "octocat",
      }),
      { authEnabled: true } as App.Locals,
    );

    expect(result).toEqual({ success: "Saved 1 mapping(s)." });
    expect(listIdentityMappings("https://api.github.com", "cloud-org")).toMatchObject([
      { sourceKind: "mannequin-id", sourceIdentity: "M_1", targetLogin: "octocat" },
    ]);
    expect(listAuditEvents()).toMatchObject([
      { action: "migration.identity_mappings_saved", resourceId: "cloud-org" },
    ]);
  });

  test("builds a Bitbucket user identity from a username", async () => {
    const result = await saveMappingInput(
      form({
        ...ghes,
        sourceKind: "ghe-migrator:bitbucket-server",
        sourceUsername: "jane.doe",
        sourceIdentity: "https://ignored.example/users/x",
        targetLogin: "jane",
      }),
      locals,
    );

    expect(result).toEqual({ success: "Saved 1 mapping(s)." });
    expect(listIdentityMappings(GHES_API, "server-org")).toMatchObject([
      { sourceIdentity: "https://bitbucket.example.com/users/jane.doe", targetLogin: "jane" },
    ]);
  });

  test("builds a Bitbucket group identity from a project key and group name", async () => {
    const result = await saveMappingInput(
      form({
        ...ghes,
        sourceKind: "ghe-migrator:bitbucket-server:team",
        projectKey: "PRJ",
        groupName: "Release Team",
        targetLogin: "release-team",
      }),
      locals,
    );

    expect(result).toEqual({ success: "Saved 1 mapping(s)." });
    expect(listIdentityMappings(GHES_API, "server-org")).toMatchObject([
      {
        sourceIdentity: "https://bitbucket.example.com/admin/groups/view?name=Release%20Team#PRJ",
        targetLogin: "release-team",
      },
    ]);
  });

  // Keys are stored exactly as entered, so a padded value is refused instead of trimmed.
  test.each([
    ["a padded mannequin ID", { sourceKind: "mannequin-id", sourceIdentity: " M_1 " }],
    [
      "a padded target login",
      {
        sourceKind: "mannequin-id",
        sourceIdentity: "M_1",
        targetLogin: "octocat ",
      },
    ],
    [
      "a padded GHES source URL",
      {
        sourceKind: "ghe-migrator:gitlab",
        sourceIdentity: "https://gitlab.example.com/kim ",
      },
    ],
    [
      "a padded Bitbucket username",
      {
        sourceKind: "ghe-migrator:bitbucket-server",
        sourceUsername: " jane.doe",
      },
    ],
    [
      "a padded Bitbucket group name",
      {
        sourceKind: "ghe-migrator:bitbucket-server:team",
        projectKey: "PRJ",
        groupName: "Release Team ",
      },
    ],
    [
      "a padded Bitbucket project key",
      {
        sourceKind: "ghe-migrator:bitbucket-server:team",
        projectKey: " PRJ",
        groupName: "Release Team",
      },
    ],
  ])("refuses %s and saves nothing", async (_name, fields) => {
    const result = await saveMappingInput(
      form({ ...ghes, targetLogin: "octocat", ...fields }),
      locals,
    );
    expect(result).toMatchObject({ status: 400 });
    expect(JSON.stringify(result)).not.toContain("M_1");
    expect(listIdentityMappings(GHES_API, "server-org")).toEqual([]);
    expect(listIdentityMappings("https://api.github.com", "cloud-org")).toEqual([]);
  });

  test("uses the source identity field when no Bitbucket parts are sent", async () => {
    const result = await saveMappingInput(
      form({
        ...ghes,
        sourceKind: "ghe-migrator:bitbucket-server",
        sourceIdentity: "https://bitbucket.example.com/users/kim",
        targetLogin: "kim",
      }),
      locals,
    );

    expect(result).toEqual({ success: "Saved 1 mapping(s)." });
    expect(listIdentityMappings(GHES_API, "server-org")).toMatchObject([
      { sourceIdentity: "https://bitbucket.example.com/users/kim" },
    ]);
  });

  test("reports why a Bitbucket identity cannot be built", async () => {
    delete process.env.BITBUCKET_SERVER_URL;
    const result = await saveMappingInput(
      form({
        ...ghes,
        sourceKind: "ghe-migrator:bitbucket-server",
        sourceUsername: "jane",
        targetLogin: "jane",
      }),
      locals,
    );

    expect(result).toMatchObject({
      status: 400,
      data: { error: "Configure the Bitbucket source before adding a user mapping." },
    });
    expect(listIdentityMappings(GHES_API, "server-org")).toEqual([]);
  });

  test("reports an invalid form mapping", async () => {
    const result = await saveMappingInput(
      form({ ...ghes, sourceKind: "mannequin-id", sourceIdentity: "M1", targetLogin: "-bad" }),
      locals,
    );
    expect(result).toMatchObject({
      status: 400,
      data: { error: "Enter a valid target GitHub username." },
    });
  });

  test("imports a CSV file instead of the form fields", async () => {
    const csv = "source_identity,target_username\nM1,alice\nM2,bob\n";
    const result = await saveMappingInput(
      form({
        ...ghes,
        sourceKind: "mannequin-id",
        sourceIdentity: "ignored",
        targetLogin: "ignored",
        csv: new File([csv], "users.csv", { type: "text/csv" }),
      }),
      locals,
    );

    expect(result).toEqual({ success: "Saved 2 mapping(s)." });
    expect(listIdentityMappings(GHES_API, "server-org").map((m) => m.targetLogin)).toEqual([
      "alice",
      "bob",
    ]);
  });

  test("treats an empty CSV file as absent", async () => {
    const result = await saveMappingInput(
      form({
        ...ghes,
        sourceKind: "mannequin-id",
        sourceIdentity: "M3",
        targetLogin: "carol",
        csv: new File([], "empty.csv"),
      }),
      locals,
    );
    expect(result).toEqual({ success: "Saved 1 mapping(s)." });
  });

  test("rejects a CSV file over 2560 KiB", async () => {
    const result = await saveMappingInput(
      form({
        ...ghes,
        sourceKind: "mannequin-id",
        csv: new File(["x".repeat(2560 * 1024 + 1)], "big.csv"),
      }),
      locals,
    );
    expect(result).toMatchObject({
      status: 400,
      data: { error: "CSV files must be 2560 KiB or smaller." },
    });
  });

  describe("uploaded CSV bytes", () => {
    // Uploaded fields become exact keys, so the file is decoded once from all
    // of its bytes and invalid UTF-8 is refused instead of replaced.
    const header = "source_identity,target_username\n";
    const upload = (parts: Uint8Array<ArrayBuffer>[]) =>
      saveMappingInput(
        form({ ...ghes, sourceKind: "ghe-migrator:gitlab", csv: new File(parts, "users.csv") }),
        locals,
      );

    test.each(MULTIBYTE_SPLITS)(
      "saves a URL with %s split after byte %i of it as the exact key",
      async (char, offset) => {
        const prefix = `\uFEFF${header}https://gitlab.example/users/j`;
        const user = `https://gitlab.example/users/j${char}rg`;
        const bytes = utf8(`\uFEFF${header}${user},alice\n`);

        expect(await upload(splitAt(bytes, utf8(prefix).length + offset))).toEqual({
          success: "Saved 1 mapping(s).",
        });
        // The leading BOM is dropped, as before; nothing else changes.
        expect(listIdentityMappings(GHES_API, "server-org").map((m) => m.sourceIdentity)).toEqual([
          user,
        ]);
      },
    );

    test.each(INVALID_UTF8)("refuses a file with %s, saving nothing", async (_defect, bytes) => {
      const result = await upload([
        bytesOf(`${header}https://gitlab.example/users/j`, bytes, "rg,alice\n"),
      ]);

      expect(result).toMatchObject({
        status: 400,
        data: { error: "The CSV file is not valid UTF-8 text. Nothing was saved." },
      });
      expect(listIdentityMappings(GHES_API, "server-org")).toEqual([]);
      expect(listAuditEvents()).toEqual([]);
    });
  });
});
