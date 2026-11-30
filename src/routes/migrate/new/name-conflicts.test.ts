/**
 * The review stage's name check and partial launch for a GHES destination,
 * with the server answered in-process. Covers the client state that decides
 * which repositories may launch; the server tests cover what is recorded.
 */
import { describe, expect, test } from "bun:test";
import type { IdentityPreflight, PreflightIdentity } from "$lib/migrate/ghes-evidence";
import type { TargetProfileView } from "./workflow.svelte";

(globalThis as unknown as { $state: <Value>(value: Value) => Value }).$state = (value) => value;
const { NewMigrationController, buildLaunchPlan } = await import("./workflow.svelte");
const { NameConflicts } = await import("./name-conflicts.svelte");

function identity(ref: string, kind: "user" | "team" = "user"): PreflightIdentity {
  return {
    ref,
    sourceKind:
      kind === "team" ? "ghe-migrator:bitbucket-server:team" : "ghe-migrator:bitbucket-server",
    kind,
    sourceLabel: ref,
    sourceRecognized: true,
    existing: ref,
    evidence: [],
    proposedTarget: ref,
    suggestedSeparate: `${ref}-bitbucket`,
    reservedLogin: false,
    decision: null,
  };
}

function preflight(overrides: Partial<IdentityPreflight> = {}): IdentityPreflight {
  return {
    targetProfileId: "ghes",
    host: "ghes.example",
    organization: "appliance-org",
    groups: [
      { group: "same-email", approvedBy: null, identities: [identity("jsmith")] },
      { group: "needs-review", approvedBy: null, identities: [identity("mlopez")] },
    ],
    repositories: [
      { source: "PROJ/api", refs: ["jsmith"] },
      { source: "PROJ/web", refs: ["jsmith", "mlopez"] },
      { source: "PROJ/docs", refs: [] },
    ],
    complete: true,
    sameDirectory: { enabled: true, revision: 3 },
    ...overrides,
  };
}

interface Call {
  url: string;
  body: Record<string, unknown>;
}

/** A fetch that answers each path from `routes` and records what was sent. */
function server(routes: Record<string, (body: Record<string, unknown>) => Response>) {
  const calls: Call[] = [];
  const send = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url, body });
    const route = routes[url];
    if (!route) throw new Error(`unexpected request ${url}`);
    return route(body);
  }) as unknown as typeof fetch;
  return { send, calls };
}

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const REQUEST = {
  sourceProvider: "bitbucket-server",
  targetProfileId: "ghes",
  targetOrg: "appliance-org",
  repos: ["PROJ/api", "PROJ/web", "PROJ/docs"],
};
const CHECK = "/api/migrate/identity-preflight";

