import { type Visibility, visibilityLabel } from "$lib/repository-visibility";
import { assertSettingName, type ConfigRule, configIssueText } from "./config-issue";
import type { SettingName } from "./setting-names";

/**
 * A failure whose cause the application already understands. Its message is
 * written by our code and is safe to show to an operator, so `safeErrorReason`
 * surfaces it where it would otherwise hide every other error's text.
 *
 * Only the factories can make one: the constructor needs a module-private token
 * and every instance is recorded in a registry. Public sinks ask the registry
 * (`isKnownFailure`, `knownFailureMessage`) instead of trusting `instanceof` or
 * the writable `message` of whatever object they were handed, and instances are
 * frozen. The factories accept only supported setting names, closed provider
 * labels, admitted repository paths and integers, and there is no `cause`, so provider text cannot enter.
 */
export type KnownFailureCode =
  | "setting-missing"
  | "setting-invalid"
  | "permission"
  | "provider-status"
  | "filesystem-missing"
  | "docker-unavailable"
  | "exporter-exited"
  | "export-preflight"
  | "appliance-capacity";

/** Closed set so a caller cannot pass provider-supplied text as a provider name. */
const PROVIDER_LABELS = [
  "GitHub",
  "GitLab",
  "Bitbucket Server",
  "GitHub Enterprise Server",
] as const;
export type KnownFailureProvider = (typeof PROVIDER_LABELS)[number];

function requireInteger(value: unknown, min: number, max: number, what: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`${what} must be an integer between ${min} and ${max}`);
  }
  return value;
}

// Only the admitted source path belongs in a capacity diagnostic. In particular,
// a provider response or a signed URL must never become operator-visible text.
function exportRepository(repo: string) {
  if (!/^[\p{L}\p{N}._~-]+(?:\/[\p{L}\p{N}._~-]+)+$/u.test(repo))
    throw new TypeError("Invalid export repository path");
  return repo;
}

function gb(bytes: number, round: (n: number) => number) {
  requireInteger(bytes, 0, Number.MAX_SAFE_INTEGER, "Bytes");
  if (bytes < 10e9) return (round(bytes / 1e8) / 10).toFixed(1);
  return String(round(bytes / 1e9));
}

const CONSTRUCTION_TOKEN = Symbol("KnownFailure");
const MESSAGES = new WeakMap<object, string>();

export class KnownFailure extends Error {
  readonly code: KnownFailureCode;

  private constructor(token: symbol, code: KnownFailureCode, message: string) {
    if (token !== CONSTRUCTION_TOKEN) {
      throw new TypeError("A KnownFailure is created only by its factories");
    }
    super(message);
    this.name = "KnownFailure";
    this.code = code;
    MESSAGES.set(this, message);
    Object.freeze(this);
  }

  static settingMissing(variable: SettingName): KnownFailure {
    return new KnownFailure(
      CONSTRUCTION_TOKEN,
      "setting-missing",
      configIssueText(variable, "required"),
    );
  }

  static settingInvalid(variable: SettingName, rule: ConfigRule): KnownFailure {
    return new KnownFailure(CONSTRUCTION_TOKEN, "setting-invalid", configIssueText(variable, rule));
  }

  /** The credential or path named by `variable` does not allow the operation. */
  static permission(variable: SettingName): KnownFailure {
    assertSettingName(variable);
    return new KnownFailure(
      CONSTRUCTION_TOKEN,
      "permission",
      `Permission denied for the resource configured in ${variable}`,
    );
  }

  static bitbucketSizePasswordRequired(): KnownFailure {
    return new KnownFailure(
      CONSTRUCTION_TOKEN,
      "permission",
      "Bitbucket Data Center repository sizes need the migration user's password in BITBUCKET_SOURCE_TOKEN; HTTP access tokens can't read sizes.",
    );
  }

  static providerStatus(provider: KnownFailureProvider, status: number): KnownFailure {
    if (!PROVIDER_LABELS.includes(provider)) throw new TypeError("Unknown provider label");
    const checked = requireInteger(status, 100, 599, "An HTTP status");
    return new KnownFailure(
      CONSTRUCTION_TOKEN,
      "provider-status",
      `${provider} responded with HTTP ${checked}`,
    );
  }

  static filesystemMissing(variable: SettingName): KnownFailure {
    assertSettingName(variable);
    return new KnownFailure(
      CONSTRUCTION_TOKEN,
      "filesystem-missing",
      `The path configured in ${variable} does not exist`,
    );
  }

