import { readSamlCallback, samlHeaders } from "$lib/server/application/saml-browser";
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
      return new Response("SAML configuration test passed. No session was created.", {
        headers: samlHeaders,
      });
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
  } catch {
    // Provider and parser errors can contain assertion contents.
  }
  return new Response("SAML sign-in could not be verified. Contact your Toolkit administrator.", {
    status: 400,
    headers: samlHeaders,
  });
};
