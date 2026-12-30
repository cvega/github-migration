import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import * as probes from "$lib/server/application/adapters/repository-probes";
import { getServerSourceProviderAdapter } from "$lib/server/application/adapters/source-providers";
import { profileDecisions } from "$lib/server/application/migrations/profile-decisions";
import { assignGrant, listGrants } from "$lib/server/application/self-service/grants";
import { configureOperatorJobPolicy } from "$lib/server/application/self-service/jobs";
import { authStore } from "$lib/server/core/auth/schema";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { savePeopleWhoLeftPolicy } from "$lib/server/core/people-who-left";
import * as targetOrganizations from "$lib/server/core/target-organizations";
import { saveTargetVisibility } from "$lib/server/core/target-visibility";
import * as targets from "$lib/server/core/targets";
import { savedDryRun } from "$lib/server/migrate/database/dry-run-results";
import { saveApprovedMapping } from "$lib/server/migrate/database/identity-mappings.fixture";
import { getMigration } from "$lib/server/migrate/database/migrations";
import { migrateStore } from "$lib/server/migrate/database/schema";
import { DryRunExportCleanupError } from "$lib/server/migrate/executors/gitlab-dry-run";
import { getRegisteredMigrationExecutor } from "$lib/server/migrate/executors/registry";
import { missingArchiveDecisions } from "$lib/server/migrate/ghes/archive-identities";
import { recoverOrphans, restart } from "$lib/server/migrate/manager";
import * as sourceRuntime from "$lib/server/migrate/ports/source-runtime";
import { activeMigrationRuns } from "$lib/server/migrate/runs/active";
import { setGroupedMemberPolicy } from "$lib/server/migrate/runs/queue";
import { completeProfileRun, createProfileRun } from "$lib/server/profile/database/runs";
import { profileStore } from "$lib/server/profile/database/schema";
import { mappingKey } from "$lib/source/mapping-key";
import { POST as startSingle } from "../../+server";
import { __setBatchRouteDependenciesForTests, GET, POST as start } from "../+server";
import { POST as dryRun } from "../dry-run/+server";
import { POST as preview } from "./+server";

const request = {
  sourceProvider: "gitlab",
  sourceApiUrl: "https://gitlab.example.com/api/v4",
  targetProfileId: "enterprise",
  targetOrg: "dest",
  repos: ["acme/z/two", "acme/a/one", "acme/a/one"],
} as const;
const limitedShares = { levels: [], overlays: { kind: "at-least", records: [] } };
function roles(level: number) {
  return {
    kind: "at-least",
    records: [{ sourceIdentity: mappingKey(request.sourceApiUrl, "shared"), level }],
  };
}

function snapshot(runId: string, path: string, level: number) {
  return { runId, sourceApiUrl: request.sourceApiUrl, path, roles: roles(level) };
}

function expectBoundRoles() {
  const rows = getDb()
    .query("SELECT source_repo,gitlab_roles FROM migrations ORDER BY source_repo")
    .values();
  expect(rows.map(([name, value]) => [name, JSON.parse(String(value))])).toEqual([
    ["one", snapshot("1", request.repos[1], 20)],
    ["two", snapshot("0", request.repos[0], 30)],
  ]);
}

const settings = {
  GITLAB_SOURCE_URL: request.sourceApiUrl,
  GITLAB_SOURCE_TOKEN: "synthetic-gitlab",
  GITLAB_SOURCE_GROUPS: "acme",
  GITLAB_SOURCE_USERNAME: "migration-user",
  GITLAB_EXPORTER_IMAGE: "gh-migrate/gl-exporter:synthetic",
  GHES_TARGET_ID: request.targetProfileId,
  GHES_TARGET_URL: "https://ghes.example.com",
  GHES_TARGET_ORGS: "dest",
  GHES_TARGET_USERNAME: "site-admin",
  GHES_TARGET_TOKEN: "synthetic-admin",
  GHES_TARGET_SSH_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----\nsynthetic\n-----END PRIVATE KEY-----",
  GHES_TARGET_SSH_HOST_KEY_SHA256: "synthetic-fingerprint",
  EXPORTER_ARCHIVE_VOLUME: "gh-migrate-archives",
  ARCHIVE_DIR: "/archives",
};
const targetCheck = mock(async (): Promise<string | null> => null);
let restore: () => void;
let env: typeof process.env;

beforeEach(() => {
  env = { ...process.env };
  Object.assign(process.env, settings);
  initStore(":memory:", [authStore, migrateStore, profileStore]);
  targetCheck.mockReset();
  targetCheck.mockResolvedValue(null);
  restore = __setBatchRouteDependenciesForTests({
    targetAdministrationError: targetCheck,
    collectGitLabDryRunIdentities: null,
  });
});

afterEach(() => {
  restore();
  for (const key of Object.keys(settings)) {
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  closeStore();
});

function event(body: unknown, role = "admin", id = role === "operator" ? role : undefined) {
  return {
    locals: { authEnabled: true, user: { role, id } },
    request: new Request("http://localhost/api/migrate/batches/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  } as never;
}

test("preview matches the admitted grouped order and removes duplicate selections before planning", async () => {
  for (const [i, path] of request.repos.slice(0, 2).entries())
    evidence(String(i), path, "active", "unavailable", "unavailable");
  using sizes = spyOn(sourceRuntime, "profiledExportBytes").mockReturnValue(4096);
  const response = await preview(event(request));
  expect(response.status).toBe(200);
  const plan = await response.json();
  const group = plan.imports[0].repositories;
  expect(plan.repositoryCount).toBe(2);
  expect(group).toEqual([
    { sourceRepo: "acme/a/one", targetRepo: "one", sizeBytes: 4096 },
    { sourceRepo: "acme/z/two", targetRepo: "two", sizeBytes: 4096 },
  ]);
  expect(sizes).toHaveBeenCalledTimes(2);
  const index = await GET({ url: new URL("http://localhost/api/migrate/batches") } as never);
  expect(await index.json()).toMatchObject({ total: 0 });

  const executor = getRegisteredMigrationExecutor({ ...request, targetPlatform: "ghes" });
  const executed: string[] = [];
  using run = spyOn(executor, "run").mockImplementation(async ({ id, claims }) => {
    for (const { id } of claims!) {
      const { sourceOrg, sourceRepo, targetRepo } = getMigration(id)!;
      executed.push(`${sourceOrg}/${sourceRepo} → ${targetRepo}`);
    }
    return { ...getMigration(id!)!, state: "succeeded" };
  });
  const previous = setGroupedMemberPolicy(() => true);
  try {
    const admitted = await start(event(request));
    expect(admitted.status).toBe(201);
    await Bun.sleep(0);
    expect(run).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(plan)).not.toContain("gitLabRoles");
    getDb().run("DELETE FROM profile_source_inventory_projects");
    expectBoundRoles();
    expect(executed).toEqual(
      group.map(
        ({ sourceRepo, targetRepo }: { sourceRepo: string; targetRepo: string }) =>
          `${sourceRepo} → ${targetRepo}`,
      ),
    );
  } finally {
    setGroupedMemberPolicy(previous);
  }
});

test.each([
  [{ repos: ["acme/z/two", "outside/private"] }, /not configured for server credentials/],
  [{ targetOrg: "outside" }, /not configured for server credentials/],
  [{ targetProfileId: "absent" }, /not configured/],
] as const)(
  "preview and launch reject the same out-of-scope or unavailable selection %j",
  async (change, reason) => {
    using sizes = spyOn(sourceRuntime, "profiledExportBytes");
    const planned = await preview(event({ ...request, ...change }));
    const admitted = await start(event({ ...request, ...change }));
    expect(planned.status).toBe(400);
    expect(admitted.status).toBe(400);
    const failure = await planned.json();
    expect(failure.error).toMatch(reason);
    expect(await admitted.json()).toEqual(failure);
    expect(targetCheck).not.toHaveBeenCalled();
    expect(sizes).not.toHaveBeenCalled();
  },
);

test("admin preview requires administration of the target organization", async () => {
  expect(targetCheck).not.toHaveBeenCalled();
  targetCheck.mockResolvedValue("Cannot verify target administration");
  const response = await preview(event(request));
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: "Cannot verify target administration" });
});

test("disabling grouping skips the planner while preserving the normalized count", async () => {
  for (const [i, path] of request.repos.slice(0, 2).entries())
    evidence(String(i), path, "active", "unavailable", "unavailable");
  using sizes = spyOn(sourceRuntime, "profiledExportBytes").mockReturnValue(null);
  const response = await preview(event({ ...request, groupRepositories: false }));
  expect(await response.json()).toEqual({
    repositoryCount: 2,
    imports: [],
    decisions: { complete: false, message: null, shareAccess: "limited" },
  });
  expect(sizes).not.toHaveBeenCalled();
  const grouped = await preview(event(request));
  expect(grouped.status).toBe(400);
  expect((await grouped.json()).error).toContain("export size is unknown");
});

test.each(["exact", "at-least"] as const)(
  "GitLab launch checks every observed identity with %s coverage",
  async (kind) => {
    createProfileRun({
      id: "profile",
      sourceProvider: "gitlab",
      sourceApiUrl: request.sourceApiUrl,
      org: "acme",
    });
    completeProfileRun("profile");
    const db = getDb();
    db.run(
      "INSERT INTO profile_source_inventories (run_id,project_count,summary,fetched_at) VALUES ('profile','{}','{}','today')",
    );
    const identity = (name: string) => ({
      sourceIdentity: mappingKey(request.sourceApiUrl, name),
      displayName: name,
    });
    for (const [i, path] of ["acme/a/one", "acme/z/two", "acme/unselected"].entries())
      db.run("INSERT INTO profile_source_inventory_projects VALUES ('profile',?,?,?,?,?)", [
        i,
        JSON.stringify({
          people: { kind, records: [identity(i === 2 ? "outside" : "alice")] },
          gitLabProjectShares: limitedShares,
          teams: { kind: "exact", records: [identity("ops")] },
        }),
        String(i),
        path,
        "{}",
      ]);
    const body = { ...request, groupRepositories: false };
    const decisions = async () => (await (await preview(event(body))).json()).decisions;
    const message = "1 person and 1 team in this batch need a decision";
    expect(await decisions()).toEqual({
      message,
      shareAccess: "limited",
      complete: kind === "exact",
    });
    using administration = spyOn(
      targetOrganizations,
      "targetAdministrationError",
    ).mockResolvedValue(null);
    const single = await startSingle(
      event({ ...request, repos: undefined, sourceRepo: request.repos[0] }),
    );
    expect(single.status).toBe(409);
    expect(administration).toHaveBeenCalledTimes(1);
    expect(await single.json()).toEqual({ error: message });
    const refused = await start(event(body));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: message });
    const mapping = {
      targetApiUrl: "https://ghes.example.com/api/v3",
      targetOrg: "other",
      sourceKind: "ghe-migrator:gitlab",
      sourceIdentity: identity("alice").sourceIdentity,
      targetLogin: "alice",
    };
    saveApprovedMapping(mapping);
    const team = {
      ...mapping,
      sourceKind: mapping.sourceKind + ":team",
      sourceIdentity: identity("ops").sourceIdentity,
      targetLogin: "ops",
    };
    saveApprovedMapping(team);
    expect((await decisions()).message).toBe("0 people and 1 team in this batch need a decision");
    saveApprovedMapping({ ...team, targetOrg: request.targetOrg });
    expect(await decisions()).toEqual({
      message: null,
      shareAccess: "limited",
      complete: kind === "exact",
    });
  },
);

