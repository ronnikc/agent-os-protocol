# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital

"""Exercise the PR selector with real Git trees, including the two-parent merge."""

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).with_name("pr_scope.py").resolve()
PLAN = "docs/phase-56/README.md"


class ScopeTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.repo = Path(temp.name)
        self.git("init", "-q", "-b", "main")
        self.git("config", "user.name", "CI fixture")
        self.git("config", "user.email", "ci@example.invalid")
        self.git("config", "commit.gpgsign", "false")
        self.write(PLAN, "# Previous plan")
        self.write("src/main.ts", "export {}")
        self.git("add", ".")
        self.git("commit", "-qm", "base")
        self.base = self.git("rev-parse", "HEAD")
        self.git("switch", "-qc", "proposal")

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.repo, text=True).strip()

    def write(self, name, body="# A plan\n"):
        path = self.repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body, encoding="utf-8")

    def merge(self):
        self.git("add", "-A")
        self.git("commit", "--allow-empty", "-qm", "proposal")
        head = self.git("rev-parse", "HEAD")
        self.git("switch", "-q", "main")
        self.git("merge", "--no-ff", "-qm", "test merge", "proposal")
        return dict(BASE_SHA=self.base, HEAD_SHA=head, GITHUB_SHA=self.git("rev-parse", "HEAD"),
                    GITHUB_EVENT_NAME="pull_request")

    def route(self, env, expected):
        output = self.repo / ".git" / "result"
        output.write_text("")
        result = subprocess.run([sys.executable, "-I", SCRIPT], cwd=self.repo, capture_output=True,
                                text=True, env={**os.environ, **env, "GITHUB_OUTPUT": str(output)})
        if expected == "invalid":
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(output.read_text(), "")
        else:
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(output.read_text().strip(), "docs_only=" + expected)

    def test_roadmap_and_both_registers(self):
        self.write(PLAN)
        self.write("docs/roadmap-v8.1-to-v9.0.md")
        self.write("docs/phase-57/sprint-57.0.0-contract.md")
        for name in ["traceability-matrix", "evidence-register"]:
            self.write(f"docs/phase-56/{name}.csv", 'id,name\n1,"quoted, text"\n')
        self.write("docs/phase-56/process-flow-v1.schema.json",
                   '{"type":"object","additionalProperties":false}')
        env = self.merge()
        self.route(env, "true")
        for event in ["push", "workflow_call", "schedule", "workflow_dispatch", "merge_group"]:
            self.route({**env, "GITHUB_EVENT_NAME": event}, "false")
        for field in ["BASE_SHA", "HEAD_SHA", "GITHUB_SHA"]:
            self.route({**env, field: "0" * 40}, "false")
        self.route({**env, "BASE_SHA": ""}, "false")

    def test_large_mixed_diff(self):
        for i in range(305):
            self.write(f"docs/phase-56/plan-{i}.md")
        self.write("src/main.ts", "changed")
        self.route(self.merge(), "false")

    def test_rename_into_docs(self):
        self.git("mv", "src/main.ts", "docs/phase-56/moved.md")
        self.route(self.merge(), "false")

    def test_non_document(self):
        for path in [".github/workflows/verify.yml", "package-lock.json", "docs/phase-56/task.py",
                     "docs/phase-56/x.md\nagent.ts", "docs/phase-56/fixture.json", "apps/website/post.md",
                     "docs/phase-43/evidence-register.csv", "docs/phase-42/README.md", "README.md"]:
            with self.subTest(path=path):
                self.write(path)
                self.route(self.merge(), "false")
                self.git("reset", "--hard", self.base)
                self.git("switch", "-qC", "proposal")

    def test_mixed_workflow_and_plan(self):
        self.write(PLAN)
        self.write(".github/workflows/ci-scope.yml")
        self.route(self.merge(), "false")

    def test_existing_contract(self):
        schema = "docs/phase-56/process-flow-v1.schema.json"
        self.write(schema, '{"type":"object","additionalProperties":false}')
        self.git("add", schema)
        self.git("commit", "-qm", "add schema")
        self.base = self.git("rev-parse", "HEAD")
        self.git("branch", "-f", "main", self.base)
        self.write(schema, '{"type":"object","additionalProperties":false,"description":"change"}')
        self.route(self.merge(), "false")

    def test_conflicted_document(self):
        self.write(PLAN, "# Merge\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> proposal\n")
        self.route(self.merge(), "invalid")

    def test_deleted_doc(self):
        (self.repo / PLAN).unlink()
        self.route(self.merge(), "false")

    def test_symlink(self):
        (self.repo / "docs/phase-56/link.md").symlink_to("../../src/main.ts")
        self.route(self.merge(), "false")

    def test_executable_doc(self):
        (self.repo / PLAN).chmod(0o755)
        self.route(self.merge(), "false")

    def test_empty_diff(self):
        self.route(self.merge(), "false")

    def test_invalid_docs_must_fail(self):
        self.write("docs/phase-56/traceability-matrix.csv", "id,name\n1,first\n1,duplicate\n")
        self.route(self.merge(), "invalid")


if __name__ == "__main__":
    unittest.main()
