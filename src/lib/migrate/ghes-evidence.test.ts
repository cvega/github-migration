import { describe, expect, test } from "bun:test";
import type { SourceUserEvidence } from "$lib/source/identity-evidence";
import { BLANK_EMAILS as BLANK } from "$lib/source/identity-evidence.fixture";
import {
  classifyUserConflict,
  EVIDENCE_GROUPS,
  evidenceGroupRule,
  ghesTeamSlug,
  type IdentityPreflight,
  isApprovableGroup,
  isEvidenceGroup,
  type PreflightIdentity,
  preflightReadiness,
  type UserConflictFacts,
  undecidedRefs,
  userEvidenceLines,
} from "./ghes-evidence";

const person: SourceUserEvidence = {
  email: "j.smith@corp.example",
  state: { active: true },
  bot: false,
};

function facts(overrides: Partial<UserConflictFacts> = {}): UserConflictFacts {
  return {
    source: person,
    targetEmail: "j.smith@corp.example",
    reservedLogin: false,
    sameDirectory: false,
    canProposeSeparate: true,
    ...overrides,
  };
}

describe("evidence groups", () => {
  test("lists the groups in the order a conflict is tested against them", () => {
    expect(EVIDENCE_GROUPS.map((group) => evidenceGroupRule(group))).toEqual([
      {
        label: "Service and reserved accounts",
        proposal: "separate",
        proposalLabel: "Keep separate",
      },
      { label: "Deactivated in the source", proposal: "separate", proposalLabel: "Keep separate" },
      { label: "Same login and same email", proposal: "map", proposalLabel: "Map" },
      { label: "Same directory", proposal: "map", proposalLabel: "Map" },
      { label: "Needs review", proposal: null, proposalLabel: "None: decide each" },
      { label: "Teams in the organization", proposal: "map", proposalLabel: "Merge" },
    ]);
    expect(isEvidenceGroup("same-email")).toBe(true);
    expect(isEvidenceGroup("rename")).toBe(false);
  });

  test("a reserved login or a bot is kept separate before anything else is considered", () => {
    expect(classifyUserConflict(facts({ reservedLogin: true }))).toBe("service-reserved");
    expect(classifyUserConflict(facts({ source: { ...person, bot: true } }))).toBe(
      "service-reserved",
    );
    // Even deactivated and with the same email on both sides.
    const deactivatedBot = { ...person, bot: true, state: { active: false, word: "blocked" } };
    expect(classifyUserConflict(facts({ source: deactivatedBot, sameDirectory: true }))).toBe(
      "service-reserved",
    );
  });

  test("a deactivated account is kept separate even when its email matches", () => {
    const source = { ...person, state: { active: false, word: "deactivated" } };
    expect(classifyUserConflict(facts({ source, sameDirectory: true }))).toBe("deactivated");
  });

  test("the same email on both sides maps, without letter case and before same directory", () => {
    expect(classifyUserConflict(facts({ targetEmail: "J.Smith@Corp.Example" }))).toBe("same-email");
    expect(classifyUserConflict(facts({ sameDirectory: true }))).toBe("same-email");
  });

  test("same directory maps only when an administrator turned it on", () => {
    const differ = { targetEmail: "jsmith@contractor.example" };
    expect(classifyUserConflict(facts({ ...differ, sameDirectory: true }))).toBe("same-directory");
    expect(classifyUserConflict(facts(differ))).toBe("needs-review");
  });

  test("keep separate without a login to propose is reviewed", () => {
    const none = { canProposeSeparate: false };
    expect(classifyUserConflict(facts({ ...none, reservedLogin: true }))).toBe("needs-review");
    const source = { ...person, state: { active: false, word: "blocked" } };
    expect(classifyUserConflict(facts({ ...none, source }))).toBe("needs-review");
  });
});

describe("missing evidence", () => {
  // Every way a field can be missing, with everything else in favour of a map.
  const missing: [string, Partial<UserConflictFacts>][] = [
    ["no bot flag", { source: { ...person, bot: null } }],
    ["no active state", { source: { ...person, state: null } }],
    ["no source email", { source: { ...person, email: null } }],
    ["no GHES email", { targetEmail: null }],
    ["nothing at all", { source: { email: null, state: null, bot: null }, targetEmail: null }],
  ];

  test.each(missing)("%s is never proposed a same-email map", (_name, overrides) => {
    expect(classifyUserConflict(facts(overrides))).toBe("needs-review");
  });

  // Same directory states that a login is the same person; it is no evidence about one
  // account, so a standing approval of its group must never reach a person without it.
  test.each(missing)("%s is never proposed a same-directory map", (_name, overrides) => {
    expect(classifyUserConflict(facts({ ...overrides, sameDirectory: true }))).toBe("needs-review");
  });

  test("same directory maps only people both sides report an email for, when the emails differ", () => {
    const differ = { targetEmail: "jsmith@contractor.example", sameDirectory: true };
    expect(classifyUserConflict(facts(differ))).toBe("same-directory");
    expect(classifyUserConflict(facts({ ...differ, source: { ...person, email: "" } }))).toBe(
      "needs-review",
    );
    expect(classifyUserConflict(facts({ ...differ, targetEmail: "" }))).toBe("needs-review");
  });
});

