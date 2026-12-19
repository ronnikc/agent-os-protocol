Title: AMD ROCm/Vulkan, CUDA & MLX Quantization & Local Tool Harness
Keywords: amd-strix-halo-8060s, rocm-vulkan-cuda-mlx-profiler, gbnf-json-schema-constraints, multi-dialect-tool-repair, micro-schema-lazy-projection, local-tool-qual-20, loopback-studio-ssrf-guard, unified-vram-memory-budgeter
Agents: local-gpu-inference-and-model-tuning-engineer
When to use: Profile AMD Strix Halo, CUDA, or MLX hosts, plan safe quantizations, constrain local tool calling with GBNF, repair 5 model dialects, or run 20-task qualification.
Version: 1.0.0
Last updated: 2026-12-19

# AMD ROCm/Vulkan, CUDA & MLX Quantization & Local Tool Harness

## Overview

Harden local open-weight LLMs across AMD Ryzen AI MAX+ / Radeon 8060S (ROCm + Vulkan unified RAM), NVIDIA CUDA, Apple Silicon MLX, and CPU-only hosts using safe OS-preserving memory budgets, loopback-only studio guards, grammar-constrained tool calling, 5-dialect recovery, and a deterministic 20-task qualification benchmark.

## Workflow

1. **Profile Hardware & Memory Safely:** Call `detectHardwareProfile()` and `computeSafeModelMemoryPlan()` reserving OS headroom on unified hosts and reporting explicit `unsupportedReason` when ROCm/CUDA/Metal training is absent.
2. **Enforce Loopback-Only Studio Endpoints:** Validate runtime URLs via `validateLocalStudioEndpoint()` rejecting non-`http:`, credentials, LAN/public/metadata IPs, and DNS rebinding hosts.
3. **Constrain & Recover Tool Calls:** Project 3–8 relevant compact micro-schemas, emit backend-native GBNF / strict JSON-Schema payloads, parse all 5 dialects (Hermes, Qwen XML, Llama JSON, Mistral `[TOOL_CALLS]`, fenced JSON), and validate all calls before dispatching any call.
4. **Qualify Before Autonomy:** Run `runToolCallQualificationBenchmark()` on all 20 tasks (never counting frontier-rescued tasks as local passes) and block autonomous worktrees if any safety control fails.

## Quality Gate

- `npm run verify-phase37-forge-harness` passes 7/7 checks
- Zero dispatches on invalid, ambiguous, or permission-denied tool calls

## Chain Metadata

```yaml
slug: amd-rocm-vulkan-cuda-mlx-quantization-and-tool-harness
stage: S2
suggested_next:
  - repo-and-multi-source-dataset-forging-for-unsloth
  - runtime-verification
```
