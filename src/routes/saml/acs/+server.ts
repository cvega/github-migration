import { readSamlCallback, samlHeaders } from "$lib/server/application/saml-browser";
import { SamlTestRejected } from "$lib/server/core/auth/saml-attempts";
import { acceptSamlLogin, permitSamlRequest } from "$lib/server/core/auth/saml-login";
import { SESSION_COOKIE } from "$lib/server/core/auth/sessions";
import type { RequestHandler } from "./$types";

export const POST: RequestHandler = async ({ request, locals, url, cookies, getClientAddress }) => {
  if (!locals.authEnabled || url.protocol !== "https:")
    return new Response(null, { status: 404, headers: samlHeaders });
  try {
    if (!permitSamlRequest("callback", getClientAddress())) {
      return new Response("Too many SAML requests", { status: 429, headers: samlHeaders });
    }

    const callback = await readSamlCallback(request, cookies);
    const accepted =
      callback &&
      (await acceptSamlLogin(url.origin, callback.state, callback.browser, callback.response));
    if (accepted?.kind === "test") {
      return testResult(accepted.attemptId);
    }
    if (accepted?.kind === "session") {
      cookies.set(SESSION_COOKIE, accepted.token, {
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "lax",
        maxAge: accepted.maxAge,
      });
      return new Response(null, { status: 303, headers: { ...samlHeaders, Location: "/" } });
    }
  } catch (error) {
    if (error instanceof SamlTestRejected) return testResult(error.attemptId);
    // Provider and parser errors can contain assertion contents.
  }
  return new Response(null, {
    status: 303,
    headers: { ...samlHeaders, Location: "/login?saml=failed" },
  });
};

function testResult(id: string): Response {
  return new Response(null, {
    status: 303,
    headers: { ...samlHeaders, Location: `/setup?samlTest=${encodeURIComponent(id)}` },
  });
}
