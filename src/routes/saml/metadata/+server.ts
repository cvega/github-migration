import { samlHeaders } from "$lib/server/application/saml-browser";
import { samlServiceProviderMetadata } from "$lib/server/core/auth/saml-protocol";
import { config } from "$lib/server/core/config";
import type { RequestHandler } from "./$types";

export const GET: RequestHandler = ({ locals, url }) => {
  const origin = config.instance.samlOrigin();
  if (!locals.authEnabled || !origin || origin !== url.origin) {
    return new Response(null, { status: 404, headers: samlHeaders });
  }
  return new Response(samlServiceProviderMetadata(origin), {
    headers: { ...samlHeaders, "Content-Type": "application/xml; charset=utf-8" },
  });
};
