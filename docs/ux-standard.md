<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Agent OS Protocol — Permanent UX Standard

**Scope:** Repository-wide permanent standard covering the public website (`apps/website/`), isolated Agent Wallet (`apps/wallet-signer/`), CLI (`bin/agent-os.mjs`), hosted Lobby (`apps/lobby-web/`, `packages/lobby-server/`), hosted and local Panel (`agent-os-panel/`), Workbench (`apps/workbench-ui/`), installed Desktop (`apps/desktop/`), mobile layouts, and all new interfaces across every release (`6.1.0` onward).  
**Relationship to [`DESIGN.md`](../DESIGN.md):** Root [`DESIGN.md`](../DESIGN.md) owns visual tokens, typography, layout, components, and UI states. This document owns the permanent product-wide interaction principles, PR review evidence standard, and enforcement checkpoints.  
**Application Rule:** Apply all three principles and PR evidence requirements to every new and modified user-facing journey immediately. Track inherited gaps in existing surfaces explicitly in phase backlogs rather than silently waiving them.

---

## 1. Progressive Disclosure

- Lead every screen with a clear **goal**, the **current state**, and **one primary next action**.
- Explain concepts, roles, and statuses in everyday language before protocol or cryptographic terminology.
- Place internal IDs, raw event payloads, provider settings, QR payloads, and advanced operator options behind clearly labeled disclosure controls (`<details>` or secondary panels).
- Keep **cost, permissions, consequences, and cancellation** visible at the point of decision — never hide them behind a disclosure toggle.
- Let visitors explore a useful, clearly labeled example before asking for accounts, wallets, API keys, or credentials.
- Preserve direct paths to expert controls, command palettes, SDKs, and specifications without forcing first-time users through them.

## 2. Confidence Before Commitment

- Before spending funds, publishing a service, granting access, switching/replacing local data, or sending private data off-device, clearly state:
  - **Who acts** and **who benefits**
  - **Scope** and **destination**
  - **Maximum cost including network fees** (and asset/currency)
  - **Duration** and **visibility / audience**
  - **What will change** and how to cancel safely
- Explicitly distinguish **owner**, **dedicated payer**, **payment sponsor**, and **buyer** wherever payment or identity authority is involved.
- Explicitly label **Sample / Illustrative**, **Testnet / Sandbox**, and **Live / Mainnet** environments wherever confusion could trigger an unintended real-world action.
- Always provide an obvious, non-destructive cancellation path.
- Require fresh explicit confirmation whenever quoted terms, price, scope, or destination change.
- **Zero implicit spend:** Connecting a wallet, unlocking a vault, or opening a deep link grants **zero** spending or execution permission on its own. Maintain **Browse-Only (`$0`)** defaults.

## 3. Recovery by Design

- Every asynchronous load or consequential action must explicitly design and test applicable states: **pending/loading**, **successful**, **confirmed empty**, **delayed/stale** (with last confirmed update timestamp), **unavailable/offline**, **access denied / permission required**, **cancelled**, and **uncertain outcome**.
- Never display `0` as a substitute for unknown, loading, or failed metrics.
- Explain in plain language **what happened**, **what was saved**, and **what safe action to take next**.
- Preserve valid non-sensitive drafts across navigation, refresh, reconnect, or validation failure.
- Provide a human-readable recovery action within **10 seconds** of a stalled startup or dependency — even if the main JavaScript module or local runtime fails to boot.
- **Never retry a payment or other uncertain write blindly.** Reconcile the original operation first (e.g. check original order/receipt status) before offering any new attempt.
- Provide a **support reference free of secrets** for any held, uncertain, or failed operation.

---

## 4. User-Facing PR Evidence Standard

Every pull request that introduces or modifies user-facing behavior must include the following in its PR description (enforced via [`.github/PULL_REQUEST_TEMPLATE.md`](../.github/PULL_REQUEST_TEMPLATE.md)):

1. **User goal and affected journeys:** Identify the concrete user goal and list every affected journey ID (e.g., `J01`–`J08`, `D01`–`D14`, `W64-01`–`W64-14`) or route.
2. **Before-and-after views:** Attach or link before-and-after evidence (screenshots, terminal output, or structured snapshots) for changed surfaces.
3. **Keyboard and mobile behavior:** Document keyboard-only navigation, visible focus, `Escape` / focus restoration, and responsive layout checks across supported viewports (`320`, `390`, `768`, `1366`, `1440` CSS px as applicable; plus `960×640` minimum desktop window where applicable).
4. **Cancellation and recovery evidence:** Show how the user cancels safely and recovers from slow load, offline/stale state, denied permission, or interrupted writes without data loss or duplicate execution.
5. **Relevant automated tests:** Link the deterministic CI suites covering the change.
6. **Principle attestation (one sentence each):**
   - *Progressive Disclosure:* one sentence stating how the change meets Section 1 (or why N/A).
   - *Confidence Before Commitment:* one sentence stating how the change meets Section 2 (or why N/A).
   - *Recovery by Design:* one sentence stating how the change meets Section 3 (or why N/A).
7. **Defect tracking & retest:** Record defects found during review and retest evidence after fixes.
8. **Separation of CI vs. human judgment:** Automated CI checks verify deterministic regressions and structural accessibility; an independent reviewer judges comprehension, copy clarity, and visual quality. Do not claim human usability pass rates from automated scripts or offline prototypes.

### Strict Redaction & Privacy Rule for Evidence and Diagnostics

**Never include** passphrases, seed phrases, private keys, raw session tokens, payment signature payloads, invitation links, raw wallet/account secrets, or private user work in PR descriptions, screenshots, logs, diagnostics, or release evidence ledgers.

---

## 5. Repository Enforcement Points

| Enforcement Point | File | How This Standard Applies |
|---|---|---|
| Contributor guidance | [`CLAUDE.md`](../CLAUDE.md) | Mandatory UX rules for all contributors and coding agents |
| Visual & component standard | [`DESIGN.md`](../DESIGN.md) | Tokens, type, layout, states, and design review checklist |
| Documentation index | [`docs/README.md`](README.md) | Top-level reference for all phases and guides |
| Pull request template | [`.github/PULL_REQUEST_TEMPLATE.md`](../.github/PULL_REQUEST_TEMPLATE.md) | Required UX evidence & 3-principle attestation on every user-facing PR |
| Sprint lifecycle & spec gates | [`agent-os/SPRINTS.md`](../agent-os/SPRINTS.md) | Required UX review & evidence planning in sprint contracts |
| Phase 38 (`v6.1.0`) design & ledger | [`docs/phase-38/ux-and-design-system.md`](phase-38/ux-and-design-system.md) · [`docs/phase-38/release-evidence-ledger.md`](phase-38/release-evidence-ledger.md) | Maps `J01`–`J08` first-time user acceptance and evidence tracking |
| Phase 39–41 (`v6.2.0`–`v6.4.0`) plans | `docs/phase-39/`, `docs/phase-40/`, `docs/phase-41/` | Inherited by all hosted Lobby/Panel, desktop, and public website specs |
