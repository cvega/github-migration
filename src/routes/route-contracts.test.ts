import { expect, test } from "bun:test";
import { load as layout } from "./+layout.server";
import { POST as restart } from "./api/migrate/[id]/restart/+server";
import { GET as events } from "./api/migrate/events/+server";
import { GET as profile } from "./api/profile/[id]/+server";

test("signed-out layout and profile expose only their authentication response", async () => {
  const event = { locals: { authEnabled: true }, params: { id: "unknown" } } as never;
  expect(await layout(event)).toEqual({ authEnabled: true });
  const response = await profile(event);
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: "Authentication required" });
});

test("invalid explicit replay cursor takes precedence over a valid header", async () => {
  const url = new URL("http://localhost/api/migrate/events?after=bad");
  const response = await events({
    url,
    request: new Request(url, { headers: { "Last-Event-ID": "0" } }),
    locals: {},
  } as never);
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    error: 'Invalid "after" / Last-Event-ID - must be a non-negative integer',
  });
});

test("operator restart rejects overrides before looking up the job", async () => {
  const response = await restart({
    locals: { user: { role: "operator", id: "operator" } },
    params: { id: "unknown" },
    request: new Request("http://localhost", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ targetOrg: "another" }),
    }),
  } as never);
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: "Operator restarts use only the assigned route" });
});
