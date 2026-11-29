import { expect, test } from "bun:test";
import path from "node:path";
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
        removeLabel: ({ name }: { name: string }) => removed.push(name),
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
    core: { warning: () => {} },
    context: { payload: { pull_request: { number: 7, base: { sha: "trusted-base" } } } },
    github,
    require: (key: string) => {
      expect(key).toBe("node:path");
      return path;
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
  expect(checks.concurrency.group).toContain(
    "github.event.action == 'edited' && !github.event.changes.title && github.run_id",
  );
  for (const job of Object.values(checks.jobs))
    expect(job.if).toContain(
      "github.event.action != 'edited' || github.event.changes.title != null",
    );
  const sync = await workflow("sync-labels");
  expect(Object.keys(sync.on)).toEqual(["push"]);
  expect(sync.on.push!.branches).toEqual(["main"]);
});
