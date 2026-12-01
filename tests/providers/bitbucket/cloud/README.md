# Bitbucket Cloud synthetic fixtures

**Archive scope.** The REST fixture pages one repository's pull requests in
every documented state. The archive (schema 1.0.1, following the
[upstream exporter](https://github.com/katiem0/gh-bbc-exporter/blob/d5e73b6656a310a1585a332e2965d5082ccb8525/docs/Import-with-gei.md))
holds commits, refs, repository metadata, same-repository pull requests and
authors; comments, reviews, issues, wiki, LFS, settings and permissions are
out of scope. REST uses the Atlassian email and Git uses the API-token username
([API tokens](https://support.atlassian.com/bitbucket-cloud/docs/using-api-tokens/)).

**Target acceptance.** GHEC and GHES contracts check the archive at the upload
boundary, with renaming, saved GUID and no restart after an uncertain import.
Provider and appliance replies are synthetic, so acceptance by GHEC or
`ghe-migrator` is unverified.
