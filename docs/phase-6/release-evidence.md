<!-- SPDX-License-Identifier: Apache-2.0 -->

# Phase 6 — Release Evidence & Verification Ledger (`v1.4.0`)

## Automated Dual-OS CI Verification (`ubuntu-latest` + `windows-latest`)

| Sprint | PR | Verification Gate | Result |
| :--- | :--- | :--- | :--- |
| **Phase 6 Plan** | `#354` | `npm run verify-launch` (58/58) | Green (Ubuntu + Windows) |
| **6.0.0 (`AO-6A`)** | `#355` | `npm run verify-memory-v3` (6/6), `npm run verify-memory` (16/16), pure-Node post-merge graph (zero `jq`) | Green (Ubuntu + Windows) |
| **6.1.0 (`AO-6B`)** | `#356` | `npm run verify-memory-v3` (8/8), `npm run verify-ui` (18/18), sidecar bundle | Green (Ubuntu + Windows) |
| **6.2.0 (`AO-6C`)** | `#357` | `npm run verify-loop` (29/29), `npm run verify-loop-live` (4/4), sidecar bundle | Green (Ubuntu + Windows) |
| **6.3.0 (`AO-6D`)** | `#358` | `npm run verify-self-learning` (4/4), `npm run verify-memory` (16/16), `npm run eval -- --demo` | Green (Ubuntu + Windows) |
| **6.4.0 (`AO-6E`)** | `#359` | `npm run verify-coordination` (5/5), `npm run verify-lobby` (42/42), sidecar bundle | Green (Ubuntu + Windows) |
| **6.5.0 (`AO-6F`)** | `#360` | `npm run verify-phase6-e2e` (7/7), full `npm run verify-all`, `release-desktop.yml` Linux filter fix | Green (Ubuntu + Windows) |

## Security & Reliability Invariants Verified
- **Secret Hygiene:** `MemoryStore`, `SelfLearningEngine`, `GoalBlackboardStore`, and `HandoffRegistry` all redact API keys, tokens, and private keys via `redactSensitiveText()` before SQLite or in-memory storage.
- **No Silent Skill Drift:** Closed-loop self-learning only writes `pending_review` proposals + regression `eval_cases`; active skill files are never auto-mutated without explicit human approval.
- **Byte-for-Byte Regression Safety:** `LiveSandboxLoopDriver` isolates each loop iteration inside `LocalSnapshotSandbox` and restores baseline files automatically on `regression_blocked`.
- **Maker-Checker Independence:** Both `LiveSandboxLoopDriver` and `HandoffRegistry` reject self-approval (`reviewer === author`).
- **Clean Multi-OS Packaging:** `.github/workflows/release-desktop.yml` excludes cached `linuxdeploy*.AppImage` helpers during artifact collection for `v1.4.0`+.