test("launch blocks unset policy and readiness lists only missing suspended accounts", async () => {
  const { getMigrationTargetClient, requireMigrationTargetProfile } = await import(
    "$lib/server/core/targets"
  );
  const targets = await import("$lib/server/core/targets");
  const { savePeopleWhoLeftPolicy } = await import("$lib/server/core/people-who-left");
  using lookup = spyOn(targets, "getMigrationTargetClient").mockReturnValue({
    users: { list: async () => ({ data: [], headers: {} }) },
  } as unknown as ReturnType<typeof getMigrationTargetClient>);
  createProfileRun({
    id: "profile",
    sourceProvider: "gitlab",
    sourceApiUrl: request.sourceApiUrl,
    org: "acme",
  });
  completeProfileRun("profile");
  getDb().run(
    "INSERT INTO profile_source_inventories (run_id,project_count,summary,fetched_at) VALUES ('profile','{}','{}','today')",
  );
  const person = {
    sourceIdentity: mappingKey(request.sourceApiUrl, "former"),
    login: "former",
    displayName: "Former Person",
    email: "former@example.org",
    sourceState: "left",
  };
  getDb().run("INSERT INTO profile_source_inventory_projects VALUES ('profile',?,?,?,?,?)", [
    0,
    JSON.stringify({
      gitLabProjectShares: limitedShares,
      people: { kind: "exact", records: [person] },
      teams: { kind: "exact", records: [] },
    }),
    "0",
    request.repos[0],
    "{}",
  ]);
  const body = { ...request, repos: [request.repos[0]], groupRepositories: false };
  expect(await (await start(event(body))).json()).toEqual({
    error: "1 person in this batch left the company",
  });
  savePeopleWhoLeftPolicy(requireMigrationTargetProfile("enterprise"), "suspended");
  expect((await (await preview(event(body))).json()).decisions).toMatchObject({
    message: "1 person who left needs a suspended account on GHES",
    left: { csv: expect.stringContaining("former,Former Person,former@example.org,former") },
  });
  using administration = spyOn(targetOrganizations, "targetAdministrationError").mockResolvedValue(
    null,
  );
  const single = {
    ...request,
    repos: undefined,
    sourceRepo: request.repos[0],
    policyPeople: [["unknown", "ghost"]],
  };
  expect((await startSingle(event(single))).status).toBe(409);
  savePeopleWhoLeftPolicy(requireMigrationTargetProfile("enterprise"), "ghost");
  expect((await (await preview(event(body))).json()).decisions).toMatchObject({
    message: null,
    left: { mode: "ghost", heading: "1 person who left will be mapped to ghost" },
  });
  const executor = getRegisteredMigrationExecutor({ ...request, targetPlatform: "ghes" });
  using run = spyOn(executor, "run").mockImplementation(async ({ id }) => ({
    ...getMigration(id!)!,
    state: "succeeded",
  }));
  const launched = await startSingle(event(single));
  expect(launched.status).toBe(201);
  const migration = getMigration((await launched.json()).id)!;
  expect(JSON.stringify(migration)).not.toContain("gitlab_roles");
  expect(getDb().query("SELECT gitlab_roles FROM migrations WHERE id=?").get(migration.id)).toEqual(
    {
      gitlab_roles: JSON.stringify({
        runId: "profile",
        sourceApiUrl: request.sourceApiUrl,
        path: request.repos[0],
        roles: { kind: "unavailable", reason: "not-reported" },
      }),
    },
  );
  expect(JSON.parse(migration.requestOptions!).policyPeople).toEqual([
    [person.sourceIdentity, "ghost"],
  ]);
  const unknown = { kind: "user" as const, key: mappingKey(request.sourceApiUrl, "late") };
  expect(
    missingArchiveDecisions(migration, [{ kind: "user", key: person.sourceIdentity }, unknown]),
  ).toEqual([unknown]);
  await Bun.sleep(0);
  expect(administration).toHaveBeenCalled();
  expect(run).toHaveBeenCalled();
  expect(lookup).toHaveBeenCalled();
});

type Coverage = "exact" | "at-least" | "unavailable";

function evidence(
  run: string,
  path: string,
  state: "active" | "left" | "unknown",
  people: Coverage = "exact",
  teams: Coverage = "exact",
) {
  createProfileRun({
    id: run,
    sourceProvider: "gitlab",
    sourceApiUrl: request.sourceApiUrl,
    org: path.slice(0, path.lastIndexOf("/")),
  });
  completeProfileRun(run);
  const db = getDb();
  db.run(
    "INSERT INTO profile_source_inventories (run_id,project_count,summary,fetched_at) VALUES (?,'{}','{}','today')",
    [run],
  );
  const unavailable = { kind: "unavailable", reason: "not-reported" };
  const person = {
    sourceIdentity: mappingKey(request.sourceApiUrl, "shared"),
    displayName: "Shared",
    login: "shared",
    sourceState: state,
  };
  db.run("INSERT INTO profile_source_inventory_projects VALUES (?,0,?,'0',?,'{}')", [
    run,
    JSON.stringify({
      people: people === "unavailable" ? unavailable : { kind: people, records: [person] },
      gitLabProjectShares: limitedShares,
      gitLabRoles: roles(path === request.repos[0] ? 30 : 20),
      teams: teams === "unavailable" ? unavailable : { kind: teams, records: [] },
    }),
    path,
  ]);
}

function emptyDirectory() {
  return spyOn(targets, "getMigrationTargetClient").mockReturnValue({
    users: { list: async () => ({ data: [], headers: {} }) },
  } as unknown as ReturnType<typeof targets.getMigrationTargetClient>);
}

const body = { ...request, repos: [request.repos[0], request.repos[1]] };
const runs = new Map([
  [request.repos[0], "first"],
  [request.repos[1], "second"],
]);

test.each(["active", "unknown"] as const)(
  "selected %s sighting prevents ghost even when a later profile says left",
  async (state) => {
    using _lookup = emptyDirectory();
    savePeopleWhoLeftPolicy(targets.requireMigrationTargetProfile("enterprise"), "ghost");
    evidence("first", body.repos[0]!, "left");
    evidence("second", body.repos[1]!, state);
    evidence("zzz-unselected", body.repos[1]!, "left");
    expect(await profileDecisions(body, runs)).toMatchObject({
      policyPeople: [],
      decisions: { complete: true, message: "1 person and 0 teams in this batch need a decision" },
    });
  },
);

test.each([
  ["at-least", "exact"],
  ["exact", "at-least"],
  ["unavailable", "exact"],
  ["exact", "unavailable"],
] as const)("bound evidence preserves %s people and %s teams", async (people, teams) => {
  using _lookup = emptyDirectory();
  savePeopleWhoLeftPolicy(targets.requireMigrationTargetProfile("enterprise"), "ghost");
  evidence("first", body.repos[0]!, "left", people, teams);
  evidence("second", body.repos[1]!, "left", people, teams);
  evidence("zzz-unselected", body.repos[0]!, "left");
  const result = await profileDecisions(body, runs);
  expect(result?.coverage).toEqual({ people, teams });
  expect(result?.decisions.complete).toBe(false);
  expect(result?.policyPeople.length).toBe(people === "exact" ? 1 : 0);
});

test("an absent path binding cannot borrow evidence from a completed run", async () => {
  using lookup = emptyDirectory();
  evidence("first", body.repos[0]!, "left", "unavailable");
  evidence("second", body.repos[1]!, "left");
  const result = await profileDecisions(body, new Map([[body.repos[0]!, "first"]]));
  expect(result?.coverage).toEqual({ people: "unavailable", teams: "at-least" });
  expect(result?.decisions.message).toContain("Run a new profile");
  expect(lookup).not.toHaveBeenCalled();
});

function assignedProjects() {
  const db = getDb();
  for (const role of ["admin", "operator"])
    db.run(
      "INSERT INTO app_users(id,username,password_hash,role,created_at,updated_at) VALUES (?,?,'unused',?,'now','now')",
      [role, role, role],
    );
  return request.repos.slice(0, 2).map((path, i) => {
    const namespace = path.slice(0, path.lastIndexOf("/"));
    evidence(String(i), path, "left");
    db.run("UPDATE profile_source_inventory_projects SET payload=? WHERE run_id=?", [
      JSON.stringify({ repositorySizeBytes: { kind: "exact", value: i + 1 } }),
      String(i),
    ]);
    assignGrant("admin", "operator", {
      sourceProvider: "gitlab",
      sourceApiUrl: request.sourceApiUrl,
      namespace,
      targetOrg: "dest",
      targetProfileId: "enterprise",
      canMigrate: true,
    });
    return {
      grantId: listGrants("operator").find((g) => g.namespace === namespace)!.id,
      repos: [path.split("/").at(-1)!],
    };
  });
}

test("assigned preview binds group sizes and people to the selected snapshots without writes", async () => {
  using _lookup = emptyDirectory();
  const projects = assignedProjects();
  savePeopleWhoLeftPolicy(targets.requireMigrationTargetProfile("enterprise"), "ghost");
  evidence("new-parent", "acme/a/one", "active");
  getDb().run("UPDATE profile_runs SET org='acme' WHERE id='new-parent'");
  const changes = () => getDb().query("SELECT total_changes() AS changes").get();
  const before = changes();
  const response = await preview(event({ projects }, "operator"));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    repositoryCount: 2,
    imports: [
      {
        sizeBytes: 3,
        oversized: false,
        repositories: [
          { sourceRepo: "acme/a/one", targetRepo: "one", sizeBytes: 2 },
          { sourceRepo: "acme/z/two", targetRepo: "two", sizeBytes: 1 },
        ],
      },
    ],
    decisions: {
      shareAccess: "limited",
      complete: true,
      message: null,
      manual: null,
      coverage: { people: "exact", teams: "exact" },
      left: { mode: "ghost", heading: "1 person who left will be mapped to ghost" },
    },
  });
  expect(changes()).toEqual(before);
});

test("assigned preview rejects forged scopes, view-only assignments and foreign grants before lookup", async () => {
  const projects = assignedProjects();
  for (const body of [
    { projects, targetOrg: "other" },
    { projects, policyPeople: [["shared", "ghost"]] },
    { projects, assignedPeople: [["shared", "forged"]] },
    { projects, targetRepoVisibility: "public" },
    { projects: [{ ...projects[0], repos: projects[1]?.repos }] },
    { projects: [{ ...projects[0], profileRunId: "1" }] },
    { projects: [{ grantId: "another-user", repos: ["one"] }] },
    request,
  ]) {
    expect((await preview(event(body, "operator"))).status).toBe(403);
    expect((await start(event(body, "operator"))).status).toBe(403);
  }
  getDb().run("UPDATE self_service_grants SET can_migrate=0 WHERE id=?", [projects[0]!.grantId]);
  expect((await preview(event({ projects }, "operator"))).status).toBe(403);
  expect((await start(event({ projects }, "operator"))).status).toBe(403);
  expect(targetCheck).not.toHaveBeenCalled();
});

test.each(["target", "directory"])(
  "assigned preview denies revocation during %s lookup",
  async (stage) => {
    const projects = assignedProjects();
    const revoke = () =>
      getDb().run("DELETE FROM self_service_grants WHERE id=?", [projects[0]!.grantId]);
    if (stage === "target")
      targetCheck.mockImplementation(async () => {
        revoke();
        return null;
      });
    using lookup = spyOn(targets, "getMigrationTargetClient").mockReturnValue({
      users: {
        list: async () => {
          if (stage === "directory") revoke();
          return { data: [], headers: {} };
        },
      },
    } as unknown as ReturnType<typeof targets.getMigrationTargetClient>);
    const response = await preview(event({ projects }, "operator"));
    expect(response.status).toBe(403);
    if (stage === "target") expect(lookup).not.toHaveBeenCalled();
  },
);

