# Cloud provider fixtures

[`record-cloud-fixtures.ts`](../record-cloud-fixtures.ts) records read-only
GitLab.com and Bitbucket Cloud responses as sanitized replay fixtures. It is
opt-in. It contacts a service only when it receives `--authorized` and the
provider credentials are exported. Tests and `bun run verify` never run it
against a live service. Use it only for an account and scope you are
authorized to read.

The two `*.synthetic.json` files here are synthetic. They are invented
responses from [`synthetic-sources.ts`](synthetic-sources.ts), passed through
the recorder with a fake transport. They were not recorded from GitLab.com or
Bitbucket Cloud, and they verify no migration route. Every fixture states
`"routeVerification": "none"`. No route or test depends on a recording.

```sh
bunx --bun svelte-kit sync
bun test --no-env-file scripts/providers/cloud-fixtures
```

## Recording rules

- [`policy.ts`](policy.ts) allowlists the endpoints, query parameters,
  response headers and response fields. Everything else is dropped before
  anything is written to disk.
- IDs become sequential numbers. Names, paths and cursors become aliases such
  as `project-path-1`. UUIDs become synthetic UUIDs. Only the branch names
  `main`, `master`, `develop` and `trunk` are kept.
- Path parameters must match a per-provider pattern that rejects `.` and `..`
  segments, empty segments and percent-encoded characters. A credential is
  attached only after the request URL is confirmed as the exact canonical URL
  for the planned endpoint and scope.
- Requests use `GET` and `redirect: "manual"`. The recorder refuses any 3xx
  response, followed redirect, response from another origin, or pagination
  link outside the provider origin and endpoint. It follows `next` links only
  within the same endpoint and scope, and only when the link has allowlisted
  query parameters. It follows at most ten pages.
- `content-type` is kept only when it is `application/json`, without
  parameters. Other media types, including vendor subtypes, are dropped.
- Error responses keep their status. Their bodies are discarded unread.
- Before serializing a fixture, the recorder fails if it finds a credential,
  an account email, or a recorded name, path or UUID.
- Fixtures are written with mode `0600`. Existing files are kept unless you
  pass `--force`.
- Command output and errors contain only endpoint keys, sanitized paths and
  statuses. They never include URLs, headers or bodies.

## Assumptions from the provider documentation

These assumptions come from the official documentation and are untested
against the live services:

- GitLab.com serves REST API v4 at `https://gitlab.com/api/v4`. A group or
  project can be addressed by numeric ID or URL-encoded full path. See the
  [REST API](https://docs.gitlab.com/api/rest/),
  [groups](https://docs.gitlab.com/api/groups/),
  [projects](https://docs.gitlab.com/api/projects/),
  [branches](https://docs.gitlab.com/api/branches/) and
  [protected branches](https://docs.gitlab.com/api/protected_branches/)
  documentation.
- GitLab offset pagination returns `x-page`, `x-per-page`, `x-next-page`,
  `x-prev-page` and a `Link` header. For more than 10,000 records, GitLab
  omits `x-total`, `x-total-pages` and `rel="last"`. GitLab.com may also omit
  some pagination headers. The recorder keeps only the headers that are
  present and never adds missing ones.
- Bitbucket Cloud serves API 2.0 at `https://api.bitbucket.org/2.0`. It
  accepts an API token with HTTP Basic authentication using the account
  email. See the [REST API introduction](https://developer.atlassian.com/cloud/bitbucket/rest/intro/)
  and the [repositories](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-repositories/)
  and [refs](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-refs/)
  documentation.
- Bitbucket Cloud paginated responses contain `values`, `pagelen` and an
  optional `next`, `previous`, `page` and `size`. Treat `next` as opaque.
  `pagelen` is 10–100, and some endpoints use a different default.
- The access-level values, enums and field names in `policy.ts` match the
  documented response schemas. The recorder drops values with unexpected types
  or enum values instead of guessing.
