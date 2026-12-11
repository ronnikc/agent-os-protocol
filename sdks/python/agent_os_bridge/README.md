# `agent-os-bridge` (Python 3.10+ Zero-Dependency Client)

Pure Python standard-library governance bridge (`urllib.request`, `json`, `hashlib`, `base64`, `dataclasses` — **zero third-party pip dependencies**) for LangGraph, CrewAI, AutoGen, and OpenAI Agents SDK.

## Cryptographic Verification Guarantees (Offline & Online)

- **Ed25519 (`ed25519`) offline verification — zero dependencies:** `wrap_governed_callable()` and `verify_decision_receipt()` cryptographically verify Open Protocol v1.0 `terms_digest`, `payload_digest`, and **RFC 8032 Ed25519 signatures** directly in pure Python stdlib (`agent_os_bridge.ed25519`). Unsigned, forged, or tampered receipts always fail closed (`APPROVAL_REQUIRED`, `PAYLOAD_DIGEST_MISMATCH`, `INVALID_RECEIPT_SIGNATURE`).
- **Operator key pinning (`trusted_public_keys`):** Pass `trusted_public_keys=[...]` (SPKI PEM, 64-char hex, or base64url 32-byte Ed25519 keys) to `LocalGovernanceBridge(...)` or `wrap_governed_callable(...)` to reject any receipt signed by an unknown key (`UNTRUSTED_RECEIPT_SIGNER`).
- **ES256 (`es256` / WebAuthn Passkey) receipts:** Supported offline when the optional `cryptography` package is installed (`pip install cryptography`); fails closed with `ES256_VERIFIER_UNAVAILABLE` if absent.

- **Concordium on-chain root of trust (`ConcordiumAccountVerifier`):** Install the optional gRPC extra (`pip install "agent-os-bridge[concordium]"`) or pass an HTTPS JSON gateway (`ConcordiumAccountVerifier.from_http_resolver(...)`) so `LocalGovernanceBridge` verifies `concordium-account` receipts directly against live on-chain Concordium account credentials and thresholds in one line.

## Operating Modes

1. **Zero-Server In-Process Mode (`LocalGovernanceBridge`):** Gate Python tools on cryptographically verified Ed25519 `DecisionReceipt`s, enforce `max_spend_usd` caps, and export SHA-256 tamper-evident offline audit bundles with **no Agent OS server running**.
2. **Remote / Hosted Lobby Mode (`AgentOsGovernanceClient(base_url=...)`):** Point at the hosted Lobby (`https://lobby.agent-os-protocol.com`) or your self-hosted Agent OS Panel (`http://127.0.0.1:4720`) to evaluate remote `PolicyRuleSet`s, query x402 facilitators, and export EU AI Act / ISO 27001 / SOC 2 Compliance Evidence Packs.

## Installation

```bash
pip install agent-os-bridge
```

Or install the latest source directly from GitHub:

```bash
pip install "git+https://github.com/ronnikc/agent-os-protocol.git#subdirectory=sdks/python/agent_os_bridge"
```

## Quickstart — Zero-Server In-Process (With Offline Ed25519 Verification)

```python
from agent_os_bridge import LocalGovernanceBridge

bridge = LocalGovernanceBridge(
    agent_id="crewai-billing",
    max_spend_usd=25.0,
    trusted_public_keys=[OPERATOR_ED25519_PUBLIC_KEY_PEM],  # optional key pinning
)
safe_deploy = bridge.wrap_governed_callable(
    "deploy_release", "merge_readiness", lambda args: {"deployed": args["version"]}
)

blocked = safe_deploy({"version": "3.0.0"})        # fails closed: APPROVAL_REQUIRED
allowed = safe_deploy({"version": "3.0.0"}, signed_ed25519_receipt)  # verified offline via RFC 8032
audit = bridge.export_offline_audit_bundle()       # tamper-evident JSON, zero server needed
```

## Quickstart — Strict Fail-Closed Mode with Concordium as Root of Trust

```bash
pip install "agent-os-bridge[concordium]"
```

```python
from agent_os_bridge import LocalGovernanceBridge, ConcordiumAccountVerifier

bridge = LocalGovernanceBridge(
    agent_id="crewai-billing",
    max_spend_usd=25.0,
    trusted_concordium_accounts=["3XSLuJcXg6xEua6iBPnWacc3iWh93yEDMCqX8FbE3RDSbEnT9P"],
    concordium_verifier=ConcordiumAccountVerifier.mainnet(),  # or .testnet()
)
```

## Quickstart — Connected to Hosted or Local Agent OS Server

```python
from agent_os_bridge import AgentOsGovernanceClient

client = AgentOsGovernanceClient(
    base_url="http://127.0.0.1:4720",  # or "https://lobby.agent-os-protocol.com"
    lobby_id="local",
    agent_id="langgraph-billing-agent",
)
facilitators = client.list_x402_facilitators()
compliance = client.export_compliance_pack("eu-ai-act")
```
