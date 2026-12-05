<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 7.4.0 — UI Assist v2: Rich Diagnostics, Sandbox Preview & Web Component (`AO-7E`)

## Goal
Upgrade UI Assist from raw string snippets to structured, secret-redacted diagnostic context (DOM, WCAG, console, network) with sandboxed Preview-Diff → Apply/Undo gating and a single-tag `<agent-os-assist>` Web Component.

## Deliverables
1. Extend `packages/ui-assist-core/src/contract.ts` & `packages/ui-assist-core/src/diagnostics.ts`:
   - `UiAssistDiagnostics` (`selector`, `url`, `consoleErrors`, `networkErrors`, `a11yViolations`, `viewport`) + `sanitizeUiAssistDiagnostics()` stripping secrets and prompt-injection payloads.
   - `UiAssistSandboxPreviewGate` enforcing `suggest -> preview_diff -> apply | undo` state transitions before any file mutation.
2. Standalone zero-framework browser Web Component `agent-os-panel/ui-assist-widget.js` (`<agent-os-assist>` custom element with shadow DOM, diagnostics capture, Suggest/Preview/Apply/Undo bar, keyboard accessibility).
3. Expand `agent-os/scripts/verify-ui-assist.ts` to verify diagnostics redaction, injection defense, sandbox preview/undo gate, and `<agent-os-assist>` Web Component integrity.