test("assigned readiness keeps lower-bound people independent of team coverage and excludes other repositories", async () => {
  using _lookup = emptyDirectory();
  const projects = assignedProjects();
  savePeopleWhoLeftPolicy(targets.requireMigrationTargetProfile("enterprise"), "ghost");
  const db = getDb();
  db.run(
    "UPDATE profile_source_inventory_projects SET identities=json_set(identities,'$.people.kind','at-least') WHERE run_id='1'",
  );
  db.run(
    "INSERT INTO profile_source_inventory_projects SELECT run_id,1,json_set(identities,'$.people.records[0].sourceIdentity',?), 'extra','acme/a/private','{}' FROM profile_source_inventory_projects WHERE run_id='1'",
    [mappingKey(request.sourceApiUrl, "extra")],
  );
  const refused = await start(event({ projects, groupRepositories: false }, "operator"));
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({
    error: "1 person and 0 teams in this batch need a decision",
  });
  const response = await preview(event({ projects, groupRepositories: false }, "operator"));
  expect(await response.json()).toEqual({
    repositoryCount: 2,
    imports: [],
    decisions: {
      shareAccess: "limited",
      complete: false,
      message: "1 person and 0 teams in this batch need a decision",
      coverage: { people: "at-least", teams: "exact" },
    },
  });
});

test("assigned preview refuses a replaced completed profile after target verification", async () => {
  const projects = assignedProjects();
  targetCheck.mockImplementation(async () => {
    evidence("replacement", request.repos[0], "unknown");
    return null;
  });
  const response = await preview(event({ projects }, "operator"));
  expect(response.status).toBe(403);
});

test("target check diagnostics stay private in an assigned preview", async () => {
  const projects = assignedProjects();
  targetCheck.mockResolvedValue("synthetic-private-host");
  const refused = await start(event({ projects }, "operator"));
  expect(refused.status).toBe(403);
  expect(await refused.text()).not.toContain("synthetic-private-host");
  const response = await preview(event({ projects }, "operator"));
  expect(response.status).toBe(403);
  expect(await response.text()).not.toContain("synthetic-private-host");
});

test("assigned preview rejects a mixed destination before checking target access", async () => {
  process.env.GHES_TARGET_ORGS = "dest,other";
  const projects = assignedProjects();
  const grant = listGrants("operator").find((g) => g.id === projects[1]?.grantId)!;
  assignGrant("admin", "operator", { ...grant, targetOrg: "other" });
  const other = listGrants("operator").find((g) => g.targetOrg === "other")!;
  const crossed = { projects: [projects[0], { grantId: other.id, repos: ["one"] }] };
  expect((await start(event(crossed, "operator"))).status).toBe(403);
  const response = await preview(event(crossed, "operator"));
  expect(response.status).toBe(403);
  expect(targetCheck).not.toHaveBeenCalled();
});

test("assigned preview projects the suspended account count without its directory or CSV", async () => {
  using _lookup = emptyDirectory();
  const projects = assignedProjects();
  savePeopleWhoLeftPolicy(targets.requireMigrationTargetProfile("enterprise"), "suspended");
  const response = await preview(event({ projects }, "operator"));
  expect(await response.json()).toEqual({
    repositoryCount: 2,
    imports: [],
    decisions: {
      shareAccess: "limited",
      complete: true,
      coverage: { people: "exact", teams: "exact" },
      manual: null,
      message: "1 person who left needs a suspended account on GHES",
      left: { mode: "suspended", heading: "1 person who left needs a suspended account on GHES" },
    },
  });
});

test("a grouped assigned selection requires a size from each bound snapshot", async () => {
  using _lookup = emptyDirectory();
  const projects = assignedProjects();
  savePeopleWhoLeftPolicy(targets.requireMigrationTargetProfile("enterprise"), "ghost");
  getDb().run("UPDATE profile_source_inventory_projects SET payload='{}' WHERE run_id='1'");
  const response = await preview(event({ projects }, "operator"));
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    error: "A selected repository has no profiled export size.",
  });
});

test("preview requires a session in authenticated mode", async () => {
  const requestEvent = {
    ...(event(request) as Parameters<typeof preview>[0]),
    locals: { authEnabled: true },
  };
  await expect(preview(requestEvent)).rejects.toMatchObject({
    status: 401,
  });
});

test("assigned launch independently admits one owned shared import with run-bound policy", async () => {
  using _lookup = emptyDirectory();
  configureOperatorJobPolicy();
  const projects = assignedProjects();
  savePeopleWhoLeftPolicy(targets.requireMigrationTargetProfile("enterprise"), "ghost");
  saveTargetVisibility(
    targets.requireMigrationTargetProfile("enterprise"),
    ["internal"],
    "internal",
  );
  evidence("new-parent", "acme/a/one", "active");
  getDb().run("UPDATE profile_runs SET org='acme' WHERE id='new-parent'");
  const executor = getRegisteredMigrationExecutor({ ...request, targetPlatform: "ghes" });
  using run = spyOn(executor, "run").mockImplementation(async ({ id }) => ({
    ...getMigration(id!)!,
    state: "succeeded",
  }));
  const response = await start(event({ projects }, "operator"));
  expect(response.status).toBe(201);
  const { id: batchId } = await response.json();
  const jobIds = getDb()
    .query<{ id: string }, [string]>("SELECT id FROM migrations WHERE batch_id=? ORDER BY rowid")
    .all(batchId)
    .map((row) => row.id);
  expect(jobIds).toHaveLength(2);
  for (const [i, id] of jobIds.entries()) {
    const job = getMigration(id)!;
    expect(job).toMatchObject({ batchId, ownerUserId: "operator", targetOrg: "dest" });
    expect(JSON.parse(job.requestOptions!)).toMatchObject({
      profileRunId: String(i),
      targetRepoVisibility: "internal",
      policyPeople: [[mappingKey(request.sourceApiUrl, "shared"), "ghost"]],
    });
  }
  await Bun.sleep(0);
  expect(run).toHaveBeenCalledTimes(1);
});

test.each(["policy", "inventory", "grant"])(
  "assigned launch refuses %s drift during lookup without writing jobs",
  async (stage) => {
    const projects = assignedProjects();
    const target = targets.requireMigrationTargetProfile("enterprise");
    savePeopleWhoLeftPolicy(target, "suspended");
    using lookup = spyOn(targets, "getMigrationTargetClient").mockReturnValue({
      users: {
        list: async () => {
          if (stage === "policy") savePeopleWhoLeftPolicy(target, "ghost");
          if (stage === "inventory")
            getDb().run("DELETE FROM profile_source_inventory_projects WHERE run_id='1'");
          if (stage === "grant")
            getDb().run("UPDATE self_service_grants SET can_migrate=0 WHERE id=?", [
              projects[1]!.grantId,
            ]);
          return { data: [], headers: {} };
        },
      },
    } as unknown as ReturnType<typeof targets.getMigrationTargetClient>);
    expect((await start(event({ projects }, "operator"))).status).toBe(403);
    expect(lookup).toHaveBeenCalled();
    expect(getDb().query("SELECT count(*) AS n FROM migrations").get()).toEqual({ n: 0 });
    expect(getDb().query("SELECT count(*) AS n FROM migration_batch_items").get()).toEqual({
      n: 0,
    });
  },
);

test("assigned launch rolls back all members and its audit if the final member cannot be admitted", async () => {
  const projects = assignedProjects();
  using _lookup = emptyDirectory();
  configureOperatorJobPolicy();
  savePeopleWhoLeftPolicy(targets.requireMigrationTargetProfile("enterprise"), "ghost");
  const db = getDb();
  db.run(`CREATE TEMP TRIGGER refuse_member BEFORE INSERT ON migrations WHEN new.source_repo='one'
    BEGIN SELECT RAISE(ABORT, 'member refused'); END`);
  expect((await start(event({ projects }, "operator"))).status).toBe(403);
  expect(db.query("SELECT count(*) AS n FROM migrations").get()).toEqual({ n: 0 });
  expect(db.query("SELECT count(*) AS n FROM migration_batch_items").get()).toEqual({ n: 0 });
  expect(
    db
      .query("SELECT count(*) AS n FROM audit_events WHERE action='operator.batch.submitted'")
      .get(),
  ).toEqual({ n: 0 });
});

test.each(["admin", "operator"])(
  "dry run returns scoped independent checks for %s",
  async (role) => {
    const projects = assignedProjects();
    using enqueue = spyOn(activeMigrationRuns, "enqueue");
    using execute = spyOn(
      getRegisteredMigrationExecutor({ ...request, targetPlatform: "ghes" }),
      "run",
    );
    using _lookup = emptyDirectory();
    using _read = spyOn(probes, "probeSourceRepository").mockResolvedValue("readable");
    using _name = spyOn(probes, "probeGhesName")
      .mockResolvedValueOnce("available")
      .mockResolvedValue("unavailable");
    getDb().run(
      "UPDATE profile_source_inventory_projects SET payload=json_set(payload,'$.visibility','private')",
    );
    savePeopleWhoLeftPolicy(targets.requireMigrationTargetProfile("enterprise"), "ghost");
    const call = () => dryRun(event(role === "admin" ? request : { projects }, role));
    const response = await call();
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.repositories).toMatchObject([
      {
        status: "ready",
        visibility: "allowed",
        people: { coverage: "exact", missing: 0 },
        teams: { coverage: "exact", missing: 0 },
      },
      {
        status: "unavailable",
        targetName: "unavailable",
        action: expect.stringContaining("organization owner"),
      },
    ]);
    expect(JSON.stringify(result)).not.toContain("shared");
    expect(enqueue).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(getDb().query("SELECT count(*) AS n FROM migrations").get()).toEqual({ n: 0 });
    expect(getDb().query("SELECT count(*) AS n FROM migration_batch_items").get()).toEqual({
      n: 0,
    });
    getDb().run(
      "UPDATE profile_source_inventory_projects SET identities=json_set(identities,'$.teams.kind','at-least'),payload=json_set(payload,'$.visibility','public')",
    );
    saveTargetVisibility(
      targets.requireMigrationTargetProfile("enterprise"),
      ["private"],
      "private",
    );
    expect((await (await call()).json()).repositories[0]).toMatchObject({
      status: "blocked",
      visibility: "disallowed",
      people: { coverage: "exact" },
      teams: { coverage: "at-least" },
    });
  },
);

test.each([
  ["admin", "public", "private", "blocked"],
  ["admin", "public", "internal", "blocked"],
  ["admin", "public", "public", "ready"],
  ["operator", "public", "private", "blocked"],
  ["operator", "public", "public", "ready"],
  ["admin", "internal", "internal", "ready"],
  ["operator", "internal", "private", "ready"],
] as const)(
  "dry run checks source visibility for %s with %s source choosing %s",
  async (role, sourceVisibility, visibility, status) => {
    const projects = assignedProjects();
    using _lookup = emptyDirectory();
    using _read = spyOn(probes, "probeSourceRepository").mockResolvedValue("readable");
    using _name = spyOn(probes, "probeGhesName").mockResolvedValue("available");
    getDb().run(
      "UPDATE profile_source_inventory_projects SET payload=json_set(payload,'$.visibility',?) WHERE path='acme/z/two'",
      [sourceVisibility],
    );
    getDb().run(
      "UPDATE profile_source_inventory_projects SET payload=json_set(payload,'$.visibility','private') WHERE path='acme/a/one'",
    );
    const target = targets.requireMigrationTargetProfile("enterprise");
    savePeopleWhoLeftPolicy(target, "ghost");
    saveTargetVisibility(
      target,
      ["private", "internal", "public"],
      role === "operator" ? visibility : "private",
    );
    const input =
      role === "admin" ? { ...request, targetRepoVisibility: visibility } : { projects };
    const response = await dryRun(event(input, role));
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.repositories).toContainEqual(
      expect.objectContaining({
        sourceRepo: "acme/z/two",
        status,
        visibility: status === "ready" ? "allowed" : "disallowed",
      }),
    );
    expect(result.repositories).toContainEqual(
      expect.objectContaining({
        sourceRepo: "acme/a/one",
        visibility: "allowed",
      }),
    );
  },
);

