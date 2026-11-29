import { describe, expect, test } from "bun:test";
import { environmentReads, isExempt } from "../../scripts/checks/config-reads";

describe("configuration read check", () => {
  test.each([
    ["const token = process.env.TOKEN;", "reads process.env"],
    ['const token = process["env"].TOKEN;', "reads process.env"],
    ["const token = globalThis.process.env.TOKEN;", "reads process.env"],
    ["const { env } = process;", "destructures process.env"],
    ["const token = Bun.env.TOKEN;", "reads Bun.env"],
    ["const token = import.meta.env.VITE_TOKEN;", "reads import.meta.env"],
    ['import { env } from "node:process";', "imports env from process"],
    ['import { argv, env as settings } from "process";', "imports env from process"],
    ['import { env } from "$env/dynamic/private";', "imports a SvelteKit $env module"],
  ])("flags %s", (source, reason) => {
    expect(environmentReads(`// fixture\n${source}`)).toEqual([{ line: 2, reason }]);
  });

  test.each([
    ['import {\n  argv,\n  env,\n} from "node:process";', 4, "imports env from process"],
    ['import {\n  env as settings,\n} from "process";', 3, "imports env from process"],
    ["const {\n  env,\n} = process;", 3, "destructures process.env"],
    ["const {\n  env: settings,\n} = globalThis.process;", 3, "destructures process.env"],
  ])("flags multiline read %#", (source, line, reason) => {
    expect(environmentReads(`// fixture\n${source}`)).toEqual([{ line, reason }]);
  });

  test("ignores multiline imports without env", () => {
    expect(environmentReads('import {\n  argv,\n  cwd,\n} from "node:process";')).toEqual([]);
  });

  test("ignores settings read through the config module", () => {
    expect(
      environmentReads(
        'import { config } from "$lib/server/core/config";\nconst port = config.targets.ghes.sshPort();\nconst environment = { HOME: "/tmp" };',
      ),
    ).toEqual([]);
  });

  test("exempts only the config module, tests and the test preload", () => {
    expect(isExempt("src/lib/server/core/config/environment.ts")).toBe(true);
    expect(isExempt("src/lib/server/core/auth.test.ts")).toBe(true);
    expect(isExempt("src/test-setup.ts")).toBe(true);
    expect(isExempt("src/lib/server/core/config-issue.ts")).toBe(false);
    expect(isExempt("src/routes/+layout.server.ts")).toBe(false);
    expect(isExempt("src/bin/profile-analyzer.ts")).toBe(false);
  });
});
