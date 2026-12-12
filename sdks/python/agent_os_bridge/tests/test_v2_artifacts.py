# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 R Digital

import json
from pathlib import Path
import unittest

from agent_os_bridge import (
    verify_agent_passport_v2,
    verify_execution_attestation_v12,
)

VECTORS_DIR = Path(__file__).resolve().parents[4] / "spec" / "v2" / "vectors"


class TestOpenProtocolV2Vectors(unittest.TestCase):
    def test_agent_passport_v2_vectors(self) -> None:
        valid_doc = json.loads((VECTORS_DIR / "agent-passport-v2-valid.json").read_text(encoding="utf-8"))
        ok, digest = verify_agent_passport_v2(
            valid_doc["passport"], [valid_doc["trustedIssuerPublicKeyPem"]]
        )
        self.assertTrue(ok, f"Expected valid passport, got: {digest}")
        self.assertEqual(digest, valid_doc["passport"]["passportDigest"])

        # Fails closed when no trusted issuers are configured
        ok_untrusted, code = verify_agent_passport_v2(valid_doc["passport"], [])
        self.assertFalse(ok_untrusted)
        self.assertEqual(code, "NO_TRUSTED_SIGNERS_CONFIGURED")

        tampered_doc = json.loads((VECTORS_DIR / "agent-passport-v2-tampered.json").read_text(encoding="utf-8"))
        ok_bad, _ = verify_agent_passport_v2(
            tampered_doc["passport"], [tampered_doc["trustedIssuerPublicKeyPem"]]
        )
        self.assertFalse(ok_bad)

    def test_execution_attestation_v12_vectors(self) -> None:
        valid_doc = json.loads((VECTORS_DIR / "execution-attestation-v1.2-valid.json").read_text(encoding="utf-8"))
        ok, digest = verify_execution_attestation_v12(
            valid_doc["attestation"], [valid_doc["trustedPublicKeyPem"]]
        )
        self.assertTrue(ok, f"Expected valid attestation, got: {digest}")
        self.assertEqual(digest, valid_doc["attestation"]["payload_digest"])

        tampered_doc = json.loads((VECTORS_DIR / "execution-attestation-v1.2-tampered.json").read_text(encoding="utf-8"))
        ok_bad, _ = verify_execution_attestation_v12(
            tampered_doc["attestation"], [tampered_doc["trustedPublicKeyPem"]]
        )
        self.assertFalse(ok_bad)


if __name__ == "__main__":
    unittest.main()
