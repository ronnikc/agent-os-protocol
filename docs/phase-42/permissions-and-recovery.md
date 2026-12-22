<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 42 | Permissions, Privacy & Recovery Invariants (`v6.5.0`)

[Phase overview](README.md) · [Permanent UX Standard](../ux-standard.md) · [Root DESIGN.md](../../DESIGN.md) · [Capability Register](capability-register.md) · [Rollback Plan](rollback.md)

## 1. Permanent Experience Principles (Applied Across Every Check)

Phase 42 enforces the three permanent UX principles from [`docs/ux-standard.md`](../ux-standard.md) on every verified surface and any fix-sprint change:

1. **Progressive disclosure:** Every screen leads with a clear goal, current state, and one obvious primary next action. First-time visitors can try a labeled example before connecting an account or wallet. Expert/rare tools stay grouped behind clear labels, search, or command palette while preserving shortcuts. Cost, permissions, consequences, and cancellation remain visible at the point of decision.
2. **Confidence before commitment:** Before spending funds, granting access, sending private data off-device, replacing a vault, or publishing a service/card, state who acts, who benefits, scope, destination, maximum total with fees, duration, visibility/audience, and consequence. Ask again whenever terms or context change. Keep **Browse-Only (`$0`)** defaults on first use and separate public viewing, preview, simulation, Testnet, and live operation.
3. **Recovery by design:** Provide bounded waits (`<= 10s` stall recovery), plain-language messages stating what happened and what was saved, and a safe next step. Preserve non-sensitive drafts and interrupted operation IDs. Clearly distinguish `pending`, `declined`, `failed`, `confirmed`, `available`, and `recovered`. On ambiguous status, look up the original record before offering any retry. Never restore a revoked grant, replay an uncertain write, or infer completion from a missing result or toast alone.

Root [`DESIGN.md`](../../DESIGN.md) governs shared visual and interaction rules only; permissions matrices, inventories, recovery runbooks, and release evidence stay in their dedicated documents.

---

## 2. Wallet, Commerce & Signer Isolation Invariants (`6.1.0` Surface)

| Invariant | Required Behavior | Primary Checks |
|---|---|---|
| **Browse-Only `$0` default** | First visit, wallet connection, vault unlock, or deep link never grants automatic spending or execution authority. | `A01`, `A14`, `A18`, `A24`, `X01`, `X03` |
| **Role separation** | Explicitly distinguish **owner**, **dedicated payer**, **payment sponsor**, and **buyer** in every quote, transfer, order, and recovery flow. | `A02`, `A08`, `A13`, `A30`, `C28`, `X03`, `X04` |
| **Signer isolation & stale-tab invalidation** | Dedicated wallet origin (`wallet.agent-os-protocol.com`) enforces trusted handoff; switching active payer in Tab A invalidates stale approval authority in Tab B until confirmed. | `A01`, `A02`, `A06`, `A11`, `X02` |
| **Vault & backup safety** | Single passphrase field on ordinary unlock; verify recovery using the exact downloaded file; identical restore offers verification while different-account restore requires an explicit replacement decision; failed or cancelled restore never overwrites a working vault. | `A03`, `A04`, `A05`, `C30`, `X02` |
| **Interrupted checkout & buyer-only recovery** | Lost reply after checkout triggers original-order lookup across all four surfaces with at most one order, one dispatch, and one execution (`0` duplicate charges). Paid orders with missing artifacts stay on hold and remain retrievable by the **buyer** at `$0` extra cost even if the listing is later paused/unlisted/removed. A **fee sponsor** cannot retrieve the buyer's deliverable. | `A28`, `A29`, `A30`, `A31`, `X04` |
| **Support vs refund vs moderation separation** | Support request is distinct from confirmed credit; reopening the same case creates zero duplicate claims. Moderation separates hiding a listing from revoking an artifact, and case resolution never silently lifts publisher suspension. Visitors see zero moderation controls. | `A23`, `A28`, `A31`, `A35`, `X04`, `X08` |
| **Conditional partner boundaries** | Fizzl Pay, Forge external settlement, and live escrow stay visibly `Conditional` and closed until separately verified and authorized. | `A34`, `C24`, `C25` |

