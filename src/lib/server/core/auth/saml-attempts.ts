import type { Database } from "bun:sqlite";
import { X509Certificate } from "node:crypto";
import { z } from "zod";
import type { SamlAttempt } from "$lib/saml-ui";
import { getDb, queryOne, storedNumber } from "$lib/server/core/db";
import { samlConfiguration } from "./saml-settings";

const RESULT_RETENTION_MS = 24 * 60 * 60 * 1000;
const attemptRow = z.object({
  username: z.string(),
  revision: z.string(),
  links_version: storedNumber,
  signer_fingerprint: z.string(),
  status: z.enum(["pending", "passed", "failed"]),
  expires_at: storedNumber,
  finished_at: z.string().nullable(),
});

export function recordSamlAttempt(
  database: Database,
  attempt: {
    id: string;
    stateHash: string;
    browserHash: string;
    actorId: string;
    userId: string;
    revision: string;
    linksVersion: number;
    certificate: string;
    now: number;
    expiresAt: number;
  },
) {
  database
    .prepare("DELETE FROM saml_test_attempts WHERE expires_at <= ?")
    .run(attempt.now - RESULT_RETENTION_MS);
  const result = database
    .prepare(`INSERT INTO saml_test_attempts
    (id, state_hash, browser_hash, actor_id, username, revision, links_version, signer_fingerprint, status, expires_at)
    SELECT ?, ?, ?, ?, username, ?, ?, ?, 'pending', ? FROM app_users WHERE id = ? AND is_active = 1`)
    .run(
      attempt.id,
      attempt.stateHash,
      attempt.browserHash,
      attempt.actorId,
      attempt.revision,
      attempt.linksVersion,
      new X509Certificate(attempt.certificate).fingerprint256,
      attempt.expiresAt,
      attempt.userId,
    );
  if (!result.changes) throw new Error("Active draft test user required");
}

export function samlTestReturn(
  database: Database,
  stateHash: string,
  browserHash: string,
): string | null {
  return (
    queryOne(
      database.prepare(`SELECT id FROM saml_test_attempts
    WHERE state_hash = ? AND browser_hash = ? AND expires_at > ?`),
      z.object({ id: z.string() }),
      stateHash,
      browserHash,
      Date.now() - RESULT_RETENTION_MS,
    )?.id ?? null
  );
}

export function finishSamlAttempt(database: Database, id: string, status: "passed" | "failed") {
  return (
    database
      .prepare(`UPDATE saml_test_attempts SET status = ?, finished_at = ?
    WHERE id = ? AND status = 'pending' AND expires_at > ?`)
      .run(status, new Date().toISOString(), id, Date.now()).changes === 1
  );
}

export function readSamlAttempt(
  id: string,
  actorId: string,
  database: Database = getDb(),
): SamlAttempt | null {
  const row = queryOne(
    database.prepare(`SELECT username, revision, links_version, signer_fingerprint,
    status, expires_at, finished_at FROM saml_test_attempts WHERE id = ? AND actor_id = ? AND expires_at > ?`),
    attemptRow,
    id,
    actorId,
    Date.now() - RESULT_RETENTION_MS,
  );
  if (!row) return null;
  const draft = samlConfiguration("draft", database);
  let status: typeof row.status | "expired" | "superseded" = row.status;
  const sameVersion = (configuration: typeof draft) =>
    configuration?.revision === row.revision && configuration.linksVersion === row.links_version;
  if (
    !sameVersion(draft) &&
    !(status === "passed" && sameVersion(samlConfiguration("active", database)))
  ) {
    status = "superseded";
  } else if (status === "pending" && row.expires_at <= Date.now()) status = "expired";
  return {
    id,
    status,
    username: row.username,
    revision: row.revision,
    linksVersion: row.links_version,
    signerFingerprint: status === "passed" ? row.signer_fingerprint : null,
    finishedAt: row.finished_at,
  };
}

export class SamlTestRejected extends Error {
  constructor(readonly attemptId: string) {
    super("SAML response rejected");
  }
}
