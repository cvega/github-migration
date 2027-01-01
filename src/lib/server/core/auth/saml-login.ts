import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { InMemoryCacheProvider } from "@node-saml/node-saml";
import { z } from "zod";
import { countRow, getDb, queryAggregate, queryOne, storedNumber } from "$lib/server/core/db";
import { recordAuditEvent } from "./audit";
import {
  finishSamlAttempt,
  recordSamlAttempt,
  SamlTestRejected,
  samlTestReturn,
} from "./saml-attempts";
import { createSamlProtocol, SAML_REQUEST_LIFETIME_MS } from "./saml-protocol";
import {
  SamlConflict,
  samlConfiguration,
  samlDigest,
  samlLink,
  samlTestCertificate,
} from "./saml-settings";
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
  revision: string;
  linksVersion: number;
};
type Slot = "active" | "draft";

const transactionRow = z.object({
  request_id: z.string(),
  request_value: z.string(),
  revision: z.string(),
  test_id: z.string().nullable(),
  links_version: storedNumber,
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
  if (
    test &&
    (settings?.revision !== test.revision || settings.linksVersion !== test.linksVersion)
  ) {
    throw new SamlConflict("stale_revision");
  }
  if (!settings || settings.origin !== origin) return null;
  const state = randomBytes(24).toString("base64url");
  const testCertificate = test
    ? samlTestCertificate(settings, database, test.signerFingerprint)
    : undefined;
  const attempt =
    test && testCertificate
      ? { ...test, certificate: testCertificate, id: crypto.randomUUID() }
      : null;
  const cache = protocolCache(database, settings.issuer);
  const protocol = createSamlProtocol(settings, {
    ...cache,
    async saveAsync(requestId, value) {
      const now = Date.now();
      return persistSamlTransaction(
        database,
        {
          state,
          browserHash: samlDigest(browser),
          addressHash: samlDigest(address),
          requestId,
          value,
          revision: settings.revision,
          linksVersion: settings.linksVersion,
          expiresAt: now + SAML_REQUEST_LIFETIME_MS,
          attempt,
        },
        now,
      );
    },
  });
  return { location: await protocol.loginUrl(state), attemptId: attempt?.id ?? null };
}

type NewSamlTransaction = {
  state: string;
  browserHash: string;
  addressHash: string;
  requestId: string;
  value: string;
  revision: string;
  linksVersion: number;
  expiresAt: number;
  attempt: (DraftTest & { certificate: string; id: string }) | null;
};

function persistSamlTransaction(database: Database, login: NewSamlTransaction, now: number) {
  const { attempt, revision, linksVersion } = login;
  return database
    .transaction(() => {
      const current = samlConfiguration(attempt ? "draft" : "active", database);
      if (current?.revision !== revision || (attempt && current.linksVersion !== linksVersion)) {
        throw new SamlConflict("stale_revision");
      }
      enforceTransactionCapacity(database, login.browserHash, login.addressHash, now, !!attempt);
      if (attempt) {
        if (
          !hasActiveAdminSession(attempt.sessionHash, database) ||
          !samlLink(database, revision, attempt.userId)
        ) {
          throw new Error("Active administrator and draft link required");
        }
        recordSamlAttempt(database, {
          ...attempt,
          now,
          expiresAt: login.expiresAt,
          stateHash: samlDigest(login.state),
          browserHash: login.browserHash,
        });
      }
      writeSamlTransaction(database, login);
      return { value: login.value, createdAt: now };
    })
    .immediate();
}

function writeSamlTransaction(database: Database, login: NewSamlTransaction) {
  const { attempt } = login;
  database
    .prepare(`INSERT INTO saml_login_transactions
    (state_hash, browser_hash, address_hash, request_id, request_value, revision, links_version,
     test_id, test_actor_id, test_session_hash, test_user_id, expires_at, test_signer)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      samlDigest(login.state),
      login.browserHash,
      login.addressHash,
      login.requestId,
      login.value,
      login.revision,
      login.linksVersion,
      attempt?.id ?? null,
      attempt?.actorId ?? null,
      attempt?.sessionHash ?? null,
      attempt?.userId ?? null,
      login.expiresAt,
      attempt ? samlDigest(attempt.certificate) : null,
    );
}

function consumeSamlTransaction(state: string, browser: string, database: Database) {
  return queryOne(
    database.prepare(`DELETE FROM saml_login_transactions
      WHERE state_hash = ? AND browser_hash = ? AND expires_at > ?
      RETURNING request_id, request_value, revision, links_version, test_id, test_actor_id, test_session_hash, test_user_id, test_signer`),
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
    !login.test_id ||
    !login.test_session_hash ||
    !login.test_signer ||
    userId !== login.test_user_id ||
    !hasActiveAdminSession(login.test_session_hash, database) ||
    !finishSamlAttempt(database, login.test_id, "passed")
  )
    return null;
  database
    .prepare(
      "UPDATE saml_configurations SET tested_signer = ?, tested_at = ? WHERE slot = 'draft' AND revision = ?",
    )
    .run(login.test_signer, new Date().toISOString(), login.revision);
  recordAuditEvent(
    { actorUserId: login.test_actor_id, targetUserId: userId, action: "auth.saml.test_succeeded" },
    database,
  );
  return { kind: "test", attemptId: login.test_id } as const;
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
      if (
        current?.revision !== login.revision ||
        current.origin !== origin ||
        (slot === "draft" && current.linksVersion !== login.links_version)
      )
        return null;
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
  if (!login) {
    const attemptId = samlTestReturn(database, samlDigest(state), samlDigest(browser));
    if (attemptId) throw new SamlTestRejected(attemptId);
    return null;
  }
  try {
    const result = await verifySamlTransaction(database, login, origin, response);
    if (result || !login.test_id) return result;
  } catch (error) {
    if (!login.test_id) throw error;
  }
  if (!login.test_id) return null;
  finishSamlAttempt(database, login.test_id, "failed");
  throw new SamlTestRejected(login.test_id);
}

async function verifySamlTransaction(
  database: Database,
  login: z.output<typeof transactionRow>,
  origin: string,
  response: string,
) {
  const slot: Slot = login.test_id ? "draft" : "active";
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
