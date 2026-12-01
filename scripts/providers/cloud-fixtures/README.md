# Cloud provider fixtures

[`record-cloud-fixtures.ts`](../record-cloud-fixtures.ts) records read-only
GitLab.com and Bitbucket Cloud responses as sanitized replay fixtures. It runs
only with `--authorized` and exported provider credentials, for an account you
may read; tests and `bun run verify` never contact a live service. The two
`*.synthetic.json` files are invented by
[`synthetic-sources.ts`](synthetic-sources.ts) and passed through the recorder
with a fake transport. They are not recordings, every fixture states
`"routeVerification": "none"`, and no route depends on one.

- **Safe output.** [`policy.ts`](policy.ts) allowlists endpoints, query
  parameters, headers and fields; everything else is dropped. IDs, names,
  paths, cursors and UUIDs are aliased, and serialization fails if a
  credential, account email or recorded value remains. Requests are `GET` with
  `redirect: "manual"`; redirects and other origins are refused, error bodies
  are discarded, and command output names only endpoint keys, sanitized paths
  and statuses. Files are written `0600` and kept unless `--force` is passed.
- **Pagination.** Each request records one page by default; `--pages <1-10>`
  follows `next` links within the same endpoint and scope only. GitLab may
  omit `x-total`, `x-total-pages` and `rel="last"`, and Bitbucket's `next` is
  opaque, so the recorder keeps the headers present and never adds any.
- **Untested assumptions** from the [GitLab REST](https://docs.gitlab.com/api/rest/)
  and [Bitbucket Cloud REST](https://developer.atlassian.com/cloud/bitbucket/rest/intro/)
  documentation: base URLs, Bitbucket Basic auth with the account email, and the
  field and enum shapes in `policy.ts`. Unexpected types or values are dropped.

```sh
bunx --bun svelte-kit sync
bun test --no-env-file scripts/providers/cloud-fixtures
```
