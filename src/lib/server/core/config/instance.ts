import { z } from "zod";
import { ConfigIssueError } from "../config-issue";
import { catalogDefault, type SettingReader } from "./read";

const DASHBOARD_DATA_DIRECTORY = "./data";
const ANALYZER_DATA_DIRECTORY = "/data";
const port = z.int().min(1).max(65_535);

/** Dashboard process settings. Bootstrap values are parsed by authentication startup. */
export function instanceSettings(read: SettingReader) {
  return {
    dataDirectory: (): string => read.raw("DATA_DIR") || DASHBOARD_DATA_DIRECTORY,
    samlOrigin(): string | null {
      const url = URL.parse(read.trimmed("ORIGIN") ?? "");
      return url?.protocol === "https:" && url.href === `${url.origin}/` ? url.origin : null;
    },
    bootstrap: () => ({
      username: read.raw("GH_MIGRATE_USER"),
      password: read.raw("GH_MIGRATE_PASS"),
      allowUnauthenticated: read.raw("GH_MIGRATE_ALLOW_UNAUTHENTICATED"),
    }),
    /** Returned as configured: the metrics route rejects a token containing whitespace. */
    metricsToken: (): string | undefined => read.raw("GH_MIGRATE_METRICS_TOKEN"),
  };
}

/** Repository-analysis worker settings; it shares DATA_DIR with the dashboard. */
export function analyzerSettings(read: SettingReader) {
  return {
    dataDirectory: (): string => read.raw("DATA_DIR") || ANALYZER_DATA_DIRECTORY,
    workspaceRoot: (): string => read.raw("ANALYSIS_DIR") || catalogDefault("ANALYSIS_DIR"),
    /** An optional ceiling; anything but a positive integer means no ceiling. */
    workspaceLimitBytes(): number | undefined {
      const limit = Number(read.raw("ANALYSIS_WORKSPACE_LIMIT_BYTES") ?? "");
      return Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
    },
    runOnce: (): boolean => read.flag("ANALYSIS_RUN_ONCE"),
    /** The loopback health port, or undefined when the listener is disabled. */
    healthPort(): number | undefined {
      const value = read.raw("ANALYSIS_HEALTH_PORT");
      if (!value) return undefined;
      const parsed = port.safeParse(Number(value));
      if (!parsed.success) throw new ConfigIssueError("ANALYSIS_HEALTH_PORT", "port");
      return parsed.data;
    },
  };
}
