<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 8.3.0 — Native UI Wiring for Phase 6 & Phase 7 Engines (`AO-8D`)

## Goal
Connect the 4 remaining legacy Panel tabs directly to the real Phase 6 and Phase 7 backend engines already shipped in `v1.4.0`–`v1.5.0`.

## Deliverables
1. **Loop Tab (`agent-os-panel/tabs/loop.js`):** Add real **Live Sandbox Durable Loops (`/api/loops/v2`)** launcher (goal, command evaluator, max iterations, budget USD), run cards showing iteration history, auto-rollback badges, checkpoint approve/reject, and wave status — keeping legacy simulated presets clearly labeled as Dry-Run Simulation.
2. **KB Tab (`agent-os-panel/tabs/kb.js`):** Add **Citation RAG (Zero-Python)** sub-tab in Local Mode wired to `/api/kb/v2/{documents,ingest,query}` with drag-and-drop multi-format document upload (`.pdf`, `.docx`, `.html`, `.csv`, `.json`, `.yaml`, `.md`), indexed doc table, live FTS5 query with `[title#chunk-n]` citations, and Prompt-Injection Firewall badge.
3. **Scheduled Tab (`agent-os-panel/tabs/scheduled.js`):** Add **Custom Cron & Event Automations** builder & live execution log wired to `/api/automations/{rules,trigger,history}` (create 5-field cron or event rules, toggle/delete, test-fire events) alongside the legacy 3 daily tasks.
4. **UI Assist Tab (`agent-os-panel/tabs/uiassist.js`):** Add **UI Assist v2 (`<agent-os-assist>`)** Web Component snippet generator (`ui-assist-widget.js`), configurable attributes, and an inline **Diagnostics Sanitizer Tester** calling `/api/security/firewall-scan`.
5. Expand `agent-os/scripts/verify-ui.ts` to verify all 4 upgraded tabs.
