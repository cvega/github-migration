/**
 * Typed application configuration. Every setting is defined once in
 * `catalog.ts` and read through these grouped sections; no other module reads
 * the environment (enforced by `bun run verify config-reads`).
 *
 * Readers are functions evaluated at call time, so each setting is validated
 * only when the feature that needs it runs, and an invalid value raises a
 * ConfigIssueError naming the variable and rule, never the value.
 */
import { type EnvironmentSource, processEnvironment } from "./environment";
import { archiveSettings, exporterSettings, ghesTargetSettings } from "./ghes";
import { authSettings, ghecTargetSettings, githubSourceSettings } from "./github";
import { analyzerSettings, instanceSettings } from "./instance";
import { retentionSettings, timeoutSettings } from "./limits";
import { bitbucketSourceSettings, gitlabSourceSettings, profileSourceSettings } from "./providers";
import { settingReader } from "./read";

export { childProcessEnvironment } from "./environment";
export { decodeBase64Pem } from "./read";

export function createConfig(source: EnvironmentSource = processEnvironment) {
  const read = settingReader(source);
  return {
    instance: instanceSettings(read),
    auth: authSettings(read),
    sources: {
      github: githubSourceSettings(read),
      gitlab: gitlabSourceSettings(read),
      bitbucket: bitbucketSourceSettings(read),
      profile: profileSourceSettings(read),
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

export type AppConfig = ReturnType<typeof createConfig>;

/** Configuration over the live process environment. */
export const config: AppConfig = createConfig();