describe("blank emails", () => {
  const other = "jsmith@contractor.example";
  // Each blank against a real email, the same blank, another blank, and nothing.
  const cases = BLANK.flatMap((blank) =>
    [...new Set([person.email, other, blank, " ", "", null])].map(
      (reported) => [blank, reported] as const,
    ),
  );

  test.each(cases)(
    "a blank source email %j against %j is never proposed a map",
    (blank, targetEmail) => {
      for (const sameDirectory of [false, true]) {
        const source = { ...person, email: blank };
        expect(classifyUserConflict(facts({ source, targetEmail, sameDirectory }))).toBe(
          "needs-review",
        );
      }
    },
  );

  test.each(cases)(
    "a blank GHES email %j against %j is never proposed a map",
    (blank, sourceEmail) => {
      for (const sameDirectory of [false, true]) {
        const source = { ...person, email: sourceEmail };
        expect(classifyUserConflict(facts({ source, targetEmail: blank, sameDirectory }))).toBe(
          "needs-review",
        );
      }
    },
  );

  test("no default-ignorable character is an email, matching or beside a real one", () => {
    // Every code point a renderer draws nothing for, not a sample of them.
    const mapped: string[] = [];
    for (let point = 0; point <= 0x10ffff; point++) {
      const blank = String.fromCodePoint(point);
      if (!/\p{Default_Ignorable_Code_Point}/u.test(blank)) continue;
      const pairs = [
        [blank, blank],
        [blank, person.email],
        [person.email, blank],
      ] as const;
      for (const [email, targetEmail] of pairs)
        for (const sameDirectory of [false, true]) {
          const source = { ...person, email };
          const group = classifyUserConflict(facts({ source, targetEmail, sameDirectory }));
          if (group !== "needs-review") mapped.push(`${point.toString(16)} ${group}`);
        }
    }
    expect(mapped).toEqual([]);
  });

  test("a blank email changes no earlier group: keep separate still comes first", () => {
    const blank = { email: " ", targetEmail: " " };
    const bot = { ...person, email: blank.email, bot: true };
    expect(classifyUserConflict(facts({ source: bot, targetEmail: blank.targetEmail }))).toBe(
      "service-reserved",
    );
    const blocked = { ...person, email: blank.email, state: { active: false, word: "blocked" } };
    expect(classifyUserConflict(facts({ source: blocked, targetEmail: blank.targetEmail }))).toBe(
      "deactivated",
    );
  });

  test("an email is compared exactly as reported: space around it is not trimmed away", () => {
    const padded = { ...person, email: ` ${person.email} ` };
    expect(classifyUserConflict(facts({ source: padded }))).toBe("needs-review");
    expect(classifyUserConflict(facts({ source: padded, sameDirectory: true }))).toBe(
      "same-directory",
    );
    expect(classifyUserConflict(facts({ source: padded, targetEmail: padded.email }))).toBe(
      "same-email",
    );
  });

  test("an invisible character inside an address is not removed before it is compared", () => {
    for (const mark of ["\u200b", "\u034f", "\ufe0f", "\u3164", "\u2800"]) {
      const marked = { ...person, email: `j.smith${mark}@corp.example` };
      expect(classifyUserConflict(facts({ source: marked }))).toBe("needs-review");
      expect(classifyUserConflict(facts({ source: marked, sameDirectory: true }))).toBe(
        "same-directory",
      );
      expect(classifyUserConflict(facts({ source: marked, targetEmail: marked.email }))).toBe(
        "same-email",
      );
    }
  });
});

