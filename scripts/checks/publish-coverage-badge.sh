#!/usr/bin/env bash
set -euo pipefail

[[ "$LINE_COVERAGE" =~ ^[0-9]+([.][0-9]+)?$ ]]
badges=$(git ls-remote --heads origin refs/heads/badges)
if [[ -n "$badges" ]]; then
  git fetch --depth=1 origin refs/heads/badges
  git switch --detach FETCH_HEAD
  git rm -rq --ignore-unmatch .
else
  git switch --orphan badges
fi

# Snapshot badges first. If another publisher wins after the main check, the
# ordinary fast-forward push below rejects our competing commit.
main=$(git ls-remote --exit-code origin refs/heads/main)
if [[ "${main%%[[:space:]]*}" != "$GITHUB_SHA" ]]; then
  echo "Skipping coverage badge because main has advanced."
  exit 0
fi

jq -n --argjson pct "$LINE_COVERAGE" '{
  schemaVersion: 1, label: "coverage", message: "\($pct)%",
  color: (if $pct >= 90 then "brightgreen" elif $pct >= 80 then "yellow" else "red" end)
}' > coverage.json
git add coverage.json
# Advance the ref even when coverage is unchanged to fence out older runs.
git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
  commit --allow-empty -m "Publish line coverage for $GITHUB_SHA"
git push origin HEAD:refs/heads/badges
