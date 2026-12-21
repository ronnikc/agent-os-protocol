Title: Repo & Multi-Source Dataset Forging for Unsloth
Keywords: forge-dataset-compiler, chatml-sharegpt-jsonl, forgeignore-secret-redaction, lineage-manifest-sha256, background-trajectory-capture, split-disjointness-guard, colab-kaggle-ipynb-export, grpo-verifier-registry
Agents: dataset-curation-and-forge-engineer
When to use: Compile repositories, git diffs, docs, diaries, and skill patches into redacted SFT/DPO/GRPO datasets, manage opt-in background capture, or export safe Colab/Kaggle notebooks.
Version: 1.0.0
Last updated: 2026-12-19

# Repo & Multi-Source Dataset Forging for Unsloth

## Overview

Guide pure-Node dataset compilation inside `@agent-os/forge` with purpose-isolated permissions, private lineage manifests, secret redaction, disjoint `train`/`held_out` splits, non-blocking background capture, and policy-scanned synthetic-default Colab/Kaggle notebook exports.

## Workflow

1. **Enforce Permission & Lineage Boundaries:** Issue exact-purpose grants (`background-capture`, `local-training`, `provider-reuse`, `notebook-export`). Never allow capture alone to authorize training, reuse, or export.
2. **Compile Multi-Source Datasets Safely:** Honor `.agent-os-forgeignore`, refuse escaping symlinks, scrub every row via `redactSensitiveText`, deduplicate by SHA-256, validate GRPO `verifierId` against the approved local registry, verify `assertSplitDisjoint`, and write strictly inside gitignored `.agent-os/forge/datasets/`.
3. **Operate Opt-In Background Capture:** Keep capture `OFF` by default; drop newest on full queue without blocking dispatch; require verified outcomes, paired DPO negatives, and active `provider-reuse` grants.
4. **Export Policy-Scanned Notebooks:** Default to `mode: 'synthetic'`. Require a matching `notebook-export` grant for custom rows and run `scanNotebookArtifact()` to reject host paths, secrets, and AGPL-3.0 references.

## Quality Gate

- `npm run verify-phase37-forge-core` passes 6/6 offline checks
- `lineage-manifest.json` exists with deterministic `manifestDigest` and zero train/held_out overlap

## Chain Metadata

```yaml
slug: repo-and-multi-source-dataset-forging-for-unsloth
stage: S2
suggested_next:
  - unsloth-rocm-qlora-grpo-and-selfforge-promotion
  - runtime-verification
```
