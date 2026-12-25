# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital

"""Cross-language conformance & adversarial security tests for Python 2-line govern() SDK."""

from __future__ import annotations

import concurrent.futures
import datetime
import json
import math
import pathlib
import unittest

from agent_os_bridge import (
    GOVERN_MEDIATION_BOUNDARY,
    GovernBudgetLedger,
    LocalGovernanceBridge,
    evaluate_govern_policy,
    govern,
)


class TestGovernPolicyConformance(unittest.TestCase):
    def test_golden_vectors_exact_parity(self) -> None:
        repo_root = pathlib.Path(__file__).resolve().parents[4]
        vec_path = repo_root / "spec" / "conformance" / "govern-policy-v1.json"
        doc = json.loads(vec_path.read_text(encoding="utf-8"))
        self.assertEqual(doc["mediationBoundary"], GOVERN_MEDIATION_BOUNDARY)
        self.assertGreaterEqual(len(doc["vectors"]), 20)
        for v in doc["vectors"]:
            got = evaluate_govern_policy(v["policy"], v["invocation"])
            exp = v["expected"]
            self.assertEqual(got.allowed, exp["allowed"], f"{v['id']} allowed mismatch")
            self.assertEqual(got.code, exp["code"], f"{v['id']} code mismatch")
            self.assertEqual(got.requires_approval, exp["requiresApproval"], f"{v['id']} requiresApproval mismatch")

    def test_nan_and_inf_fail_closed(self) -> None:
        self.assertEqual(evaluate_govern_policy({"maxSpendUsd": math.nan}, {"tool": "t"}).code, "INVALID_POLICY")
        self.assertEqual(evaluate_govern_policy({"maxSpendUsd": math.inf}, {"tool": "t"}).code, "INVALID_POLICY")
        self.assertEqual(evaluate_govern_policy({"maxSpendUsd": 10}, {"tool": "t", "cumulativeSpendUsd": math.nan}).code, "INVALID_SPEND_AMOUNT")
        self.assertEqual(evaluate_govern_policy({"maxSpendUsd": 10}, {"tool": "t", "spendUsd": math.inf}).code, "INVALID_SPEND_AMOUNT")

    def test_two_line_dropin_policy_mutation_immunity_and_revoke(self) -> None:
        calls = 0

        def read_file(path: str) -> str:
            nonlocal calls
            calls += 1
            return f"ok:{path}"

        mutable_policy = {
            "defaultEffect": "deny",
            "maxSpendUsd": 0,
            "allowedTools": ["read_file"],
            "deniedResourcePrefixes": [".env", "~/.ssh"],
        }
        safe_read = govern(read_file, policy=mutable_policy)

        # Mutate caller's policy after wrapping — must have ZERO effect!
        mutable_policy["allowedTools"].append("shell.exec")
        mutable_policy["deniedResourcePrefixes"].clear()
        mutable_policy["maxSpendUsd"] = 9999

        r_ok = safe_read("src/main.py", resource="workspace:src/main.py")
        self.assertTrue(r_ok["ok"])
        self.assertEqual(r_ok["result"], "ok:src/main.py")

        # Denied secret still blocked despite caller mutation; callback never executed
        r_deny = safe_read(".env", resource=".env")
        self.assertFalse(r_deny["ok"])
        self.assertEqual(r_deny["code"], "RESOURCE_DENIED")

        # Positive spend still blocked ($0 cap preserved despite mutation)
        r_spend = safe_read("src/main.py", resource="workspace:src/main.py", spend_usd=0.01)
        self.assertFalse(r_spend["ok"])
        self.assertEqual(r_spend["code"], "SPEND_CAP_EXCEEDED")

        safe_read.revoke()
        r_kill = safe_read("src/main.py", resource="workspace:src/main.py")
        self.assertFalse(r_kill["ok"])
        self.assertEqual(r_kill["code"], "KILL_SWITCH_ACTIVE")
        self.assertEqual(calls, 1)

    def test_concurrent_spend_atomic_ledger_never_exceeds_cap(self) -> None:
        ledger = GovernBudgetLedger(max_spend_usd=1.0, scope="shared")
        executed = 0

        def charge(idx: int) -> int:
            nonlocal executed
            executed += 1
            return idx

        tool_a = govern(charge, tool_name="pay_a", policy={"allowedTools": ["pay_a"], "maxSpendUsd": 1.0}, budget_ledger=ledger)
        tool_b = govern(charge, tool_name="pay_b", policy={"allowedTools": ["pay_b"], "maxSpendUsd": 1.0}, budget_ledger=ledger)

        def run_one(i: int) -> bool:
            fn = tool_a if i % 2 == 0 else tool_b
            return bool(fn(i, spend_usd=0.30)["ok"])

        with concurrent.futures.ThreadPoolExecutor(max_workers=10) as ex:
            results = list(ex.map(run_one, range(20)))

        # 1.00 USD cap with 0.30 USD per call => AT MOST 3 calls succeed (0.90 <= 1.00, 4th = 1.20 > 1.00)
        self.assertEqual(sum(1 for r in results if r), 3)
        self.assertEqual(executed, 3)
        self.assertAlmostEqual(ledger.spent_usd, 0.90, places=6)

    def test_untrusted_or_forged_receipt_fails_closed(self) -> None:
        called = 0

        def push(branch: str) -> str:
            nonlocal called
            called += 1
            return branch

        # No trusted_public_keys => fails closed even with a receipt object
        unpinned = govern(push, tool_name="git.push", policy={"allowedTools": ["git.push"], "approvalRequiredTools": ["git.push"]})
        fake_receipt = {
            "payload": {
                "version": 1,
                "request_id": "req-1",
                "lobby_id": "local",
                "decision": "approved",
                "agent_id": "py",
                "terms_digest": "0" * 64,
                "decided_by": "did:ccd:human:a",
                "decided_at": datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z"),
            },
            "payload_digest": "0" * 64,
            "signer": {"scheme": "ed25519", "id": "did:ccd:human:a", "public_key": "00" * 32},
            "signature": "00" * 64,
        }
        r = unpinned("feat", decision_receipt=fake_receipt)
        self.assertFalse(r["ok"])
        self.assertEqual(r["code"], "NO_TRUSTED_SIGNERS_CONFIGURED")
        self.assertEqual(called, 0)

        # Pinned to real trusted key but wrong signature => rejected
        pinned = govern(
            push,
            tool_name="git.push",
            policy={"allowedTools": ["git.push"], "approvalRequiredTools": ["git.push"]},
            trusted_public_keys=["11" * 32],
        )
        r2 = pinned("feat", decision_receipt=fake_receipt)
        self.assertFalse(r2["ok"])
        self.assertNotEqual(r2["code"], "ALLOWED_WITH_RECEIPT")
        self.assertEqual(called, 0)

    def test_wave_c_salami_slicing_overflow_null_and_gv01_priority(self) -> None:
        # Sub-micro-USD positive spend MUST NEVER round to 0 and bypass $0 Browse-Only cap
        d_salami = evaluate_govern_policy(
            {"maxSpendUsd": 0, "allowedTools": ["pay_x402"]},
            {"tool": "pay_x402", "spendUsd": 0.0000004},
        )
        self.assertFalse(d_salami.allowed)
        self.assertEqual(d_salami.code, "SPEND_CAP_EXCEEDED")

        # Huge finite float / bigint MUST fail closed INVALID_POLICY / INVALID_SPEND_AMOUNT without OverflowError
        self.assertEqual(evaluate_govern_policy({"maxSpendUsd": 1e305}, {"tool": "t"}).code, "INVALID_POLICY")
        self.assertEqual(evaluate_govern_policy({"maxSpendUsd": 10**400}, {"tool": "t"}).code, "INVALID_POLICY")
        self.assertEqual(evaluate_govern_policy({"maxSpendUsd": 10}, {"tool": "t", "spendUsd": 1e305}).code, "INVALID_SPEND_AMOUNT")

        # Explicit None spendUsd normalizes cleanly to 0 across all 4 SDKs
        d_null = evaluate_govern_policy({"allowedTools": ["read_file"]}, {"tool": "read_file", "spendUsd": None})
        self.assertTrue(d_null.allowed)

        # GV-01: revoked handle returns KILL_SWITCH_ACTIVE BEFORE receipt verification or remote HTTP
        called = 0

        def push(branch: str) -> str:
            nonlocal called
            called += 1
            return branch

        tool = govern(
            push,
            tool_name="git.push",
            policy={"allowedTools": ["git.push"], "approvalRequiredTools": ["git.push"]},
            approval_server_url="http://127.0.0.1:1",
        )
        tool.revoke()
        res = tool("main", decision_receipt={"payload": {}})
        self.assertFalse(res["ok"])
        self.assertEqual(res["code"], "KILL_SWITCH_ACTIVE")
        self.assertEqual(called, 0)


if __name__ == "__main__":
    unittest.main()
