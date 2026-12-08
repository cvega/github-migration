"""Compare branch and tag refs in each archive to one destination org snapshot."""
import json
import pathlib
import subprocess
import sys
import tarfile
import tempfile

lab = pathlib.Path(sys.argv[1])
provider, mode, label = sys.argv[2:5]
snapshot = json.loads((lab / f"{mode}-{label}.json").read_text())
counts = {kind: [0, 0, 0, 0] for kind in ("Git", "wiki")}
for i in range(1, 6):
    path = lab / provider / str(i)
    repo = (path / "selection.csv").read_text().strip().split(",")[1]
    if repo not in snapshot:
        continue
    with tempfile.TemporaryDirectory(dir=lab) as tmp, tarfile.open(path / f"{provider}-{i}.tar.gz") as archive:
        archive.extractall(tmp, members=[m for m in archive if pathlib.PurePosixPath(m.name).parts[:1] == ("repositories",)], filter="data")
        for index, (kind, suffix) in enumerate((("Git", ".git"), ("wiki", ".wiki.git"))):
            bare = list(pathlib.Path(tmp).rglob(repo + suffix))
            if not bare:
                continue
            refs = subprocess.check_output(["git", f"--git-dir={bare[0]}", "for-each-ref", "--format=%(objectname)%09%(refname)", "refs/heads", "refs/tags"], text=True)
            actual = snapshot[repo]["refs"][index]
            expected = set(refs.splitlines())
            observed = {ref for ref in actual or [] if "\trefs/heads/" in ref or "\trefs/tags/" in ref}
            totals = counts[kind]
            totals[0] += len(expected)
            totals[1] += len(expected - observed)
            totals[2] += len(observed - expected)
            totals[3] += actual is None
for kind, (expected, missing, added, unavailable) in counts.items():
    print(kind, "archive branches/tags", expected, "missing or differing", missing, "additional or differing", added, "unreadable endpoints", unavailable)
