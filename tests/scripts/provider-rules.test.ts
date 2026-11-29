import { describe, expect, test } from "bun:test";
import { isProviderModule, providerComparisons } from "../../scripts/checks/provider-rules";

describe("provider rule check", () => {
  test.each([
    ['if (provider === "gitlab") return;', "compares with a provider name"],
    ["if (run.sourceProvider !== 'github') return;", "compares with a provider name"],
    ['const bitbucket = "bitbucket-server" == provider;', "compares with a provider name"],
    ['{#if controller.sourceProvider === "github"}', "compares with a provider name"],
    ['    case "bitbucket-server":', "switches on a provider name"],
    ['if (["gitlab", "bitbucket-server"].includes(provider)) {}', "lists provider names"],
    ['if (provider ===\n  "gitlab") return;', "compares with a provider name"],
    ["if (run.sourceProvider !=\r\n  'github') return;", "compares with a provider name"],
    ['if ("bitbucket-server"\n  !== provider) return;', "compares with a provider name"],
    ['case\n  "gitlab":', "switches on a provider name"],
    ['if ([\n  "gitlab",\n  "bitbucket-server",\n].includes(provider)) {}', "lists provider names"],
  ])("flags %s", (source, reason) => {
    expect(providerComparisons(`// fixture\n${source}`)).toEqual([{ line: 2, reason }]);
  });

  test("reports one finding per matching line in source order", () => {
    const source = [
      'case "gitlab":',
      '  if (provider === "github" || backup === "github") return;',
      "  if (provider ===",
      '    "bitbucket-server") return;',
    ].join("\n");
    expect(providerComparisons(source)).toEqual([
      { line: 1, reason: "switches on a provider name" },
      { line: 2, reason: "compares with a provider name" },
      { line: 3, reason: "compares with a provider name" },
    ]);
  });

  test("ignores provider names used as keys, values and types", () => {
    expect(
      providerComparisons(
        [
          'const starters = { github: a, gitlab: b, "bitbucket-server": c };',
          'getSourceProviderAdapter("gitlab").isValidNamespace(path);',
          'type Exporter = Exclude<SourceProvider, "github">;',
          'const state = route.status === "paused";',
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  test("exempts only provider modules and tests", () => {
    expect(isProviderModule("src/lib/source-provider.ts")).toBe(true);
    expect(isProviderModule("src/lib/source/inventory.ts")).toBe(true);
    expect(isProviderModule("src/lib/server/source/gitlab/client.ts")).toBe(true);
    expect(isProviderModule("src/lib/server/migrate/executors/gitlab-to-ghec.ts")).toBe(true);
    expect(isProviderModule("src/lib/server/migrate/exporters/bitbucket.ts")).toBe(true);
    expect(isProviderModule("src/lib/server/application/migration-policy.test.ts")).toBe(true);
    expect(isProviderModule("src/lib/server/migrate/exporters/worker.ts")).toBe(false);
    expect(isProviderModule("src/lib/server/migrate/executors/registry.ts")).toBe(false);
    expect(isProviderModule("src/lib/server/application/adapters/source-providers.ts")).toBe(false);
    expect(isProviderModule("src/routes/migrate/new/workflow.svelte.ts")).toBe(false);
  });
});