test("dry run rechecks the selection before the next probe", async () => {
  using _lookup = emptyDirectory();
  const projects = assignedProjects();
  using _source = spyOn(probes, "probeSourceRepository").mockImplementation(async () => {
    getDb().run("DELETE FROM self_service_grants WHERE id=?", [projects[0]!.grantId]);
    return "readable";
  });
  using name = spyOn(probes, "probeGhesName");
  expect((await dryRun(event({ projects }, "operator"))).status).toBe(403);
  expect(name).not.toHaveBeenCalled();
});

test("a bound dry run reports unknown visibility and team evidence without borrowing newer data", async () => {
  evidence("bound", request.repos[0], "active", "exact", "unavailable");
  evidence("newer", request.repos[0], "left");
  getDb().run(
    "UPDATE profile_source_inventory_projects SET payload=json_set(payload,'$.visibility','private') WHERE run_id='newer'",
  );
  using _read = spyOn(probes, "probeSourceRepository").mockResolvedValue("unreadable");
  using _name = spyOn(probes, "probeGhesName").mockResolvedValue("taken");
  using _lookup = emptyDirectory();
  const response = await dryRun(
    event({ ...request, repos: [request.repos[0]], profileRunId: "bound" }),
  );
  expect(await response.json()).toMatchObject({
    repositories: [
      {
        status: "blocked",
        source: "unreadable",
        targetName: "taken",
        visibility: "unavailable",
        people: { coverage: "exact", missing: 1 },
        teams: { coverage: "unavailable", missing: null },
      },
    ],
  });
  expect(
    (await (await GET({ url: new URL("http://localhost/api/migrate/batches") } as never)).json())
      .total,
  ).toBe(0);
});

test("a directory failure cannot confirm a missing person or return provider diagnostics", async () => {
  evidence("one", request.repos[0], "left");
  getDb().run(
    "UPDATE profile_source_inventory_projects SET payload=json_set(payload,'$.visibility','private')",
  );
  using _read = spyOn(probes, "probeSourceRepository").mockResolvedValue("readable");
  using _name = spyOn(probes, "probeGhesName").mockResolvedValue("available");
  using _lookup = spyOn(targets, "getMigrationTargetClient").mockReturnValue({
    users: {
      list: async () => {
        throw new Error("private-directory-marker");
      },
    },
  } as unknown as ReturnType<typeof targets.getMigrationTargetClient>);
  const response = await dryRun(event({ ...request, repos: [request.repos[0]] }));
  const dto = await response.json();
  expect(dto.repositories[0]).toMatchObject({
    status: "unavailable",
    people: { lookupUnavailable: true, missing: 0 },
  });
  expect(JSON.stringify(dto)).not.toMatch(/private-directory-marker|shared/i);
});

test("revocation during directory pagination prevents further private lookups", async () => {
  const projects = assignedProjects();
  using _source = spyOn(probes, "probeSourceRepository").mockResolvedValue("readable");
  using _name = spyOn(probes, "probeGhesName").mockResolvedValue("available");
  const getByUsername = mock();
  using _lookup = spyOn(targets, "getMigrationTargetClient").mockReturnValue({
    users: {
      list: async () => {
        getDb().run("DELETE FROM self_service_grants WHERE id=?", [projects[0]!.grantId]);
        return { data: [{ login: "shared", type: "User" }], headers: {} };
      },
      getByUsername,
    },
  } as unknown as ReturnType<typeof targets.getMigrationTargetClient>);
  const response = await dryRun(event({ projects }, "operator"));
  expect(response.status).toBe(403);
  expect(getByUsername).not.toHaveBeenCalled();
});

test("a view-only grant and raw administrator input cannot authorize an operator dry run", async () => {
  const projects = assignedProjects();
  getDb().run("UPDATE self_service_grants SET can_migrate=0 WHERE id=?", [projects[0]!.grantId]);
  expect((await dryRun(event({ projects }, "operator"))).status).toBe(403);
  expect((await dryRun(event(request, "operator"))).status).toBe(403);
  expect(targetCheck).not.toHaveBeenCalled();
});

test("dry run discards mapping decisions changed during the directory read", async () => {
  const projects = assignedProjects();
  const sourceIdentity = mappingKey(request.sourceApiUrl, "approved");
  getDb().run(
    "UPDATE profile_source_inventory_projects SET identities=json_set(identities,'$.people.records[0].sourceIdentity',?) WHERE run_id='0'",
    [sourceIdentity],
  );
  saveApprovedMapping({
    targetApiUrl: "https://ghes.example.com/api/v3",
    targetOrg: "dest",
    sourceKind: "ghe-migrator:gitlab",
    sourceIdentity,
    targetLogin: "approved",
  });
  using _read = spyOn(probes, "probeSourceRepository").mockResolvedValue("readable");
  using _name = spyOn(probes, "probeGhesName").mockResolvedValue("available");
  using _lookup = spyOn(targets, "getMigrationTargetClient").mockReturnValue({
    users: {
      list: async () => {
        getDb().run("DELETE FROM migration_identity_mappings WHERE source_identity=?", [
          sourceIdentity,
        ]);
        return { data: [], headers: {} };
      },
    },
  } as unknown as ReturnType<typeof targets.getMigrationTargetClient>);
  expect((await dryRun(event({ projects }, "operator"))).status).toBe(403);
});

test.each(["unavailable", "at-least", "unknown", "active"] as const)(
  "dry run evaluates an exact left sighting alongside %s people evidence",
  async (sibling) => {
    evidence("exact", request.repos[0], "left");
    evidence(
      "sibling",
      request.repos[1],
      sibling === "active" || sibling === "unknown" ? sibling : "left",
      sibling === "unavailable" || sibling === "at-least" ? sibling : "exact",
    );
    getDb().run(
      "UPDATE profile_source_inventory_projects SET payload=json_set(payload,'$.visibility','private')",
    );
    using _lookup = emptyDirectory();
    using _read = spyOn(probes, "probeSourceRepository").mockResolvedValue("readable");
    using _name = spyOn(probes, "probeGhesName").mockResolvedValue("available");
    savePeopleWhoLeftPolicy(targets.requireMigrationTargetProfile("enterprise"), "ghost");
    const call = async (repos: readonly string[]) =>
      (await (await dryRun(event({ ...request, groupRepositories: false, repos }))).json())
        .repositories;
    const [alone] = await call([request.repos[0]]);
    expect(alone).toMatchObject({
      sourceRepo: "acme/z/two",
      status: "ready",
      people: { missing: 0 },
    });
    const batch = await call(body.repos);
    expect(batch.find((row: typeof alone) => row.sourceRepo === alone.sourceRepo)).toMatchObject(
      sibling === "unavailable" ? alone : { status: "unavailable", people: { missing: 0 } },
    );
    expect(batch.find((row: typeof alone) => row.sourceRepo === request.repos[1]).status).toBe(
      "unavailable",
    );
  },
);

test("saved dry runs bind ownership and current grants on read and rerun", async () => {
  const projects = assignedProjects();
  using _lookup = emptyDirectory();
  using source = spyOn(probes, "probeSourceRepository").mockResolvedValue("readable");
  using _name = spyOn(probes, "probeGhesName").mockResolvedValue("available");
  const result = await (await dryRun(event({ projects }, "operator"))).json();
  expect(result.id).toEqual(expect.any(String));
  const { load } = await import("../../../../migrate/batches/[id]/dry-run/+page.server");
  const read = (id: string) =>
    load({ params: { id: result.id }, locals: { user: { role: "operator", id } } } as never);
  expect(await read("operator")).toMatchObject({
    id: result.id,
    targetOrg: "dest",
    imports: [result.repositories.map((row: { targetRepo: string }) => row.targetRepo).sort()],
    repositories: result.repositories,
  });
  expect(() => read("another")).toThrow();
  const rerun = () => dryRun(event({ resultId: result.id }, "operator"));
  const repeated = await (await rerun()).json();
  expect(repeated.id).toEqual(expect.any(String));
  expect(repeated.id).not.toBe(result.id);
  expect((await dryRun(event({ resultId: result.id }, "operator", "another"))).status).toBe(403);
  source.mockImplementationOnce(async () => {
    getDb().run("UPDATE dry_run_results SET owner=? WHERE id=?", ["another", repeated.id]);
    return "readable";
  });
  expect((await dryRun(event({ resultId: repeated.id }, "operator"))).status).toBe(403);
  expect((await dryRun(event({ resultId: result.id }, "admin"))).status).toBe(403);
  source.mockImplementationOnce(async () => {
    getDb().run("UPDATE self_service_grants SET can_migrate=0");
    return "readable";
  });
  expect((await rerun()).status).toBe(403);
  expect(() => read("operator")).toThrow();
  expect((await rerun()).status).toBe(403);
  expect(getDb().query("SELECT count(*) AS n FROM dry_run_results").get()).toEqual({ n: 2 });
  expect(getDb().query("SELECT count(*) AS n FROM migrations").get()).toEqual({ n: 0 });
});

test("administrator result reload and rerun use only the admitted selection", async () => {
  using _lookup = emptyDirectory();
  using source = spyOn(probes, "probeSourceRepository").mockResolvedValue("readable");
  using _name = spyOn(probes, "probeGhesName").mockResolvedValue("available");
  const { id } = await (
    await dryRun(
      event({ ...request, extra: "private-marker", lockSource: false }, "admin", "admin"),
    )
  ).json();
  const row = getDb().query("SELECT * FROM dry_run_results WHERE id=?").get(id);
  expect(savedDryRun(id, "admin").selection).toMatchObject({ lockSource: false });
  expect(JSON.stringify(row)).not.toMatch(/private-marker|synthetic-admin/);
  const { load } = await import("../../../../migrate/batches/[id]/dry-run/+page.server");
  const read = () =>
    load({
      params: { id },
      locals: { authEnabled: true, user: { id: "admin", role: "admin" } },
    } as never);
  expect(await read()).toMatchObject({ id, imports: null, source: "GitLab Self-Managed" });
  expect(
    (await dryRun(event({ resultId: id, repos: ["other/repo"] }, "admin", "admin"))).status,
  ).toBe(403);
  expect((await dryRun(event({ resultId: id }, "admin", "admin"))).status).toBe(200);
  source.mockClear();
  getDb().run("UPDATE dry_run_results SET observations='[{}]' WHERE id=?", [id]);
  expect(() => read()).toThrow();
  expect((await dryRun(event({ resultId: id }, "admin", "admin"))).status).toBe(403);
  expect(source).not.toHaveBeenCalled();
});

test("a saved ungrouped selection shows one import per repository", async () => {
  const projects = assignedProjects();
  using _lookup = emptyDirectory();
  using _read = spyOn(probes, "probeSourceRepository").mockResolvedValue("readable");
  using _name = spyOn(probes, "probeGhesName").mockResolvedValue("available");
  const { id, repositories } = await (
    await dryRun(event({ projects, groupRepositories: false }, "operator"))
  ).json();
  const { load } = await import("../../../../migrate/batches/[id]/dry-run/+page.server");
  expect(
    await load({ params: { id }, locals: { user: { role: "operator", id: "operator" } } } as never),
  ).toMatchObject({ imports: repositories.map((row: { targetRepo: string }) => [row.targetRepo]) });
});

