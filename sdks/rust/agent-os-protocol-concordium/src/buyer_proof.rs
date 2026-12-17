// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

//! Turnkey x402 `concordium-buyer-proof` v1 & v2 challenge + fail-closed on-chain
//! verifier (`x402-foundation/x402#4182`, Phase 30 / AO-30A).

use sha2::{Digest, Sha256};

#[derive(Debug, Clone)]
pub struct BuyerProofEnvelope {
    pub version: u8,
    pub network: String,
    pub account: Option<String>,
    pub origin: Option<String>,
    pub payer_network: Option<String>,
    pub payer_address: Option<String>,
    pub payer_cis8_key_hex: Option<String>,
    pub cred_id: String,
    pub presentation_context: String,
}

#[derive(Debug, Clone)]
pub struct BuyerProofCredentialSnapshot {
    pub cred_id: String,
    pub ip_identity: u32,
    pub active: bool,
    pub valid_to_yyyymm: Option<String>,
}

#[derive(Debug, Clone)]
pub struct BuyerProofCis8Binding {
    pub public_key_hex: String,
    pub cred_id: String,
    pub account_address: Option<String>,
    pub still_bound: bool,
}

#[derive(Debug, Clone)]
pub struct BuyerProofVerificationResult {
    pub valid: bool,
    pub chain_verified: bool,
    pub expected_challenge: String,
    pub ip_identity: Option<u32>,
    pub code: Option<String>,
    pub reason: Option<String>,
}

pub trait BuyerProofChainProvider {
    fn fetch_account_credentials(
        &self,
        network: &str,
        account_address: &str,
    ) -> Result<Vec<BuyerProofCredentialSnapshot>, String>;

    fn fetch_cis8_binding(
        &self,
        _network: &str,
        _public_key_hex: &str,
    ) -> Result<Option<BuyerProofCis8Binding>, String> {
        Ok(None)
    }

    fn verify_presentation(
        &self,
        env: &BuyerProofEnvelope,
        expected_challenge: &str,
        cred: &BuyerProofCredentialSnapshot,
    ) -> Result<bool, String>;
}

pub fn normalize_buyer_proof_network(raw: &str) -> Option<&'static str> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "mainnet" | "ccd:9dd9ca4d19e9393877d2c44b70f89acb" => Some("mainnet"),
        "testnet" | "ccd:4221332d34e1694168c2a0c0b3fd0f27" => Some("testnet"),
        _ => None,
    }
}

/// Computes `hex(sha256("concordium-x402-buyer-proof:v1|" + network + "|" + account))`.
pub fn compute_buyer_proof_challenge_v1(network: &str, account: &str) -> Result<String, String> {
    let net = normalize_buyer_proof_network(network)
        .ok_or_else(|| "BUYER_PROOF_INVALID_NETWORK".to_string())?;
    let acct = account.trim();
    if acct.is_empty() {
        return Err("BUYER_PROOF_ACCOUNT_REQUIRED".to_string());
    }
    let mut h = Sha256::new();
    h.update(format!("concordium-x402-buyer-proof:v1|{}|{}", net, acct).as_bytes());
    Ok(hex::encode(h.finalize()))
}

/// Computes `hex(sha256("concordium-x402-buyer-proof:v2|" + network + "|" + origin + "|" + payer_network + "|" + payer_address))`.
pub fn compute_buyer_proof_challenge_v2(
    network: &str,
    origin: &str,
    payer_network: &str,
    payer_address: &str,
) -> Result<String, String> {
    let net = normalize_buyer_proof_network(network)
        .ok_or_else(|| "BUYER_PROOF_INVALID_NETWORK".to_string())?;
    let norm_origin = origin.trim().trim_end_matches('/').to_ascii_lowercase();
    if !norm_origin.starts_with("https://") && !norm_origin.starts_with("http://") {
        return Err("BUYER_PROOF_INVALID_ORIGIN".to_string());
    }
    let p_net = payer_network.trim();
    let p_addr_raw = payer_address.trim();
    if p_net.is_empty() || p_addr_raw.is_empty() {
        return Err("BUYER_PROOF_PAYER_REQUIRED".to_string());
    }
    let p_addr = if p_net.to_ascii_lowercase().starts_with("eip155:") {
        p_addr_raw.to_ascii_lowercase()
    } else {
        p_addr_raw.to_string()
    };
    let mut h = Sha256::new();
    h.update(
        format!(
            "concordium-x402-buyer-proof:v2|{}|{}|{}|{}",
            net, norm_origin, p_net, p_addr
        )
        .as_bytes(),
    );
    Ok(hex::encode(h.finalize()))
}

