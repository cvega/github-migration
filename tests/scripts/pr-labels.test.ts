import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";

interface Workflow {
  on: Record<string, { branches?: string[]; types?: string[] }>;
  concurrency: { group: string };
  permissions: Record<string, string>;
  jobs: Record<string, { if?: string; steps: { uses: string; with: { script: string } }[] }>;
}
const workflow = async (name: string) =>
  Bun.YAML.parse(await Bun.file(`.github/workflows/${name}.yml`).text()) as Workflow;
const labeler = await workflow("labels");
const config = await Bun.file(".github/labeler.yml").text();
const definitions: { name: string; color: string; description: string }[] = JSON.parse(
  await Bun.file(".github/labels.yml").text(),
);

async function reconcile(
  title: string,
  lines: number,
  existing: string[] = [],
  files: { filename: string; previous_filename?: string }[] = [],
  changedFiles = files.length,
  removeLabel: (name: string) => void = () => {},
) {
  const added: string[] = [];
  const removed: string[] = [];
  const pr = {
    title,
    additions: Math.ceil(lines / 2),
    deletions: Math.floor(lines / 2),
    labels: existing.map((name) => ({ name })),
    changed_files: changedFiles,
  };
  const github = {
    rest: {
      repos: {
        getContent: ({ ref, path }: { ref: string; path: string }) => {
          expect(ref).toBe("trusted-base");
          expect(path).toBe(".github/labeler.yml");
          return { data: { content: Buffer.from(config).toString("base64") } };
        },
      },
      pulls: { get: () => ({ data: pr }), listFiles: Symbol("listFiles") },
      issues: {
        addLabels: ({ labels }: { labels: string[] }) => added.push(...labels),
        removeLabel: ({ name }: { name: string }) => {
          removeLabel(name);
          removed.push(name);
        },
      },
    },
    paginate: (endpoint: symbol) => {
      expect(endpoint).toBe(github.rest.pulls.listFiles);
      return files;
    },
  };
  const script = labeler.jobs.label!.steps[0]!.with.script;
  await runInNewContext(`(async () => {\n${script}\n})()`, {
    Buffer,
    core: { warning: () => {}, info: () => {} },
    context: { payload: { pull_request: { number: 7, base: { sha: "trusted-base" } } } },
    github,
    // Matching must not depend on the runner's Node version; Bun and Node
    // treat dot paths differently in path.matchesGlob.
    require: (key: string) => {
      throw new Error(`unexpected require(${key})`);
    },
  });
  return { added, removed };
}

test.each<[number, string]>([
  [0, "XS"],
  [9, "XS"],
  [10, "S"],
  [49, "S"],
  [50, "M"],
  [249, "M"],
  [250, "L"],
  [999, "L"],
  [1000, "XL"],
])("labels %i changed lines", async (lines, size) => {
  expect((await reconcile("fix(ci)!: title", lines)).added).toEqual([
    "type: fix",
    "breaking",
    `size: ${size}`,
  ]);
});

test("title edits and pushes reconcile only owned labels", async () => {
  const coordinatorLabels = definitions
    .map((label) => label.name)
    .filter((name) => /^(built|reviewed)-by: /.test(name));
  const labels = [
    "type: fix",
    "breaking",
    "size: S",
    "sensitive",
    "area: deps",
    ...coordinatorLabels,
    "needs: screenshots",
    "security",
    "do-not-merge",
    "manual",
  ];
  expect(await reconcile("ci: updated", 3, labels)).toEqual({
    added: ["type: ci", "size: XS"],
    removed: labels.slice(0, 5),
  });
  expect(await reconcile("unknown!: title", 10, labels)).toEqual({
    added: [],
    removed: ["type: fix", "breaking", "sensitive", "area: deps"],
  });
});