test("admin standalone result launch rolls back a later member before dispatch", async () => {
  assignedProjects();
  using _lookup = emptyDirectory();
  using _source = spyOn(probes, "probeSourceRepository").mockResolvedValue("readable");
  using _name = spyOn(probes, "probeGhesName").mockResolvedValue("available");
  const db = getDb();
  db.run(
    "UPDATE profile_source_inventory_projects SET payload=json_set(payload,'$.visibility','private')",
  );
  savePeopleWhoLeftPolicy(targets.requireMigrationTargetProfile("enterprise"), "ghost");
  const options = {
    lockSource: false,
    archiveSource: false,
    skipReleases: true,
    noSslVerify: false,
    directPassthrough: false,
  };
  const { id, repositories, selectionKey } = await (
    await dryRun(event({ ...request, ...options, groupRepositories: false }))
  ).json();
  expect(repositories.map((row: { status: string }) => row.status)).toEqual(["ready", "ready"]);
  using enqueue = spyOn(activeMigrationRuns, "enqueue");
  const executor = getRegisteredMigrationExecutor({ ...request, targetPlatform: "ghes" });
  using run = spyOn(executor, "run").mockImplementation(async ({ id }) => ({
    ...getMigration(id!)!,
    state: "succeeded",
  }));
  db.run(`CREATE TEMP TRIGGER refuse_member BEFORE INSERT ON migrations WHEN new.source_repo='one'
    BEGIN SELECT RAISE(ABORT, 'member refused'); END`);
  const launch = () => start(event({ resultId: id, selectionKey, migrate: "all" }));
  expect((await launch()).ok).toBe(false);
  await Bun.sleep(0);
  expect(enqueue).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  expect(db.query("SELECT count(*) AS n FROM migrations").get()).toEqual({ n: 0 });
  expect(db.query("SELECT count(*) AS n FROM migration_batch_items").get()).toEqual({ n: 0 });
  expect(
    db.query("SELECT count(*) AS n FROM audit_events WHERE action='batch.started'").get(),
  ).toEqual({ n: 0 });
  db.run("DROP TRIGGER refuse_member");
  expect((await launch()).status).toBe(201);
  await Bun.sleep(0);
  expect(run).toHaveBeenCalledTimes(2);
  for (const [call] of run.mock.calls) expect(call).toMatchObject(options);
});

test.each(["admin", "operator"])(
  "result launch admits only the server-checked ready repositories for %s",
  async (role) => {
    const projects = assignedProjects();
    configureOperatorJobPolicy();
    using _lookup = emptyDirectory();
    using source = spyOn(probes, "probeSourceRepository").mockResolvedValue("readable");
    using _name = spyOn(probes, "probeGhesName").mockResolvedValue("available");
    const db = getDb();
    db.run(
      "UPDATE profile_source_inventory_projects SET payload=json_set(payload,'$.visibility','private')",
    );
    db.run(
      "UPDATE profile_source_inventory_projects SET payload=json_remove(payload,'$.repositorySizeBytes') WHERE run_id='1'",
    );
    savePeopleWhoLeftPolicy(targets.requireMigrationTargetProfile("enterprise"), "ghost");
    const input = role === "admin" ? request : { projects };
    const { id, repositories, selectionKey } = await (
      await dryRun(event({ ...input, holdForVerification: true }, role, role))
    ).json();
    expect(repositories.map((row: { status: string }) => row.status)).toEqual([
      "ready",
      "unavailable",
    ]);
    const standalone = await (
      await dryRun(event({ ...input, groupRepositories: false }, role, role))
    ).json();
    expect(standalone.repositories.map((row: { status: string }) => row.status)).toEqual([
      "ready",
      "ready",
    ]);
    const action = { resultId: id, selectionKey, migrate: "ready" };
    const launch = () => start(event(action, role, role));
    expect((await start(event({ ...action, holdForVerification: false }, role, role))).status).toBe(
      403,
    );
    expect((await start(event({ ...action, items: request.repos }, role, role))).status).toBe(403);
    expect((await start(event({ ...action, migrate: "all" }, role, role))).status).toBe(403);
    expect((await start(event(action, role, "other"))).status).toBe(403);
    db.run(
      "UPDATE profile_source_inventory_projects SET payload=json_set(payload,'$.repositorySizeBytes',json(?)) WHERE run_id='1'",
      [JSON.stringify({ kind: "exact", value: 1024 })],
    );
    expect((await launch()).status).toBe(403);
    db.run(
      "UPDATE profile_source_inventory_projects SET payload=json_remove(payload,'$.repositorySizeBytes') WHERE run_id='1'",
    );
    source.mockResolvedValueOnce("unreadable");
    expect((await launch()).status).toBe(409);
    expect(db.query("SELECT count(*) AS n FROM migrations").get()).toEqual({ n: 0 });
    const executor = getRegisteredMigrationExecutor({ ...request, targetPlatform: "ghes" });
    using run = spyOn(executor, "run").mockImplementation(async ({ id }) => ({
      ...getMigration(id!)!,
      state: "succeeded",
    }));
    const previous = setGroupedMemberPolicy(() => true);
    try {
      expect((await launch()).status).toBe(201);
      expect(
        db
          .query(
            "SELECT source_repo,owner_user_id,json_extract(request_options, '$.holdForVerification') AS hold FROM migrations",
          )
          .all(),
      ).toEqual([
        { source_repo: "two", owner_user_id: role === "operator" ? "operator" : null, hold: 1 },
      ]);
      await Bun.sleep(0);
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      setGroupedMemberPolicy(previous);
    }
  },
);

test.each(["admin", "operator"])(
  "result admission rejects changed inventory after probing for %s",
  async (role) => {
    const projects = assignedProjects();
    using _lookup = emptyDirectory();
    using _source = spyOn(probes, "probeSourceRepository").mockResolvedValue("readable");
    using _name = spyOn(probes, "probeGhesName").mockResolvedValue("available");
    const db = getDb();
    db.run(
      "UPDATE profile_source_inventory_projects SET payload=json_set(payload,'$.visibility','private')",
    );
    savePeopleWhoLeftPolicy(targets.requireMigrationTargetProfile("enterprise"), "ghost");
    const { id, selectionKey } = await (
      await dryRun(event(role === "admin" ? request : { projects }, role, role))
    ).json();
    targetCheck.mockResolvedValueOnce(null).mockImplementationOnce(async () => {
      db.run(
        "UPDATE profile_source_inventory_projects SET payload=json_remove(payload,'$.visibility') WHERE run_id='1'",
      );
      return null;
    });
    const submitted = await start(
      event({ resultId: id, selectionKey, migrate: "all" }, role, role),
    );
    expect(submitted.ok).toBe(false);
    expect(db.query("SELECT count(*) AS n FROM migrations").get()).toEqual({ n: 0 });
    expect(db.query("SELECT count(*) AS n FROM migration_batch_items").get()).toEqual({ n: 0 });
  },
);

const sourceIdentity = mappingKey(request.sourceApiUrl, "shared");
const person = { action: "approve", sourceIdentity, login: "Elsewhere" };
function reviewDirectory(detail = (username: string) => username) {
  return spyOn(targets, "getMigrationTargetClient").mockReturnValue({
    users: {
      list: async () => ({ data: [{ login: "shared", type: "User" }], headers: {} }),
      getByUsername: async ({ username }: { username: string }) => ({
        data: { type: "User", login: detail(username), suspended_at: null },
      }),
    },
  } as unknown as ReturnType<typeof targets.getMigrationTargetClient>);
}

async function openReview() {
  const projects = assignedProjects();
  getDb().run(
    "UPDATE profile_source_inventory_projects SET identities=replace(identities,'left','active')",
  );
  const response = await preview(event({ projects, review: true }, "operator"));
  expect(response.status).toBe(200);
  const { reviewId, people } = await response.json();
  expect(people).toEqual([
    {
      sourceIdentity,
      login: "shared",
      result: "same-login",
      targetLogin: "shared",
      editable: true,
    },
  ]);
  expect(reviewId).toBeString();
  return { projects, reviewId };
}

test("assigned person review verifies exact accounts and admits only scoped archive keys", async () => {
  using _directory = reviewDirectory();
  const selection = await openReview();
  configureOperatorJobPolicy();
  expect((await dryRun(event(selection, "operator"))).status).toBe(403);
  const lookup = await preview(
    event({ ...selection, person: { ...person, action: "lookup" } }, "operator"),
  );
  expect(await lookup.json()).toMatchObject({ candidate: { login: "Elsewhere" } });
  expect((await start(event(selection, "operator"))).status).toBe(409);
  expect((await preview(event({ ...selection, person }, "operator"))).status).toBe(200);
  expect(await (await preview(event(selection, "operator"))).json()).toMatchObject({
    decisions: { message: null },
  });
  expect((await start(event({ projects: selection.projects }, "operator"))).status).toBe(409);
  const executor = getRegisteredMigrationExecutor({ ...request, targetPlatform: "ghes" });
  using run = spyOn(executor, "run").mockImplementation(async ({ id }) => ({
    ...getMigration(id!)!,
    state: "succeeded",
  }));
  expect((await start(event(selection, "operator"))).status).toBe(201);
  await Bun.sleep(0);
  expect(run).toHaveBeenCalledTimes(1);
  const jobs = getDb().query<{ id: string }, []>("SELECT id FROM migrations").all();
  expect(jobs).toHaveLength(2);
  expectBoundRoles();
  for (const { id } of jobs) {
    const job = getMigration(id)!;
    expect(JSON.parse(job.requestOptions!)).toMatchObject({
      assignedPeople: [[sourceIdentity, "Elsewhere"]],
      policyPeople: [],
    });
    const outside = { kind: "user" as const, key: "outside" };
    const selected = { kind: "user" as const, key: sourceIdentity };
    const team = { kind: "team" as const, key: sourceIdentity };
    expect(missingArchiveDecisions(job, [selected, outside])).toEqual([outside]);
    expect(missingArchiveDecisions(job, [selected, team])).toEqual([
      { ...selected, adminRequired: true },
      team,
    ]);
  }
  expect(
    getDb()
      .query(
        "SELECT actor_user_id,metadata FROM audit_events WHERE action='operator.person.approved'",
      )
      .all(),
  ).toEqual([{ actor_user_id: "operator", metadata: "{}" }]);
  expect((await start(event(selection, "operator"))).status).toBe(403);
});

test.each(["other", "changed", "view", "revoked", "evidence", "profile", "destination", "source"])(
  "assigned person denies %s before lookup or admission",
  async (stage) => {
    using directory = reviewDirectory();
    const selection = await openReview();
    const db = getDb();
    if (stage === "other") {
      db.run(
        "INSERT INTO app_users(id,username,password_hash,role,created_at,updated_at) VALUES ('other','other','unused','operator','now','now')",
      );
      for (const grant of listGrants("operator")) assignGrant("admin", "other", grant);
      selection.projects = selection.projects.map(({ grantId, repos }) => ({
        repos,
        grantId: listGrants("other").find(
          (g) => g.namespace === listGrants("operator").find((g) => g.id === grantId)!.namespace,
        )!.id,
      }));
    }
    if (stage === "changed") selection.projects.pop();
    if (stage === "view") db.run("UPDATE self_service_grants SET can_migrate=0");
    if (stage === "revoked") db.run("DELETE FROM self_service_grants");
    if (stage === "evidence")
      db.run("UPDATE profile_source_inventory_projects SET identities=NULL");
    if (stage === "profile") evidence("zzz", request.repos[0], "active");
    if (stage === "destination") process.env.GHES_TARGET_URL = "https://different.example.com";
    if (stage === "source") process.env.GITLAB_SOURCE_URL = "https://different.example.com/api/v4";
    const id = stage === "other" ? "other" : "operator";
    targetCheck.mockClear();
    directory.mockClear();
    expect((await preview(event({ ...selection, person }, "operator", id))).status).toBe(403);
    expect((await start(event(selection, "operator", id))).status).toBe(403);
    expect(targetCheck).not.toHaveBeenCalled();
    expect(directory).not.toHaveBeenCalled();
  },
);

test("assigned person rejects reserved, unselected and mismatched logins and rechecks revocation after lookup", async () => {
  using directory = reviewDirectory((login) => {
    if (login === "Elsewhere") getDb().run("DELETE FROM self_service_grants");
    return login === "wrong" ? "different" : login;
  });
  const selection = await openReview();
  directory.mockClear();
  for (const change of [{ login: "GhOsT" }, { sourceIdentity: "foreign" }, { policy: "ghost" }])
    expect(
      (await preview(event({ ...selection, person: { ...person, ...change } }, "operator"))).status,
    ).toBe(403);
  expect(directory).not.toHaveBeenCalled();
  for (const login of ["wrong", "Elsewhere"])
    expect(
      (await preview(event({ ...selection, person: { ...person, login } }, "operator"))).status,
    ).toBe(403);
  expect(
    getDb().query("SELECT id FROM audit_events WHERE action='operator.person.approved'").all(),
  ).toEqual([]);
});

