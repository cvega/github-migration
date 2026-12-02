/**
 * Typed application configuration. Every setting is defined once in
 * `catalog.ts` and read through these grouped sections; no other module reads
 * the environment (enforced by `bun run verify config-reads`).
 *
 * Readers are functions evaluated at call time, so each setting is validated
 * only when the feature that needs it runs, and an invalid value raises a
 * ConfigIssueError naming the variable and rule, never the value.
 *
 * `createConfig` returns an instance that reads its source once, on the first
 * setting read, and parses every later read from that capture. The
 * process-wide `config` instead reads the live environment on each call, so
 * tests and operators that change `process.env` see the change.
 */
import { type EnvironmentSource, processEnvironment, readOnce } from "./environment";
import { archiveSettings, exporterSettings, ghesTargetSettings } from "./ghes";
import { authSettings, ghecTargetSettings, githubSourceSettings } from "./github";
import { assertSourceHosting } from "./hosting";
import { analyzerSettings, instanceSettings } from "./instance";
import { retentionSettings, timeoutSettings } from "./limits";
import { bitbucketSourceSettings, gitlabSourceSettings } from "./providers";
import { type SettingReader, settingReader } from "./read";
import { sourceCaSetting } from "./source-ca";

export { childProcessEnvironment } from "./environment";
export { decodeBase64Pem } from "./read";
export { assertNoRenamedSettings } from "./renamed";

function sections(read: SettingReader) {
  return {
    instance: instanceSettings(read),
    auth: authSettings(read),
    sources: {
      assertHosting: () => assertSourceHosting(read),
      caBundle: sourceCaSetting(() => read.trimmed("SOURCE_CA_BUNDLE")),
      github: githubSourceSettings(read),
      gitlab: gitlabSourceSettings(read),
      bitbucket: bitbucketSourceSettings(read),
    },
    targets: {
      ghec: ghecTargetSettings(read),
      ghes: ghesTargetSettings(read),
    },
    exporter: exporterSettings(read),
    archive: archiveSettings(read),
    retention: retentionSettings(read),
    timeouts: timeoutSettings(read),
    analyzer: analyzerSettings(read),
  };
}

export type AppConfig = ReturnType<typeof sections>;

/** Configuration that reads `source` once, however often its settings are read. */
export function createConfig(source: EnvironmentSource = processEnvironment): AppConfig {
  return sections(settingReader(readOnce(source)));
}

/** Configuration over the live process environment, read on every access. */
export const config: AppConfig = sections(settingReader(processEnvironment));
