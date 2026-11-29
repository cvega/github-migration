import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { type ConfigRule, configIssueOf, configIssueText } from "../config-issue";
import { SETTING_NAMES, type SettingName } from "../setting-names";
import { CONFIG_CATALOG, CONFIG_SECTIONS } from "./catalog";
import type { Environment } from "./environment";
import { type AppConfig, childProcessEnvironment, createConfig } from "./index";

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
        /^GH_(?:SOURCE|TARGET)_(PAT|APP_ID|APP_PRIVATE_KEY|APP_INSTALLATION_ID)$/,
      );
      return side ? !text.includes(`\${prefix}_${side[1]}`) : !text.includes(`"${name}"`);
    });
    expect(unread).toEqual([]);
  });
});

describe("configuration defaults", () => {
  test("an empty environment yields the documented defaults", () => {
    const config = configWith({});
    expect(config.instance.dataDirectory()).toBe("./data");
    expect(config.analyzer.dataDirectory()).toBe("/data");
    expect(config.analyzer.workspaceRoot()).toBe("/analysis");
    expect(config.analyzer.workspaceLimitBytes()).toBeUndefined();
    expect(config.analyzer.runOnce()).toBe(false);
    expect(config.analyzer.healthPort()).toBeUndefined();
    expect(config.auth.credentialOverrideAllowed()).toBe(true);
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
      network: config.exporter.network(),
      memory: config.exporter.memory(),
      cpus: config.exporter.cpus(),
      pidsLimit: config.exporter.pidsLimit(),
      tmpfsSize: config.exporter.tmpfsSize(),
    }).toEqual({
      runtime: "docker",
      network: "bridge",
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
      GHES_EXPORT_TIMEOUT_MS: value,
      GHES_SSH_COMMAND_TIMEOUT_MS: value,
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
  ["ANALYSIS_HEALTH_PORT", "70000", (c) => c.analyzer.healthPort(), "port"],
  ["ANALYSIS_HEALTH_PORT", " ", (c) => c.analyzer.healthPort(), "port"],
  ["ARCHIVE_DIR", " ", (c) => c.archive.directory(), "required"],
  ["ARCHIVE_DIR", "relative/archives", (c) => c.archive.directory(), "absolute-path"],
  ["BBS_EXPORTER_IMAGE", " ", (c) => c.exporter.bitbucketImage(), "required"],
  [
    "BITBUCKET_SERVER_MAX_ARCHIVE_BYTES",
    "0",
    (c) => c.sources.bitbucket.maxArchiveBytes(),
    "positive-integer",
  ],
  ["BITBUCKET_SERVER_PASSWORD", " ", (c) => c.sources.bitbucket.requiredPassword(), "required"],
  [
    "BITBUCKET_SERVER_SHARED_HOME",
    "shared",
    (c) => c.sources.bitbucket.sharedHome(),
    "absolute-path",
  ],
  [
    "BITBUCKET_SERVER_SSH_HOST_KEY_SHA256",
    "",
    (c) => c.sources.bitbucket.sshHostFingerprint(),
    "required",
  ],
  ["BITBUCKET_SERVER_SSH_PORT", "-22", (c) => c.sources.bitbucket.sshPort(), "positive-integer"],
  ["BITBUCKET_SERVER_SSH_PRIVATE_KEY", " ", (c) => c.sources.bitbucket.sshPrivateKey(), "required"],
  ["BITBUCKET_SERVER_SSH_USERNAME", "", (c) => c.sources.bitbucket.sshUsername(), "required"],
  ["BITBUCKET_SERVER_URL", "", (c) => c.sources.bitbucket.sftpUrl(), "required"],
  ["BITBUCKET_SERVER_URL", "not a url", (c) => c.sources.bitbucket.sftpUrl(), "valid-url"],
  ["BITBUCKET_SERVER_USERNAME", " ", (c) => c.sources.bitbucket.requiredUsername(), "required"],
  ["EXPORTER_ARCHIVE_VOLUME", "", (c) => c.exporter.archiveVolume(), "required"],
  ["EXPORTER_CPUS", "65", (c) => c.exporter.cpus(), "cpus"],
  ["EXPORTER_CPUS", "1e1", (c) => c.exporter.cpus(), "cpus"],
  ["EXPORTER_MEMORY", "lots", (c) => c.exporter.memory(), "docker-size"],
  ["EXPORTER_NETWORK", "host", (c) => c.exporter.network(), "docker-network"],
  ["EXPORTER_PIDS_LIMIT", "8", (c) => c.exporter.pidsLimit(), "pids-limit"],
  ["EXPORTER_RUNTIME", "docker run", (c) => c.exporter.runtime(), "exporter-runtime"],
  ["EXPORTER_TMPFS_SIZE", "0g", (c) => c.exporter.tmpfsSize(), "docker-size"],
  ["GHES_TARGET_ADMIN_PAT", " ", (c) => c.targets.ghes.adminToken(), "required"],
  ["GHES_TARGET_ADMIN_USERNAME", "", (c) => c.targets.ghes.adminUsername(), "required"],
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
  ["GITLAB_SOURCE_PAT", " ", (c) => c.sources.gitlab.requiredToken(), "required"],
  [
    "GITLAB_SOURCE_PROFILE_REQUEST_BUDGET",
    "many",
    (c) => c.sources.gitlab.profileRequestBudget(),
    "positive-integer",
  ],
  ["GITLAB_SOURCE_USERNAME", "", (c) => c.sources.gitlab.requiredUsername(), "required"],
  ["GL_EXPORTER_IMAGE", " ", (c) => c.exporter.gitlabImage(), "required"],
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
      BITBUCKET_SERVER_URL: SENTINEL,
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

describe("child process environment", () => {
  test("inherits the process environment and applies overrides", () => {
    expect(childProcessEnvironment()).toBe(process.env);
    const child = childProcessEnvironment({ CONFIG_CHILD_FIXTURE: "override" });
    expect(child.CONFIG_CHILD_FIXTURE).toBe("override");
    expect(child.PATH).toBe(process.env.PATH);
    expect(process.env.CONFIG_CHILD_FIXTURE).toBeUndefined();
  });
});
