import type { Database } from "bun:sqlite";
import { createHash, X509Certificate } from "node:crypto";
import { z } from "zod";
import { config } from "$lib/server/core/config";
import { getDb, queryAll, queryOne, storedNumber } from "$lib/server/core/db";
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
type ConfigurationSlot = SamlSlot | "disabled";
export class SamlConflict extends Error {
  constructor(
    readonly code: "stale_revision" | "stale_link" | "draft_links_reset" | "duplicate_subject",
  ) {
    super(code);
  }
}

export function samlDigest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalSamlOrigin(): string {
  const origin = config.instance.samlOrigin();
  if (!origin) throw new Error("SAML requires a canonical HTTPS ORIGIN.");
  return origin;
}

const configurationRow = z.object({
  revision: z.string(),
  origin: z.string(),
  settings: z.string(),
  tested_signer: z.string().nullable(),
  tested_at: z.string().nullable(),
  links_version: storedNumber,
});

export function samlConfiguration(
  slot: ConfigurationSlot,
  database: Database = getDb(),
  includeDifferentOrigin = false,
) {
  const row = queryOne(
    database.prepare(
      "SELECT revision, origin, settings, tested_signer, tested_at, links_version FROM saml_configurations WHERE slot = ?",
    ),
    configurationRow,
    slot,
  );
  if (!row || (!includeDifferentOrigin && row.origin !== config.instance.samlOrigin())) return null;
  const settings = samlSettings.parse(JSON.parse(row.settings));
  return {
    ...settings,
    revision: row.revision,
    origin: row.origin,
    testedSigner: row.tested_signer,
    testedAt: row.tested_at,
    linksVersion: row.links_version,
    identityScope: scope(settings),
  };
}

function scope(settings: Settings): string {
  return samlDigest(JSON.stringify([settings.issuer, settings.subject]));
}