test("assigned person launch refuses a disappeared account and honors a later administrator decision", async () => {
  let gone = false;
  using _directory = reviewDirectory((login) =>
    gone && login === "Elsewhere" ? "redirected" : login,
  );
  const selection = await openReview();
  configureOperatorJobPolicy();
  expect((await preview(event({ ...selection, person }, "operator"))).status).toBe(200);
  gone = true;
  const executor = getRegisteredMigrationExecutor({ ...request, targetPlatform: "ghes" });
  using run = spyOn(executor, "run").mockImplementation(async ({ id }) => ({
    ...getMigration(id!)!,
    state: "succeeded",
  }));
  expect((await start(event(selection, "operator"))).status).toBe(403);
  expect(run).not.toHaveBeenCalled();
  saveApprovedMapping({
    targetApiUrl: "https://ghes.example.com/api/v3",
    targetOrg: "other",
    sourceKind: "ghe-migrator:gitlab",
    sourceIdentity,
    targetLogin: "adminChoice",
  });
  expect((await preview(event({ ...selection, person }, "operator"))).status).toBe(403);
  expect(await (await preview(event(selection, "operator"))).json()).toMatchObject({
    people: [{ result: "approved", editable: false, targetLogin: "adminChoice" }],
  });
  expect((await start(event(selection, "operator"))).status).toBe(201);
  await Bun.sleep(0);
  expectBoundRoles();
  for (const { id } of getDb().query<{ id: string }, []>("SELECT id FROM migrations").all())
    expect(getMigration(id)?.requestOptions).not.toContain("Elsewhere");
});

test.each(["ghost", "suspended"] as const)(
  "assigned person review leaves %s policy and team decisions with administrator",
  async (mode) => {
    using _lookup = emptyDirectory();
    const projects = assignedProjects();
    savePeopleWhoLeftPolicy(targets.requireMigrationTargetProfile("enterprise"), mode);
    getDb().run(
      "UPDATE profile_source_inventory_projects SET identities=json_set(identities,'$.teams.records',json(?))",
      [
        JSON.stringify([
          { sourceIdentity: mappingKey(request.sourceApiUrl, "team"), displayName: "team" },
        ]),
      ],
    );
    const { reviewId, people, decisions } = await (
      await preview(event({ projects, review: true }, "operator"))
    ).json();
    expect(people).toMatchObject([
      { editable: false, result: mode === "ghost" ? "ghost" : "needs-suspended-account" },
    ]);
    expect(decisions.manual).toContain("1 team");
    for (const key of [sourceIdentity, mappingKey(request.sourceApiUrl, "team")])
      expect(
        (
          await preview(
            event({ projects, reviewId, person: { ...person, sourceIdentity: key } }, "operator"),
          )
        ).status,
      ).toBe(403);
    expect((await start(event({ projects, reviewId }, "operator"))).status).toBe(409);
  },
);

test("standalone assigned restart and recovery keep the admitted account after the review is consumed", async () => {
  using _directory = reviewDirectory();
  configureOperatorJobPolicy();
  const projects = assignedProjects().slice(0, 1);
  getDb().run(
    "UPDATE profile_source_inventory_projects SET identities=replace(identities,'left','active')",
  );
  const input = { projects, groupRepositories: false };
  const { reviewId } = await (await preview(event({ ...input, review: true }, "operator"))).json();
  const selection = { ...input, reviewId };
  expect((await preview(event({ ...selection, person }, "operator"))).status).toBe(200);
  const executor = getRegisteredMigrationExecutor({ ...request, targetPlatform: "ghes" });
  using run = spyOn(executor, "run").mockImplementation(async ({ id }) => ({
    ...getMigration(id!)!,
    state: "failed",
  }));
  using resume = spyOn(executor, "resume").mockImplementation(async (job) => ({
    ...job,
    state: "failed",
  }));
  expect((await start(event(selection, "operator"))).status).toBe(201);
  await Bun.sleep(0);
  const id = run.mock.calls[0]![0].id!;
  getDb().run(
    "UPDATE profile_source_inventory_projects SET identities=json_set(identities,'$.gitLabRoles',json(?))",
    [JSON.stringify(roles(50))],
  );
  restart(id, {});
  await Bun.sleep(0);
  const assignedPeople = [[sourceIdentity, "Elsewhere"]];
  expect(run.mock.calls[1]![0]).toMatchObject({ assignedPeople });
  getDb().run("UPDATE migrations SET state='running' WHERE id=?", [id]);
  getDb().run(
    "INSERT INTO ghes_import_jobs(id,migration_id,phase,exporter_job_id,created_at,updated_at) VALUES ('job',?,'exporting',?,'now','now')",
    [id, `gh-migrate-gl-${id}`],
  );
  recoverOrphans();
  await Bun.sleep(0);
  expect(resume).toHaveBeenCalledTimes(1);
  expect(JSON.parse(resume.mock.calls[0]![0].requestOptions!)).toMatchObject({ assignedPeople });
  expect(getDb().query("SELECT gitlab_roles FROM migrations WHERE id=?").get(id)).toEqual({
    gitlab_roles: JSON.stringify(snapshot("0", request.repos[0], 30)),
  });
});

test.each(["map", "create", "at-least", "unavailable"] as const)(
  "assigned person requires exact empty teams even for %s",
  async (mode) => {
    using directory = reviewDirectory();
    const selection = await openReview();
    const { projects } = selection;
    const key = mappingKey(request.sourceApiUrl, "ops");
    const teams =
      mode === "map" || mode === "create"
        ? { kind: "exact", records: [{ sourceIdentity: key, displayName: "ops" }] }
        : mode === "at-least"
          ? { kind: mode, records: [] }
          : { kind: mode, reason: "not-reported" };
    if (mode === "map" || mode === "create")
      saveApprovedMapping({
        targetApiUrl: "https://ghes.example.com/api/v3",
        targetOrg: "dest",
        sourceIdentity: key,
        sourceKind: "ghe-migrator:gitlab:team",
        targetLogin: "ops",
        decision: mode,
      });
    getDb().run(
      "UPDATE profile_source_inventory_projects SET identities=json_set(identities,'$.teams',json(?)) WHERE run_id='1'",
      [JSON.stringify(teams)],
    );
    expect((await start(event(selection, "operator"))).status).toBe(403);
    const { people, reviewId, decisions } = await (
      await preview(event({ projects, review: true }, "operator"))
    ).json();
    expect(people[0].editable).toBe(false);
    expect(decisions.message).toContain("administrator");
    directory.mockClear();
    expect((await preview(event({ projects, reviewId, person }, "operator"))).status).toBe(403);
    expect(directory).not.toHaveBeenCalled();
    expect((await start(event({ projects, reviewId }, "operator"))).status).toBe(409);
    const safe = await (
      await preview(event({ projects: projects.slice(0, 1), review: true }, "operator"))
    ).json();
    expect(safe.people[0].editable).toBe(true);
  },
);

async function resultReview() {
  const { projects, reviewId: wizard } = await openReview();
  getDb().run(
    "UPDATE profile_source_inventory_projects SET payload=json_set(payload,'$.visibility','private')",
  );
  const { id: resultId, repositories } = await (
    await dryRun(event({ projects }, "operator"))
  ).json();
  expect(repositories[0].people.missing).toBe(1);
  const response = await preview(event({ resultId, review: true }, "operator"));
  expect(response.status).toBe(200);
  const { reviewId, people } = await response.json();
  expect(people[0].editable).toBe(true);
  return { resultId, reviewId, projects, wizard };
}

test("dry run review only admits the owned, refreshed full selection through assigned launch", async () => {
  using _directory = reviewDirectory();
  using source = spyOn(probes, "probeSourceRepository").mockResolvedValue("readable");
  using _name = spyOn(probes, "probeGhesName").mockResolvedValue("available");
  const { resultId, reviewId, projects, wizard } = await resultReview();
  const review = { resultId, reviewId };
  const repeated = await (await dryRun(event({ resultId }, "operator"))).json();
  for (const selection of [
    { ...review, projects },
    { projects, reviewId },
    { resultId, reviewId: wizard },
    { ...review, resultId: repeated.id },
  ]) {
    expect((await preview(event({ ...selection, person }, "operator"))).status).toBe(403);
  }
  expect((await preview(event({ ...review, person }, "operator", "other"))).status).toBe(403);
  expect((await preview(event({ ...review, person }, "operator"))).status).toBe(200);
  const refresh = async () => (await (await preview(event(review, "operator"))).json()).result;
  source.mockResolvedValueOnce("unreadable");
  const partial = await refresh();
  expect(partial.repositories.map((r: { status: string }) => r.status)).toEqual([
    "blocked",
    "ready",
  ]);
  const launch = (input: object) =>
    start(event({ ...review, migrate: "all", ...input }, "operator"));
  expect((await launch({ selectionKey: partial.selectionKey, migrate: "ready" })).ok).toBe(false);
  const { selectionKey, repositories } = await refresh();
  expect(repositories.every((r: { status: string }) => r.status === "ready")).toBe(true);
  expect(savedDryRun(resultId, "operator").repositories[0]?.people.missing).toBe(1);
  expect((await launch({ resultId: repeated.id, selectionKey })).status).toBe(403);
  expect((await launch({ selectionKey, reviewId: wizard })).status).toBe(403);
  expect((await launch({ selectionKey, migrate: "ready" })).ok).toBe(false);
  source.mockResolvedValueOnce("unreadable");
  expect((await launch({ selectionKey })).ok).toBe(false);
  expect(getDb().query("SELECT id FROM migrations").all()).toEqual([]);
  configureOperatorJobPolicy();
  const executor = getRegisteredMigrationExecutor({ ...request, targetPlatform: "ghes" });
  using run = spyOn(executor, "run").mockImplementation(async ({ id }) => ({
    ...getMigration(id!)!,
    state: "succeeded",
  }));
  expect((await launch({ selectionKey })).status).toBe(201);
  await Bun.sleep(0);
  expect(run).toHaveBeenCalledTimes(1);
  const jobs = getDb().query<{ id: string }, []>("SELECT id FROM migrations").all();
  expect(jobs).toHaveLength(2);
  for (const { id } of jobs)
    expect(JSON.parse(getMigration(id)!.requestOptions!)).toMatchObject({
      assignedPeople: [[sourceIdentity, "Elsewhere"]],
    });
  expect((await launch({ selectionKey })).status).toBe(403);
});

test("dry run approval rechecks result ownership inside account lookup", async () => {
  using _source = spyOn(probes, "probeSourceRepository").mockResolvedValue("readable");
  using _name = spyOn(probes, "probeGhesName").mockResolvedValue("available");
  let move = false;
  using _directory = reviewDirectory((login) => {
    if (move) getDb().run("UPDATE dry_run_results SET owner='other'");
    return login;
  });
  const { resultId, reviewId } = await resultReview();
  move = true;
  expect((await preview(event({ resultId, reviewId, person }, "operator"))).status).toBe(403);
  expect(
    getDb().query("SELECT id FROM audit_events WHERE action='operator.person.approved'").all(),
  ).toEqual([]);
});

