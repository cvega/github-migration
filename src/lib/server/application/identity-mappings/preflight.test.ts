// The GHES name preflight, for every edition that reaches GHES. Each edition's
// real collector reads a canned copy of its API, the GHES directory is an
// in-process fixture, and decisions land in a real in-memory store. Nothing
// reaches a provider or an appliance.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { IdentityPreflight } from "$lib/migrate/ghes-evidence";
import { listAuditEvents } from "$lib/server/core/auth/audit";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { setSameDirectory } from "$lib/server/migrate/database/identity-groups";
import { listIdentityMappings } from "$lib/server/migrate/database/identity-mappings";
import { GhesUserExportError } from "$lib/server/migrate/ghes/user-export";
import { sourceIdentityRef } from "$lib/server/migrate/source-identity";
import { DOMAIN_STORES } from "$lib/server/schemas";
import { __setIdentityPreflightDependenciesForTests, runIdentityPreflight } from "./preflight";
import { approveIdentityGroup, decideIdentity } from "./preflight-decisions";
import {
  BLANK_EMAILS,
  EDITION_ENV_KEYS,
  EDITION_FIXTURES,
  type EditionFixture,
  type SourcePerson,
} from "./preflight-editions.fixture";

const GHES_API = "https://ghes.example/api/v3";
const admin = { authEnabled: true, user: { id: "u1", username: "casey" } } as App.Locals;
const saved = new Map(EDITION_ENV_KEYS.map((key) => [key, process.env[key]]));
let restore: (() => void) | undefined;
let logged: ReturnType<typeof spyOn<Console, "error">>;

