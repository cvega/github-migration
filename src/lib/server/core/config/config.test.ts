import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates } from "node:tls";
import { Glob } from "bun";
import { type ConfigRule, configIssueOf, configIssueText } from "../config-issue";
import { SETTING_NAMES, type SettingName } from "../setting-names";
import { CONFIG_CATALOG, CONFIG_SECTIONS, DEPLOYMENT_ONLY_VARIABLES } from "./catalog";
import type { Environment } from "./environment";
import {
  type AppConfig,
  assertNoRenamedSettings,
  childProcessEnvironment,
  config,
  createConfig,
} from "./index";
import { RENAMED_SETTINGS } from "./renamed";

const SENTINEL = "inert-config-sentinel";

function configWith(values: Environment): AppConfig {
  return createConfig(() => values);
}

function issueOf(read: () => unknown) {
  try {
    read();
  } catch (error) {
    return configIssueOf(error);
  }
  return null;
}

describe("configuration catalog", () => {
  test("every entry belongs to a known section", () => {
    for (const entry of Object.values(CONFIG_CATALOG)) {
      expect(CONFIG_SECTIONS).toContain(entry.section);
    }
  });

  test("every name a configuration issue may report is cataloged", () => {
    expect(SETTING_NAMES.filter((name) => !(name in CONFIG_CATALOG))).toEqual([]);
  });

  test("every cataloged variable is read by a section", async () => {
    const sources: string[] = [];
    for await (const file of new Glob("*.ts").scan(import.meta.dir)) {
      if (file === "catalog.ts" || file.endsWith(".test.ts")) continue;
      sources.push(await Bun.file(`${import.meta.dir}/${file}`).text());
    }
    const text = sources.join("\n");
    // GitHub credentials are read per side through a `${prefix}_<suffix>` template.
    const unread = Object.keys(CONFIG_CATALOG).filter((name) => {
      const side = name.match(
        /^(?:GITHUB_(?:CLOUD_)?SOURCE|GHEC_TARGET)_(TOKEN|APP_ID|APP_PRIVATE_KEY|APP_INSTALLATION_ID)$/,
      );
      return side ? !text.includes(`\${prefix}_${side[1]}`) : !text.includes(`"${name}"`);
    });
    expect(unread).toEqual([]);
  });
});

