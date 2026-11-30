/**
 * Characterization of the review stage for a GHEC destination, pinned before
 * the GHES name preflight was added. A GHEC launch checks no names: it makes no
 * request until launch, sends every valid repository in one request and keeps
 * its launch wording. Names on GHEC are mannequins, reattributed after import.
 */
import { describe, expect, test } from "bun:test";
import type { TargetProfileView } from "./workflow.svelte";

(globalThis as unknown as { $state: <Value>(value: Value) => Value }).$state = (value) => value;
const { NewMigrationController } = await import("./workflow.svelte");

const GHEC: TargetProfileView = {
  id: "ghec",
  platform: "ghec",
  displayName: "GitHub Enterprise Cloud",
  apiUrl: "https://api.github.com",
  webUrl: "https://github.com",
  organizations: ["engineering"],
  capabilities: [],
  executionReady: true,
  executionReadySources: [],
};

const DATA = {
  sourceAuth: { mode: "pat", hasEnvPat: true },
  targetAuth: { mode: "pat", hasEnvPat: true },
  allowCredentialOverride: true,
  formDefaults: { sourceOrgs: ["platform"], sourceApiUrl: "https://api.github.com" },
  targetProfiles: [GHEC],
  activeMigrations: 0,
  maxConcurrent: 4,
  bitbucketSourceApiUrl: "https://bitbucket.example",
  bitbucketSourceAuthReady: true,
  bitbucketMigrationReady: true,
  bitbucketProjectKeys: ["PROJ"],
};

function ghecController(provider: "github" | "bitbucket-server") {
  const calls: { url: string; body: unknown }[] = [];
  const navigations: string[] = [];
  const controller = new NewMigrationController({
    getData: () => DATA as never,
    navigate: (path) => {
      navigations.push(path);
    },
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ id: "batch-1" }), { status: 201 });
    }) as unknown as typeof fetch,
  });
  controller.selectSourceProvider(provider);
  controller.selectTargetProfile("ghec");
  controller.mode = "batch";
  controller.repoInput = "api\nweb\ndocs";
  return { controller, calls, navigations };
}

const submit = { preventDefault() {} } as unknown as Event;

describe("GHEC review and launch", () => {
  test.each([
    ["github", "platform"],
    ["bitbucket-server", "PROJ"],
  ] as const)(
    "a %s batch to GHEC launches every repository in one request",
    async (provider, namespace) => {
      const { controller, calls, navigations } = ghecController(provider);
      for (let step = 0; step < 5; step += 1) controller.goForward();
      expect(controller.stage).toBe("review");
      // Reaching review asks the server nothing.
      expect(calls).toEqual([]);
      expect(controller.reviewModel.launchLabel).toBe("Start batch migration");
      expect(controller.reviewModel.repositoryCount).toBe(3);

      await controller.handleSubmit(submit);
      expect(calls.map((call) => call.url)).toEqual(["/api/migrate/batches"]);
      expect(calls[0]?.body).toMatchObject({
        sourceProvider: provider,
        targetProfileId: "ghec",
        targetOrg: "engineering",
        repos: [`${namespace}/api`, `${namespace}/web`, `${namespace}/docs`],
      });
      expect(navigations).toEqual(["/migrate/batches/batch-1"]);
    },
  );
});
