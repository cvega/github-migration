/**
 * Characterizes the identity rows that sessions, users, audit, and startup read
 * back, so row parsing keeps the same principals, flags, ordering, and counts.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { closeStore, getDb, initStore } from "$lib/server/core/db";
import { listAuditEvents, recordAuditEvent } from "./audit";
import { authStore } from "./schema";
import { createSession, hasActiveAdminSession, hashSessionToken, resolveSession } from "./sessions";
import { initializeAuthentication } from "./startup";
import { findStoredUserById, findUserById, findUserByUsername, listUsers } from "./users";

let database: Database;

function addUser(id: string, username: string, flags: string, db = database): void {
  db.run(`INSERT INTO app_users
    (id, username, display_name, password_hash, role, is_active, must_change_password,
     created_at, updated_at)
    VALUES ('${id}', '${username}', ${flags}, '2026-08-29T00:00:00.000Z', '2026-08-29T00:00:00.000Z')`);
}

beforeEach(() => {
  database = new Database(":memory:");
  database.run("PRAGMA foreign_keys = ON");
  authStore.applySchema(database);
  addUser("u-admin", "Root", "'Root User', 'hash-a', 'admin', 1, 0");
  addUser("u-op", "alice", "NULL, 'hash-b', 'operator', 1, 1");
  addUser("u-off", "bob", "NULL, 'hash-c', 'operator', 0, 0");
});

afterEach(() => database.close());

describe("stored identity rows", () => {
  test("resolves a session to the exact principal and its flags", () => {
    const now = new Date("2026-08-29T12:00:00.000Z");
    const token = createSession("u-op", now, database);
    expect(resolveSession(token, now, database)).toEqual({
      user: {
        id: "u-op",
        username: "alice",
        displayName: null,
        role: "operator",
        isActive: true,
        mustChangePassword: true,
      },
      sessionTokenHash: hashSessionToken(token),
    });
    const admin = createSession("u-admin", now, database);
    expect(resolveSession(admin, now, database)?.user).toEqual({
      id: "u-admin",
      username: "Root",
      displayName: "Root User",
      role: "admin",
      isActive: true,
      mustChangePassword: false,
    });
    expect(resolveSession("unknown", now, database)).toBeNull();
    expect(resolveSession("", now, database)).toBeNull();
  });

  test("refreshes last-seen only after the write interval", () => {
    const issued = new Date("2026-08-29T12:00:00.000Z");
    const token = createSession("u-op", issued, database);
    const lastSeen = () =>
      database.query("SELECT last_seen_at AS seen FROM app_sessions").get() as { seen: string };
    resolveSession(token, new Date("2026-08-29T12:04:59.000Z"), database);
    expect(lastSeen().seen).toBe("2026-08-29T12:00:00.000Z");
    resolveSession(token, new Date("2026-08-29T12:05:00.000Z"), database);
    expect(lastSeen().seen).toBe("2026-08-29T12:05:00.000Z");
  });

  test("revokes the oldest sessions beyond the concurrent limit", () => {
    for (let minute = 0; minute < 6; minute++) {
      createSession("u-op", new Date(`2026-08-29T12:0${minute}:00.000Z`), database);
    }
    expect(
      database
        .query("SELECT revoked_at FROM app_sessions ORDER BY created_at")
        .all()
        .map((row) => (row as { revoked_at: string | null }).revoked_at),
    ).toEqual(["2026-08-29T12:05:00.000Z", null, null, null, null, null]);
  });

  test("finds and lists users without exposing hashes in public reads", () => {
    expect(findUserByUsername("  ALICE ", database)).toEqual({
      id: "u-op",
      username: "alice",
      displayName: null,
      passwordHash: "hash-b",
      role: "operator",
      isActive: true,
      mustChangePassword: true,
    });
    expect(findStoredUserById("u-off", database)?.isActive).toBe(false);
    expect(findUserById("u-admin", database)).toEqual({
      id: "u-admin",
      username: "Root",
      displayName: "Root User",
      role: "admin",
      isActive: true,
      mustChangePassword: false,
    });
    expect(findUserById("missing", database)).toBeNull();
    expect(findUserByUsername("missing", database)).toBeNull();
    expect(listUsers(database).map((user) => [user.username, Object.keys(user)])).toEqual(
      ["alice", "bob", "Root"].map((username) => [
        username,
        ["id", "username", "displayName", "passwordHash", "role", "isActive", "mustChangePassword"],
      ]),
    );
  });

  test("lists audit events newest first within the bounded limit", () => {
    for (const [index, action] of ["first", "second", "third"].entries()) {
      recordAuditEvent(
        {
          actorUserId: index === 1 ? null : "u-admin",
          action,
          resourceType: "migration",
          resourceId: `m${index}`,
          ipAddress: "192.0.2.1",
          createdAt: new Date("2026-08-29T12:00:00.000Z"),
        },
        database,
      );
    }
    expect(listAuditEvents(2, database)).toEqual([
      {
        id: 3,
        actorUsername: "Root",
        action: "third",
        resourceType: "migration",
        resourceId: "m2",
        targetUsername: null,
        ipAddress: "192.0.2.1",
        createdAt: "2026-08-29T12:00:00.000Z",
      },
      {
        id: 2,
        actorUsername: null,
        action: "second",
        resourceType: "migration",
        resourceId: "m1",
        targetUsername: null,
        ipAddress: "192.0.2.1",
        createdAt: "2026-08-29T12:00:00.000Z",
      },
    ]);
    expect(listAuditEvents(0, database).map(({ id }) => id)).toEqual([3]);
  });

  test("starts with stored users when any exist", async () => {
    expect(await initializeAuthentication({}, database)).toEqual({
      authEnabled: true,
      bootstrappedUser: false,
    });
  });
});

describe("admin session check on the shared store", () => {
  beforeEach(() => initStore(":memory:", [authStore]));
  afterEach(closeStore);

  test("requires an active administrator who has replaced a temporary password", () => {
    addUser("u-admin", "Root", "NULL, 'hash-a', 'admin', 1, 0", getDb());
    addUser("u-temp", "temp", "NULL, 'hash-t', 'admin', 1, 1", getDb());
    addUser("u-op", "alice", "NULL, 'hash-b', 'operator', 1, 0", getDb());
    const now = new Date();
    const sessionHash = (userId: string) => hashSessionToken(createSession(userId, now));
    expect(hasActiveAdminSession(sessionHash("u-admin"))).toBe(true);
    expect(hasActiveAdminSession(sessionHash("u-temp"))).toBe(false);
    expect(hasActiveAdminSession(sessionHash("u-op"))).toBe(false);
    expect(hasActiveAdminSession("missing")).toBe(false);
  });
});
