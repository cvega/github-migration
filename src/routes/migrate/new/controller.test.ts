/**
 * Characterization tests for the new-migration wizard controller. They pin the
 * route, configuration and review behavior the step components rely on, so the
 * controller can be split into step modules without changing what operators see.
 */
import { describe, expect, test } from "bun:test";
import { BITBUCKET_CLOUD_API_URL } from "$lib/source/editions";
import type { TargetProfileView } from "./workflow.svelte";

(globalThis as unknown as { $state: <Value>(value: Value) => Value }).$state = (value) => value;
const { NewMigrationController } = await import("./workflow.svelte");

type Capability = TargetProfileView["capabilities"][number];

function ghecProfile(overrides: Partial<TargetProfileView> = {}): TargetProfileView {
  return {
    id: "ghec",
    platform: "ghec",
    displayName: "GitHub Enterprise Cloud",
    apiUrl: "https://api.github.com",
    webUrl: "https://github.com",
    organizations: ["engineering", "archive"],
    capabilities: [],
    executionReady: true,
    visibility: { allowed: ["internal", "private"], preselected: "internal" },
    executionReadySources: [],
    ...overrides,
  };
}

function ghesProfile(capabilities: Capability[] = []): TargetProfileView {
  return {
    id: "ghes",
    platform: "ghes",
    displayName: "Appliance",
    apiUrl: "https://ghes.example/api/v3",
    webUrl: "https://ghes.example",
    organizations: ["appliance-org"],
    capabilities,
    executionReady: capabilities.some((capability) => capability.status === "ready"),
    visibility: { allowed: ["internal", "private"], preselected: "internal" },
    executionReadySources: [],
  };
}

type Data = Record<string, unknown>;

function baseData(overrides: Data = {}): Data {
  return {
    sourceAuth: { mode: "pat", hasEnvPat: true },
    targetAuth: { mode: "pat", hasEnvPat: true },
    formDefaults: { sourceOrgs: ["platform"], sourceApiUrl: "https://api.github.com" },
    targetProfiles: [ghecProfile()],
    activeMigrations: 0,
    maxConcurrent: 4,
    gitlabSourceApiUrl: "https://gitlab.example/api/v4",
    gitlabSourceAuthReady: true,
    gitlabNamespaces: ["group/sub"],
    bitbucketSourceApiUrl: "https://bitbucket.example",
    bitbucketSourceAuthReady: true,
    bitbucketProjectKeys: ["PROJ"],
    ...overrides,
  };
}

interface FetchCall {
  url: string;
  init: RequestInit;
}

function controllerFixture(data: Data = baseData(), response?: () => Response | Promise<Response>) {
  const calls: FetchCall[] = [];
  const navigations: string[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (!response) throw new Error("unexpected fetch");
    return response();
  }) as unknown as typeof fetch;
  const controller = new NewMigrationController({
    getData: () => data as never,
    navigate: (path) => {
      navigations.push(path);
    },
    fetch: fetcher,
  });
  return { controller, calls, navigations };
}

function submitEvent() {
  let prevented = false;
  return {
    event: {
      preventDefault() {
        prevented = true;
      },
    } as unknown as Event,
    prevented: () => prevented,
  };
}

