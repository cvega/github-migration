#!/usr/bin/env bash
# Requires both recorded spike-owned organizations and a fresh LAB with all archive sets.
set -eu -o pipefail
: "${LAB:?Expected a private research directory}"
probe=scripts/spikes/ghes-bundle/probe.ts
inventory=scripts/spikes/ghes-bundle/inventory.ts
for provider in bitbucket gitlab; do
  for i in 1 2 3 4 5 bundle; do
    dir="$LAB/$provider/$i"
    mode=single
    [[ $i != bundle ]] || mode=bundled
    python3 scripts/spikes/ghes-bundle/check-archive.py "$dir/$provider-$i.tar.gz"
    bun "$probe" prepare "$mode" "$provider" "$i"
    bun "$probe" import "$mode" "$provider" "$i"
    bun "$inventory" "$mode" "$provider-$i"
    bun "$probe" remove-upload "$mode" "$provider" "$i"
  done
  python3 scripts/spikes/ghes-bundle/compare.py "$LAB" "$provider"
done
