import { describe, expect, test } from "bun:test";
import type { Handle } from "@sveltejs/kit/hooks";
import type { AuthPrincipal } from "./auth/model";
import { createRequestHandler } from "./request-handler";

type HandleInput = Parameters<Handle>[0];

function inputFor(
  path: string,
  options: {
    cookie?: string;
    acceptEncoding?: string;
    contentType?: string;
    method?: string;
    origin?: string;
  } = {},
): { input: HandleInput; locals: App.Locals; resolved: () => number } {
  let resolveCalls = 0;
  const locals = {} as App.Locals;
  const request = new Request(`http://localhost${path}`, {
    method: options.method,
    headers: {
      ...(options.contentType ? { "content-type": options.contentType } : {}),
      ...(options.acceptEncoding ? { "accept-encoding": options.acceptEncoding } : {}),
      ...(options.origin ? { origin: options.origin } : {}),
    },
  });
  const event = {
    route: { id: new URL(request.url).pathname },
    url: new URL(request.url),
    request,
    locals,
    cookies: {
      get: () => options.cookie,
    },
  } as unknown as HandleInput["event"];
  const resolve = (async () => {
    resolveCalls += 1;
    return new Response("response body", {
      headers: { "content-type": options.contentType ?? "text/html" },
    });
  }) as HandleInput["resolve"];

  return { input: { event, resolve }, locals, resolved: () => resolveCalls };
}

function handler(authEnabled = true, role: "admin" | "operator" = "admin"): Handle {
  const principal: AuthPrincipal = {
    user: {
      id: "user-1",
      username: "operator",
      displayName: null,
      role,
      isActive: true,
      mustChangePassword: false,
    },
    sessionTokenHash: "valid-hash",
  };
  return createRequestHandler({
    authEnabled,
    sessionCookie: "session",
    resolveSession: (token) => (token === "valid" ? principal : null),
  });
}

function passwordChangeHandler(): Handle {
  return createRequestHandler({
    authEnabled: true,
    sessionCookie: "session",
    resolveSession: () => ({
      user: {
        id: "user-1",
        username: "operator",
        displayName: null,
        role: "operator",
        isActive: true,
        mustChangePassword: true,
      },
      sessionTokenHash: "valid-hash",
    }),
  });
}

