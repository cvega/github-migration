import { expect, test } from "bun:test";
import { Glob } from "bun";
import { isSettingName, SETTING_NAMES } from "./setting-names";

test("supported setting names are unique, sorted environment variable spellings", () => {
  expect(new Set(SETTING_NAMES).size).toBe(SETTING_NAMES.length);
  expect([...SETTING_NAMES].sort()).toEqual([...SETTING_NAMES]);
  for (const name of SETTING_NAMES) expect(name).toMatch(/^[A-Z][A-Z0-9_]*$/);
});

test("every supported name is documented for operators", async () => {
  const documented: string[] = [];
  for await (const file of new Glob("docs/**/*.md").scan("."))
    documented.push(await Bun.file(file).text());
  documented.push(await Bun.file(".env.example").text());
  const text = documented.join("\n");
  const missing = SETTING_NAMES.filter((name) => !new RegExp(`\\b${name}\\b`).test(text));
  expect(missing).toEqual([]);
});

test("only listed names are recognized", () => {
  expect(isSettingName("ARCHIVE_DIR")).toBe(true);
  for (const value of [
    "ghp_inertFixture0123456789abcdefghijkl",
    "GHP_INERT_FIXTURE_01234",
    "archive_dir",
    "",
    null,
    7,
  ]) {
    expect(isSettingName(value)).toBe(false);
  }
});
