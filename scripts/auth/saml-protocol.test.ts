import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { InMemoryCacheProvider } from "@node-saml/node-saml";
import { readSamlAttempt } from "../../src/lib/server/core/auth/saml-attempts";
import {
  acceptSamlLogin,
  permitSamlRequest,
  startSamlLogin,
} from "../../src/lib/server/core/auth/saml-login";
import { previewSamlMetadata } from "../../src/lib/server/core/auth/saml-metadata";
import { createSamlProtocol } from "../../src/lib/server/core/auth/saml-protocol";
import {
  activateSaml,
  disableSaml,
  linkSamlAccount,
  samlConfiguration,
  samlDigest,
  samlLink,
  samlSetupToken,
  saveSamlDraft,
} from "../../src/lib/server/core/auth/saml-settings";
import { readSamlSetup } from "../../src/lib/server/core/auth/saml-setup";
import { authStore } from "../../src/lib/server/core/auth/schema";
import {
  createSession,
  hashSessionToken,
  resolveSession,
} from "../../src/lib/server/core/auth/sessions";
import {
  resetUserPassword,
  setUserActive,
  setUserRole,
} from "../../src/lib/server/core/auth/users";
import { initializeSchema, validateSchema } from "../../src/lib/server/core/db";

import { fixtureSigner, loginRequest, signedFixture } from "./saml-signed.fixture";

function saveDraft(
  settings: Parameters<typeof saveSamlDraft>[0],
  actor: string,
  database: Database,
) {
  return saveSamlDraft(settings, actor, { setupToken: samlSetupToken(database) }, database);
}
function linkAccount(
  slot: "active" | "draft",
  userId: string,
  subject: string | null,
  actor: string,
  database: Database,
) {
  const current = samlConfiguration(slot, database);
  if (!current) throw new Error("Fixture configuration missing");
  return linkSamlAccount(
    slot,
    userId,
    subject,
    actor,
    {
      revision: current.revision,
      subject: samlLink(database, current.revision, userId),
    },
    database,
  );
}
function activate(revision: string, actor: string, database: Database) {
  return activateSaml(
    revision,
    samlConfiguration("draft", database)?.linksVersion ?? 0,
    actor,
    database,
  );
}
function disable(actor: string, database: Database) {
  return disableSaml(samlConfiguration("active", database)?.revision ?? "", actor, database);
}
async function start(
  origin: string,
  browser: string,
  test:
    | Omit<NonNullable<Parameters<typeof startSamlLogin>[2]>, "revision" | "linksVersion">
    | undefined,
  database: Database,
  address?: string,
) {
  const draft = samlConfiguration("draft", database);
  return (
    (
      await startSamlLogin(
        origin,
        browser,
        test && {
          ...test,
          revision: draft?.revision ?? "",
          linksVersion: draft?.linksVersion ?? 0,
        },
        database,
        address,
      )
    )?.location ?? null
  );
}

const certificate = `-----BEGIN CERTIFICATE-----
MIIDGzCCAgOgAwIBAgIUWqxbMKifBT6QF5X3JV+66uxKXz4wDQYJKoZIhvcNAQEL
BQAwHTEbMBkGA1UEAwwSc2FtbC1wcm90b2NvbC10ZXN0MB4XDTI3MDEwMTAxMTAx
NFoXDTM2MTIyOTAxMTAxNFowHTEbMBkGA1UEAwwSc2FtbC1wcm90b2NvbC10ZXN0
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAwNlsWN4la2/N5RZWxHW/
of1bsix0xD6lbJaLlTcx0hnu7ZeFQhQ+I81DTMBD04Fcvctb5Q8sflXJ8mCYFVaP
tT2UkmZjLgWCLpXM5w9KNlwPpzeq3rocrHfy4CUKUgmkg1H0JmLsgUaTJ1HlMzse
lkpa7p13kkTJZ/e/1WA2egt0ic55eafzkYHb6JnWq8uAUHNV7uhrrUnjotfHK+Yt
JX84rKZzU+L0IUQ+JETTLL7mTh6f/NLre9/BKh7TAzyeK4gWP5PjSTih0Txjwd3d
gR5Nslw3t0ra8KxJz7orG93+Iil9FSKb4wqzL7HI4tNmj+Uho66kacCE+7owYouZ
dQIDAQABo1MwUTAdBgNVHQ4EFgQUyvc/BosXjsrEdlrVM6W+QW+ilVEwHwYDVR0j
BBgwFoAUyvc/BosXjsrEdlrVM6W+QW+ilVEwDwYDVR0TAQH/BAUwAwEB/zANBgkq
hkiG9w0BAQsFAAOCAQEAuTjHVwc65myJRipOA5sPoshwT8zY2pGAU6VtHBQnWVIL
bj45lU4fAC/NHwn+ZLgxerF4kOqm4N2P+zblAKr9xJzzdkfdI2r9N63HnaJSt2r+
hOoep6cex3RWGccmJ1Wi5PN06aEPWkuaKZUQTOn0HocKKzitm6xlO/ATTuUUeLUx
Bud6VbevaEEEzdmQSQzfD+b6Ij9MpENLeSLnaehQIvsf0MmLIA+zN4oMs6YZTC5J
skTep9oMOWB4OA7Li6Olp1i6eg47LDdGfkQhlQgsVz+Y2Z464+FU+ha5/jaAAZAQ
viwtqAin4waxgSGJFZtY9vjMpjap/4OVNBwdlQNMgA==
-----END CERTIFICATE-----`;
const origin = "https://toolkit.example.test";
const redirectUrl = "https://provider.example.test/sso";
const protocol = createSamlProtocol(
  {
    origin,
    issuer: "https://provider.example.test/metadata",
    redirectUrl,
    certificates: [certificate],
    subject: { nameIdFormat: "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress" },
  },
  new InMemoryCacheProvider({ keyExpirationPeriodMs: 300_000 }),
);

