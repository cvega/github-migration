import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { saveMappingInput } from "$lib/server/application/identity-mappings/saved";
import { submitMigration } from "$lib/server/application/migrations/submission";
import { findUserById } from "$lib/server/core/auth/users";
import { closeStore, getDb, initStore, validateSchema } from "$lib/server/core/db";
import { peopleWhoLeftPolicy } from "$lib/server/core/people-who-left";
import { targetAdministrationError } from "$lib/server/core/target-organizations";
import { admittedVisibility } from "$lib/server/core/target-visibility";
import { getMigration } from "$lib/server/migrate/database/migrations";
import { getRegisteredMigrationExecutor } from "$lib/server/migrate/executors/registry";
import { DOMAIN_STORES } from "$lib/server/schemas";
import { actions, load } from "./+page.server";

const keys = [
  "GHES_TARGET_URL",
  "GHES_TARGET_ID",
  "GHES_TARGET_TOKEN",
  "GHES_TARGET_ORGS",
] as const;
const saved = new Map(keys.map((k) => [k, process.env[k]]));
const api = "https://fixture.invalid/api/v3";
const connection = JSON.stringify(["fixture", api]);
beforeEach(() => {
  Object.assign(process.env, {
    GHES_TARGET_URL: api,
    GHES_TARGET_ID: "fixture",
    GHES_TARGET_TOKEN: "unit-test-only",
    GHES_TARGET_ORGS: "",
  });
  initStore(":memory:", DOMAIN_STORES);
  getDb().run(`INSERT INTO app_users(id,username,password_hash,role,created_at,updated_at) VALUES
    ('admin','admin','hash','admin','now','now'),('reader','reader','hash','operator','now','now')`);
});
afterEach(() => {
  closeStore();
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
function event(id: string, fields: Record<string, string>) {
  return {
    locals: { user: findUserById(id), authEnabled: true },
    request: new Request("https://dashboard.invalid/setup", {
      method: "POST",
      body: new URLSearchParams(fields),
    }),
  } as Parameters<typeof actions.add>[0];
}

test("Setup changes immediately govern mappings and fresh migrations on this target", async () => {
  const fields = { connection, org: "engineering" };
  const e = event("admin", fields);
  const mapping = new FormData();
  for (const [k, v] of Object.entries({
    target: "fixture",
    organization: "engineering",
    sourceKind: "mannequin-login",
    sourceIdentity: "old-login",
    targetLogin: "new-login",
  }))
    mapping.set(k, v);
  const remote = spyOn(globalThis, "fetch").mockImplementation((async (url) =>
    String(url).endsWith("/user")
      ? Response.json({ site_admin: true })
      : Response.json({ login: "engineering" })) as typeof fetch);
  try {
    expect(await actions.add(e)).toHaveProperty("success");
    expect(await saveMappingInput(mapping, e.locals)).toHaveProperty("success");
    const destination = { targetProfileId: "fixture", targetOrg: "engineering" };
    expect(await targetAdministrationError(destination)).toBeNull();
    process.env.GHES_TARGET_ORGS = "pinned";
    expect(await actions.remove(event("admin", fields))).toMatchObject({ status: 400 });
    expect(await actions.add(event("admin", { connection, org: "other" }))).toMatchObject({
      status: 400,
    });
    expect(await saveMappingInput(mapping, e.locals)).toMatchObject({ status: 400 });
    expect(await targetAdministrationError(destination)).toContain("not configured");
    process.env.GHES_TARGET_ORGS = "";
    expect(await actions.remove(event("admin", fields))).toHaveProperty("success");
    expect(await saveMappingInput(mapping, e.locals)).toMatchObject({ status: 400 });
    expect(await targetAdministrationError(destination)).toContain("not configured");
    remote.mockResolvedValue(Response.json({ site_admin: false }));
    expect(await actions.add(event("admin", fields))).toMatchObject({
      status: 400,
      data: { error: expect.stringContaining("engineering") },
    });
    expect(getDb().query("SELECT * FROM target_organizations").all()).toEqual([]);
  } finally {
    remote.mockRestore();
  }
});

test("only admins manage targets; stale connections and malformed values never contact a provider", async () => {
  const remote = spyOn(globalThis, "fetch").mockRejectedValue(
    new Error("unexpected provider request"),
  );
  try {
    const body = { connection, org: "engineering" };
    for (const [id, status] of [
      ["", 401],
      ["reader", 403],
    ] as const) {
      const e = event(id, body);
      await expect(load(e as Parameters<typeof load>[0])).rejects.toMatchObject({ status });
      for (const action of [actions.add, actions.remove])
        await expect(action(e)).rejects.toMatchObject({ status });
    }
    expect(await actions.add(event("admin", { connection }))).toMatchObject({ status: 400 });
    expect(
      await actions.add(event("admin", { connection, org: "https://wrong.invalid/org" })),
    ).toMatchObject({ status: 400 });
    expect(await actions.add(event("admin", { org: "test", connection: "stale" }))).toMatchObject({
      status: 400,
    });
    for (const org of ["GitHUB", "AcTiOns"])
      expect(await actions.add(event("admin", { connection, org }))).toMatchObject({ status: 400 });
    expect(remote).not.toHaveBeenCalled();
  } finally {
    remote.mockRestore();
  }
});

test("quickstart can list an organization, admit a fresh migration and then remove it", async () => {
  const fields = { connection: JSON.stringify(["ghec", "https://api.github.com"]), org: "landing" };
  const quickstart = () => {
    const e = event("", fields);
    e.locals.authEnabled = false;
    return e;
  };
  const prior = { ...process.env };
  Object.assign(process.env, {
    GHEC_TARGET_ORGS: "",
    GHEC_TARGET_TOKEN: "fixture",
    GITHUB_CLOUD_SOURCE_TOKEN: "fixture",
  });
  using remote = spyOn(globalThis, "fetch").mockImplementation((async (_url) =>
    Response.json(
      { state: "active", role: "admin", organization: { login: "landing" } },
      { headers: { "x-oauth-scopes": "admin:org" } },
    )) as typeof fetch);
  const executor = getRegisteredMigrationExecutor({
    sourceProvider: "github",
    targetPlatform: "ghec",
  });
  using run = spyOn(executor, "run").mockImplementation(async ({ id }) => ({
    ...getMigration(id!)!,
    state: "succeeded",
  }));
  const submit = () =>
    submitMigration(
      quickstart().locals,
      new Request("http://localhost/api/migrate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sourceRepo: "org/repo", targetOrg: "landing" }),
      }),
    );
  try {
    expect((await submit()).init?.status).toBe(403);
    expect(await actions.add(quickstart())).toHaveProperty("success");
    expect((await submit()).init?.status).toBe(201);
    await Bun.sleep(0);
    expect(run).toHaveBeenCalledTimes(1);
    expect(remote).toHaveBeenCalledTimes(2);
    expect(await actions.remove(quickstart())).toHaveProperty("success");
    expect((await submit()).init?.status).toBe(403);
    expect(
      getDb().query("SELECT actor_user_id FROM audit_events WHERE resource_type='target'").all(),
    ).toEqual([{ actor_user_id: null }, { actor_user_id: null }]);
  } finally {
    for (const key of ["GHEC_TARGET_ORGS", "GHEC_TARGET_TOKEN", "GITHUB_CLOUD_SOURCE_TOKEN"]) {
      if (prior[key] === undefined) delete process.env[key];
      else process.env[key] = prior[key];
    }
  }
});

test("visibility settings require admin and preserve the last allowed GHES choice", async () => {
  const fields = { connection, allowed: "internal", preselected: "internal" };
  await expect(actions.visibility(event("reader", fields))).rejects.toMatchObject({ status: 403 });
  expect(await actions.visibility(event("admin", fields))).toHaveProperty("success");
  expect(await actions.visibility(event("admin", { connection }))).toHaveProperty("status", 400);
  expect(admittedVisibility("fixture")).toBe("internal");
  expect(() => admittedVisibility("fixture", "public")).toThrow("Public isn’t allowed for");
  expect(admittedVisibility("ghec")).toBe("private");
});

test("people who left choices belong to one GHES connection", async () => {
  const target = { id: "fixture", apiUrl: api };
  const save = (key: string, policy: string, role = "admin") =>
    actions.peopleWhoLeft(event(role, { connection: key, policy }));
  expect(peopleWhoLeftPolicy(target)).toBeNull();
  await expect(save(connection, "ghost", "reader")).rejects.toMatchObject({ status: 403 });
  expect(await save(connection, "suspended")).toHaveProperty("success");
  expect(await save(connection, "invalid")).toMatchObject({ status: 400 });
  expect(await save(JSON.stringify(["ghec", "https://api.github.com"]), "ghost")).toMatchObject({
    status: 400,
  });
  const second = { ...target, apiUrl: "https://second.invalid/api/v3" };
  process.env.GHES_TARGET_URL = second.apiUrl;
  expect(peopleWhoLeftPolicy(second)).toBeNull();
  expect(await save(connection, "ghost")).toMatchObject({ status: 400 });
  expect(await save(JSON.stringify([second.id, second.apiUrl]), "ghost")).toHaveProperty("success");
  process.env.GHES_TARGET_URL = api;
  expect(peopleWhoLeftPolicy(target)).toBe("suspended");
  expect(peopleWhoLeftPolicy(second)).toBe("ghost");
  expect(peopleWhoLeftPolicy({ ...target, id: "another" })).toBeNull();
});

test("opening auth schema 6 requires a fresh directory", () => {
  getDb().run("UPDATE app_schema_versions SET version=6 WHERE domain='auth'");
  expect(() => validateSchema(getDb(), DOMAIN_STORES)).toThrow("Start with a fresh data directory");
});
