# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital

"""Run every check of verify-all that reads the website, the relay or documents.

A check is chosen if its source names one of these files. READERS lists those that reach them in
another way, for example with a scan of the whole repository. Use --list to see the choice.
"""

import json
from pathlib import Path
import re
import subprocess
import sys
import time

NAMES = re.compile(r"""apps/(?:website|agent-wallet-relay)|['"](?:website|agent-wallet-relay|docs)['"]"""
                   r"""|\bdocs/|README\.md|CHANGELOG\.md""")
# Recorded on 1 January 2027 by tracing the file access of every check of verify-all.
READERS = [
    "verify-cbom-and-pqc-pack",
    "verify-panel-live",
    "verify-phase37-feast-and-swarms",
    "verify-phase37-forge",
    "verify-phase37-noca-isolation",
    "verify-phase56",
    "verify-roster-auditor",
    "verify-soc-blue-team-pack",
]


def leaves(scripts, name, found):
    """The checks that verify-all starts, in order."""
    for step in re.split(r"\s*&&\s*", scripts[name]):
        child = re.fullmatch(r"npm run ([\w-]+)", step)
        if child:
            leaves(scripts, child[1], found)
        elif name not in found:
            found.append(name)
    return found


def choose(root):
    scripts = json.loads((root / "package.json").read_text(encoding="utf-8"))["scripts"]
    found = leaves(scripts, "verify-all", [])
    unknown = set(READERS) - set(found)
    if unknown:
        raise ValueError(f"not part of verify-all: {sorted(unknown)}")

    def reads(name):
        files = [root / file for file in re.findall(r"[\w./-]+\.(?:ts|mjs|js)\b", scripts[name])]
        # A check whose source cannot be read is never left out.
        return not files or any(not file.is_file() or NAMES.search(file.read_text(encoding="utf-8")) for file in files)

    return [name for name in found if name in READERS or reads(name)]


def main():
    root = Path.cwd()
    chosen = choose(root)
    if not chosen:
        raise ValueError("no checks found")
    if "--list" in sys.argv:
        print("\n".join(chosen))
        return 0
    failed = []
    for name in chosen:
        started = time.monotonic()
        print(f"::group::{name}", flush=True)
        code = subprocess.run(["npm", "run", "-s", name], check=False).returncode
        print(f"::endgroup::\n{name}: {'passed' if code == 0 else 'FAILED'} in {time.monotonic() - started:.0f} s", flush=True)
        if code:
            failed.append(name)
    print(f"{len(chosen) - len(failed)} of {len(chosen)} checks passed." + (f" Failed: {', '.join(failed)}" if failed else ""))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
