import { expect, test } from "bun:test";
import { functionLimits } from "../../scripts/checks/function-limits";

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