test.each([
  [
    "needs: fresh data dir",
    "src/lib/server/profile/database/schema.ts",
    "src/lib/server/profile/database/inventories.ts",
  ],
  ["needs: fresh data dir", "database/schema.ts", "database/schema.test.ts"],
  [
    "needs: .env change",
    "src/lib/server/core/config/catalog.ts",
    "src/lib/server/core/config/read.ts",
  ],
  ["needs: .env change", ".env.example", ".env.local"],
  ["area: setup", "src/routes/setup/+page.server.ts", "src/routes/setup-wizard/+page.svelte"],
  [
    "area: mappings",
    "src/routes/mannequins/+page.server.ts",
    "src/routes/repositories/+page.svelte",
  ],
  [
    "area: mappings",
    "src/lib/server/application/identity-mappings/profile-draft.ts",
    "src/lib/server/application/profiles.ts",
  ],
  ["area: config", "src/lib/server/core/config/github.ts", "src/lib/server/core/config-issue.ts"],
])("reconciles action labels for %s at %s", async (label, matching, unrelated) => {
  const added = await reconcile("fix: update", 1, [], [{ filename: matching }]);
  expect(added.added).toContain(label);
  const removed = await reconcile("fix: update", 1, [label], [{ filename: unrelated }]);
  expect(removed.removed).toContain(label);
});

test("rename retains the sensitive source path and matches the new area", async () => {
  const { added } = await reconcile(
    "docs: $(example)",
    1,
    [],
    [
      {
        previous_filename: "src/lib/server/migrate/.archived/deleted.ts",
        filename: "docs/$(example).md",
      },
    ],
  );
  expect(added.sort()).toEqual([
    "area: docs",
    "area: migrate",
    "sensitive",
    "size: XS",
    "type: docs",
  ]);
});

test("partial file lists retain path labels while updating type and size", async () => {
  expect(
    await reconcile(
      "fix: new title",
      1001,
      ["sensitive", "area: docs", "size: S", "needs: fresh data dir", "needs: .env change"],
      [],
      3001,
    ),
  ).toEqual({
    added: ["type: fix", "size: XL"],
    removed: ["size: S"],
  });
});

test("dot paths match like ordinary paths independent of the runtime", async () => {
  const files = [
    "notes/.hidden.md",
    "src/.cache/theme.css",
    "src/lib/server/profile/.archive/old.ts",
    "tools/.hidden/gitlab-ci.yml",
    "src/lib/components/.draft.svelte",
    ".github/workflows/.shared.yml",
    "scripts/.checks/ghes/probe.ts",
  ].map((filename) => ({ filename }));
  const { added } = await reconcile("chore: hidden", 1, [], files);
  expect(added.sort()).toEqual(
    [
      "area: ci",
      "area: docs",
      "area: ghes",
      "area: gitlab",
      "area: profile",
      "area: ui",
      "size: XS",
      "type: chore",
    ].sort(),
  );
});

test("label removal tolerates a concurrent 404 but surfaces other failures", async () => {
  const labels = ["type: fix", "breaking", "size: S", "sensitive", "manual"];
  const failWith = (status: number) => () => {
    throw Object.assign(new Error("failed"), { status });
  };
  // Another run already removed the label: keep reconciling the rest.
  const removed: string[] = [];
  const result = await reconcile("ci: updated", 3, labels, [], 0, (name) => {
    if (name === "type: fix") failWith(404)();
    removed.push(name);
  });
  expect(result.added).toEqual(["type: ci", "size: XS"]);
  expect(removed).toEqual(["breaking", "size: S", "sensitive"]);
  await expect(reconcile("ci: updated", 3, labels, [], 0, failWith(403))).rejects.toThrow("failed");
  await expect(
    reconcile("ci: updated", 3, labels, [], 0, () => {
      throw new Error("network");
    }),
  ).rejects.toThrow("network");
});

