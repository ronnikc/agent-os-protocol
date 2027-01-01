# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital

"""Independent pure-stdlib Python conformance & CLI tests for Delivery Record v1.0."""

from __future__ import annotations

import copy
import json
import pathlib
import tempfile
import unittest

from agent_os_bridge import (
    verify_delivery_record_cross_org,
    verify_delivery_record_cross_org_json,
)
from agent_os_bridge.delivery_record import main as delivery_cli_main


class TestDeliveryRecordV1Conformance(unittest.TestCase):
    def _load_vectors(self) -> dict:
        repo_root = pathlib.Path(__file__).resolve().parents[4]
        vec_path = repo_root / "spec" / "conformance" / "delivery-record-v1.json"
        return json.loads(vec_path.read_text(encoding="utf-8"))

    def test_all_golden_vectors_match_byte_for_byte(self) -> None:
        doc = self._load_vectors()
        self.assertGreaterEqual(len(doc["vectors"]), 10)
        for v in doc["vectors"]:
            res = verify_delivery_record_cross_org(
                v["envelope"],
                trusted_public_keys=v["trustedPublicKeys"],
                now=v["now"],
                max_check_age_seconds=v["maxCheckAgeSeconds"],
                reproduced_artifact_sha256=v.get("reproducedArtifactSha256"),
            )
            exp = v["expected"]
            self.assertEqual(res["overall_acceptable"], exp["overall_acceptable"], f"{v['id']} overall mismatch")
            self.assertEqual(res["verdicts"], exp["verdicts"], f"{v['id']} verdicts mismatch")
            for code in exp["required_reason_codes"]:
                self.assertIn(code, res["reason_codes"], f"{v['id']} missing reason code {code}")
            self.assertFalse(res["executed_bundled_code"])
            self.assertFalse(res["made_network_calls"])
            self.assertIn("signer_revocation_status", res["requires_live_lookup"])

    def test_empty_trusted_keys_fails_closed_untrusted(self) -> None:
        doc = self._load_vectors()
        valid_vec = doc["vectors"][0]
        res = verify_delivery_record_cross_org(
            valid_vec["envelope"],
            trusted_public_keys=[],
            now=valid_vec["now"],
            max_check_age_seconds=valid_vec["maxCheckAgeSeconds"],
        )
        self.assertFalse(res["overall_acceptable"])
        self.assertEqual(res["verdicts"]["integrity"], "untrusted")
        self.assertIn("DELIVERY_SIGNER_UNTRUSTED", res["reason_codes"])

    def test_secret_leak_rejected_fail_closed(self) -> None:
        doc = self._load_vectors()
        tampered = copy.deepcopy(doc["vectors"][0]["envelope"])
        tampered["record"]["open_items"].append({"kind": "recovery", "summary": "leaked sk-secret1234567890abcdef"})
        res = verify_delivery_record_cross_org(
            tampered,
            trusted_public_keys=doc["vectors"][0]["trustedPublicKeys"],
            now=doc["vectors"][0]["now"],
        )
        self.assertFalse(res["overall_acceptable"])
        self.assertIn("DELIVERY_SECRET_LEAK_DETECTED", res["reason_codes"])

    def test_cli_offline_exit_codes(self) -> None:
        doc = self._load_vectors()
        valid_vec = doc["vectors"][0]
        tampered_vec = next(v for v in doc["vectors"] if v["id"] == "DR-04-tampered-bytes")
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            key_file = tmp_dir / "trusted.pem"
            valid_file = tmp_dir / "valid.json"
            tampered_file = tmp_dir / "tampered.json"
            key_file.write_text(valid_vec["trustedPublicKeys"][0], encoding="utf-8")
            valid_file.write_text(json.dumps(valid_vec["envelope"]), encoding="utf-8")
            tampered_file.write_text(json.dumps(tampered_vec["envelope"]), encoding="utf-8")

            rc_ok = delivery_cli_main([
                str(valid_file),
                "--trusted-key",
                str(key_file),
                "--now",
                valid_vec["now"],
                "--max-age-seconds",
                str(valid_vec["maxCheckAgeSeconds"]),
                "--json",
            ])
            self.assertEqual(rc_ok, 0)

            rc_bad = delivery_cli_main([
                str(tampered_file),
                "--trusted-key",
                str(key_file),
                "--now",
                tampered_vec["now"],
                "--max-age-seconds",
                str(tampered_vec["maxCheckAgeSeconds"]),
                "--json",
            ])
            self.assertEqual(rc_bad, 1)