test("dry run review keeps team and suspended-account blockers visible", async () => {
  using _source = spyOn(probes, "probeSourceRepository").mockResolvedValue("readable");
  using _name = spyOn(probes, "probeGhesName").mockResolvedValue("available");
  using _lookup = emptyDirectory();
  const projects = assignedProjects();
  savePeopleWhoLeftPolicy(targets.requireMigrationTargetProfile("enterprise"), "suspended");
  getDb().run(
    "UPDATE profile_source_inventory_projects SET identities=json_set(identities,'$.teams.records',json(?))",
    [
      JSON.stringify([
        { sourceIdentity: mappingKey(request.sourceApiUrl, "team"), displayName: "team" },
      ]),
    ],
  );
  const { id: resultId } = await (await dryRun(event({ projects }, "operator"))).json();
  const { reviewId, people, result } = await (
    await preview(event({ resultId, review: true }, "operator"))
  ).json();
  expect(people).toMatchObject([{ editable: false, result: "needs-suspended-account" }]);
  expect(result.repositories[0]).toMatchObject({
    status: "blocked",
    teams: { missing: 1 },
    people: { missing: 1 },
  });
  expect((await preview(event({ resultId, reviewId, person }, "operator"))).status).toBe(403);
});

test("dry run approval defers to admin mappings and refuses replaced profile runs", async () => {
  using _source = spyOn(probes, "probeSourceRepository").mockResolvedValue("readable");
  using _name = spyOn(probes, "probeGhesName").mockResolvedValue("available");
  using _directory = reviewDirectory();
  const { resultId, reviewId } = await resultReview();
  const review = { resultId, reviewId };
  expect((await preview(event({ ...review, person }, "operator"))).status).toBe(200);
  saveApprovedMapping({
    targetApiUrl: "https://ghes.example.com/api/v3",
    targetOrg: "other",
    sourceKind: "ghe-migrator:gitlab",
    sourceIdentity,
    targetLogin: "adminChoice",
  });
  expect(await (await preview(event(review, "operator"))).json()).toMatchObject({
    people: [{ result: "approved", editable: false, targetLogin: "adminChoice" }],
  });
  evidence("zzz", request.repos[0], "active");
  expect((await preview(event(review, "operator"))).status).toBe(403);
  expect((await preview(event({ resultId, review: true }, "operator"))).status).toBe(403);
});

test.each(["admin", "operator"])(
  "GitLab project Developer access blocks only its project for %s",
  async (role) => {
    const projects = assignedProjects();
    using _lookup = emptyDirectory();
    using _read = spyOn(probes, "probeSourceRepository").mockResolvedValue("readable");
    using _name = spyOn(probes, "probeGhesName").mockResolvedValue("available");
    savePeopleWhoLeftPolicy(targets.requireMigrationTargetProfile("enterprise"), "ghost");
    const db = getDb();
    for (const run of ["0", "1"]) {
      const records =
        run === "0"
          ? [
              {
                sourceIdentity: mappingKey(request.sourceApiUrl, "private-member"),
                baseline: 20,
                effective: 30,
              },
            ]
          : [];
      db.run(
        "UPDATE profile_source_inventory_projects SET payload=json_set(payload,'$.visibility','private'),identities=json_set(identities,'$.gitLabProjectShares',json(?)) WHERE run_id=?",
        [
          JSON.stringify({
            levels: [run === "0" ? 30 : 20],
            overlays: { kind: "at-least", records },
          }),
          run,
        ],
      );
    }
    const selection = role === "admin" ? request : { projects };
    const result = await (await dryRun(event(selection, role))).json();
    expect(result.repositories).toMatchObject(
      expect.arrayContaining([
        expect.objectContaining({
          sourceRepo: "acme/a/one",
          status: "ready",
          shareAccess: "limited",
        }),
        expect.objectContaining({
          sourceRepo: "acme/z/two",
          status: "blocked",
          shareAccess: "unsupported",
        }),
      ]),
    );
    const plan = await (await preview(event(selection, role))).json();
    expect(plan.decisions.shareAccess).toBe("unsupported");
    const refused = await start(event(selection, role));
    expect(refused.status).toBe(409);
    const error = await refused.json();
    expect(error.error).toContain("cannot preserve extra access");
    expect(JSON.stringify([result, plan, error])).not.toMatch(/private-member|baseline|effective/);
    const sibling =
      role === "admin"
        ? { ...request, repos: [request.repos[1]] }
        : { projects: projects.slice(1) };
    const independent = await (await preview(event(sibling, role))).json();
    expect(independent.decisions).toMatchObject({ shareAccess: "limited", message: null });
    expect(JSON.stringify(independent)).not.toContain("acme/z/two");
    expect(
      (
        await start(
          event({ resultId: result.id, selectionKey: result.selectionKey, migrate: "all" }, role),
        )
      ).ok,
    ).toBe(false);
    expect(db.query("SELECT count(*) AS n FROM migrations").get()).toEqual({ n: 0 });
  },
);

test("single launch requires usable GitLab share evidence even without a preceding dry run", async () => {
  using _check = spyOn(targetOrganizations, "targetAdministrationError").mockResolvedValue(null);
  const submit = () =>
    startSingle(event({ ...request, repos: undefined, sourceRepo: request.repos[0] }));
  const db = getDb();
  const unavailable = async () => {
    const response = await submit();
    expect(response.status).toBe(409);
    expect((await response.json()).error).toContain("Run a new profile");
  };
  await unavailable();
  evidence("first", request.repos[0], "left", "unavailable");
  db.run(
    "UPDATE profile_source_inventory_projects SET identities=json_remove(identities,'$.gitLabProjectShares')",
  );
  await unavailable();
  const setShares = (shares: unknown) =>
    db.run(
      "UPDATE profile_source_inventory_projects SET identities=json_set(identities,'$.gitLabProjectShares',json(?))",
      [JSON.stringify(shares)],
    );
  setShares({ levels: null, overlays: { kind: "unavailable", reason: "not-reported" } });
  await unavailable();
  setShares({
    levels: [30],
    overlays: {
      kind: "at-least",
      records: [
        { sourceIdentity: mappingKey(request.sourceApiUrl, "hidden"), baseline: 20, effective: 30 },
      ],
    },
  });
  const response = await submit();
  expect(response.status).toBe(409);
  expect((await response.json()).error).toContain("cannot preserve extra access");
  expect(db.query("SELECT count(*) AS n FROM migrations").get()).toEqual({ n: 0 });
});

test("a saved ready selection cannot enqueue after project share evidence changes", async () => {
  assignedProjects();
  using _lookup = emptyDirectory();
  using _read = spyOn(probes, "probeSourceRepository").mockResolvedValue("readable");
  using _name = spyOn(probes, "probeGhesName").mockResolvedValue("available");
  savePeopleWhoLeftPolicy(targets.requireMigrationTargetProfile("enterprise"), "ghost");
  const db = getDb();
  db.run(
    "UPDATE profile_source_inventory_projects SET payload=json_set(payload,'$.visibility','private')",
  );
  const { id, selectionKey, repositories } = await (await dryRun(event(request))).json();
  expect(repositories.map((r: { status: string }) => r.status)).toEqual(["ready", "ready"]);
  db.run(
    "UPDATE profile_source_inventory_projects SET identities=json_remove(identities,'$.gitLabProjectShares') WHERE run_id='1'",
  );
  const response = await start(event({ resultId: id, selectionKey, migrate: "all" }));
  expect(response.status).toBe(409);
  expect(db.query("SELECT count(*) AS n FROM migrations").get()).toEqual({ n: 0 });
});

test("operator profile submissions require share evidence from the current run", async () => {
  const [project] = assignedProjects();
  using _check = spyOn(targetOrganizations, "targetAdministrationError").mockResolvedValue(null);
  using _lookup = emptyDirectory();
  savePeopleWhoLeftPolicy(targets.requireMigrationTargetProfile("enterprise"), "ghost");
  const { POST } = await import("../../../profile/[id]/+server");
  const submit = () =>
    POST({
      params: { id: "0" },
      locals: { user: { id: "operator", role: "operator" }, authEnabled: true },
      request: new Request("http://localhost/api/profile/0", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(project),
      }),
    } as never);
  const db = getDb();
  db.run(
    "UPDATE profile_source_inventory_projects SET identities=json_remove(identities,'$.gitLabProjectShares') WHERE run_id='0'",
  );
  const absent = await submit();
  expect(absent.status).toBe(409);
  expect((await absent.json()).error).toBe(
    "GitLab project share access is unavailable. Run a new profile before migrating.",
  );
  db.run(
    "UPDATE profile_source_inventory_projects SET identities=json_set(identities,'$.gitLabProjectShares',json(?)) WHERE run_id='0'",
    [JSON.stringify(limitedShares)],
  );
  evidence("zzz", request.repos[0], "left");
  const stale = await submit();
  expect(stale.status).toBe(409);
  expect((await stale.json()).error).toContain("latest profile");
  expect(db.query("SELECT count(*) AS n FROM migrations").get()).toEqual({ n: 0 });
});

test("ungrouped launch pins the selected run even when a newer profile exists", async () => {
  const path = request.repos[0];
  evidence("first", path, "active", "unavailable", "unavailable");
  evidence("newer", path, "active", "unavailable", "unavailable");
  getDb().run(
    "UPDATE profile_source_inventory_projects SET identities=json_set(identities,'$.gitLabRoles',json(?)) WHERE run_id='newer'",
    [JSON.stringify(roles(50))],
  );
  const executor = getRegisteredMigrationExecutor({ ...request, targetPlatform: "ghes" });
  using _run = spyOn(executor, "run").mockImplementation(async ({ id }) => ({
    ...getMigration(id!)!,
    state: "succeeded",
  }));
  const response = await start(
    event({
      ...request,
      repos: [path],
      groupRepositories: false,
      profileRunId: "first",
      gitLabRoles: roles(40),
    }),
  );
  expect(response.status).toBe(201);
  await Bun.sleep(0);
  expect(getDb().query("SELECT gitlab_roles FROM migrations").get()).toEqual({
    gitlab_roles: JSON.stringify(snapshot("first", path, 30)),
  });
});

test("operator profile launch stores only the current granted project's source roles", async () => {
  const [project] = assignedProjects();
  configureOperatorJobPolicy();
  using _check = spyOn(targetOrganizations, "targetAdministrationError").mockResolvedValue(null);
  using _lookup = emptyDirectory();
  savePeopleWhoLeftPolicy(targets.requireMigrationTargetProfile("enterprise"), "ghost");
  const executor = getRegisteredMigrationExecutor({ ...request, targetPlatform: "ghes" });
  using _run = spyOn(executor, "run").mockImplementation(async ({ id }) => ({
    ...getMigration(id!)!,
    state: "succeeded",
  }));
  const { POST } = await import("../../../profile/[id]/+server");
  const result = await POST({
    params: { id: "0" },
    locals: { user: { id: "operator", role: "operator" }, authEnabled: true },
    request: new Request("http://localhost/api/profile/0", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...project, groupRepositories: false }),
    }),
  } as never);
  expect(result.status).toBe(201);
  await Bun.sleep(0);
  expect(Object.keys(await result.json())).toEqual(["id"]);
  expect(getDb().query("SELECT owner_user_id,gitlab_roles FROM migrations").all()).toEqual([
    {
      owner_user_id: "operator",
      gitlab_roles: JSON.stringify(snapshot("0", request.repos[0], 30)),
    },
  ]);
});

test("authentication-disabled mode rejects new and saved verification hold requests", async () => {
  const input = { ...request, holdForVerification: true, groupRepositories: false };
  const unauthenticated = (body: unknown) =>
    ({ ...(event(body) as unknown as object), locals: { authEnabled: false } }) as never;
  for (const [handler, body] of [
    [startSingle, { ...input, sourceRepo: request.repos[0] }],
    [start, input],
    [preview, input],
    [dryRun, input],
  ] as const) {
    const response = await handler(unauthenticated(body));
    expect(response.status).toBe(403);
    expect((await response.json()).error).toContain("Sign in");
  }
  expect(targetCheck).not.toHaveBeenCalled();
  expect(getDb().query("SELECT count(*) AS n FROM dry_run_results").get()).toEqual({ n: 0 });

  assignedProjects();
  using _lookup = emptyDirectory();
  using source = spyOn(probes, "probeSourceRepository").mockResolvedValue("readable");
  using _name = spyOn(probes, "probeGhesName").mockResolvedValue("available");
  getDb().run(
    "UPDATE profile_source_inventory_projects SET payload=json_set(payload,'$.visibility','private')",
  );
  savePeopleWhoLeftPolicy(targets.requireMigrationTargetProfile("enterprise"), "ghost");
  const response = await dryRun(event(input));
  expect(response.status).toBe(200);
  const { id, selectionKey } = await response.json();
  source.mockClear();
  const rerun = await dryRun(unauthenticated({ resultId: id }));
  const launch = await start(unauthenticated({ resultId: id, selectionKey, migrate: "all" }));
  for (const result of [rerun, launch]) {
    expect(result.status).toBe(403);
    expect((await result.json()).error).toContain("Sign in");
  }
  expect(source).not.toHaveBeenCalled();
  expect(getDb().query("SELECT count(*) AS n FROM migrations").get()).toEqual({ n: 0 });
});

