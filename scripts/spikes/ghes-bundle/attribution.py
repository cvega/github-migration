"""Look up archive issues and PRs by number, including records missing from the list endpoint."""
import collections
import csv
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import tarfile
import urllib.error
import urllib.request

lab = Path(os.environ["LAB"])
mode, provider = sys.argv[1:3]
assert mode in ("single", "bundled")
assert provider in ("bitbucket", "gitlab")
org = "bundle-spike-" + mode
base = os.environ["GHES_TARGET_URL"]
# All authenticated queries stay on the authorized appliance.
pair = "\n".join([base, os.environ["GHES_TARGET_SSH_HOST"], os.environ["GHES_TARGET_SSH_PORT"]])
assert hashlib.sha256(pair.encode()).hexdigest() == "c0f2f0417735966b7292343e456f9e58b7601e80fffa2a8bea4aa74f37804b15"

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None

client = urllib.request.build_opener(NoRedirect())
def get(path):
    request = urllib.request.Request(base + "/api/v3/" + path,
        headers={"Authorization": "Bearer " + os.environ["GHES_TARGET_TOKEN"]})
    try:
        with client.open(request) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return None
        raise RuntimeError(f"Target read returned {error.code}") from None

owner = get("user")["id"]
assert str(get("orgs/" + org)["id"]) == (lab / (org + ".id")).read_text()
summary = collections.Counter()
for i in range(1, 6):
    path = lab / provider / str(i)
    with (path / "selection.csv").open() as manifest:
        _, repo = next(csv.reader(manifest))
    root = f"repos/{org}/{repo}"
    expected_comments = []
    with tarfile.open(path / f"{provider}-{i}.tar.gz") as tar:
        for f in tar:
            match = re.fullmatch(r"(pull_requests|issues|issue_comments)_\d+\.json", Path(f.name).name)
            if not match:
                continue
            kind = match.group(1)
            for row in json.load(tar.extractfile(f)):
                summary[kind] += 1
                if kind == "issue_comments":
                    issue = (row.get("issue") or row["pull_request"]).rsplit("/", 1)[1]
                    expected_comments.append((int(issue), row["body"], owner))
                    continue
                number = int(row["url"].rsplit("/", 1)[1])
                endpoint = "pulls" if kind == "pull_requests" else "issues"
                actual = get(f"{root}/{endpoint}/{number}")
                if actual is None:
                    summary[kind + "_missing"] += 1
                else:
                    if actual["title"] != row["title"]:
                        summary[kind + "_wrong_title"] += 1
                    if actual["user"]["id"] != owner:
                        summary[kind + "_wrong_actor"] += 1
    actual_comments = [(int(c["issue_url"].rsplit("/",1)[1]),c["body"],c["user"]["id"])
                       for c in get(root + "/issues/comments?per_page=100")]
    expected = collections.Counter(expected_comments)
    actual = collections.Counter(actual_comments)
    summary["comments_missing_or_different"] += (expected-actual).total()
    summary["comments_extra_or_different"] += (actual-expected).total()
print(json.dumps(summary, sort_keys=True))
