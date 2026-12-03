/**
 * Characterizes how page data exposes configured source scopes: lists split on
 * commas and whitespace, keep their order and duplicates, and an unset value is
 * an empty list.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { profileCatalog } from "$lib/server/application/profiles/catalog";
import { initStore } from "$lib/server/core/db";
import { DOMAIN_STORES } from "$lib/server/schemas";
import { load as loadLayout } from "./+layout.server";

const KEYS = [
  "GITLAB_SOURCE_GROUPS",
  "BITBUCKET_SOURCE_PROJECTS",
  "BITBUCKET_SOURCE_URL",
  "BITBUCKET_SOURCE_USERNAME",
  "BITBUCKET_SOURCE_TOKEN",
] as const;
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  process.env.BITBUCKET_SOURCE_URL = "https://bitbucket.example";
  process.env.BITBUCKET_SOURCE_USERNAME = "fixture";
  process.env.BITBUCKET_SOURCE_TOKEN = "fixture";
  initStore(":memory:", DOMAIN_STORES);
});

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

async function layoutData() {
  const data = await loadLayout({ locals: { authEnabled: false } } as Parameters<
    typeof loadLayout
  >[0]);
  if (!data || !("gitlabNamespaces" in data)) throw new Error("Expected administrator layout");
  return data;
}

function profileSetup() {
  const data = profileCatalog(new URL("http://localhost/profile"), {
    authEnabled: false,
  } as App.Locals);
  if (!data.profileSetup) throw new Error("Expected administrator profile setup");
  return data.profileSetup;
}

test("unset scopes are empty lists", async () => {
  delete process.env.GITLAB_SOURCE_GROUPS;
  delete process.env.BITBUCKET_SOURCE_PROJECTS;
  const layout = await layoutData();
  expect(layout.gitlabNamespaces).toEqual([]);
  expect(layout.bitbucketProjectKeys).toEqual([]);
  expect(
    profileSetup().connections.find((source) => source.provider === "bitbucket-server")
      ?.suggestions,
  ).toEqual([]);
});

test("scopes split on commas and whitespace and keep order and duplicates", async () => {
  process.env.GITLAB_SOURCE_GROUPS = " group/a,\n group/b ,,group/a ";
  process.env.BITBUCKET_SOURCE_PROJECTS = "PROJ\tOPS,PROJ";
  const layout = await layoutData();
  expect(layout.gitlabNamespaces).toEqual(["group/a", "group/b", "group/a"]);
  expect(layout.bitbucketProjectKeys).toEqual(["PROJ", "OPS", "PROJ"]);
  expect(
    profileSetup().connections.find((source) => source.provider === "bitbucket-server")
      ?.suggestions,
  ).toEqual(["PROJ", "OPS", "PROJ"]);
});

test("omits a source without credentials", () => {
  delete process.env.BITBUCKET_SOURCE_TOKEN;
  expect(
    profileSetup().connections.some((source) =>
      source.apiUrl.startsWith("https://bitbucket.example"),
    ),
  ).toBe(false);
});
