import { describe, expect, test } from "bun:test";
import { KnownFailure, type KnownFailureCode } from "./known-failure";

// Inert fixtures shaped like credentials and provider diagnostics.
const TOKEN = "ghp_inertFixture0123456789abcdefghijkl";
const SIGNED_URL = "https://fixture.invalid/archive?signature=inert";

describe("KnownFailure", () => {
  test("carries a stable code and the message written by our code", () => {
    const failure = new KnownFailure("setting-missing", "ARCHIVE_DIR is required");
    expect(failure).toBeInstanceOf(Error);
    expect(failure.name).toBe("KnownFailure");
    expect(failure.code).toBe("setting-missing");
    expect(failure.message).toBe("ARCHIVE_DIR is required");
  });

  test("never keeps a cause, so provider errors cannot ride along", () => {
    const failure = KnownFailure.providerStatus("GitHub", 502);
    expect("cause" in failure).toBe(false);
  });

  test.each<[string, KnownFailure, KnownFailureCode, string]>([
    [
      "missing setting",
      KnownFailure.settingMissing("ARCHIVE_DIR"),
      "setting-missing",
      "ARCHIVE_DIR is required",
    ],
    [
      "invalid setting",
      KnownFailure.settingInvalid("GHES_TARGET_SSH_PORT", "port"),
      "setting-invalid",
      "GHES_TARGET_SSH_PORT must be an integer between 1 and 65535",
    ],
    [
      "permission",
      KnownFailure.permission("ARCHIVE_DIR"),
      "permission",
      "Permission denied for the resource configured in ARCHIVE_DIR",
    ],
    [
      "provider status",
      KnownFailure.providerStatus("GitLab", 403),
      "provider-status",
      "GitLab responded with HTTP 403",
    ],
    [
      "missing path",
      KnownFailure.filesystemMissing("ARCHIVE_DIR"),
      "filesystem-missing",
      "The path configured in ARCHIVE_DIR does not exist",
    ],
    [
      "docker",
      KnownFailure.dockerUnavailable(),
      "docker-unavailable",
      "Docker is not available to the dashboard process",
    ],
    [
      "exporter exit",
      KnownFailure.exporterExited(137),
      "exporter-exited",
      "The exporter exited with code 137",
    ],
    [
      "exporter without exit code",
      KnownFailure.exporterExited(null),
      "exporter-exited",
      "The exporter exited unexpectedly",
    ],
  ])("builds the %s failure", (_name, failure, code, message) => {
    expect(failure).toBeInstanceOf(KnownFailure);
    expect(failure.code).toBe(code);
    expect(failure.message).toBe(message);
  });

  test("factories accept only identifiers and numbers, so provider text cannot enter", () => {
    for (const bad of [TOKEN, SIGNED_URL, "ARCHIVE DIR", "archive_dir", ""]) {
      for (const make of [
        () => KnownFailure.settingMissing(bad),
        () => KnownFailure.settingInvalid(bad, "port"),
        () => KnownFailure.permission(bad),
        () => KnownFailure.filesystemMissing(bad),
      ]) {
        const error = (() => {
          try {
            make();
          } catch (caught) {
            return caught as Error;
          }
        })();
        expect(error).toBeInstanceOf(TypeError);
        expect(error?.message).not.toContain(bad || "never-empty");
      }
    }
    for (const status of [TOKEN, 99, 600, 200.5, Number.NaN] as unknown[]) {
      expect(() => KnownFailure.providerStatus("GitHub", status as number)).toThrow(TypeError);
    }
    expect(() => KnownFailure.providerStatus(TOKEN as never, 500)).toThrow(TypeError);
    for (const code of [TOKEN, 1.5, Number.NaN, -1] as unknown[]) {
      expect(() => KnownFailure.exporterExited(code as number)).toThrow(TypeError);
    }
  });
});
