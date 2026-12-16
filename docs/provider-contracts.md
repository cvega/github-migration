# Provider contracts

Source adapters inventory the configured namespace and collect the observations
used by Profile and Mappings. The [route matrix](route-matrix.md) identifies
the executor and evidence for each source and destination.

## Inventory and scope

GitLab and Bitbucket inventory pages are bounded to 10,000 projects. A project
carries a provider ID, repository path, visibility and the measurements the
source supplied. Interpret each number with its scope and quality.

| Observation | Meaning |
|---|---|
| Exact | Collection completed for the stated scope. An exact zero can describe an empty visible list. |
| Lower bound | At least this many were observed. Permissions, missing contributions or request limits left the total open. |
| Unavailable | The collector could not measure this value. The reason identifies missing, forbidden or unsupported evidence. |

Project size totals can be lower bounds even when project discovery completed.
A measurement of visible members describes the caller's view. A grant on the
target is a separate administrator decision.

Private observations of people and teams are stored separately from the public
inventory. Mapping drafts select reports for the configured source instance
and check repository scope against the destination. A partial identity list
can supply candidates while leaving completeness open.
[Mapping draft implementation](../src/lib/server/application/identity-mappings/profile-draft.ts)

## GitLab

The server-configured token lists visible projects under the selected group,
including subgroups and excluding shared projects. The group listing requests
statistics. When absent, the client requests project statistics with up to four
detail requests in flight. Missing details leave the project in inventory.
Optional statistics calls have a 10,000-attempt ceiling and profile runs also
apply the shared profile budget. Required listing pages can still finish.
[Inventory implementation](../src/lib/server/source/gitlab/inventory.ts)

The profile budget counts attempts, including pages and retries, across
collectors. When it runs out, an interrupted enumeration keeps its observed
lower bound and an unmeasured metric records request-budget unavailability.
Required authentication failures can fail the profile. An unavailable optional
paid-tier endpoint can leave one metric unmeasured while the profile continues.
[Collector registry](../src/lib/server/source/gitlab/metrics)

| Evidence | What the profile measures |
|---|---|
| Storage | Reported repository, LFS, packages, wiki, uploads, artifacts, snippets, registry and total storage bytes. |
| History and refs | Visible issues and merge requests, branches, tags, releases and commits reachable from the default-branch head. Statistics commit count is a separate inventory observation. |
| Protection and approvals | Project and inherited protection rules, visible approval rule counts and whether approvals are required. Wildcards count as rules. |
| CI configuration | Project settings and a same-project file probe identify configuration to convert. External references are classified without fetching them. |
| CI/CD variables | Project and admitted group counts use HEAD and X-Total. The client never requests the value-bearing list body. |
| Webhooks | Project hooks and hooks on in-scope ancestor groups are counted separately, with enabled event categories. Destinations, secrets and headers are discarded. |
| Membership | Direct and effective visible counts for the project and its immediate in-scope parent group. Counts can overlap across scopes. |
| Mirrors and deploy keys | Enabled push mirrors, separate pull state, and read-only or push-capable deploy key counts. |
| Registries | Visible default-status package entries by ecosystem and container repositories with reported tag totals. Missing tag counts affect tag coverage independently. |

For GitLab projects with visible group shares, the profiler privately records
share access levels and users whose visible effective project role exceeds
their strongest direct or namespace role. It reads effective members after
identity collection using the remaining profile budget. The profiler cannot
verify visibility of every invited group, even for an administrator. It retains
observed increases as a lower bound. An empty visible share list or an empty
list of increases leaves the actual count unknown.

Missing share metadata, incomplete baseline membership or an absent private
`gitLabProjectShares` field means permission evidence is unavailable. These
observations do not change mapping coverage, predict archive contents or
grant access.

Namespace rollups describe captured projects. Group-specific reads stay within
the selected namespace. A group observation can apply to several projects,
so summing repeated group counts would overstate the number of distinct hooks
or variables. Package versions, images, keys, webhooks, access policies and CI
configuration need separate destination work.

## Bitbucket Data Center

The server client checks the supported version and traverses configured
projects and repositories with server-owned credentials. Profiling collects
commits, pull requests, branches, tags and fork data. The GHEC executor
retrieves a native export from shared home over pinned SFTP. The GHES executor
uses the external read-only exporter and transfers its archive over SSH.
[Data Center pilot](bitbucket-datacenter-to-ghes.md)

## Bitbucket Cloud

The Cloud client lists repositories in the selected workspace. It validates
workspace, repository path and UUID on each page. Git size can be available
even when the other storage categories are unavailable. Private identity reads
share a 50-request allowance across workspace members and repository PR
participants. UUIDs group sightings and a witnessed Atlassian account ID can
supply the archive mapping key.
[Cloud inventory](../src/lib/server/source/bitbucket/cloud-inventory.ts) and
[identity collection](../src/lib/server/source/bitbucket/cloud-identities.ts)

Both targets consume a combined bare Git and REST metadata archive. Its
contract covers Git refs, repository metadata and same-repository pull
requests with author relationships. Comments, reviews, issues, wiki, LFS
payloads, settings and permissions fall outside this archive's coverage.
[Archive assumptions and tests](../tests/providers/bitbucket/cloud/README.md)

## Verification

Run `bun run verify provider-fixtures` to check the offline fixture inputs.
The scheduled [GitLab](../.github/workflows/gitlab-provider.yml) and
[Bitbucket](../.github/workflows/bitbucket-provider.yml) harnesses seed
disposable instances and check paginated inventory and profile results. GitLab
also exports a project and checks its repository bundle. These live checks
exercise the source side of the route.

On a dedicated runner, use `bun scripts/providers/gitlab.ts config` or
`bun scripts/providers/bitbucket.ts config` to validate Compose. The `run`
subcommand creates and removes the fixture stack including its volumes.
Reserve loopback ports 8929 and 7990 respectively. Bitbucket requires the
runner's `BITBUCKET_PROVIDER_LICENSE`. For opt-in read-only hosted response
capture, follow the [cloud fixture guide](../scripts/providers/cloud-fixtures/README.md).
