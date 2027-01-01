import type { Database } from "bun:sqlite";
import { createHash, X509Certificate } from "node:crypto";
import { z } from "zod";
import { config } from "$lib/server/core/config";
import { getDb, queryOne } from "$lib/server/core/db";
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
export type SamlSlot = "draft" | "active";

export function samlDigest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalOrigin(): string {
  const origin = config.instance.samlOrigin();
  if (!origin) throw new Error("SAML requires a canonical HTTPS ORIGIN.");
  return origin;
}

const configurationRow = z.object({
  revision: z.string(),
  origin: z.string(),
  settings: z.string(),
  tested_signer: z.string().nullable(),
});

export function samlConfiguration(slot: SamlSlot, database: Database = getDb()) {
  const row = queryOne(
    database.prepare(
      "SELECT revision, origin, settings, tested_signer FROM saml_configurations WHERE slot = ?",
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
    testedSigner: row.tested_signer,
    identityScope: scope(settings),
  };
}

function scope(settings: Settings): string {
  return samlDigest(JSON.stringify([settings.issuer, settings.subject]));
}

function publicCertificate(pem: string): string {
  if (!/^-----BEGIN CERTIFICATE-----[\sA-Za-z0-9+/=]+-----END CERTIFICATE-----$/.test(pem.trim())) {
    throw new Error("Expected one public signing certificate per entry.");
  }
  return new X509Certificate(pem).toString();
}

export function samlTestCertificate(
  draft: NonNullable<ReturnType<typeof samlConfiguration>>,
  database: Database,
  fingerprint?: string,
) {
  const active = samlConfiguration("active", database);
  const selected = fingerprint
    ? draft.certificates.find(
        (pem) => new X509Certificate(pem).fingerprint256 === fingerprint.toUpperCase(),
      )
    : (draft.certificates.find((pem) => active?.certificates.includes(pem)) ??
      draft.certificates[0]);
  if (!selected) throw new Error("A draft signing certificate is required.");
  return selected;
}

export function saveSamlDraft(settings: Settings, actor: string, database: Database = getDb()) {
  const origin = canonicalOrigin();
  const certificates = [...new Set(settings.certificates.map(publicCertificate))];
  const revision = crypto.randomUUID();
  database
    .transaction(() => {
      const active = samlConfiguration("active", database);
      database
        .prepare(`UPDATE app_users SET is_recovery = 1 WHERE id = ? AND role = 'admin'
      AND is_active = 1 AND password_hash IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM app_users WHERE is_recovery = 1 AND is_active = 1)`)
        .run(actor);
      database
        .prepare(`DELETE FROM saml_account_links WHERE revision IN
      (SELECT revision FROM saml_configurations WHERE slot = 'draft')`)
        .run();
      database
        .prepare(`INSERT INTO saml_configurations (slot, revision, origin, settings)
      VALUES ('draft', ?, ?, ?) ON CONFLICT (slot) DO UPDATE SET revision = excluded.revision,
      origin = excluded.origin, settings = excluded.settings, tested_signer = NULL`)
        .run(revision, origin, JSON.stringify({ ...settings, certificates }));
      if (active?.identityScope === scope(settings)) {
        database
          .prepare(`INSERT INTO saml_account_links (user_id, revision, subject)
        SELECT user_id, ?, subject FROM saml_account_links WHERE revision = ?`)
          .run(revision, active.revision);
      }
      recordAuditEvent({ actorUserId: actor, action: "auth.saml.draft_saved" }, database);
    })
    .immediate();
  return revision;
}

function convertSamlAccount(database: Database, userId: string) {
  const now = new Date();
  database
    .prepare(`UPDATE app_users SET password_hash = NULL, must_change_password = 0, updated_at = ?
    WHERE id = ? AND is_recovery = 0`)
    .run(now.toISOString(), userId);
  revokeUserSessions(userId, now, database);
}

function writeLink(
  database: Database,
  revision: string,
  userId: string,
  subject: string | null,
): boolean {
  if (subject === null) {
    return (
      database
        .prepare("DELETE FROM saml_account_links WHERE user_id = ? AND revision = ?")
        .run(userId, revision).changes === 1
    );
  }
  database
    .prepare(`INSERT INTO saml_account_links (user_id, revision, subject)
    VALUES (?, ?, ?) ON CONFLICT (user_id, revision) DO UPDATE SET subject = excluded.subject`)
    .run(userId, revision, subject);
  return true;
}

export function linkSamlAccount(
  slot: SamlSlot,
  userId: string,
  subject: string | null,
  actor: string,
  database: Database = getDb(),
) {
  database
    .transaction(() => {
      const settings = samlConfiguration(slot, database);
      const account = queryOne(
        database.prepare("SELECT id FROM app_users WHERE id = ? AND is_recovery = 0"),
        z.object({ id: z.string() }),
        userId,
      );
      if (!settings || !account) throw new Error("Account is ineligible for SAML linking.");
      if (!writeLink(database, settings.revision, userId, subject)) return;
      if (slot === "active") {
        if (subject === null) revokeUserSessions(userId, new Date(), database);
        else convertSamlAccount(database, userId);
        const draft = samlConfiguration("draft", database);
        // Same-identity rollover inherits active edits. Other issuers require explicit relinking.
        if (draft?.identityScope === settings.identityScope) {
          writeLink(database, draft.revision, userId, subject);
        } else if (draft && subject === null) {
          writeLink(database, draft.revision, userId, null);
        }
      }
      database
        .prepare("UPDATE saml_configurations SET tested_signer = NULL WHERE slot = 'draft'")
        .run();
      database
        .prepare(`DELETE FROM saml_login_transactions WHERE revision IN
        (SELECT revision FROM saml_configurations WHERE slot = 'draft')`)
        .run();
      recordAuditEvent(
        {
          actorUserId: actor,
          targetUserId: userId,
          action: subject === null ? "auth.saml.unlinked" : "auth.saml.linked",
          metadata: { slot },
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
      if (
        !draft ||
        draft.revision !== revision ||
        !draft.certificates.some((pem) => draft.testedSigner === samlDigest(pem))
      )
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
      database.prepare("DELETE FROM saml_account_links WHERE revision <> ?").run(draft.revision);
      database
        .prepare(`UPDATE app_users SET password_hash = NULL, must_change_password = 0, updated_at = ?
        WHERE is_recovery = 0 AND id IN (SELECT user_id FROM saml_account_links WHERE revision = ?)`)
        .run(new Date().toISOString(), draft.revision);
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
      database
        .prepare(`DELETE FROM saml_account_links WHERE revision IN
        (SELECT revision FROM saml_configurations WHERE slot = 'active')`)
        .run();
      database.prepare("DELETE FROM saml_configurations WHERE slot = 'active'").run();
      revokeSamlSessions(database);
      recordAuditEvent({ actorUserId: actor, action: "auth.saml.disabled" }, database);
    })
    .immediate();
}