describe("new migration controller: route stage", () => {
  test("starts on the route stage with environment auth defaults", () => {
    const { controller } = controllerFixture(
      baseData({ sourceAuth: { mode: "github-app" }, targetAuth: { hasEnvPat: true } }),
    );
    expect(controller.workflowPosition).toEqual({
      stage: "route",
      configurationStep: "repositories",
    });
    expect(controller.targetEnvPat).toBe(true);
    expect(controller.targetEnvApp).toBe(false);
  });

  test("blocks the route stage until a source and an available destination are chosen", () => {
    const { controller } = controllerFixture();
    expect(controller.goForward()).toBe(false);
    expect(controller.issues).toEqual([
      { step: "route", field: "sourceProvider", message: "Choose a source platform." },
    ]);
    controller.selectSourceProvider("github");
    expect(controller.issues).toEqual([]);
    expect(controller.goForward()).toBe(false);
    expect(controller.issues[0]?.message).toBe("Choose an available destination.");
    controller.targetProfileId = "missing";
    expect(controller.goForward()).toBe(false);
    expect(controller.issues[0]?.message).toBe("Choose an available destination.");
  });

  test("selecting a source resets namespace, URL and override state", () => {
    const { controller } = controllerFixture();
    controller.overrideSourceOrg = true;
    controller.selectSourceProvider("gitlab");
    expect(controller.sourceApiUrl).toBe("https://gitlab.example/api/v4");
    expect(controller.sourceOrg).toBe("group/sub");
    expect(controller.overrideSourceOrg).toBe(false);
    expect(controller.sourceOrgs).toEqual(["group/sub"]);
    expect(controller.gitlabNamespaces).toEqual(["group/sub"]);
    expect(controller.bitbucketProjectKeys).toEqual(["PROJ"]);
    expect(controller.githubSourceOrgs).toEqual(["platform"]);
  });

  test("clears an incompatible destination when the source changes", () => {
    const data = baseData({
      targetProfiles: [
        ghecProfile(),
        ghesProfile([{ sourceProvider: "gitlab", status: "ready", reasons: [] }]),
      ],
    });
    const { controller } = controllerFixture(data);
    controller.selectSourceProvider("gitlab");
    controller.selectTargetProfile("ghes");
    expect(controller.targetOrg).toBe("appliance-org");
    controller.selectSourceProvider("github");
    expect(controller.targetProfileId).toBe("");
    expect(controller.targetOrg).toBe("");

    controller.selectTargetProfile("ghec");
    controller.selectSourceProvider("gitlab");
    expect(controller.targetProfileId).toBe("ghec");
    expect(controller.targetOrg).toBe("engineering");
  });

  test("offers only destinations the source can migrate to", () => {
    const data = baseData({
      targetProfiles: [ghecProfile(), ghesProfile()],
    });
    const { controller } = controllerFixture(data);
    expect(controller.targetProfiles).toEqual([]);
    controller.selectSourceProvider("github");
    expect(controller.targetProfiles.map((profile) => profile.id)).toEqual(["ghec"]);
    controller.selectSourceProvider("gitlab");
    expect(controller.targetProfiles.map((profile) => profile.id)).toEqual(["ghec", "ghes"]);
    expect(controller.configuredTargetProfiles).toHaveLength(2);
  });

  test("describes destination readiness for each source", () => {
    const blocked = ghesProfile([
      { sourceProvider: "gitlab", status: "blocked", reasons: [{ message: "Exporter missing" }] },
    ]);
    const unexplained = ghesProfile([{ sourceProvider: "gitlab", status: "blocked", reasons: [] }]);
    const notReadyCloud = ghecProfile({ executionReady: false });
    const { controller } = controllerFixture(baseData({ targetProfiles: [blocked] }));

    expect(controller.targetReadiness(ghecProfile())).toBe("source platform required");
    expect(controller.targetRouteReadiness(ghecProfile())).toBe("Choose a source platform first");

    controller.selectSourceProvider("github");
    expect(controller.targetReadiness(blocked)).toBe("not supported for GitHub");
    expect(controller.targetRouteReadiness(blocked)).toBe("Not supported for GitHub");
    expect(controller.targetReadiness(ghecProfile())).toBeNull();
    expect(controller.targetReadiness(notReadyCloud)).toBe("target credentials required");
    expect(controller.targetRouteReadiness(notReadyCloud)).toBe(
      "Missing GitHub target authentication",
    );

    controller.selectSourceProvider("gitlab");
    expect(controller.targetReadiness(blocked)).toBe("Exporter missing");
    expect(controller.targetRouteReadiness(blocked)).toBe("Exporter missing");
    expect(controller.targetReadiness(unexplained)).toBe("migration configuration required");
    expect(controller.targetRouteReadiness(unexplained)).toBe("Migration configuration required");
    const ready = ghesProfile([{ sourceProvider: "gitlab", status: "ready", reasons: [] }]);
    expect(controller.targetReadiness(ready)).toBeNull();
    expect(controller.targetRouteReadiness(ready)).toBeNull();
    expect(controller.targetDisplayName(ready)).toBe("GitHub Enterprise Server");
    expect(controller.targetDisplayName(ghecProfile())).toBe("GitHub Enterprise Cloud");
  });

  test("uses the configured Bitbucket edition when both appear in destination capabilities", () => {
    const server = ghesProfile([
      {
        sourceProvider: "bitbucket-server",
        sourceEdition: "bitbucket-cloud",
        status: "blocked",
        reasons: [{ message: "Cloud credentials missing" }],
      },
      {
        sourceProvider: "bitbucket-server",
        sourceEdition: "bitbucket-dc",
        status: "ready",
        reasons: [],
      },
    ]);
    const { controller } = controllerFixture(baseData({ targetProfiles: [server] }));
    controller.selectSourceProvider("bitbucket-server");
    expect(controller.targetRouteReadiness(server)).toBeNull();
    controller.selectTargetProfile("ghes");
    expect(controller.readyForSubmission).toBe(true);
    expect(controller.goForward()).toBe(true);
  });

  test("rejects a GHES destination that is not ready for the source", () => {
    const data = baseData({
      targetProfiles: [
        ghesProfile([
          { sourceProvider: "gitlab", status: "blocked", reasons: [{ message: "Exporter" }] },
        ]),
      ],
    });
    const { controller } = controllerFixture(data);
    controller.selectSourceProvider("gitlab");
    controller.selectTargetProfile("ghes");
    expect(controller.selectedTargetReady).toBe(false);
    expect(controller.goForward()).toBe(false);
    expect(controller.issues[0]?.message).toBe(
      "The selected destination requires additional migration configuration.",
    );
  });

  test("rejects a configured destination that does not support the source", () => {
    const { controller } = controllerFixture(baseData({ targetProfiles: [ghesProfile()] }));
    controller.selectSourceProvider("github");
    controller.targetProfileId = "ghes";
    expect(controller.goForward()).toBe(false);
    expect(controller.issues[0]?.message).toBe(
      "The selected destination does not support this source platform.",
    );
  });

  test("handles a destination chosen from the select element", () => {
    const { controller } = controllerFixture();
    controller.overrideTargetOrg = true;
    controller.handleTargetProfileChange({
      currentTarget: { value: "ghec" },
    } as unknown as Event);
    expect(controller.targetProfileId).toBe("ghec");
    expect(controller.targetOrg).toBe("engineering");
    expect(controller.overrideTargetOrg).toBe(false);
    controller.selectTargetProfile("missing");
    expect(controller.targetOrg).toBe("");
  });
});

