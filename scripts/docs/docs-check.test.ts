import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CONFIG_CATALOG } from "../../src/lib/server/core/config/catalog";

const root = resolve(import.meta.dir, "../..");
const catalogPath = "src/lib/server/core/config/catalog.ts";
let fixture: string;
let envExample: string;

beforeAll(async () => {
  fixture = mkdtempSync(join(tmpdir(), "docs-check-"));
  envExample = await Bun.file(join(root, ".env.example")).text();
  const files = {
    "scripts/docs/docs-check.ts": Bun.file(join(root, "scripts/docs/docs-check.ts")),
    [catalogPath]: Bun.file(join(root, catalogPath)),
    "package.json": "{}",
    "docs/api.md": "The migration list accepts `q`. Batch fields are `repos` and `items`.",
    "docs/configuration.md": Object.keys(CONFIG_CATALOG)
      .map((name) => `| \`${name}\` |`)
      .join("\n"),
    "src/routes/api/migrate/+server.ts": 'searchParams.get("q"); searchPaginated();',
    "src/lib/server/migrate/schemas.ts": "type Batch = { repos?: string[]; items?: string[] };",
  };
  for (const [path, contents] of Object.entries(files)) {
    const destination = join(fixture, path);
    mkdirSync(dirname(destination), { recursive: true });
    await Bun.write(destination, contents);
  }
});

afterAll(() => rmSync(fixture, { force: true, recursive: true }));

async function check(example: string) {
  await Bun.write(join(fixture, ".env.example"), example);
  return Bun.spawnSync([process.execPath, "--no-env-file", "scripts/docs/docs-check.ts"], {
    cwd: fixture,
  });
}

test("docs check accepts the checked-in environment example", async () => {
  const result = await check(envExample);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
});

test.each([
  "MIGRATION_RETENTION_ROWS",
  "MIGRATION_RETENTION_DAYS",
  "PROFILE_RETENTION_DAYS",
  "PROFILE_RETENTION_RUNS",
] as const)("docs check rejects a missing %s example", async (name) => {
  const withoutExample = envExample.replace(new RegExp(`^# ${name}=.*$`, "m"), "");
  expect(withoutExample).not.toBe(envExample);
  const result = await check(withoutExample);
  expect(result.exitCode, result.stderr.toString()).toBe(1);
  expect(result.stderr.toString()).toContain(
    `.env.example default for ${name} must be ${CONFIG_CATALOG[name].default}`,
  );
});
