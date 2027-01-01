import { error, json } from "@sveltejs/kit";
import { z } from "zod";
import { parseJsonBody } from "$lib/server/application/request-body";
import { samlBrowser, samlHeaders } from "$lib/server/application/saml-browser";
import { requireAdmin } from "$lib/server/core/auth/authorization";
import { readSamlAttempt } from "$lib/server/core/auth/saml-attempts";
import { startSamlLogin } from "$lib/server/core/auth/saml-login";
import { previewSamlMetadata } from "$lib/server/core/auth/saml-metadata";
import {
  activateSaml,
  disableSaml,
  linkSamlAccount,
  publicSamlCertificate,
  SamlConflict,
  samlSettings,
  saveSamlDraft,
} from "$lib/server/core/auth/saml-settings";
import { readSamlSetup } from "$lib/server/core/auth/saml-setup";
import { hasActiveAdminSession } from "$lib/server/core/auth/sessions";
import { findUserByUsername } from "$lib/server/core/auth/users";
import { config } from "$lib/server/core/config";
import type { RequestHandler } from "./$types";

const username = z.string().min(1).max(32);
const revision = z.uuid();
const linksVersion = z.int().nonnegative();
const subject = z
  .string()
  .max(1024)
  .refine((value) => !!value.trim())
  .nullable();
const mutation = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("save"),
    settings: samlSettings,
    setupToken: z.string().regex(/^[0-9a-f]{64}$/),
    confirmLinkReset: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("link"),
    slot: z.enum(["draft", "active"]),
    username,
    subject,
    revision,
    expectedSubject: subject,
  }),
  z.object({
    action: z.literal("test"),
    username,
    revision,
    linksVersion,
    signerFingerprint: z
      .string()
      .regex(/^(?:[0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}$/)
      .optional(),
  }),
  z.object({ action: z.literal("activate"), revision, linksVersion }),
  z.object({ action: z.literal("disable"), revision }),
  z.object({ action: z.literal("previewMetadata"), xml: z.string().max(128 * 1024) }),
]);

function result(data: unknown, status = 200) {
  return json(data, { status, headers: samlHeaders });
}

export const GET: RequestHandler = ({ locals, url }) => {
  const actor = requireAdmin(locals);
  const attempt = url.searchParams.get("attempt");
  if (attempt) {
    const entry = revision.safeParse(attempt).success ? readSamlAttempt(attempt, actor.id) : null;
    return entry ? result(entry) : result({ error: "Test attempt not found" }, 404);
  }
  const account = url.searchParams.get("username");
  const parsed = username.nullable().safeParse(account);
  if (!parsed.success) return result({ error: "Invalid account lookup" }, 400);
  return result(readSamlSetup(parsed.data));
};

function save(action: Extract<z.output<typeof mutation>, { action: "save" }>, actorId: string) {
  for (const [index, pem] of action.settings.certificates.entries()) {
    try {
      publicSamlCertificate(pem);
    } catch {
      return result(
        {
          error: "Invalid public signing certificate",
          fields: [`settings.certificates.${index}`],
        },
        400,
      );
    }
  }
  return result({ revision: saveSamlDraft(action.settings, actorId, action) });
}

async function mutate(
  event: Parameters<RequestHandler>[0],
  action: z.output<typeof mutation>,
  actorId: string,
  sessionHash: string,
) {
  switch (action.action) {
    case "save":
      return save(action, actorId);
    case "activate":
      activateSaml(action.revision, action.linksVersion, actorId);
      break;
    case "disable":
      disableSaml(action.revision, actorId);
      break;
    case "previewMetadata":
      try {
        return result({ options: previewSamlMetadata(action.xml) });
      } catch {
        return result(
          { error: "Invalid or unsupported SAML metadata", code: "invalid_metadata" },
          400,
        );
      }
    case "link": {
      const account = findUserByUsername(action.username);
      if (!account) return result({ error: "Account not found" }, 404);
      linkSamlAccount(action.slot, account.id, action.subject, actorId, {
        revision: action.revision,
        subject: action.expectedSubject,
      });
      break;
    }
    case "test": {
      const account = findUserByUsername(action.username);
      if (!account?.isActive) return result({ error: "Active account not found" }, 404);
      const started = await startSamlLogin(event.url.origin, samlBrowser(event.cookies), {
        actorId,
        sessionHash,
        userId: account.id,
        revision: action.revision,
        linksVersion: action.linksVersion,
        signerFingerprint: action.signerFingerprint,
      });
      if (!started) return result({ error: "SAML draft unavailable" }, 409);
      return result(started);
    }
  }
  return result({ ok: true });
}

export const POST: RequestHandler = async (event) => {
  const { locals, request, url } = event;
  const actor = requireAdmin(locals);
  const sessionHash = locals.sessionTokenHash;
  if (!locals.authEnabled || url.origin !== config.instance.samlOrigin() || !sessionHash) {
    error(403, "SAML requires authenticated canonical HTTPS");
  }
  const body = await parseJsonBody(request);
  if ("error" in body) return result({ error: body.error }, body.status);
  if (!hasActiveAdminSession(sessionHash)) error(403, "Administrator session required");
  const input = mutation.safeParse(body.data);
  if (!input.success)
    return result(
      {
        error: "Invalid SAML configuration request",
        fields: [...new Set(input.error.issues.map((issue) => issue.path.join(".")))],
      },
      400,
    );
  try {
    return await mutate(event, input.data, actor.id, sessionHash);
  } catch (failure) {
    if (failure instanceof SamlConflict)
      return result({ error: "SAML change conflicts with saved state", code: failure.code }, 409);
    return result({ error: "SAML operation could not be completed" }, 409);
  }
};
