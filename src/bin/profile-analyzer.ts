#!/usr/bin/env bun

import { assertNoRenamedSettings, config } from "$lib/server/core/config";
import { closeStore, initStore } from "$lib/server/core/db";
import {
  processNextRepositoryAnalysisJob,
  runRepositoryAnalysisClaimLoop,
} from "$lib/server/profile/repository-analysis/claim-loop";
import { createAnalyzerHealth } from "$lib/server/profile/repository-analysis/health";
import { DOMAIN_STORES } from "$lib/server/schemas";

assertNoRenamedSettings();
config.sources.assertHosting();
const settings = config.analyzer;
const dataDirectory = settings.dataDirectory();
const workspaceRoot = settings.workspaceRoot();
const operationalCeilingBytes = settings.workspaceLimitBytes();
const sourceCa = config.sources.caBundle()?.ca;
const controller = new AbortController();

process.on("SIGINT", () => controller.abort());
process.on("SIGTERM", () => controller.abort());

let healthServer: ReturnType<typeof Bun.serve> | undefined;
try {
  initStore(`${dataDirectory}/gh-migrate.db`, DOMAIN_STORES, { runStartupHooks: false });
  console.log(`[profile-analyzer] Watching for repository analysis jobs in ${workspaceRoot}`);
  const options = {
    workspaceRoot,
    sourceCa,
    leaseOwner: `profile-analyzer-${process.pid}`,
    operationalCeilingBytes,
    signal: controller.signal,
  };
  if (settings.runOnce()) {
    const processed = await processNextRepositoryAnalysisJob(options);
    console.log(
      processed ? "[profile-analyzer] One-job run completed" : "[profile-analyzer] No queued jobs",
    );
  } else {
    const healthPort = settings.healthPort();
    const health = createAnalyzerHealth();
    if (healthPort !== undefined) {
      healthServer = Bun.serve({
        hostname: "127.0.0.1",
        port: healthPort,
        routes: { "/health": { GET: health.response } },
        fetch: () => new Response(null, { status: 404 }),
      });
    }
    await runRepositoryAnalysisClaimLoop({ ...options, onProgress: health.reportProgress });
  }
} finally {
  await healthServer?.stop(true);
  closeStore();
}