beforeEach(() => {
  logged = spyOn(console, "error").mockImplementation(() => {});
  initStore(":memory:", [...DOMAIN_STORES]);
  // The signed-in administrator whose name each approval records.
  getDb().run(`INSERT INTO app_users (id, username, password_hash, role, created_at, updated_at)
    VALUES ('u1', 'casey', 'inert', 'admin', '2026-01-01', '2026-01-01')`);
  for (const key of EDITION_ENV_KEYS) delete process.env[key];
});
afterEach(() => {
  logged.mockRestore();
  restore?.();
  restore = undefined;
  closeStore();
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const person = (login: string, extra: Partial<SourcePerson> = {}): SourcePerson => ({
  login,
  email: `${login}@corp.example`,
  active: true,
  bot: false,
  ...extra,
});
const PEOPLE = [
  person("jsmith"),
  person("alee", { active: false }),
  person("mlopez", { email: "m.lopez@corp.example" }),
  person("newhire"),
];

interface Setup {
  people?: SourcePerson[];
  groups?: string[];
  teams?: string[];
  /** Logins that exist on GHES, by fixture login; everyone but `newhire` unless given. */
  onGhes?: string[];
  /** The email GHES holds for a fixture login, or null for none; the source's own unless given. */
  ghesEmail?: Record<string, string | null>;
  /** Runs while the check reads a user's evidence, as another administrator's request would. */
  whileReading?: () => void;
}

/** Makes `edition` the configured source and serves it and the GHES directory in-process. */
function serve(edition: EditionFixture, setup: Setup = {}) {
  Object.assign(process.env, edition.env);
  const people = setup.people ?? PEOPLE;
  const { collector, requests } = edition.collector(people, setup.groups ?? ["release_managers"]);
  const onGhes = setup.onGhes ?? ["jsmith", "alee", "mlopez"];
  const ghesEmail = (candidate: SourcePerson) => {
    const given = setup.ghesEmail?.[candidate.login];
    if (given !== undefined) return given;
    // mlopez has another address on GHES, so the two sides disagree.
    if (candidate.login === "mlopez") return "mlopez@contractor.example";
    return candidate.email ?? `${candidate.login}@corp.example`;
  };
  restore = __setIdentityPreflightDependenciesForTests({
    collector: () => ({
      list: (repository, signal) => collector.list(repository, signal),
      complete: (user, signal) => {
        setup.whileReading?.();
        return collector.complete(user, signal);
      },
    }),
    readDirectory: async () => ({
      users: people
        .filter((candidate) => onGhes.includes(candidate.login))
        .map((candidate) => ({ login: edition.login(candidate), email: ghesEmail(candidate) })),
      teams: setup.teams ?? ["release_managers"],
    }),
  });
  return { requests };
}

function request(edition: EditionFixture, overrides: Record<string, unknown> = {}) {
  return {
    sourceProvider: edition.provider,
    targetProfileId: "ghes",
    targetOrg: "target",
    repos: [edition.repository],
    ...overrides,
  };
}

async function check(edition: EditionFixture, overrides: Record<string, unknown> = {}) {
  const { data, init } = await runIdentityPreflight(admin, request(edition, overrides));
  if ("error" in data) throw new Error(`preflight refused: ${data.error} (${init?.status})`);
  return data;
}

function summary(preflight: IdentityPreflight) {
  return preflight.groups.map(({ group, approvedBy, identities }) => ({
    group,
    approvedBy,
    names: identities.map(({ sourceLabel, decision }) => [sourceLabel, decision?.target ?? null]),
  }));
}

const DATA_CENTER = EDITION_FIXTURES.find((edition) => edition.name === "Bitbucket Data Center");
if (!DATA_CENTER) throw new Error("Missing Data Center fixture");
const bbdc: EditionFixture = DATA_CENTER;

describe.each(EDITION_FIXTURES)("$name preflight", (edition) => {
  const cloud = edition.name === "Bitbucket Cloud";

  test("groups each name that already exists on GHES and records it as pending", async () => {
    serve(edition);
    const preflight = await check(edition);
    expect(preflight).toMatchObject({
      targetProfileId: "ghes",
      host: "ghes.example",
      organization: "target",
      complete: true,
      sameDirectory: { enabled: false, revision: 0 },
    });
    const groups = Object.fromEntries(
      preflight.groups.map(({ group, identities }) => [group, identities.length]),
    );
    // Cloud reports no email and names people by UUID, so nothing can be proposed for them.
    expect(groups).toEqual(
      cloud
        ? { "needs-review": 3 }
        : { deactivated: 1, "same-email": 1, "needs-review": 1, teams: 1 },
    );
    // Someone who is not on GHES is no conflict, and nothing is decided by the check.
    const stored = listIdentityMappings(GHES_API, "target");
    expect(stored).toHaveLength(cloud ? 3 : 4);
    expect(stored.every((row) => row.status === "unmapped" && row.targetLogin === null)).toBe(true);
    expect(stored.map((row) => row.sourceIdentity)).toContain(edition.userKey(PEOPLE[0]!));
    expect(preflight.repositories).toEqual([
      { source: edition.repository, refs: expect.arrayContaining([]) },
    ]);
    expect(preflight.repositories[0]?.refs).toHaveLength(stored.length);
  });

  test("a standing same-directory approval maps nobody whose email either side does not report", async () => {
    setSameDirectory(GHES_API, true, "casey");
    serve(edition, { people: [person("mlopez")], groups: [] });
    const first = await check(edition);
    const approved = approveIdentityGroup(admin, {
      targetProfileId: "ghes",
      targetOrg: "target",
      group: "same-directory",
      sameDirectoryRevision: first.sameDirectory.revision,
    });
    expect(approved.data).toMatchObject({ approvedBy: "casey" });

    // A later batch: active people with an account of the same login on GHES. One has no
    // email in the source, one has none on GHES, and one has a different email on each side.
    restore?.();
    const people = [
      person("mlopez"),
      person("nosource", { email: undefined }),
      person("noghes"),
      person("pkumar"),
    ];
    serve(edition, {
      people,
      onGhes: people.map(({ login }) => login),
      ghesEmail: { noghes: null, pkumar: "pkumar@contractor.example" },
      groups: [],
    });
    const later = await check(edition);
    const grouped = Object.fromEntries(
      later.groups.flatMap(({ group, identities }) =>
        identities.map((identity) => [identity.ref, [group, identity.decision?.target]]),
      ),
    );
    // A Cloud person's label is only the host, so each row is found by its ref.
    const label = (login: string) =>
      sourceIdentityRef(`ghe-migrator:${edition.provider}`, edition.userKey(person(login)));
    // Cloud reports no email at all, so the standing approval maps none of its people.
    const mapped = (login: string) =>
      cloud ? ["needs-review", undefined] : ["same-directory", login];
    expect(grouped).toEqual({
      [label("mlopez")]: mapped("mlopez"),
      [label("pkumar")]: mapped("pkumar"),
      [label("nosource")]: ["needs-review", undefined],
      [label("noghes")]: ["needs-review", undefined],
    });
    const stored = new Map(
      listIdentityMappings(GHES_API, "target").map((row) => [row.sourceIdentity, row]),
    );
    for (const login of ["nosource", "noghes"])
      expect(stored.get(edition.userKey(person(login)))).toMatchObject({
        status: "unmapped",
        targetLogin: null,
        proposedLogin: null,
        approvedBy: null,
        evidenceGroup: "needs-review",
      });
    expect(listIdentityMappings(GHES_API, "target").filter((row) => row.targetLogin)).toHaveLength(
      cloud ? 0 : 2,
    );
  });

  test("standing same-email and same-directory approvals map nobody with a blank email on either side", async () => {
    setSameDirectory(GHES_API, true, "casey");
    serve(edition, { people: [person("jsmith"), person("mlopez")], groups: [] });
    const first = await check(edition);
    for (const group of ["same-email", "same-directory"]) {
      const approved = approveIdentityGroup(admin, {
        targetProfileId: "ghes",
        targetOrg: "target",
        group,
        sameDirectoryRevision: first.sameDirectory.revision,
      });
      expect(approved.data).toMatchObject({ group, approvedBy: "casey" });
    }

    // Later batches: active people with an account of the same login on GHES. For every
    // blank value, one has it in the source, one on GHES, and one has the same blank on both.
    const blanks = BLANK_EMAILS.flatMap((blank, index) => [
      { who: person(`src${index}`, { email: blank }), ghes: `src${index}@corp.example` },
      { who: person(`ghes${index}`), ghes: blank },
      { who: person(`both${index}`, { email: blank }), ghes: blank },
    ]);
    // One batch stays within a single page of each fixture API.
    const BATCH = 24;
    for (let start = 0; start < blanks.length; start += BATCH) {
      const batch = blanks.slice(start, start + BATCH);
      restore?.();
      const people = [...batch.map(({ who }) => who), person("tchen"), person("pkumar")];
      serve(edition, {
        people,
        onGhes: people.map(({ login }) => login),
        ghesEmail: {
          ...Object.fromEntries(batch.map(({ who, ghes }) => [who.login, ghes])),
          pkumar: "pkumar@contractor.example",
        },
        groups: [],
      });
      const later = await check(edition);
      expect(later.sameDirectory).toEqual(first.sameDirectory);
      const review = later.groups.find(({ group }) => group === "needs-review");
      const pending = new Set(review?.identities.map(({ ref }) => ref));
      for (const { who } of batch)
        expect(pending).toContain(
          sourceIdentityRef(`ghe-migrator:${edition.provider}`, edition.userKey(who)),
        );
    }
    const stored = new Map(
      listIdentityMappings(GHES_API, "target").map((row) => [row.sourceIdentity, row]),
    );
    // Each person is still recorded under the exact source key, undecided and with no proposal.
    for (const { who } of blanks)
      expect([who.login, stored.get(edition.userKey(who))]).toEqual([
        who.login,
        expect.objectContaining({
          status: "unmapped",
          targetLogin: null,
          proposedLogin: null,
          approvedBy: null,
          evidenceGroup: "needs-review",
        }),
      ]);
    // The approvals still stand for the people both sides report a readable email for.
    // Cloud reports no email at all, so they map none of its people.
    const mapped = [...stored.values()].filter((row) => row.targetLogin !== null);
    expect(
      mapped.map((row) => [row.targetLogin, row.evidenceGroup, row.approvedBy]).sort(),
    ).toEqual(
      cloud
        ? []
        : [
            ["jsmith", "same-email", "casey"],
            ["mlopez", "same-directory", "casey"],
            ["pkumar", "same-directory", "casey"],
            ["tchen", "same-email", "casey"],
          ],
    );
  });

  test("returns safe names and opaque refs, never a source key or a credential", async () => {
    serve(edition);
    const preflight = await check(edition);
    const body = JSON.stringify(preflight);
    for (const row of listIdentityMappings(GHES_API, "target")) {
      expect(body).not.toContain(row.sourceIdentity);
      expect(body).toContain(sourceIdentityRef(row.sourceKind, row.sourceIdentity));
    }
    for (const [key, value] of Object.entries(edition.env))
      if (/PAT|PASSWORD|TOKEN$|PRIVATE_KEY/.test(key)) expect(body).not.toContain(value);
  });

  test("records an audit event with counts and no names", async () => {
    serve(edition);
    await check(edition);
    const [event] = listAuditEvents();
    expect(event).toMatchObject({
      action: "migration.identity_preflight_run",
      resourceId: "target",
      actorUsername: "casey",
    });
    expect(JSON.stringify(event)).not.toMatch(/jsmith|alee|mlopez/);
  });

  test("a failed source read fails the check, records nothing and names no provider detail", async () => {
    serve(edition);
    restore?.();
    restore = __setIdentityPreflightDependenciesForTests({
      collector: () => ({
        list: () => Promise.reject(new Error("provider detail with inert-marker")),
        complete: (user) => Promise.resolve(user),
      }),
      readDirectory: async () => ({ users: [], teams: [] }),
    });
    const { data, init } = await runIdentityPreflight(admin, request(edition));
    expect(init?.status).toBe(502);
    expect(data).toEqual({ error: "Could not compare source names with GHES." });
    // The log names the failure by kind only, never the provider's own text.
    expect(logged.mock.calls).toEqual([["[identity-preflight]", "Name check failed"]]);
    expect(listIdentityMappings(GHES_API, "target")).toEqual([]);
    expect(listAuditEvents()).toEqual([]);
  });
});

describe("approved groups", () => {
  test("a new member of an approved group inherits its decision, naming who approved the group", async () => {
    serve(bbdc, { people: [person("jsmith")] });
    const first = await check(bbdc);
    expect(summary(first)).toEqual([
      { group: "same-email", approvedBy: null, names: [["jsmith", null]] },
      { group: "teams", approvedBy: null, names: [["PROF01 / release_managers", null]] },
    ]);
    approveIdentityGroup(admin, {
      targetProfileId: "ghes",
      targetOrg: "target",
      group: "same-email",
    });

    // A later batch brings another person the same evidence puts in that group.
    restore?.();
    serve(bbdc, { people: [person("jsmith"), person("pkumar")], onGhes: ["jsmith", "pkumar"] });
    const later = await check(bbdc);
    expect(summary(later)).toEqual([
      {
        group: "same-email",
        approvedBy: "casey",
        names: [
          ["jsmith", "jsmith"],
          ["pkumar", "pkumar"],
        ],
      },
      { group: "teams", approvedBy: null, names: [["PROF01 / release_managers", null]] },
    ]);
    expect(later.groups[0]?.identities[1]?.decision).toEqual({
      decision: "map",
      target: "pkumar",
      approvedBy: "casey",
    });
  });

  test("an override stays: later evidence neither regroups nor redecides it", async () => {
    serve(bbdc, { people: [person("jsmith")] });
    const [group] = (await check(bbdc)).groups;
    const jsmith = group?.identities[0];
    decideIdentity(admin, {
      targetProfileId: "ghes",
      targetOrg: "target",
      sourceKind: jsmith?.sourceKind,
      sourceRef: jsmith?.ref,
      decision: "separate",
      targetLogin: "jsmith-contractor",
    });
    approveIdentityGroup(admin, {
      targetProfileId: "ghes",
      targetOrg: "target",
      group: "same-email",
    });
    const later = await check(bbdc);
    expect(summary(later)[0]).toEqual({
      group: "same-email",
      approvedBy: "casey",
      names: [["jsmith", "jsmith-contractor"]],
    });
  });

  test("same directory proposes a map only after an administrator turns it on", async () => {
    serve(bbdc, { people: [person("mlopez")], groups: [] });
    expect(summary(await check(bbdc))).toEqual([
      { group: "needs-review", approvedBy: null, names: [["mlopez", null]] },
    ]);
    setSameDirectory(GHES_API, true, "casey");
    const later = await check(bbdc);
    expect(summary(later)).toEqual([
      { group: "same-directory", approvedBy: null, names: [["mlopez", null]] },
    ]);
    expect(later.groups[0]?.identities[0]?.proposedTarget).toBe("mlopez");
  });

  test("a statement turned off while the check reads is the one the check groups and records by", async () => {
    setSameDirectory(GHES_API, true, "casey");
    serve(bbdc, { people: [person("mlopez")], groups: [] });
    const first = await check(bbdc);
    approveIdentityGroup(admin, {
      targetProfileId: "ghes",
      targetOrg: "target",
      group: "same-directory",
      sameDirectoryRevision: first.sameDirectory.revision,
    });

    restore?.();
    const people = [person("mlopez"), person("pkumar")];
    serve(bbdc, {
      people,
      onGhes: ["mlopez", "pkumar"],
      ghesEmail: { pkumar: "pkumar@contractor.example" },
      groups: [],
      // Another administrator turns the statement off after the check began.
      whileReading: () => setSameDirectory(GHES_API, false, "robin"),
    });
    const later = await check(bbdc);
    expect(later.sameDirectory).toEqual({ enabled: false, revision: 2 });
    expect(summary(later)).toEqual([
      // Decided under the earlier approval, so it stays where it was decided.
      { group: "same-directory", approvedBy: null, names: [["mlopez", "mlopez"]] },
      { group: "needs-review", approvedBy: null, names: [["pkumar", null]] },
    ]);
    expect(
      listIdentityMappings(GHES_API, "target").find((row) => row.sourceIdentity.endsWith("pkumar")),
    ).toMatchObject({ status: "unmapped", evidenceGroup: "needs-review", proposedLogin: null });
    // The open review's approval is no longer for the statement in force.
    const stale = approveIdentityGroup(admin, {
      targetProfileId: "ghes",
      targetOrg: "target",
      group: "same-directory",
      sameDirectoryRevision: first.sameDirectory.revision,
    });
    expect(stale.init?.status).toBe(409);
  });

  test("a statement turned on while the check reads proposes a map that still waits for approval", async () => {
    serve(bbdc, {
      people: [person("mlopez")],
      groups: [],
      whileReading: () => setSameDirectory(GHES_API, true, "robin"),
    });
    const preflight = await check(bbdc);
    expect(preflight.sameDirectory).toEqual({ enabled: true, revision: 1 });
    expect(summary(preflight)).toEqual([
      { group: "same-directory", approvedBy: null, names: [["mlopez", null]] },
    ]);
  });

  test("a keep-separate login that is taken on GHES is not proposed", async () => {
    serve(bbdc, {
      people: [person("alee", { active: false }), person("alee-bitbucket")],
      onGhes: ["alee", "alee-bitbucket"],
      groups: [],
    });
    const preflight = await check(bbdc);
    const alee = preflight.groups.flatMap((group) =>
      group.identities.filter((identity) => identity.sourceLabel === "alee").map(() => group.group),
    );
    expect(alee).toEqual(["needs-review"]);
  });

  test("a reserved login is a conflict even when nobody holds it on GHES", async () => {
    serve(bbdc, { people: [person("admin")], onGhes: [], groups: [] });
    const preflight = await check(bbdc);
    expect(preflight.groups).toMatchObject([
      {
        group: "service-reserved",
        identities: [
          {
            sourceLabel: "admin",
            existing: null,
            reservedLogin: true,
            proposedTarget: "admin-bitbucket",
            evidence: [
              "Reserved login on GitHub",
              "admin@corp.example against no email on ghes.example",
            ],
          },
        ],
      },
    ]);
  });
});

describe("what a preflight may reach", () => {
  test("lists each repository once and reads evidence only for names that conflict", async () => {
    const gitlab = EDITION_FIXTURES[0]!;
    const { requests } = serve(gitlab);
    await check(gitlab, { repos: [gitlab.repository, gitlab.repository] });
    expect(requests.filter((path) => path.endsWith("/members/all"))).toHaveLength(1);
    // Three of the four members exist on GHES; the fourth costs no request.
    expect(requests.filter((path) => path.includes("/users/"))).toHaveLength(3);
  });

  test.each([
    [
      "a GHEC target",
      { targetProfileId: "ghec" },
      "Choose a configured GHES target and organization.",
    ],
    [
      "an organization that is not configured",
      { targetOrg: "elsewhere" },
      "Choose a configured GHES target and organization.",
    ],
    [
      "a repository outside the configured project",
      { repos: ["OTHER/project"] },
      /PROF01|scope|configured/i,
    ],
    ["a GitHub source", { sourceProvider: "github", repos: ["acme/widget"] }, /./],
    [
      "no repositories",
      { repos: undefined, items: [{ sourceRepo: "PROF01/project", targetRepo: "project" }] },
      "repos must contain at least one org/repo entry",
    ],
    ["an invalid body", { repos: "PROF01/project" }, /./],
  ])("refuses %s before reading anything", async (_name, overrides, message) => {
    const { requests } = serve(bbdc);
    process.env.GH_TARGET_ORG = "cloud-org";
    try {
      const { data, init } = await runIdentityPreflight(admin, request(bbdc, overrides));
      expect(init?.status).toBe(400);
      expect("error" in data ? data.error : "").toMatch(message);
    } finally {
      delete process.env.GH_TARGET_ORG;
    }
    expect(requests).toEqual([]);
    expect(listIdentityMappings(GHES_API, "target")).toEqual([]);
  });

  test("an unreadable GHES export fails the check by its own safe message", async () => {
    serve(bbdc);
    restore?.();
    restore = __setIdentityPreflightDependenciesForTests({
      collector: () => bbdc.collector(PEOPLE).collector,
      readDirectory: () =>
        Promise.reject(new GhesUserExportError("GHES user export listed no users")),
    });
    const { data, init } = await runIdentityPreflight(admin, request(bbdc));
    expect(init?.status).toBe(502);
    expect(data).toEqual({ error: "GHES user export listed no users" });
  });

  test("an incomplete source listing is reported, not hidden", async () => {
    serve(bbdc);
    restore?.();
    restore = __setIdentityPreflightDependenciesForTests({
      collector: () => ({
        list: async () => ({ users: [], groups: [], complete: false }),
        complete: async (user) => user,
      }),
      readDirectory: async () => ({ users: [{ login: "jsmith", email: null }], teams: [] }),
    });
    expect(await check(bbdc)).toMatchObject({ groups: [], complete: false });
  });
});
