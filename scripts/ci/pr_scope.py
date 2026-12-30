# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital

"""Select the short planning-docs path only for a completely inspected PR merge."""

import csv
import io
import json
import os
from pathlib import Path
import re
import subprocess


def git(*args):
    return subprocess.check_output(["git", *args], stderr=subprocess.DEVNULL)


def planning_file(path):
    # Earlier phases include release inputs and registers consumed by verify-all.
    # No arbitrary JSON, assets, scripts, root release docs or runtime instructions.
    if re.fullmatch(r"docs/roadmap-[A-Za-z0-9._-]+\.md", path):
        return True
    match = re.fullmatch(r"docs/phase-([1-9][0-9]{1,3})/([A-Za-z0-9][A-Za-z0-9_.-]*)", path)
    if not match or int(match[1]) < 56:
        return False
    filename = match[2]
    return (filename.endswith(".md")
            or filename in {"evidence-register.csv", "traceability-matrix.csv"}
            or path == "docs/phase-56/process-flow-v1.schema.json")


def planning_changes(base, head, merge):
    # Inspect the exact synthetic merge relative to its first parent, without API
    # pagination, rename heuristics, path quoting or GitHub's paths-filter limit.
    if not all(re.fullmatch("[0-9a-f]{40}", sha) for sha in (base, head, merge)):
        return []
    if git("rev-list", "-1", "--parents", "HEAD").decode().split() != [merge, base, head]:
        return []
    raw = git("diff-tree", "-r", "--no-commit-id", "--no-renames",
              "--ignore-submodules=none", "--no-ext-diff", "--raw", "-z", base, merge)
    parts = raw.split(b"\0")
    if parts[-1] or len(parts) % 2 != 1:
        return []
    paths = []
    for i in range(0, len(parts) - 1, 2):
        old, new, _, _, status = parts[i].split()
        if (old, new, status) not in {(b":000000", b"100644", b"A"), (b":100644", b"100644", b"M")}:
            return []
        path = parts[i + 1].decode("utf-8")
        # The original proposal may add this schema. Subsequent edits change a contract.
        if not planning_file(path) or (path.endswith(".schema.json") and status != b"A"):
            return []
        paths.append(path)
    return paths


def check_document(path):
    text = Path(path).read_text(encoding="utf-8-sig")
    if not text.strip() or "\0" in text or re.search(r"^(?:<<<<<<< |>>>>>>> )", text, re.M):
        raise ValueError(f"{path}: empty, binary or unresolved document")
    if path.endswith(".csv"):
        rows = list(csv.reader(io.StringIO(text), strict=True))
        if (not rows or len(rows[0]) < 2 or not all(cell.strip() for cell in rows[0])
                or any(len(row) != len(rows[0]) for row in rows)):
            raise ValueError(f"{path}: inconsistent CSV columns")
        ids = [row[0].strip() for row in rows[1:]]
        if not ids or not all(ids) or len(ids) != len(set(ids)):
            raise ValueError(f"{path}: missing or duplicate row ID")
    elif path.endswith(".schema.json"):
        schema = json.loads(text)
        if (not isinstance(schema, dict) or schema.get("type") != "object"
                or schema.get("additionalProperties") is not False):
            raise ValueError(f"{path}: expected a closed planning schema")


def main():
    paths = []
    if os.getenv("GITHUB_EVENT_NAME") == "pull_request":
        try:
            paths = planning_changes(os.environ["BASE_SHA"], os.environ["HEAD_SHA"], os.environ["GITHUB_SHA"])
        except (KeyError, OSError, subprocess.CalledProcessError, ValueError):
            print("Could not establish the complete change set. Running full CI.")
    for path in paths:
        check_document(path)
    print(f"Validated {len(paths)} planning documents." if paths else "Full verification required.")
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        print("docs_only=" + ("true" if paths else "false"), file=output)


if __name__ == "__main__":
    main()
