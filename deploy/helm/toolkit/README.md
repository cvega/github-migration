# Migration Toolkit Helm chart

This is the first chart slice for a fresh, single-instance installation. Use the
dashboard and analyzer images built from the same Toolkit revision. The default
image family is Alpine, matching the repository Dockerfile. Supply both image
digests explicitly. An alternate image family can use the same values after its
entrypoint, probes, and storage ownership have been qualified.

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
maintenance and keep backups off the live volumes. Restoring data and rolling
back chart manifests are separate operations. See the
[Kubernetes deployment spec](../../../docs/design/kubernetes-deployment.md)
for acceptance requirements.
