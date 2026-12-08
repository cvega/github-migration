"""Check manifest membership before writing anything to the appliance."""
import csv
import json
import pathlib
import sys
import tarfile

archive = pathlib.Path(sys.argv[1])
with (archive.parent / "selection.csv").open() as selection:
    expected = [row[1] for row in csv.reader(selection)]
with tarfile.open(archive) as tar:
    repos = []
    git = []
    wikis = []
    for entry in tar:
        path = pathlib.PurePosixPath(entry.name)
        if path.match("repositories_*.json"):
            repos.extend(row["name"] for row in json.load(tar.extractfile(entry)))
        if path.parts[:1] == ("repositories",) and path.name == "HEAD":
            if path.parent.name.endswith(".wiki.git"):
                wikis.append(path.parent.name[:-9])
            elif path.parent.name.endswith(".git"):
                git.append(path.parent.name[:-4])
    if sorted(repos) != sorted(expected) or sorted(git) != sorted(expected):
        sys.exit("Archive repository set differs from selection")
    print(len(repos), "repositories,", len(wikis), "wikis,", archive.stat().st_size, "bytes")
