"""Compare finalized target observations for one provider, without printing identities."""
import csv
import json
from pathlib import Path
import sys

lab = Path(sys.argv[1])
provider = sys.argv[2]
with (lab / provider / "bundle" / "selection.csv").open() as manifest:
    selected = [repo for _, repo in csv.reader(manifest)]
singles = json.loads((lab / f"single-{provider}-5.json").read_text())
bundle = json.loads((lab / f"bundled-{provider}-bundle.json").read_text())
for key in ("refs", "issues", "comments", "collaborators", "memberships", "visibility"):
    different = sum(singles[repo][key] != bundle[repo][key] for repo in selected)
    print(key, "different", different, "of", len(selected))
for name, group in (("single", singles), ("bundle", bundle)):
    for index, label in enumerate(("Git", "wiki")):
        observed = [group[repo]["refs"][index] for repo in selected]
        print(name, label, "readable", sum(refs is not None for refs in observed),
              "refs", sum(len(refs or []) for refs in observed))
    for key in ("issues", "comments", "collaborators", "memberships"):
        print(name, key, "entries", sum(len(group[repo][key]) for repo in selected))
