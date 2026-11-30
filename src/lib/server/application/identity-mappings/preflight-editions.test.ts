// Evidence by provider edition. Each edition's real collector reads a canned
// copy of that edition's API, and the conflicts it finds are grouped by the
// real rules. The contract under test: a person with missing evidence is never
// in a mapped group, for every edition and every field that edition declares.
import { describe, expect, test } from "bun:test";
import type { EvidenceGroup } from "$lib/migrate/ghes-evidence";
import { bitbucketGroupIdentity, bitbucketUserIdentity } from "$lib/server/migrate/identity-input";
import { matchSourceEdition } from "$lib/source/editions";
import {
  type ConflictInputs,
  type FoundConflict,
  groupConflicts,
  readConflictingUsers,
} from "./preflight-conflicts";
import {
  BLANK_EMAILS,
  EDITION_ENV_KEYS,
  EDITION_FIXTURES,
  type EditionFixture,
  type SourcePerson,
} from "./preflight-editions.fixture";

const MAPPED: EvidenceGroup[] = ["same-email", "same-directory"];
const jsmith: SourcePerson = {
  login: "jsmith",
  email: "j.smith@corp.example",
  active: true,
  bot: false,
};

/** Cloud reads its workspace credential from configuration; nothing connects. */
async function withEnv<T>(edition: EditionFixture, run: () => Promise<T>): Promise<T> {
  const saved = new Map(EDITION_ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of EDITION_ENV_KEYS) delete process.env[key];
  Object.assign(process.env, edition.env);
  try {
    return await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

interface Scenario {
  people: SourcePerson[];
  groups?: string[];
  teams?: string[];
  sameDirectory?: boolean;
  /** The email GHES holds for each person; the source email unless given. */
  ghesEmail?: string | null;
}

function conflictsOf(edition: EditionFixture, scenario: Scenario): Promise<FoundConflict[]> {
  return withEnv(edition, async () => {
    const { collector } = edition.collector(scenario.people, scenario.groups);
    const listed = await collector.list(edition.repository);
    const ghesEmail = scenario.ghesEmail === undefined ? jsmith.email : scenario.ghesEmail;
    const inputs: ConflictInputs = {
      userKind: `ghe-migrator:${edition.provider}`,
      names: { edition: edition.name, family: "Source", host: "ghes.example" },
      identities: new Map([[edition.repository, listed]]),
      directory: {
        users: scenario.people.map((person) => ({
          login: edition.login(person),
          email: ghesEmail ?? null,
        })),
        teams: scenario.teams ?? [],
      },
      collector,
      signal: new AbortController().signal,
    };
    const users = await readConflictingUsers(inputs);
    return groupConflicts(inputs, users, scenario.sameDirectory ?? false);
  });
}

function declared(edition: EditionFixture) {
  const fields = matchSourceEdition(edition.provider, edition.sourceApiUrl)?.identityEvidence;
  if (!fields) throw new Error(`${edition.name} declares no identity evidence`);
  return fields;
}

describe.each(EDITION_FIXTURES)("$name evidence", (edition) => {
  test("declares its edition name and which fields its API can report", () => {
    const fields = declared(edition);
    expect(fields.name).toBe(edition.name);
    // Bitbucket Cloud never returns another account's email; every other field is reported.
    expect(fields).toMatchObject({
      email: edition.name !== "Bitbucket Cloud",
      active: true,
      bot: true,
    });
  });

  test("reports each declared field and keys the user by the exact archive URL", async () => {
    const [conflict] = await conflictsOf(edition, { people: [jsmith] });
    expect(conflict).toMatchObject({
      kind: "user",
      sourceKind: `ghe-migrator:${edition.provider}`,
      sourceIdentity: edition.userKey(jsmith),
      repositories: [edition.repository],
      existing: edition.login(jsmith),
    });
    const fields = declared(edition);
    expect(conflict?.group).toBe(fields.email ? "same-email" : "needs-review");
    expect(conflict?.evidence).toEqual([
      fields.email
        ? "j.smith@corp.example against j.smith@corp.example"
        : `No email in ${edition.name}`,
    ]);
  });

  test.each([
    ["email", { email: undefined }, `No email in ${edition.name}`],
    ["active state", { active: undefined }, `Active state not reported by ${edition.name}`],
    ["bot flag", { bot: undefined }, `Account type not reported by ${edition.name}`],
  ] as const)("a person with no %s is never in a mapped group", async (_field, missing, line) => {
    for (const sameDirectory of [false, true]) {
      const person = { ...jsmith, ...missing };
      const [conflict] = await conflictsOf(edition, { people: [person], sameDirectory });
      expect(conflict?.evidence).toContain(line);
      expect(MAPPED).not.toContain(conflict?.group ?? "teams");
      expect(conflict?.proposedLogin).toBeNull();
    }
  });

  test("a person whose GHES account has no email is never in a mapped group", async () => {
    for (const sameDirectory of [false, true]) {
      const [conflict] = await conflictsOf(edition, {
        people: [jsmith],
        sameDirectory,
        ghesEmail: null,
      });
      expect(conflict?.evidence.at(-1)).toBe(
        declared(edition).email
          ? "j.smith@corp.example against no email on ghes.example"
          : `No email in ${edition.name}`,
      );
      expect(conflict).toMatchObject({ group: "needs-review", proposedLogin: null });
    }
  });

  test.each(BLANK_EMAILS)(
    "a person whose source email is the blank %j is never in a mapped group",
    async (blank) => {
      // Against the same address, another address, and the same blank on GHES.
      for (const ghesEmail of [jsmith.email, "jsmith@contractor.example", blank])
        for (const sameDirectory of [false, true]) {
          const person = { ...jsmith, email: blank };
          const [conflict] = await conflictsOf(edition, {
            people: [person],
            sameDirectory,
            ghesEmail,
          });
          expect(conflict?.evidence).toEqual([`No email in ${edition.name}`]);
          expect(conflict).toMatchObject({
            sourceIdentity: edition.userKey(person),
            existing: edition.login(person),
            group: "needs-review",
            proposedLogin: null,
          });
        }
    },
  );

  test.each(BLANK_EMAILS)(
    "a person whose GHES email is the blank %j is never in a mapped group",
    async (blank) => {
      for (const sameDirectory of [false, true]) {
        const [conflict] = await conflictsOf(edition, {
          people: [jsmith],
          sameDirectory,
          ghesEmail: blank,
        });
        expect(conflict?.evidence).toEqual([
          declared(edition).email
            ? "j.smith@corp.example against no email on ghes.example"
            : `No email in ${edition.name}`,
        ]);
        expect(conflict).toMatchObject({
          sourceIdentity: edition.userKey(jsmith),
          existing: edition.login(jsmith),
          group: "needs-review",
          proposedLogin: null,
        });
      }
    },
  );

  test("same directory maps a person only when both sides report an email", async () => {
    const [conflict] = await conflictsOf(edition, {
      people: [jsmith],
      sameDirectory: true,
      ghesEmail: "jsmith@contractor.example",
    });
    // Bitbucket Cloud reports no email, so none of its people is ever proposed a map.
    expect(conflict).toMatchObject(
      declared(edition).email
        ? { group: "same-directory", proposedLogin: "jsmith" }
        : { group: "needs-review", proposedLogin: null },
    );
  });

  test("a person with no evidence at all needs review, with nothing proposed", async () => {
    const [conflict] = await conflictsOf(edition, {
      people: [{ login: "jsmith" }],
      sameDirectory: true,
      ghesEmail: null,
    });
    expect(conflict).toMatchObject({ group: "needs-review", proposedLogin: null });
  });

  test("a deactivated account and a bot are proposed keep separate only with a free login", async () => {
    const conflicts = await conflictsOf(edition, {
      people: [
        { ...jsmith, login: "alee", active: false },
        { ...jsmith, login: "buildbot", bot: true },
      ],
    });
    // A Cloud account is named by UUID, so no `<login>-<source>` login can be suggested.
    const suggests = edition.name !== "Bitbucket Cloud";
    const source = edition.provider === "gitlab" ? "gitlab" : "bitbucket";
    expect(conflicts.map(({ group, proposedLogin }) => ({ group, proposedLogin }))).toEqual(
      suggests
        ? [
            { group: "deactivated", proposedLogin: `alee-${source}` },
            { group: "service-reserved", proposedLogin: `buildbot-${source}` },
          ]
        : [
            { group: "needs-review", proposedLogin: null },
            { group: "needs-review", proposedLogin: null },
          ],
    );
  });

  test("a source group conflicts only when its slug is a team in the organization", async () => {
    const conflicts = await conflictsOf(edition, {
      people: [],
      groups: ["release_managers", "unmatched"],
      teams: ["release_managers"],
    });
    const key = edition.groupKey("release_managers");
    // The Cloud archive carries no groups, so it never has a team conflict.
    expect(conflicts).toMatchObject(
      key === null
        ? []
        : [
            {
              kind: "team",
              sourceKind: `ghe-migrator:${edition.provider}:team`,
              sourceIdentity: key,
              existing: "release_managers",
              group: "teams",
              proposedLogin: "release_managers",
            },
          ],
    );
  });
});

test("Bitbucket Data Center keys are the same URLs Mappings builds from a username or group", () => {
  const edition = EDITION_FIXTURES.find((candidate) => candidate.name === "Bitbucket Data Center");
  if (!edition) throw new Error("Missing Data Center fixture");
  expect(edition.userKey(jsmith)).toBe(bitbucketUserIdentity(edition.sourceApiUrl, "jsmith"));
  expect(edition.groupKey("release_managers")).toBe(
    bitbucketGroupIdentity(edition.sourceApiUrl, "PROF01", "release_managers"),
  );
});
