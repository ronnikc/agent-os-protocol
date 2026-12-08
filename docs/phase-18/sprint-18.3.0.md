<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 18.3.0 — Cohesive Live Panel Control Plane (Zero-CLI UI + SSE + Pair-Phone QR) (`AO-18D`)

## Goal
Close the backend-ahead-of-UI gap in `agent-os-panel` by wiring cohesive, zero-CLI interactive views and real-time Server-Sent Events (SSE) push updates across Compliance, Escrow/Fizzl Facilitators, Eval Replay, OS/Browser Sandbox Refusals, and 1-Click Mobile Companion QR Pairing.

## Deliverables
1. **Live Panel SSE Event Bus (`agent-os/scripts/panel-routes/events-routes.ts`):**
   - Loopback-bound `GET /api/events` (`text/event-stream`) broadcasting secret-redacted real-time events (`approval_updated`, `companion_cosigned`, `capability_refused`, `escrow_updated`, `background_run_updated`, `eval_replay_completed`) with bounded ring buffer and clean disconnect handling.
2. **First-Class Interactive Panel UI Views (`agent-os-panel/tabs/`):**
   - **Compliance & Policy Cockpit:** 1-click EU AI Act / ISO 27001 / SOC 2 export + offline verifier + interactive `PolicyRuleSet` evaluator wired to `/api/compliance/*`.
   - **Escrow & Facilitator Console:** live `VerifierGatedEscrowEngine` list, PLL-ready 32-byte commitment & `a0e5` memo inspector, and `FacilitatorRegistry` selector (`self-hosted` default + opt-in Fizzl Mainnet/Testnet presets with `/supported` & `/transactions` links) wired to `/api/escrow/*`.
   - **1-Click "Pair Phone" SVG QR Modal** in Panel header: calls `/companion/pair`, renders a zero-dependency inline SVG QR code targeting `companion.html#pair=<token>`, displays TTL countdown, and live-updates on Mobile Companion co-signs via SSE.
   - **Eval Replay & Sandbox Refusal Timeline:** interactive `.agent-os-eval.json` model comparison table and real-time OS + Browser sandbox `CapabilityRefusalRecord` stream.
3. **Verification (`agent-os/scripts/verify-panel-cockpit-live.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Boots live Panel HTTP server, verifies SSE event streaming & secret redaction, exercises every Compliance, Escrow/Facilitator, Pair-Phone QR, Eval Replay, and Sandbox Refusal UI route end-to-end, and confirms `verify-ui` stays 100% green.
