<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 7 Release Evidence (`v1.5.0`)

**Status:** Complete · All 6 implementation sprints (`7.0.0`–`7.5.0`) verified on dual-OS CI (`ubuntu-latest` + `windows-latest`) and integrated end-to-end.

---

## Delivered Sprints & Pull Requests

| Sprint | Code | PR | Key Capabilities Delivered | Verification Gate |
| :--- | :--- | :--- | :--- | :--- |
| Planning Pack | `Phase 7` | `#362` | Architecture spec, risk & gaps register (`R7-01`–`R7-06`), 6 sprint specs | `npm run verify-launch` |
| **7.0.0** | `AO-7A` | `#363` | First-class zero-key `ollama-local` (`127.0.0.1:11434`) & `lmstudio-local` (`127.0.0.1:1234`) providers, SSRF loopback guard (`R7-01`), automatic local model discovery, `HybridModelTierRouter`, `/api/providers/local-models` & `/api/providers/tier-route` | `npm run verify-providers` (14/14) · `npm run verify-local-ai` (4/4) |
| **7.1.0** | `AO-7B` | `#364` | Pure-Node document extractors (`.html`, `.csv`/`.tsv`, `.json`/`.yaml`, Deflate ZIP `.docx`/`.odt`, FlateDecode `.pdf` with 25 MB memory cap `R7-02`), `KnowledgeRagStore` (SQLite WAL + FTS5 BM25 + SHA-256 incremental sync + `[title#chunk-n]` citations), `/api/kb/v2/*` | `npm run verify-knowledge-rag` (4/4) |
| **7.2.0** | `AO-7C` | `#365` | Deterministic inbound prompt-injection firewall (`scanAndSanitizeUntrustedInput`, zero-width/bidi stripping, injection defanging, escape-proof `<untrusted_data>` envelopes, `block` mode `R7-03`), `WorkspaceFinOpsGuard` (daily/monthly USD caps, single-call pause, tool deny/allow, `requireLocalForSensitive` local downgrade), `/api/security/firewall-scan` & `/api/finops/policy` | `npm run verify-security-firewall` (4/4) |
| **7.3.0** | `AO-7D` | `#366` | 5-field UTC cron & typed event `AutomationRuleEngine` (`loop_paused`, `sandbox_undo`, `pr_opened`, `budget_alert`, `task_failed`) with cooldowns & secret redaction; signed Slack/Telegram/Discord `/approve` & `/reject` checkpoint commands with fail-closed `403` `approverIds` allowlist (`R7-04`) | `npm run verify-automations` (3/3) · `npm run verify-lobby` |
| **7.4.0** | `AO-7E` | `#367` | UI Assist v2 structured `UiAssistDiagnostics` (DOM selector, viewport, WCAG violations, console & network errors), `sanitizeUiAssistDiagnostics` (strips URL query secrets/API keys/injections `R7-05`), `UiAssistSandboxPreviewGate` (`suggest -> preview_diff -> applied -> undone`), drop-in `<agent-os-assist>` Web Component (`agent-os-panel/ui-assist-widget.js`) | `npm run verify-ui-assist` (34/34) |
| **7.5.0** | `AO-7F` | `#368` | OpenTelemetry OTLP/JSON exporter (`exportOpenTelemetryTraces` with secret redaction), secret-free portable `.agent-os-bundle.json` workspace backup/restore (`exportWorkspaceBundle` / `importWorkspaceBundle` with SHA-256 & fail-closed secret rejection `R7-06`), Panel **Operations & FinOps Cockpit** (`agent-os-panel/tabs/ops-cockpit.js`), `/api/ops/{otel,workspace-export,workspace-import}`, full `verify-phase7-e2e` suite, docs & website sync | `npm run verify-phase7-e2e` (7/7) · `npm run verify-ui` (19/19) · `npm run verify-launch` · `npm run build-desktop-sidecar` |

---

## Security & Reliability Risk Register Sign-Off

- **`R7-01` (Local AI SSRF / Cloud Metadata):** Mitigated by `isSafeLocalBaseUrl()` enforcing strict `localhost`/`127.0.0.1`/`::1` loopback-only destinations and rejecting `169.254.169.254`, `metadata.google.internal`, and non-loopback hosts. Verified in `verify-local-ai` and `verify-phase7-e2e`.
- **`R7-02` (Malformed PDF/DOCX Memory Exhaustion):** Mitigated by `MAX_EXTRACTION_BYTES` (25 MB) input & inflation caps inside `packages/knowledge-engine/src/extractors.ts`. Verified in `verify-knowledge-rag`.
- **`R7-03` (Indirect Prompt Injection via KB/Webhooks):** Mitigated by `scanAndSanitizeUntrustedInput()` automatically wired into `KnowledgeRagStore.ingestBuffer()` and inbound chat webhooks with zero-width stripping, directive defanging, and escape-proof `<untrusted_data>` envelopes. Verified in `verify-security-firewall` and `verify-phase7-e2e`.
- **`R7-04` (Unauthorized Remote Chat Approvals):** Mitigated by cryptographic webhook signature validation + fail-closed `403` `approverIds` allowlist on `/approve` and `/reject` commands in `chatWebhook.ts`. Verified in `verify-automations`.
- **`R7-05` (Sensitive Data Leakage in UI Assist Diagnostics):** Mitigated by `sanitizeUiAssistDiagnostics()` redacting URL query tokens (`access_token`, `api_key`, etc.), inline API keys, and prompt-injection strings before prompt formatting. Verified in `verify-ui-assist` and `verify-phase7-e2e`.
- **`R7-06` (Secret Leakage in Portable Workspace Backups):** Mitigated by `exportWorkspaceBundle()` stripping all forbidden secret fields and redacting secret patterns + `validateWorkspaceBundle()` / `importWorkspaceBundle()` failing closed on SHA-256 tamper or secret contamination. Verified in `verify-phase7-e2e`.

---

## Reproducing Full Verification Locally

```bash
npx tsc -b
npm run verify-local-ai
npm run verify-knowledge-rag
npm run verify-security-firewall
npm run verify-automations
npm run verify-ui-assist
npm run verify-phase7-e2e
npm run verify-ui
npm run verify-launch
npm run build-desktop-sidecar
```