describe("name check state", () => {
  test("starts with no check, and reports a checked preflight with its counts", async () => {
    const { send, calls } = server({ [CHECK]: () => json(preflight()) });
    const names = new NameConflicts(send);
    expect(names.check).toEqual({ status: "none" });
    expect([names.count, names.readiness, names.preflight]).toEqual([0, null, null]);
    const running = names.run(REQUEST);
    expect(names.check).toEqual({ status: "checking" });
    await running;
    expect(calls).toEqual([{ url: CHECK, body: REQUEST }]);
    expect(names.count).toBe(2);
    expect(names.readiness).toEqual({
      ready: ["PROJ/docs"],
      waiting: ["PROJ/api", "PROJ/web"],
      undecided: 2,
    });
  });

  test("a refused or failed check is shown as failed, never as no names", async () => {
    const refused = new NameConflicts(
      server({ [CHECK]: () => json({ error: "GHES user export listed no users" }, 502) }).send,
    );
    await refused.run(REQUEST);
    expect(refused.check).toEqual({ status: "failed", reason: "GHES user export listed no users" });
    const offline = new NameConflicts((async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch);
    await offline.run(REQUEST);
    expect(offline.check).toEqual({ status: "failed", reason: "network down" });
    const odd = new NameConflicts((async () => {
      throw "nope";
    }) as unknown as typeof fetch);
    await odd.run(REQUEST);
    expect(odd.check).toEqual({ status: "failed", reason: "The request failed" });
  });

  test("an answer for an earlier repository list is dropped", async () => {
    let release: (response: Response) => void = () => {};
    const responses = [
      new Promise<Response>((resolve) => (release = resolve)),
      Promise.resolve(json(preflight({ groups: [] }))),
    ];
    const names = new NameConflicts((async () => responses.shift()) as unknown as typeof fetch);
    const first = names.run(REQUEST);
    await names.run({ ...REQUEST, repos: ["PROJ/docs"] });
    release(json(preflight()));
    await first;
    expect(names.count).toBe(0);
    names.clear();
    expect(names.check).toEqual({ status: "none" });
    await names.again();
    expect(names.check).toEqual({ status: "none" });
  });

  test("a same-directory approval names the statement its check saw, and a refusal approves nothing", async () => {
    const refused = "Same directory changed for ghes.example. Check the names again.";
    const group = (revision: number): Partial<IdentityPreflight> => ({
      groups: [{ group: "same-directory", approvedBy: null, identities: [identity("mlopez")] }],
      sameDirectory: { enabled: true, revision },
    });
    let checks = 0;
    const { send, calls } = server({
      [CHECK]: () => json(preflight(group(++checks))),
      [`${CHECK}/approvals`]: (body) =>
        body.sameDirectoryRevision === 2
          ? json({ group: "same-directory", approvedBy: "casey", decided: [] })
          : json({ error: refused }, 409),
    });
    const names = new NameConflicts(send);
    await names.run(REQUEST);
    await names.approve("same-directory");
    expect(calls[1]?.body).toMatchObject({ group: "same-directory", sameDirectoryRevision: 1 });
    expect(names.error).toBe(refused);
    expect(names.preflight?.groups[0]).toMatchObject({
      approvedBy: null,
      identities: [{ decision: null }],
    });
    expect(names.saving).toBe(false);

    // Checking again reads the statement in force, and that is what the next approval names.
    await names.again();
    expect(names.error).toBe("");
    await names.approve("same-directory");
    expect(calls[3]?.body).toMatchObject({ group: "same-directory", sameDirectoryRevision: 2 });
    expect(names.preflight?.groups[0]?.approvedBy).toBe("casey");
  });

  test("approving a group records who approved and applies the server's saved decisions", async () => {
    const decision = { decision: "map", target: "jsmith", approvedBy: "casey" };
    const { send, calls } = server({
      [CHECK]: () => json(preflight()),
      [`${CHECK}/approvals`]: () =>
        json({ group: "same-email", approvedBy: "casey", decided: [{ ref: "jsmith", decision }] }),
    });
    const names = new NameConflicts(send);
    await names.approve("same-email");
    expect(calls).toEqual([]);
    await names.run(REQUEST);
    await names.approve("same-email");
    expect(calls[1]).toEqual({
      url: `${CHECK}/approvals`,
      body: {
        targetProfileId: "ghes",
        targetOrg: "appliance-org",
        group: "same-email",
        sameDirectoryRevision: 3,
      },
    });
    expect(names.preflight?.groups[0]).toMatchObject({
      approvedBy: "casey",
      identities: [{ decision }],
    });
    expect(names.preflight?.groups[1]).toMatchObject({
      approvedBy: null,
      identities: [{ decision: null }],
    });
    expect(names.readiness).toEqual({
      ready: ["PROJ/api", "PROJ/docs"],
      waiting: ["PROJ/web"],
      undecided: 1,
    });
    expect(names.saving).toBe(false);
  });

  test("decides a name, then overrides it from the decision the row showed", async () => {
    const { send, calls } = server({
      [CHECK]: () => json(preflight()),
      [`${CHECK}/decisions`]: (body) =>
        json({
          ref: body.sourceRef,
          decision: { decision: body.decision, target: body.targetLogin, approvedBy: "casey" },
        }),
    });
    const names = new NameConflicts(send);
    expect(await names.decide(identity("mlopez"), "map", "mlopez")).toBe(false);
    await names.run(REQUEST);
    const pending = names.preflight?.groups[1]?.identities[0];
    if (!pending) throw new Error("missing pending identity");
    expect(await names.decide(pending, "separate", "mlopez-bitbucket")).toBe(true);
    expect(calls[1]?.body).toEqual({
      targetProfileId: "ghes",
      targetOrg: "appliance-org",
      sourceKind: "ghe-migrator:bitbucket-server",
      sourceRef: "mlopez",
      decision: "separate",
      targetLogin: "mlopez-bitbucket",
    });
    const decided = names.preflight?.groups[1]?.identities[0];
    if (!decided) throw new Error("missing decided identity");
    await names.decide(decided, "map", "mlopez");
    expect(calls[2]?.body.previous).toEqual({ login: "mlopez-bitbucket", decision: "separate" });
    expect(names.preflight?.groups[1]?.identities[0]?.decision).toEqual({
      decision: "map",
      target: "mlopez",
      approvedBy: "casey",
    });
  });

  test("a refused decision keeps the row undecided and shows the server's reason", async () => {
    const { send } = server({
      [CHECK]: () => json(preflight()),
      [`${CHECK}/decisions`]: () =>
        json({ error: "root is reserved on GitHub. Choose another login to keep separate." }, 400),
      [`${CHECK}/approvals`]: () =>
        json({ error: "Choose a group that proposes a decision." }, 400),
    });
    const names = new NameConflicts(send);
    await names.run(REQUEST);
    expect(await names.decide(identity("mlopez"), "separate", "root")).toBe(false);
    expect(names.error).toBe("root is reserved on GitHub. Choose another login to keep separate.");
    await names.approve("needs-review");
    expect(names.error).toBe("Choose a group that proposes a decision.");
    expect(names.readiness?.undecided).toBe(2);
  });
});

describe("launch plan", () => {
  const options = {
    repositories: ["PROJ/api", "PROJ/web", "PROJ/docs"],
    label: "Start batch migration",
    host: "ghes.example",
  };
  const decided = (refs: string[]) =>
    preflight({
      groups: preflight().groups.map((group) => ({
        ...group,
        identities: group.identities.map((entry) =>
          refs.includes(entry.ref)
            ? {
                ...entry,
                decision: { decision: "map" as const, target: entry.ref, approvedBy: "casey" },
              }
            : entry,
        ),
      })),
    });

  test.each([
    ["no check", { status: "none" } as const, { blocked: false, status: "" }],
    [
      "a running check",
      { status: "checking" } as const,
      { blocked: true, status: "Checking names on ghes.example" },
    ],
    [
      "a failed check",
      { status: "failed", reason: "x" } as const,
      {
        blocked: false,
        status:
          "Names on ghes.example were not checked. The import stops if a name needs a decision.",
      },
    ],
  ])("%s launches every repository under the usual label", (_name, check, expected) => {
    expect(buildLaunchPlan({ ...options, check })).toEqual({
      repositories: options.repositories,
      waiting: [],
      label: "Start batch migration",
      ...expected,
    });
  });

  test("launches only repositories whose names are all decided and says what the rest wait for", () => {
    expect(
      buildLaunchPlan({ ...options, check: { status: "checked", preflight: preflight() } }),
    ).toEqual({
      repositories: ["PROJ/docs"],
      waiting: ["PROJ/api", "PROJ/web"],
      label: "Launch 1 repository",
      status: "2 wait for 2 undecided names",
      blocked: false,
    });
    expect(
      buildLaunchPlan({ ...options, check: { status: "checked", preflight: decided(["jsmith"]) } }),
    ).toMatchObject({
      repositories: ["PROJ/api", "PROJ/docs"],
      label: "Launch 2 repositories",
      status: "1 waits for 1 undecided name",
    });
  });

  test("keeps the launch action in place and says what to decide when nothing is ready", () => {
    const check = { status: "checked", preflight: preflight() } as const;
    expect(buildLaunchPlan({ ...options, repositories: ["PROJ/web"], check })).toEqual({
      repositories: [],
      waiting: ["PROJ/web"],
      label: "Start batch migration",
      status: "Decide 2 names to launch",
      blocked: true,
    });
  });

  test("launches everything under the usual label once every name is decided", () => {
    const check = { status: "checked", preflight: decided(["jsmith", "mlopez"]) } as const;
    expect(buildLaunchPlan({ ...options, check })).toMatchObject({
      repositories: options.repositories,
      waiting: [],
      label: "Start batch migration",
      status: "",
      blocked: false,
    });
  });
});

describe("GHES review and partial launch", () => {
  const GHES: TargetProfileView = {
    id: "ghes",
    platform: "ghes",
    displayName: "Appliance",
    apiUrl: "https://ghes.example/api/v3",
    webUrl: "https://ghes.example",
    organizations: ["appliance-org"],
    capabilities: [{ sourceProvider: "bitbucket-server", status: "ready", reasons: [] }],
    executionReady: true,
    executionReadySources: [],
  };
  const DATA = {
    allowCredentialOverride: true,
    targetProfiles: [GHES],
    activeMigrations: 0,
    maxConcurrent: 4,
    bitbucketSourceApiUrl: "https://bitbucket.example",
    bitbucketSourceAuthReady: true,
    bitbucketProjectKeys: ["PROJ"],
  };

  function review(routes: Parameters<typeof server>[0], mode: "single" | "batch" = "batch") {
    const { send, calls } = server(routes);
    const navigations: string[] = [];
    const controller = new NewMigrationController({
      getData: () => DATA as never,
      navigate: (path) => {
        navigations.push(path);
      },
      fetch: send,
    });
    controller.selectSourceProvider("bitbucket-server");
    controller.selectTargetProfile("ghes");
    controller.mode = mode;
    controller.repoInput = "api\nweb\ndocs";
    controller.sourceRepoName = "web";
    for (let step = 0; step < 5; step += 1) controller.goForward();
    return { controller, calls, navigations };
  }
  const submit = { preventDefault() {} } as unknown as Event;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  test("checks names on opening review and launches only the ready repositories", async () => {
    const { controller, calls, navigations } = review({
      [CHECK]: () => json(preflight()),
      "/api/migrate/batches": () => json({ id: "batch-7" }, 201),
    });
    expect(controller.stage).toBe("review");
    expect(controller.launchPlan).toMatchObject({
      blocked: true,
      status: "Checking names on ghes.example",
    });
    await settle();
    expect(calls[0]).toEqual({
      url: CHECK,
      body: {
        sourceProvider: "bitbucket-server",
        sourceApiUrl: "https://bitbucket.example",
        targetProfileId: "ghes",
        targetOrg: "appliance-org",
        repos: ["PROJ/api", "PROJ/web", "PROJ/docs"],
      },
    });
    expect(controller.launchPlan).toMatchObject({
      label: "Launch 1 repository",
      status: "2 wait for 2 undecided names",
    });

    await controller.handleSubmit(submit);
    expect(calls[1]?.url).toBe("/api/migrate/batches");
    expect(calls[1]?.body.repos).toEqual(["PROJ/docs"]);
    // The waiting repositories stay listed on review instead of being left behind.
    expect(navigations).toEqual([]);
    expect(controller.launched).toEqual({ count: 1, href: "/migrate/batches/batch-7" });
    expect(controller.validRepos).toEqual(["PROJ/api", "PROJ/web"]);
    expect(controller.launchPlan).toMatchObject({
      repositories: [],
      blocked: true,
      status: "Decide 2 names to launch",
    });

    await controller.handleSubmit(submit);
    expect(controller.error).toBe("Decide 2 names to launch.");
    expect(calls).toHaveLength(2);
  });

  test("a single repository with an undecided name cannot launch until it is decided", async () => {
    const { controller, calls, navigations } = review(
      {
        [CHECK]: () =>
          json(preflight({ repositories: [{ source: "PROJ/web", refs: ["mlopez"] }] })),
        [`${CHECK}/decisions`]: (body) =>
          json({
            ref: body.sourceRef,
            decision: { decision: "map", target: "mlopez", approvedBy: "casey" },
          }),
        [`${CHECK}/approvals`]: () =>
          json({
            group: "same-email",
            approvedBy: "casey",
            decided: [
              {
                ref: "jsmith",
                decision: { decision: "map", target: "jsmith", approvedBy: "casey" },
              },
            ],
          }),
        "/api/migrate": () => json({ id: "migration-9" }, 201),
      },
      "single",
    );
    await settle();
    expect(calls[0]?.body.repos).toEqual(["PROJ/web"]);
    expect(controller.launchPlan).toMatchObject({ blocked: true, label: "Start migration" });
    const pending = controller.names.preflight?.groups[1]?.identities[0];
    if (!pending) throw new Error("missing pending identity");
    await controller.names.decide(pending, "map", "mlopez");
    await controller.names.approve("same-email");
    expect(controller.launchPlan).toMatchObject({
      blocked: false,
      status: "",
      label: "Start migration",
    });
    await controller.handleSubmit(submit);
    expect(navigations).toEqual(["/migrate/migration-9"]);
    expect(controller.launched).toBeNull();
  });

  test("a check that could not run does not block the launch, and going back checks again", async () => {
    let attempts = 0;
    const { controller, calls } = review({
      [CHECK]: () => {
        attempts += 1;
        return attempts === 1
          ? json({ error: "Could not compare source names with GHES." }, 502)
          : json(preflight({ groups: [] }));
      },
    });
    await settle();
    expect(controller.names.check).toEqual({
      status: "failed",
      reason: "Could not compare source names with GHES.",
    });
    expect(controller.launchPlan).toMatchObject({
      blocked: false,
      repositories: ["PROJ/api", "PROJ/web", "PROJ/docs"],
    });
    controller.goBack();
    controller.goForward();
    await settle();
    expect(calls).toHaveLength(2);
    expect(controller.names.count).toBe(0);
    expect(controller.launchPlan).toMatchObject({ blocked: false, status: "" });
  });
});