  static exportSizeUnknown(repo: string): KnownFailure {
    return new KnownFailure(
      CONSTRUCTION_TOKEN,
      "export-preflight",
      `${exportRepository(repo)} hasn't been profiled, so its export size is unknown. Profile it, then restart.`,
    );
  }

  static exportSpace(repo: string, required: number, available: number): KnownFailure {
    return new KnownFailure(
      CONSTRUCTION_TOKEN,
      "export-preflight",
      `Not enough space to export ${exportRepository(repo)}. It needs about ${gb(required, Math.ceil)} GB free on the archive volume and ${gb(available, Math.floor)} GB is available. Free up space or wait for running exports to finish, then restart.`,
    );
  }

  static applianceSpace(
    repo: string,
    webUrl: string,
    required: number,
    available: number | null,
  ): KnownFailure {
    const host = new URL(webUrl).hostname;
    const path = exportRepository(repo);
    return new KnownFailure(
      CONSTRUCTION_TOKEN,
      "appliance-capacity",
      available === null
        ? `Could not verify free space on ${host} to import ${path}. Check the appliance upload directory, then restart.`
        : `Not enough space on ${host} to import ${path}. It needs about ${gb(required, Math.ceil)} GB free and ${gb(available, Math.floor)} GB is available. Free up space on the appliance, then restart.`,
    );
  }

  static archiveOwnerMissing(
    repo: string,
    kind?: "GitLab group" | "Bitbucket project",
  ): KnownFailure {
    if (kind !== undefined && kind !== "GitLab group" && kind !== "Bitbucket project")
      throw new TypeError("Invalid organization label");
    return new KnownFailure(
      CONSTRUCTION_TOKEN,
      "export-preflight",
      !kind
        ? `${exportRepository(repo)}'s export doesn't show which organization owns it, so it wasn't uploaded. Export it again, then restart. If this repeats, the export is incomplete; report it.`
        : `${exportRepository(repo)} belongs to a personal namespace, and GHES imports need a repository owned by a ${kind}. Move it into one, profile it again, then restart.`,
    );
  }

  static archiveVisibilityUnknown(repo: string): KnownFailure {
    return new KnownFailure(
      CONSTRUCTION_TOKEN,
      "export-preflight",
      `${exportRepository(repo)}'s export doesn't show the repository's visibility, so it wasn't uploaded. Export it again, then restart. If this repeats, the export is incomplete; report it.`,
    );
  }

  static uploadedArchiveUnreadable(repo: string, webUrl: string): KnownFailure {
    const host = new URL(webUrl).hostname;
    return new KnownFailure(
      CONSTRUCTION_TOKEN,
      "export-preflight",
      `${exportRepository(repo)}'s archive was sent to ${host}, but its visibility can't be confirmed because the local copy can't be read. The import was stopped before it ran, so nothing was imported. Ask an administrator to discard this migration, then start a new one.`,
    );
  }

  static archiveTooOpen(
    repo: string,
    webUrl: string,
    choice: Exclude<Visibility, "public">,
  ): KnownFailure {
    if (choice !== "internal" && choice !== "private") throw new TypeError("Invalid visibility");
    const host = new URL(webUrl).hostname;
    return new KnownFailure(
      CONSTRUCTION_TOKEN,
      "export-preflight",
      `${exportRepository(repo)} is Public at the source, and GHES imports keep the source's visibility, so it would be readable on ${host} before it could be made ${visibilityLabel(choice)}. Choose Public, or make it private at the source, then restart.`,
    );
  }

  static dockerUnavailable(): KnownFailure {
    return new KnownFailure(
      CONSTRUCTION_TOKEN,
      "docker-unavailable",
      "Docker is not available to the dashboard process",
    );
  }

  /** `null` when the process ended without an exit code, for example after a signal. */
  static exporterExited(exitCode: number | null): KnownFailure {
    if (exitCode === null) {
      return new KnownFailure(
        CONSTRUCTION_TOKEN,
        "exporter-exited",
        "The exporter exited unexpectedly",
      );
    }
    const checked = requireInteger(exitCode, 0, 255, "An exit code");
    return new KnownFailure(
      CONSTRUCTION_TOKEN,
      "exporter-exited",
      `The exporter exited with code ${checked}`,
    );
  }
}

/** True only for instances the factories made; look-alikes and subclasses are not. */
export function isKnownFailure(error: unknown): error is KnownFailure {
  return typeof error === "object" && error !== null && MESSAGES.has(error);
}

/** The message our code wrote, read from the registry rather than the writable property. */
export function knownFailureMessage(error: unknown): string | null {
  return (typeof error === "object" && error !== null && MESSAGES.get(error)) || null;
}
