import { expect, test } from "bun:test";
import {
  bitbucketGroupIdentity,
  bitbucketUserIdentity,
  parseIdentityCsv,
  validateIdentityInput,
  writeIdentityCsv,
} from "./identity-input";
import { sourceIdentityDisplay } from "./source-identity";

const label = (kind: string, identity: string) => sourceIdentityDisplay(kind, identity).label;

test("Bitbucket group mappings display the group under distinct project keys", () => {
  const kind = "ghe-migrator:bitbucket-server:team";
  for (const key of ["TEST", "PROF01"]) {
    const id = bitbucketGroupIdentity("https://bb.example/context/rest/api/1.0", key, "group&a");
    expect(id).toBe(`https://bb.example/context/admin/groups/view?name=group%26a#${key}`);
    // An encoded group name is never decoded to show it.
    expect(sourceIdentityDisplay(kind, id)).toEqual({ label: "bb.example", recognized: false });
    const plain = bitbucketGroupIdentity("https://bb.example/context/rest/api/1.0", key, "group-a");
    expect(sourceIdentityDisplay(kind, plain)).toEqual({
      label: `${key} / group-a`,
      recognized: true,
    });
    // A group URL without its project, or under another kind, is not a known shape.
    expect(sourceIdentityDisplay(kind, id.split("#")[0]!)).toEqual({
      label: "bb.example",
      recognized: false,
    });
    expect(label("ghe-migrator:gitlab:team", id)).toBe("bb.example");
  }
  expect(() => bitbucketGroupIdentity("https://bb.example", "invalid/key", "group")).toThrow(
    "project key",
  );
});

test("manual Bitbucket user mappings keep the archive URL but display the source username", () => {
  const base = "https://bb.example/context/rest/api/1.0";
  const kind = "ghe-migrator:bitbucket-server";
  const identity = bitbucketUserIdentity(base, "source user");
  expect(identity).toBe("https://bb.example/context/users/source%20user");
  // An encoded username is never decoded to show it.
  expect(label(kind, identity)).toBe("bb.example");
  expect(label(kind, bitbucketUserIdentity(base, "j.smith"))).toBe("j.smith");
  expect(label(kind, "http://bitbucket:7990/users/admin")).toBe("admin");
  expect(() => bitbucketUserIdentity(base, "../alice")).toThrow("username");
});

test("preserves an exact project-scoped Bitbucket group URL from a team CSV", () => {
  const source = "http://bitbucket/admin/groups/view?name=project_admin_access#TEST";
  expect(
    parseIdentityCsv(
      "ghe-migrator:bitbucket-server:team",
      `source_identity,target_team_slug\n${source},project_admin_access`,
    ),
  ).toEqual({
    mappings: [{ sourceIdentity: source, targetLogin: "project_admin_access" }],
    undecided: 0,
  });
  expect(() =>
    validateIdentityInput("ghe-migrator:bitbucket-server:team", {
      sourceIdentity: source,
      targetLogin: "other-org/team",
    }),
  ).toThrow("slug");
});

test("parses identity CSV without requiring the target user to exist", () => {
  expect(
    parseIdentityCsv(
      "ghe-migrator:bitbucket-server",
      "source_identity,target_username\nhttp://source/users/alice,alice-target\n",
    ),
  ).toEqual({
    mappings: [{ sourceIdentity: "http://source/users/alice", targetLogin: "alice-target" }],
    undecided: 0,
  });
});

test("rejects malformed, ambiguous, or unsafe input", () => {
  expect(() =>
    parseIdentityCsv("mannequin-login", "source_identity,target_username\nAlice,one\nalice,two\n"),
  ).toThrow("duplicate");
  expect(() => parseIdentityCsv("mannequin-login", "source,target\nalice,one")).toThrow("headers");
  expect(() =>
    validateIdentityInput("ghe-migrator:bitbucket-server", {
      sourceIdentity: "https://user:secret@source/users/a",
      targetLogin: "alice",
    }),
  ).toThrow("without credentials");
});

