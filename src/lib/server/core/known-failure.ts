import { assertSettingName, type ConfigRule, configIssueText } from "./config-issue";

/**
 * A failure whose cause the application already understands. The message is
 * written by our code and is safe to show to an operator, so `safeErrorReason`
 * surfaces it where it would otherwise hide every other error's text.
 *
 * There is deliberately no `cause`: wrapping a provider error here would let
 * its text travel with the failure. Build instances with the factories, which
 * accept only identifiers and numbers. The constructor is for the rare message
 * that is a literal in our own source.
 */
export type KnownFailureCode =
  | "setting-missing"
  | "setting-invalid"
  | "permission"
  | "provider-status"
  | "filesystem-missing"
  | "docker-unavailable"
  | "exporter-exited";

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

export class KnownFailure extends Error {
  readonly code: KnownFailureCode;

  constructor(code: KnownFailureCode, message: string) {
    super(message);
    this.name = "KnownFailure";
    this.code = code;
  }

  static settingMissing(variable: string): KnownFailure {
    return new KnownFailure("setting-missing", configIssueText(variable, "required"));
  }

  static settingInvalid(variable: string, rule: ConfigRule): KnownFailure {
    return new KnownFailure("setting-invalid", configIssueText(variable, rule));
  }

  /** The credential or path named by `variable` does not allow the operation. */
  static permission(variable: string): KnownFailure {
    assertSettingName(variable);
    return new KnownFailure(
      "permission",
      `Permission denied for the resource configured in ${variable}`,
    );
  }

  static providerStatus(provider: KnownFailureProvider, status: number): KnownFailure {
    if (!PROVIDER_LABELS.includes(provider)) throw new TypeError("Unknown provider label");
    const checked = requireInteger(status, 100, 599, "An HTTP status");
    return new KnownFailure("provider-status", `${provider} responded with HTTP ${checked}`);
  }

  static filesystemMissing(variable: string): KnownFailure {
    assertSettingName(variable);
    return new KnownFailure(
      "filesystem-missing",
      `The path configured in ${variable} does not exist`,
    );
  }

  static dockerUnavailable(): KnownFailure {
    return new KnownFailure(
      "docker-unavailable",
      "Docker is not available to the dashboard process",
    );
  }

  /** `null` when the process ended without an exit code, for example after a signal. */
  static exporterExited(exitCode: number | null): KnownFailure {
    if (exitCode === null) {
      return new KnownFailure("exporter-exited", "The exporter exited unexpectedly");
    }
    const checked = requireInteger(exitCode, 0, 255, "An exit code");
    return new KnownFailure("exporter-exited", `The exporter exited with code ${checked}`);
  }
}
