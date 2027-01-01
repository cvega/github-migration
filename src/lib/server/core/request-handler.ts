import { type RequestEvent, redirect } from "@sveltejs/kit";
import type { Handle } from "@sveltejs/kit/hooks";
import type { AuthPrincipal } from "$lib/server/core/auth/model";

/**
 * Shared SvelteKit request policy: enforce session auth outside the explicit
 * public paths, attach browser security headers to every response, and gzip
 * HTML/JSON when the client accepts it. API auth failures remain JSON while
 * unauthenticated page requests redirect to login; SSE is never compressed by
 * this handler.
 */

interface RequestHandlerConfig {
  authEnabled: boolean;
  resolveSession: (token: string) => AuthPrincipal | null;
  sessionCookie: string;
}

const securityHeaders: Record<string, string> = {
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

const PUBLIC_PATHS = new Set([
  "/login",
  "/logout",
  "/api/health",
  "/api/ready",
  "/saml/acs",
  "/saml/login",
  "/saml/metadata",
]);
const METRICS_PATH = "/api/metrics";
const PASSWORD_CHANGE_PATH = "/account/password";
const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
// Use resolved route IDs so SvelteKit page-data requests cannot bypass the policy.
// The route access inventory in src/routes/route-access.test.ts checks this policy.
const operatorReads = new Set([
  "/",
  "/profile",
  "/profile/[id]",
  "/migrate/new",
  "/migrate",
  "/migrate/[id]",
  "/migrate/batches/[id]",
  "/migrate/batches/[id]/dry-run",
  "/api/profile/count",
  "/api/profile/[id]",
  "/api/migrate/[id]",
  "/api/migrate/[id]/events",
  "/api/migrate/[id]/verification",
]);
const operatorWrites = new Set([
  "POST /api/profile/[id]",
  "POST /api/migrate/batches",
  "POST /api/migrate/batches/preview",
  "POST /api/migrate/batches/dry-run",
  "DELETE /api/migrate/[id]",
  "POST /api/migrate/[id]/restart",
  "POST /api/migrate/[id]/archive-review",
  "POST /api/migrate/[id]/verification",
]);

function applySecurityHeaders(response: Response): Response {
  for (const [key, value] of Object.entries(securityHeaders)) {
    response.headers.set(key, value);
  }
  return response;
}

function acceptedEncodingQuality(header: string, encoding: string): number {
  let explicitQuality: number | undefined;
  let wildcardQuality: number | undefined;
  for (const item of header.split(",")) {
    const [rawCoding = "", ...parameters] = item.split(";");
    const coding = rawCoding.trim().toLowerCase();
    if (coding !== encoding && coding !== "*") continue;

    let quality = 1;
    for (const parameter of parameters) {
      const [rawName = "", rawValue = ""] = parameter.split("=", 2);
      if (rawName.trim().toLowerCase() !== "q") continue;
      const parsed = Number(rawValue.trim());
      quality = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0;
      break;
    }

    if (coding === encoding) {
      explicitQuality = Math.max(explicitQuality ?? 0, quality);
    } else {
      wildcardQuality = Math.max(wildcardQuality ?? 0, quality);
    }
  }
  return explicitQuality ?? wildcardQuality ?? 0;
}

function appendVary(response: Response, field: string): void {
  const vary = response.headers.get("vary");
  if (!vary) {
    response.headers.set("vary", field);
    return;
  }
  if (
    vary !== "*" &&
    !vary.split(",").some((value) => value.trim().toLowerCase() === field.toLowerCase())
  ) {
    response.headers.set("vary", `${vary}, ${field}`);
  }
}

/** Session-exempt requests: the public paths and metrics scrapes, which carry their own token. */
function isSessionExempt(event: RequestEvent): boolean {
  const isMetricsScrape =
    event.url.pathname === METRICS_PATH &&
    (event.request.method === "GET" || event.request.method === "HEAD");
  return PUBLIC_PATHS.has(event.url.pathname) || isMetricsScrape;
}

function jsonError(status: number, error: string): Response {
  return applySecurityHeaders(
    new Response(JSON.stringify({ error }), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

/** API clients get a JSON error; pages are redirected to where the user can resolve it. */
function refuseRequest(
  event: RequestEvent,
  status: number,
  error: string,
  location: string,
): Response {
  if (event.url.pathname.startsWith("/api/")) return jsonError(status, error);
  redirect(302, location);
}

/** Returns a response that ends the request, or null to continue to the next step. */
type RequestStep = (event: RequestEvent) => Response | null;

function authenticate(config: RequestHandlerConfig): RequestStep {
  return (event) => {
    const sessionCookie = event.cookies.get(config.sessionCookie);
    const principal = sessionCookie ? config.resolveSession(sessionCookie) : null;
    if (principal) {
      event.locals.user = principal.user;
      event.locals.sessionTokenHash = principal.sessionTokenHash;
      return null;
    }
    return isSessionExempt(event) ? null : refuseRequest(event, 401, "Unauthorized", "/login");
  };
}

function requirePasswordChange(event: RequestEvent): Response | null {
  if (
    !event.locals.user?.mustChangePassword ||
    event.url.pathname === PASSWORD_CHANGE_PATH ||
    isSessionExempt(event)
  ) {
    return null;
  }
  return refuseRequest(event, 403, "Password change required", PASSWORD_CHANGE_PATH);
}

// Runs whether or not authentication is enabled: an unauthenticated instance
// still must not accept API writes driven by another site.
function rejectCrossOriginWrites(event: RequestEvent): Response | null {
  if (!UNSAFE_METHODS.has(event.request.method)) return null;
  const requestOrigin = event.request.headers.get("origin");
  if (requestOrigin === event.url.origin) return null;
  if (event.url.pathname.startsWith("/api/") && requestOrigin !== null) {
    return jsonError(403, "Cross-origin API requests are forbidden");
  }
  if (
    event.route.id === "/saml/acs" &&
    event.url.pathname === "/saml/acs" &&
    event.request.method === "POST"
  )
    return null;
  const mediaType = event.request.headers
    .get("content-type")
    ?.split(";", 1)[0]
    ?.trim()
    .toLowerCase();
  if (
    !mediaType ||
    [
      "application/x-www-form-urlencoded",
      "application/x-sveltekit-formdata",
      "multipart/form-data",
      "text/plain",
      "text/ping",
    ].includes(mediaType)
  ) {
    return jsonError(403, "Cross-origin form requests are forbidden");
  }
  return null;
}

// Operators reach only the listed shared routes, the public routes and the
// password page; any other route answers 404 before it resolves.
function enforceOperatorRoutes(event: RequestEvent): Response | null {
  if (event.locals.user?.role !== "operator") return null;
  const route = event.route.id ?? "";
  const allowed = ["GET", "HEAD"].includes(event.request.method)
    ? operatorReads.has(route)
    : operatorWrites.has(`${event.request.method} ${route}`) ||
      (route === "/migrate/[id]" &&
        event.request.method === "POST" &&
        event.url.search === "?/continueImport") ||
      (route === "/migrate/batches/[id]" &&
        event.request.method === "POST" &&
        event.url.search === "?/continueOwnedImport");
  if (PUBLIC_PATHS.has(route) || route === PASSWORD_CHANGE_PATH || allowed) return null;
  return applySecurityHeaders(new Response("Not found", { status: 404 }));
}

/** Gzips HTML and JSON when the client accepts it; SSE and encoded bodies pass through. */
function compress(request: Request, response: Response): Response {
  const contentType = response.headers.get("content-type") || "";
  if (!contentType.includes("text/html") && !contentType.includes("application/json")) {
    return response;
  }
  appendVary(response, "Accept-Encoding");
  const acceptEncoding = request.headers.get("accept-encoding") || "";
  if (
    acceptedEncodingQuality(acceptEncoding, "gzip") <= 0 ||
    response.headers.has("content-encoding") ||
    !response.body
  ) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set("content-encoding", "gzip");
  headers.delete("content-length");
  return new Response(response.body.pipeThrough(new CompressionStream("gzip")), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function createRequestHandler(config: RequestHandlerConfig): Handle {
  // Order matters: identity first, then the password gate, then checks that
  // read the established identity. Each step may end the request.
  const steps: RequestStep[] = [
    ...(config.authEnabled ? [authenticate(config), requirePasswordChange] : []),
    rejectCrossOriginWrites,
    enforceOperatorRoutes,
  ];
  return async ({ event, resolve }) => {
    event.locals.authEnabled = config.authEnabled;
    for (const step of steps) {
      const refusal = step(event);
      if (refusal) return refusal;
    }
    const response = applySecurityHeaders(await resolve(event));
    if (event.locals.user) response.headers.set("cache-control", "private, no-store");
    return compress(event.request, response);
  };
}
