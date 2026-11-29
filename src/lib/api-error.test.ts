import { describe, expect, test } from "bun:test";
import { readApiErrorReason } from "./api-error";

function respond(body: BodyInit | null, status: number, contentType = "application/json") {
  return new Response(body, { status, headers: { "content-type": contentType } });
}

describe("readApiErrorReason", () => {
  test("returns the reason the server wrote", async () => {
    const response = respond(JSON.stringify({ error: "ARCHIVE_DIR is required" }), 500);
    expect(await readApiErrorReason(response)).toBe("ARCHIVE_DIR is required");
  });

  test("ignores extra fields next to the reason", async () => {
    const response = respond(JSON.stringify({ error: "Discovery failed", reason: "auth" }), 502);
    expect(await readApiErrorReason(response)).toBe("Discovery failed");
  });

  test.each([
    ["a non-JSON body", "<html>bad gateway</html>", "text/html"],
    ["malformed JSON", "{not json", "application/json"],
    ["a JSON array", "[]", "application/json"],
    ["null", "null", "application/json"],
    ["a missing reason", "{}", "application/json"],
    ["a blank reason", JSON.stringify({ error: "   " }), "application/json"],
    ["a non-string reason", JSON.stringify({ error: { detail: "x" } }), "application/json"],
    ["an empty body", "", "application/json"],
  ])("names the HTTP status for %s", async (_name, body, type) => {
    expect(await readApiErrorReason(respond(body, 503, type))).toBe("HTTP 503");
  });

  test("bounds a very long reason", async () => {
    const reason = await readApiErrorReason(
      respond(JSON.stringify({ error: "x".repeat(5000) }), 500),
    );
    expect(reason.length).toBeLessThanOrEqual(300);
    expect(reason.endsWith("…")).toBe(true);
  });

  test("falls back to the HTTP status when the body cannot be read", async () => {
    const response = respond(JSON.stringify({ error: "late" }), 500);
    await response.text();
    expect(await readApiErrorReason(response)).toBe("HTTP 500");
  });
});
