import type { Database } from "bun:sqlite";
import { X509Certificate } from "node:crypto";
import { z } from "zod";
import type { SamlConfiguration, SamlSetupData } from "$lib/saml-ui";
import { config } from "$lib/server/core/config";
import {
  countRow,
  getDb,
  queryAggregate,
  queryAll,
  queryOne,
  storedNumber,
} from "$lib/server/core/db";
import { samlServiceProvider } from "./saml-protocol";
import { samlConfiguration, samlDigest, samlLink, samlSetupToken } from "./saml-settings";

function displayConfiguration(
  configuration: ReturnType<typeof samlConfiguration>,
): SamlConfiguration | null {
  if (!configuration) return null;
  const { origin, revision, issuer, redirectUrl, subject, linksVersion, testedAt, testedSigner } =
    configuration;
  const certificates = configuration.certificates.map((pem) => {
    const certificate = new X509Certificate(pem);
    return {
      pem,
      fingerprint: certificate.fingerprint256,
      expiresAt: certificate.validToDate.toISOString(),
      verifiedSigner: testedSigner === samlDigest(pem),
    };
  });
  return { origin, revision, issuer, redirectUrl, subject, certificates, linksVersion, testedAt };
}

const eligible = z.object({ username: z.string(), display_name: z.string().nullable() });
const accountRow = z.object({
  id: z.string(),
  username: z.string(),
  is_active: storedNumber,
  is_recovery: storedNumber,
  federated: storedNumber,
});

function setupAccount(
  database: Database,
  username: string,
  activeRevision: string | undefined,
  draftRevision: string | undefined,
) {
  const account = queryOne(
    database.prepare(`SELECT id, username, is_active, is_recovery,
    password_hash IS NULL AS federated FROM app_users WHERE username = ?`),
    accountRow,
    username,
  );
  if (!account) return null;
  return {
    username: account.username,
    active: account.is_active === 1,
    recovery: account.is_recovery === 1,
    federated: account.federated === 1,
    activeSubject: activeRevision ? samlLink(database, activeRevision, account.id) : null,
    draftSubject: draftRevision ? samlLink(database, draftRevision, account.id) : null,
  };
}

export function readSamlSetup(
  username: string | null,
  database: Database = getDb(),
): SamlSetupData {
  return database.transaction(() => readSetupSnapshot(username, database))();
}

function readSetupSnapshot(username: string | null, database: Database) {
  const origin = config.instance.samlOrigin();
  const active = samlConfiguration("active", database, true);
  const disabled = samlConfiguration("disabled", database, true);
  const draft = samlConfiguration("draft", database, true);
  const previous = active ?? disabled;
  return {
    setupToken: samlSetupToken(database),
    serviceProvider: origin ? { ...samlServiceProvider(origin), origin } : null,
    active: displayConfiguration(active),
    disabled: displayConfiguration(disabled),
    draft: displayConfiguration(draft),
    relinksRequired:
      draft && previous
        ? queryAggregate(
            database.prepare(`SELECT COUNT(*) AS count
      FROM saml_account_links AS old JOIN app_users AS u ON u.id = old.user_id AND u.is_active = 1
      WHERE old.revision = ? AND NOT EXISTS
        (SELECT 1 FROM saml_account_links AS next WHERE next.user_id = old.user_id AND next.revision = ?)`),
            countRow,
            previous.revision,
            draft.revision,
          ).count
        : 0,
    testAccounts: draft
      ? queryAll(
          database.prepare(`SELECT u.username, u.display_name FROM app_users AS u
      JOIN saml_account_links AS l ON l.user_id = u.id
      WHERE u.is_active = 1 AND l.revision = ? ORDER BY u.username`),
          eligible,
          draft.revision,
        ).map((row) => ({ username: row.username, displayName: row.display_name }))
      : [],
    account: username
      ? setupAccount(database, username, previous?.revision, draft?.revision)
      : null,
  };
}

export function publicSamlState(origin: string): "off" | "on" | "unavailable" {
  const active = samlConfiguration("active", getDb(), true);
  if (!active) return "off";
  return active.origin === origin && active.origin === config.instance.samlOrigin()
    ? "on"
    : "unavailable";
}