pub fn verify_buyer_proof_on_chain<P: BuyerProofChainProvider>(
    env: &BuyerProofEnvelope,
    accepted_ips: &[u32],
    now_yyyymm: &str,
    provider: Option<&P>,
) -> BuyerProofVerificationResult {
    let Some(provider) = provider else {
        return BuyerProofVerificationResult {
            valid: false,
            chain_verified: false,
            expected_challenge: String::new(),
            ip_identity: None,
            code: Some("BUYER_PROOF_CHAIN_VERIFIER_REQUIRED".to_string()),
            reason: Some("On-chain BuyerProofChainProvider is mandatory.".to_string()),
        };
    };

    let Some(net) = normalize_buyer_proof_network(&env.network) else {
        return BuyerProofVerificationResult {
            valid: false,
            chain_verified: false,
            expected_challenge: String::new(),
            ip_identity: None,
            code: Some("BUYER_PROOF_INVALID".to_string()),
            reason: Some("Unsupported Concordium network.".to_string()),
        };
    };

    let expected_challenge = match env.version {
        1 => match compute_buyer_proof_challenge_v1(net, env.account.as_deref().unwrap_or("")) {
            Ok(c) => c,
            Err(e) => {
                return BuyerProofVerificationResult {
                    valid: false,
                    chain_verified: false,
                    expected_challenge: String::new(),
                    ip_identity: None,
                    code: Some("BUYER_PROOF_INVALID".to_string()),
                    reason: Some(e),
                }
            }
        },
        2 => match compute_buyer_proof_challenge_v2(
            net,
            env.origin.as_deref().unwrap_or(""),
            env.payer_network.as_deref().unwrap_or(""),
            env.payer_address.as_deref().unwrap_or(""),
        ) {
            Ok(c) => c,
            Err(e) => {
                return BuyerProofVerificationResult {
                    valid: false,
                    chain_verified: false,
                    expected_challenge: String::new(),
                    ip_identity: None,
                    code: Some("BUYER_PROOF_INVALID".to_string()),
                    reason: Some(e),
                }
            }
        },
        _ => {
            return BuyerProofVerificationResult {
                valid: false,
                chain_verified: false,
                expected_challenge: String::new(),
                ip_identity: None,
                code: Some("BUYER_PROOF_INVALID".to_string()),
                reason: Some("Unsupported buyer proof version.".to_string()),
            }
        }
    };

    if !env
        .presentation_context
        .trim()
        .eq_ignore_ascii_case(&expected_challenge)
    {
        return BuyerProofVerificationResult {
            valid: false,
            chain_verified: false,
            expected_challenge,
            ip_identity: None,
            code: Some("BUYER_PROOF_INVALID".to_string()),
            reason: Some("presentationContext does not match expected SHA-256 challenge.".to_string()),
        };
    }

    let mut account_addr = env.account.clone().unwrap_or_default();
    if env.version == 2 {
        if let Some(key_hex) = env.payer_cis8_key_hex.as_deref() {
            match provider.fetch_cis8_binding(net, key_hex) {
                Ok(Some(binding))
                    if binding.still_bound
                        && binding.cred_id.eq_ignore_ascii_case(&env.cred_id) =>
                {
                    if let Some(a) = binding.account_address {
                        account_addr = a;
                    }
                }
                Ok(_) => {
                    return BuyerProofVerificationResult {
                        valid: false,
                        chain_verified: false,
                        expected_challenge,
                        ip_identity: None,
                        code: Some("BUYER_PROOF_BINDING_MISMATCH".to_string()),
                        reason: Some("CIS-8 key is not actively bound to cred_id.".to_string()),
                    }
                }
                Err(e) => {
                    return BuyerProofVerificationResult {
                        valid: false,
                        chain_verified: false,
                        expected_challenge,
                        ip_identity: None,
                        code: Some("BUYER_PROOF_VERIFIER_UNAVAILABLE".to_string()),
                        reason: Some(e),
                    }
                }
            }
        }
    }

    let creds = match provider.fetch_account_credentials(net, account_addr.trim()) {
        Ok(c) => c,
        Err(e) => {
            return BuyerProofVerificationResult {
                valid: false,
                chain_verified: false,
                expected_challenge,
                ip_identity: None,
                code: Some("BUYER_PROOF_VERIFIER_UNAVAILABLE".to_string()),
                reason: Some(e),
            }
        }
    };

    let Some(matched) = creds
        .iter()
        .find(|c| c.cred_id.eq_ignore_ascii_case(&env.cred_id))
    else {
        return BuyerProofVerificationResult {
            valid: false,
            chain_verified: false,
            expected_challenge,
            ip_identity: None,
            code: Some("BUYER_PROOF_BINDING_MISMATCH".to_string()),
            reason: Some("Credential not owned by resolved account.".to_string()),
        };
    };

    let valid_window = matched
        .valid_to_yyyymm
        .as_deref()
        .map(|v| v >= now_yyyymm)
        .unwrap_or(true);
    if !matched.active || !valid_window {
        return BuyerProofVerificationResult {
            valid: false,
            chain_verified: false,
            expected_challenge,
            ip_identity: Some(matched.ip_identity),
            code: Some("BUYER_PROOF_CREDENTIAL_INACTIVE".to_string()),
            reason: Some("Credential is revoked or expired on chain.".to_string()),
        };
    }

    if !accepted_ips.is_empty() && !accepted_ips.contains(&matched.ip_identity) {
        return BuyerProofVerificationResult {
            valid: false,
            chain_verified: false,
            expected_challenge,
            ip_identity: Some(matched.ip_identity),
            code: Some("BUYER_PROOF_INVALID".to_string()),
            reason: Some("Credential identityProvider is not in accepted list.".to_string()),
        };
    }

    match provider.verify_presentation(env, &expected_challenge, matched) {
        Ok(true) => BuyerProofVerificationResult {
            valid: true,
            chain_verified: true,
            expected_challenge,
            ip_identity: Some(matched.ip_identity),
            code: None,
            reason: None,
        },
        Ok(false) => BuyerProofVerificationResult {
            valid: false,
            chain_verified: false,
            expected_challenge,
            ip_identity: Some(matched.ip_identity),
            code: Some("BUYER_PROOF_PRESENTATION_INVALID".to_string()),
            reason: Some("ZKP presentation verification failed.".to_string()),
        },
        Err(e) => BuyerProofVerificationResult {
            valid: false,
            chain_verified: false,
            expected_challenge,
            ip_identity: Some(matched.ip_identity),
            code: Some("BUYER_PROOF_VERIFIER_UNAVAILABLE".to_string()),
            reason: Some(e),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct StubProvider;

    impl BuyerProofChainProvider for StubProvider {
        fn fetch_account_credentials(
            &self,
            _network: &str,
            _account_address: &str,
        ) -> Result<Vec<BuyerProofCredentialSnapshot>, String> {
            Ok(vec![BuyerProofCredentialSnapshot {
                cred_id: "cred-01".to_string(),
                ip_identity: 1,
                active: true,
                valid_to_yyyymm: Some("209912".to_string()),
            }])
        }

        fn verify_presentation(
            &self,
            _env: &BuyerProofEnvelope,
            _expected_challenge: &str,
            _cred: &BuyerProofCredentialSnapshot,
        ) -> Result<bool, String> {
            Ok(true)
        }
    }

    #[test]
    fn fixed_vectors_match_spec_byte_for_byte() {
        let v1 = compute_buyer_proof_challenge_v1(
            "mainnet",
            "4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW",
        )
        .unwrap();
        assert_eq!(
            v1,
            "76d655feba3d50015bc4df00e3fdf6b010b2ab25d6d3528a7592fd8c444a5a2c"
        );

        let v2 = compute_buyer_proof_challenge_v2(
            "mainnet",
            "https://api.example.com",
            "eip155:8453",
            "0x857b06519e91e3a54538791bdbb0e22373e36b66",
        )
        .unwrap();
        assert_eq!(
            v2,
            "9856d5040622f0c7db8610e4e8a396bebebdde6f440ee494df5ec1ebd533192b"
        );
    }

    #[test]
    fn verify_buyer_proof_fails_closed_without_provider_and_passes_with_provider() {
        let acct = "4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW";
        let ch = compute_buyer_proof_challenge_v1("mainnet", acct).unwrap();
        let env = BuyerProofEnvelope {
            version: 1,
            network: "mainnet".to_string(),
            account: Some(acct.to_string()),
            origin: None,
            payer_network: None,
            payer_address: None,
            payer_cis8_key_hex: None,
            cred_id: "cred-01".to_string(),
            presentation_context: ch,
        };

        let missing = verify_buyer_proof_on_chain::<StubProvider>(&env, &[0, 1], "202612", None);
        assert!(!missing.valid);
        assert_eq!(
            missing.code.as_deref(),
            Some("BUYER_PROOF_CHAIN_VERIFIER_REQUIRED")
        );

        let provider = StubProvider;
        let ok = verify_buyer_proof_on_chain(&env, &[0, 1], "202612", Some(&provider));
        assert!(ok.valid && ok.chain_verified);
        assert_eq!(ok.ip_identity, Some(1));
    }

    #[test]
    fn shared_x402_4767_challenge_fixtures_match_byte_for_byte() {
        let fixture_path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../spec/conformance/x402-buyer-requirements-4767-vectors.json"
        );
        let raw = std::fs::read_to_string(fixture_path)
            .expect("shared x402-buyer-requirements-4767-vectors.json must be readable");
        let parsed: serde_json::Value =
            serde_json::from_str(&raw).expect("shared x402#4767 fixture JSON must parse");
        let challenges = parsed["challenges"]
            .as_array()
            .expect("challenges array must be present");
        assert!(challenges.len() >= 4);

        for vec in challenges {
            let id = vec["id"].as_str().unwrap();
            let version = vec["version"].as_u64().unwrap();
            let expected = vec["expectedHex"].as_str().unwrap();
            let input = &vec["input"];
            let network = input["network"].as_str().unwrap();
            let got = if version == 1 {
                compute_buyer_proof_challenge_v1(network, input["account"].as_str().unwrap())
                    .unwrap()
            } else {
                let origin = input["origin"].as_str().unwrap();
                let payer = &input["payer"];
                compute_buyer_proof_challenge_v2(
                    network,
                    origin,
                    payer["network"].as_str().unwrap(),
                    payer["address"].as_str().unwrap(),
                )
                .unwrap()
            };
            assert_eq!(got, expected, "shared x402#4767 vector '{}' mismatch", id);
        }
    }
}
