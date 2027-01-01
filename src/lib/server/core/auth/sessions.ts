import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { config } from "$lib/server/core/config";
import { getDb, queryAll, queryOne, storedNumber } from "$lib/server/core/db";
import { type AuthPrincipal, USER_ROLES } from "./model";

export const SESSION_COOKIE = "gh_migrate_session";
export const SESSION_MAX_AGE = 7 * 24 * 60 * 60;
const SESSION_MAX_COUNT = 5;
const LAST_SEEN_WRITE_INTERVAL_MS = 5 * 60 * 1000;

// Mirrors the app_sessions and app_users columns, including their CHECK constraints.
const sessionRow = z
  .object({
    token_hash: z.string(),
    user_id: z.string(),
    username: z.string(),
    display_name: z.string().nullable(),
    role: z.enum(USER_ROLES),
    is_active: storedNumber,
    must_change_password: storedNumber,
    last_seen_at: z.string(),
  })
  .describe("dashboard session");

type SessionRow = z.output<typeof sessionRow>;

const activeSessionTokenRow = z.object({ token_hash: z.string() }).describe("active session");

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function createSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

export function createSession(
  userId: string,
  now: Date = new Date(),
  database: Database = getDb(),
  method: "password" | "saml" = "password",
  maxAge = method === "saml" ? 8 * 60 * 60 : SESSION_MAX_AGE,
): string {
  const token = createSessionToken();
  const tokenHash = hashSessionToken(token);
  const createdAt = now.toISOString();
  const expiresAt = new Date(now.getTime() + maxAge * 1000).toISOString();

  database.transaction(() => {
    database.prepare("DELETE FROM app_sessions WHERE expires_at < ?").run(createdAt);
    const active = queryAll(
      database.prepare(
        `SELECT token_hash FROM app_sessions
         WHERE user_id = ? AND revoked_at IS NULL AND expires_at >= ?
         ORDER BY created_at, token_hash`,
      ),
      activeSessionTokenRow,
      userId,
      createdAt,
    );
    for (const session of active.slice(0, Math.max(0, active.length - SESSION_MAX_COUNT + 1))) {
      database
        .prepare("UPDATE app_sessions SET revoked_at = ? WHERE token_hash = ?")
        .run(createdAt, session.token_hash);
    }
    database
      .prepare(
        `INSERT INTO app_sessions
         (token_hash, user_id, created_at, last_seen_at, expires_at, method)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(tokenHash, userId, createdAt, createdAt, expiresAt, method);
  })();
  return token;
}

function activeSession(tokenHash: string, nowIso: string, database: Database): SessionRow | null {
  return queryOne(
    database.prepare(
      `SELECT s.token_hash, s.user_id, s.last_seen_at, u.username, u.display_name,
              u.role, u.is_active, u.must_change_password
       FROM app_sessions s
       JOIN app_users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at >= ? AND u.is_active = 1
         AND ((s.method = 'saml' AND u.password_hash IS NULL
           AND EXISTS (SELECT 1 FROM saml_configurations WHERE slot = 'active' AND origin = ?))
         OR (s.method = 'password' AND u.password_hash IS NOT NULL
           AND (u.is_recovery = 1 OR NOT EXISTS (SELECT 1 FROM saml_configurations WHERE slot = 'active'))))`,
    ),
    sessionRow,
    tokenHash,
    nowIso,
    config.instance.samlOrigin(),
  );
}

export function hasActiveAdminSession(tokenHash: string, database: Database = getDb()): boolean {
  const row = activeSession(tokenHash, new Date().toISOString(), database);
  return row?.role === "admin" && row.must_change_password === 0;
}

export function resolveSession(
  token: string,
  now: Date = new Date(),
  database: Database = getDb(),
): AuthPrincipal | null {
  if (!token) return null;
  const tokenHash = hashSessionToken(token);
  const nowIso = now.toISOString();
  const row = activeSession(tokenHash, nowIso, database);
  if (!row) return null;

  if (now.getTime() - Date.parse(row.last_seen_at) >= LAST_SEEN_WRITE_INTERVAL_MS) {
    database
      .prepare("UPDATE app_sessions SET last_seen_at = ? WHERE token_hash = ?")
      .run(nowIso, tokenHash);
  }
  return {
    user: {
      id: row.user_id,
      username: row.username,
      displayName: row.display_name,
      role: row.role,
      isActive: row.is_active === 1,
      mustChangePassword: row.must_change_password === 1,
    },
    sessionTokenHash: tokenHash,
  };
}

export function revokeSession(
  token: string,
  now: Date = new Date(),
  database: Database = getDb(),
): void {
  database
    .prepare("UPDATE app_sessions SET revoked_at = ? WHERE token_hash = ?")
    .run(now.toISOString(), hashSessionToken(token));
}

export function revokeUserSessions(
  userId: string,
  now: Date = new Date(),
  database: Database = getDb(),
): void {
  database
    .prepare("UPDATE app_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
    .run(now.toISOString(), userId);
}
