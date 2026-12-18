import type { SourceEdition } from "$lib/source/editions";
import type { SourceProvider } from "$lib/source-provider";
import { isSettingName, type SettingName } from "./setting-names";

/**
 * Operator-facing configuration problems. An issue names an environment
 * variable and a fixed rule from this module; it never carries the configured
 * value, so it is safe for capability reports, setup pages and logs.
 */
const RULES = {
  uuid: "must be a UUID",
  required: "is required",
  "absolute-path": "must be an absolute path",
  "pem-bundle": "must name a readable PEM bundle containing at least one certificate",
  "pem-private-key": "must be PEM or base64-encoded PEM",
  port: "must be an integer between 1 and 65535",
  "positive-integer": "must be a positive integer",
  "ghec-api-url": "must be https://api.github.com or https://api.<subdomain>.ghe.com",
  "valid-url": "must be a valid URL",
  "exporter-runtime":
    "must be a command name or path using only A-Z, a-z, 0-9, '.', '_', '/' or '-'",
  "docker-size": "must be a positive Docker size such as 512m or 2g",
  cpus: "must be a number between 0.1 and 64",
  "pids-limit": "must be an integer between 16 and 4096",
} as const;

export type ConfigRule = keyof typeof RULES;

export interface ConfigIssue {
  /** Environment variable name, or null when the failure is not attributable. */
  variable: string | null;
  text: string;
}

// Provenance: only issues made by ConfigIssueError's constructor are trusted,
// so a look-alike object or a rewritten property never reaches a public message.
const ISSUES = new WeakMap<object, ConfigIssue>();
const UNATTRIBUTED_ISSUE: ConfigIssue = Object.freeze({
  variable: null,
  text: "Configuration is invalid",
});

/** Reject anything that is not a supported setting name, without echoing it. */
export function assertSettingName(variable: string): asserts variable is SettingName {
  if (!isSettingName(variable)) {
    throw new TypeError("A configuration issue requires a supported environment variable name");
  }
}

/** Name a setting problem with a fixed rule; the configured value is never part of it. */
export function configIssueText(variable: SettingName, rule: ConfigRule): string {
  assertSettingName(variable);
  return `${variable} ${RULES[rule]}`;
}

export class ConfigIssueError extends TypeError {
  readonly issue: ConfigIssue;

  constructor(variable: SettingName, rule: ConfigRule) {
    const text = configIssueText(variable, rule);
    super(text);
    this.name = "ConfigIssueError";
    this.issue = Object.freeze({ variable, text });
    ISSUES.set(this, this.issue);
    Object.freeze(this);
  }
}

/** Only a fixed settings block is recorded when a selected connection disappears. */
export function missingSourceConnection(
  provider: SourceProvider,
  hosting: SourceEdition["hosting"],
  purpose: "migration" | "profile",
) {
  const vendor = { github: "GITHUB", gitlab: "GITLAB", "bitbucket-server": "BITBUCKET" }[provider];
  const block = hosting === "cloud" ? `${vendor}_CLOUD_SOURCE_*` : `${vendor}_SOURCE_*`;
  const text = `Selected ${purpose === "migration" ? "migration" : "profile"} connection is unavailable. Check ${block}.`;
  const error = new Error(text);
  ISSUES.set(error, Object.freeze({ variable: null, text }));
  return error;
}

/** The issue of an error this module made, or null for anything else, including look-alikes. */
export function configIssueOf(error: unknown): ConfigIssue | null {
  return (typeof error === "object" && error !== null && ISSUES.get(error)) || null;
}

/** Run independent checks and keep one safe issue for each that fails. */
export function collectConfigIssues(checks: ReadonlyArray<() => unknown>): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  for (const check of checks) {
    try {
      check();
    } catch (error) {
      // Other errors may quote configured values (for example malformed URLs).
      issues.push(configIssueOf(error) ?? UNATTRIBUTED_ISSUE);
    }
  }
  return issues;
}

/** Read an optional positive-integer setting; blank means the fallback. */
export function readPositiveIntegerSetting(
  variable: SettingName,
  value: string | undefined,
  fallback: number,
): number {
  if (!value?.trim()) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new ConfigIssueError(variable, "positive-integer");
  }
  return parsed;
}
