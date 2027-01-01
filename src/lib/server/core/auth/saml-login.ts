import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { InMemoryCacheProvider } from "@node-saml/node-saml";
import { z } from "zod";
import { countRow, getDb, queryAggregate, queryOne } from "$lib/server/core/db";
import { recordAuditEvent } from "./audit";
import { createSamlProtocol, SAML_REQUEST_LIFETIME_MS } from "./saml-protocol";
import { samlConfiguration, samlDigest, samlTestCertificate } from "./saml-settings";
import { createSession, hasActiveAdminSession } from "./sessions";

export const SAML_BROWSER_COOKIE = "__Host-toolkit-saml";
export const SAML_BROWSER_MAX_AGE = SAML_REQUEST_LIFETIME_MS / 1000;
const SAML_SESSION_MAX_AGE = 8 * 60 * 60;
const MAX_TRANSACTIONS = 256;
const MAX_BROWSER_TRANSACTIONS = 8;

type DraftTest = {
  actorId: string;
  sessionHash: string;
  userId: string;
  signerFingerprint?: string;
};
type Slot = "active" | "draft";

const transactionRow = z.object({
  request_id: z.string(),
  request_value: z.string(),
  revision: z.string(),
  test_actor_id: z.string().nullable(),
  test_session_hash: z.string().nullable(),
  test_signer: z.string().nullable(),
  test_user_id: z.string().nullable(),
});

function protocolCache(database: Database, issuer: string) {
  const memory = new InMemoryCacheProvider({ keyExpirationPeriodMs: SAML_REQUEST_LIFETIME_MS });
  return {
    saveAsync: memory.saveAsync.bind(memory),
    getAsync: memory.getAsync.bind(memory),
    removeAsync: memory.removeAsync.bind(memory),
    consumeAsync: memory.consumeAsync.bind(memory),
    async saveIfAbsentAsync(key: string, _value: string, expiresAt: number) {
      return database
        .transaction(() => {
          const now = Date.now();
          database.prepare("DELETE FROM saml_assertion_replays WHERE expires_at <= ?").run(now);
          const expiry = Math.min(expiresAt, now + 2 * SAML_REQUEST_LIFETIME_MS);
          return (
            database
              .prepare(`INSERT INTO saml_assertion_replays (assertion_hash, expires_at)
          VALUES (?, ?) ON CONFLICT DO NOTHING`)
              .run(samlDigest(JSON.stringify([issuer, key])), expiry).changes === 1
          );
        })
        .immediate();
    },
  };
}

export function samlMetadata(origin: string, database: Database = getDb()): string | null {
  const settings = samlConfiguration("active", database) ?? samlConfiguration("draft", database);
  if (!settings || settings.origin !== origin) return null;
  return createSamlProtocol(settings, protocolCache(database, settings.issuer)).metadata();
}

function enforceTransactionCapacity(
  database: Database,
  browserHash: string,
  addressHash: string,
  now: number,
  draft: boolean,
) {
  database.prepare("DELETE FROM saml_login_transactions WHERE expires_at <= ?").run(now);
  const global = queryAggregate(
    database.prepare(
      "SELECT count(*) AS count FROM saml_login_transactions WHERE (test_actor_id IS NOT NULL) = ?",
    ),
    countRow,
    Number(draft),
  );
  const browser = queryAggregate(
    database.prepare(
      "SELECT count(*) AS count FROM saml_login_transactions WHERE browser_hash = ?",
    ),
    countRow,
    browserHash,
  );
  const address = queryAggregate(
    database.prepare(
      "SELECT count(*) AS count FROM saml_login_transactions WHERE address_hash = ? AND (test_actor_id IS NOT NULL) = ?",
    ),
    countRow,
    addressHash,
    Number(draft),
  );
  if (
    global.count >= (draft ? 32 : MAX_TRANSACTIONS) ||
    browser.count >= MAX_BROWSER_TRANSACTIONS ||
    address.count >= 16
  ) {
    throw new Error("SAML sign-in is busy");
  }
}