test("keeps an exact GHES source URL with its query and fragment as the key", () => {
  for (const sourceIdentity of [
    "https://gitlab.example/users/alice?view=1",
    "https://gitlab.example/users/alice#x",
    "https://bb.example/admin/groups/view?name=a&extra=1#P",
  ])
    expect(
      validateIdentityInput("ghe-migrator:gitlab", { sourceIdentity, targetLogin: "alice" }),
    ).toEqual({ sourceIdentity, targetLogin: "alice" });
  for (const sourceIdentity of ["ftp://gitlab.example/users/a", "not a url"])
    expect(() =>
      validateIdentityInput("ghe-migrator:gitlab", { sourceIdentity, targetLogin: "alice" }),
    ).toThrow("exact HTTP(S) source URLs without credentials");
});

// URLs a URL parser would treat as equal; as keys they are distinct and kept exactly.
const EXACT_VARIANTS = [
  "https://gitlab.example/users/alice",
  "https://GitLab.example/users/alice",
  "https://gitlab.example/users/Alice",
  "HTTPS://gitlab.example/users/alice",
  "https://gitlab.example:443/users/alice",
  "https://gitlab.example/users/%61lice",
  "https://gitlab.example/users/caf%C3%A9",
  "https://gitlab.example/users/café",
];

test("a Mappings CSV keeps case, explicit-port and encoding variants as separate exact keys", () => {
  const csv = `source_identity,target_username\r\n${EXACT_VARIANTS.map((url, i) => `${url},user${i}`).join("\r\n")}\r\n`;
  expect(parseIdentityCsv("ghe-migrator:gitlab", csv).mappings).toEqual(
    EXACT_VARIANTS.map((sourceIdentity, i) => ({
      sourceIdentity,
      targetLogin: `user${i}`,
    })),
  );
  for (const sourceIdentity of EXACT_VARIANTS)
    expect(
      validateIdentityInput("ghe-migrator:gitlab", {
        sourceIdentity,
        targetLogin: "alice",
      }),
    ).toEqual({ sourceIdentity, targetLogin: "alice" });
});

test("a Mappings CSV refuses a padded or control-bearing field by row instead of trimming it", () => {
  const header = "source_identity,target_username\n";
  for (const [row, error] of [
    [" https://gitlab.example/users/alice,alice", "CSV row 2: The source identity has whitespace"],
    [
      '"https://gitlab.example/users/alice ",alice',
      "CSV row 2: The source identity has whitespace",
    ],
    ["https://gitlab.example/users/alice, alice", "CSV row 2: The target has whitespace"],
    ['https://gitlab.example/users/alice,"alice\t"', "CSV row 2: The target has whitespace"],
    [
      '"https://gitlab.example/users/al\tice",alice',
      "CSV row 2: Source identity is empty, too long, or contains control characters.",
    ],
    [
      '"https://gitlab.example/users/alice\u0085",alice',
      "CSV row 2: Source identity is empty, too long, or contains control characters.",
    ],
  ] as const)
    expect(() => parseIdentityCsv("ghe-migrator:gitlab", `${header}${row}\n`)).toThrow(error);
  expect(() =>
    parseIdentityCsv(
      "ghe-migrator:gitlab",
      "source_identity, target_username\nhttps://a.example/u,a\n",
    ),
  ).toThrow("headers");
  expect(() => parseIdentityCsv("mannequin-id", `${header} M_1,octocat\n`)).toThrow(
    "CSV row 2: The source identity has whitespace",
  );
});

test("entered keys and key parts are refused when padded, never trimmed", () => {
  expect(() =>
    validateIdentityInput("ghe-migrator:gitlab", {
      sourceIdentity: "https://gitlab.example/users/alice ",
      targetLogin: "alice",
    }),
  ).toThrow("The source identity has whitespace at the start or end");
  expect(() =>
    validateIdentityInput("mannequin-login", {
      sourceIdentity: "alice",
      targetLogin: " alice",
    }),
  ).toThrow("The target has whitespace at the start or end");
  expect(() => bitbucketUserIdentity("https://bb.example/rest/api/1.0", "jane ")).toThrow(
    "The Bitbucket username has whitespace",
  );
  expect(() =>
    bitbucketGroupIdentity("https://bb.example/rest/api/1.0", "PRJ", " Release Team"),
  ).toThrow("The Bitbucket group name has whitespace");
  expect(() =>
    bitbucketGroupIdentity("https://bb.example/rest/api/1.0", " PRJ", "Release Team"),
  ).toThrow("Enter a valid Bitbucket project key.");
  // Inner spaces are part of a Bitbucket group name and are kept, encoded, in the key.
  expect(bitbucketGroupIdentity("https://bb.example/rest/api/1.0", "PRJ", "Release Team")).toBe(
    "https://bb.example/admin/groups/view?name=Release%20Team#PRJ",
  );
});

