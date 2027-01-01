import { samlHeaders } from "$lib/server/application/saml-browser";
import { samlMetadata } from "$lib/server/core/auth/saml-login";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = ({ locals, url }) => {
  if (!locals.authEnabled) return new Response(null, { status: 404, headers: samlHeaders });
  try {
    const metadata = samlMetadata(url.origin);
    return metadata
      ? new Response(metadata, { headers: { ...samlHeaders, "Content-Type": "application/xml" } })
      : new Response(null, { status: 404, headers: samlHeaders });
  } catch {
    return new Response("SAML metadata unavailable", { status: 503, headers: samlHeaders });
  }
};
