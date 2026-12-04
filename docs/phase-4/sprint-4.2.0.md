<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 4.2.0 — AesirX CMP MCP Server & AI-Built Site Installer

**Status** — Proposed. [Phase 4 plan](README.md) · [Cross-repo delivery](delivery.md).

## Goal

Ship **`@agent-os/aesirx-cmp-mcp`** (a Model Context Protocol server + optional Agent OS App & skills) so developers and AI coding agents (Antigravity, Claude Code, Codex CLI, Gemini CLI, Cursor) can install, configure, privacy-scan, and enable Verify & Access + compliant Agent-Aware CMP on **JavaScript/Next.js** and **WordPress** websites in one reviewable workflow.

## Dependencies and affected modules

Requires [Sprint 4.0.0](sprint-4.0.0.md) and [Sprint 4.1.0](sprint-4.1.0.md), plus Phase 3 contracts (`consent#56`, `wordpress-consent-plugin#58`). Candidate surfaces: `packages/aesirx-cmp-mcp/src/` (Apache-2.0 MCP server communicating strictly over documented config/API surfaces), optional Agent OS skill pack under `agent-os/skills/` (or opt-in training pack), and unit/integration fixtures for Next.js/React and WordPress sites.

## Work breakdown

1. **Framework & site detector:** Inspect target workspace cleanly to detect Next.js (App/Pages Router), Vite/React, plain HTML, or WordPress plugin directories without mutating files.
2. **Core 5 MCP tools (preview-first, owner-reviewable diffs):**
   - `cmp_install`: Generates pinned install steps/diff for `aesirxio/consent` (JS/Next.js) or `aesirxio/wordpress-consent-plugin` (WordPress) with safe rollback instructions and idempotent repeat execution.
   - `cmp_configure_consent`: Generates a valid **ePD 5(3) Disclosure Manifest**, purpose definitions, GPC/CCPA opt-out defaults, and fail-closed tracking gate config.
   - `cmp_privacy_scan`: Static workspace/DOM scanner flagging unblocked third-party tracking scripts, analytics beacons, missing `Sec-GPC` handling, and undeclared third-party recipients against the Disclosure Manifest.
   - `cmp_enable_verify_and_access`: Wires opt-in multi-wallet Verify & Access configuration (Concordium ID, EUDI Wallet, Google Wallet, Derived Passkey verifier URL) behind explicit feature flags with zero hardcoded secrets.
   - `cmp_enable_agent_negotiation`: Enables opt-in Phase 4 IEEE 7012 / ePD 5(3) negotiation endpoints, `x401` agent verification, optional `x402` pay-for-access routes, and reserves a clearly disabled-by-default placeholder for Concordium Website ID (`4.4.0`).
3. **Optional Agent OS integration App & skills:** Package an opt-in CMP setup skill so operators can run **Connect → Scan → Preview Diff → Apply → Verify → Rollback** from Agent OS Local Mode or Hosted Mode.
4. **Security & boundary tests:** Verify no private keys or production secrets are written into frontend bundles, all file edits default to dry-run preview unless explicitly approved, and repeated runs produce clean zero-diff idempotency.

## Acceptance criteria

- [ ] MCP server starts cleanly over stdio and registers all 5 tools with strict JSON Schema input validation.
- [ ] `cmp_privacy_scan` detects injected unblocked third-party tracking scripts and undeclared vendors in both Next.js and WordPress test fixtures.
- [ ] `cmp_install` + `cmp_configure_consent` produce valid, reviewable diffs on clean Next.js and WordPress fixtures, pass idempotent re-run checks, and cleanly roll back.
- [ ] Generated ePD 5(3) Disclosure Manifests pass Sprint 4.0.0 strict specificity validation.
- [ ] Zero secrets, raw wallet proofs, or blocked brand tokens appear in generated files or logs (`npm run verify-launch` passes).

## Out of scope

- Auto-modifying remote production servers without explicit owner diff review.
- Issuing Concordium Website IDs or API IDs before Concordium's official specification (`Sprint 4.4.0`).
