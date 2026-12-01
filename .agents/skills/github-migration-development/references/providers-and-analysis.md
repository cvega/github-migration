# Providers and repository analysis

Follow the [provider contracts](../../../../docs/provider-contracts.md). Provider clients own authentication, pagination and parsing. Compose them through application adapters and domain ports. Route support requires consistent provider/target contracts, capabilities, admission, executor registration, recovery, tests and generated documentation.

## Inventory

Retain provider, endpoint, scope and collection time. Preserve exact observations, lower bounds with limiting reasons, and unavailable observations with failure reasons. Keep the 10,000-project envelope, namespace restrictions, bounded concurrency and request budgets. Count actual pages and requests. Validate responses before persistence and reject cross-provider payloads. Use the shared readiness catalog for limitations and remediation.

## Archive transports

- GitLab native GHEC exports use encoded project paths, bounded archive downloads and an acknowledged export checkpoint. Keep tokens scoped to the configured destination.
- Bitbucket Server/Data Center discovery checks the server version and configured project scope. Handle pagination without totals and require opt-in for insecure HTTP. For GHEC, retrieve the native export from shared home via pinned SFTP. For GHES, the external read-only bbs-exporter rejects source locking.
- Bitbucket Cloud builds the archive in-process for both targets, without locking the source. GHEC uploads the archive for import. GHES uses the local archive with the shared target SSH import phases. Preserve per-attempt archive ownership, path and hash checks, exporter confinement, host-key pins and independent source/target credentials.

## Analysis

The separate Bun analyzer shares SQLite with the dashboard and uses its own temporary workspace. Preserve atomic claims, lease renewal and ownership, attempt identity, immutable results and terminal rollups. Test expired-lease reclaim, late completion, cancellation, retry and result retention.

For profile-backed batches, validate the completed profile, source identity and selected repository membership. Completed GitHub profiles support analysis. Any selected repository with warnings or blockers needs a successful analysis job. An incomplete readiness scan also requires success unless the repository is known to be empty. GitLab and Bitbucket use membership checks without the analysis gate. Trace `src/lib/server/profile/selection.ts` and `src/lib/profile/repository-analysis.ts` when changing admission.
