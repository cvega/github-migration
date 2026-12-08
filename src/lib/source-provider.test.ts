import { describe, expect, test } from "bun:test";
import {
  findSourceProviderAdapter,
  getGitHubSourcePlatform,
  getMigrationExecutor,
  getSourceProjectIdentity,
  getSourceProviderAdapter,
  isNamespaceInScope,
  isSourceProvider,
  matchSourceEdition,
  SOURCE_PROVIDERS,
  sourceBaseUrl,
  sourceProjectUrl,
  supportsProfileCutover,
} from "./source-provider";

describe("source provider adapters", () => {
  test.each([
    ["github", "https://api.github.com", "github-com", ""],
    ["github", "https://api.acme.ghe.com", "ghe-com", ""],
    ["github", "https://git.example", "ghes", "/api/v3"],
    ["gitlab", "https://gitlab.com", "gitlab-com", "/api/v4"],
    ["gitlab", "https://gitlab.example/group", "gitlab-self-managed", "/api/v4"],
    ["bitbucket-server", "https://bitbucket.org.example", "bitbucket-dc", "/rest/api/1.0"],
  ] as const)("matches and normalizes %s at %s", (provider, raw, id, suffix) => {
    const edition = matchSourceEdition(provider, raw);
    expect(edition?.id).toBe(id);
    expect(edition?.normalizeApiUrl(raw)).toBe(raw + suffix);
    expect(edition?.normalizeApiUrl(raw + suffix)).toBe(raw + suffix);
  });
  test("recognizes Bitbucket Cloud without enabling the Data Center API", () => {
    for (const raw of ["https://api.bitbucket.org/2.0", "https://BITBUCKET.ORG./"]) {
      const edition = matchSourceEdition("bitbucket-server", raw);
      expect(edition?.id).toBe("bitbucket-cloud");
      expect(getMigrationExecutor("bitbucket-server", "ghes", raw)).toBe(
        raw === "https://api.bitbucket.org/2.0" ? "bitbucket-cloud-ghes" : null,
      );
      expect(getMigrationExecutor("bitbucket-server", "ghec", raw)).toBe(
        raw === "https://api.bitbucket.org/2.0" ? "bitbucket-cloud-archive" : null,
      );
    }
    expect(matchSourceEdition("gitlab", "https://secret@gitlab.com")).toBeNull();
  });
  test("accepts GitLab.com only at its HTTPS origin, with or without the API path", () => {
    const edition = matchSourceEdition("gitlab", "https://gitlab.com");
    for (const raw of [
      "https://gitlab.com",
      "https://gitlab.com/",
      "https://GitLab.com./api/v4",
      "https://gitlab.com:443/api/v4/",
    ]) {
      expect(edition?.normalizeApiUrl(raw)).toBe("https://gitlab.com/api/v4");
    }
  });
  test("rejects GitLab.com URLs that SaaS cannot serve, even when insecure HTTP is enabled", () => {
    const edition = matchSourceEdition("gitlab", "https://gitlab.com");
    for (const raw of [
      "http://gitlab.com",
      "https://gitlab.com:8443",
      "https://gitlab.com/gitlab",
      "https://gitlab.com/api/v3",
    ]) {
      expect(() => edition?.normalizeApiUrl(raw, { allowInsecureHttp: true })).toThrow(
        "GitLab URL for this edition must be https://gitlab.com",
      );
    }
  });
  test("keeps self-managed GitLab URL shapes", () => {
    const edition = matchSourceEdition("gitlab", "https://gitlab.gitlab.com.example");
    expect(edition?.id).toBe("gitlab-self-managed");
    expect(
      edition?.normalizeApiUrl("http://git.example:8080/gitlab", { allowInsecureHttp: true }),
    ).toBe("http://git.example:8080/gitlab/api/v4");
  });
  test("recognizes only supported explicit providers", () => {
    expect(isSourceProvider("github")).toBe(true);
    expect(isSourceProvider("gitlab")).toBe(true);
    expect(isSourceProvider("bitbucket-server")).toBe(true);
    expect(isSourceProvider("https://gitlab.example.com")).toBe(false);
    expect(isSourceProvider(null)).toBe(false);
    expect(isSourceProvider(1)).toBe(false);
  });

  test("classifies only GitHub cloud hosts as GHEC", () => {
    expect(getGitHubSourcePlatform("https://api.github.com")).toBe("ghec");
    expect(getGitHubSourcePlatform("https://github.com")).toBe("ghec");
    expect(getGitHubSourcePlatform("https://acme.ghe.com")).toBe("ghec");
    expect(getGitHubSourcePlatform("https://ghe.com")).toBe("ghec");
    expect(getGitHubSourcePlatform("https://github.example.com/api/v3")).toBe("ghes");
    expect(getGitHubSourcePlatform("not-a-url")).toBe("ghes");
    expect(getGitHubSourcePlatform(null)).toBe("ghes");
  });

  test("maps GitHub API URLs to repository web hosts", () => {
    expect(sourceBaseUrl("https://api.github.com")).toBe("https://github.com");
    expect(sourceBaseUrl("https://github.com")).toBe("https://github.com");
    expect(sourceBaseUrl("https://api.acme.ghe.com/api/v3///")).toBe("https://acme.ghe.com");
    expect(sourceBaseUrl("https://ghes.example.com/api/v3///")).toBe("https://ghes.example.com");
    expect(sourceBaseUrl("https://api.enterprise.example/api/v3")).toBe(
      "https://api.enterprise.example",
    );
    expect(sourceBaseUrl("https://ghes.example.com/api/v3/repos")).toBe(
      "https://ghes.example.com/api/v3/repos",
    );
    expect(sourceBaseUrl("not-a-url/api/v3/")).toBe("not-a-url");
  });

  test("maps provider API identities to repository web URLs", () => {
    expect(sourceProjectUrl("github", "https://api.github.com", "octo", "widget")).toBe(
      "https://github.com/octo/widget",
    );
    expect(
      sourceProjectUrl(
        "gitlab",
        "https://gitlab.example.com/api/v4",
        "platform/services",
        "widget",
      ),
    ).toBe("https://gitlab.example.com/platform/services/widget");
    expect(
      sourceProjectUrl(
        "bitbucket-server",
        "https://bitbucket.example.com/rest/api/1.0",
        "PLATFORM",
        "widget.repo",
      ),
    ).toBe("https://bitbucket.example.com/projects/PLATFORM/repos/widget.repo");
    expect(
      sourceProjectUrl(
        "gitlab",
        "https://gitlab.example.com/api/v4/",
        "platform/research#labs",
        "widget?next",
      ),
    ).toBe("https://gitlab.example.com/platform/research%23labs/widget%3Fnext");
  });

  test("requires both an enabled capability and an explicit executor", () => {
    const adapter = getSourceProviderAdapter("github");
    expect(getMigrationExecutor("github")).toBe("github-api");
    expect(getMigrationExecutor("gitlab")).toBe("gitlab-native");
    expect(getMigrationExecutor("gitlab", "ghes")).toBe("gitlab-ghes");
    expect(getMigrationExecutor("github", "ghes")).toBeNull();
    expect(getMigrationExecutor("bitbucket-server", "ghes")).toBe("bitbucket-server-ghes");
    expect(getMigrationExecutor("bitbucket-server")).toBe("bitbucket-server-native");

    adapter.capabilities.migrationExecution = false;
    try {
      expect(getMigrationExecutor("github")).toBeNull();
    } finally {
      adapter.capabilities.migrationExecution = true;
    }
  });

  test.each([
    ["github", "https://api.github.com", "github-api", null],
    ["github", "https://api.tenant.ghe.com", "github-api", null],
    ["github", "https://github.example.test/api/v3", "github-api", null],
    [
      "bitbucket-server",
      "https://bitbucket.example.test/rest/api/1.0",
      "bitbucket-server-native",
      "bitbucket-server-ghes",
    ],
    ["github", "", null, null],
    ["gitlab", "not-a-url", null, null],
    ["bitbucket-server", "https://bitbucket.org/workspace", null, null],
  ] as const)("selects executors for %s at %s", (provider, apiUrl, ghec, ghes) => {
    expect(getMigrationExecutor(provider, "ghec", apiUrl)).toBe(ghec);
    expect(getMigrationExecutor(provider, "ghes", apiUrl)).toBe(ghes);
  });

  test.each([
    ["github", ["github-com", "ghe-com", "ghes"], "https://api.github.com", "github"],
    ["gitlab", ["gitlab-com", "gitlab-self-managed"], null, "gitlab"],
    ["bitbucket-server", ["bitbucket-cloud", "bitbucket-dc"], null, "bitbucket-server"],
  ] as const)(
    "exposes the configured editions and inventory lane for %s",
    (provider, ids, api, lane) => {
      const adapter = getSourceProviderAdapter(provider);

      expect(adapter.editions.map((edition) => edition.id)).toEqual([...ids]);
      expect(adapter.publicApiUrl).toBe(api);
      expect(adapter.profileCapacityKey).toBe(lane);
      expect(adapter.inventoryProjectLimit).toBe(10_000);
    },
  );

  test("applies Bitbucket Cloud workspace presentation and repository links", () => {
    const apiUrl = "https://api.bitbucket.org/2.0";
    const adapter = getSourceProviderAdapter("bitbucket-server");

    expect(adapter.isCloudSourceUrl(apiUrl)).toBe(true);
    expect(adapter.isCloudSourceUrl("https://bitbucket.example.test/rest/api/1.0")).toBe(false);
    expect(adapter.sourcePlatform(apiUrl)).toEqual({
      label: "Bitbucket Cloud",
      displayName: "Bitbucket Cloud",
      icon: "bitbucket-logo",
    });
    expect(sourceProjectUrl("bitbucket-server", apiUrl, "app-team", "widget")).toBe(
      "https://bitbucket.org/app-team/widget",
    );
  });

  test("preserves a self-managed GitLab mount path when forming repository links", () => {
    const adapter = getSourceProviderAdapter("gitlab");
    const origin = "https://code.example.test/gitlab";

    expect(adapter.isCloudSourceUrl(origin)).toBe(false);
    expect(adapter.isCloudSourceUrl("https://gitlab.com/api/v4")).toBe(true);
    expect(adapter.githubPlatform(origin)).toBeNull();
    expect(sourceProjectUrl("gitlab", origin, "team", "widget")).toBe(`${origin}/team/widget`);
    expect(sourceProjectUrl("gitlab", `${origin}/api/v4///`, "team", "widget")).toBe(
      `${origin}/team/widget`,
    );
  });

  test("keeps GitHub identities to owner/repository", () => {
    const adapter = getSourceProviderAdapter("github");

    expect(adapter.isValidNamespace("octo-org")).toBe(true);
    expect(adapter.isValidNamespace("a")).toBe(true);
    expect(adapter.isValidNamespace("a".repeat(39))).toBe(true);
    expect(adapter.isValidNamespace("a".repeat(40))).toBe(false);
    expect(adapter.isValidNamespace("-octo")).toBe(false);
    expect(adapter.isValidNamespace("octo!")).toBe(false);
    expect(adapter.isValidProjectPath("octo/widget")).toBe(true);
    expect(adapter.isValidProjectPath("widget")).toBe(false);
    expect(adapter.isValidProjectPath("octo/platform/widget")).toBe(false);
    expect(adapter.isProjectInNamespace("Octo/widget", "octo")).toBe(true);
    expect(adapter.isProjectInNamespace("other/widget", "octo")).toBe(false);
    expect(adapter.isProjectInNamespace("invalid", "octo")).toBe(false);
    expect(adapter.projectName("octo/widget")).toBe("widget");
    expect(adapter.projectName("invalid")).toBe("");
    expect(adapter.provider).toBe("github");
    expect(adapter.displayName).toBe("GitHub");
    expect(adapter.namespaceLabel).toBe("organization login");
    expect(adapter.profileKind).toBe("github-readiness");
    expect(adapter.profileCapacityKey).toBe("github");
    expect(adapter.capabilities).toEqual({
      inventory: true,
      planning: true,
      migrationExecution: true,
      restart: true,
      export: true,
      migrationMode: true,
      skipReleases: true,
      directPassthrough: true,
      sourceTlsBypass: true,
    });
    expect(adapter.sourcePlatform("https://api.github.com")).toEqual({
      label: "GHEC",
      displayName: "GitHub Enterprise Cloud",
      icon: "mark-github",
    });
    expect(adapter.sourcePlatform("https://ghes.example.com/api/v3")).toEqual({
      label: "GHES",
      displayName: "GitHub Enterprise Server",
      icon: "mark-github",
    });
  });

  test("preserves nested GitLab namespaces and derives only the project name", () => {
    const adapter = getSourceProviderAdapter("gitlab");

    expect(adapter.isValidNamespace("platform")).toBe(true);
    expect(adapter.isValidNamespace("platform/services")).toBe(true);
    expect(adapter.isValidNamespace(`platform/${"x".repeat(255)}`)).toBe(true);
    expect(adapter.isValidNamespace("platform/../services")).toBe(false);
    expect(adapter.isValidNamespace("platform/./services")).toBe(false);
    expect(adapter.isValidNamespace(`platform/${"x".repeat(256)}`)).toBe(false);
    expect(adapter.isValidNamespace(`platform/${String.fromCharCode(0)}services`)).toBe(false);
    expect(adapter.isValidProjectPath("platform/services/widget")).toBe(true);
    expect(adapter.isValidProjectPath("widget")).toBe(false);
    expect(adapter.isValidProjectPath("platform//widget")).toBe(false);
    expect(adapter.isProjectInNamespace("platform/services/widget", "platform/services")).toBe(
      true,
    );
    expect(adapter.isProjectInNamespace("platform/service-tools/widget", "platform/services")).toBe(
      false,
    );
    expect(adapter.projectName("platform/services/widget")).toBe("widget");
    expect(adapter.projectName("invalid")).toBe("");
    expect(getSourceProjectIdentity("gitlab", "platform/services/widget")).toEqual({
      namespace: "platform/services",
      name: "widget",
    });
    expect(adapter.profileKind).toBe("source-inventory");
    expect(adapter.provider).toBe("gitlab");
    expect(adapter.displayName).toBe("GitLab");
    expect(adapter.namespaceLabel).toBe("namespace path");
    expect(adapter.profileCapacityKey).toBe("gitlab");
    expect(adapter.capabilities).toEqual({
      inventory: true,
      planning: true,
      migrationExecution: true,
      restart: true,
      export: true,
      migrationMode: false,
      skipReleases: false,
      directPassthrough: false,
      sourceTlsBypass: false,
    });
    expect(adapter.sourcePlatform("https://gitlab.example.com/api/v4")).toEqual({
      label: "GitLab",
      displayName: "GitLab",
      icon: "gitlab-logo",
    });
  });

  test("uses Bitbucket project keys and repository slugs as canonical identity", () => {
    const adapter = getSourceProviderAdapter("bitbucket-server");

    expect(adapter.isValidNamespace("PLATFORM_1")).toBe(true);
    expect(adapter.isValidNamespace("platform-team")).toBe(true);
    expect(adapter.isValidNamespace("P")).toBe(true);
    expect(adapter.isValidNamespace("P".repeat(255))).toBe(true);
    expect(adapter.isValidNamespace("P".repeat(256))).toBe(false);
    expect(adapter.isValidNamespace("platform/team")).toBe(false);
    expect(adapter.isValidProjectPath("PLATFORM_1/widget.repo")).toBe(true);
    expect(adapter.isValidProjectPath(`PLATFORM_1/${"x".repeat(255)}`)).toBe(true);
    expect(adapter.isValidProjectPath(`PLATFORM_1/${"x".repeat(256)}`)).toBe(false);
    expect(adapter.isValidProjectPath("PLATFORM_1/nested/widget")).toBe(false);
    expect(adapter.isValidProjectPath("_PLATFORM/widget")).toBe(false);
    expect(adapter.isProjectInNamespace("_PLATFORM/widget", "_PLATFORM")).toBe(false);
    expect(adapter.isProjectInNamespace("platform_1/widget", "PLATFORM_1")).toBe(true);
    expect(adapter.isProjectInNamespace("other/widget", "PLATFORM_1")).toBe(false);
    expect(adapter.isProjectInNamespace("invalid", "PLATFORM_1")).toBe(false);
    expect(adapter.projectName("PLATFORM_1/widget.repo")).toBe("widget.repo");
    expect(adapter.projectName("invalid")).toBe("");
    expect(adapter.provider).toBe("bitbucket-server");
    expect(adapter.displayName).toBe("Bitbucket Data Center");
    expect(adapter.namespaceLabel).toBe("project key");
    expect(adapter.profileKind).toBe("source-inventory");
    expect(adapter.profileCapacityKey).toBe("bitbucket-server");
    expect(adapter.migrationExecutor).toBe("bitbucket-server-native");
    expect(adapter.capabilities).toEqual({
      inventory: true,
      planning: true,
      migrationExecution: true,
      restart: true,
      export: true,
      migrationMode: false,
      skipReleases: true,
      directPassthrough: false,
      sourceTlsBypass: false,
    });
    expect(adapter.sourcePlatform("https://bitbucket.example.com/rest/api/1.0")).toEqual({
      label: "Bitbucket Server",
      displayName: "Bitbucket Server",
      icon: "bitbucket-logo",
    });
  });

  test("enforces complete-path length and rejects invalid project identities", () => {
    const gitlab = getSourceProviderAdapter("gitlab");
    const pathAtLimit = [
      ...Array.from({ length: 7 }, () => "x".repeat(255)),
      "x".repeat(254),
      "x",
    ].join("/");
    const pathOverLimit = [...Array.from({ length: 8 }, () => "x".repeat(255)), "x"].join("/");

    expect(pathAtLimit).toHaveLength(2_048);
    expect(pathOverLimit).toHaveLength(2_049);
    expect(gitlab.isValidProjectPath(pathAtLimit)).toBe(true);
    expect(gitlab.isValidProjectPath(pathOverLimit)).toBe(false);
    expect(gitlab.isValidProjectPath("platform/white space/widget")).toBe(false);
    expect(() => getSourceProjectIdentity("github", "invalid")).toThrow(
      "GitHub source repository path is invalid",
    );
  });
});