test("generates the Redirect request and advertises the canonical callback", async () => {
  const redirect = new URL(await protocol.loginUrl("fixture-state"));
  expect(redirect.origin + redirect.pathname).toBe(redirectUrl);
  expect(redirect.searchParams.get("RelayState")).toBe("fixture-state");
  const payload = redirect.searchParams.get("SAMLRequest");
  if (!payload) throw new Error("Missing authentication request");
  const request = inflateRawSync(Buffer.from(payload, "base64")).toString();
  expect(request).toContain(`${origin}/saml/acs`);
  expect(request).toContain(`${origin}/saml/metadata`);
  expect(protocol.metadata()).toContain(`${origin}/saml/acs`);
});

test("rejects unsolicited responses without exposing protocol contents", async () => {
  const response =
    '<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ID="_unsolicited" Version="2.0" InResponseTo="_unknown"/>';
  await expect(protocol.verifyResponse(Buffer.from(response).toString("base64"))).rejects.toThrow(
    "SAML response rejected",
  );
});

const testSettings = {
  issuer: "https://provider.example.test/metadata",
  redirectUrl,
  certificates: [certificate],
  subject: { nameIdFormat: "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress" },
};

function seedAccounts(database: Database) {
  authStore.applySchema(database);
  database.run(`INSERT INTO app_users (id, username, password_hash, is_recovery, role, created_at, updated_at)
    VALUES ('admin', 'admin', 'example', 1, 'admin', 'now', 'now'),
           ('operator', 'operator', 'example', 0, 'operator', 'now', 'now')`);
}

test("isolates draft links from local authentication and protects recovery", async () => {
  const previous = process.env.ORIGIN;
  process.env.ORIGIN = origin;
  using database = new Database(":memory:");
  try {
    seedAccounts(database);
    const priorSession = createSession("operator", new Date(), database);
    const revision = saveDraft(testSettings, "admin", database);
    expect(() => activate(revision, "admin", database)).toThrow("Test this draft");
    expect(() => linkAccount("draft", "admin", "somebody", "admin", database)).toThrow(
      "ineligible",
    );
    linkAccount("draft", "operator", "exact-subject", "admin", database);
    expect(resolveSession(priorSession, new Date(), database)?.user.id).toBe("operator");
    linkAccount("draft", "operator", null, "admin", database);
    expect(await resetUserPassword("operator", database)).toBeTruthy();
  } finally {
    if (previous === undefined) delete process.env.ORIGIN;
    else process.env.ORIGIN = previous;
  }
});