export function publicSamlCertificate(pem: string): string {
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

const setupRevisionRow = z.object({
  slot: z.string(),
  revision: z.string(),
  links_version: storedNumber,
  tested_signer: z.string().nullable(),
  tested_at: z.string().nullable(),
});

export function samlSetupToken(database: Database): string {
  return samlDigest(
    JSON.stringify(
      queryAll(
        database.prepare(
          "SELECT slot, revision, links_version, tested_signer, tested_at FROM saml_configurations ORDER BY slot",
        ),
        setupRevisionRow,
      ),
    ),
  );
}

export function saveSamlDraft(
  settings: Settings,
  actor: string,
  expected: { setupToken: string; confirmLinkReset?: boolean },
  database: Database = getDb(),
) {
  const origin = canonicalSamlOrigin();
  const certificates = [...new Set(settings.certificates.map(publicSamlCertificate))];
  const revision = crypto.randomUUID();
  database
    .transaction(() => {
      if (samlSetupToken(database) !== expected.setupToken)
        throw new SamlConflict("stale_revision");
      const draft = samlConfiguration("draft", database, true);
      const previous =
        samlConfiguration("active", database, true) ??
        samlConfiguration("disabled", database, true);
      if (
        draft &&
        draft.identityScope !== scope(settings) &&
        !expected.confirmLinkReset &&
        database
          .prepare("SELECT 1 FROM saml_account_links WHERE revision = ? LIMIT 1")
          .get(draft.revision)
      ) {
        throw new SamlConflict("draft_links_reset");
      }
      database
        .prepare(`UPDATE app_users SET is_recovery = 1 WHERE id = ? AND role = 'admin'
      AND is_active = 1 AND password_hash IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM app_users WHERE is_recovery = 1 AND is_active = 1)`)
        .run(actor);
      database
        .prepare(`INSERT INTO saml_configurations (slot, revision, origin, settings)
      VALUES ('draft', ?, ?, ?) ON CONFLICT (slot) DO UPDATE SET revision = excluded.revision,
      origin = excluded.origin, settings = excluded.settings, tested_signer = NULL, tested_at = NULL, links_version = 0`)
        .run(revision, origin, JSON.stringify({ ...settings, certificates }));
      carryDraftLinks(database, revision, scope(settings), draft, previous);
      recordAuditEvent({ actorUserId: actor, action: "auth.saml.draft_saved" }, database);
    })
    .immediate();
  return revision;
}

function carryDraftLinks(
  database: Database,
  revision: string,
  identityScope: string,
  draft: ReturnType<typeof samlConfiguration>,
  previous: ReturnType<typeof samlConfiguration>,
) {
  const source = draft?.identityScope === identityScope ? draft : previous;
  if (source?.identityScope === identityScope) {
    database
      .prepare(`INSERT INTO saml_account_links (user_id, revision, subject)
      SELECT user_id, ?, subject FROM saml_account_links WHERE revision = ?`)
      .run(revision, source.revision);
  }
  if (draft) {
    database.prepare("DELETE FROM saml_account_links WHERE revision = ?").run(draft.revision);
    database.prepare("DELETE FROM saml_login_transactions WHERE revision = ?").run(draft.revision);
  }
}

function convertSamlAccount(database: Database, userId: string) {
  const now = new Date();
  database
    .prepare(`UPDATE app_users SET password_hash = NULL, must_change_password = 0, updated_at = ?
    WHERE id = ? AND is_recovery = 0`)
    .run(now.toISOString(), userId);
  revokeUserSessions(userId, now, database);
}

export function samlLink(database: Database, revision: string, userId: string): string | null {
  return (
    queryOne(
      database.prepare("SELECT subject FROM saml_account_links WHERE revision = ? AND user_id = ?"),
      z.object({ subject: z.string() }),
      revision,
      userId,
    )?.subject ?? null
  );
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
  const other = database
    .prepare("SELECT 1 FROM saml_account_links WHERE revision = ? AND subject = ? AND user_id <> ?")
    .get(revision, subject, userId);
  if (other) throw new SamlConflict("duplicate_subject");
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
  expected: { revision: string; subject: string | null },
  database: Database = getDb(),
) {
  database
    .transaction(() => {
      const settings = samlConfiguration(slot, database);
      if (settings?.revision !== expected.revision) throw new SamlConflict("stale_revision");
      if (samlLink(database, settings.revision, userId) !== expected.subject)
        throw new SamlConflict("stale_link");
      const account = queryOne(
        database.prepare("SELECT id FROM app_users WHERE id = ? AND is_recovery = 0"),
        z.object({ id: z.string() }),
        userId,
      );
      if (!settings || !account) throw new Error("Account is ineligible for SAML linking.");
      if (!writeLink(database, settings.revision, userId, subject)) return;
      if (slot === "active")
        database
          .prepare(
            "UPDATE saml_configurations SET links_version = links_version + 1 WHERE slot = 'active'",
          )
          .run();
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
        .prepare(
          "UPDATE saml_configurations SET tested_signer = NULL, tested_at = NULL, links_version = links_version + 1 WHERE slot = 'draft'",
        )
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

export function activateSaml(
  revision: string,
  linksVersion: number,
  actor: string,
  database: Database = getDb(),
) {
  database
    .transaction(() => {
      const draft = samlConfiguration("draft", database);
      if (draft?.revision !== revision || draft.linksVersion !== linksVersion)
        throw new SamlConflict("stale_revision");
      if (!draft.certificates.some((pem) => draft.testedSigner === samlDigest(pem)))
        throw new Error("Test this draft before activation.");
      const recovery = queryOne(
        database.prepare(
          "SELECT id FROM app_users WHERE is_recovery = 1 AND role = 'admin' AND is_active = 1 AND password_hash IS NOT NULL LIMIT 1",
        ),
        z.object({ id: z.string() }),
      );
      if (!recovery) throw new Error("An active local recovery administrator is required.");
      database
        .prepare("DELETE FROM saml_configurations WHERE slot IN ('active', 'disabled')")
        .run();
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

export function disableSaml(revision: string, actor: string, database: Database = getDb()) {
  database
    .transaction(() => {
      const active = samlConfiguration("active", database, true);
      if (active?.revision !== revision) throw new SamlConflict("stale_revision");
      database
        .prepare("UPDATE saml_configurations SET slot = 'disabled' WHERE slot = 'active'")
        .run();
      database
        .prepare(
          "UPDATE saml_configurations SET tested_signer = NULL, tested_at = NULL, links_version = links_version + 1 WHERE slot = 'draft'",
        )
        .run();
      revokeSamlSessions(database);
      recordAuditEvent({ actorUserId: actor, action: "auth.saml.disabled" }, database);
    })
    .immediate();
}
