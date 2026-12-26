// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

//! Optional NIST FIPS-203 (`ML-KEM-768`), FIPS-204 (`ML-DSA-65`), and FIPS-205
//! (`SLH-DSA-SHA2-128s`) companion verifier implementing Agent OS Open Protocol v1.2.

use base64::{engine::general_purpose, Engine as _};
use fips203::ml_kem_768;
use fips203::traits::{Decaps, Encaps, KeyGen, SerDes as KemSerDes};
use fips204::ml_dsa_65;
use fips204::traits::{SerDes as DsaSerDes, Verifier as DsaVerifier};
use fips205::slh_dsa_sha2_128s;
use fips205::traits::{SerDes as SlhSerDes, Verifier as SlhVerifier};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const PQ_COSIG_DOMAIN_PREFIX: &str = "agent-os-pq-cosig-v1:";
pub const PQ_DELEGATION_DOMAIN_PREFIX: &str = "agent-os-pq-delegation-v1:";
pub const PQ_PACK_DOMAIN_PREFIX: &str = "agent-os-pq-pack-v1:";
pub const PQ_AUDIT_DOMAIN_PREFIX: &str = "agent-os-pq-audit-v1:";
pub const PQ_ID_HANDOFF_DOMAIN_PREFIX: &str = "agent-os-pq-id-handoff-v1:";

pub const CODE_PQ_DOWNGRADE_REJECTED: &str = "PQ_DOWNGRADE_REJECTED";
pub const CODE_PQ_DIGEST_BINDING_MISMATCH: &str = "PQ_DIGEST_BINDING_MISMATCH";
pub const CODE_UNTRUSTED_PQ_SIGNER: &str = "UNTRUSTED_PQ_SIGNER";
pub const CODE_PQ_COSIGNATURE_INVALID: &str = "PQ_COSIGNATURE_INVALID";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PqCosignatureEnvelope {
    pub algorithm: String,
    pub nist_fips: String,
    pub domain_prefix: String,
    pub classical_payload_digest: String,
    pub public_key_base64_url: String,
    pub signature_base64_url: String,
    pub signed_at: String,
}

