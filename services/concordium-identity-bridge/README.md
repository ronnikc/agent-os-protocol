# Agent OS Concordium Identity Evidence Bridge

Zero-dependency Node 22 companion service & container image bridging **EUDI PID (RFC 9901 SD-JWT VC)**, **Google/Apple Wallet mDL (OpenID4VP)**, and **Persona KYC (`Persona-Signature` HMAC-SHA256)** into **Concordium**.

## Two-Stage Architecture

1. **Stage 1 — Permissionless Today (CIS-4 Web3 ID + Concordium ZKPs):**
   - Verifies external identity evidence (`eudi-pid-sd-jwt`, `google-mdl-openid4vp`, `apple-mdl-openid4vp`, `persona-kyc`, `eudi-age-only`) and emits a normalized **CIS-4 Web3 ID credential draft** (`POST /api/v1/cis4/issue-draft`) plus standard Concordium `AtomicStatementV2` ZKP statements (`POST /api/v1/zkp/statements`) for **privacy-preserving age (`dob` range proof) and country/nationality verification**.
   - Works permissionlessly on Concordium Testnet & Mainnet today with zero L1 governance approval.
2. **Stage 2 — Native Concordium Base ID & L1 Accountability Anchor (`identity-provider-service` Handoff):**
   - Binds verified identity evidence to `(genesisHash, idObjectRequestHash, intendedSignerPublicKey, profile, relyingPartyOrigin)` and emits a short-lived, single-use Ed25519 handoff JWT (`typ: ccd-ext-id-handoff+jwt`) verified atomically on `POST /api/v1/idp-handoff/consume` or `POST /api/verify` (matching `identity-provider-service`'s `IDENTITY_VERIFICATION_QUERY_URL` seam).
   - Ready for licensed Identity Providers (e.g., Persona as a Concordium IdP) to test 1-click native Base ID creation + L1 Anonymity Revoker (AR) accountability anchoring locally against `Concordium/concordium-local-stack`.

## 1-Command Usage with `Concordium/concordium-local-stack`

Inside a checkout of [`Concordium/concordium-local-stack`](https://github.com/Concordium/concordium-local-stack):

```bash
curl -fsSLO https://raw.githubusercontent.com/ronnikc/agent-os-protocol/main/services/concordium-identity-bridge/docker-compose.external-wallet.yml
docker compose -f docker-compose.yml -f docker-compose.external-wallet.yml up -d
```

Verify the bridge is live:

```bash
curl http://127.0.0.1:7022/health
curl http://127.0.0.1:7022/.well-known/jwks.json
curl http://127.0.0.1:7022/api/v1/profiles
```

## Run Standalone Locally (Zero `npm install`)

```bash
node --test services/concordium-identity-bridge/test/handoff.test.mjs
node services/concordium-identity-bridge/src/server.mjs
```

## Container Image

Published automatically via GitHub Actions to:

```text
ghcr.io/ronnikc/agent-os-concordium-identity-bridge:latest
```
