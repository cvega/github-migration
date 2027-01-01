import { error, json } from "@sveltejs/kit";
import { z } from "zod";
import { parseJsonBody } from "$lib/server/application/request-body";
import { samlBrowser, samlHeaders } from "$lib/server/application/saml-browser";
import { requireAdmin } from "$lib/server/core/auth/authorization";
import { startSamlLogin } from "$lib/server/core/auth/saml-login";
import {
  activateSaml,
  disableSaml,
  linkSamlAccount,
  samlSettings,
  saveSamlDraft,
} from "$lib/server/core/auth/saml-settings";
import { hasActiveAdminSession } from "$lib/server/core/auth/sessions";
import { findUserByUsername } from "$lib/server/core/auth/users";
import type { RequestHandler } from "./$types";

const username = z.string().min(1).max(32);
const mutation = z.discriminatedUnion("action", [
  z.object({ action: z.literal("save"), settings: samlSettings }),
  z.object({
    action: z.literal("link"),
    slot: z.enum(["draft", "active"]),
    username,
    subject: z
      .string()
      .max(1024)
      .refine((value) => !!value.trim())
      .nullable(),
  }),
  z.object({
    action: z.literal("test"),
    username,
    signerFingerprint: z
      .string()
      .regex(/^(?:[0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}$/)
      .optional(),
  }),
  z.object({ action: z.literal("activate"), revision: z.uuid() }),
  z.object({ action: z.literal("disable") }),
]);

export const POST: RequestHandler = async ({ locals, request, url, cookies }) => {
  const actor = requireAdmin(locals);
  const sessionHash = locals.sessionTokenHash;
  if (!locals.authEnabled || url.protocol !== "https:" || !sessionHash)
    error(403, "SAML requires authenticated HTTPS");
  const body = await parseJsonBody(request);
  if ("error" in body)
    return json({ error: body.error }, { status: body.status, headers: samlHeaders });
  if (!hasActiveAdminSession(sessionHash)) error(403, "Administrator session required");
  const input = mutation.safeParse(body.data);
  if (!input.success)
    return json(
      { error: "Invalid SAML configuration request" },
      { status: 400, headers: samlHeaders },
    );

  try {
    const action = input.data;
    switch (action.action) {
      case "save":
        return json(
          { revision: saveSamlDraft(action.settings, actor.id) },
          { headers: samlHeaders },
        );
      case "activate":
        activateSaml(action.revision, actor.id);
        break;
      case "disable":
        disableSaml(actor.id);
        break;
      case "link": {
        const account = findUserByUsername(action.username);
        if (!account) error(404, "Account not found");
        linkSamlAccount(action.slot, account.id, action.subject, actor.id);
        break;
      }
      case "test": {
        const account = findUserByUsername(action.username);
        if (!account?.isActive) error(404, "Active account not found");
        const location = await startSamlLogin(url.origin, samlBrowser(cookies), {
          actorId: actor.id,
          sessionHash,
          userId: account.id,
          signerFingerprint: action.signerFingerprint,
        });
        if (!location) error(409, "SAML draft unavailable");
        return json({ location }, { headers: samlHeaders });
      }
    }
    return json({ ok: true }, { headers: samlHeaders });
  } catch {
    return json(
      { error: "SAML operation could not be completed" },
      { status: 409, headers: samlHeaders },
    );
  }
};
