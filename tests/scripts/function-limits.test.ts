import { expect, test } from "bun:test";
import {
  exceptions,
  functionLimits,
  functionViolations,
  isScanned,
  svelteScripts,
  unexcused,
} from "../../scripts/checks/function-limits";

test("allows exactly 60 lines and 15 decisions and reports either excess", () => {
  function source(lines: number, decisions: number): string {
    return [
      "function step() {",
      ...Array(decisions).fill("if (ready) work();"),
      ...Array(lines - decisions - 2).fill("// context"),
      "}",
    ].join("\n");
  }
  expect(functionLimits("steps.ts", source(60, 15))).toEqual([]);
  expect(functionLimits("steps.ts", source(61, 15))).toEqual([
    "steps.ts:1 step (61 lines, 15 branches)",
  ]);
  expect(functionLimits("steps.ts", source(60, 16))).toEqual([
    "steps.ts:1 step (60 lines, 16 branches)",
  ]);
});

test("callback decisions belong to the callback", () => {
  const decisions = "if (ready) work();".repeat(15);
  expect(
    functionLimits(
      "steps.ts",
      `function run() { ${decisions} items.map(() => { ${decisions} }); }`,
    ),
  ).toEqual([]);
});

const long = `function big() {\n${"if (a) b();\n".repeat(16)}}\n`;

test("scans svelte script blocks with file line numbers and ignores markup", () => {
  const svelte = `<h1>{x}</h1>\n\n<script lang="ts">\n${long}</script>\n<p>{#if a}b{/if}</p>`;
  expect(functionLimits("Page.svelte", svelte)).toEqual([
    "Page.svelte:4 big (18 lines, 16 branches)",
  ]);
  expect(svelteScripts(svelte).split("\n")).toHaveLength(svelte.split("\n").length);
});

test("excludes tests, generated files and the styleguide only", () => {
  expect(isScanned("src/lib/a.test.ts")).toBe(false);
  expect(isScanned("src/lib/icons.generated.ts")).toBe(false);
  expect(isScanned("src/routes/styleguide/+page.svelte")).toBe(false);
  expect(isScanned("src/routes/other/+page.svelte")).toBe(true);
  expect(isScanned("src/lib/server/styleguide.ts")).toBe(true);
});

test("exceptions all cite the follow-up issue and match exact file and function", () => {
  expect(exceptions).toHaveLength(8);
  expect(exceptions.every((entry) => entry.issue === "gh-migrate-dashboard-fwa.2")).toBe(true);
  const violation = (file: string, name: string) => ({
    file,
    name,
    line: 1,
    text: `${file}:1 ${name}`,
  });
  const first = exceptions[0]!;
  const listed = exceptions.map((e) => violation(e.file, e.name));
  expect(unexcused(listed)).toEqual([]);
  // Same function in another file, or another function in a listed file, is not excused.
  const other = [violation("src/other.ts", first.name), violation(first.file, "other")];
  expect(unexcused([...listed, ...other])).toEqual(other.map((v) => v.text));
  // An entry that no longer violates is reported as stale.
  expect(unexcused(listed.slice(1))).toEqual([expect.stringContaining("stale exception")]);
});

test("detects violations outside the former scope", () => {
  expect(functionViolations("src/lib/new-area/file.ts", long).map((v) => v.name)).toEqual(["big"]);
});
