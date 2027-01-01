import { randomBytes } from "node:crypto";
import type { Cookies } from "@sveltejs/kit";
import { SAML_BROWSER_COOKIE, SAML_BROWSER_MAX_AGE } from "$lib/server/core/auth/saml-login";

export const samlHeaders = { "Cache-Control": "no-store" };
const cookieOptions = { path: "/", httpOnly: true, secure: true, sameSite: "none" } as const;
const MAX_CALLBACK_BYTES = 256 * 1024;
const token = /^[\w-]{32}$/;

export function samlBrowser(cookies: Cookies): string {
  const existing = cookies.get(SAML_BROWSER_COOKIE);
  const browser =
    existing && token.test(existing) ? existing : randomBytes(24).toString("base64url");
  cookies.set(SAML_BROWSER_COOKIE, browser, { ...cookieOptions, maxAge: SAML_BROWSER_MAX_AGE });
  return browser;
}

async function boundedBody(request: Request): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_CALLBACK_BYTES) {
      void reader.cancel().catch(() => {});
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

export async function readSamlCallback(request: Request, cookies: Cookies) {
  const browser = cookies.get(SAML_BROWSER_COOKIE);
  const mediaType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (!browser || !token.test(browser) || mediaType !== "application/x-www-form-urlencoded")
    return null;
  const body = await boundedBody(request);
  if (body === null) return null;
  const form = new URLSearchParams(body);
  const [state, ...extraState] = form.getAll("RelayState");
  const [response, ...extraResponse] = form.getAll("SAMLResponse");
  if (!state || !token.test(state) || !response || extraState.length || extraResponse.length)
    return null;
  return { state, response, browser };
}