test("preserves browser correlation across reopen and consumes the exact transaction once", async () => {
  const previous = process.env.ORIGIN;
  process.env.ORIGIN = origin;
  const directory = mkdtempSync(join(tmpdir(), "toolkit-saml-"));
  const filename = join(directory, "auth.sqlite");
  try {
    let state: string;
    {
      using database = new Database(filename);
      seedAccounts(database);
      saveDraft(testSettings, "admin", database);
      linkAccount("draft", "operator", "fixture-subject", "admin", database);
      const sessionHash = hashSessionToken(createSession("admin", new Date(), database));
      const url = await start(
        origin,
        "fixture-browser",
        {
          actorId: "admin",
          sessionHash,
          userId: "operator",
        },
        database,
      );
      state = new URL(url ?? "").searchParams.get("RelayState") ?? "";
      expect(state).not.toBe("");
    }
    using reopened = new Database(filename);
    const lookup = reopened.prepare("SELECT state_hash, browser_hash FROM saml_login_transactions");
    expect(lookup.get()).toEqual({
      state_hash: samlDigest(state),
      browser_hash: samlDigest("fixture-browser"),
    });
    await expect(
      acceptSamlLogin(origin, state, "another-browser", "bad", reopened),
    ).resolves.toBeNull();
    expect(lookup.get()).not.toBeNull();
    await expect(
      acceptSamlLogin(origin, state, "fixture-browser", "bad", reopened),
    ).rejects.toThrow("SAML response rejected");
    expect(lookup.get()).toBeNull();
    await expect(
      acceptSamlLogin(origin, state, "fixture-browser", "bad", reopened),
    ).rejects.toThrow("SAML response rejected");
  } finally {
    if (previous === undefined) delete process.env.ORIGIN;
    else process.env.ORIGIN = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("accepts either signed layer, isolates draft links, and issues one scoped session", async () => {
  const previous = process.env.ORIGIN;
  process.env.ORIGIN = "https://TOOLKIT.example.test:443/";
  using database = new Database(":memory:");
  try {
    seedAccounts(database);
    const admin = createSession("admin", new Date(), database);
    const operatorPassword = createSession("operator", new Date(), database);
    const signer = fixtureSigner();
    const settings = { ...testSettings, certificates: [signer.certificate] };
    const revision = saveDraft(settings, "admin", database);
    linkAccount("draft", "operator", "old", "admin", database);
    const draftTest = {
      actorId: "admin",
      sessionHash: hashSessionToken(admin),
      userId: "operator",
    };
    const request = loginRequest(await start(origin, "browser", draftTest, database));
    const parts = { ...request, origin, issuer: settings.issuer, key: signer.key, subject: "old" };
    const response = signedFixture({ ...parts, mode: "response" });
    expect(
      await acceptSamlLogin(origin, request.state, "browser", response, database),
    ).toMatchObject({ kind: "test" });
    expect(resolveSession(operatorPassword, new Date(), database)?.user.id).toBe("operator");
    activate(revision, "admin", database);
    expect(resolveSession(operatorPassword, new Date(), database)).toBeNull();
    expect(resolveSession(admin, new Date(), database)?.user.role).toBe("admin");

    const abandoned = saveDraft(settings, "admin", database);
    linkAccount("draft", "operator", "draft-only", "admin", database);
    const wrong = loginRequest(await start(origin, "browser", undefined, database));
    expect(
      await acceptSamlLogin(
        origin,
        wrong.state,
        "browser",
        signedFixture({
          ...parts,
          ...wrong,
          subject: "draft-only",
        }),
        database,
      ),
    ).toBeNull();
    const active = loginRequest(await start(origin, "browser", undefined, database));
    const valid = signedFixture({ ...parts, ...active });
    const results = await Promise.all([
      acceptSamlLogin(origin, active.state, "browser", valid, database),
      acceptSamlLogin(origin, active.state, "browser", valid, database),
    ]);
    const signedIn = results.find((result) => result?.kind === "session");
    expect(results.filter(Boolean)).toHaveLength(1);
    if (signedIn?.kind !== "session") throw new Error("Expected a SAML session");
    expect(resolveSession(signedIn.token, new Date(), database)?.user.role).toBe("operator");
    const next = saveDraft(settings, "admin", database);
    expect(next).not.toBe(abandoned);
    expect(
      database.prepare("SELECT subject FROM saml_account_links WHERE revision = ?").get(next),
    ).toEqual({ subject: "draft-only" });
    for (let attempt = 0; attempt < 16; attempt++) {
      expect(
        await start(origin, `rotation-${attempt}`, undefined, database, "shared-address"),
      ).toBeTruthy();
    }
    await expect(
      start(origin, "more-cookies", undefined, database, "shared-address"),
    ).rejects.toThrow("busy");
    expect(
      await start(origin, "other-browser", undefined, database, "another-address"),
    ).toBeTruthy();
    expect(() => setUserActive("other-admin", "admin", false, database)).toThrow();
    expect(() => setUserRole("other-admin", "admin", "operator", database)).toThrow();
    disable("admin", database);
    expect(resolveSession(signedIn.token, new Date(), database)).toBeNull();
    expect(resolveSession(admin, new Date(), database)?.user.role).toBe("admin");
  } finally {
    if (previous === undefined) delete process.env.ORIGIN;
    else process.env.ORIGIN = previous;
  }
});

test("rejects malformed signed callbacks and proves the new rollover signer", async () => {
  const previous = process.env.ORIGIN;
  process.env.ORIGIN = origin;
  using database = new Database(":memory:");
  try {
    seedAccounts(database);
    const admin = createSession("admin", new Date(), database);
    const old = fixtureSigner();
    const next = fixtureSigner();
    const settings = { ...testSettings, certificates: [old.certificate] };
    const draft = saveDraft(settings, "admin", database);
    linkAccount("draft", "operator", "operator", "admin", database);
    const draftTest = {
      actorId: "admin",
      sessionHash: hashSessionToken(admin),
      userId: "operator",
    };
    async function tryDraft(
      key: string,
      options: { duplicateNameId?: boolean; destination?: string } = {},
    ) {
      const request = loginRequest(await start(origin, "browser", draftTest, database));
      const response = signedFixture({
        ...request,
        origin,
        issuer: settings.issuer,
        key,
        subject: "operator",
        ...options,
      });
      return acceptSamlLogin(origin, request.state, "browser", response, database);
    }
    await expect(tryDraft(old.key, { destination: "https://wrong.example.test/" })).rejects.toThrow(
      "SAML response rejected",
    );
    await expect(tryDraft(old.key, { duplicateNameId: true })).rejects.toThrow(
      "SAML response rejected",
    );
    expect(await tryDraft(old.key)).toMatchObject({ kind: "test" });
    activate(draft, "admin", database);
    const overlap = saveDraft(
      { ...settings, certificates: [old.certificate, next.certificate] },
      "admin",
      database,
    );
    expect(await tryDraft(old.key)).toMatchObject({ kind: "test" });
    activate(overlap, "admin", database);
    const liveDuringRollover = loginRequest(await start(origin, "browser", undefined, database));
    expect(
      (
        await acceptSamlLogin(
          origin,
          liveDuringRollover.state,
          "browser",
          signedFixture({
            ...liveDuringRollover,
            origin,
            issuer: settings.issuer,
            key: next.key,
            subject: "operator",
          }),
          database,
        )
      )?.kind,
    ).toBe("session");

    const retirement = saveDraft(
      { ...settings, certificates: [next.certificate] },
      "admin",
      database,
    );
    linkAccount("active", "operator", "changed", "admin", database);
    expect(
      database.prepare("SELECT subject FROM saml_account_links WHERE revision = ?").get(retirement),
    ).toEqual({ subject: "changed" });
    const attempt = loginRequest(await start(origin, "browser", draftTest, database));
    await expect(
      acceptSamlLogin(
        origin,
        attempt.state,
        "browser",
        signedFixture({
          ...attempt,
          origin,
          issuer: settings.issuer,
          key: old.key,
          subject: "changed",
        }),
        database,
      ),
    ).rejects.toThrow("SAML response rejected");
    expect(() => activate(retirement, "admin", database)).toThrow("Test this draft");
    const proof = loginRequest(await start(origin, "browser", draftTest, database));
    expect(
      await acceptSamlLogin(
        origin,
        proof.state,
        "browser",
        signedFixture({
          ...proof,
          origin,
          issuer: settings.issuer,
          key: next.key,
          subject: "changed",
        }),
        database,
      ),
    ).toMatchObject({ kind: "test" });
    activate(retirement, "admin", database);
    database.run(`INSERT INTO app_users (id, username, password_hash, role, created_at, updated_at)
      VALUES ('local', 'local', 'existing-password', 'operator', 'now', 'now')`);
    linkAccount("active", "local", null, "admin", database);
    expect(
      database.prepare("SELECT password_hash FROM app_users WHERE id = 'local'").get(),
    ).toEqual({ password_hash: "existing-password" });
    const stale = loginRequest(await start(origin, "browser", undefined, database));
    disable("admin", database);
    expect(
      await acceptSamlLogin(
        origin,
        stale.state,
        "browser",
        signedFixture({
          ...stale,
          origin,
          issuer: settings.issuer,
          key: next.key,
          subject: "operator",
        }),
        database,
      ),
    ).toBeNull();
    expect(() =>
      saveDraft(
        { ...settings, certificates: [old.certificate + "\nextra material"] },
        "admin",
        database,
      ),
    ).toThrow("public signing certificate");
  } finally {
    if (previous === undefined) delete process.env.ORIGIN;
    else process.env.ORIGIN = previous;
  }
});

test("bounds login attempts independently of browser cookies", () => {
  using database = new Database(":memory:");
  authStore.applySchema(database);
  for (let attempt = 0; attempt < 60; attempt++)
    expect(permitSamlRequest("login", "192.0.2.1", database)).toBe(true);
  expect(permitSamlRequest("login", "192.0.2.1", database)).toBe(false);
  expect(permitSamlRequest("login", "192.0.2.2", database)).toBe(true);
  expect(permitSamlRequest("callback", "192.0.2.1", database)).toBe(true);
});

test("refuses an auth v9 directory instead of opening it with changed SAML tables", () => {
  using database = new Database(":memory:");
  initializeSchema(database, [authStore]);
  database.run("UPDATE app_schema_versions SET version = 9 WHERE domain = 'auth'");
  expect(() => validateSchema(database, [authStore])).toThrow("fresh data directory");
});

test("rejects stale draft and stale account editors and keeps links on same-scope saves", () => {
  const previous = process.env.ORIGIN;
  process.env.ORIGIN = origin;
  using database = new Database(":memory:");
  try {
    seedAccounts(database);
    const revision = saveDraft(testSettings, "admin", database);
    const staleToken = samlSetupToken(database);
    linkAccount("draft", "operator", "initial", "admin", database);
    const snapshot = { setupToken: samlSetupToken(database) };
    expect(() =>
      saveSamlDraft(testSettings, "admin", { setupToken: staleToken }, database),
    ).toThrow("stale_revision");
    expect(() =>
      linkSamlAccount("draft", "operator", "late", "admin", { revision, subject: null }, database),
    ).toThrow("stale_link");
    expect(() =>
      saveSamlDraft({ ...testSettings, issuer: "different" }, "admin", snapshot, database),
    ).toThrow("draft_links_reset");
    const next = saveDraft(testSettings, "admin", database);
    expect(samlLink(database, next, "operator")).toBe("initial");
    expect(samlLink(database, revision, "operator")).toBeNull();
    expect(() =>
      linkSamlAccount(
        "draft",
        "operator",
        "late",
        "admin",
        { revision, subject: "initial" },
        database,
      ),
    ).toThrow("stale_revision");
  } finally {
    if (previous === undefined) delete process.env.ORIGIN;
    else process.env.ORIGIN = previous;
  }
});

test("reports actor-scoped test attempts and keeps links after disable for a tested restore", async () => {
  const previous = process.env.ORIGIN;
  process.env.ORIGIN = origin;
  using database = new Database(":memory:");
  try {
    seedAccounts(database);
    const signer = fixtureSigner();
    const settings = { ...testSettings, certificates: [signer.certificate] };
    const admin = createSession("admin", new Date(), database);
    const emptySetup = samlSetupToken(database);
    const revision = saveDraft(settings, "admin", database);
    linkAccount("draft", "operator", "exact-subject", "admin", database);
    const draft = samlConfiguration("draft", database)!;
    const request = {
      actorId: "admin",
      userId: "operator",
      sessionHash: hashSessionToken(admin),
      revision,
      linksVersion: draft.linksVersion,
    };
    const invalid = await startSamlLogin(origin, "browser", request, database);
    const failed = loginRequest(invalid?.location ?? null);
    expect(readSamlAttempt(invalid!.attemptId!, "admin", database)?.status).toBe("pending");
    expect(readSamlAttempt(invalid!.attemptId!, "operator", database)).toBeNull();
    await expect(
      acceptSamlLogin(origin, failed.state, "browser", "invalid", database),
    ).rejects.toThrow();
    expect(readSamlAttempt(invalid!.attemptId!, "admin", database)?.status).toBe("failed");
    const expiring = await startSamlLogin(origin, "browser", request, database);
    const expiredState = loginRequest(expiring?.location ?? null).state;
    database
      .prepare("UPDATE saml_test_attempts SET expires_at = ? WHERE id = ?")
      .run(Date.now() - 1000, expiring!.attemptId);
    database
      .prepare("UPDATE saml_login_transactions SET expires_at = ? WHERE test_id = ?")
      .run(Date.now() - 1000, expiring!.attemptId);
    await expect(
      acceptSamlLogin(origin, expiredState, "browser", "invalid", database),
    ).rejects.toMatchObject({ attemptId: expiring?.attemptId });
    expect(readSamlAttempt(expiring!.attemptId!, "admin", database)?.status).toBe("expired");

    const beforeTest = samlSetupToken(database);
    const started = await startSamlLogin(origin, "browser", request, database);
    const { state, requestId } = loginRequest(started?.location ?? null);
    const signed = signedFixture({
      origin,
      requestId,
      issuer: settings.issuer,
      key: signer.key,
      subject: "exact-subject",
    });
    expect(await acceptSamlLogin(origin, state, "browser", signed, database)).toEqual({
      kind: "test",
      attemptId: started!.attemptId!,
    });
    expect(readSamlAttempt(started!.attemptId!, "admin", database)).toMatchObject({
      status: "passed",
      username: "operator",
      signerFingerprint: expect.any(String),
    });
    const late = await startSamlLogin(origin, "browser", request, database);
    const lateState = loginRequest(late?.location ?? null).state;
    expect(() => saveSamlDraft(settings, "admin", { setupToken: beforeTest }, database)).toThrow(
      "stale_revision",
    );
    activate(revision, "admin", database);
    expect(readSamlAttempt(started!.attemptId!, "admin", database)?.status).toBe("passed");
    expect(() => saveSamlDraft(settings, "admin", { setupToken: emptySetup }, database)).toThrow(
      "stale_revision",
    );
    await expect(
      acceptSamlLogin(origin, lateState, "wrong-browser", "invalid", database),
    ).resolves.toBeNull();
    await expect(
      acceptSamlLogin(origin, lateState, "browser", "invalid", database),
    ).rejects.toMatchObject({ attemptId: late?.attemptId });
    expect(readSamlAttempt(late!.attemptId!, "admin", database)?.status).toBe("superseded");
    disable("admin", database);
    expect(readSamlSetup("operator", database)).toMatchObject({
      active: null,
      disabled: { revision },
      account: { activeSubject: "exact-subject" },
    });
    expect(await startSamlLogin(origin, "browser", undefined, database)).toBeNull();
    const restored = saveDraft(settings, "admin", database);
    expect(samlLink(database, restored, "operator")).toBe("exact-subject");
    expect(() => activate(restored, "admin", database)).toThrow("Test this draft");
    expect(readSamlAttempt(started!.attemptId!, "admin", database)?.status).toBe("superseded");
    const restoredDraft = samlConfiguration("draft", database)!;
    const restoreTest = await startSamlLogin(
      origin,
      "browser",
      {
        ...request,
        revision: restored,
        linksVersion: restoredDraft.linksVersion,
      },
      database,
    );
    const restoreRequest = loginRequest(restoreTest?.location ?? null);
    expect(
      await acceptSamlLogin(
        origin,
        restoreRequest.state,
        "browser",
        signedFixture({
          ...restoreRequest,
          origin,
          issuer: settings.issuer,
          key: signer.key,
          subject: "exact-subject",
        }),
        database,
      ),
    ).toMatchObject({ kind: "test" });
    activate(restored, "admin", database);
    expect(readSamlSetup("operator", database)).toMatchObject({
      active: { revision: restored },
      disabled: null,
      account: { activeSubject: "exact-subject" },
    });
  } finally {
    if (previous === undefined) delete process.env.ORIGIN;
    else process.env.ORIGIN = previous;
  }
});

test("previews only Redirect signing metadata and rejects document declarations", () => {
  const der = certificate.replace(/-----[^-]+-----|\s/g, "");
  const xml = `<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" entityID="fixture-issuer"><IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol"><KeyDescriptor use="signing"><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${der}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></KeyDescriptor><SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://provider.example.test/post"/><SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${redirectUrl}"/></IDPSSODescriptor></EntityDescriptor>`;
  expect(previewSamlMetadata(xml)).toMatchObject([
    { issuer: "fixture-issuer", redirectUrl, certificates: [expect.any(String)] },
  ]);
  expect(() => previewSamlMetadata(`<!DOCTYPE example>${xml}`)).toThrow("Unsupported");
});
