# Migration Toolkit Helm chart

This is the first chart slice for a fresh, single-instance installation. Use the
dashboard and analyzer images built from the same Toolkit revision. The default
image family is Alpine, matching the repository Dockerfile. Supply both image
digests explicitly. An alternate image family can use the same values after its
entrypoint, probes, and storage ownership have been qualified.

## Optional Oracle Linux images

The Oracle Linux 9 pilot builds the same dashboard and analyzer for
`linux/amd64`. Build both from the same checkout using Dockerfile.oracle.

```sh
docker build --platform linux/amd64 -f Dockerfile.oracle --target dashboard -t toolkit-oracle:dashboard .
docker build --platform linux/amd64 -f Dockerfile.oracle --target profile-analyzer -t toolkit-oracle:analyzer .
sh scripts/packaging/container-smoke.sh toolkit-oracle:dashboard toolkit-oracle:analyzer
```

Publish the two images to your approved registry and put their digest-pinned
references in `dashboard.image` and `analyzer.image`. The Alpine images remain
the default. Both image families use the same Helm chart. The Oracle targets
cover the socket-free Helm deployment. Customer OKE storage, registry access,
and cluster admission policy require a separate qualification run.

## Prepare and render

- Pick a CSI StorageClass that supports `ReadWriteOncePod` and verify that a claim
  can be reattached after pod replacement. Size data, archives, and analyzer
  scratch using the [deployment guide](../../../docs/deployment.md).
- Use a namespace whose admission policy permits the existing images' root
  entrypoint to set volume ownership and then switch to the application user.
  The current images require that entrypoint and need qualification before use
  with a policy that requires non-root container startup.
- Precreate separate Secrets for the dashboard and analyzer as needed. Provide
  the dashboard bootstrap credentials there. Give the analyzer only the source
  settings it needs. Optional ConfigMaps carry nonsensitive application settings.
- Set `storage.analysisGiB` for analyzer scratch. The chart sets the application
  workspace cap to 80% of that size and reserves the scratch size plus 1 GiB for
  analyzer ephemeral storage and overhead. The node also needs the free space
  required by the application. Set dashboard resource requests for your load.
- Set the browser-visible HTTPS origin. When enabling Ingress, provide its TLS
  Secret and your cluster's Ingress class. For an existing gateway, point it to
  the chart's dashboard Service on port 3000.

Example values file. Replace the placeholder image digests with actual digests.

```yaml
origin: https://toolkit.example.com
dashboard:
  image: registry.example.com/toolkit/dashboard@sha256:<digest>
  secret: toolkit-dashboard
analyzer:
  image: registry.example.com/toolkit/analyzer@sha256:<digest>
  secret: toolkit-analyzer
storage:
  storageClassName: csi-block
ingress:
  enabled: true
  className: internal
  tlsSecret: toolkit-tls
```

```sh
helm lint deploy/helm/toolkit -f toolkit-values.yaml
helm template migration deploy/helm/toolkit -f toolkit-values.yaml
helm install migration deploy/helm/toolkit -n migration -f toolkit-values.yaml
kubectl -n migration wait pod/migration-toolkit-0 --for=condition=Ready --timeout=5m
```

Check the pod explicitly after install. Helm can report the release deployed
before the containers are ready with the manual update strategy.

Use `dashboard.files.secret`, `dashboard.files.configMap` and the matching
analyzer options to mount existing objects read-only. Secret keys appear under
`/run/toolkit/secrets` and ConfigMap keys under `/run/toolkit/config` in the
selected container. Set the corresponding application file path, such as
`SOURCE_CA_BUNDLE=/run/toolkit/config/ca.pem`, in that container's environment
ConfigMap. The mounted objects are separate from the environment sources.

Choose a Helm release name starting with a lowercase letter and containing only
lowercase letters, digits, and hyphens, up to 45 characters.

Only the dashboard is exposed through a Service. The Docker-based exporters
are disabled. The optional GHES SSH runner is outside the chart's current scope.

## Maintain the instance

The StatefulSet uses `OnDelete`. Changing values does not replace the running pod.
Before applying image or configuration changes, block normal client access over
both ingress and the internal Service, leaving only restricted admin observation.
Drain jobs and resolve uncertain writes, close admin access, and scale the
StatefulSet to zero. Verify the pod is gone before snapshotting. Apply the
candidate and verify readiness and history before restoring client access.
Remove bootstrap credentials after the first sign-in using this procedure.

The data and archive claims are marked for retention on chart uninstall.
Analyzer scratch is pod-local and disposable. Back up quiesced state before
maintenance and keep backups off the live volumes. For a restore, provision fresh `ReadWriteOncePod` claims in the release
namespace and restore the quiesced snapshot there. Set
`storage.existingDataClaim` and `storage.existingArchivesClaim` to those names.
The chart mounts the claims and leaves their lifecycle to the operator. Keep
the original claims and use matching images and configuration until the
restored instance passes checks. Restoring data and rolling back chart
manifests are separate operations. See the
[Kubernetes deployment spec](../../../docs/design/kubernetes-deployment.md)
for acceptance requirements.