describe("new migration controller: configuration stage", () => {
  function routedController(data: Data = baseData()) {
    const fixture = controllerFixture(data);
    fixture.controller.selectSourceProvider("github");
    fixture.controller.selectTargetProfile("ghec");
    expect(fixture.controller.goForward()).toBe(true);
    return fixture;
  }

  test("walks forward and back through every configuration step", () => {
    const { controller } = routedController();
    controller.mode = "single";
    controller.sourceRepoName = "api";
    const visited: string[] = [controller.configurationStep];
    while (controller.goForward())
      visited.push(`${controller.stage}:${controller.configurationStep}`);
    expect(visited).toEqual([
      "repositories",
      "configure:source-access",
      "configure:destination",
      "configure:options",
      "review:options",
    ]);
    expect(controller.goForward()).toBe(false);
    expect(controller.goBack()).toBe(true);
    expect(controller.workflowPosition).toEqual({
      stage: "configure",
      configurationStep: "options",
    });
    controller.goToRoute();
    expect(controller.workflowPosition).toEqual({
      stage: "route",
      configurationStep: "repositories",
    });
    expect(controller.goBack()).toBe(false);
  });

  test("jumps to a later step only when the steps before it are valid", () => {
    const { controller } = routedController();
    controller.mode = "single";
    expect(controller.goToConfigurationStep("destination")).toBe(false);
    expect(controller.configurationStep).toBe("repositories");
    expect(controller.issues.map((issue) => issue.field)).toEqual(["sourceRepository"]);
    controller.sourceRepoName = "api";
    expect(controller.goToConfigurationStep("destination")).toBe(true);
    expect(controller.issues).toEqual([]);
    expect(controller.goToConfigurationStep("repositories")).toBe(true);
    controller.stage = "review";
    expect(controller.goToConfigurationStep("options")).toBe(true);
    expect(controller.workflowPosition.stage).toBe("configure");
    controller.goToRoute();
    expect(controller.goToConfigurationStep("options")).toBe(false);
  });

  test("validates single repositories with and without discovered namespaces", () => {
    const { controller } = routedController(baseData({ formDefaults: { sourceOrgs: [] } }));
    expect(controller.hasSourceOrgs).toBe(false);
    controller.mode = "single";
    controller.sourceRepo = "api";
    expect(controller.validateStep("repositories")[0]?.message).toBe(
      "Enter the repository in owner/repository format.",
    );
    controller.sourceRepo = "platform/api";
    expect(controller.validateStep("repositories")).toEqual([]);
    expect(controller.effectiveSourceRepo).toBe("platform/api");
    expect(controller.sourceBareName).toBe("api");
    expect(controller.derivedTargetRepo).toBe("api");
    controller.targetRepo = "renamed";
    expect(controller.derivedTargetRepo).toBe("renamed");
    controller.sourceRepo = "bare";
    expect(controller.sourceBareName).toBe("bare");
  });

  test("validates batch repository lists and reports bare names", () => {
    const { controller } = routedController(baseData({ formDefaults: { sourceOrgs: [] } }));
    controller.mode = "batch";
    expect(controller.validateStep("repositories")[0]?.message).toBe(
      "Enter at least one repository.",
    );
    controller.repoInput = "bare";
    expect(controller.validateStep("repositories").map((issue) => issue.message)).toEqual([
      "Enter at least one repository in owner/repository format.",
      "Fix repositories without an owner: bare.",
    ]);
    controller.repoInput = "platform/api\nplatform/web";
    expect(controller.validateStep("repositories")).toEqual([]);
    expect(controller.parsedRepos).toEqual(["platform/api", "platform/web"]);
    expect(controller.normalizedRepos).toEqual(["platform/api", "platform/web"]);
  });

  test("resolves bare batch names against the chosen namespace", () => {
    const { controller } = routedController();
    controller.mode = "batch";
    controller.sourceOrg = "platform";
    controller.repoInput = "api, other/web";
    expect(controller.validRepos).toEqual(["platform/api", "other/web"]);
    expect(controller.invalidRepos).toEqual([]);
    controller.sourceOrg = "";
    expect(controller.validateStep("repositories")[0]?.message).toBe(
      "Choose or enter a source namespace.",
    );
  });

  test("validates the source API URL and source credentials", () => {
    const { controller } = routedController(
      baseData({ sourceAuth: { mode: "pat" }, targetAuth: { mode: "pat" } }),
    );
    controller.sourceApiUrl = "ftp://example";
    expect(controller.validateStep("source-access").map((issue) => issue.message)).toEqual([
      "Enter a valid HTTP or HTTPS source API URL.",
      "Configure credentials for this source on the server.",
    ]);
    controller.sourceApiUrl = "not a url";
    expect(controller.validateStep("source-access")[0]?.message).toBe(
      "Enter a valid HTTP or HTTPS source API URL.",
    );
    controller.sourceApiUrl = "https://ghe.example/api/v3";
    expect(controller.sourceReadyForSubmission).toBe(false);
  });

  test("requires a source API URL for sources without a public API", () => {
    const { controller } = controllerFixture();
    controller.selectSourceProvider("gitlab");
    controller.sourceApiUrl = "";
    expect(controller.validateStep("source-access")).toEqual([
      { step: "source-access", field: "sourceApiUrl", message: "Enter the source API URL." },
    ]);
    expect(controller.sourceServerAuthed).toBe(true);
  });

  test.each([
    ["bitbucket-server", "bitbucket-sftp-missing", "Bitbucket migration SFTP is not configured"],
    [
      "gitlab",
      "gitlab-archive-storage-missing",
      "GitLab migration archive storage is not configured",
    ],
  ] as const)(
    "blocks %s archive prerequisites at Path without blaming source auth",
    (source, code, message) => {
      const data = baseData({
        targetProfiles: [
          ghecProfile({
            capabilities: [
              {
                sourceProvider: source,
                sourceEdition: source === "gitlab" ? "gitlab-self-managed" : "bitbucket-dc",
                status: "blocked",
                reasons: [{ code, message }],
              },
            ],
          }),
          ghesProfile([{ sourceProvider: source, status: "ready", reasons: [] }]),
        ],
      });
      const { controller } = controllerFixture(data);
      controller.selectSourceProvider(source);
      const cloud = controller.targetProfiles.find((profile) => profile.id === "ghec")!;
      expect(controller.targetRouteReadiness(cloud)).toBe(message);
      controller.selectTargetProfile("ghec");
      expect(controller.goForward()).toBe(false);
      expect(controller.validateStep("source-access")).toEqual([]);
      controller.selectTargetProfile("ghes");
      expect(controller.readyForSubmission).toBe(true);
      expect(controller.goForward()).toBe(true);
    },
  );

  test("clears a GHEC selection when the new source requires archive setup", () => {
    const cloud = ghecProfile({
      capabilities: [
        {
          sourceProvider: "bitbucket-server",
          sourceEdition: "bitbucket-cloud",
          status: "ready",
          reasons: [],
        },
        {
          sourceProvider: "bitbucket-server",
          sourceEdition: "bitbucket-dc",
          status: "blocked",
          reasons: [
            {
              code: "bitbucket-sftp-missing",
              message: "Bitbucket migration SFTP is not configured",
            },
          ],
        },
      ],
    });
    const { controller } = controllerFixture(baseData({ targetProfiles: [cloud] }));
    controller.selectSourceProvider("github");
    controller.selectTargetProfile("ghec");
    controller.selectSourceProvider("bitbucket-server");
    expect(controller.targetProfileId).toBe("");
    expect(controller.targetRouteReadiness(cloud)).toBe(
      "Bitbucket migration SFTP is not configured",
    );
  });

  test("blocks GHEC at Path when configured target authentication is missing", () => {
    const cloud = ghecProfile({ executionReady: false });
    const { controller } = controllerFixture(baseData({ targetProfiles: [cloud] }));
    for (const source of ["github", "bitbucket-server", "gitlab"] as const) {
      controller.selectSourceProvider(source);
      expect(controller.targetRouteReadiness(cloud)).toBe("Missing GitHub target authentication");
      controller.selectTargetProfile("ghec");
      expect(controller.goForward()).toBe(false);
      expect(controller.validateStep("source-access")).toEqual([]);
    }
  });

  test("still checks for genuinely missing source credentials at Source access", () => {
    const cloud = ghecProfile({
      capabilities: [
        {
          sourceProvider: "gitlab",
          sourceEdition: "gitlab-self-managed",
          status: "blocked",
          reasons: [
            { code: "source-auth-missing", message: "Missing GitLab source authentication" },
          ],
        },
      ],
    });
    const { controller } = controllerFixture(
      baseData({ targetProfiles: [cloud], gitlabSourceAuthReady: false }),
    );
    controller.selectSourceProvider("gitlab");
    controller.selectTargetProfile("ghec");
    expect(controller.targetRouteReadiness(cloud)).toBeNull();
    expect(controller.goForward()).toBe(true);
    expect(controller.validateStep("source-access").map((issue) => issue.field)).toEqual([
      "sourceAuth",
    ]);
  });

  test("reports source server auth before a source is chosen from GitHub's rules", () => {
    const { controller } = controllerFixture(baseData({ sourceAuth: { hasEnvPat: true } }));
    expect(controller.sourceServerAuthed).toBe(true);
  });

  test("validates the destination organization and credentials", () => {
    const { controller } = routedController(
      baseData({ targetAuth: { mode: "pat" }, sourceAuth: { mode: "pat" } }),
    );
    controller.targetOrg = " ";
    expect(controller.validateStep("destination").map((issue) => issue.message)).toEqual([
      "Choose or enter a target organization.",
      "Configure destination credentials on the server.",
    ]);
    controller.targetOrg = "engineering";
    expect(controller.targetServerAuthed).toBe(false);
    expect(controller.targetReadyForSubmission).toBe(false);
    expect(controller.validateStep("destination")).toHaveLength(1);
    expect(controller.validateStep("options")).toEqual([]);
  });

  test("reads the configured namespaces and organizations", () => {
    const { controller } = routedController(baseData());
    expect(controller.singleSourceOrg).toBe(true);
    expect(controller.defaultSourceOrg).toBe("platform");
    expect(controller.targetOrgs).toEqual(["engineering", "archive"]);
    expect(controller.hasTargetOrgs).toBe(true);
    expect(controller.singleTargetOrg).toBe(false);
    expect(controller.defaultTargetOrg).toBe("engineering");
  });

  test("defaults capacity when page data omits it", () => {
    const { controller } = controllerFixture({});
    expect(controller.activeMigrations).toBe(0);
    expect(controller.maxConcurrent).toBe(10);
    expect(controller.atCapacity).toBe(false);
    expect(controller.sourceOrgs).toEqual([]);
    expect(controller.githubSourceOrgs).toEqual([]);
    expect(controller.gitlabNamespaces).toEqual([]);
    expect(controller.bitbucketProjectKeys).toEqual([]);
    expect(controller.configuredTargetProfiles).toEqual([]);
    expect(controller.defaultSourceApiUrl).toBe("");
    expect(controller.bitbucketCloud).toBe(false);
  });
});

