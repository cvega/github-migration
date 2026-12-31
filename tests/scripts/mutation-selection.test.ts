import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mutationLanes } from "../../scripts/checks/mutation-manifest";
import { lanesForPaths, parseMutationArgs } from "../../scripts/checks/mutation-runner";

const repoRoot = join(import.meta.dir, "../..");
const domain = mutationLanes.find((lane) => lane.id === "domain");
const capabilities = mutationLanes.find((lane) => lane.id === "capabilities");
if (!domain || !capabilities) throw new Error("fixture lanes are missing from the manifest");

let cwd: string;

function git(...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (!result.success) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

function runMutation(...args: string[]): { code: number; output: string } {
  const result = Bun.spawnSync(
    [process.execPath, "--no-env-file", "scripts/checks/mutation-runner.ts", ...args],
    { cwd, stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH } },
  );
  if (result.exitCode === null) throw new Error("Mutation runner terminated without an exit code");
  return {
    code: result.exitCode,
    output: result.stdout.toString() + result.stderr.toString(),
  };
}

function lanesStarted(): string[] {
  const log = join(cwd, "stryker-calls.log");
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8").trim().split("\n").filter(Boolean).sort();
}

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "mutation-selection-"));
  for (const path of [
    "package.json",
    "scripts/checks/mutation-runner.ts",
    "scripts/checks/mutation-manifest.ts",
    ...mutationLanes.map((lane) => lane.configPath),
  ]) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    copyFileSync(join(repoRoot, path), join(cwd, path));
  }
  for (const lane of mutationLanes) {
    for (const path of [...lane.sourcePaths, ...lane.testPaths]) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), "// Synthetic mutation input.\n");
    }
  }
  writeFileSync(join(cwd, "bun.lock"), "synthetic-lock\n");
  writeFileSync(join(cwd, "README.md"), "docs\n");
  // A stand-in Stryker that records which lane config it received and writes a passing report.
  mkdirSync(join(cwd, "node_modules/.bin"), { recursive: true });
  writeFileSync(
    join(cwd, "node_modules/.bin/stryker"),
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const path = process.argv.at(-1);
appendFileSync("stryker-calls.log", path + "\\n");
const config = await Bun.file(path).json();
await Bun.write(config.jsonReporter.fileName, JSON.stringify({ files: { "fixture.ts": { mutants: [{ status: "Killed" }] } } }));
`,
    { mode: 0o700 },
  );
  writeFileSync(join(cwd, ".gitignore"), "node_modules/\nreports/\nstryker-calls.log\n");
  git("init", "-q");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
});

afterEach(() => rmSync(cwd, { recursive: true, force: true }));

test("selects only the lane whose source changed", () => {
  expect(lanesForPaths([domain.sourcePaths[0] as string]).map((lane) => lane.id)).toEqual([
    "domain",
  ]);
});

test("selects a lane when only its tests or config changed", () => {
  expect(lanesForPaths([capabilities.testPaths[0] as string]).map((lane) => lane.id)).toEqual([
    "capabilities",
  ]);
  expect(lanesForPaths([domain.configPath]).map((lane) => lane.id)).toEqual(["domain"]);
});

test("selects every lane when shared mutation inputs change", () => {
  for (const path of [
    "bun.lock",
    "package.json",
    "scripts/checks/mutation-runner.ts",
    "scripts/checks/mutation-manifest.ts",
  ]) {
    expect(lanesForPaths([path]).map((lane) => lane.id)).toEqual(mutationLanes.map((l) => l.id));
  }
});

test("selects every lane when only the shared mutation tsconfig changes", () => {
  expect(lanesForPaths(["tests/mutation/tsconfig.json"]).map((lane) => lane.id)).toEqual(
    mutationLanes.map((lane) => lane.id),
  );
});

test("selects no lane for unrelated paths", () => {
  expect(lanesForPaths(["README.md", "src/routes/+page.svelte"])).toEqual([]);
});

test("parses the changed-base option and keeps non-PR defaults", () => {
  expect(parseMutationArgs(["--changed", "abc123"]).changedBase).toBe("abc123");
  expect(parseMutationArgs(["--changed=abc123"]).changedBase).toBe("abc123");
  const full = parseMutationArgs(["--force"]);
  expect(full.changedBase).toBeUndefined();
  expect(full.force).toBe(true);
});

test("a PR that changes one lane's source runs only that lane", () => {
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, domain.sourcePaths[0] as string), "export const changed = true;\n");
  git("commit", "-q", "-am", "change domain source");

  const result = runMutation("--changed", base);

  expect(result.code).toBe(0);
  expect(lanesStarted()).toEqual([domain.configPath]);
  expect(result.output).toContain("domain: passed");
  expect(result.output).not.toContain("capabilities:");
});

test("a PR that changes no mutation input skips execution", () => {
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(cwd, "README.md"), "changed docs\n");
  git("commit", "-q", "-am", "docs only");

  const result = runMutation("--changed", base);

  expect(result.code).toBe(0);
  expect(result.output).toContain("No mutation lanes selected");
  expect(lanesStarted()).toEqual([]);
  expect(existsSync(join(cwd, "reports/mutation/aggregate.json"))).toBe(false);
});

test("a PR that changes only the shared tsconfig runs every lane", () => {
  const base = git("rev-parse", "HEAD");
  const path = join(cwd, "tests/mutation/tsconfig.json");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "{}\n");
  git("add", "-A");
  git("commit", "-q", "-m", "change shared tsconfig");

  const result = runMutation("--changed", base);

  expect(result.code).toBe(0);
  expect(lanesStarted()).toEqual(mutationLanes.map((lane) => lane.configPath).sort());
});

test("a run without a base still executes every lane", () => {
  const result = runMutation();

  expect(result.code).toBe(0);
  expect(lanesStarted()).toEqual(mutationLanes.map((lane) => lane.configPath).sort());
  expect(existsSync(join(cwd, "reports/mutation/aggregate.json"))).toBe(true);
});

test("an unresolvable base fails instead of silently skipping", () => {
  const result = runMutation("--changed", "no-such-revision");

  expect(result.code).toBe(1);
  expect(result.output).toContain("Could not resolve changed paths");
  expect(lanesStarted()).toEqual([]);
});

function workflow(name: string): string {
  return readFileSync(join(repoRoot, ".github/workflows", name), "utf8");
}

function uploadArtifactPin(source: string): string[] {
  return [...source.matchAll(/uses:\s*(actions\/upload-artifact@\S+)/g)].map(
    (match) => match[1] as string,
  );
}

test("the pull request mutation job selects lanes from the PR base", () => {
  const pr = workflow("pr.yml");
  const job = pr.slice(pr.indexOf("\n  mutation:"));
  expect(job).toContain("fetch-depth: 0");
  expect(job).toMatch(/bun run mutation --changed "\$BASE"/);
  expect(job).toContain("github.event.pull_request.base.sha");
  expect(job).toContain("bun install --frozen-lockfile");
  expect(job).not.toContain("--force");
});

test("the pull request mutation job pins upload-artifact like Verify", () => {
  const pins = uploadArtifactPin(workflow("verify.yml"));
  expect(pins).toHaveLength(1);
  expect(uploadArtifactPin(workflow("pr.yml"))).toEqual(pins);
});

test("the weekly mutation workflow still forces the full suite", () => {
  const weekly = workflow("mutation.yml");
  expect(weekly).toContain("bun run mutation --force");
  expect(weekly).not.toContain("--changed");
});