export async function startSamlLogin(
  origin: string,
  browser: string,
  test?: DraftTest,
  database: Database = getDb(),
  address = browser,
) {
  const slot: Slot = test ? "draft" : "active";
  const settings = samlConfiguration(slot, database);
  if (!settings || settings.origin !== origin) return null;
  const testCertificate = test
    ? samlTestCertificate(settings, database, test.signerFingerprint)
    : undefined;
  const state = randomBytes(24).toString("base64url");
  const browserHash = samlDigest(browser);
  const addressHash = samlDigest(address);
  const cache = protocolCache(database, settings.issuer);
  const protocol = createSamlProtocol(settings, {
    ...cache,
    async saveAsync(requestId, value) {
      return database
        .transaction(() => {
          if (samlConfiguration(slot, database)?.revision !== settings.revision) throw new Error();
          const now = Date.now();
          enforceTransactionCapacity(database, browserHash, addressHash, now, !!test);
          database
            .prepare(`INSERT INTO saml_login_transactions
          (state_hash, browser_hash, address_hash, request_id, request_value, revision, test_actor_id,
            test_session_hash, test_user_id, expires_at, test_signer) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(
              samlDigest(state),
              browserHash,
              addressHash,
              requestId,
              value,
              settings.revision,
              test?.actorId ?? null,
              test?.sessionHash ?? null,
              test?.userId ?? null,
              now + SAML_REQUEST_LIFETIME_MS,
              testCertificate ? samlDigest(testCertificate) : null,
            );
          return { value, createdAt: now };
        })
        .immediate();
    },
  });
  return protocol.loginUrl(state);
}

function consumeSamlTransaction(state: string, browser: string, database: Database) {
  return queryOne(
    database.prepare(`DELETE FROM saml_login_transactions
      WHERE state_hash = ? AND browser_hash = ? AND expires_at > ?
      RETURNING request_id, request_value, revision, test_actor_id, test_session_hash, test_user_id, test_signer`),
    transactionRow,
    samlDigest(state),
    samlDigest(browser),
    Date.now(),
  );
}

const linkedAccount = z.object({ id: z.string() });

function finishDraftTest(
  database: Database,
  login: z.output<typeof transactionRow>,
  userId: string,
) {
  if (
    !login.test_session_hash ||
    !login.test_signer ||
    userId !== login.test_user_id ||
    !hasActiveAdminSession(login.test_session_hash, database)
  )
    return null;
  database
    .prepare(
      "UPDATE saml_configurations SET tested_signer = ? WHERE slot = 'draft' AND revision = ?",
    )
    .run(login.test_signer, login.revision);
  recordAuditEvent(
    { actorUserId: login.test_actor_id, targetUserId: userId, action: "auth.saml.test_succeeded" },
    database,
  );
  return { kind: "test" } as const;
}

function finishSamlLogin(
  database: Database,
  slot: Slot,
  login: z.output<typeof transactionRow>,
  identity: { subject: string; sessionExpiresAt: number | null },
  origin: string,
) {
  return database
    .transaction(() => {
      const current = samlConfiguration(slot, database);
      if (current?.revision !== login.revision || current.origin !== origin) return null;
      const user = queryOne(
        database.prepare(`SELECT u.id FROM app_users u
      JOIN saml_account_links l ON l.user_id = u.id
      WHERE l.revision = ? AND l.subject = ? AND u.is_active = 1
        AND (? = 1 OR u.password_hash IS NULL)`),
        linkedAccount,
        current.revision,
        identity.subject,
        Number(slot === "draft"),
      );
      if (!user) return null;
      if (slot === "draft") return finishDraftTest(database, login, user.id);
      const now = new Date();
      const maxAge =
        identity.sessionExpiresAt === null
          ? SAML_SESSION_MAX_AGE
          : Math.min(
              SAML_SESSION_MAX_AGE,
              Math.floor((identity.sessionExpiresAt - now.getTime()) / 1000),
            );
      if (maxAge < 1) return null;
      const token = createSession(user.id, now, database, "saml", maxAge);
      database
        .prepare("UPDATE app_users SET last_login_at = ? WHERE id = ?")
        .run(now.toISOString(), user.id);
      recordAuditEvent({ actorUserId: user.id, action: "auth.saml.login_succeeded" }, database);
      return { kind: "session", token, maxAge } as const;
    })
    .immediate();
}

export async function acceptSamlLogin(
  origin: string,
  state: string,
  browser: string,
  response: string,
  database: Database = getDb(),
) {
  const login = consumeSamlTransaction(state, browser, database);
  if (!login) return null;
  const slot: Slot = login.test_actor_id ? "draft" : "active";
  const settings = samlConfiguration(slot, database);
  if (!settings || settings.origin !== origin || settings.revision !== login.revision) return null;
  const cache = protocolCache(database, settings.issuer);
  await cache.saveAsync(login.request_id, login.request_value);
  const certificate =
    slot === "draft"
      ? settings.certificates.find((pem) => samlDigest(pem) === login.test_signer)
      : undefined;
  if (slot === "draft" && !certificate) return null;
  const identity = await createSamlProtocol(
    certificate ? { ...settings, certificates: [certificate] } : settings,
    cache,
  ).verifyResponse(response);
  return finishSamlLogin(database, slot, login, identity, origin);
}

export function permitSamlRequest(
  lane: "login" | "callback",
  address: string,
  database: Database = getDb(),
): boolean {
  const windowMs = 60_000;
  const now = Date.now();
  const windowStart = now - (now % windowMs);
  const bucket = samlDigest(JSON.stringify([lane, address, windowStart]));
  const limit = lane === "login" ? 60 : 120;
  return database
    .transaction(() => {
      database.prepare("DELETE FROM saml_request_limits WHERE expires_at <= ?").run(now);
      return (
        database
          .prepare(`INSERT INTO saml_request_limits (bucket, expires_at, hits)
      VALUES (?, ?, 1) ON CONFLICT(bucket) DO UPDATE SET hits = hits + 1 WHERE hits < ?`)
          .run(bucket, windowStart + windowMs, limit).changes === 1
      );
    })
    .immediate();
}