describe("new migration controller: source presentation", () => {
  test("names the source and its namespace from the selected edition", () => {
    const { controller } = controllerFixture();
    expect(controller.sourceAdapter).toBeNull();
    expect(controller.sourcePlatformLabel).toBe("Source platform");
    expect(controller.sourceIcon).toBe("server");
    expect(controller.sourceNamespaceLabel).toBe("Source Org");
    controller.selectSourceProvider("github");
    expect(controller.sourceIsCloud).toBe(true);
    expect(controller.sourcePlatformLabel).toBe("GitHub Enterprise Cloud");
    expect(controller.sourceIcon).toBe("mark-github");
    controller.sourceApiUrl = "https://ghe.example/api/v3";
    expect(controller.sourceIsCloud).toBe(false);
    expect(controller.sourcePlatformLabel).toBe("GitHub Enterprise Server");
    expect(controller.sourceHost).toBe("ghe.example");
    controller.sourceApiUrl = "not a url";
    expect(controller.sourceHost).toBe("not a url");
    controller.sourceApiUrl = "  ";
    expect(controller.sourceHost).toBe("");
  });

  test("uses workspace wording for Bitbucket Cloud", () => {
    const { controller } = controllerFixture(
      baseData({ bitbucketSourceApiUrl: BITBUCKET_CLOUD_API_URL }),
    );
    expect(controller.bitbucketCloud).toBe(true);
    controller.selectSourceProvider("bitbucket-server");
    expect(controller.sourceApiUrl).toBe(BITBUCKET_CLOUD_API_URL);
    expect(controller.sourceNamespaceLabel).toBe("Workspace");
    expect(controller.sourceNamespacePlaceholder).toBe("workspace");
    expect(controller.sourceNamespacePrefix).toBe("workspace");
    expect(controller.sourcePlatformLabel).toBe("Bitbucket Cloud");
    controller.sourceApiUrl = "https://bitbucket.example";
    expect(controller.sourceNamespaceLabel).toBe("Project Key");
    expect(controller.sourceNamespacePlaceholder).toBe("PROJECT");
    expect(controller.sourceNamespacePrefix).toBe("project");
  });
});