test("entered keys, key parts and targets with an unpaired surrogate are refused by field name only", () => {
  const lone = "\uD800";
  const refusals: [() => unknown, string][] = [
    [
      () =>
        validateIdentityInput("ghe-migrator:gitlab", {
          sourceIdentity: `https://gitlab.example/users/inert-marker${lone}`,
          targetLogin: "alice",
        }),
      "The source identity is not well-formed Unicode text; enter it exactly.",
    ],
    [
      () =>
        validateIdentityInput("mannequin-login", {
          sourceIdentity: "alice",
          targetLogin: `alice${lone}`,
        }),
      "The target is not well-formed Unicode text; enter it exactly.",
    ],
    [
      // encodeURIComponent would otherwise throw an unnamed URIError here.
      () => bitbucketUserIdentity("https://bb.example/rest/api/1.0", `inert-marker${lone}`),
      "The Bitbucket username is not well-formed Unicode text; enter it exactly.",
    ],
    [
      () => bitbucketGroupIdentity("https://bb.example/rest/api/1.0", "PRJ", `inert-marker${lone}`),
      "The Bitbucket project key or group name is not well-formed Unicode text; enter it exactly.",
    ],
  ];
  for (const [refuse, message] of refusals) {
    let error: unknown;
    try {
      refuse();
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(message);
  }
  // A CSV row is refused with its row number and the same named defect.
  expect(() =>
    parseIdentityCsv(
      "ghe-migrator:gitlab",
      `source_identity,target_username\nhttps://gitlab.example/users/a${lone},alice\n`,
    ),
  ).toThrow("The CSV text is not well-formed Unicode. Nothing was saved.");
  // A valid pair and an authentic U+FFFD stay part of the exact key.
  for (const name of ["j😀rg", "j�rg"])
    expect(
      validateIdentityInput("ghe-migrator:gitlab", {
        sourceIdentity: `https://gitlab.example/users/${name}`,
        targetLogin: "alice",
      }).sourceIdentity,
    ).toBe(`https://gitlab.example/users/${name}`);
  expect(bitbucketUserIdentity("https://bb.example/rest/api/1.0", "j�rg")).toBe(
    "https://bb.example/users/j%EF%BF%BDrg",
  );
});

test("validates the login or slug a decision names", () => {
  const user = "https://gitlab.example/users/jsmith";
  expect(
    validateIdentityInput("ghe-migrator:gitlab", {
      sourceIdentity: user,
      targetLogin: "jsmith-gitlab",
      decision: "separate",
    }),
  ).toEqual({ sourceIdentity: user, targetLogin: "jsmith-gitlab", decision: "separate" });
  // A reserved login can be mapped to, but GHES cannot create one for a person kept separate.
  for (const login of ["admin", "Root"]) {
    expect(() =>
      validateIdentityInput("ghe-migrator:bitbucket-server", {
        sourceIdentity: "https://bb.example/users/admin",
        targetLogin: login,
        decision: "separate",
      }),
    ).toThrow(`${login} is reserved on GitHub. Choose another login to keep separate.`);
  }
  expect(
    validateIdentityInput("ghe-migrator:bitbucket-server", {
      sourceIdentity: "https://bb.example/users/admin",
      targetLogin: "admin",
      decision: "map",
    }).decision,
  ).toBe("map");
  expect(() =>
    validateIdentityInput("ghe-migrator:gitlab", {
      sourceIdentity: user,
      targetLogin: "jsmith.gitlab",
      decision: "separate",
    }),
  ).toThrow("Enter a valid new GitHub login.");
  // ghe-migrator can only import or merge a team, so no team is created separately, whatever its slug.
  for (const [kind, sourceIdentity] of [
    ["ghe-migrator:gitlab:team", "https://gitlab.example/groups/ops"],
    ["ghe-migrator:bitbucket-server:team", "https://bb.example/admin/groups/view?name=ops"],
  ] as const)
    for (const targetLogin of ["ops-gitlab", "Ops Team"])
      expect(() =>
        validateIdentityInput(kind, { sourceIdentity, targetLogin, decision: "separate" }),
      ).toThrow("GHES teams can only be merged into an existing team.");
  // Mannequins are attributed after a GHEC import; there is nothing to keep separate.
  expect(() =>
    validateIdentityInput("mannequin-login", {
      sourceIdentity: "alice",
      targetLogin: "alice-separate",
      decision: "separate",
    }),
  ).toThrow("Only GHES users can be kept separate.");
});

test("a Mappings CSV header names its optional decision and source columns in order", () => {
  const user = "https://gitlab.example/users/a";
  const parsed = (kind: Parameters<typeof parseIdentityCsv>[0], csv: string) =>
    parseIdentityCsv(kind, csv).mappings;
  expect(
    parsed("ghe-migrator:gitlab", `source_identity,target_username,source\n${user},a,a\n`),
  ).toEqual([{ sourceIdentity: user, targetLogin: "a" }]);
  expect(
    parsed(
      "ghe-migrator:gitlab",
      `source_identity,target_username,decision\n${user},a-gitlab,keep_separate\n`,
    ),
  ).toEqual([{ sourceIdentity: user, targetLogin: "a-gitlab", decision: "separate" }]);
  for (const [kind, header] of [
    ["ghe-migrator:gitlab", "source_identity,target_username,source,decision"],
    ["ghe-migrator:gitlab", "source_identity,target_username,decision,decision"],
    ["ghe-migrator:gitlab", "source_identity,target_username,note"],
    ["ghe-migrator:gitlab:team", "source_identity,target_team_slug,decision"],
    ["mannequin-login", "source_identity,target_username,decision"],
  ] as const)
    expect(() =>
      parseIdentityCsv(kind, `${header}\n${header.split(",").fill("x").join(",")}\n`),
    ).toThrow("headers");
  // A mannequin row always needs its target; only a GHES row may be left undecided.
  expect(() =>
    parseIdentityCsv("mannequin-login", "source_identity,target_username\nghost,\n"),
  ).toThrow("CSV row 2: Enter a valid target GitHub username.");
  // An undecided row's key is still checked exactly.
  expect(() =>
    parseIdentityCsv(
      "ghe-migrator:gitlab",
      `source_identity,target_username\n${user},a\n"${user} ",\n`,
    ),
  ).toThrow("CSV row 3: The source identity has whitespace");
});

test("writes each Mappings CSV format import reads back", () => {
  const rows = [
    { sourceIdentity: "ghost", targetLogin: "octocat", decision: "map" as const, source: "ghost" },
  ];
  expect(writeIdentityCsv("mannequin-login", rows)).toBe(
    "source_identity,target_username\nghost,octocat\n",
  );
  const csv = writeIdentityCsv("ghe-migrator:gitlab", [
    {
      sourceIdentity: "https://gitlab.example/users/a",
      targetLogin: "a-gitlab",
      decision: "separate",
      source: "a",
    },
    {
      sourceIdentity: "https://gitlab.example/users/b",
      targetLogin: null,
      decision: "map",
      source: "@b",
    },
  ]);
  expect(csv).toBe(
    "source_identity,target_username,decision,source\nhttps://gitlab.example/users/a,a-gitlab,keep_separate,a\nhttps://gitlab.example/users/b,,,'@b\n",
  );
  expect(parseIdentityCsv("ghe-migrator:gitlab", csv)).toEqual({
    mappings: [
      {
        sourceIdentity: "https://gitlab.example/users/a",
        targetLogin: "a-gitlab",
        decision: "separate",
      },
    ],
    undecided: 1,
  });
});
