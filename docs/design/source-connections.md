# Source Connections Across Provider Editions

Status: **proposal**, except where a section is marked *Existing*. Nothing in this
document changes runtime behavior, and it authorizes no live operation against
any provider. Companion document: the migration route matrix (Beads
`nj1.1`). This design says how a source is *connected*; the matrix says which
source-to-target routes are *supported*. Route implementation issues are filed
only after both have merged.

## Goal

Keep one adapter per provider and describe every edition of that provider as
data on the adapter, rather than adding a provider per edition. Editions
differ in base URL shape, authentication, API surface and feature
availability; they must not fork identity, grant, queue or recovery logic.

| Provider adapter | Cloud edition | Self-hosted edition |
|---|---|---|
| `github` | GitHub.com, GHE.com (data residency) | GitHub Enterprise Server |
| `gitlab` | GitLab.com | GitLab Self-Managed |
| `bitbucket-server` | none supported (Bitbucket Cloud is proposed, below) | Bitbucket Data Center / Server |

## Existing behavior

Verified against the code at the commit this document was written from.

- `src/lib/source-provider.ts` is the client-safe registry (#190). It owns
  capabilities, presentation, identity syntax, `publicApiUrl`,
  `scopeIncludesDescendants`, the GHES route status, and edition inference
  from a URL (`githubPlatform`, `isCloudSourceUrl`).
- `src/lib/server/application/adapters/source-providers.ts` is the server half:
  `sourceAuthSettings`, `serverAuthAvailable`, `grantSourceApiUrl`,
  `resolveSourceApiUrl`, `configuredSourceUrlError`, `ghecArchive` and
  `ghesConfigIssues`. Credentials stay in the provider config modules.
- There is **one configured server connection per provider**, read from
  environment settings (`GH_SOURCE_*`, `GITLAB_SOURCE_*`, `BITBUCKET_SERVER_*`).
  Only GitHub accepts request-scoped source credentials
  (`requestSourceCredentials`), gated by `GH_ALLOW_CREDENTIAL_OVERRIDE`.
- Edition is *inferred*, not stored. GitHub: `api.github.com`, `github.com`,
  `ghe.com` and `*.ghe.com` are cloud, everything else is GHES. GitLab and
  Bitbucket: `isCloudSourceUrl` is always false, so the form labels both as
  self-hosted. There is no GitLab.com or Bitbucket Cloud branch beyond the
  "Enterprise group (required on GitLab.com)" field label.
- Durable state records `source_provider` and `source_api_url` per migration,
  grant route and profile report, never a connection identifier.

## Current provider contracts

### URLs

| Provider / edition | Configured value | Normalized API URL (existing) | Source |
|---|---|---|---|
| GitHub.com | blank or `https://api.github.com` | `https://api.github.com` | [GitHub REST API](https://docs.github.com/en/rest/using-the-rest-api/getting-started-with-the-rest-api) |
| GHE.com | `https://api.SUBDOMAIN.ghe.com` | no `/api/v3` suffix | [GHEC REST API](https://docs.github.com/en/enterprise-cloud@latest/rest/using-the-rest-api/getting-started-with-the-rest-api) |
| GHES | `https://HOST/api/v3` | `normalizeGitHubApiUrl` | [GHES REST API](https://docs.github.com/en/enterprise-server@3.19/rest/using-the-rest-api/getting-started-with-the-rest-api) |
| GitLab (both editions) | base or API URL | `…/api/v4` appended when missing | none needed beyond the code |
| Bitbucket DC | base or API URL | `…/rest/api/1.0` appended when missing | none needed beyond the code |

GitLab and Bitbucket URLs must be HTTPS and free of credentials, query and
fragment (`parseSourceApiUrl`). Bitbucket alone may use plain HTTP, only when
`BITBUCKET_SERVER_ALLOW_INSECURE_HTTP` is set and only at the exact configured
URL (`assertMigrationSourceApiUrl`).

### Authentication

| Provider | Existing mechanism | Where it lives |
|---|---|---|
| GitHub | PAT, or GitHub App (app ID, private key, installation ID) with refreshing installation tokens. Resolution order: request PAT, request App, env App, env PAT. | `core/auth.ts` `resolveAuth` |
| GitLab | Personal access token, `PRIVATE-TOKEN` header. A username is also configured for the exporter. | `source/gitlab/client.ts` |
| Bitbucket DC | HTTP Basic with a username and password or token. | `source/bitbucket/client.ts` |

External facts the design depends on:

- GitHub Enterprise Importer sources into GHEC include GitHub.com, GHES 3.4.1+,
  Bitbucket Server and Data Center 5.14+, and GitLab (GitLab.com or
  self-managed); GHE.com is a source only toward a different GHE.com
  enterprise. See [About GitHub Enterprise Importer](https://docs.github.com/en/migrations/using-github-enterprise-importer/understanding-github-enterprise-importer/about-github-enterprise-importer).
- Bitbucket Data Center personal tokens work with Basic or Bearer
  authentication; project and repository tokens work with Bearer only, and
  repository permission cannot be lower than project permission. See
  [HTTP access tokens](https://confluence.atlassian.com/bitbucketserver/personal-access-tokens-939515499.html).
- GitLab documents `read_api` (read access to the API for the token's scope)
  and `api` (full read and write). See [Access token scopes](https://docs.gitlab.com/security/tokens/access_token_scopes/).
  The scope each project export endpoint needs is **not confirmed** by the
  sources consulted; see [Open questions](#open-questions).
- Bitbucket Cloud authenticates API tokens with Basic auth (Atlassian email
  plus token), requires scopes, and caps token lifetime at one year. Atlassian
  announced that app passwords can no longer be created and would be disabled
  on 2026-06-09; a later article describes brownouts until 2026-07-28. Treat
  app passwords as unusable. See the
  [Bitbucket Cloud REST API](https://developer.atlassian.com/cloud/bitbucket/rest/),
  [app-password notice](https://support.atlassian.com/bitbucket-cloud/docs/revoke-an-app-password/)
  and [Atlassian community thread](https://community.developer.atlassian.com/t/api-tokens-at-account-level-not-working/94071)
  (community, not normative).

## Proposal: edition as data on the adapter

Add to each client-safe adapter an `editions` list. An edition is a pure
descriptor; it never holds a secret.

```ts
interface SourceEdition {
  id: "github-com" | "ghe-com" | "ghes" | "gitlab-com" | "gitlab-self-managed"
    | "bitbucket-dc" | "bitbucket-cloud";
  hosting: "cloud" | "self-hosted";
  /** Unsupported or paused editions stay listed but never dispatch. */
  support: { status: "supported" } | { status: "unsupported" | "paused"; reason: string };
  matchesApiUrl(url: URL): boolean;
  normalizeApiUrl(raw: string): string;
  authMethods: readonly ("pat" | "github-app" | "basic" | "bearer-token")[];
  /** Provider-specific minimum server version, when the provider publishes one. */
  minimumVersion: string | null;
}
```

Rules:

1. `isCloudSourceUrl`, `githubPlatform` and `sourcePlatform` become thin
   readers of the matching edition, so the GitLab form can finally label
   GitLab.com as cloud without a second code path.
2. Edition selection is by URL match only and happens at configuration and
   admission time. A URL that matches no supported edition is rejected with a
   value-free message, never silently treated as self-hosted.
3. *Existing:* capabilities are per provider, and `getMigrationExecutor` combines
   them with the target's GHES route status. *Proposal:* an edition may only
   narrow what its provider adapter allows, so an operation is available when
   the adapter capability, the edition `support` and the route status from the
   matrix all permit it. A capability an edition lacks makes the operation
   unavailable; it never turns missing provider data into a measured zero
   (observations stay exact, lower-bound or unavailable).
4. No edition adds a `SourceProvider` value. `SOURCE_PROVIDERS`, durable
   `source_provider` values and the `provider-rules` gate are unchanged.
5. Provider adapters never import each other; shared edition types live in
   the client-safe registry.

### Per-provider edition notes

**GitHub.** The existing platform inference becomes the `github-com`, `ghe-com`
and `ghes` editions. GHE.com is a distinct edition because its API host has no
`/api/v3` suffix and the importer supports it only as a source for a different
GHE.com enterprise, which the route matrix must state.

**GitLab.** Split `gitlab-com` from `gitlab-self-managed`. Today the only
GitLab.com-specific behavior is the whole-enterprise profile field, labeled
"Enterprise group (required on GitLab.com)" while the form does not enforce it
(`enterpriseField.required` is false); the label is guidance, not validation.
Whether GitLab.com should enforce it is a proposal for the edition slice, not
existing behavior. Capability
differences such as Premium-only endpoints already degrade to
`not-reported` in profiling; editions do not replace that per-request
classification.

**Bitbucket Cloud workspace identity decision.** Keep the existing
`bitbucket-server` durable provider ID. A workspace slug occupies the
namespace slot and the repository slug occupies the second path segment.
Bind discovery to the canonical API URL `https://api.bitbucket.org/2.0`
and one explicitly admitted workspace. Compare the complete workspace slug.
A rename requires a new grant. Never reuse a Data Center project-key grant
or its credentials for Cloud, even when the namespace strings match.
Cloud slug validation belongs to the edition, since the current adapter's
project-key validator and project web URLs are specific to Data Center.

Use a dedicated server-side Atlassian email and scoped API token for
read-only workspace discovery. Treat token expiry as an authentication
failure requiring operator rotation. Send credentials only to the canonical
HTTPS API origin. Follow the API's opaque next link within the admitted
repository-list endpoint, reject redirects and repeated links, and bound
pages and items. A failed page cannot establish an exact repository count.
Validate each returned repository against the admitted workspace before
exposing it. Keep Cloud discovery independent of migration admission and
both Data Center archive executors. Both Cloud target routes remain unsupported.

The server-side request builder implements local workspace, credential-expiry,
origin, redirect, cycle and page-count guards. It accepts an operator-supplied
expiry in Unix milliseconds and prepares requests without sending them.
Discovery transport and response parsing await provider recordings.

Offline verification requires sanitized provider recordings of the workspace
repository list, continuation and terminal pages, and authentication failure.
Preserve response status, pagination and workspace/repository relationships
while removing authorization headers, tokens and identifying customer data.
The checked-in Data Center fixtures exercise a different API and cannot
establish this Cloud contract.

## Exact grants

*Existing:* a grant is `(sourceProvider, sourceApiUrl, namespace,
targetProfileId, targetOrg, canMigrate)`. A mapping is offered only when the
stored `sourceApiUrl` equals the configured connection URL, the namespace is
valid for the provider, the profile credential scope admits it, and the target
supports the route. Migration permission additionally requires the server
credential scope (`GITLAB_SOURCE_NAMESPACE`, `BITBUCKET_SERVER_PROJECT_KEYS`,
GitHub source orgs). Authorization is re-evaluated at dispatch and recovery;
view access never implies migration permission.

*Proposal:* make the edition part of grant identity only through the URL that
already identifies it. No new grant column is needed, and any DDL would bump
that domain's store version per the pre-1.0 policy. The design requirement is
negative: editing the connection URL to a different edition must orphan
existing grants (as today's URL equality check already does), not rebind them.
GitLab keeps `scopeIncludesDescendants`; GitHub and Bitbucket remain exact.

## Secret handling

*Existing, to be preserved:* server credentials are read once through the typed
config module and never leave the provider modules. Request-scoped GitHub
credentials are never persisted. Tokens, private keys, signed URLs and raw
provider errors do not appear in options, events, page data, fixtures or logs.
Source TLS verification can be bypassed only for GitHub, per allowlisted URL.

*Proposal constraints:*

- Edition descriptors carry no credential, only `authMethods` names.
- Edition mismatch messages name the setting and the expected shape, never the
  value of a secret or a URL with embedded userinfo (already rejected).
- A future per-connection credential store is **out of scope** here; if one is
  ever proposed it needs its own design and sensitive-path review.
- Bitbucket Cloud API tokens expire within a year, so any support must surface
  expiry as an authentication failure with a rotate-the-token instruction,
  not a retry loop.

## Recovery

*Existing:* a timeout or lost response does not prove a remote write failed;
checkpoints and `reconciliation_required` are kept. A saved GHEC import ID
resumes monitoring, not submission. Restart uses the admitted source host and
saved nonsecret options. Request-scoped credentials do not survive a restart,
so GitHub App credentials are preferred for crash-recoverable work. GitLab to
GHES, once paused, now uses the shared GHES import checkpoints.

*Proposal:* editions add no recovery state, checkpoint or write path.
Recovery revalidates the stored `sourceApiUrl` against the current edition
`support` and route status, using the same classification as an unsupported
edition (see [Architecture](../architecture.md#concurrency-and-recovery)):

- A job provably unstarted (queued, with no remote write attempted and no
  checkpoint) may fail terminally with a value-free reason, before any
  credential is read.
- A job with a saved checkpoint, a saved GHEC import ID, a native export ID,
  or any write whose outcome is unknown is not failed. It keeps its
  checkpoints and enters or stays in `reconciliation_required`, so an operator
  inspects source and target first. A saved GHEC import ID resumes monitoring,
  never submission.
- An edition or route becoming `unsupported` or `paused` never causes
  automatic resubmission, and never discards a checkpoint. Whether
  already-started work may still be monitored or reconciled while its route is
  paused is a decision for the implementation issue; the default is to
  preserve the checkpoint and require operator review.

## Paused and unsupported paths

| Path | Status |
|---|---|
| GitLab to GHES | Supported for both editions; synthetic contract tests only (see the [route matrix](../route-matrix.md)) |
| Bitbucket Cloud (any target) | Unsupported for both targets |
| GHE.com as a source | Proposed edition; route support decided by the route matrix |
| GitLab.com as a distinct edition | Proposed edition; GitLab to GHEC behavior unchanged |

## Implementation slices (to be filed after both documents merge)

1. Introduce `SourceEdition` on the client-safe registry and re-derive the
   existing inference functions from it, with no behavior change.
2. Add GitLab.com and GHE.com editions and their form labels.
3. Edition-aware admission and recovery revalidation.
4. Bitbucket Cloud: separate design first.

Each slice needs behavior tests that fail on `main`, `bun run verify
boundaries` and `provider-rules`, and `bun run docs:sync` if support-matrix
metadata changes.

## Open questions

- Which GitLab token scope do project export schedule, status and download
  require? The sources consulted did not say. Resolve against the
  [project import and export API](https://docs.gitlab.com/api/project_import_export/)
  and a disposable instance before documenting minimum scopes.
- Whether GHE.com accepts a `/api/v3` suffix. The GitHub docs consulted show
  the `api.SUBDOMAIN.ghe.com` form only.
- Minimum supported GitLab and GHES versions for the dashboard (the importer
  states GHES 3.4.1+ and Bitbucket 5.14+ as importer limits, not dashboard
  limits).

### Maintained-version qualification

Importer minimums are floors, not support statements. A self-hosted edition
should be qualified against versions its vendor still maintains, checked at
the time a slice is built because these lists change:

- GHES: GitHub supports the four most recent feature releases; a release
  stops being supported when discontinued. See
  [GHES releases](https://docs.github.com/en/enterprise-server@3.22/admin/all-releases).
- GitLab: bug fixes go to the current stable release and security fixes to the
  previous two monthly releases as well. See
  [GitLab release and maintenance policy](https://docs.gitlab.com/policy/maintenance/).
- Bitbucket Data Center: Atlassian publishes per-version end-of-support
  dates; the pages consulted disagreed on the latest version, so verify
  against the live
  [Atlassian End of Support Policy](https://confluence.atlassian.com/support/atlassian-support-end-of-life-policy-201851003.html)
  and [Bitbucket end of support announcements](https://confluence.atlassian.com/bitbucketserver/end-of-support-announcements-776640855.html).

`minimumVersion` on an edition is therefore a tested floor recorded with the
evidence used, not a claim that every maintained release was exercised.