---

## 3. Six Hosted Access States & Server Authority (`6.2.0` Surface)

The `6.2.0` lab illustrates Guest, Member, and Owner; Phase 39 and Phase 42 explicitly test **all six** server-enforced access states (`B06`, `X07`):

1. **Signed-out visitor:** Public rooms, public counts, read-only Guest Panel, zero private room names or admin metadata in UI or API payloads.
2. **Guest:** Scoped read-only viewing of permitted public rooms; zero write, invite, moderation, or credential authority.
3. **Invited (before acceptance):** Pending single-use, expiring invitation; **an unaccepted invitation never reveals private room content**.
4. **Member:** Permitted room collaboration (messages, scoped tasks, work items); denied team-wide stop-all, provider credential secrets, quarantine/delete, and admin actions.
5. **Owner:** Room management, scoped provider/repository selection, invitations, M-of-N approvals, quarantine/restoration, and hosted run controls.
6. **Administrator:** Administrative governance and audit actions; hidden administrator fields remain strictly absent from visitor, member, and presenter responses.

**Enforcement rules:**
- **Server capabilities decide every action** — a UI role selector belongs exclusively in the offline prototype lab and never in production.
- **Live revocation:** Revoking membership while a management page, form, or Presenter session is open immediately clears private client state, aborts/rejects in-flight privileged writes, and returns to a permitted public view (`B05`, `B23`, `X07`).
- **Late responses & stream gaps:** Out-of-order room responses (`B01`) and SSE/event-stream reconnects (`B25`) never overwrite the active room, leak cross-room events, or fabricate empty states.
- **Offline cache & companion safety:** Service worker (`sw.js`, `B22`) caches public shell assets only and never replays private screens, queued signatures, or stale memberships. Paired inspection companions (`B21`) cannot sign; disconnecting clears private state and stops refresh.

---

## 4. Installed Desktop, Revocation Persistence & Local Privacy (`6.3.0` Surface)

- **Upgrade & migration gate (`C01`, `X09`):** Admission remains closed until clean/upgrade migration checks complete; interrupted migration retries or restores cleanly without duplicating tasks/orders or broadening permissions.
- **Local-first & opt-in boundaries (`C05`, `C06`, `C16`, `C18`):** User-supplied models and opt-in learning remain strict defaults. Declining cloud escalation guarantees zero data leaves the machine. Knowledge removal (`C15`) and memory forgetting (`C16`) remove revoked items from retrieval; memory, skill, and model-weight changes stay distinct.
- **Revocations must survive restart (`C12`, `C13`, `C21`, `C22`, `C31`, `C35`, `X10`):**
  - Stopping a controller/terminal session (`C31`, `C34`, `C36`), pausing/revoking a recurring schedule or delegation (`C12`, `C21`), rotating/revoking a private service invitation (`C22`), or revoking a companion thread (`C35`) must take effect immediately **and persist across app relaunch and device reconnect**.
  - A stopped action, expired approval, or revoked caller must never resume unattended or invoke the service after restart.
- **OS secure storage & voice boundaries (`C30`, `C37`):** Unavailable OS keychain offers safe retry and **never falls back to plaintext**. Microphone access is requested only on demand; voice drafts can never sign, approve, or replace final human confirmation.
- **Cross-organization/room isolation (`C09`, `C14`, `C39`):** Switching rooms/organizations clears staged attachments and room notes so private items cannot cross boundaries. Presenter Mode frames (`B23`, `C39`) exclude private drafts, wallet addresses, local paths, notifications, and terminal history.

---

## 5. Strict Evidence Redaction & Synthetic Fixture Policy

All Phase 42 planning, testing, review, and handover records must follow [`docs/ux-standard.md`](../ux-standard.md#strict-redaction--privacy-rule-for-evidence-and-diagnostics):
- Use **synthetic fixtures** only for wallets, passkeys, accounts, orders, workspaces, repositories, and service providers.
- **Exclude permanently** from PRs, CSV ledgers, screenshots, diagnostics, and artifacts: wallet backups, passphrases, seed phrases, private keys, raw session tokens, payment signature payloads, live invitation links, private rotation material, customer/user data, and unredacted logs.
