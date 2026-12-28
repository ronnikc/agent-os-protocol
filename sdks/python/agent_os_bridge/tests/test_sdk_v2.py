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


if __name__ == "__main__":
    unittest.main()
