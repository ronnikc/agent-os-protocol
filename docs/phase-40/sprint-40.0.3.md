<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 40.0.3 | Device and Model Selection (`v6.3.0`)

[Phase overview](README.md) · [Prev: Sprint 40.0.2](sprint-40.0.2.md) · [Next: Sprint 40.0.4](sprint-40.0.4.md)

## 1. Goal & User Story

Strictly separate detected hardware from verified runtime capabilities across Windows (including AMD Ryzen AI Max+ / Radeon 8060S / 64 GB unified memory), Apple Silicon, Intel macOS, and Linux (with and without GPU acceleration), count unified/shared memory once, and provide honest BYO model selection (offline sample, user-provided local model, or opt-in connected provider) with zero shipped LLM and zero silent cloud fallback.

**User Story:** As a desktop owner choosing a model, I want honest verification of what my computer and installed runtime can actually run — including download size, disk needs, and whether any data leaves my machine — instead of guessing from a GPU marketing name.

## 2. Owner, Dependencies & Agent Assignment

- **Responsible Owner:** Local AI & Hardware Lead
- **Dependencies:** Checkpoint A (`40.0.2`), `packages/providers/`, `agent-os/scripts/models` manager, [Privacy & Permissions](privacy-and-permissions.md).
- **Agent Assignment:**

| Role | Responsibility |
|---|---|
| **Local AI & Hardware Lead** | Hardware vs verified runtime probe, unified-memory accounting, local model connector, download transparency |
| **Desktop Frontend Engineer** | `Device` & `Model` wizard/settings screens, low-memory/missing-backend/cancel recovery flows |
| **Accessibility Specialist** | Accessible progress announcements (`aria-live`), cancel/retry focus handling, high-contrast status tags |

## 3. Affected Paths, States & Technical Requirements

- **Affected paths:** `packages/providers/src/`, `agent-os/scripts/panel-routes/`, `apps/workbench-ui/src/views/SwarmFeast.tsx`, `apps/workbench-ui/src/views/DeviceAndModelView.tsx`, `agent-os/scripts/verify-phase40-device-models.ts`.
- **States & copy:** `Detected hardware` vs `Verified runtime capability`, `Shared memory counted once`, `Agent OS ships without a model`, `Guided sample (Ready offline)`, `Local model (Bring your own file / runtime)`, `Connected provider (Review destination before sending data)`, `Missing backend`, `Insufficient memory`, `Interrupted download`, `Unsupported file`, `Cancelled`. Never infer training support from a GPU name.
- **C.1 API Contract Trace:** `GET /api/models/hardware-probe` (detected CPU/GPU/shared memory/disk), `POST /api/models/verify-capability` (live backend smoke check returning `{ backend, driver, model, quantization, usableMemoryGb, inferenceVerified, trainingVerified, fallbackReason }`), `POST /api/models/select` (explicit local or opt-in provider binding).
- **C.2 Form Completeness Gate:** Local model file/endpoint selector and connected provider form validate required URL/key/model fields, display source/size/license/disk/egress disclosure before confirmation, and disable submit while probing (`disabled={loading}`).
- **Pagination unwrap (R-23):** Unwrap discovered local/provider model lists defensively (`res?.models ?? res?.data ?? []`).
- **Error parsing pattern:** Parse missing Ollama/Unsloth/LM Studio, OOM, corrupted GGUF, or network errors (`err?.response?.data?.error || error.message`) into actionable alternatives (smaller quantization, CPU fallback, or offline sample) with **zero silent cloud fallback**.
- **Button loading state pattern:** `Verify backend`, `Connect local model`, `Cancel download`, and `Test connection` enforce `disabled={loading}` with safe cancellation.
- **Accessibility (MANDATORY — WCAG 2.1 AA):** Capability tables use semantic headers; progress & probe results announce via `aria-live="polite"`; error guidance attaches via `aria-describedby` and `role="alert"`.

## 4. Tests, Evidence & Rollback

- **Tests & Evidence:** `verify-phase40-device-models` (mocked low-memory, missing-backend, interrupted-download, unsupported-file, cancel, offline) + physical hardware matrix recorded separately (`D03`, `W02`) with exact backend, driver, model, quantization, usable memory, and fallback.
- **Rollback:** Reverting model selection falls back cleanly to `Guided sample` (`$0`, offline) without altering agent definitions.

## 5. Exclusions (Out of Scope)

| Item | Classification | Action |
|---|---|---|
| Bundling or shipping any LLM weights | Scope boundary | Permanently excluded (BYO model invariant) |
| Silent cloud fallback when local backend fails | Scope boundary | Explicitly forbidden by privacy boundary |
| Model weight training & A/B/C/D evaluation | Scope boundary | Implemented in Sprint `40.0.5` |

## 6. Exit Criteria

1. Hardware detection and verified runtime capability are visually and programmatically distinct; shared memory is counted once.
2. Missing backend, insufficient memory, interrupted download, unsupported file, cancellation, and offline path all recover cleanly with zero silent cloud fallback (`D03`).
3. Connected providers display destination and data-leaving-device review before any prompt is sent.
4. Automated suite passes; physical Windows (`Ryzen AI Max+ / 64 GB`), macOS, and Linux runs logged separately in [release-evidence-ledger.md](release-evidence-ledger.md).
