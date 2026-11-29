import { expect, test } from "bun:test";
import { KnownFailure } from "./known-failure";
import { publicFailureMessage, safeErrorReason } from "./safe-error";

test("only reports recognized classes and numeric HTTP status codes", () => {
  const diagnostic = "Authorization: Bearer inert-test-token";
  const error = Object.assign(
    new TypeError(diagnostic, {
      cause: new Error("https://fixture.invalid/archive?signature=inert"),
    }),
    { name: diagnostic, status: 403 },
  );
  expect(safeErrorReason(new Error(diagnostic), "Export failed")).toBe("Export failed");
  expect(safeErrorReason(error)).toBe("TypeError");
  expect(safeErrorReason(error, "Import failed")).toBe("Import failed (HTTP 403)");
  expect(safeErrorReason({ status: diagnostic }, "Import failed")).toBe("Import failed");
});

test("surfaces a known failure's own message, with or without a caller context", () => {
  const failure = KnownFailure.filesystemMissing("ARCHIVE_DIR");
  expect(safeErrorReason(failure)).toBe("The path configured in ARCHIVE_DIR does not exist");
  expect(safeErrorReason(failure, "GHES import failed")).toBe(
    "GHES import failed: The path configured in ARCHIVE_DIR does not exist",
  );
});

test("a token-shaped value in the context or a wrapped error never changes a known failure", () => {
  const token = "ghp_inertFixture0123456789abcdefghijkl";
  const failure = KnownFailure.providerStatus("GitHub", 401);
  expect(() =>
    Object.defineProperty(failure, "cause", { value: new Error(`Bearer ${token}`) }),
  ).toThrow(TypeError);
  expect(safeErrorReason(failure)).not.toContain(token);
  expect(safeErrorReason(failure, "Upload failed")).toBe(
    "Upload failed: GitHub responded with HTTP 401",
  );
});

test("an error that only imitates a known failure keeps today's safe behavior", () => {
  const imitation = Object.assign(new Error("Authorization: Bearer inert-test-token"), {
    name: "KnownFailure",
    code: "provider-status",
  });
  expect(safeErrorReason(imitation)).toBe("Error");
  expect(safeErrorReason(imitation, "Import failed")).toBe("Import failed");
});

test("public messages reveal only known failures and otherwise use the caller's fallback", () => {
  expect(publicFailureMessage(KnownFailure.dockerUnavailable(), "Internal server error")).toBe(
    "Docker is not available to the dashboard process",
  );
  const secret = new Error("Authorization: Bearer inert-test-token");
  expect(publicFailureMessage(secret, "Internal server error")).toBe("Internal server error");
  expect(publicFailureMessage("plain string", "Internal server error")).toBe(
    "Internal server error",
  );
});

test("a look-alike or rewritten known failure never reaches a public message", () => {
  const token = "ghp_inertFixture0123456789abcdefghijkl";
  const spoofs = [
    Object.assign(Object.create(KnownFailure.prototype), { code: "permission", message: token }),
    Object.assign(new Error(token), { name: "KnownFailure", code: "permission" }),
  ];
  for (const spoof of spoofs) {
    expect(safeErrorReason(spoof)).not.toContain(token);
    expect(safeErrorReason(spoof, "Import failed")).not.toContain(token);
    expect(publicFailureMessage(spoof, "Internal server error")).toBe("Internal server error");
  }
  const failure = KnownFailure.dockerUnavailable();
  expect(() => {
    (failure as { message: string }).message = token;
  }).toThrow(TypeError);
  expect(safeErrorReason(failure)).toBe("Docker is not available to the dashboard process");
});
