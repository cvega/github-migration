import { afterEach, beforeEach, expect, test } from "bun:test";
import { CONFIG_CATALOG } from "$lib/server/core/config/catalog";
import { setupSourceGroups } from "./setup-sources.server";

const sourceSettings = Object.keys(CONFIG_CATALOG).filter((name) =>
  /^(GITHUB|GITLAB|BITBUCKET)_(CLOUD_)?SOURCE_/.test(name),
);
const original = new Map<string, string | undefined>();

beforeEach(() => {
  for (const name of sourceSettings) {
    original.set(name, process.env[name]);
    delete process.env[name];
  }
});

afterEach(() => {
  for (const [name, value] of original) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  original.clear();
});

test("omits unconnected editions and vendors, including the empty state", () => {
  expect(setupSourceGroups()).toEqual([]);

  Object.assign(process.env, {
    GITHUB_CLOUD_SOURCE_TOKEN: "fixture",
    GITLAB_SOURCE_URL: "https://gitlab.example",
    BITBUCKET_CLOUD_SOURCE_USERNAME: "fixture",
    BITBUCKET_SOURCE_URL: "https://bitbucket.example",
    BITBUCKET_SOURCE_USERNAME: "fixture",
    BITBUCKET_SOURCE_TOKEN: "fixture",
  });
  const groups = setupSourceGroups();
  expect(groups.map(({ name }) => name)).toEqual(["GitHub", "Bitbucket"]);
  expect(groups.flatMap(({ sources }) => sources.map(({ label }) => label))).toEqual([
    "GitHub.com",
    "Bitbucket Data Center",
  ]);
});

test("keeps both connected editions of one vendor in cloud-first order", () => {
  Object.assign(process.env, {
    GITHUB_CLOUD_SOURCE_URL: "https://api.residency.ghe.com",
    GITHUB_CLOUD_SOURCE_TOKEN: "fixture",
    GITHUB_SOURCE_URL: "https://ghes.example",
    GITHUB_SOURCE_TOKEN: "fixture",
  });
  const groups = setupSourceGroups();
  expect(groups.map(({ name }) => name)).toEqual(["GitHub"]);
  expect(groups[0]?.sources.map(({ label }) => label)).toEqual([
    "GHE.com",
    "GitHub Enterprise Server",
  ]);
});
