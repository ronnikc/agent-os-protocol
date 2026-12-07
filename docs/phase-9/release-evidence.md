<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 9 Release Evidence (`v1.7.0`)

**Status:** Complete · All 6 sprints (`9.0.0`–`9.5.0`) verified on dual-OS CI (`ubuntu-latest` + `windows-latest`) and integrated end-to-end.

---

## Delivered Sprints & Pull Requests

| Sprint | Code | PR | Key Capabilities Delivered | Verification Gate |
| :--- | :--- | :--- | :--- | :--- |
| **9.0.0** | `AO-9A` | `#378` | Pre-commit Request Decision Hooks & Verifiable Operator Receipts (`decision-receipts.ts`, `decision-hooks.ts`, loopback/HTTPS SSRF-guarded `AGENT_OS_DECISION_HOOK_URL`, programmatic `onRequestDecision`, client-signed `/decide` + `409` TOCTOU guard, verbatim `requests.js` terms & Signed Receipt viewer, unified local approval pipeline, `docs/lobby/decision-hooks.md`) | `npm run verify-decision-hooks` (6/6) |
| Planning Pack | `Phase 9` | `#379` | Phase 9 architecture spec, risk register (`R9-01`–`R9-05`), and sprint 9.0.0–9.5.0 plan | `npm run verify-launch` |
| **9.1.0** | `AO-9B` | `#380` | ES256 (WebAuthn / Derived Passkey) receipt signing/verification (`signDecisionReceiptEs256` / `verifyDecisionReceiptEs256`), Concordium account signature verification (`verifyDecisionReceiptConcordium` via `@concordium/web-sdk`), non-custodial `decision_sign` Wallet Handoff + Requests card **Sign & Approve (Wallet)** UX, and offline `agent-os verify-receipt` CLI | `npm run verify-decision-hooks` (10/10) · `npm run verify-commerce` · `npm run verify-ui` (24/24) |
| **9.2.0** | `AO-9C` | `#381` | Deterministic `terms_digest` across all 6 Unified Approvals Inbox gates (`computeUnifiedApprovalTermsDigest`), fail-closed `AgentDelegationManager.checkMandateGrant()` + `createMandatePolicyHook()` enforcing spending caps, asset match, revocation, and authority fingerprint rotation, plus durable `UnifiedDecisionReceiptStore` wired across all 6 `/api/approvals/unified/decide` sources & `/api/approvals/unified/receipts` | `npm run verify-mandate-gates` (3/3) · `npm run verify-approvals-inbox` (2/2) · `npm run verify-identity` (34/34) |
| **9.3.0** | `AO-9D` | `#382` | External Agent Kit Interop: `request_approval` & `get_decision_receipt` Lobby MCP tools (13 tools total), SSRF-guarded signed `OutboundWebhookDispatcher` (HMAC-SHA256 + Ed25519 with bounded retries) wired into LobbyServer & Local Panel, and runnable `examples/verifiable-approvals/` reference kit | `npm run verify-interop` (3/3) · `npm run verify-lobby` (42/42) |
| **9.4.0** | `AO-9E` | `#383` | Extracted Coordination, Unified Approvals, and Local Lobby Requests routes out of `agent-os-panel-server.ts` into strictly typed `agent-os/scripts/panel-routes/*`, fixed pre-existing `SkillPatchProposal`/`HandoffContract`/`recordReview` mismatches, added `tsconfig.scripts.json` + CI `npm run typecheck-scripts`, added `npm run verify-panel-live` (14/14), and refreshed `agent-os/STATE.md` & `CHANGELOG.md` | `npm run typecheck-scripts` · `npm run verify-panel-live` (14/14) |
| **9.5.0** | `AO-9F` | `#384` | Full `npm run verify-phase9-e2e` gate (5/5, wired into `verify-all`), standalone SDK export contract check, `docs/phase-9/release-evidence.md`, and README/docs/website sync → `v1.7.0` | `npm run verify-phase9-e2e` (5/5) · `npm run verify-all` |

---

## Security & Reliability Risk Register Sign-Off

- **`R9-01` (Terms-Swap / Truncation Mismatch):** Structured `terms` render verbatim in `requests.js`, `terms_digest` binds canonical fields with domain separation (`agent-os-decision-terms-v1:`), and `expected_terms_digest` enforces `409 Conflict` TOCTOU protection before commit. Verified in `verify-decision-hooks` and `verify-phase9-e2e`.
- **`R9-02` (Decision Hook / Outbound Webhook SSRF):** Loopback-only by default (`127.0.0.1`, `localhost`, `[::1]`), `redirect: 'error'`, and explicit `ALLOW_REMOTE=1` opt-in requiring `https://` with private/link-local IP blocking. Verified in `verify-decision-hooks` and `verify-interop`.
- **`R9-03` (Revoked / Over-Limit Mandate Approval):** `createMandatePolicyHook()` checks active status, expiry, live `accountAuthorityFingerprint`, allowed actions, and numeric `spendingCap` + asset match fail-closed before commit. Verified in `verify-mandate-gates` and `verify-phase9-e2e`.
- **`R9-04` (Forged / Cross-Scheme Receipt Acceptance):** Binding validation + cryptographic signature verification for `ed25519`, `es256`, and `concordium-account` before commit and offline via `agent-os verify-receipt`. Verified in `verify-decision-hooks` and `verify-phase9-e2e`.
- **`R9-05` (Unchecked Panel Server Runtime Regressions):** Modularized routes under `agent-os/scripts/panel-routes/`, enforced `npm run typecheck-scripts` in `.github/workflows/verify.yml`, and gated all Phase 6–9 HTTP routes live in `npm run verify-panel-live`.
