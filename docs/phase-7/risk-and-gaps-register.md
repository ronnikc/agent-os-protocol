<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 7 — Risk & Gaps Register

| ID | Risk / Gap | Impact | Mitigation | Verification |
| :--- | :--- | :--- | :--- | :--- |
| **R7-01** | Local LLM provider configured with cloud metadata IP (`169.254.169.254`) | SSRF bypass | Validate `ollama-local` / `lmstudio-local` base URLs strictly allow loopback/LAN only unless explicitly opted in; block link-local metadata ranges | `npm run verify-local-ai` |
| **R7-02** | Malformed ZIP/DOCX or compressed PDF causing zip-bomb OOM in pure-Node extractor | DoS on KB upload | Enforce strict compressed & uncompressed byte caps (`25 MB`) and timeout guards in pure-Node extractors | `npm run verify-knowledge-rag` |
| **R7-03** | False positives from prompt-injection firewall breaking legitimate security docs | Degraded RAG recall | Default to `sanitize` + `<untrusted_data>` provenance wrapping with risk scoring (`low | medium | high`), reserving hard `block` for `high` risk or strict policy | `npm run verify-security-firewall` |
| **R7-04** | Unauthorized chat user sending `/approve` via Slack/Telegram/Discord webhook | Unapproved commit/deploy in Loop Mode | Require verified webhook signature AND explicit `approverIds` allowlist check; fail closed (`403`) for non-approvers or bot users | `npm run verify-automations` |
| **R7-05** | UI Assist diagnostics capturing auth cookies or API keys from browser console/network | Secret leakage to LLM | Pass all `UiAssistDiagnostics` fields through `redactSensitiveText()` + `scanAndSanitizeUntrustedInput()` before wire transmission | `npm run verify-ui-assist` |
| **R7-06** | Portable workspace bundle accidentally exporting BYOK secrets or vault keys | Credential exposure in shared backups | Exclude `vault.enc.json` / `.env` by construction AND run `redactSensitiveText()` + secret assertion scan over serialized bundle | `npm run verify-phase7-e2e` |
