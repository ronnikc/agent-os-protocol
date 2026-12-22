<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 40 | Privacy, Permissions & Security Boundaries (`v6.3.0`)

[Phase overview](README.md) · [Architecture](architecture.md) · [Installed Acceptance Matrix](installed-acceptance-matrix.md)

## 1. Non-Negotiable Security & Privacy Invariants

1. **Zero silent cloud fallback:** When a local model, GPU backend, or training route is unavailable, explain honest alternatives (paired compute, CPU/quantized fallback, or sample task). Never silently route local prompts, files, or training data to a cloud provider.
2. **No shipped LLM & transparent downloads:** Agent OS ships no language model. Any user-initiated model download displays exact source, size, license/terms, required disk space, cancellation control, and whether any data leaves the device.
3. **Scoped per-agent authority:** Permissions (filesystem workspace, network egress, tool access, learning consent, spending) bind strictly to a single named agent. No permission or approval carries over to another agent.
4. **Learning off by default & separated consent:**
   - Fresh profiles start with memory capture, automatic learning, and weight training **OFF**.
   - Approving memory/skills **never** modifies model weights.
   - Training exclusions (private work, keys, passphrases, receipts, unapproved files) are enforced before dataset assembly.
   - Any candidate failing a required approval or safety gate is **automatically rejected** regardless of benchmark score.
5. **Single wallet & zero implicit spend (`6.1.0` reuse):**
   - Desktop wallet starts **locked** with `Browse only · $0` default and `Launch at login: Off`.
   - Unlocking, opening a deep link (`agent-os://`), or viewing a quote grants **zero** spending or execution permission.
   - Closing a window explains clearly what continues in the background; `Quit` respects in-flight work and locks signing authority.
6. **Private-by-default services:** Every newly created service defaults to `Private · This device only · $0`. Sharing with a second device, public listing, and paid monetization each require a separate explicit approval and revision-bound passing trial; editing invalidates stale trials immediately.
7. **Presenter Mode privacy wall:** Private filenames, drafts, wallet balances, internal IDs, notifications, command history, and operator controls are excluded from all Presenter frames, overlays, and exit transitions (verified with seeded private canaries in `D11`).
8. **Secret-free diagnostics & migration safety:** Diagnostic exports and `DESK-03` repair logs strip keys, passphrases, tokens, payment payloads, and private file contents. Migration never overwrites or downgrades the sole user profile.
