# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital

"""Cross-language conformance tests for SDK v2 handoff & delivery-result contract."""

from __future__ import annotations

import json
import pathlib
import unittest

from agent_os_bridge import (
    SDK_V2_HANDOFF_RESULT_SCHEMA,
    evaluate_sdk_v2_delivery_result,
    evaluate_sdk_v2_handoff,
)


class TestSdkV2HandoffResultConformance(unittest.TestCase):
    def test_handoff_golden_vectors_parity(self) -> None:
        repo_root = pathlib.Path(__file__).resolve().parents[4]
        vec_path = repo_root / "spec" / "conformance" / "sdk-v2-handoff-result-v1.json"
        doc = json.loads(vec_path.read_text(encoding="utf-8"))
        self.assertEqual(doc["schemaVersion"], SDK_V2_HANDOFF_RESULT_SCHEMA)
        self.assertGreaterEqual(len(doc["vectors"]), 10)
        for key, value in [("confirmed", "false"), ("inheritedAuthorityKeys", "wallet"), ("billingChangeApproved", 1)]:
            malformed = {**doc["vectors"][0]["request"], key: value}
            self.assertEqual(evaluate_sdk_v2_handoff(malformed).code, "INVALID_HANDOFF_REQUEST")
        for v in doc["vectors"]:
            got = evaluate_sdk_v2_handoff(v["request"])
            exp = v["expected"]
            self.assertEqual(got.allowed, exp["allowed"], f"{v['id']} allowed mismatch")
            self.assertEqual(got.code, exp["code"], f"{v['id']} code mismatch")
            self.assertEqual(
                got.negotiated_resume_mode,
                exp["negotiatedResumeMode"],
                f"{v['id']} negotiatedResumeMode mismatch",
            )

    def test_delivery_result_golden_vectors_via_sdk_v2(self) -> None:
        repo_root = pathlib.Path(__file__).resolve().parents[4]
        vec_path = repo_root / "spec" / "conformance" / "delivery-record-v1.json"
        doc = json.loads(vec_path.read_text(encoding="utf-8"))
        for v in doc["vectors"]:
            res = evaluate_sdk_v2_delivery_result(
                v["envelope"],
                trusted_public_keys=v["trustedPublicKeys"],
                now=v["now"],
                max_check_age_seconds=v["maxCheckAgeSeconds"],
                reproduced_artifact_sha256=v.get("reproducedArtifactSha256"),
            )
            self.assertEqual(res["overall_acceptable"], v["expected"]["overall_acceptable"], f"{v['id']} mismatch")
            self.assertEqual(res["verdicts"], v["expected"]["verdicts"], f"{v['id']} verdicts mismatch")

    def test_formal_kernel_v11_traces_replayed_against_python_budget_ledger(self) -> None:
        from agent_os_bridge import GovernBudgetLedger, govern

        repo_root = pathlib.Path(__file__).resolve().parents[4]
        trace_path = repo_root / "spec" / "formal" / "policy-kernel-v1.1-traces.json"
        doc = json.loads(trace_path.read_text(encoding="utf-8"))
        self.assertTrue(doc["modelProofDoesNotReplaceRuntimeChecks"])
        # Replay BT-01 last-dollar mutual exclusion ($0.50 + two racing $0.50 against $1.00 cap)
        bt01 = next(t for t in doc["budgetTraces"] if t["id"] == "BT-01-last-dollar-mutual-exclusion")
        cap_usd = bt01["capMicroUsd"] / 1_000_000.0
        ledger = GovernBudgetLedger(max_spend_usd=cap_usd, scope="shared")
        w1 = govern(lambda x: x, tool_name="w1_call", policy={"allowedTools": ["w1_call"], "maxSpendUsd": cap_usd}, budget_ledger=ledger)
        w2 = govern(lambda x: x, tool_name="w2_call", policy={"allowedTools": ["w2_call"], "maxSpendUsd": cap_usd}, budget_ledger=ledger)
        self.assertTrue(w1("init", spend_usd=0.50)["ok"])
        r1 = w1("race1", spend_usd=0.50)
        r2 = w2("race2", spend_usd=0.50)
        winners = int(bool(r1["ok"])) + int(bool(r2["ok"]))
        self.assertEqual(winners, bt01["expectRaceWinners"])
        self.assertAlmostEqual(ledger.spent_usd, bt01["expectFinalCommittedMicroUsd"] / 1_000_000.0, places=6)


if __name__ == "__main__":
    unittest.main()
