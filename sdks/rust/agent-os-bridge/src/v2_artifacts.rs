// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

//! Open Protocol v2.0 `AgentPassport` v2 & `ExecutionAttestation` v1.2
//! fail-closed verifiers (Phase 30 / AO-30F).

use crate::{canonical_json, sha256_hex};
use base64::{engine::general_purpose, Engine as _};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde_json::Value;

pub const AGENT_PASSPORT_V2_DOMAIN_PREFIX: &str = "agent-os-passport-v2:";
pub const EXECUTION_ATTESTATION_DOMAIN_PREFIX: &str = "agent-os-execution-attestation-v1:";

fn decode_ed25519_spki_pem(pem: &str) -> Result<VerifyingKey, String> {
    let b64: String = pem
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with("-----"))
        .collect();
    let der = general_purpose::STANDARD
        .decode(b64)
        .map_err(|_| "INVALID_PUBLIC_KEY_PEM".to_string())?;
    // Ed25519 SPKI DER is 44 bytes: 12-byte header + 32-byte raw public key
    if der.len() < 32 {
        return Err("INVALID_PUBLIC_KEY_SPKI".to_string());
    }
    let raw: [u8; 32] = der[der.len() - 32..]
        .try_into()
        .map_err(|_| "INVALID_PUBLIC_KEY_SPKI".to_string())?;
    VerifyingKey::from_bytes(&raw).map_err(|_| "INVALID_ED25519_KEY".to_string())
}

fn decode_b64url(sig: &str) -> Result<Vec<u8>, String> {
    let s = sig.trim();
    general_purpose::URL_SAFE_NO_PAD
        .decode(s)
        .or_else(|_| general_purpose::URL_SAFE.decode(s))
        .map_err(|_| "INVALID_SIGNATURE_ENCODING".to_string())
}

fn pem_is_pinned(pem: &str, trusted: &[String]) -> bool {
    let norm = pem.trim();
    trusted.iter().any(|t| t.trim() == norm)
}

/// Fail-closed verifier for Open Protocol v2.0 `agent-os-passport/v2` JSON artifacts.
pub fn verify_agent_passport_v2(
    passport: &Value,
    trusted_issuer_pems: &[String],
) -> Result<String, String> {
    if trusted_issuer_pems.is_empty() {
        return Err("NO_TRUSTED_SIGNERS_CONFIGURED".to_string());
    }
    let payload = passport
        .get("payload")
        .ok_or_else(|| "PASSPORT_PAYLOAD_MISSING".to_string())?;
    if payload.get("schema").and_then(Value::as_str) != Some("agent-os-passport/v2") {
        return Err("UNSUPPORTED_PASSPORT_SCHEMA".to_string());
    }

    let canon = canonical_json(payload);
    let recomputed_digest = sha256_hex(&format!("{}{}", AGENT_PASSPORT_V2_DOMAIN_PREFIX, canon));
    let claimed_digest = passport
        .get("passportDigest")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !claimed_digest.trim().eq_ignore_ascii_case(&recomputed_digest) {
        return Err("PASSPORT_DIGEST_MISMATCH".to_string());
    }

    let issuer_pem = passport
        .get("issuerPublicKeyPem")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !pem_is_pinned(issuer_pem, trusted_issuer_pems) {
        return Err("PASSPORT_UNTRUSTED_ISSUER".to_string());
    }
    let vk = decode_ed25519_spki_pem(issuer_pem)?;
    let sig_b64 = passport
        .get("signatureBase64Url")
        .and_then(Value::as_str)
        .unwrap_or("");
    let sig_bytes = decode_b64url(sig_b64)?;
    let sig = Signature::from_slice(&sig_bytes).map_err(|_| "PASSPORT_SIGNATURE_INVALID".to_string())?;
    let signing_bytes = format!("{}{}", AGENT_PASSPORT_V2_DOMAIN_PREFIX, recomputed_digest);
    vk.verify(signing_bytes.as_bytes(), &sig)
        .map_err(|_| "PASSPORT_SIGNATURE_INVALID".to_string())?;
    Ok(recomputed_digest)
}

