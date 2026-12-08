import { describe, expect, test } from "bun:test";
import {
  isKnownFailure,
  KnownFailure,
  type KnownFailureCode,
  knownFailureMessage,
} from "./known-failure";

// Inert fixtures shaped like credentials and provider diagnostics.
const TOKEN = "ghp_inertFixture0123456789abcdefghijkl";
const SIGNED_URL = "https://fixture.invalid/archive?signature=inert";

describe("KnownFailure", () => {
  test("carries a stable code and the message written by our code", () => {
    const failure = KnownFailure.settingMissing("ARCHIVE_DIR");
    expect(failure).toBeInstanceOf(Error);
    expect(failure.name).toBe("KnownFailure");
    expect(failure.code).toBe("setting-missing");
    expect(failure.message).toBe("ARCHIVE_DIR is required");
  });

  test("cannot be constructed outside the factories", () => {
    const Forged = KnownFailure as unknown as new (code: string, message: string) => KnownFailure;
    expect(() => new Forged("setting-missing", `provider said ${TOKEN}`)).toThrow(TypeError);
    class Subclass extends (KnownFailure as unknown as new (...args: unknown[]) => KnownFailure) {
      constructor() {
        super("permission", `provider said ${TOKEN}`);
      }
    }
    expect(() => new Subclass()).toThrow(TypeError);
    expect(() => Reflect.construct(Forged, ["permission", TOKEN], Object)).toThrow(TypeError);
  });

  test("a look-alike object is not a known failure", () => {
    const spoofs = [
      Object.assign(Object.create(KnownFailure.prototype), { code: "permission", message: TOKEN }),
      Object.assign(new Error(TOKEN), { name: "KnownFailure", code: "permission" }),
      { name: "KnownFailure", code: "permission", message: TOKEN },
    ];
    for (const spoof of spoofs) {
      expect(isKnownFailure(spoof)).toBe(false);
      expect(knownFailureMessage(spoof)).toBeNull();
    }
    expect(isKnownFailure(KnownFailure.dockerUnavailable())).toBe(true);
  });

  test("its public text cannot be changed after creation", () => {
    const failure = KnownFailure.providerStatus("GitHub", 502);
    const text = "GitHub responded with HTTP 502";
    expect(() => {
      (failure as { message: string }).message = TOKEN;
    }).toThrow(TypeError);
    expect(() => Object.defineProperty(failure, "message", { value: TOKEN })).toThrow(TypeError);
    expect(() => Object.defineProperty(failure, "cause", { value: new Error(TOKEN) })).toThrow(
      TypeError,
    );
    expect(() => {
      (failure as { code: string }).code = "permission";
    }).toThrow(TypeError);
    expect(() => Object.setPrototypeOf(failure, Object.prototype)).toThrow(TypeError);
    expect(failure.message).toBe(text);
    expect(knownFailureMessage(failure)).toBe(text);
    expect(failure.code).toBe("provider-status");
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
    const unrecognized = [
      TOKEN.toUpperCase(),
      "SYNTHETIC_CREDENTIAL_SHAPED_VALUE_0123456789",
      "NOT_A_SUPPORTED_SETTING",
    ];
    for (const bad of [TOKEN, SIGNED_URL, "ARCHIVE DIR", "archive_dir", "", ...unrecognized]) {
      for (const make of [
        () => KnownFailure.settingMissing(bad as never),
        () => KnownFailure.settingInvalid(bad as never, "port"),
        () => KnownFailure.permission(bad as never),
        () => KnownFailure.filesystemMissing(bad as never),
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

test("archive refusal rounds required GB up and available GB down", () => {
  expect(
    KnownFailure.exportSpace("group/sub/project", 10_000_000_001, 9_999_999_999).message,
  ).toContain("about 11 GB free on the archive volume and 9.9 GB is available");
  for (const invalid of [TOKEN, SIGNED_URL])
    expect(() => KnownFailure.exportSizeUnknown(invalid)).toThrow(TypeError);
});
