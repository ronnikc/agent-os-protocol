<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 55 (`v8.0.0`) — Operator Setup & Clean-Machine Verification Guide

This guide explains how an operator or independent external auditor reproduces the **Phase 55 (`v8.0.0`) Flagship Daily-Use Proof** locally on a clean machine without trusting or accessing any originating Agent OS account.

## 1. Prerequisites
- **Node.js `22.19.0+`** and `npm ci`
- **Python `3.10+`** (zero external pip dependencies — uses pure stdlib `sdks/python/agent_os_bridge/agent_os_bridge/delivery_record.py`)
- **Chrome / Chromium / Edge** for air-gapped `/proof-pack/` and `/verify/` browser verification
- **No repository, no wallet, no paid service, and no training consent** are required for Track B (Three-Supplier Comparison).

## 2. Reproduce All Phase 55 Verification Gates
```bash
npx tsc -b
npm run build-workbench-ui
npm run verify-phase55-noncode-and-dogfood
npm run verify-phase55-trials-and-upgrade
npm run verify-phase55-proof-pack-and-ui
# Or run the full Phase 55 gate:
npm run verify-phase55
```

## 3. Independently Verify Proof Pack v2 Delivery Records Offline
Both Proof Pack v2 witness records (`apps/website/proof-pack/v8-software-delivery-record-v1.json` and `apps/website/proof-pack/v8-supplier-comparison-delivery-record-v1.json`, plus the recipient-redacted `v8-supplier-redacted-delivery-record-v1.json`) can be verified strictly offline (`executed_bundled_code: false`, `made_network_calls: false`) using either:
1. **TypeScript CLI:** `node bin/agent-os.mjs verify-delivery <record.json> --trusted-key <pinned-spki-pem>`
2. **Independent Zero-Dep Python Reader:** `python -m agent_os_bridge.delivery_record <record.json> --trusted-key <pinned-spki-pem>`
3. **Air-Gapped Browser Verifier (`connect-src 'none'`):** Open `https://agent-os-protocol.com/verify/` (or local `npm run website`), paste the pinned SPKI PEM key and envelope JSON, and inspect all four separate verdicts (`integrity`, `coverage`, `freshness`, `reproduction`).

## 4. Honest Scope & Deferred Physical Hardware Disclosures
- Deterministic CI fixtures (`[CI-FIXTURE]`) and headless Chromium candidate runs (`[CANDIDATE-BROWSER]`) verify protocol logic, partial invalidation, redaction omission visibility, 20-trial reporting invariants, lossless migration/rollback/reconciliation, and strict-CSP browser UX.
- Live credentialed provider smoke tests (`AGENT_OS_LIVE_PROVIDER_SMOKE=1`), post-tag live deployment probes (`[DEPLOYED-PROBE]`), desktop installer code signing (`Windows Authenticode`, `macOS Developer ID/notarization`, `Microsoft Store MSIX`), moderated human usability pilots (`J01`–`J08`, `W64-01`), and Owner physical AMD laptop acceptance (`O1`–`O8`) remain separate tracks tracked honestly in [`docs/phase-55/evidence-register.csv`](evidence-register.csv).