class TestDeliveryRecordV11Conformance(unittest.TestCase):
    def _load_v11_vectors(self) -> dict:
        repo_root = pathlib.Path(__file__).resolve().parents[4]
        vec_path = repo_root / "spec" / "conformance" / "delivery-record-v1.1.json"
        return json.loads(vec_path.read_text(encoding="utf-8"))

    def test_all_v11_golden_vectors_match_byte_for_byte(self) -> None:
        doc = self._load_v11_vectors()
        self.assertEqual(doc["schemaVersion"], "agent-os/delivery-record-conformance/v1.1")
        self.assertGreaterEqual(len(doc["vectors"]), 20)
        for v in doc["vectors"]:
            if "rawJson" in v:
                res = verify_delivery_record_cross_org_json(
                    v["rawJson"],
                    trusted_public_keys=v["trustedPublicKeys"],
                    now=v["now"],
                    max_check_age_seconds=v["maxCheckAgeSeconds"],
                    reproduced_artifact_sha256=v.get("reproducedArtifactSha256"),
                )
            else:
                res = verify_delivery_record_cross_org(
                    v["envelope"],
                    trusted_public_keys=v["trustedPublicKeys"],
                    now=v["now"],
                    max_check_age_seconds=v["maxCheckAgeSeconds"],
                    reproduced_artifact_sha256=v.get("reproducedArtifactSha256"),
                )
            exp = v["expected"]
            self.assertEqual(res["overall_acceptable"], exp["overall_acceptable"], f"{v['id']} overall mismatch ({res['reason_codes']})")
            self.assertEqual(res["verdicts"], exp["verdicts"], f"{v['id']} verdicts mismatch ({res['reason_codes']})")
            for code in exp["required_reason_codes"]:
                self.assertIn(code, res["reason_codes"], f"{v['id']} missing reason code {code}")
            self.assertFalse(res["executed_bundled_code"])
            self.assertFalse(res["made_network_calls"])
            self.assertIn("signer_revocation_status", res["requires_live_lookup"])

    def test_cli_v11_valid_and_duplicate_key_refusal(self) -> None:
        doc = self._load_v11_vectors()
        valid_vec = next(v for v in doc["vectors"] if v["id"] == "DR11-01-valid-full")
        dup_vec = next(v for v in doc["vectors"] if v["id"] == "DR11-13-duplicate-json-key")
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = pathlib.Path(tmp)
            key_file = tmp_dir / "trusted.pem"
            valid_file = tmp_dir / "valid-v11.json"
            dup_file = tmp_dir / "dup-v11.json"
            key_file.write_text(valid_vec["trustedPublicKeys"][0], encoding="utf-8")
            valid_file.write_text(json.dumps(valid_vec["envelope"]), encoding="utf-8")
            dup_file.write_text(dup_vec["rawJson"], encoding="utf-8")

            rc_ok = delivery_cli_main([
                str(valid_file),
                "--trusted-key",
                str(key_file),
                "--now",
                valid_vec["now"],
                "--max-age-seconds",
                str(valid_vec["maxCheckAgeSeconds"]),
                "--json",
            ])
            self.assertEqual(rc_ok, 0)

            rc_dup = delivery_cli_main([
                str(dup_file),
                "--trusted-key",
                str(key_file),
                "--now",
                dup_vec["now"],
                "--max-age-seconds",
                str(dup_vec["maxCheckAgeSeconds"]),
                "--json",
            ])
            self.assertEqual(rc_dup, 1)


if __name__ == "__main__":
    unittest.main()
