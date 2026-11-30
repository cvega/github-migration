import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { closeStore, initStore } from "$lib/server/core/db";
import {
  getSameDirectory,
  listGroupApprovals,
  recordPreflightIdentity,
  setSameDirectory,
} from "$lib/server/migrate/database/identity-groups";
import { listIdentityMappings } from "$lib/server/migrate/database/identity-mappings";
import { sourceIdentityRef } from "$lib/server/migrate/source-identity";
import { DOMAIN_STORES } from "$lib/server/schemas";
import { POST as preflight } from "./+server";
import { POST as approve } from "./approvals/+server";
import { POST as decide } from "./decisions/+server";

const keys = ["GHES_TARGET_API_URL", "GHES_TARGET_ORG"] as const;
const original = new Map(keys.map((key) => [key, process.env[key]]));
const api = "https://ghes.example/api/v3";
const USER = "ghe-migrator:gitlab";
const key = "https://gitlab.example/jsmith";

beforeEach(() => {
  initStore(":memory:", [...DOMAIN_STORES]);
  process.env.GHES_TARGET_API_URL = "https://ghes.example";
  process.env.GHES_TARGET_ORG = "acme";
});
afterEach(() => {
  closeStore();
  for (const name of keys) {
    const value = original.get(name);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

type Handler = typeof preflight | typeof approve | typeof decide;

async function post(handler: Handler, body: unknown, contentType = "application/json") {
  const response = await handler({
    locals: { authEnabled: false },
    request: new Request("http://localhost/api/migrate/identity-preflight", {
      method: "POST",
      headers: { "content-type": contentType },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  } as never);
  return { status: response.status, body: await response.json() };
}

describe("identity preflight routes", () => {
  test.each([
    ["the check", preflight],
    ["a group approval", approve],
    ["a decision", decide],
  ] as const)("%s accepts only a JSON object", async (_name, handler) => {
    expect(await post(handler, "target=ghes", "application/x-www-form-urlencoded")).toEqual({
      status: 415,
      body: { error: "Content-Type must be application/json" },
    });
    expect(await post(handler, "[]")).toEqual({
      status: 400,
      body: { error: "Request body must be a JSON object" },
    });
  });

  test("the check refuses a request that could not launch, with the admission reason", async () => {
    const { status, body } = await post(preflight, {
      sourceProvider: "gitlab",
      targetProfileId: "ghes",
      targetOrg: "acme",
      repos: ["group/project"],
    });
    expect(status).toBe(400);
    expect(body.error).toBe("Source API URL is invalid");
  });

  test("approves a group and decides a name through the JSON routes", async () => {
    recordPreflightIdentity({
      targetApiUrl: api,
      targetOrg: "acme",
      sourceKind: USER,
      sourceIdentity: key,
      group: "same-email",
      proposedLogin: "jsmith",
    });
    const ref = sourceIdentityRef(USER, key);
    const scope = { targetProfileId: "ghes", targetOrg: "acme" };
    const approved = await post(approve, { ...scope, group: "same-email" });
    expect(approved).toEqual({
      status: 200,
      body: {
        group: "same-email",
        approvedBy: "an unauthenticated administrator",
        decided: [
          {
            ref,
            decision: {
              decision: "map",
              target: "jsmith",
              approvedBy: "an unauthenticated administrator",
            },
          },
        ],
      },
    });
    const overridden = await post(decide, {
      ...scope,
      sourceKind: USER,
      sourceRef: ref,
      decision: "separate",
      targetLogin: "jsmith-gitlab",
      previous: { login: "jsmith", decision: "map" },
    });
    expect(overridden.status).toBe(200);
    expect(overridden.body.decision).toMatchObject({
      decision: "separate",
      target: "jsmith-gitlab",
    });
    // The response names the row by ref; the exact key stays on the server.
    expect(JSON.stringify([approved.body, overridden.body])).not.toContain(key);
    expect(listIdentityMappings(api, "acme")).toMatchObject([
      { sourceIdentity: key, targetLogin: "jsmith-gitlab", decision: "separate" },
    ]);
  });

  test("the approval route answers 409 to a same-directory approval for a statement that changed", async () => {
    const scope = { targetProfileId: "ghes", targetOrg: "acme", group: "same-directory" };
    setSameDirectory(api, true, "casey");
    const seen = getSameDirectory(api).revision;
    recordPreflightIdentity({
      targetApiUrl: api,
      targetOrg: "acme",
      sourceKind: USER,
      sourceIdentity: key,
      group: "same-directory",
      proposedLogin: "jsmith",
    });
    setSameDirectory(api, false, "robin");
    setSameDirectory(api, true, "robin");
    expect(await post(approve, { ...scope, sameDirectoryRevision: seen })).toEqual({
      status: 409,
      body: { error: "Same directory changed for ghes.example. Check the names again." },
    });
    expect(listGroupApprovals(api, "acme").size).toBe(0);
    expect(listIdentityMappings(api, "acme")).toMatchObject([{ targetLogin: null }]);
    const current = getSameDirectory(api).revision;
    expect(await post(approve, { ...scope, sameDirectoryRevision: current })).toMatchObject({
      status: 200,
      body: { group: "same-directory", decided: [] },
    });
  });
});
