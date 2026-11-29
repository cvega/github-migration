/**
 * Characterizes how page data exposes configured source scopes: lists split on
 * commas and whitespace, keep their order and duplicates, and an unset value is
 * an empty list.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { initStore } from "$lib/server/core/db";
import { DOMAIN_STORES } from "$lib/server/schemas";
import { load as loadLayout } from "./+layout.server";
import { load as loadProfiles } from "./profile/+page.server";

const KEYS = ["GITLAB_SOURCE_NAMESPACE", "BITBUCKET_SERVER_PROJECT_KEYS"] as const;
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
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
  const data = loadProfiles({
    url: new URL("http://localhost/profile"),
    locals: { authEnabled: false },
  } as unknown as Parameters<typeof loadProfiles>[0]);
  if (!data || !("profileSetup" in data) || !data.profileSetup) {
    throw new Error("Expected administrator profile setup");
  }
  return data.profileSetup;
}

test("unset scopes are empty lists", async () => {
  for (const key of KEYS) delete process.env[key];
  const layout = await layoutData();
  expect(layout.gitlabNamespaces).toEqual([]);
  expect(layout.bitbucketProjectKeys).toEqual([]);
  expect(profileSetup().bitbucketProjectKeys).toEqual([]);
});

test("scopes split on commas and whitespace and keep order and duplicates", async () => {
  process.env.GITLAB_SOURCE_NAMESPACE = " group/a,\n group/b ,,group/a ";
  process.env.BITBUCKET_SERVER_PROJECT_KEYS = "PROJ\tOPS,PROJ";
  const layout = await layoutData();
  expect(layout.gitlabNamespaces).toEqual(["group/a", "group/b", "group/a"]);
  expect(layout.bitbucketProjectKeys).toEqual(["PROJ", "OPS", "PROJ"]);
  expect(profileSetup().bitbucketProjectKeys).toEqual(["PROJ", "OPS", "PROJ"]);
});