describe("new migration controller: review and submission", () => {
  function readyController(data: Data = baseData(), response?: () => Response | Promise<Response>) {
    const fixture = controllerFixture(data, response);
    fixture.controller.selectSourceProvider("github");
    fixture.controller.selectTargetProfile("ghec");
    fixture.controller.mode = "single";
    fixture.controller.sourceRepoName = "api";
    return fixture;
  }

  test("summarizes the single migration and capacity on review", () => {
    const { controller } = readyController(baseData({ activeMigrations: 4, maxConcurrent: 4 }));
    expect(controller.atCapacity).toBe(true);
    expect(controller.reviewModel).toMatchObject({
      title: "Migration readiness",
      repositoryCount: 1,
      repositoryMappings: [{ source: "platform/api", target: "engineering/api" }],
      launchLabel: "Start migration",
      queueMessage: "All 4 migration slots are in use; this work will queue automatically.",
    });
  });

  test("submits a dry run and navigates to the created migration", async () => {
    const { controller, calls, navigations } = readyController(
      baseData(),
      () => new Response(JSON.stringify({ id: "migration-1" }), { status: 201 }),
    );
    const submit = submitEvent();
    await controller.handleSubmit(submit.event);
    expect(submit.prevented()).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("/api/migrate");
    expect(calls[0]?.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init.body))).toMatchObject({
      sourceProvider: "github",
      sourceApiUrl: "https://api.github.com",
      targetProfileId: "ghec",
      sourceRepo: "platform/api",
      targetOrg: "engineering",
      targetRepo: "api",
      lockSource: false,
    });
    expect(navigations).toEqual(["/migrate/migration-1"]);
    expect(controller.submitting).toBe(false);
    expect(controller.error).toBe("");
  });

  test("submits the selected paths through the unchanged batch contract", async () => {
    const repositories = Array.from({ length: 200 }, (_, index) => `group/sub/service-${index}`);
    const { controller, calls } = controllerFixture(
      baseData({
        batchProjects: {
          gitlab: [
            {
              namespace: "group/sub",
              profiledAt: "2026-12-07T00:00:00Z",
              repositories: repositories.map((path) => ({ path, sizeKb: null })),
            },
          ],
        },
      }),
      () => Response.json({ id: "selected" }, { status: 201 }),
    );
    controller.selectSourceProvider("gitlab");
    controller.selectTargetProfile("ghec");
    expect(controller.mode).toBe("batch");
    controller.repoInput = "different/pasted";
    expect(controller.choosingProjects).toBe(true);
    expect(controller.validateStep("repositories")[0]?.message).toBe(
      "Select at least one repository.",
    );
    controller.pickedRepos = repositories;
    expect(controller.validateStep("repositories")).toEqual([]);
    expect(controller.reviewModel.repositoryCount).toBe(200);
    await controller.handleSubmit(submitEvent().event);
    expect(calls[0]?.url).toBe("/api/migrate/batches");
    const body = JSON.parse(String(calls[0]?.init.body));
    expect(body.repos).toEqual(repositories);
    expect(body.profileRunId).toBeUndefined();
    controller.selectSourceProvider("github");
    expect(controller.pickedRepos).toEqual([]);
    expect(controller.validRepos).toEqual(["different/pasted"]);
  });

  test("submits a batch to the batch endpoint", async () => {
    const { controller, calls, navigations } = readyController(
      baseData(),
      () => new Response(JSON.stringify({ id: "batch-1" }), { status: 201 }),
    );
    controller.mode = "batch";
    controller.repoInput = "api\nweb";
    controller.sourceApiUrl = "";
    await controller.handleSubmit(submitEvent().event);
    expect(calls[0]?.url).toBe("/api/migrate/batches");
    const body = JSON.parse(String(calls[0]?.init.body));
    expect(body).toMatchObject({
      repos: ["platform/api", "platform/web"],
      targetOrg: "engineering",
    });
    expect(body.sourceApiUrl).toBeUndefined();
    expect(navigations).toEqual(["/migrate/batches/batch-1"]);
  });

  test("asks for production confirmation before launching", async () => {
    const { controller, calls } = readyController(
      baseData(),
      () => new Response(JSON.stringify({ id: "migration-2" }), { status: 201 }),
    );
    controller.form.state.migrationMode = "production";
    await controller.handleSubmit(submitEvent().event);
    expect(controller.productionConfirmationOpen).toBe(true);
    expect(calls).toHaveLength(0);
    await controller.confirmProductionLaunch();
    expect(calls).toHaveLength(1);
    expect(JSON.parse(String(calls[0]?.init.body))).toMatchObject({
      lockSource: true,
      archiveSource: true,
    });
  });

  test("closes a stale production confirmation without launching", async () => {
    const { controller, calls } = readyController();
    controller.productionConfirmationOpen = true;
    await controller.confirmProductionLaunch();
    expect(controller.productionConfirmationOpen).toBe(false);
    expect(calls).toHaveLength(0);
  });

  test("refuses to submit without a source or valid batch repositories", async () => {
    const { controller, calls } = controllerFixture();
    await controller.handleSubmit(submitEvent().event);
    expect(controller.error).toBe("Choose a source platform before starting the migration.");
    controller.selectSourceProvider("github");
    controller.mode = "batch";
    await controller.handleSubmit(submitEvent().event);
    expect(controller.error).toBe(
      "No valid repositories to migrate. Each line should be in org/repo format.",
    );
    expect(calls).toHaveLength(0);
  });

  test("shows the server's reason when the launch is rejected", async () => {
    const { controller, navigations } = readyController(
      baseData(),
      () => new Response(JSON.stringify({ error: "Target repository exists" }), { status: 409 }),
    );
    await controller.handleSubmit(submitEvent().event);
    expect(controller.error).toBe("Target repository exists");
    expect(navigations).toEqual([]);
    expect(controller.submitting).toBe(false);
  });

  test("names the HTTP status when a rejection gives no reason", async () => {
    const { controller } = readyController(
      baseData(),
      () => new Response(JSON.stringify({}), { status: 503 }),
    );
    await controller.handleSubmit(submitEvent().event);
    expect(controller.error).toBe("HTTP 503");
  });

  test("reports a response without a migration ID", async () => {
    const { controller, navigations } = readyController(
      baseData(),
      () => new Response(JSON.stringify({}), { status: 201 }),
    );
    await controller.handleSubmit(submitEvent().event);
    expect(controller.error).toBe("Migration response did not include an ID");
    expect(navigations).toEqual([]);
  });

  test("reports a failed request with its error message", async () => {
    const { controller } = readyController(baseData(), () => {
      throw new TypeError("Failed to fetch");
    });
    await controller.handleSubmit(submitEvent().event);
    expect(controller.error).toBe("Failed to fetch");
    expect(controller.submitting).toBe(false);
  });
});

