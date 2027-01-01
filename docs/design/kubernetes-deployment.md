# Kubernetes deployment

Status: draft for review.

## Goal

Let clients install and operate Migration Toolkit on a Kubernetes cluster they
manage. Operators use the existing Profile, Mappings, and Migrations workflows.
The deployment preserves SQLite history, authenticated access, and migration
recovery across routine pod replacement.

## Proposed first release

Ship one Helm chart for a fresh, single-instance installation. The chart uses
dashboard and repository analyzer images pinned to digests from the same
Toolkit revision, with the image family and registry selected at install time. Compose remains supported. High availability,
horizontal scaling, and automatic conversion of existing Compose installations
are outside this release.

The base installation supports profiling, repository analysis, mapping, and
migration routes that run without a Docker exporter. Before enabling any route
in the chart, verify the actual executor and admission behavior against the
[route matrix](../route-matrix.md). An exporter-dependent route must report its
missing runtime before launch with an actionable message. Use the same
capability in the UI, dry-run and launch admission, queued dispatch and
recovery. A hidden option alone does not prevent direct API submission. The Kubernetes release guide will list the verified routes explicitly.

## Deployment profiles and image families

Keep one chart and one application revision. Separate image base selection from
cluster and registry settings so each installation can select its own combination.
Use Alpine by default and qualify Oracle Linux as an opt-in image family.

| Profile | Toolkit-owned images | Deployment |
|---|---|---|
| Alpine (default) | Alpine-based dashboard, analyzer, and any enabled Toolkit helpers | Any qualified Kubernetes cluster and registry |
| Oracle Linux (optional) | Oracle Linux-based dashboard, analyzer, and any enabled Toolkit helpers | OKE, OCI Container Registry, and the customer's approved storage, ingress, and secret integrations |

