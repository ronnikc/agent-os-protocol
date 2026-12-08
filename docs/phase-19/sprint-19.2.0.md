<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 19.2.0 — Zero-Knowledge E2EE Multi-Device Sync (`AO-19C`)

## Goal
Sync a user's **Living Memory, Custom Skills, Agent Presets, and FinOps Policies** seamlessly across multiple devices using client-side AES-256-GCM encryption so the relay/lobby server only ever stores authenticated ciphertext — while hard-blocking workspace source code and wallet/vault keys from ever leaving the device.

## Deliverables
1. **Zero-Knowledge E2EE Sync Engine (`packages/protocol-core/src/e2ee-sync.ts`):**
   - Strict 4-namespace allowlist: `living-memory`, `custom-skills`, `agent-presets`, `finops-policies`.
   - Pre-encryption scope & secret guard rejecting raw source trees, `.env`, `*.vault.json`, `*.ccd-wallet`, `*.agent-os-recovery.json`, API keys, and raw national ID PII (`SYNC_SCOPE_FORBIDDEN`).
   - Client-side HKDF-SHA256 key derivation (from Passkey PRF / recovery salt) + **AES-256-GCM** encryption with unique 96-bit nonces and AAD binding `{ ownerDid, namespace, version }`.
2. **Ciphertext-Only Lobby Sync Routes (`packages/lobby-server/src/routes/sync-routes.ts`):**
   - `GET/PUT /api/v1/sync/:namespace` storing strictly opaque `{ nonceB64, ciphertextB64, authTagB64, version }` blobs with optimistic concurrency (`409 OCC_VERSION_CONFLICT`).
3. **Verification (`agent-os/scripts/verify-e2ee-sync.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Verifies Device A -> ciphertext-only server -> Device B round-trip across all 4 allowed namespaces, server blindness (plaintext never present in stored payload), AAD/ciphertext tamper rejection, `409 OCC_VERSION_CONFLICT` handling, and fail-closed `SYNC_SCOPE_FORBIDDEN` on workspace source / vault / API-key payloads.