#[derive(Debug, Clone, Default)]
pub struct VerifyPqOptions {
    pub require_pq: bool,
    pub trusted_pq_key_hashes: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct VerifyPqResult {
    pub valid: bool,
    pub has_pq: bool,
    pub pq_verified: bool,
    pub pq_key_sha256: Option<String>,
    pub code: Option<String>,
    pub reason: Option<String>,
}

pub fn compute_pq_public_key_sha256(raw_pub_key: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(raw_pub_key);
    hex::encode(h.finalize())
}

pub fn compute_pq_signing_bytes(domain_prefix: &str, artifact_digest: &str) -> Vec<u8> {
    format!("{}{}", domain_prefix, artifact_digest.trim().to_lowercase()).into_bytes()
}

pub fn verify_ml_dsa_65(raw_pub_key: &[u8], message: &[u8], signature: &[u8]) -> bool {
    let pk_arr: [u8; ml_dsa_65::PK_LEN] = match raw_pub_key.try_into() {
        Ok(a) => a,
        Err(_) => return false,
    };
    let sig_arr: [u8; ml_dsa_65::SIG_LEN] = match signature.try_into() {
        Ok(a) => a,
        Err(_) => return false,
    };
    let pk = match ml_dsa_65::PublicKey::try_from_bytes(pk_arr) {
        Ok(k) => k,
        Err(_) => return false,
    };
    pk.verify(message, &sig_arr, &[])
}

pub fn verify_slh_dsa_sha2_128s(raw_pub_key: &[u8], message: &[u8], signature: &[u8]) -> bool {
    let pk_arr: [u8; slh_dsa_sha2_128s::PK_LEN] = match raw_pub_key.try_into() {
        Ok(a) => a,
        Err(_) => return false,
    };
    let sig_arr: [u8; slh_dsa_sha2_128s::SIG_LEN] = match signature.try_into() {
        Ok(a) => a,
        Err(_) => return false,
    };
    let pk = match slh_dsa_sha2_128s::PublicKey::try_from_bytes(pk_arr) {
        Ok(k) => k,
        Err(_) => return false,
    };
    pk.verify(message, &sig_arr, &[])
}

pub fn verify_pq_cosignature_envelope(
    expected_digest: &str,
    expected_domain_prefix: &str,
    envelope: Option<&PqCosignatureEnvelope>,
    options: &VerifyPqOptions,
) -> VerifyPqResult {
    let env = match envelope {
        Some(e) => e,
        None => {
            if options.require_pq {
                return VerifyPqResult {
                    valid: false,
                    has_pq: false,
                    pq_verified: false,
                    pq_key_sha256: None,
                    code: Some(CODE_PQ_DOWNGRADE_REJECTED.to_string()),
                    reason: Some("Hybrid PQ co-signature required by policy but absent.".to_string()),
                };
            }
            return VerifyPqResult {
                valid: true,
                has_pq: false,
                pq_verified: false,
                pq_key_sha256: None,
                code: None,
                reason: None,
            };
        }
    };

    if env.domain_prefix != expected_domain_prefix {
        return VerifyPqResult {
            valid: false,
            has_pq: true,
            pq_verified: false,
            pq_key_sha256: None,
            code: Some(CODE_PQ_COSIGNATURE_INVALID.to_string()),
            reason: Some("Unexpected PQ domainPrefix.".to_string()),
        };
    }

    let norm_expected = expected_digest.trim().to_lowercase();
    if env.classical_payload_digest.trim().to_lowercase() != norm_expected {
        return VerifyPqResult {
            valid: false,
            has_pq: true,
            pq_verified: false,
            pq_key_sha256: None,
            code: Some(CODE_PQ_DIGEST_BINDING_MISMATCH.to_string()),
            reason: Some("classicalPayloadDigest does not match artifact digest.".to_string()),
        };
    }

    let pub_bytes = match general_purpose::URL_SAFE_NO_PAD.decode(env.public_key_base64_url.trim()) {
        Ok(b) if !b.is_empty() => b,
        _ => {
            return VerifyPqResult {
                valid: false,
                has_pq: true,
                pq_verified: false,
                pq_key_sha256: None,
                code: Some(CODE_PQ_COSIGNATURE_INVALID.to_string()),
                reason: Some("Invalid base64url publicKeyBase64Url.".to_string()),
            };
        }
    };
    let sig_bytes = match general_purpose::URL_SAFE_NO_PAD.decode(env.signature_base64_url.trim()) {
        Ok(b) if !b.is_empty() => b,
        _ => {
            return VerifyPqResult {
                valid: false,
                has_pq: true,
                pq_verified: false,
                pq_key_sha256: None,
                code: Some(CODE_PQ_COSIGNATURE_INVALID.to_string()),
                reason: Some("Invalid base64url signatureBase64Url.".to_string()),
            };
        }
    };

    let key_hash = compute_pq_public_key_sha256(&pub_bytes);
    if !options.trusted_pq_key_hashes.is_empty()
        && !options
            .trusted_pq_key_hashes
            .iter()
            .any(|h| h.trim().eq_ignore_ascii_case(&key_hash))
    {
        return VerifyPqResult {
            valid: false,
            has_pq: true,
            pq_verified: false,
            pq_key_sha256: Some(key_hash),
            code: Some(CODE_UNTRUSTED_PQ_SIGNER.to_string()),
            reason: Some("PQ public key hash not in trusted_pq_key_hashes.".to_string()),
        };
    }

    let signing_bytes = compute_pq_signing_bytes(expected_domain_prefix, &norm_expected);
    let ok = match (env.algorithm.as_str(), env.nist_fips.as_str()) {
        ("ML-DSA-65", "FIPS-204") => verify_ml_dsa_65(&pub_bytes, &signing_bytes, &sig_bytes),
        ("SLH-DSA-SHA2-128s", "FIPS-205") => verify_slh_dsa_sha2_128s(&pub_bytes, &signing_bytes, &sig_bytes),
        _ => false,
    };

    if !ok {
        return VerifyPqResult {
            valid: false,
            has_pq: true,
            pq_verified: false,
            pq_key_sha256: Some(key_hash),
            code: Some(CODE_PQ_COSIGNATURE_INVALID.to_string()),
            reason: Some("FIPS-204/205 PQ signature verification failed.".to_string()),
        };
    }

    VerifyPqResult {
        valid: true,
        has_pq: true,
        pq_verified: true,
        pq_key_sha256: Some(key_hash),
        code: None,
        reason: None,
    }
}

/// Runs a real NIST FIPS-203 ML-KEM-768 keygen -> encaps -> decaps round-trip check.
pub fn ml_kem_768_round_trip_self_test() -> Result<(), &'static str> {
    let (ek, dk) = ml_kem_768::KG::try_keygen()?;
    let ek_bytes = ek.into_bytes();
    let ek_parsed = ml_kem_768::EncapsKey::try_from_bytes(ek_bytes)?;
    let (ss_enc, ct) = ek_parsed.try_encaps()?;
    let ct_bytes = ct.into_bytes();
    let ct_parsed = ml_kem_768::CipherText::try_from_bytes(ct_bytes)?;
    let ss_dec = dk.try_decaps(&ct_parsed)?;
    if ss_enc.into_bytes() != ss_dec.into_bytes() {
        return Err("ML-KEM-768 shared secret mismatch");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::path::PathBuf;

    #[test]
    fn verifies_open_protocol_v12_golden_vectors() {
        let vec_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("..")
            .join("spec")
            .join("v1.2")
            .join("vectors")
            .join("conformance-vectors-v1.2.json");
        let raw = std::fs::read_to_string(&vec_path).expect("read conformance-vectors-v1.2.json");
        let parsed: Value = serde_json::from_str(&raw).expect("parse v1.2 vectors JSON");
        assert_eq!(parsed["schema"], "agent-os-conformance-vectors/v1.2");

        let vectors = parsed["vectors"].as_array().expect("vectors array");
        let mut count = 0usize;
        for v in vectors {
            let id = v["id"].as_str().unwrap_or("");
            let kind = v["kind"].as_str().unwrap_or("");
            let expect_valid = v["expectValid"].as_bool().unwrap_or(false);
            let expected_code = v["expectedErrorCode"].as_str();

            if kind == "hybrid-decision-receipt" {
                let receipt = &v["input"]["receipt"];
                let digest = receipt["payload_digest"].as_str().expect("payload_digest");
                let env: Option<PqCosignatureEnvelope> = receipt
                    .get("pq_cosignature")
                    .and_then(|e| serde_json::from_value(e.clone()).ok());
                let trusted: Vec<String> = v["input"]
                    .get("trustedPqKeyHashes")
                    .and_then(|a| a.as_array())
                    .map(|arr| arr.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                    .unwrap_or_default();
                let res = verify_pq_cosignature_envelope(
                    digest,
                    PQ_COSIG_DOMAIN_PREFIX,
                    env.as_ref(),
                    &VerifyPqOptions {
                        require_pq: v["input"]["requirePq"].as_bool().unwrap_or(false),
                        trusted_pq_key_hashes: trusted,
                    },
                );
                assert_eq!(res.valid, expect_valid, "vector {} failed: {:?}", id, res);
                if !expect_valid {
                    if let Some(code) = expected_code {
                        assert_eq!(res.code.as_deref(), Some(code), "vector {} error code mismatch", id);
                    }
                }
                count += 1;
            } else if kind == "pq-artifact-cosignature" {
                let digest = v["input"]["artifactDigest"].as_str().expect("artifactDigest");
                let prefix = v["input"]["domainPrefix"].as_str().expect("domainPrefix");
                let env: Option<PqCosignatureEnvelope> = v["input"]
                    .get("envelope")
                    .and_then(|e| serde_json::from_value(e.clone()).ok());
                let trusted: Vec<String> = v["input"]
                    .get("trustedPqKeyHashes")
                    .and_then(|a| a.as_array())
                    .map(|arr| arr.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                    .unwrap_or_default();
                let res = verify_pq_cosignature_envelope(
                    digest,
                    prefix,
                    env.as_ref(),
                    &VerifyPqOptions {
                        require_pq: v["input"]["requirePq"].as_bool().unwrap_or(false),
                        trusted_pq_key_hashes: trusted,
                    },
                );
                assert_eq!(res.valid, expect_valid, "vector {} failed: {:?}", id, res);
                if !expect_valid {
                    if let Some(code) = expected_code {
                        assert_eq!(res.code.as_deref(), Some(code), "vector {} error code mismatch", id);
                    }
                }
                count += 1;
            }
        }
        assert!(count >= 8, "expected >= 8 PQ vectors verified, got {}", count);
    }

    #[test]
    fn verifies_ml_kem_768_round_trip() {
        ml_kem_768_round_trip_self_test().expect("ML-KEM-768 FIPS-203 round-trip");
    }

    #[test]
    fn verifies_fzdl_v2_historical_ml_dsa_65_cosignature() {
        let fzdl_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("..")
            .join("spec")
            .join("conformance")
            .join("evidence")
            .join("fzdl-v2-2026-12-22");
        let manifest: Value = serde_json::from_str(
            &std::fs::read_to_string(fzdl_dir.join("manifest.json")).expect("read FZDL manifest"),
        )
        .expect("parse FZDL manifest");
        let pq_doc: Value = serde_json::from_str(
            &std::fs::read_to_string(fzdl_dir.join("pq.json")).expect("read FZDL pq.json"),
        )
        .expect("parse FZDL pq.json");

        let root = manifest["expectedAnchors"]["leafAndRootSha256"].as_str().unwrap();
        let domain_prefix = manifest["expectedAnchors"]["mlDsa65DomainPrefix"].as_str().unwrap();
        let pinned_key = manifest["historicalContinuityPin"]["expectedPublicKeySha256"]
            .as_str()
            .unwrap();
        let env: PqCosignatureEnvelope =
            serde_json::from_value(pq_doc["pq_cosignature"].clone()).expect("parse pq_cosignature");

        let opts = VerifyPqOptions {
            require_pq: true,
            trusted_pq_key_hashes: vec![pinned_key.to_string()],
        };
        let res = verify_pq_cosignature_envelope(root, domain_prefix, Some(&env), &opts);
        assert!(res.valid && res.pq_verified, "FZDL v2 ML-DSA-65 verify failed: {:?}", res);
        assert_eq!(res.pq_key_sha256.as_deref(), Some(pinned_key));

        // Verify on-chain pq commitment = SHA-256(root || sig)
        let sig_bytes = general_purpose::URL_SAFE_NO_PAD
            .decode(env.signature_base64_url.trim())
            .expect("decode sig");
        let mut h = Sha256::new();
        h.update(hex::decode(root).expect("decode root"));
        h.update(&sig_bytes);
        assert_eq!(
            hex::encode(h.finalize()),
            manifest["expectedAnchors"]["onChainPqCommitmentSha256"].as_str().unwrap()
        );

        // Negative controls: tampered signature, wrong key hash, wrong domain prefix, downgrade
        let mut bad_sig = sig_bytes.clone();
        bad_sig[0] ^= 0x01;
        let mut bad_sig_env = env.clone();
        bad_sig_env.signature_base64_url = general_purpose::URL_SAFE_NO_PAD.encode(&bad_sig);
        let r1 = verify_pq_cosignature_envelope(root, domain_prefix, Some(&bad_sig_env), &opts);
        assert!(!r1.valid && r1.code.as_deref() == Some(CODE_PQ_COSIGNATURE_INVALID));

        let r2 = verify_pq_cosignature_envelope(
            root,
            domain_prefix,
            Some(&env),
            &VerifyPqOptions {
                require_pq: true,
                trusted_pq_key_hashes: vec!["ff".repeat(32)],
            },
        );
        assert!(!r2.valid && r2.code.as_deref() == Some(CODE_UNTRUSTED_PQ_SIGNER));

        let mut bad_dom_env = env.clone();
        bad_dom_env.domain_prefix = PQ_COSIG_DOMAIN_PREFIX.to_string();
        let r3 = verify_pq_cosignature_envelope(root, domain_prefix, Some(&bad_dom_env), &opts);
        assert!(!r3.valid && r3.code.as_deref() == Some(CODE_PQ_COSIGNATURE_INVALID));

        let r4 = verify_pq_cosignature_envelope(root, domain_prefix, None, &opts);
        assert!(!r4.valid && r4.code.as_deref() == Some(CODE_PQ_DOWNGRADE_REJECTED));
    }
}
