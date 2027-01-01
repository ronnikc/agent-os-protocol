<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Open Prefix / KV-Continuity Adapter Contract (`prefix-kv-adapter/v1`)

## 1. Purpose
Unmodified local inference engines (`Ollama`, `LM Studio`, `llama.cpp`, `vLLM`, `SGLang`, `MLX`, `Unsloth`) differ in whether they expose native KV-slot or prefix-state continuation APIs. Rather than forking engines or faking cross-engine KV portability, Agent OS Protocol defines an **optional, fail-closed adapter contract** with explicit graceful fallback.

## 2. Mandatory 8-Key Isolation Tuple
Every cache lookup, write, and invalidation MUST be keyed strictly by the SHA-256 digest of the canonical 8-tuple:

```json
{
  "tenant": "<tenant-id>",
  "project": "<project-id>",
  "principal": "<principal-id>",
  "policyEpoch": "<policy-epoch-string>",
  "model": "<pinned-model-id>",
  "tokenizer": "<pinned-tokenizer-id>",
  "parameters": { "temperature": 0, "topP": 1, "maxTokens": 512, "seed": 42 },
  "exactOrderedInput": ["<ordered-system-and-prefix-messages>"]
}
```

### Non-Negotiable Isolation & Invalidation Rules
1. **Zero cross-tenant / cross-project / cross-principal reuse:** Two tenants sending the **exact identical prompt** to the same local model MUST produce distinct cache keys and MUST NOT observe each other's prefix state, slot handles, or prior tool/policy authority.
2. **Exact ordered input match:** Any prefix edit, reordering, or tokenizer/parameter change MUST result in a cache miss (`prefix_mismatch`), falling back cleanly to the trusted target inference path.
3. **Instant invalidation:** Calling `invalidatePrincipal()`, `invalidatePolicyEpoch()`, `invalidateModel()`, or `invalidateTenant()` immediately removes or fences every matching cache entry so revoked principals or rotated policies can never reuse stale prefix state.
4. **No cached authority:** Cached KV/prefix entries carry **zero** authorization grants, wallet limits, tool approvals, or `DecisionReceipt` state. Every turn re-evaluates live caller scopes and project policy before dispatch.
5. **Graceful fallback on unmodified engines:** If an engine has no native KV-continuity hook, the adapter reports `status: 'exact_prefix_fallback'` or `status: 'unsupported'` and delegates cleanly to the exact ordered prompt prefix on the target engine without failing or falsely claiming native KV acceleration.