describe("renamed settings", () => {
  function refusalOf(environment: Environment): string | null {
    try {
      assertNoRenamedSettings(() => environment);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    return null;
  }

  test("names each old setting and its replacement without the configured value", () => {
    const message = refusalOf({
      GH_SOURCE_PAT: SENTINEL,
      BITBUCKET_CLOUD_EMAIL: SENTINEL,
      GHES_SSH_COMMAND_TIMEOUT_MS: SENTINEL,
      GITHUB_SOURCE_TOKEN: SENTINEL,
    });
    expect(message).toContain("GH_SOURCE_PAT -> GITHUB_SOURCE_TOKEN");
    expect(message).toContain("BITBUCKET_CLOUD_EMAIL -> BITBUCKET_CLOUD_SOURCE_USERNAME");
    expect(message).toContain("GHES_SSH_COMMAND_TIMEOUT_MS -> GHES_TARGET_SSH_TIMEOUT_MS");
    expect(message).not.toContain(SENTINEL);
  });

  test("current names, blank old entries and an empty environment start", () => {
    expect(refusalOf({})).toBeNull();
    expect(refusalOf({ GH_SOURCE_PAT: "", GH_TARGET_ORG: "  " })).toBeNull();
    expect(
      refusalOf(Object.fromEntries(Object.keys(CONFIG_CATALOG).map((name) => [name, SENTINEL]))),
    ).toBeNull();
  });

  test.each([
    "GITHUB_ALLOW_CREDENTIAL_OVERRIDE",
    "GH_ALLOW_CREDENTIAL_OVERRIDE",
    "GITHUB_SOURCE_ALLOWED_URLS",
    "GH_ALLOWED_SOURCE_API_URLS",
  ])("refuses removed %s without exposing its value", (key) => {
    expect(refusalOf({ [key]: SENTINEL })).toBe(
      `Remove ${key} and configure the GitHub source connection`,
    );
    expect(refusalOf({ [key]: " " })).toBeNull();
  });
  test("every old setting is refused and every replacement is a current name", () => {
    const old = Object.keys(RENAMED_SETTINGS);
    const message = refusalOf(Object.fromEntries(old.map((name) => [name, SENTINEL])));
    for (const name of old) expect(message).toContain(`${name} -> `);
    const known = new Set<string>([...Object.keys(CONFIG_CATALOG), ...DEPLOYMENT_ONLY_VARIABLES]);
    expect(Object.values(RENAMED_SETTINGS).filter((name) => !known.has(name))).toEqual([]);
    expect(old.filter((name) => known.has(name))).toEqual([]);
  });
});

describe("configuration defaults", () => {
  test("legacy source, target and credential override settings have no effect", () => {
    const settings = configWith({
      GH_SOURCE_ORG: "old",
      GH_TARGET_PAT: "old",
      GH_ALLOW_CREDENTIAL_OVERRIDE: "false",
      BITBUCKET_SERVER_PASSWORD: "old",
      BITBUCKET_CLOUD_EMAIL: "old",
      GITLAB_SOURCE_NAMESPACE: "old",
      GHES_TARGET_API_URL: "https://old.example",
    });
    expect(settings.sources.github.organizations()).toEqual([]);
    expect(settings.auth.target.pat()).toBeUndefined();
    expect(settings.sources.bitbucket.password()).toBeUndefined();
    expect(settings.sources.bitbucket.cloudCredentials().email).toBe("");
    expect(settings.sources.gitlab.namespaces()).toEqual([]);
    expect(settings.targets.ghes.apiUrl()).toBeUndefined();
  });

  test.each([
    "http://api.acme.ghe.com",
    "https://api.acme.ghe.com.example",
    "https://github.com",
    "https://api.acme.ghe.com/token",
  ])("rejects invalid GHEC target %s", (value) => {
    expect(issueOf(configWith({ GHEC_TARGET_URL: value }).targets.ghec.apiUrl)?.variable).toBe(
      "GHEC_TARGET_URL",
    );
  });

  test("an empty environment yields the documented defaults", () => {
    const config = configWith({});
    expect(config.instance.dataDirectory()).toBe("./data");
    expect(config.analyzer.dataDirectory()).toBe("/data");
    expect(config.analyzer.workspaceRoot()).toBe("/analysis");
    expect(config.analyzer.workspaceLimitBytes()).toBeUndefined();
    expect(config.analyzer.runOnce()).toBe(false);
    expect(config.analyzer.healthPort()).toBeUndefined();
    expect(config.sources.github.apiUrlOrDefault()).toBe("https://api.github.com");
    expect(config.sources.github.insecureTlsApiUrls()).toEqual([""]);
    expect(config.sources.bitbucket.allowInsecureHttp()).toBe(false);
    expect(config.sources.bitbucket.sshPort()).toBe(22);
    expect(config.sources.bitbucket.sharedHome()).toBe(
      "/var/atlassian/application-data/bitbucket/shared",
    );
    expect(config.targets.ghes.id()).toBe("ghes");
    expect(config.targets.ghes.sshPort()).toBe(122);
    expect(config.targets.ghes.sshUsername()).toBe("admin");
    expect(config.targets.ghes.remoteDirectory()).toBe("/home/admin");
    expect(config.archive.downloadRoot()).not.toBe("");
    expect({
      runtime: config.exporter.runtime(),
      memory: config.exporter.memory(),
      cpus: config.exporter.cpus(),
      pidsLimit: config.exporter.pidsLimit(),
      tmpfsSize: config.exporter.tmpfsSize(),
    }).toEqual({
      runtime: "docker",
      memory: "2g",
      cpus: 2,
      pidsLimit: 256,
      tmpfsSize: "1g",
    });
    expect(config.timeouts.ghesExportMs()).toBe(6 * 60 * 60 * 1_000);
    expect(config.timeouts.ghesSshCommandMs()).toBe(6 * 60 * 60 * 1_000);
    expect(config.timeouts.gitlabArchiveDownloadMs()).toBe(30 * 60 * 1_000);
    expect(config.retention.migrationRows()).toBe(100_000);
    expect(config.retention.profileRuns()).toBe(500);
  });

  test.each([
    ["100", 100],
    [" 2147483647 ", 2_147_483_647],
    ["", 6 * 60 * 60 * 1_000],
    ["0", 6 * 60 * 60 * 1_000],
    ["-5", 6 * 60 * 60 * 1_000],
    ["1.5", 6 * 60 * 60 * 1_000],
    ["2147483648", 6 * 60 * 60 * 1_000],
    ["soon", 6 * 60 * 60 * 1_000],
  ])("GHES timeouts read %p as %p", (value, expected) => {
    const config = configWith({
      GHES_TARGET_EXPORT_TIMEOUT_MS: value,
      GHES_TARGET_SSH_TIMEOUT_MS: value,
    });
    expect(config.timeouts.ghesExportMs()).toBe(expected);
    expect(config.timeouts.ghesSshCommandMs()).toBe(expected);
  });

  test("analyzer settings parse their documented forms", () => {
    const config = configWith({
      DATA_DIR: "/srv/data",
      ANALYSIS_DIR: "/srv/analysis",
      ANALYSIS_WORKSPACE_LIMIT_BYTES: "1024",
      ANALYSIS_RUN_ONCE: "true",
      ANALYSIS_HEALTH_PORT: "3001",
    });
    expect(config.analyzer.dataDirectory()).toBe("/srv/data");
    expect(config.instance.dataDirectory()).toBe("/srv/data");
    expect(config.analyzer.workspaceRoot()).toBe("/srv/analysis");
    expect(config.analyzer.workspaceLimitBytes()).toBe(1024);
    expect(config.analyzer.runOnce()).toBe(true);
    expect(config.analyzer.healthPort()).toBe(3001);
    for (const limit of ["0", "-1", "1.5", "lots"]) {
      expect(
        configWith({ ANALYSIS_WORKSPACE_LIMIT_BYTES: limit }).analyzer.workspaceLimitBytes(),
      ).toBeUndefined();
    }
  });

  test("secrets are returned for use but only from the reader that owns them", () => {
    const config = configWith({ GH_MIGRATE_METRICS_TOKEN: SENTINEL, GH_MIGRATE_PASS: SENTINEL });
    expect(config.instance.metricsToken()).toBe(SENTINEL);
    expect(config.instance.bootstrap()).toEqual({
      username: undefined,
      password: SENTINEL,
      allowUnauthenticated: undefined,
    });
  });
});

const INVALID: ReadonlyArray<[SettingName, string, (config: AppConfig) => unknown, ConfigRule]> = [
  ["GHEC_TARGET_URL", "https://example.test", (c) => c.targets.ghec.apiUrl(), "ghec-api-url"],
  ["ANALYSIS_HEALTH_PORT", "70000", (c) => c.analyzer.healthPort(), "port"],
  ["ANALYSIS_HEALTH_PORT", " ", (c) => c.analyzer.healthPort(), "port"],
  ["ARCHIVE_DIR", " ", (c) => c.archive.directory(), "required"],
  ["ARCHIVE_DIR", "relative/archives", (c) => c.archive.directory(), "absolute-path"],
  ["BITBUCKET_EXPORTER_IMAGE", " ", (c) => c.exporter.bitbucketImage(), "required"],
  [
    "BITBUCKET_SOURCE_MAX_ARCHIVE_BYTES",
    "0",
    (c) => c.sources.bitbucket.maxArchiveBytes(),
    "positive-integer",
  ],
  ["BITBUCKET_SOURCE_TOKEN", " ", (c) => c.sources.bitbucket.requiredPassword(), "required"],
  [
    "BITBUCKET_SOURCE_SHARED_HOME",
    "shared",
    (c) => c.sources.bitbucket.sharedHome(),
    "absolute-path",
  ],
  [
    "BITBUCKET_SOURCE_SSH_HOST_KEY_SHA256",
    "",
    (c) => c.sources.bitbucket.sshHostFingerprint(),
    "required",
  ],
  ["BITBUCKET_SOURCE_SSH_PORT", "-22", (c) => c.sources.bitbucket.sshPort(), "positive-integer"],
  ["BITBUCKET_SOURCE_SSH_PRIVATE_KEY", " ", (c) => c.sources.bitbucket.sshPrivateKey(), "required"],
  ["BITBUCKET_SOURCE_SSH_USERNAME", "", (c) => c.sources.bitbucket.sshUsername(), "required"],
  ["BITBUCKET_SOURCE_URL", "", (c) => c.sources.bitbucket.sftpUrl(), "required"],
  ["BITBUCKET_SOURCE_URL", "not a url", (c) => c.sources.bitbucket.sftpUrl(), "valid-url"],
  ["BITBUCKET_SOURCE_USERNAME", " ", (c) => c.sources.bitbucket.requiredUsername(), "required"],
  ["EXPORTER_ARCHIVE_VOLUME", "", (c) => c.exporter.archiveVolume(), "required"],
  ["EXPORTER_CPUS", "65", (c) => c.exporter.cpus(), "cpus"],
  ["EXPORTER_CPUS", "1e1", (c) => c.exporter.cpus(), "cpus"],
  ["EXPORTER_MEMORY", "lots", (c) => c.exporter.memory(), "docker-size"],
  ["EXPORTER_PIDS_LIMIT", "8", (c) => c.exporter.pidsLimit(), "pids-limit"],
  ["EXPORTER_RUNTIME", "docker run", (c) => c.exporter.runtime(), "exporter-runtime"],
  ["EXPORTER_TMPFS_SIZE", "0g", (c) => c.exporter.tmpfsSize(), "docker-size"],
  ["GHES_TARGET_TOKEN", " ", (c) => c.targets.ghes.adminToken(), "required"],
  ["GHES_TARGET_USERNAME", "", (c) => c.targets.ghes.adminUsername(), "required"],
  ["GHES_TARGET_REMOTE_DIR", "tmp", (c) => c.targets.ghes.remoteDirectory(), "absolute-path"],
  ["GHES_TARGET_SSH_HOST_KEY_SHA256", " ", (c) => c.targets.ghes.sshHostFingerprint(), "required"],
  ["GHES_TARGET_SSH_PORT", "65536", (c) => c.targets.ghes.sshPort(), "port"],
  [
    "GHES_TARGET_SSH_PRIVATE_KEY",
    "bm90IGEga2V5",
    (c) => c.targets.ghes.sshPrivateKey(),
    "pem-private-key",
  ],
  ["GHES_TARGET_SSH_PRIVATE_KEY", "", (c) => c.targets.ghes.sshPrivateKey(), "required"],
  [
    "GITLAB_SOURCE_ARCHIVE_DOWNLOAD_TIMEOUT_MS",
    "1.5",
    (c) => c.timeouts.gitlabArchiveDownloadMs(),
    "positive-integer",
  ],
  [
    "GITLAB_SOURCE_MAX_ARCHIVE_BYTES",
    "-1",
    (c) => c.sources.gitlab.maxArchiveBytes(),
    "positive-integer",
  ],
  ["GITLAB_SOURCE_TOKEN", " ", (c) => c.sources.gitlab.requiredToken(), "required"],
  [
    "GITLAB_SOURCE_PROFILE_REQUEST_BUDGET",
    "many",
    (c) => c.sources.gitlab.profileRequestBudget(),
    "positive-integer",
  ],
  ["GITLAB_SOURCE_USERNAME", "", (c) => c.sources.gitlab.requiredUsername(), "required"],
  [
    "GITLAB_CLOUD_SOURCE_ARCHIVE_DOWNLOAD_TIMEOUT_MS",
    "0",
    (c) => c.timeouts.gitlabArchiveDownloadMs("cloud"),
    "positive-integer",
  ],
  [
    "GITLAB_CLOUD_SOURCE_MAX_ARCHIVE_BYTES",
    "0",
    (c) => c.sources.gitlab.maxArchiveBytes("cloud"),
    "positive-integer",
  ],
  [
    "GITLAB_CLOUD_SOURCE_PROFILE_REQUEST_BUDGET",
    "0",
    (c) => c.sources.gitlab.profileRequestBudget("cloud"),
    "positive-integer",
  ],
  ["GITLAB_CLOUD_SOURCE_TOKEN", " ", (c) => c.sources.gitlab.requiredToken("cloud"), "required"],
  [
    "GITLAB_CLOUD_SOURCE_USERNAME",
    " ",
    (c) => c.sources.gitlab.requiredUsername("cloud"),
    "required",
  ],
  ["SOURCE_CA_BUNDLE", "/missing/source-ca.pem", (c) => c.sources.caBundle(), "pem-bundle"],
  ["GITLAB_EXPORTER_IMAGE", " ", (c) => c.exporter.gitlabImage(), "required"],
];

describe("invalid settings", () => {
  test.each(INVALID)("%s=%p reports its variable and rule", (variable, value, read, rule) => {
    expect(issueOf(() => read(configWith({ [variable]: value })))).toEqual({
      variable,
      text: configIssueText(variable, rule),
    });
  });

  test("an issue never carries the configured value", () => {
    const config = configWith({
      GHES_TARGET_SSH_PORT: SENTINEL,
      EXPORTER_RUNTIME: `${SENTINEL} --privileged`,
      ARCHIVE_DIR: SENTINEL,
      BITBUCKET_SOURCE_URL: SENTINEL,
    });
    for (const read of [
      config.targets.ghes.sshPort,
      config.exporter.runtime,
      config.archive.directory,
      config.sources.bitbucket.sftpUrl,
    ]) {
      expect(JSON.stringify(issueOf(read))).not.toContain(SENTINEL);
    }
  });

  test("every validated setting has an invalid-value case", () => {
    const covered = new Set(INVALID.map(([variable]) => variable));
    expect(SETTING_NAMES.filter((name) => !covered.has(name))).toEqual([]);
  });
});

test("source trust adds a PEM certificate to the runtime roots and rejects a malformed certificate safely", () => {
  const directory = mkdtempSync(join(tmpdir(), "source-trust-"));
  const file = join(directory, "roots.pem");
  const configured = () => configWith({ SOURCE_CA_BUNDLE: file }).sources.caBundle();
  try {
    const roots = getCACertificates("default");
    writeFileSync(file, roots[0]!);
    expect(configured()?.ca).toEqual([...roots, roots[0]!]);
    writeFileSync(file, `-----BEGIN CERTIFICATE-----\n${SENTINEL}\n-----END CERTIFICATE-----`);
    expect(issueOf(configured)).toEqual({
      variable: "SOURCE_CA_BUNDLE",
      text: configIssueText("SOURCE_CA_BUNDLE", "pem-bundle"),
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("read-once configuration instances", () => {
  /** A source whose every read returns different values, like a mutating environment. */
  function drifting(): { source: () => Environment; reads: () => number } {
    let reads = 0;
    return {
      source: () => {
        reads += 1;
        return {
          GHES_TARGET_EXPORT_TIMEOUT_MS: String(reads),
          GITLAB_SOURCE_TOKEN: ` token-${reads} `,
          GITHUB_SOURCE_ORGS: `org-${reads}`,
        };
      },
      reads: () => reads,
    };
  }

  test("one instance returns the values its first read observed", () => {
    const { source } = drifting();
    const instance = createConfig(source);
    expect(instance.timeouts.ghesExportMs()).toBe(1);
    expect(instance.timeouts.ghesExportMs()).toBe(1);
    expect(instance.sources.gitlab.token()).toBe("token-1");
    expect(instance.sources.github.organizations()).toEqual(["org-1"]);
    expect(instance.sources.github.organizations()).toEqual(["org-1"]);
  });

  test("the environment is not read until a setting is, and then only once", () => {
    const { source, reads } = drifting();
    const instance = createConfig(source);
    expect(reads()).toBe(0);
    instance.timeouts.ghesSshCommandMs();
    instance.sources.gitlab.token();
    expect(reads()).toBe(1);
  });

  test("instances are isolated from each other and from later environment changes", () => {
    const environment: Record<string, string> = { GHES_TARGET_SSH_PORT: "2222" };
    const first = createConfig(() => environment);
    expect(first.targets.ghes.sshPort()).toBe(2222);
    environment.GHES_TARGET_SSH_PORT = "not-a-port";
    expect(first.targets.ghes.sshPort()).toBe(2222);
    const second = createConfig(() => environment);
    expect(issueOf(() => second.targets.ghes.sshPort())?.variable).toBe("GHES_TARGET_SSH_PORT");
    expect(first.targets.ghes.sshPort()).toBe(2222);
  });

  test("an invalid value is still reported only when its setting is read", () => {
    const instance = configWith({ GHES_TARGET_SSH_PORT: "70000", EXPORTER_CPUS: "65" });
    expect(instance.targets.ghes.sshHost()).toBeUndefined();
    expect(instance.exporter.runtime()).toBe("docker");
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(issueOf(() => instance.targets.ghes.sshPort())).toEqual({
        variable: "GHES_TARGET_SSH_PORT",
        text: configIssueText("GHES_TARGET_SSH_PORT", "port"),
      });
    }
  });

  test("an instance captures only cataloged variables", () => {
    const touched = new Set<string>();
    const environment = new Proxy<Record<string, string>>(
      { UNRELATED_SECRET: SENTINEL, GITHUB_SOURCE_TOKEN: "pat" },
      {
        get(target, key) {
          touched.add(String(key));
          return target[key as string];
        },
        ownKeys() {
          throw new Error("the environment must not be enumerated");
        },
      },
    );
    const instance = createConfig(() => environment);
    expect(instance.auth.source.pat()).toBe("pat");
    expect(touched.has("GITHUB_SOURCE_TOKEN")).toBe(true);
    expect(touched.has("UNRELATED_SECRET")).toBe(false);
  });

  test("the process-wide configuration follows live environment overrides", () => {
    const saved = process.env.GHES_TARGET_EXPORT_TIMEOUT_MS;
    try {
      process.env.GHES_TARGET_EXPORT_TIMEOUT_MS = "1000";
      expect(config.timeouts.ghesExportMs()).toBe(1000);
      process.env.GHES_TARGET_EXPORT_TIMEOUT_MS = "2000";
      expect(config.timeouts.ghesExportMs()).toBe(2000);
    } finally {
      if (saved === undefined) delete process.env.GHES_TARGET_EXPORT_TIMEOUT_MS;
      else process.env.GHES_TARGET_EXPORT_TIMEOUT_MS = saved;
    }
  });
});

describe("child process environment", () => {
  test("inherits the process environment and applies overrides", () => {
    expect(childProcessEnvironment()).toBe(process.env);
    const child = childProcessEnvironment({ CONFIG_CHILD_FIXTURE: "override" });
    expect(child.CONFIG_CHILD_FIXTURE).toBe("override");
    expect(child.PATH).toBe(process.env.PATH);
    expect(process.env.CONFIG_CHILD_FIXTURE).toBeUndefined();
  });
});

describe("source hosting", () => {
  test.each([
    [
      { GITHUB_SOURCE_URL: `https://${SENTINEL}@api.github.com` },
      "GITHUB_SOURCE_URL must identify GHES. GitHub.com now uses GITHUB_CLOUD_SOURCE_*",
    ],
    [
      { GITHUB_SOURCE_TOKEN: SENTINEL },
      "GITHUB_SOURCE_URL must identify GHES. GitHub.com now uses GITHUB_CLOUD_SOURCE_*",
    ],
    [
      {
        GITHUB_SOURCE_APP_ID: "1",
        GITHUB_SOURCE_APP_INSTALLATION_ID: "2",
        GITHUB_SOURCE_APP_PRIVATE_KEY: SENTINEL,
      },
      "GITHUB_SOURCE_URL must identify GHES. GitHub.com now uses GITHUB_CLOUD_SOURCE_*",
    ],
    [
      { GITHUB_SOURCE_URL: "https://api.github.com" },
      "GITHUB_SOURCE_URL must identify GHES. GitHub.com now uses GITHUB_CLOUD_SOURCE_*",
    ],
    [
      { GITHUB_SOURCE_URL: "https://api.acme.ghe.com" },
      "GITHUB_SOURCE_URL must identify GHES. GitHub.com now uses GITHUB_CLOUD_SOURCE_*",
    ],
    [
      { GITHUB_CLOUD_SOURCE_URL: "https://appliance.example" },
      "GITHUB_CLOUD_SOURCE_URL must be blank for GitHub.com or https://api.<subdomain>.ghe.com for GHE.com. GHES uses GITHUB_SOURCE_URL",
    ],
    [
      { GITLAB_SOURCE_URL: "https://gitlab.com/api/v4" },
      "GITLAB_SOURCE_URL must identify a self-hosted instance. For cloud use GITLAB_CLOUD_SOURCE_*",
    ],
    [
      { BITBUCKET_SOURCE_URL: "https://api.bitbucket.org/2.0" },
      "BITBUCKET_SOURCE_URL must identify a self-hosted instance. For cloud use BITBUCKET_CLOUD_SOURCE_*",
    ],
  ] as const)("rejects a source hosting mismatch", (values, message) => {
    expect(configWith(values).sources.assertHosting).toThrow(new Error(message));
  });

  test("refuses the removed Bitbucket edition selector", () => {
    expect(() => assertNoRenamedSettings(() => ({ BITBUCKET_SOURCE_EDITION: SENTINEL }))).toThrow(
      new Error(
        "Remove BITBUCKET_SOURCE_EDITION and configure the Bitbucket edition's source settings",
      ),
    );
  });

  test("reads credentials and scopes independently even with both blocks configured", () => {
    const c = configWith({
      GITHUB_SOURCE_URL: "https://ghes.example/api/v3",
      GITHUB_SOURCE_TOKEN: "local",
      GITHUB_SOURCE_ORGS: "local-org",
      GITHUB_CLOUD_SOURCE_URL: "https://api.example.ghe.com",
      GITHUB_CLOUD_SOURCE_APP_ID: "1",
      GITHUB_CLOUD_SOURCE_APP_INSTALLATION_ID: "2",
      GITHUB_CLOUD_SOURCE_APP_PRIVATE_KEY: SENTINEL,
      GITHUB_CLOUD_SOURCE_ORGS: "hosted-org",
      GITLAB_CLOUD_SOURCE_GROUPS: "group",
      GITLAB_CLOUD_SOURCE_TOKEN: "hosted",
      GITLAB_SOURCE_TOKEN: "local",
      BITBUCKET_CLOUD_SOURCE_TOKEN: "cloud",
      BITBUCKET_SOURCE_TOKEN: "dc",
      BITBUCKET_CLOUD_SOURCE_WORKSPACE: "workspace",
      BITBUCKET_SOURCE_PROJECTS: "DC",
    });
    c.sources.assertHosting();
    expect(c.auth.source.app("cloud").installationId).toBe("2");
    expect(c.auth.source.pat("self-hosted")).toBe("local");
    expect(c.sources.github.apiUrl()).toBe("https://api.example.ghe.com");
    expect(c.sources.github.organizations("cloud")).toEqual(["hosted-org"]);
    expect(c.sources.github.organizations("self-hosted")).toEqual(["local-org"]);
    expect(c.sources.gitlab.apiUrl("cloud")).toBe("https://gitlab.com/api/v4");
    expect(c.sources.gitlab.namespaces("cloud")).toEqual(["group"]);
    expect(c.sources.gitlab.token("self-hosted")).toBe("local");
    expect(c.sources.bitbucket.password("self-hosted")).toBe("dc");
    expect(c.sources.bitbucket.password("cloud")).toBe("cloud");
    expect(c.sources.bitbucket.projectKeys("self-hosted")).toEqual(["DC"]);
    expect(c.sources.bitbucket.projectKeys("cloud")).toEqual(["workspace"]);
    expect(configWith({}).sources.github.apiUrlOrDefault("self-hosted")).toBe("");
    expect(
      configWith({
        GITHUB_CLOUD_SOURCE_APP_ID: "1",
        GITHUB_SOURCE_TOKEN: "local",
      }).auth.source.pat(),
    ).toBe("local");
  });
});
