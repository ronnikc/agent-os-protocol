# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital

import json
import pathlib
import unittest

from agent_os_bridge import (
    GOVERN_MEDIATION_BOUNDARY,
    evaluate_govern_policy,
    govern,
)

VECTORS_PATH = (
    pathlib.Path(__file__).resolve().parents[4]
    / "spec"
    / "conformance"
    / "govern-policy-v1.json"
)


class TestGovernPolicyConformance(unittest.TestCase):
    def test_all_golden_vectors_match_authoritative_contract(self) -> None:
        doc = json.loads(VECTORS_PATH.read_text(encoding="utf-8"))
        self.assertEqual(doc["mediationBoundary"], GOVERN_MEDIATION_BOUNDARY)
        vectors = doc["vectors"]
        self.assertGreaterEqual(len(vectors), 12)
        for v in vectors:
            got = evaluate_govern_policy(v["policy"], v["invocation"])
            exp = v["expected"]
            self.assertEqual(got.allowed, exp["allowed"], f'{v["id"]}: allowed mismatch')
            self.assertEqual(got.code, exp["code"], f'{v["id"]}: code mismatch')
            self.assertEqual(
                got.requires_approval,
                exp["requiresApproval"],
                f'{v["id"]}: requiresApproval mismatch',
            )

    def test_two_line_dropin_govern_and_revoke(self) -> None:
        calls = []

        def read_file(path: str) -> str:
            calls.append(path)
            return f"content:{path}"

        safe_read = govern(
            read_file,
            tool_name="read_file",
            policy={
                "defaultEffect": "deny",
                "maxSpendUsd": 0,
                "allowedTools": ["read_file"],
                "deniedResourcePrefixes": [".env", "~/.ssh"],
            },
        )
        ok = safe_read("src/app.py", resource="workspace:src/app.py")
        self.assertTrue(ok["ok"])
        self.assertEqual(ok["result"], "content:src/app.py")

        blocked = safe_read(".env", resource=".env")
        self.assertFalse(blocked["ok"])
        self.assertEqual(blocked["code"], "RESOURCE_DENIED")

        safe_read.revoke()
        after_kill = safe_read("src/app.py", resource="workspace:src/app.py")
        self.assertFalse(after_kill["ok"])
        self.assertEqual(after_kill["code"], "KILL_SWITCH_ACTIVE")
        self.assertEqual(len(calls), 1)


if __name__ == "__main__":
    unittest.main()