describe("new migration controller: launch failures", () => {
  test("names the launch when a non-Error value is thrown", async () => {
    const { controller } = controllerFixture(baseData(), () => {
      throw "offline";
    });
    controller.selectSourceProvider("github");
    controller.selectTargetProfile("ghec");
    controller.mode = "single";
    controller.sourceRepoName = "api";
    await controller.handleSubmit(submitEvent().event);
    expect(controller.error).toBe("Migration request failed");
  });

  test("reports an unreadable rejection by its HTTP status", async () => {
    const { controller } = controllerFixture(
      baseData(),
      () => new Response("<html>bad gateway</html>", { status: 502 }),
    );
    controller.selectSourceProvider("github");
    controller.selectTargetProfile("ghec");
    controller.mode = "single";
    controller.sourceRepoName = "api";
    await controller.handleSubmit(submitEvent().event);
    expect(controller.error).toBe("HTTP 502");
  });
});

describe("new migration controller: repository file input", () => {
  class FakeFileReader {
    result: string | null = null;
    onload: (() => void) | null = null;
    readAsText(file: { text: string }) {
      this.result = file.text;
      this.onload?.();
    }
  }

  test("appends dropped and chosen files to the repository list", () => {
    const original = globalThis.FileReader;
    (globalThis as unknown as { FileReader: unknown }).FileReader = FakeFileReader;
    try {
      const { controller } = controllerFixture();
      controller.dragOver = true;
      const drop = submitEvent();
      controller.handleDrop({
        ...drop.event,
        preventDefault: drop.event.preventDefault,
        dataTransfer: { files: [{ text: "platform/api" }] },
      } as unknown as DragEvent);
      expect(drop.prevented()).toBe(true);
      expect(controller.dragOver).toBe(false);
      expect(controller.repoInput).toBe("platform/api");
      controller.handleFileInput({
        target: { files: [{ text: "platform/web" }] },
      } as unknown as Event);
      expect(controller.repoInput).toBe("platform/api\nplatform/web");
      controller.handleDrop({
        preventDefault() {},
        dataTransfer: { files: [] },
      } as unknown as DragEvent);
      controller.handleFileInput({ target: { files: [] } } as unknown as Event);
      expect(controller.repoInput).toBe("platform/api\nplatform/web");
    } finally {
      globalThis.FileReader = original;
    }
  });
});

