<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Agent OS Open Protocol v1.0 — Governance Audit Bundle & Compliance Evidence Pack

**Specification ID:** `agent-os/spec/v1/audit-and-compliance-v1`  
**Schemas:**
- `spec/v1/schemas/governance-audit-bundle-v1.schema.json`
- `spec/v1/schemas/compliance-evidence-pack-v1.schema.json`

**Status:** Normative (`v1.0.0`)

---

## 1. Governance Audit Bundle (`agent-os-audit-bundle/v1`)

A tamper-evident, secret-free `.agent-os-audit.json` archive recording an ordered hash chain of governance events, cryptographic `DecisionReceipt`s, independent `VerificationVerdict`s, and `CapabilityRefusalRecord`s.

### Hash-Chain Rule
- Each entry `i` contains `seq` (0-indexed or monotonically increasing), `prev_hash` (`"GENESIS"` or 64-zero sentinel for the first entry, then `entries[i - 1].entry_hash`), and `entry_hash = sha256(canonicalDecisionJson(entryWithoutEntryHash))`.
- The top-level `bundle_digest` binds the canonical summary + chain head hash.
- Any modification, deletion, or reordering of a single entry breaks `entry_hash` / `prev_hash` verification offline.

### Zero-Secret & Zero-Raw-PII Invariant
Audit bundles MUST NOT contain API keys (`sk-*`, `ghp_*`, `AKIA*`, `xox*`), PEM private keys, `.env` secrets, or raw national ID numbers. Verifiers MUST scan serialized bundles and fail closed if a secret pattern is detected.

## 2. Compliance Evidence Pack (`agent-os-compliance-pack/v1`)

Maps a verified `GovernanceAuditBundle` to technical control evidence for:
- `eu-ai-act` (Articles 9, 12, and 14 — risk management, automatic logging, human oversight)
- `iso-27001` (Annex A access control, cryptographic logging, supplier governance)
- `soc2` (CC6/CC7 logical access, change management, monitoring)

### Mandatory Scope Disclaimer
Every `ComplianceEvidencePack` MUST include a non-empty `scopeDisclaimer` explicitly stating that the pack is a **technical evidence artifact** generated from cryptographic audit records and does NOT constitute automated legal certification or regulatory sign-off.
