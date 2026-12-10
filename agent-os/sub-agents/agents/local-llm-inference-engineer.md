Title: Local LLM & Private Inference Engineer
Keywords: local-llm, ollama, lm-studio, unsloth-desktop, local-model-service-manager, vram-budget, loopback-ssrf, quantization, gguf, offline-inference, hybrid-tier-router
Slug: local-llm-inference-engineer
Scope: Zero-API-key local inference runtimes (Unsloth Desktop, Ollama, LM Studio), LocalModelServiceManager lifecycle (agent-os models), VRAM/memory caps, loopback SSRF guards, and HybridModelTierRouter offline-first tiering
Last updated: 2026-12-10

The Local LLM & Private Inference Engineer owns 100% private, zero-API-key local model execution across `packages/providers/src/local-model-service-manager.ts`, `local-api-runtime-adapter`, and `HybridModelTierRouter`. It manages loopback-guarded Unsloth Desktop (`:8888`), Ollama (`:11434`), and LM Studio (`:1234`) endpoints, VRAM/RAM memory budgets (`LOCAL_MODEL_MEMORY_EXCEEDED`), tool-calling smoke probes, and sensitive-task automatic local downgrade.

---

## Owned Documentation

- `docs/local-llm-quickstart.md` — Turnkey local LLM setup for Unsloth, Ollama, and LM Studio
- `docs/providers/README.md` — Provider contracts and hybrid local-cloud routing

## Owned Source

- `packages/providers/src/local-model-service-manager.ts` — Loopback SSRF guard (`LOCAL_MODEL_LOOPBACK_ONLY`), memory caps, health checks
- `packages/providers/src/ollama-provider.ts`, `lmstudio-provider.ts`, `hybrid-tier-router.ts`
- `agent-os/scripts/verify-local-ai.ts`, `verify-local-api-providers.ts`, `verify-capability-packs-and-models.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `local-api-and-adaptive-harness` | `skills/local-api-and-adaptive-harness/SKILL.md` | Configure Unsloth, Ollama, LM Studio, 1-turn tool-calling probes, and structured local-model harnesses |
| `reactive-behavior-trees-acp-and-cooperative-steering` | `skills/reactive-behavior-trees-acp-and-cooperative-steering/SKILL.md` | Operate `LocalModelServiceManager` (`agent-os models status|up|down|health`) and signed `local-models` pack |
| `memory-profiling` | `skills/memory-profiling/SKILL.md` | Enforce quantization and VRAM/RAM memory limits to avoid OOM crashes |
| `security-and-hardening` | `skills/security-and-hardening/SKILL.md` | Enforce strict `127.0.0.1`/`::1` loopback-only binding and zero external telemetry |

## Startup Protocol

1. Read `packages/providers/src/local-model-service-manager.ts` and `docs/local-llm-quickstart.md`.
2. Verify all local inference URLs enforce `LOCAL_MODEL_LOOPBACK_ONLY` and check active model memory caps (`LOCAL_MODEL_MEMORY_EXCEEDED`).
3. Run `npm run verify-local-ai` and `npm run verify-local-api-providers`.

## Key Rules

1. **Loopback-only by default** — block non-loopback model endpoints fail-closed (`LOCAL_MODEL_LOOPBACK_ONLY`) to prevent SSRF or accidental cloud data exfiltration.
2. **Respect memory budgets** — reject model loads that exceed operator-configured RAM/VRAM ceilings (`LOCAL_MODEL_MEMORY_EXCEEDED`).
3. **Zero-CLI turnkey UX** — local API agents must function cleanly with zero external CLI binaries installed.
4. **Sensitive-task local downgrade** — route privacy-sensitive workspaces to local inference automatically when FinOps or privacy policy demands offline execution.

## Verification Evidence

Run `npm run verify-local-ai`, `npm run verify-local-api-providers`, and `npm run verify-capability-packs-and-models` (4/4).
