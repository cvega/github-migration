import type { Database } from "bun:sqlite";
import { createHash, X509Certificate } from "node:crypto";
import { z } from "zod";
import { config } from "$lib/server/core/config";
import { getDb, queryOne, storedNumber } from "$lib/server/core/db";
import { recordAuditEvent } from "./audit";
import { revokeUserSessions } from "./sessions";

const https = z.url({ protocol: /^https$/ }).refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password && !url.hash;
});

export const samlSettings = z.object({
  issuer: z.string().min(1).max(1024),
  redirectUrl: https.max(2048),
  certificates: z.array(z.string().max(8192)).min(1).max(4),
  subject: z.union([
    z.strictObject({ nameIdFormat: z.string().min(1).max(1024) }),
    z.strictObject({ attribute: z.string().min(1).max(1024) }),
  ]),
});

type Settings = z.output<typeof samlSettings>;
type Slot = "draft" | "active";

export function samlDigest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalOrigin(): string {
  const raw = config.instance.origin();
  const parsed = https.safeParse(raw);
  if (!parsed.success) throw new Error("SAML requires an explicit HTTPS ORIGIN.");
  const url = new URL(parsed.data);
  if (url.href !== `${url.origin}/`)
    throw new Error("SAML requires an HTTPS origin without a path.");
  return url.origin;
}

const configurationRow = z.object({
  revision: z.string(),
  origin: z.string(),
  settings: z.string(),
  tested: storedNumber,
});

export function samlConfiguration(slot: Slot, database: Database = getDb()) {
  const row = queryOne(
    database.prepare(
      "SELECT revision, origin, settings, tested FROM saml_configurations WHERE slot = ?",
    ),
    configurationRow,
    slot,
  );
  if (!row || row.origin !== canonicalOrigin()) return null;
  const settings = samlSettings.parse(JSON.parse(row.settings));
  return {
    ...settings,
    revision: row.revision,
    origin: row.origin,
    tested: row.tested === 1,
    identityScope: samlDigest(JSON.stringify([settings.issuer, settings.subject])),
  };
}

export function saveSamlDraft(settings: Settings, actor: string, database: Database = getDb()) {
  const origin = canonicalOrigin();
  for (const pem of settings.certificates) new X509Certificate(pem);
  const revision = crypto.randomUUID();
  database
    .transaction(() => {
      database
        .prepare(`INSERT INTO saml_configurations (slot, revision, origin, settings)
      VALUES ('draft', ?, ?, ?) ON CONFLICT (slot) DO UPDATE SET revision = excluded.revision,
      origin = excluded.origin, settings = excluded.settings, tested = 0`)
        .run(revision, origin, JSON.stringify(settings));
      recordAuditEvent({ actorUserId: actor, action: "auth.saml.draft_saved" }, database);
    })
    .immediate();
  return revision;
}

export function linkSamlAccount(
  userId: string,
  subject: string | null,
  actor: string,
  database: Database = getDb(),
) {
  database
    .transaction(() => {
      const settings =
        samlConfiguration("draft", database) ?? samlConfiguration("active", database);
      if (!settings) throw new Error("Configure SAML before linking an account.");
      const changed = database
        .prepare(`UPDATE app_users
      SET password_hash = NULL, must_change_password = 0, updated_at = ?
      WHERE id = ? AND is_recovery = 0 AND (? IS NOT NULL OR password_hash IS NULL)`)
        .run(new Date().toISOString(), userId, subject);
      if (!changed.changes) throw new Error("Account is ineligible for SAML linking.");
      if (subject === null)
        database.prepare("DELETE FROM saml_account_links WHERE user_id = ?").run(userId);
      else
        database
          .prepare(`INSERT INTO saml_account_links (user_id, identity_scope, subject)
      VALUES (?, ?, ?) ON CONFLICT (user_id, identity_scope) DO UPDATE SET subject = excluded.subject`)
          .run(userId, settings.identityScope, subject);
      revokeUserSessions(userId, new Date(), database);
      recordAuditEvent(
        {
          actorUserId: actor,
          targetUserId: userId,
          action: subject === null ? "auth.saml.unlinked" : "auth.saml.linked",
        },
        database,
      );
    })
    .immediate();
}

function revokeSamlSessions(database: Database) {
  database.prepare("DELETE FROM saml_login_transactions").run();
  database
    .prepare("UPDATE app_sessions SET revoked_at = ? WHERE method = 'saml' AND revoked_at IS NULL")
    .run(new Date().toISOString());
}

export function activateSaml(revision: string, actor: string, database: Database = getDb()) {
  database
    .transaction(() => {
      const draft = samlConfiguration("draft", database);
      if (!draft?.tested || draft.revision !== revision)
        throw new Error("Test this draft before activation.");
      const recovery = queryOne(
        database.prepare(
          "SELECT id FROM app_users WHERE is_recovery = 1 AND role = 'admin' AND is_active = 1 AND password_hash IS NOT NULL LIMIT 1",
        ),
        z.object({ id: z.string() }),
      );
      if (!recovery) throw new Error("An active local recovery administrator is required.");
      database.prepare("DELETE FROM saml_configurations WHERE slot = 'active'").run();
      database.prepare("UPDATE saml_configurations SET slot = 'active' WHERE slot = 'draft'").run();
      database
        .prepare("DELETE FROM saml_account_links WHERE identity_scope <> ?")
        .run(draft.identityScope);
      revokeSamlSessions(database);
      database
        .prepare(`UPDATE app_sessions SET revoked_at = ? WHERE method = 'password' AND revoked_at IS NULL
      AND user_id IN (SELECT id FROM app_users WHERE is_recovery = 0)`)
        .run(new Date().toISOString());
      recordAuditEvent({ actorUserId: actor, action: "auth.saml.activated" }, database);
    })
    .immediate();
}

export function disableSaml(actor: string, database: Database = getDb()) {
  database
    .transaction(() => {
      database.prepare("DELETE FROM saml_configurations WHERE slot = 'active'").run();
      revokeSamlSessions(database);
      recordAuditEvent({ actorUserId: actor, action: "auth.saml.disabled" }, database);
    })
    .immediate();
}