test("assigned operators begin at Repositories with their project picker", () => {
  const { controller } = controllerFixture({ assignedProjects: [] });
  expect(controller.stage).toBe("configure");
  expect(controller.configurationStep).toBe("repositories");
  expect(controller.mode).toBe("batch");
  expect(controller.choosingProjects).toBe(true);
});

test("assigned selection goes directly to Target and previews the exact grants used at launch", async () => {
  const assignedProjects = ["one", "two"].map((namespace) => ({
    namespace,
    assignment: {
      route: "route",
      grantId: namespace,
      canMigrate: true,
      groupedImports: true,
      verificationHold: true,
      targetOrg: "eng",
    },
    repositories: [{ path: `${namespace}/${namespace}` }],
  }));
  const { controller, calls, navigations } = controllerFixture(
    { assignedProjects, authEnabled: true, currentUser: { role: "operator" } },
    () => Response.json({ id: "created" }),
  );
  controller.assignedRoute = "route";
  controller.pickedRepos = ["one/one", "two/two"];
  expect(controller.goForward()).toBe(true);
  expect(controller.configurationStep).toBe("destination");
  expect(controller.goForward()).toBe(true);
  expect(controller.stage).toBe("review");
  const preview = controller.batchPreviewRequest!;
  expect(JSON.parse(preview)).toEqual({
    projects: [
      { grantId: "one", repos: ["one"] },
      { grantId: "two", repos: ["two"] },
    ],
    groupRepositories: true,
  });
  expect(controller.supportsVerificationHold).toBe(true);
  controller.holdForVerification = true;
  const heldPreview = controller.batchPreviewRequest!;
  expect(JSON.parse(heldPreview)).toMatchObject({ holdForVerification: true });
  await controller.dryRun();
  expect(calls.shift()).toMatchObject({ init: { body: heldPreview } });
  expect(navigations.pop()).toBe("/migrate/batches/created/dry-run");
  controller.groupRepositories = false;
  await controller.launchAssigned(heldPreview);
  expect(calls).toHaveLength(0);
  controller.groupRepositories = true;
  await controller.launchAssigned(preview);
  expect(calls).toHaveLength(0);
  await controller.launchAssigned(heldPreview);
  expect(calls[0]?.init.body).toBe(heldPreview);
  expect(navigations).toEqual(["/migrate/batches/created"]);
  controller.goBack();
  expect(controller.configurationStep).toBe("destination");
  controller.goBack();
  controller.pickedRepos = ["one/name", "two/NAME"];
  expect(controller.goForward()).toBe(false);
  expect(controller.issues[0]?.message).toMatch(/destination name/);
  controller.pickedRepos = Array.from({ length: 501 }, (_, i) => `one/repo-${i}`);
  expect(controller.goForward()).toBe(false);
  expect(controller.issues[0]?.message).toMatch(/500/);
});

