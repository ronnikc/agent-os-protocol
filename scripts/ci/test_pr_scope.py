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
PAGE = "apps/website/index.html"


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
        self.write(PAGE, "<h1>Before</h1>")
        self.write("apps/website/old.zip", "old")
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
            self.assertEqual(output.read_text().splitlines(), [
                "docs_only=" + ("true" if expected == "docs" else "false"),
                "content_only=" + ("true" if expected == "content" else "false")])

    def test_roadmap_and_both_registers(self):
        self.write(PLAN)
        self.write("docs/roadmap-v8.1-to-v9.0.md")
        self.write("docs/phase-57/sprint-57.0.0-contract.md")
        for name in ["traceability-matrix", "evidence-register"]:
            self.write(f"docs/phase-56/{name}.csv", 'id,name\n1,"quoted, text"\n')
        self.write("docs/phase-56/process-flow-v1.schema.json",
                   '{"type":"object","additionalProperties":false}')
        env = self.merge()
        self.route(env, "docs")
        for event in ["push", "workflow_call", "schedule", "workflow_dispatch", "merge_group"]:
            self.route({**env, "GITHUB_EVENT_NAME": event}, "full")
        for field in ["BASE_SHA", "HEAD_SHA", "GITHUB_SHA"]:
            self.route({**env, field: "0" * 40}, "full")
        self.route({**env, "BASE_SHA": ""}, "full")

    def test_large_mixed_diff(self):
        for i in range(305):
            self.write(f"docs/phase-56/plan-{i}.md")
        self.write("src/main.ts", "changed")
        self.route(self.merge(), "full")

    def test_rename_into_docs(self):
        self.git("mv", "src/main.ts", "docs/phase-56/moved.md")
        self.route(self.merge(), "full")

    def test_non_document(self):
        for path in [".github/workflows/verify.yml", "package-lock.json", "docs/phase-56/task.py",
                     "docs/phase-56/x.md\nagent.ts", "docs/phase-56/fixture.json",
                     "docs/phase-43/evidence-register.csv", "AGENTS.md", "RELEASING.md"]:
            with self.subTest(path=path):
                self.write(path)
                self.route(self.merge(), "full")
                self.git("reset", "--hard", self.base)
                self.git("switch", "-qC", "proposal")

    def test_mixed_workflow_and_plan(self):
        self.write(PLAN)
        self.write(".github/workflows/ci-scope.yml")
        self.route(self.merge(), "full")

    def test_existing_contract(self):
        schema = "docs/phase-56/process-flow-v1.schema.json"
        self.write(schema, '{"type":"object","additionalProperties":false}')
        self.git("add", schema)
        self.git("commit", "-qm", "add schema")
        self.base = self.git("rev-parse", "HEAD")
        self.git("branch", "-f", "main", self.base)
        self.write(schema, '{"type":"object","additionalProperties":false,"description":"change"}')
        self.route(self.merge(), "full")

    def test_conflicted_document(self):
        self.write(PLAN, "# Merge\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> proposal\n")
        self.route(self.merge(), "invalid")

    def test_deleted_doc(self):
        (self.repo / PLAN).unlink()
        self.route(self.merge(), "content")

    def test_symlink(self):
        (self.repo / "docs/phase-56/link.md").symlink_to("../../src/main.ts")
        self.route(self.merge(), "full")

    def test_executable_doc(self):
        (self.repo / PLAN).chmod(0o755)
        self.route(self.merge(), "full")

    def test_empty_diff(self):
        self.route(self.merge(), "full")

    def test_invalid_docs_must_fail(self):
        self.write("docs/phase-56/traceability-matrix.csv", "id,name\n1,first\n1,duplicate\n")
        self.route(self.merge(), "invalid")

    def content(self):
        self.write(PAGE, "<h1>After</h1>")
        self.write("apps/website/images/new.webp", "picture")
        self.write("apps/website/post.md")
        self.write("apps/agent-wallet-relay/mcp.ts", "export {}")
        (self.repo / "apps/website/old.zip").unlink()
        for name in ["README.md", "CHANGELOG.md", "docs/hosted-panel.md", "docs/phase-42/README.md", PLAN]:
            self.write(name)

    def test_content(self):
        self.content()
        self.route(self.merge(), "content")

    def test_content_with_anything_else(self):
        for path in ["AGENTS.md", "docs/phase-43/register.csv", "docs/task.py", "package.json", "packages/core/src/index.ts", "scripts/ci/content_checks.py",
                     ".github/workflows/deploy.yml", "agent-os/scripts/verify-ui.ts", "deploy/ecosystem.config.cjs",
                     "apps/websites/index.html", "apps/wallet-signer/server.ts", "apps/website/proof-pack/proof.json",
                     "apps/website/.env", "apps/website/a b.html"]:
            with self.subTest(path=path):
                self.content()
                self.write(path)
                self.route(self.merge(), "full")
                self.git("reset", "--hard", self.base)
                self.git("switch", "-qC", "proposal")

    def test_content_symlink_or_executable(self):
        self.write(PAGE)
        (self.repo / PAGE).chmod(0o755)
        self.route(self.merge(), "full")
        self.git("switch", "-qC", "proposal", self.base)
        (self.repo / "apps/website/link.html").symlink_to("../../src/main.ts")
        self.route(self.merge(), "full")

    def test_moved_into_content(self):
        self.git("mv", "src/main.ts", "apps/website/main.ts")
        self.route(self.merge(), "full")

    def deployment(self, verified):
        return dict(VERIFIED_SHA=verified, GITHUB_SHA=self.git("rev-parse", "HEAD"),
                    GITHUB_EVENT_NAME="push", GITHUB_REF="refs/heads/main")

    def test_deployment_of_content(self):
        self.content()
        self.merge()
        env = self.deployment(self.base)
        self.route(env, "content")
        for change in [{"GITHUB_REF": "refs/tags/v9.9.9"}, {"GITHUB_EVENT_NAME": "workflow_dispatch"},
                       {"VERIFIED_SHA": ""}, {"VERIFIED_SHA": "0" * 40}, {"VERIFIED_SHA": "main"},
                       {"GITHUB_SHA": self.base}]:
            with self.subTest(change=change):
                self.route({**env, **change}, "full")
        self.route(self.deployment(env["GITHUB_SHA"]), "full")

    def test_deployment_after_a_cancelled_one(self):
        # The code change was pushed first and its run was cancelled, so nobody verified it.
        self.write("src/main.ts", "changed")
        self.merge()
        unverified = self.git("rev-parse", "HEAD")
        self.git("switch", "-qC", "proposal")
        self.content()
        self.merge()
        self.route(self.deployment(self.base), "full")
        self.route(self.deployment(unverified), "content")

    def test_deployment_of_documents(self):
        self.write(PLAN)
        self.merge()
        self.route(self.deployment(self.base), "content")


if __name__ == "__main__":
    unittest.main()
