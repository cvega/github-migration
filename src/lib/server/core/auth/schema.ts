import type { DomainStore, DurableTableContract } from "$lib/server/core/db";

export const AUTH_DURABLE_TABLES = [
  {
    name: "app_users",
    purpose: "Dashboard user identities and credentials",
    notes: "Usernames are unique case-insensitively; passwords are stored as Argon2id hashes",
  },
  {
    name: "app_sessions",
    purpose: "Revocable dashboard sessions",
    notes: "Stores SHA-256 token digests, never raw cookie values",
  },
  {
    name: "auth_login_attempts",
    purpose: "Persistent sign-in throttling",
    notes: "Counts pending and failed sign-in attempts by username and client address",
  },
  {
    name: "audit_events",
    purpose: "Authentication and operator action attribution",
    notes: "Stores actors and resources without credentials or session tokens",
  },
  {
    name: "self_service_routes",
    purpose: "Exact source-to-destination routes available for delegation",
    notes: "Identities include the source provider and instance, not an ephemeral profile run",
  },
  {
    name: "self_service_grants",
    purpose: "Named operator assignments",
    notes: "Grants inventory access with a separate migration permission",
  },
  {
    name: "target_people_who_left",
    purpose: "Mapping choice for people who left",
    notes: "Scoped to one GHES target connection and API instance. An absent row means unset.",
  },
  {
    name: "target_visibility",
    purpose: "Allowed and preselected repository visibility",
    notes: "Scoped to one target connection and API instance",
  },
  {
    name: "target_organizations",
    purpose: "Administrator-listed migration destinations",
    notes:
      "Organization logins belong to one target connection and API instance; listing grants no access",
  },
  {
    name: "saml_configurations",
    purpose: "Draft and active SAML trust",
    notes: "Exact tested revisions",
  },
  {
    name: "saml_account_links",
    purpose: "Administrator-linked SAML identities",
    notes: "Exact issuer, subject selector and subject matching",
  },
  {
    name: "saml_login_transactions",
    purpose: "Single-use SAML request correlation",
    notes: "Stores browser and RelayState digests",
  },
  {
    name: "saml_assertion_replays",
    purpose: "SAML assertion replay prevention",
    notes: "Stores assertion identifier digests until expiry",
  },
  {
    name: "saml_request_limits",
    purpose: "Bounds anonymous SAML requests",
    notes: "Expiring counters keyed by address digest",
  },
  {
    name: "saml_test_attempts",
    purpose: "Administrator-visible SAML draft test results",
    notes: "Bounded, actor-scoped outcomes with no assertion data",
  },
] as const satisfies readonly DurableTableContract[];

