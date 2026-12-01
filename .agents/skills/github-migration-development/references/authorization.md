# Authorization, credentials and operator views

Trace the request handler, core auth, credential scope and the affected application self-service module. Resolve identity through request locals. Use the shared Bun Argon2id policy and persist session-token digests. Preserve revocation, expiration, disabled accounts, forced password changes, role and final-administrator invariants. Audit successful operator mutations without credentials.

An operator grant pairs (provider, source API instance, namespace) with (target profile, target API instance, organization). Reconstruct the route from the selected grant and repository server-side. Verify migration permission, job ownership, current grant, configured instances and repository eligibility at admission, dispatch, restart and recovery. Treat an unset dispatch policy as lacking authorization.

Restrict operator routes by resolved route ID, including page-data requests. Preserve cross-origin mutation protection, private/no-store responses and unauthenticated layout redaction. Use `self-service/visible-jobs.ts` and `visible-events.ts` for operator data.

Resolve source and target credentials independently within configured scope. Request overrides depend on configuration. Persist only admitted identity and approved nonsecret options. Sanitize exceptions before logging or returning them, including GraphQL variables, headers and signed URLs.

Exercise unauthenticated, administrator, allowed and view-only operators, crossed grants, another owner's job, revoked grants and changed instance before dispatch. Check page data, events, downloads and persisted data with synthetic redaction markers. Use request-handler, self-service and route tests plus the scoped-dashboard browser suite for browser changes.
