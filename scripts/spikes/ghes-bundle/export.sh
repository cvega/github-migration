#!/usr/bin/env bash
# Run under a dev environment with a fresh, private output directory.
set -eu
provider=$1
out=$(realpath "$2")
manifest=$(realpath "$3")
count=$(wc -l < "$manifest"); [[ ( $count == 5 || $count == 1 ) && ! -e "$out/$provider" ]]
mkdir -m 700 "$out/$provider"
if [[ $provider == bitbucket ]]; then
  [[ $BITBUCKET_SOURCE_URL == https://bitbucket.test ]]
  export BITBUCKET_SERVER_URL=$BITBUCKET_SOURCE_URL BITBUCKET_SERVER_API_USERNAME=$BITBUCKET_SOURCE_USERNAME BITBUCKET_SERVER_API_PASSWORD=$BITBUCKET_SOURCE_TOKEN
  envs=(-e BITBUCKET_SERVER_URL -e BITBUCKET_SERVER_API_USERNAME -e BITBUCKET_SERVER_API_PASSWORD)
  exporter=(bbs-exporter --except releases --no-color --no-progress-bar)
  image=$BITBUCKET_EXPORTER_IMAGE
elif [[ $provider == gitlab ]]; then
  [[ $GITLAB_SOURCE_URL == https://gitlab.test ]]
  export GITLAB_API_ENDPOINT=$GITLAB_SOURCE_URL/api/v4 GITLAB_USERNAME=$GITLAB_SOURCE_USERNAME GITLAB_API_PRIVATE_TOKEN=$GITLAB_SOURCE_TOKEN
  envs=(-e GITLAB_API_ENDPOINT -e GITLAB_USERNAME -e GITLAB_API_PRIVATE_TOKEN)
  exporter=(gl_exporter --lock-projects=false)
  image=$GITLAB_EXPORTER_IMAGE
else
  exit 1
fi
runs=(1); if [[ $count == 5 ]]; then runs=(1 2 3 4 5 bundle); fi
for i in "${runs[@]}"; do
  run=$out/$provider/$i
  mkdir -m 700 "$run"
  if [[ $i == bundle ]]; then cp "$manifest" "$run/selection.csv"; else sed -n "${i}p" "$manifest" > "$run/selection.csv"; fi
  docker run --rm --read-only --user "$(id -u):$(id -g)" --tmpfs /tmp:rw,noexec,nosuid,nodev,size=1g \
    --cap-drop ALL --security-opt no-new-privileges --pids-limit 256 --memory 2g --cpus 2 \
    --network "${SPIKE_NETWORK:-bridge}" --add-host "$provider.test:${SPIKE_SOURCE_ADDRESS:-host-gateway}" -v "$run:/workspace" -v "$SOURCE_CA_BUNDLE:/source-ca.pem:ro" \
    "${envs[@]}" --entrypoint sh "$image" -ec \
    'cat /etc/ssl/certs/ca-certificates.crt /source-ca.pem > /tmp/ca.pem; export SSL_CERT_FILE=/tmp/ca.pem GIT_SSL_CAINFO=/tmp/ca.pem; exec bundle exec "$@"' \
    sh "${exporter[@]}" -f /workspace/selection.csv --out-file "/workspace/$provider-$i.tar.gz" > "$run/export.log" 2>&1
done