test("sensitive label patterns match the sensitive paths documented in AGENTS.md", async () => {
  const agents = await Bun.file("AGENTS.md").text();
  const section = /^### Sensitive paths\n([\s\S]*?)^#{1,3} /m.exec(agents)?.[1] ?? "";
  const documented = [...section.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
  expect(documented.length).toBeGreaterThan(5);
  const rules = JSON.parse(config) as Record<
    string,
    { "changed-files": { "any-glob-to-any-file": string[] }[] }[]
  >;
  const configured = rules.sensitive![0]!["changed-files"][0]!["any-glob-to-any-file"];
  expect([...configured].sort()).toEqual([...documented].sort());
  // Each documented path (a directory glob becomes a nested file) is labeled.
  for (const pattern of documented) {
    const filename = pattern.replace("**/", "x/").replace("/**", "/nested/file.ts");
    expect((await reconcile("fix: x", 1, [], [{ filename }])).added).toContain("sensitive");
  }
});

test("all configured paths and coordinator labels have definitions", () => {
  const names = definitions.map((l) => l.name);
  for (const name of Object.keys(JSON.parse(config))) expect(names).toContain(name);
  for (const agent of ["codex", "claude", "copilot", "qwen"])
    expect(names).toContain(`built-by: ${agent}`);
  for (const agent of ["codex", "claude"]) expect(names).toContain(`reviewed-by: ${agent}`);
});

test("catalog colors and manual labels match the requested values", async () => {
  const colors: Record<string, string> = {
    "type: feat": "0e8a16",
    "type: fix": "d73a4a",
    "type: perf": "fbca04",
    "type: refactor": "8250df",
    "type: docs": "0075ca",
    "type: test": "1abc9c",
    "type: style": "ff69b4",
    "type: build": "f9a03f",
    "type: ci": "5319e7",
    "type: chore": "00bcd4",
    "type: revert": "e99695",
    breaking: "b60205",
    sensitive: "ff4500",
    "area: gitlab": "fc6d26",
    "area: bitbucket": "2684ff",
    "area: github-source": "6f42c1",
    "area: ghes": "1f883d",
    "area: profile": "e4e669",
    "area: migrate": "0052cc",
    "area: auth": "d93f0b",
    "area: ui": "f781bf",
    "area: ci": "7057ff",
    "area: docs": "39d0d8",
    "area: deps": "a2eeef",
    "size: XS": "2da44e",
    "size: S": "7ee787",
    "size: M": "e3b341",
    "size: L": "fb8f44",
    "size: XL": "f85149",
    "built-by: codex": "10a37f",
    "built-by: claude": "d97757",
    "built-by: copilot": "8957e5",
    "built-by: qwen": "615ced",
    "reviewed-by: codex": "56d364",
    "reviewed-by: claude": "f0883e",
    "do-not-merge": "e11d21",
    "needs: fresh data dir": "ff7b72",
    "needs: .env change": "d29922",
    "needs: screenshots": "bc8cff",
    "area: setup": "3fb950",
    "area: mappings": "ff9bce",
    "area: config": "79c0ff",
    security: "cf222e",
  };
  for (const [name, color] of Object.entries(colors))
    expect(definitions.find((label) => label.name === name)?.color).toBe(color);

  const configLabels = Object.keys(JSON.parse(config));
  for (const manual of ["needs: screenshots", "security", "do-not-merge"])
    expect(configLabels).not.toContain(manual);
  const dependabot = Bun.YAML.parse(await Bun.file(".github/dependabot.yml").text()) as {
    updates: { "package-ecosystem": string; labels: string[] }[];
  };
  expect(
    dependabot.updates.find((update) => update["package-ecosystem"] === "bun")?.labels,
  ).toEqual(["area: deps", "type: build"]);
  expect(
    dependabot.updates.find((update) => update["package-ecosystem"] === "github-actions")?.labels,
  ).toEqual(["area: deps", "type: ci"]);
});

test("privileged labeling uses only API calls and body edits get isolated from Verify", async () => {
  expect(labeler.on).toEqual({
    pull_request_target: { types: ["opened", "edited", "synchronize", "reopened"] },
  });
  expect(labeler.permissions).toEqual({ contents: "read", "pull-requests": "write" });
  const steps = labeler.jobs.label!.steps;
  expect(steps).toHaveLength(1);
  expect(steps[0]!.uses).toMatch(/^actions\/github-script@[0-9a-f]{40}$/);
  expect(steps[0]!.with.script).not.toContain("${{");
  const checks = await workflow("pr");
  expect(checks.concurrency.group).toStartWith("pr-");
  expect(labeler.concurrency.group).toStartWith("labels-pr-");
  const sync = await workflow("sync-labels");
  expect(Object.keys(sync.on)).toEqual(["push"]);
  expect(sync.on.push!.branches).toEqual(["main"]);
});

test("PR edits only trigger title validation, while code and ready events trigger Verify", async () => {
  const checks = await workflow("pr");
  const title = await workflow("pr-title");
  const verifyEvents = ["opened", "reopened", "synchronize", "ready_for_review"];
  expect(checks.on).toEqual({ pull_request: { types: verifyEvents } });
  expect(title.on.pull_request!.types?.toSorted()).toEqual([...verifyEvents, "edited"].sort());
  expect(Object.keys(title.jobs)).toEqual(["title"]);
  expect(title.concurrency).toBeUndefined();
  for (const job of [checks.jobs.verify, checks.jobs.mutation])
    expect(job?.if).toBe(`\${{ !github.event.pull_request.draft }}`);
});
