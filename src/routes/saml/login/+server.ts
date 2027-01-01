import { samlBrowser, samlHeaders } from "$lib/server/application/saml-browser";
import { startSamlLogin } from "$lib/server/core/auth/saml-login";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = async ({ locals, url, cookies }) => {
  if (!locals.authEnabled || url.protocol !== "https:")
    return new Response(null, { status: 404, headers: samlHeaders });
  try {
    const location = await startSamlLogin(url.origin, samlBrowser(cookies));
    return location
      ? new Response(null, { status: 302, headers: { ...samlHeaders, Location: location } })
      : new Response(null, { status: 404, headers: samlHeaders });
  } catch {
    return new Response("SAML sign-in unavailable", { status: 503, headers: samlHeaders });
  }
};