describe("request authentication hook", () => {
  test.each([
    "/api/profile",
    "/api/migrate/events",
    "/migrate/batches/private",
    "/setup",
    "/admin/users",
    "/profile/private",
    "/api/rate-limits",
  ])("does not resolve unscoped route %s for a named operator", async (path) => {
    const fixture = inputFor(path, { cookie: "valid" });
    expect((await handler(true, "operator")(fixture.input)).status).toBe(404);
    expect(fixture.resolved()).toBe(0);
  });

  test.each(["/", "/profile", "/profile/[id]", "/migrate"])(
    "serves the shared page %s privately",
    async (path) => {
      const fixture = inputFor(path, { cookie: "valid" });
      const response = await handler(true, "operator")(fixture.input);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
    },
  );

  test.each(["/login", "/logout", "/api/health", "/api/ready"])(
    "allows public path %s without a session and applies security headers",
    async (path) => {
      const fixture = inputFor(path);
      const response = await handler()(fixture.input);

      expect(response.status).toBe(200);
      expect(fixture.resolved()).toBe(1);
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(fixture.locals.authEnabled).toBe(true);
    },
  );

  test.each(["POST", "PUT", "PATCH", "DELETE"])(
    "rejects authenticated cross-origin %s API mutations",
    async (method) => {
      const fixture = inputFor("/api/migrate/migrations", {
        cookie: "valid",
        method,
        origin: "https://attacker.example",
      });
      const response = await handler()(fixture.input);

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: "Cross-origin API requests are forbidden" });
      expect(fixture.resolved()).toBe(0);
    },
  );

  test("allows an authenticated same-origin API mutation", async () => {
    const fixture = inputFor("/api/migrate/migrations", {
      cookie: "valid",
      method: "POST",
      origin: "http://localhost",
    });
    const response = await handler()(fixture.input);

    expect(response.status).toBe(200);
    expect(fixture.resolved()).toBe(1);
  });

  test("returns a secured JSON 401 for an API request without a valid session", async () => {
    const fixture = inputFor("/api/migrate/migrations", { cookie: "invalid" });
    const response = await handler()(fixture.input);

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(fixture.resolved()).toBe(0);
  });

  test("routes only metrics scrapes to their independent token authentication", async () => {
    for (const method of ["GET", "HEAD"]) {
      const fixture = inputFor("/api/metrics", { method });
      expect((await handler()(fixture.input)).status).toBe(200);
      expect(fixture.resolved()).toBe(1);
    }

    for (const path of ["/api/metrics/extra", "/api/migrate"]) {
      const fixture = inputFor(path);
      expect((await handler()(fixture.input)).status).toBe(401);
      expect(fixture.resolved()).toBe(0);
    }
    const mutation = inputFor("/api/metrics", { method: "POST" });
    expect((await handler()(mutation.input)).status).toBe(401);
    expect(mutation.resolved()).toBe(0);
  });

  test("redirects a protected page request without a session", async () => {
    const fixture = inputFor("/migrate");
    await expect(handler()(fixture.input)).rejects.toMatchObject({
      status: 302,
      location: "/login",
    });
    expect(fixture.resolved()).toBe(0);
  });

  test("resolves a protected request with a valid session", async () => {
    const fixture = inputFor("/migrate", { cookie: "valid" });
    const response = await handler()(fixture.input);

    expect(response.status).toBe(200);
    expect(fixture.resolved()).toBe(1);
    expect(fixture.locals.user?.username).toBe("operator");
    expect(fixture.locals.sessionTokenHash).toBe("valid-hash");
  });

  test("requires a password change before protected pages and APIs", async () => {
    const pageFixture = inputFor("/migrate", { cookie: "valid" });
    await expect(passwordChangeHandler()(pageFixture.input)).rejects.toMatchObject({
      status: 302,
      location: "/account/password",
    });

    const apiFixture = inputFor("/api/migrate", { cookie: "valid" });
    const apiResponse = await passwordChangeHandler()(apiFixture.input);
    expect(apiResponse.status).toBe(403);
    expect(await apiResponse.json()).toEqual({ error: "Password change required" });

    const passwordFixture = inputFor("/account/password", { cookie: "valid" });
    expect((await passwordChangeHandler()(passwordFixture.input)).status).toBe(200);
  });

  test("allows API clients that do not send an Origin header", async () => {
    const fixture = inputFor("/api/migrate/migrations", {
      cookie: "valid",
      method: "POST",
      contentType: "application/json",
    });

    const response = await handler()(fixture.input);

    expect(response.status).toBe(200);
    expect(fixture.resolved()).toBe(1);
  });

  test("bypasses session checks when authentication is disabled", async () => {
    const fixture = inputFor("/migrate", { cookie: "invalid" });
    const response = await handler(false)(fixture.input);

    expect(response.status).toBe(200);
    expect(fixture.locals.authEnabled).toBe(false);
  });

  test("compresses eligible responses when gzip is accepted", async () => {
    const fixture = inputFor("/login", {
      acceptEncoding: "gzip, deflate",
      contentType: "application/json",
    });
    const response = await handler()(fixture.input);

    expect(response.headers.get("content-encoding")).toBe("gzip");
    expect(response.headers.get("vary")).toBe("Accept-Encoding");
    const decoded = await new Response(
      response.body?.pipeThrough(new DecompressionStream("gzip")),
    ).text();
    expect(decoded).toBe("response body");
  });

  test("does not gzip when the client explicitly rejects it", async () => {
    const fixture = inputFor("/login", {
      acceptEncoding: "br, gzip;q=0, *;q=1",
      contentType: "application/json",
    });
    const response = await handler()(fixture.input);

    expect(response.headers.get("content-encoding")).toBeNull();
    expect(response.headers.get("vary")).toBe("Accept-Encoding");
    expect(await response.text()).toBe("response body");
  });

  test("accepts gzip case-insensitively through a positive wildcard", async () => {
    const fixture = inputFor("/login", {
      acceptEncoding: "br;q=0.5, *;Q=0.25",
      contentType: "text/html",
    });
    const response = await handler()(fixture.input);

    expect(response.headers.get("content-encoding")).toBe("gzip");
    expect(response.headers.get("vary")).toBe("Accept-Encoding");
  });
});