describe("evidence lines", () => {
  const names = { edition: "Bitbucket Cloud", family: "Bitbucket", host: "ghes.example" };

  test("shows both emails, or names the side that has none", () => {
    expect(userEvidenceLines(facts({ targetEmail: "jsmith@contractor.example" }), names)).toEqual([
      "j.smith@corp.example against jsmith@contractor.example",
    ]);
    expect(userEvidenceLines(facts({ source: { ...person, email: null } }), names)).toEqual([
      "No email in Bitbucket Cloud",
    ]);
    expect(userEvidenceLines(facts({ targetEmail: null }), names)).toEqual([
      "j.smith@corp.example against no email on ghes.example",
    ]);
  });

  test.each(BLANK)("names a blank email %j as no email, on either side", (blank) => {
    expect(userEvidenceLines(facts({ source: { ...person, email: blank } }), names)).toEqual([
      "No email in Bitbucket Cloud",
    ]);
    expect(userEvidenceLines(facts({ targetEmail: blank }), names)).toEqual([
      "j.smith@corp.example against no email on ghes.example",
    ]);
  });

  test("says what the source reports, in the source's own word, never that a person left", () => {
    const gitlab = { edition: "GitLab.com", family: "GitLab", host: "ghes.example" };
    const blocked = { ...person, state: { active: false, word: "blocked" } };
    const lines = userEvidenceLines(facts({ source: blocked }), gitlab);
    expect(lines[0]).toBe("Blocked in GitLab");
    const deactivated = { ...person, state: { active: false, word: "deactivated" } };
    expect(userEvidenceLines(facts({ source: deactivated }), names)[0]).toBe(
      "Deactivated in Bitbucket",
    );
    expect(lines.join(" ")).not.toMatch(/\b(left|former)\b/i);
  });

  test("names each field the source did not report, and a reserved login or bot", () => {
    const unknown = { email: null, state: null, bot: null };
    expect(userEvidenceLines(facts({ source: unknown, reservedLogin: true }), names)).toEqual([
      "Reserved login on GitHub",
      "Account type not reported by Bitbucket Cloud",
      "Active state not reported by Bitbucket Cloud",
      "No email in Bitbucket Cloud",
    ]);
    expect(userEvidenceLines(facts({ source: { ...person, bot: true } }), names)[0]).toBe(
      "Bot or service account in Bitbucket",
    );
  });
});

test("slugs a group name as GitHub slugs a team name", () => {
  expect(ghesTeamSlug("project_admin_access")).toBe("project_admin_access");
  expect(ghesTeamSlug("Release Managers")).toBe("release-managers");
  expect(ghesTeamSlug("  Core / Platform!  ")).toBe("core-platform");
});

describe("launch readiness", () => {
  function identity(ref: string, decided: boolean): PreflightIdentity {
    return {
      ref,
      sourceKind: "ghe-migrator:gitlab",
      kind: "user",
      sourceLabel: ref,
      sourceRecognized: true,
      existing: ref,
      evidence: [],
      proposedTarget: null,
      suggestedSeparate: null,
      reservedLogin: false,
      decision: decided ? { decision: "map", target: ref, approvedBy: "casey" } : null,
    };
  }
  const preflight: IdentityPreflight = {
    targetProfileId: "ghes",
    host: "ghes.example",
    organization: "target",
    groups: [
      { group: "same-email", approvedBy: "casey", identities: [identity("a", true)] },
      {
        group: "needs-review",
        approvedBy: null,
        identities: [identity("b", false), identity("c", false)],
      },
    ],
    repositories: [
      { source: "group/decided", refs: ["a"] },
      { source: "group/clean", refs: [] },
      { source: "group/one", refs: ["a", "b"] },
      { source: "group/two", refs: ["b", "c"] },
    ],
    complete: true,
    sameDirectory: { enabled: false, revision: 0 },
  };

  test("a group can be approved when it proposes a decision, same directory only while it is on", () => {
    const approvable = (statement: IdentityPreflight["sameDirectory"]) =>
      EVIDENCE_GROUPS.filter((group) =>
        isApprovableGroup({ ...preflight, sameDirectory: statement }, group),
      );
    expect(approvable({ enabled: true, revision: 1 })).toEqual([
      "service-reserved",
      "deactivated",
      "same-email",
      "same-directory",
      "teams",
    ]);
    expect(approvable({ enabled: false, revision: 2 })).toEqual([
      "service-reserved",
      "deactivated",
      "same-email",
      "teams",
    ]);
  });

  test("only repositories whose names are all decided may launch; the rest wait", () => {
    expect([...undecidedRefs(preflight)]).toEqual(["b", "c"]);
    expect(preflightReadiness(preflight)).toEqual({
      ready: ["group/decided", "group/clean"],
      waiting: ["group/one", "group/two"],
      undecided: 2,
    });
  });
});