/// Fail-closed verifier for Open Protocol v1.2/v2.0 `agent-os-execution-attestation/v1.2` JSON artifacts.
pub fn verify_execution_attestation_v12(
    attestation: &Value,
    trusted_signer_pems: &[String],
) -> Result<String, String> {
    if trusted_signer_pems.is_empty() {
        return Err("NO_TRUSTED_SIGNERS_CONFIGURED".to_string());
    }
    let payload = attestation
        .get("payload")
        .ok_or_else(|| "ATTESTATION_PAYLOAD_MISSING".to_string())?;
    if payload.get("schema").and_then(Value::as_str) != Some("agent-os-execution-attestation/v1.2") {
        return Err("UNSUPPORTED_ATTESTATION_SCHEMA".to_string());
    }

    let canon = canonical_json(payload);
    let signing_input = format!("{}{}", EXECUTION_ATTESTATION_DOMAIN_PREFIX, canon);
    let recomputed_digest = sha256_hex(&signing_input);
    let claimed_digest = attestation
        .get("payload_digest")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !claimed_digest.trim().eq_ignore_ascii_case(&recomputed_digest) {
        return Err("ATTESTATION_DIGEST_MISMATCH".to_string());
    }

    let signer = attestation
        .get("signer")
        .ok_or_else(|| "ATTESTATION_SIGNER_MISSING".to_string())?;
    if signer.get("scheme").and_then(Value::as_str) != Some("ed25519") {
        return Err("UNSUPPORTED_ATTESTATION_SCHEME".to_string());
    }
    let pub_pem = signer
        .get("public_key")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !pem_is_pinned(pub_pem, trusted_signer_pems) {
        return Err("ATTESTATION_UNTRUSTED_SIGNER".to_string());
    }
    let vk = decode_ed25519_spki_pem(pub_pem)?;
    let sig_b64 = attestation
        .get("signature")
        .and_then(Value::as_str)
        .unwrap_or("");
    let sig_bytes = decode_b64url(sig_b64)?;
    let sig = Signature::from_slice(&sig_bytes).map_err(|_| "ATTESTATION_SIGNATURE_INVALID".to_string())?;
    vk.verify(signing_input.as_bytes(), &sig)
        .map_err(|_| "ATTESTATION_SIGNATURE_INVALID".to_string())?;
    Ok(recomputed_digest)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn vec_path(name: &str) -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("..")
            .join("spec")
            .join("v2")
            .join("vectors")
            .join(name)
    }

    #[test]
    fn verifies_open_protocol_v2_golden_vectors() {
        let valid_pass: Value = serde_json::from_str(
            &std::fs::read_to_string(vec_path("agent-passport-v2-valid.json")).unwrap(),
        )
        .unwrap();
        let trusted_issuer = valid_pass["trustedIssuerPublicKeyPem"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(verify_agent_passport_v2(&valid_pass["passport"], &[trusted_issuer.clone()]).is_ok());
        assert_eq!(
            verify_agent_passport_v2(&valid_pass["passport"], &[]).unwrap_err(),
            "NO_TRUSTED_SIGNERS_CONFIGURED"
        );

        let tampered_pass: Value = serde_json::from_str(
            &std::fs::read_to_string(vec_path("agent-passport-v2-tampered.json")).unwrap(),
        )
        .unwrap();
        assert!(verify_agent_passport_v2(&tampered_pass["passport"], &[trusted_issuer]).is_err());

        let valid_att: Value = serde_json::from_str(
            &std::fs::read_to_string(vec_path("execution-attestation-v1.2-valid.json")).unwrap(),
        )
        .unwrap();
        let trusted_signer = valid_att["trustedPublicKeyPem"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(
            verify_execution_attestation_v12(&valid_att["attestation"], &[trusted_signer.clone()])
                .is_ok()
        );

        let tampered_att: Value = serde_json::from_str(
            &std::fs::read_to_string(vec_path("execution-attestation-v1.2-tampered.json")).unwrap(),
        )
        .unwrap();
        assert!(
            verify_execution_attestation_v12(&tampered_att["attestation"], &[trusted_signer])
                .is_err()
        );
    }
}