test("single migration launch includes a hold only on an authenticated GHES route", async () => {
  const data = baseData({
    targetProfiles: [ghesProfile(), ghecProfile()],
    authEnabled: true,
    currentUser: { role: "admin" },
  });
  const { controller, calls } = controllerFixture(data, () => Response.json({ id: "created" }));
  controller.selectSourceProvider("gitlab");
  controller.selectTargetProfile("ghes");
  controller.mode = "single";
  controller.sourceRepo = "service";
  controller.holdForVerification = true;
  expect(JSON.parse(controller.batchPreviewRequest!)).toMatchObject({
    holdForVerification: true,
    groupRepositories: false,
  });
  await controller.handleSubmit(submitEvent().event);
  expect(calls[0]?.url).toBe("/api/migrate");
  expect(JSON.parse(String(calls[0]?.init.body)).holdForVerification).toBe(true);

  data.authEnabled = false;
  expect(controller.supportsVerificationHold).toBe(false);
  await controller.handleSubmit(submitEvent().event);
  expect(JSON.parse(String(calls[1]?.init.body)).holdForVerification).toBeUndefined();

  data.authEnabled = true;
  controller.selectTargetProfile("ghec");
  expect(controller.supportsVerificationHold).toBe(false);
  await controller.handleSubmit(submitEvent().event);
  expect(JSON.parse(String(calls[2]?.init.body)).holdForVerification).toBeUndefined();
});