describe("characterization: request policy order and response shaping", () => {
  function eventFor(
    path: string,
    options: {
      cookie?: string;
      method?: string;
      origin?: string;
      routeId?: string | null;
      acceptEncoding?: string;
      response?: () => Response;
    } = {},
  ) {
    let resolveCalls = 0;
    const locals = {} as App.Locals;
    const request = new Request(`http://localhost${path}`, {
      method: options.method,
      headers: {
        ...(options.origin ? { origin: options.origin } : {}),
        ...(options.acceptEncoding ? { "accept-encoding": options.acceptEncoding } : {}),
      },
    });
    const url = new URL(request.url);
    const event = {
      route: {
        id: options.routeId === undefined ? url.pathname : options.routeId,
      },
      url,
      request,
      locals,
      cookies: { get: () => options.cookie },
    } as unknown as HandleInput["event"];
    const resolve = (async () => {
      resolveCalls += 1;
      return (
        options.response?.() ?? new Response("ok", { headers: { "content-type": "text/html" } })
      );
    }) as HandleInput["resolve"];
    return { input: { event, resolve }, locals, resolved: () => resolveCalls };
  }

  function handlerFor(user: Partial<AuthPrincipal["user"]>, authEnabled = true): Handle {
    return createRequestHandler({
      authEnabled,
      sessionCookie: "session",
      resolveSession: (token) =>
        token === "valid"
          ? {
              user: {
                id: "user-1",
                username: "someone",
                displayName: null,
                role: "admin",
                isActive: true,
                mustChangePassword: false,
                ...user,
              },
              sessionTokenHash: "hash",
            }
          : null,
    });
  }

  async function expectJsonError(response: Response, status: number, error: string) {
    expect(response.status).toBe(status);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(response.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(response.headers.get("permissions-policy")).toBe(
      "camera=(), microphone=(), geolocation=()",
    );
    expect(await response.json()).toEqual({ error });
  }

  test("authentication runs before the cross-origin check", async () => {
    const fixture = eventFor("/api/migrate", {
      method: "POST",
      origin: "https://evil.example",
    });
    await expectJsonError(await handlerFor({})(fixture.input), 401, "Unauthorized");
    expect(fixture.resolved()).toBe(0);
  });

  test("a required password change runs before the cross-origin check", async () => {
    const fixture = eventFor("/api/migrate", {
      cookie: "valid",
      method: "POST",
      origin: "https://evil.example",
    });
    const response = await handlerFor({ mustChangePassword: true })(fixture.input);
    await expectJsonError(response, 403, "Password change required");
  });

  test("a required password change still allows public paths and metrics scrapes", async () => {
    for (const [path, method] of [
      ["/logout", "GET"],
      ["/api/health", "GET"],
      ["/api/metrics", "HEAD"],
    ] as const) {
      const fixture = eventFor(path, { cookie: "valid", method });
      const response = await handlerFor({ mustChangePassword: true })(fixture.input);
      expect(response.status).toBe(200);
      expect(fixture.resolved()).toBe(1);
    }
  });

  test("the cross-origin check runs before the operator route allowlist", async () => {
    const fixture = eventFor("/api/rate-limits", {
      cookie: "valid",
      method: "POST",
      origin: "https://evil.example",
    });
    const response = await handlerFor({ role: "operator" })(fixture.input);
    await expectJsonError(response, 403, "Cross-origin API requests are forbidden");
  });

  test("the cross-origin check applies when authentication is disabled", async () => {
    const fixture = eventFor("/api/migrate", {
      method: "DELETE",
      origin: "https://evil.example",
    });
    const response = await handlerFor({}, false)(fixture.input);
    await expectJsonError(response, 403, "Cross-origin API requests are forbidden");
    expect(fixture.locals.user).toBeUndefined();
    expect(response.headers.get("cache-control")).toBeNull();
  });

  test("rejects cross-origin form requests except on the exact SAML callback", async () => {
    for (const [path, method, status] of [
      ["/api/migrate", "GET", 200],
      ["/login", "POST", 403],
      ["/saml/acs", "POST", 200],
    ] as const) {
      const fixture = eventFor(path, { cookie: "valid", method, origin: "https://evil.example" });
      expect((await handlerFor({})(fixture.input)).status).toBe(status);
    }
  });

  test("operators may use listed writes, public routes and the password page only", async () => {
    const operator = handlerFor({ role: "operator" });
    for (const [routeId, method] of [
      ["/api/profile/[id]", "POST"],
      ["/api/migrate/[id]", "DELETE"],
      ["/api/migrate/[id]/restart", "POST"],
      ["/login", "POST"],
      ["/account/password", "POST"],
      ["/migrate/[id]", "HEAD"],
    ] as const) {
      const fixture = eventFor("/any", {
        cookie: "valid",
        method,
        routeId,
        origin: "http://localhost",
      });
      expect((await operator(fixture.input)).status).toBe(200);
    }
    for (const [routeId, method] of [
      ["/api/migrate/[id]", "POST"],
      ["/api/profile/[id]", "DELETE"],
      [null, "GET"],
    ] as const) {
      const fixture = eventFor("/any", {
        cookie: "valid",
        method,
        routeId,
        origin: "http://localhost",
      });
      const response = await operator(fixture.input);
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("Not found");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(fixture.resolved()).toBe(0);
    }
  });

  test("admins are not limited by the operator route allowlist", async () => {
    const fixture = eventFor("/admin/users", { cookie: "valid" });
    expect((await handlerFor({})(fixture.input)).status).toBe(200);
  });

  test("anonymous responses are not marked private", async () => {
    const fixture = eventFor("/login");
    const response = await handlerFor({})(fixture.input);
    expect(response.headers.get("cache-control")).toBeNull();
    expect(fixture.locals.user).toBeUndefined();
  });

  test("compression keeps status, drops content-length and appends to an existing Vary", async () => {
    const fixture = eventFor("/login", {
      acceptEncoding: "gzip",
      response: () =>
        new Response('{"ok":true}', {
          status: 201,
          statusText: "Created",
          headers: {
            "content-type": "application/json; charset=utf-8",
            "content-length": "11",
            vary: "Cookie",
          },
        }),
    });
    const response = await handlerFor({})(fixture.input);
    expect(response.status).toBe(201);
    expect(response.statusText).toBe("Created");
    expect(response.headers.get("content-encoding")).toBe("gzip");
    expect(response.headers.get("content-length")).toBeNull();
    expect(response.headers.get("vary")).toBe("Cookie, Accept-Encoding");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
  });

  test("Vary is not duplicated or widened beyond a wildcard", async () => {
    for (const [vary, expected] of [
      ["accept-encoding", "accept-encoding"],
      ["Cookie, Accept-Encoding", "Cookie, Accept-Encoding"],
      ["*", "*"],
    ] as const) {
      const fixture = eventFor("/login", {
        acceptEncoding: "identity",
        response: () => new Response("x", { headers: { "content-type": "text/html", vary } }),
      });
      expect((await handlerFor({})(fixture.input)).headers.get("vary")).toBe(expected);
    }
  });

  test("leaves encoded, bodiless, unlisted-type and SSE responses uncompressed", async () => {
    const cases: [() => Response, string | null][] = [
      [
        () =>
          new Response("x", {
            headers: { "content-type": "text/html", "content-encoding": "br" },
          }),
        "Accept-Encoding",
      ],
      [
        () =>
          new Response(null, {
            status: 204,
            headers: { "content-type": "text/html" },
          }),
        "Accept-Encoding",
      ],
      [() => new Response("x", { headers: { "content-type": "text/plain" } }), null],
      [
        () =>
          new Response("x", {
            headers: { "content-type": "text/event-stream" },
          }),
        null,
      ],
    ];
    for (const [response, vary] of cases) {
      const fixture = eventFor("/login", { acceptEncoding: "gzip", response });
      const result = await handlerFor({})(fixture.input);
      expect(result.headers.get("content-encoding")).not.toBe("gzip");
      expect(result.headers.get("vary")).toBe(vary);
    }
  });

  test("out-of-range or invalid gzip quality values reject gzip", async () => {
    for (const acceptEncoding of ["gzip;q=2", "gzip;q=abc", "gzip;q=-1", "*;q=0"]) {
      const fixture = eventFor("/login", { acceptEncoding });
      const response = await handlerFor({})(fixture.input);
      expect(response.headers.get("content-encoding")).toBeNull();
    }
    const explicitWins = eventFor("/login", {
      acceptEncoding: "*;q=0, gzip;q=0.1",
    });
    expect((await handlerFor({})(explicitWins.input)).headers.get("content-encoding")).toBe("gzip");
  });
});
