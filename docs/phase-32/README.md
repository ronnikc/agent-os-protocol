# Phase 32 — Production Harness Hardening (`AO-32A` – `AO-32F`)

Phase 32 closes every production agent harness edge case across tool scheduling, prompt-cache stability, compaction, turn cancellation/streaming, local shell jobs, operational reliability, and browser safety — while preserving 100% of Agent OS Protocol's fail-closed cryptographic governance guarantees.

## Workstreams

| Sprint | Module | Capabilities Shipped |
| --- | --- | --- |
| **AO-32A** | `packages/adapters/src/harness-tool-scheduler.ts` | Parallel independent reads (`Promise.all`) with sequential ordering barriers for writes; argument-specific validation with exact byte-overrun feedback; non-JSON-Schema safety rules (path traversal, NUL bytes, blank commands); missing-tool recovery (`UNKNOWN_TOOL`); paginated, token-budgeted `ToolCatalogManager` with lazy full instructions on first use and `interactiveAuthAllowed: false`. |
| **AO-32B** | `packages/adapters/src/harness-context-guard.ts` | Prompt-cache-safe `buildCacheStablePrompt` (static prefix + canonically sorted tool list, dynamic task/memory deltas outside the prefix); latest-version `deduplicateMemoryUpdates`; per-model `resolveModelCompactionProfile`; separate `automatic` vs. `manual` `compactConversationHistory` with pre-trim measurement, base64 screenshot placeholder compaction, and deleted-file annotation; `sanitizeToolOutputAttachmentSyntax`; fail-closed `assertSessionHistoryIntact`. |
| **AO-32C** | `packages/adapters/src/harness-turn-controller.ts` & `packages/adapters/src/api-runtime.ts` | Per-turn `AbortController` + monotonic `turnId` fence (Stop cancels in-flight calls, distinguishes `user_stop` vs. `provider_abort`, prevents late Stop from killing turn N+1, holds queued messages after Stop); steering vs. ordered queued follow-ups; overflow-safe `computeCappedBackoffMs`; `detectEmbeddedStreamChunkError` for HTTP-200 SSE error chunks; non-duplicating `streamWithMidAnswerRecovery`; orphan user message rollback on failed provider calls. |
| **AO-32D** | `packages/adapters/src/local-tools.ts` | `maxBackgroundJobs` concurrency cap (`MAX_BACKGROUND_JOBS_EXCEEDED`); `run_shell(promote_on_timeout=true)` promoting timed-out commands to live background jobs; blocking `wait_shell_job(job_id, timeout_ms)` eliminating polling loops; honest `exit_code` / `signal` / `exit_status` (`exited` \| `signaled` \| `lost` \| `timed_out`); `truncateAndRedactDetailed` reporting exact `bytes_over_limit`; optimistic `edit_file(expected_sha256)` compare-and-swap (`CONCURRENT_EDIT_CONFLICT`). |
| **AO-32E** | `packages/protocol-core/src/harness-reliability.ts` & `packages/browser-tools/src/takeover-and-recorder.ts` | `IdempotentRequestTracker` (`never_sent` vs. `sent_no_ack` vs. `acked`, stable idempotency keys, write-landed recovery); `RunCompletionLedger` (exact-once completion logging); `WorkerFenceGuard` (monotonic fencing tokens, idle/isolated subagent parent finish, human-wait wake guard); `AgentRuntimeClock` (excludes human wait time) & `normalizeCachedTokenUsage` (counts cached tokens once); `BillingHoldManager` (auto-release on worker crash); `ApprovalBatcher` (batched review cards bound to account/action/run/version, one-time vs. standing permissions, Q&A memory & refresh recovery); `AuthSessionGuard` (resume after sign-in, account verification, cancelled-login fence); `computeUnpauseScheduleAction` & `selectCurrentDayOutputs`; `ArtifactDeliveryTracker` (byte-for-byte SHA-256 verification + delivery-only retry); `SandboxLivenessMonitor` (unresponsive "running" VM & sleep/wake detection); `redactVerificationCodesSafe` (OTP redaction preserving PR `#123` & SHAs); `BrowserSubmitGuard` (blocks double-submit after timeout) & `selectReachableBrowserRuntime` (loopback browser routing). |
| **AO-32F** | `agent-os/scripts/verify-phase32-harness.ts` | End-to-end deterministic verification suite wired into `npm run verify-phase32-harness` and `npm run verify-all`. |

## Verification

```bash
npm run build-sdk
npm run verify-phase32-harness
```