test("archive evidence recalculates readiness from saved mappings without another export", async () => {
  assignedProjects();
  using _lookup = emptyDirectory();
  using _read = spyOn(probes, "probeSourceRepository").mockResolvedValue("readable");
  using _name = spyOn(probes, "probeGhesName").mockResolvedValue("available");
  getDb().run(
    "UPDATE profile_source_inventory_projects SET payload=json_set(payload,'$.visibility','private')",
  );
  savePeopleWhoLeftPolicy(targets.requireMigrationTargetProfile("enterprise"), "ghost");
  const executor = getRegisteredMigrationExecutor({ ...request, targetPlatform: "ghes" });
  using run = spyOn(executor, "run").mockImplementation(async ({ id }) => ({
    ...getMigration(id!)!,
    state: "succeeded",
  }));
  const commenter = mappingKey(request.sourceApiUrl, "archive-commenter");
  const collect = mock(async () => [{ kind: "user" as const, key: commenter }]);
  const reset = __setBatchRouteDependenciesForTests({
    targetAdministrationError: targetCheck,
    collectGitLabDryRunIdentities: collect,
  });
  try {
    const response = await dryRun(event(request, "admin", "admin"));
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.repositories[0].people.missing).toBe(1);
    const launch = (selectionKey: string) =>
      start(
        event(
          {
            resultId: result.id,
            migrate: "all",
            selectionKey,
          },
          "admin",
          "admin",
        ),
      );
    expect((await launch(result.selectionKey)).status).toBe(403);
    expect(run).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain("archive-commenter");
    const { loadDryRun } = await import("$lib/server/application/migrations/batches");
    const locals = { authEnabled: true, user: { role: "admin", id: "admin" } } as App.Locals;
    expect(loadDryRun(result.id, locals).archiveMappingReview?.[0]?.unresolved).toEqual([
      { kind: "user", name: "archive-commenter" },
    ]);
    saveApprovedMapping({
      targetApiUrl: "https://ghes.example.com/api/v3",
      targetOrg: "dest",
      sourceIdentity: commenter,
      sourceKind: "ghe-migrator:gitlab",
      targetLogin: "existing-user",
      decision: "map",
    });
    const calls = collect.mock.calls.length;
    const refreshed = loadDryRun(result.id, locals);
    expect(refreshed.archiveMappingReview).toEqual([]);
    expect(refreshed.repositories.every((row) => row.status === "ready")).toBe(true);
    const previous = setGroupedMemberPolicy(() => true);
    try {
      expect((await launch(refreshed.selectionKey)).status).toBe(201);
      await Bun.sleep(0);
      expect(run).toHaveBeenCalled();
      expect(collect).toHaveBeenCalledTimes(calls);
    } finally {
      setGroupedMemberPolicy(previous);
    }
  } finally {
    reset();
  }
});

test("an independent import can launch when another destination is taken", async () => {
  assignedProjects();
  using _lookup = emptyDirectory();
  using _source = spyOn(probes, "probeSourceRepository").mockResolvedValue("readable");
  using _target = spyOn(probes, "probeGhesName")
    .mockResolvedValueOnce("taken")
    .mockResolvedValue("available");
  getDb().run(
    "UPDATE profile_source_inventory_projects SET payload=json_set(payload,'$.visibility','private')",
  );
  const collect = mock(async () => []);
  const reset = __setBatchRouteDependenciesForTests({
    targetAdministrationError: targetCheck,
    collectGitLabDryRunIdentities: collect,
  });
  const executor = getRegisteredMigrationExecutor({ ...request, targetPlatform: "ghes" });
  using run = spyOn(executor, "run").mockImplementation(async ({ id }) => ({
    ...getMigration(id!)!,
    state: "succeeded",
  }));
  try {
    const result = await (
      await dryRun(event({ ...request, groupRepositories: false }, "admin", "admin"))
    ).json();
    expect(result.repositories.map((row: { status: string }) => row.status)).toEqual([
      "blocked",
      "ready",
    ]);
    expect(collect).toHaveBeenCalledTimes(1);
    expect(
      (
        await start(
          event(
            {
              resultId: result.id,
              selectionKey: result.selectionKey,
              migrate: "ready",
            },
            "admin",
            "admin",
          ),
        )
      ).status,
    ).toBe(201);
    expect(getDb().query("SELECT count(*) AS n FROM migrations").get()).toEqual({ n: 1 });
    await Bun.sleep(0);
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    reset();
  }
});

test.each([false, true])(
  "dry run isolates a failed export only after confirmed cleanup (%s)",
  async (cleanupUnconfirmed) => {
    assignedProjects();
    using _lookup = emptyDirectory();
    using _source = spyOn(probes, "probeSourceRepository").mockResolvedValue("readable");
    using _target = spyOn(probes, "probeGhesName").mockResolvedValue("available");
    getDb().run(
      "UPDATE profile_source_inventory_projects SET payload=json_set(payload,'$.visibility','private')",
    );
    const collect = mock(async () => []).mockRejectedValueOnce(
      cleanupUnconfirmed ? new DryRunExportCleanupError() : new Error("Fixture export failed"),
    );
    const reset = __setBatchRouteDependenciesForTests({
      targetAdministrationError: targetCheck,
      collectGitLabDryRunIdentities: collect,
    });
    try {
      const result = await dryRun(
        event({ ...request, groupRepositories: false }, "admin", "admin"),
      );
      if (cleanupUnconfirmed) {
        expect(result.status).toBe(403);
        expect(collect).toHaveBeenCalledTimes(1);
      } else {
        expect(result.status).toBe(200);
        const { repositories } = await result.json();
        expect(repositories.map((row: { status: string }) => row.status)).toEqual([
          "unavailable",
          "ready",
        ]);
        expect(collect).toHaveBeenCalledTimes(2);
      }
    } finally {
      reset();
    }
  },
);

test("allows a team-free archive-only operator decision and rechecks the source at launch", async () => {
  const projects = assignedProjects();
  configureOperatorJobPolicy();
  using _directory = reviewDirectory();
  using _source = spyOn(probes, "probeSourceRepository").mockResolvedValue("readable");
  using _target = spyOn(probes, "probeGhesName").mockResolvedValue("available");
  using active = spyOn(
    getServerSourceProviderAdapter("gitlab"),
    "activeArchivePerson",
  ).mockResolvedValue(true);
  getDb().run(
    "UPDATE profile_source_inventory_projects SET payload=json_set(payload,'$.visibility','private')",
  );
  const commenter = mappingKey(request.sourceApiUrl, "archive-commenter");
  const reset = __setBatchRouteDependenciesForTests({
    targetAdministrationError: targetCheck,
    collectGitLabDryRunIdentities: async () => [{ kind: "user", key: commenter }],
  });
  const executor = getRegisteredMigrationExecutor({ ...request, targetPlatform: "ghes" });
  using run = spyOn(executor, "run").mockImplementation(async ({ id }) => ({
    ...getMigration(id!)!,
    state: "succeeded",
  }));
  try {
    const { id: resultId } = await (await dryRun(event({ projects }, "operator"))).json();
    const opened = await preview(event({ resultId, review: true }, "operator"));
    expect(opened.status).toBe(200);
    const { reviewId, people } = await opened.json();
    expect(people).toMatchObject([{ sourceIdentity: commenter, editable: true }]);
    const review = { resultId, reviewId };
    const change = { ...review, person: { ...person, sourceIdentity: commenter } };
    expect((await preview(event(change, "operator", "other"))).status).toBe(403);
    expect(active).not.toHaveBeenCalled();
    active.mockResolvedValueOnce(false);
    expect((await preview(event(change, "operator"))).status).toBe(403);
    expect((await preview(event(change, "operator"))).status).toBe(200);
    const { result } = await (await preview(event(review, "operator"))).json();
    expect(result.repositories.every((row: { status: string }) => row.status === "ready")).toBe(
      true,
    );
    const launch = () =>
      start(event({ ...review, migrate: "all", selectionKey: result.selectionKey }, "operator"));
    active.mockResolvedValueOnce(false);
    expect((await launch()).status).toBe(403);
    expect(run).not.toHaveBeenCalled();
    expect((await launch()).status).toBe(201);
    await Bun.sleep(0);
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    reset();
  }
});

test.each(["admin", "operator"] as const)(
  "launch keeps reviewed archive import groups separate for %s after excluding the middle group",
  async (role) => {
    assignedProjects();
    configureOperatorJobPolicy();
    using _lookup = emptyDirectory();
    using _source = spyOn(probes, "probeSourceRepository").mockResolvedValue("readable");
    using _target = spyOn(probes, "probeGhesName").mockImplementation(
      async (_client, _org, repo) => (repo === "middle" ? "taken" : "available"),
    );
    const items = ["a/first", "b/middle", "c/last"].map((path) => `acme/${path}`);
    const projects = items.map((path, i) => {
      const namespace = path.slice(0, path.lastIndexOf("/"));
      const runId = `reviewed-pack-${i}`;
      evidence(runId, path, "left");
      getDb().run("UPDATE profile_source_inventory_projects SET payload=? WHERE run_id=?", [
        JSON.stringify({
          repositorySizeBytes: { kind: "exact", value: i === 1 ? 13_000_000_000 : 8_000_000_000 },
          visibility: "private",
        }),
        runId,
      ]);
      const grantForNamespace = () =>
        listGrants("operator").find((row) => row.namespace === namespace);
      if (!grantForNamespace())
        assignGrant("admin", "operator", {
          sourceProvider: "gitlab",
          sourceApiUrl: request.sourceApiUrl,
          namespace,
          targetOrg: "dest",
          targetProfileId: "enterprise",
          canMigrate: true,
        });
      return { grantId: grantForNamespace()!.id, repos: [path.split("/").at(-1)!] };
    });
    const collect = mock(async () => []);
    const reset = __setBatchRouteDependenciesForTests({
      targetAdministrationError: targetCheck,
      collectGitLabDryRunIdentities: collect,
    });
    const executor = getRegisteredMigrationExecutor({ ...request, targetPlatform: "ghes" });
    using _run = spyOn(executor, "run").mockImplementation(async ({ id }) => ({
      ...getMigration(id!)!,
      state: "succeeded",
    }));
    const previous = setGroupedMemberPolicy(() => true);
    try {
      const input = role === "admin" ? { ...request, repos: items } : { projects };
      const dry = await dryRun(event(input, role, role));
      expect(dry.status).toBe(200);
      const { id: resultId, selectionKey } = await dry.json();
      expect(collect).toHaveBeenCalledTimes(2);
      expect(
        (await start(event({ resultId, selectionKey, migrate: "ready" }, role, role))).status,
      ).toBe(201);
      expect(
        getDb()
          .query(
            "SELECT source_repo,import_number FROM migration_batch_items ORDER BY import_number",
          )
          .all(),
      ).toEqual([
        { source_repo: "first", import_number: 1 },
        { source_repo: "last", import_number: 2 },
      ]);
      await Bun.sleep(0);
    } finally {
      setGroupedMemberPolicy(previous);
      reset();
    }
  },
);
