# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital

"""Select a shorter verification only for a completely inspected change.

docs     planning documents only, in a pull request
content  only the website, the Agent Wallet relay and documents, in a pull request or a deployment
full     everything else, and whenever the change cannot be established
"""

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


def content_file(path):
    # Packages and the other apps do not use these files, and content_checks.py runs every check
    # that reads them. The proof pack is an input of packages/protocol-core, and other root
    # documents are instructions for agents or for a release.
    if re.fullmatch(r"README\.md|CHANGELOG\.md|docs(/[A-Za-z0-9_-][A-Za-z0-9._-]*)*/[A-Za-z0-9_-][A-Za-z0-9._-]*\.md", path):
        return True
    return (re.fullmatch(r"apps/(website|agent-wallet-relay)(/[A-Za-z0-9@_-][A-Za-z0-9@._-]*)+", path)
            and not path.startswith("apps/website/proof-pack/"))


def changes(base, new):
    # Compare two trees, without API pagination, rename heuristics, path quoting or
    # GitHub's paths-filter limit.
    raw = git("diff-tree", "-r", "--no-commit-id", "--no-renames",
              "--ignore-submodules=none", "--no-ext-diff", "--raw", "-z", base, new)
    parts = raw.split(b"\0")
    if parts[-1] or len(parts) % 2 != 1:
        raise ValueError("unexpected diff")
    return [(*parts[i].split()[:2], parts[i].split()[4], parts[i + 1].decode("utf-8"))
            for i in range(0, len(parts) - 1, 2)]


def classify(found):
    """The scope and the planning documents to check."""
    edits = {(b":000000", b"100644", b"A"), (b":100644", b"100644", b"M")}
    if found and all(
            # The original proposal may add this schema. Subsequent edits change a contract.
            (old, new, status) in edits and planning_file(path)
            and not (path.endswith(".schema.json") and status != b"A")
            for old, new, status, path in found):
        return "docs", [path for *_, path in found]
    if found and all((old, new, status) in edits | {(b":100644", b"000000", b"D")} and content_file(path)
                     for old, new, status, path in found):
        return "content", []
    return "full", []


def inspect():
    event = os.getenv("GITHUB_EVENT_NAME")
    merge = os.getenv("GITHUB_SHA", "")
    base = os.getenv("BASE_SHA" if event == "pull_request" else "VERIFIED_SHA", "")
    if not all(re.fullmatch("[0-9a-f]{40}", sha) for sha in (base, merge)):
        return "full", []
    parents = git("rev-list", "-1", "--parents", "HEAD").decode().split()
    if event == "pull_request":
        # Inspect the exact synthetic merge relative to its first parent.
        return classify(changes(base, merge)) if parents == [merge, base, os.environ["HEAD_SHA"]] else ("full", [])
    # A deployment publishes the whole tree. Compare it with the last one that was verified and
    # deployed, so that a cancelled run in between cannot hide an unverified change. Tags and
    # manual runs are never shortened.
    if event == "push" and os.getenv("GITHUB_REF") == "refs/heads/main" and parents[0] == merge:
        scope, _ = classify(changes(base, merge))
        # Somebody asked for a deployment, so planning documents get the content checks too.
        return ("full" if scope == "full" else "content"), []
    return "full", []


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
    scope, paths = "full", []
    try:
        scope, paths = inspect()
    except (KeyError, OSError, subprocess.CalledProcessError, ValueError):
        print("Could not establish the complete change set. Running full CI.")
    for path in paths:
        check_document(path)
    print({"docs": f"Validated {len(paths)} planning documents.",
           "content": "Only the website, the relay or documents changed.",
           "full": "Full verification required."}[scope])
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        print(f"docs_only={'true' if scope == 'docs' else 'false'}", file=output)
        print(f"content_only={'true' if scope == 'content' else 'false'}", file=output)


if __name__ == "__main__":
    main()