const AUTH_DDL = `
  CREATE TABLE IF NOT EXISTS app_users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL COLLATE NOCASE UNIQUE,
    display_name TEXT,
    password_hash TEXT,
    is_recovery INTEGER NOT NULL DEFAULT 0 CHECK (is_recovery IN (0, 1)),
    role TEXT NOT NULL CHECK (role IN ('admin', 'operator')),
    is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
    must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_login_at TEXT
  );

  CREATE TABLE IF NOT EXISTS app_sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    method TEXT NOT NULL DEFAULT 'password' CHECK (method IN ('password', 'saml'))
  );

  CREATE INDEX IF NOT EXISTS idx_app_sessions_user ON app_sessions(user_id, revoked_at);
  CREATE INDEX IF NOT EXISTS idx_app_sessions_expiry ON app_sessions(expires_at);

  CREATE TABLE IF NOT EXISTS saml_configurations (
    slot TEXT PRIMARY KEY CHECK (slot IN ('draft', 'active', 'disabled')),
    revision TEXT NOT NULL,
    origin TEXT NOT NULL,
    settings TEXT NOT NULL,
    tested_signer TEXT,
    tested_at TEXT,
    links_version INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS saml_account_links (
    user_id TEXT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
    revision TEXT NOT NULL,
    subject TEXT NOT NULL,
    PRIMARY KEY (user_id, revision),
    UNIQUE (revision, subject)
  );
  CREATE TABLE IF NOT EXISTS saml_login_transactions (
    state_hash TEXT PRIMARY KEY,
    browser_hash TEXT NOT NULL,
    address_hash TEXT NOT NULL,
    request_id TEXT NOT NULL UNIQUE,
    request_value TEXT NOT NULL,
    revision TEXT NOT NULL,
    test_id TEXT,
    links_version INTEGER NOT NULL,
    test_actor_id TEXT REFERENCES app_users(id) ON DELETE CASCADE,
    test_session_hash TEXT,
    test_signer TEXT,
    test_user_id TEXT REFERENCES app_users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS saml_test_attempts (
    id TEXT PRIMARY KEY,
    state_hash TEXT NOT NULL UNIQUE,
    browser_hash TEXT NOT NULL,
    actor_id TEXT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
    username TEXT NOT NULL,
    revision TEXT NOT NULL,
    links_version INTEGER NOT NULL,
    signer_fingerprint TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'passed', 'failed')),
    expires_at INTEGER NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_saml_test_expiry ON saml_test_attempts(expires_at);

  CREATE TABLE IF NOT EXISTS saml_request_limits (
    bucket TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL,
    hits INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_saml_transactions_address ON saml_login_transactions(address_hash);
  CREATE INDEX IF NOT EXISTS idx_saml_transactions_expiry ON saml_login_transactions(expires_at);
  CREATE INDEX IF NOT EXISTS idx_saml_limits_expiry ON saml_request_limits(expires_at);
  CREATE TABLE IF NOT EXISTS saml_assertion_replays (
    assertion_hash TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_saml_replay_expiry ON saml_assertion_replays(expires_at);

  CREATE TABLE IF NOT EXISTS auth_login_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL COLLATE NOCASE,
    ip_address TEXT NOT NULL,
    attempted_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_auth_attempts_user_ip
    ON auth_login_attempts(username, ip_address, attempted_at);
  CREATE INDEX IF NOT EXISTS idx_auth_attempts_ip
    ON auth_login_attempts(ip_address, attempted_at);

  CREATE TABLE IF NOT EXISTS audit_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_user_id TEXT REFERENCES app_users(id) ON DELETE SET NULL,
    action TEXT NOT NULL,
    resource_type TEXT,
    resource_id TEXT,
    target_user_id TEXT REFERENCES app_users(id) ON DELETE SET NULL,
    ip_address TEXT,
    metadata TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_audit_events_created ON audit_events(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_audit_events_actor ON audit_events(actor_user_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_audit_events_resource
    ON audit_events(resource_type, resource_id, created_at DESC);

  CREATE TABLE IF NOT EXISTS target_people_who_left (
    target_profile_id TEXT NOT NULL,
    target_api_url TEXT NOT NULL,
    policy TEXT NOT NULL CHECK (policy IN ('suspended', 'ghost')),
    PRIMARY KEY (target_profile_id, target_api_url)
  );
  CREATE TABLE IF NOT EXISTS target_visibility (
    target_profile_id TEXT NOT NULL,
    target_api_url TEXT NOT NULL,
    allowed TEXT NOT NULL,
    preselected TEXT NOT NULL,
    PRIMARY KEY (target_profile_id,target_api_url)
  );
  CREATE TABLE IF NOT EXISTS target_organizations (
    target_profile_id TEXT NOT NULL,
    target_api_url TEXT NOT NULL,
    organization TEXT NOT NULL COLLATE NOCASE,
    PRIMARY KEY (target_profile_id, target_api_url, organization)
  );
  CREATE TABLE IF NOT EXISTS self_service_routes (
    id INTEGER PRIMARY KEY,
    source_provider TEXT NOT NULL CHECK (source_provider IN ('github', 'gitlab', 'bitbucket-server')),
    source_api_url TEXT NOT NULL,
    namespace TEXT NOT NULL,
    target_profile_id TEXT NOT NULL,
    target_api_url TEXT NOT NULL,
    target_org TEXT NOT NULL,
    UNIQUE (source_provider, source_api_url, namespace, target_profile_id, target_api_url, target_org)
  );
  CREATE TABLE IF NOT EXISTS self_service_grants (
    id TEXT PRIMARY KEY,
    route_id INTEGER NOT NULL REFERENCES self_service_routes(id),
    user_id TEXT NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
    can_migrate INTEGER NOT NULL CHECK (can_migrate IN (0, 1)),
    UNIQUE (user_id, route_id)
  );
  CREATE INDEX IF NOT EXISTS idx_self_service_grants_route ON self_service_grants(route_id);
`;

export const authStore: DomainStore = {
  domain: "auth",
  version: 10,
  tables: AUTH_DURABLE_TABLES,
  applySchema(db) {
    db.transaction(() => db.run(AUTH_DDL)).immediate();
  },
};