describe("provider rules carried by the adapters", () => {
  test("finds an adapter only for a known provider value", () => {
    expect(findSourceProviderAdapter("gitlab")?.provider).toBe("gitlab");
    expect(findSourceProviderAdapter("svn")).toBeNull();
    expect(findSourceProviderAdapter("constructor")).toBeNull();
    expect(findSourceProviderAdapter(undefined)).toBeNull();
  });

  test("only GitLab scopes descendant namespaces", () => {
    expect(isNamespaceInScope("gitlab", "Platform/Team", "platform")).toBe(true);
    expect(isNamespaceInScope("gitlab", "platform/team", "Platform")).toBe(true);
    expect(isNamespaceInScope("gitlab", "platform/team", "platform/team/subteam")).toBe(false);
    expect(isNamespaceInScope("gitlab", "platformer", "platform")).toBe(false);
    expect(isNamespaceInScope("github", "acme/team", "acme")).toBe(false);
    expect(isNamespaceInScope("bitbucket-server", "PROJ/team", "PROJ")).toBe(false);
    expect(isNamespaceInScope("bitbucket-server", "proj", "PROJ")).toBe(true);
  });

  test.each([
    ["github", true, "github-rate-limits"],
    ["gitlab", false, null],
    ["bitbucket-server", false, "label"],
  ] as const)("exposes migration form options supported by %s", (provider, archive, apiStatus) => {
    const adapter = getSourceProviderAdapter(provider);

    expect(adapter.sourceArchiveOptions).toBe(archive);
    expect(adapter.presentation.apiStatus).toBe(apiStatus);
  });

  test("GitLab and Bitbucket Server have supported exporter-backed GHES routes", () => {
    expect(SOURCE_PROVIDERS.map((p) => getSourceProviderAdapter(p).ghes.status)).toEqual([
      "unsupported",
      "supported",
      "supported",
    ]);
    expect(getSourceProviderAdapter("gitlab").ghes).toEqual({
      status: "supported",
      executor: "gitlab-ghes",
      mappingsUpfront: false,
      archiveBase: expect.any(Function),
      identityOrigin: "repository",
      ownerLabel: "GitLab group",
      serializesBatches: true,
      archiveWriteFailure: "GitLab exporter could not write the migration archive",
    });
    expect(getSourceProviderAdapter("bitbucket-server").ghes).toEqual({
      status: "supported",
      executor: "bitbucket-server-ghes",
      mappingsUpfront: true,
      archiveBase: expect.any(Function),
      identityOrigin: "configured",
      ownerLabel: "Bitbucket project",
      serializesBatches: true,
      archiveWriteFailure: "Bitbucket exporter could not write the migration archive",
    });
    for (const sourceApiUrl of [
      "https://gitlab.com/api/v4",
      "https://gitlab.example.invalid/api/v4",
    ]) {
      expect(getMigrationExecutor("gitlab", "ghes", sourceApiUrl)).toBe("gitlab-ghes");
      expect(getMigrationExecutor("gitlab", "ghec", sourceApiUrl)).toBe("gitlab-native");
    }
  });

  test("classifies an omitted GitHub source URL as cloud", () => {
    const github = getSourceProviderAdapter("github");
    expect(github.isCloudSourceUrl("")).toBe(true);
    expect(github.isCloudSourceUrl(" \t ")).toBe(true);
    expect(github.isCloudSourceUrl(" https://api.github.com ")).toBe(true);
    expect(github.isCloudSourceUrl("https://acme.ghe.com")).toBe(true);
    expect(github.isCloudSourceUrl("https://ghes.example.com/api/v3")).toBe(false);
    expect(github.isCloudSourceUrl("not a url")).toBe(false);
    expect(getSourceProviderAdapter("gitlab").isCloudSourceUrl("")).toBe(false);
    expect(github.githubPlatform("https://api.github.com")).toBe("ghec");
    expect(getSourceProviderAdapter("bitbucket-server").githubPlatform("x")).toBeNull();
  });

  test.each([
    ["github", "https://api.tenant.ghe.com", "GitHub Enterprise Cloud", "mark-github"],
    ["github", "https://github.example.test/api/v3", "GitHub Enterprise Server", "server"],
    ["bitbucket-server", "https://api.bitbucket.org/2.0", "Bitbucket Cloud", "bitbucket-logo"],
    [
      "bitbucket-server",
      "https://bitbucket.example.test/rest/api/1.0",
      "Bitbucket Server / Data Center",
      "bitbucket-logo",
    ],
  ] as const)(
    "shows the source edition on the migration form for %s at %s",
    (provider, apiUrl, label, icon) => {
      const adapter = getSourceProviderAdapter(provider);
      const hosting = adapter.isCloudSourceUrl(apiUrl) ? "cloud" : "selfHosted";

      expect(adapter.presentation.formSource[hosting]).toEqual({ label, icon });
    },
  );

  test.each([
    ["github", "https://api.github.com", false],
    ["gitlab", "https://gitlab.com/api/v4", true],
    ["bitbucket-server", "https://bitbucket.example/rest/api/1.0", true],
    ["bitbucket-server", "https://api.bitbucket.org/2.0", false],
  ] as const)("selects cutover coverage for %s at %s", (provider, apiUrl, expected) => {
    expect(supportsProfileCutover(getSourceProviderAdapter(provider), apiUrl)).toBe(expected);
  });

  test("names each provider's namespaces and profile features", () => {
    const names = SOURCE_PROVIDERS.map((provider) => {
      const { presentation, profileFeatures } = getSourceProviderAdapter(provider);
      return [presentation.shortName, presentation.namespaceField, profileFeatures];
    });
    expect(names).toEqual([
      [
        "GitHub",
        "Source Org",
        { repositoryAnalysis: true, lfsTrackingReport: false, activityReport: false },
      ],
      [
        "GitLab",
        "Namespace",
        {
          cutoverChecks: true,
          repositoryAnalysis: false,
          lfsTrackingReport: false,
          activityReport: false,
        },
      ],
      [
        "Bitbucket",
        "Project Key",
        {
          cutoverChecks: true,
          repositoryAnalysis: false,
          lfsTrackingReport: true,
          activityReport: true,
        },
      ],
    ]);
  });
});
