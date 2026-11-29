# Bitbucket Cloud synthetic fixtures

- The REST fixture models an exact workspace/repository response and opaque pagination on the same pull-request collection. The exporter requests every documented state. Missing required fields, duplicate PRs, unavailable commits and cross-repository PRs fail the export. [Repositories](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-repositories/) and [pull requests](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/)
- REST Basic authentication uses the Atlassian email. Git HTTPS uses the static API-token username. The token needs repository and pull-request read scopes. [Using API tokens](https://support.atlassian.com/bitbucket-cloud/docs/using-api-tokens/)
- A combined archive uses schema 1.0.1, numbered JSON manifests and a bare repository under the tarball root. Both GHEC archive arguments reference the uploaded artifact. This is an interoperability assumption based on the [upstream exporter](https://github.com/katiem0/gh-bbc-exporter/blob/d5e73b6656a310a1585a332e2965d5082ccb8525/docs/Import-with-gei.md).
- The fixture checks commits, refs, repository metadata, same-repository PRs and author relationships. The PR update time approximates close/merge time. Comments, reviews, issues, wiki, LFS payloads, settings and permissions are outside this archive contract. No live destination or captured provider response was used.

The GHES contract runs the shared builder against synthetic REST and Git inputs,
reads the resulting tarball at the SSH upload boundary, and checks repository
renaming, the saved appliance GUID, queue serialization, and refusal to restart
after an uncertain import. Appliance replies are synthetic. Acceptance of this
combined archive by a real version of ghe-migrator remains an assumption.
