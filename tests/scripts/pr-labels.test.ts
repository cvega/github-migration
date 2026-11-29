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
const definitions: { name: string }[] = JSON.parse(await Bun.file(".github/labels.yml").text());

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
  const labels = [
    "type: fix",
    "breaking",
    "size: S",
    "sensitive",
    "area: deps",
    "built-by: codex",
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
    await reconcile("fix: new title", 1001, ["sensitive", "area: docs", "size: S"], [], 3001),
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

// Evaluates a workflow expression against the GitHub context subset it uses.
const evaluate = (source: string, github: unknown) =>
  new Function("github", `return (${source});`)(github);
const context = (event: Record<string, unknown>) => ({
  run_id: 99,
  event: { changes: {}, pull_request: { number: 7, draft: false }, ...event },
});

test.each<[string, Record<string, unknown>, boolean]>([
  ["opened", { action: "opened" }, true],
  ["synchronize", { action: "synchronize" }, true],
  ["body-only edit", { action: "edited", changes: { body: {} } }, false],
  ["title edit", { action: "edited", changes: { title: {} } }, true],
  ["retarget", { action: "edited", changes: { base: { ref: {} } } }, true],
])("PR checks on %s", async (_name, event, runs) => {
  const checks = await workflow("pr");
  const github = context(event);
  for (const job of Object.values(checks.jobs))
    expect(Boolean(evaluate(job.if!.replace(/^\$\{\{\s*|\s*\}\}$/g, ""), github))).toBe(runs);
  const group = checks.concurrency.group.replace(/\$\{\{(.+?)\}\}/g, (_, e: string) =>
    String(evaluate(e, github)),
  );
  // Skipped edits get their own group so they cannot cancel Verify.
  expect(group).toBe(runs ? "pr-7-checks" : "pr-7-99");
});
