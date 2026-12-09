<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 10.4.0 — Publishable Standalone SDK Packages & Panel Modularization Wave 2 (`AO-10E`)

## Goal
Make `@agent-os-protocol/protocol-core`, `@agent-os-protocol/lobby-client`, and `@agent-os-protocol/concordium-commerce` cleanly consumable as standalone compiled ESM + `.d.ts` packages outside the monorepo, and complete Wave 2 extraction of `agent-os-panel-server.ts` routes under strict TypeScript checking.

## Deliverables
1. Update `packages/protocol-core/package.json`, `packages/lobby-client/package.json`, and `packages/concordium-commerce/package.json` with clean `types`, `files`, and conditional `exports` (compiled `dist/index.js` + `dist/index.d.ts` built via `tsc -b`) + `npm run build-sdk`.
2. Extract Wave 2 Panel routes (`files-routes.ts`, `apps-routes.ts`, `ops-routes.ts`) into `agent-os/scripts/panel-routes/` under `npm run typecheck-scripts`.
3. Verification script `agent-os/scripts/verify-sdk-packages.ts` (`npm run verify-sdk-packages`, wired into `verify-all`) running `tsc -b` + isolated out-of-repo ESM import of compiled `dist/index.js` + `.d.ts` presence checks.