Confirm what “everything Oracle” covers before qualifying the optional image
family. OKE worker images, workload image bases, and image registry are separate
choices. An OKE deployment can use the default Alpine images from the customer's
OCI registry. Clients with an Oracle Linux base requirement select the optional
Oracle Linux images. Cluster provisioning and shared cluster components are owned by the
customer unless added to scope.
[OKE worker images](https://docs.oracle.com/en-us/iaas/Content/ContEng/Reference/contengimagesshapes.htm) ·
[OCI Container Registry](https://docs.oracle.com/en-us/iaas/Content/Registry/Concepts/registryoverview.htm)

The current dashboard and analyzer already use Alpine. The existing GitLab
exporter uses Debian Bookworm and the Bitbucket exporter uses Alpine. A strict
image-family profile must include enabled exporters, init containers, and
maintenance jobs. An optional component without a qualified image stays
disabled in that profile. Check the permitted build-stage bases, Oracle Linux
version, CPU architecture, and third-party packages with the customer. Qualify
the pinned Bun and native tooling on both image families. Both must pass the
same startup, probes, permissions, migration, and recovery checks.

The chart accepts explicit image repositories and digests for each component.
A future Red Hat or Debian image family should use the same settings and meet
the same acceptance criteria. Add and qualify those families when requested.

## Workload and storage

Run one dashboard and one analyzer as separate containers in the same
single-replica StatefulSet pod. Both mount the same persistent `/data` claim.
Use a CSI StorageClass with reliable POSIX file locking for SQLite and its WAL.
Before the pilot, demonstrate `ReadWriteOncePod` on the actual CSI driver
and StorageClass, including reattachment after pod replacement. If the driver
cannot enforce it, select another class before proceeding.
A regular `ReadWriteOnce` claim can be mounted by more than one pod on the same
node. Retain the claim across chart uninstall and document the storage class
reclaim policy. [Kubernetes persistent volumes](https://kubernetes.io/docs/concepts/storage/persistent-volumes/)

Mount a separate persistent `/archives` volume where the supported route requires
archives across restart. Give the analyzer a dedicated `/analysis` scratch
volume with an explicit size and ephemeral storage budget. Size the volumes
independently using the existing [deployment guide](../deployment.md). Pod
replacement can lose analysis scratch space. The analyzer reclaims the expired
attempt and starts a fresh workspace.

Expose only the dashboard through a ClusterIP Service. Support an optional
Ingress and customer-managed TLS. Set `ORIGIN` to the browser-visible HTTPS
origin. Verify local recovery sign-in and generic SAML through the ingress,
including the cross-site callback and the hostname in SP metadata.

## Configuration and operations

- Reference existing Kubernetes Secrets for bootstrap and provider credentials.
  Pass each container only the values it needs. Keep secrets out of Helm values,
  rendered manifests, and logs. Document the first sign-in and subsequent
  removal of bootstrap credentials during a maintenance window.
- Mount private CA bundles and other supported credential files read-only.
  The base pod runs without a host runtime socket, privileged containers, or a
  Kubernetes API token. Document the required DNS and outbound HTTPS and SSH
  access for the enabled routes.
- Require stable numeric ownership of persistent data across both image
  families and restores. Current images start with a root entrypoint to set
  ownership before switching to the application user. Qualify non-root startup
  with volumes provisioned for the expected UID and GID before offering a
  Restricted namespace. Test the actual security context, volume permissions,
  and namespace admission policy on both image families before the pilot.
- Use dashboard startup, liveness, and readiness probes. Liveness uses
  `/api/health`; startup and readiness use `/api/ready` with a startup budget
  tested against schema initialization and recovery. Use the analyzer's existing
  loopback progress check as an exec probe. Validate its probe budget against
  long-running analysis.
- Use the StatefulSet's manual replacement strategy so a template edit cannot
  replace the live pod. Before changing images or configuration, block normal
  client access through ingress and the internal Service, including established
  connections. Keep only a restricted admin path for drain observation and
  reconciliation. Verify from external and in-cluster clients that job admission
  is closed. Drain active work and resolve uncertain writes, close the admin
  path, scale to zero, and verify both containers have stopped before taking the
  snapshot or modifying claims. Start the candidate with client traffic still
  blocked and reopen it only after checks pass. Test `SIGTERM` against the pod
  grace period. Existing recovery rules hold uncertain work after a forced stop.
  Never force-delete a pod to bypass storage fencing.
- Back up the quiesced SQLite and archive volumes together, off the live
  volumes. Restore to fresh claims and verify them before reopening traffic.
  A Helm rollback changes workload manifests only. An incompatible Toolkit
  schema requires a fresh data directory or restoration of an appropriate
  snapshot with its matching images and configuration. Document which
  in-flight operations can be recovered and which require reconciliation.

## Exporter-dependent GHES workflows

The existing GitLab and Bitbucket Data Center export paths use the Docker
runtime and share archive storage with the dashboard. Installing the base chart
does not replace that runtime. A follow-on design should qualify a Kubernetes
Job-based exporter before claiming those routes as supported in Kubernetes.

That design must bind one Job to the admitted export attempt, keep credentials
scoped to the exporter, bound execution and cleanup, and let recovery look up the
same Job after a dashboard restart. Prove archive handoff across pods without
letting exporter Jobs mount the SQLite volume. Compare a dedicated archive
claim with a verified shared filesystem against an explicit upload handoff.
Chart access to create Jobs and the archive storage choice belong to that
design. The optional standalone GHES SSH runner likewise needs a separate
lifecycle design before it is shipped in the chart.

## Acceptance

1. Install via Helm into a disposable namespace with the chosen CSI driver.
   Verify digest-pinned images, read-only secret mounts where applicable,
   authenticated HTTPS ingress, and no host socket or application API token.
2. Profile a disposable source and run repository analysis. Migrate a disposable
   repository on an enabled route and verify the result and audit history.
   Verify that exporter-dependent routes are unavailable before admitting work.
3. Restart each container, then replace the pod. Confirm history persists,
   analyzer work recovers, and a second pod cannot mount the live data claim.
   Interrupt a migration at a remote-write boundary and verify recovery does
   not duplicate the submission.
4. Verify clean shutdown, backup and restore to fresh claims, and maintenance
   upgrade with a schema mismatch. Induce an upgrade failure and keep client
   access blocked until the matching images and restored claims pass checks. Verify the data claim survives uninstall.
5. Verify SP-initiated SAML login through ingress and local recovery sign-in.
   Run the storage and restart tests on a customer-representative cluster
   before calling the chart production-ready.
6. Run the acceptance suite for Alpine and for Oracle Linux images pulled from
   the customer's OCI registry on OKE. Inventory the deployed Toolkit images,
   including init and maintenance jobs, and verify their bases and registries
   against each profile. Verify the chosen OKE CSI driver supports the required
   single-pod claim and can reattach it after pod replacement.

## Decisions to confirm

- Does the Oracle policy cover deployed Toolkit images only, or also build
  stages, third-party packages, and shared add-ons such as ingress? Which Oracle
  Linux base, OKE node architecture, and CSI StorageClass are approved?
- Is the first customer milestone the base chart, or must it include the native
  exporters for GitLab or Bitbucket Data Center to GHES?
