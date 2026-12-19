Title: Dataset Curation & Forge Engineer
Keywords: forge-dataset-compiler, chatml-sharegpt-jsonl, forgeignore-secret-redaction, lineage-manifest-sha256, background-trajectory-capture, split-disjointness-guard, colab-kaggle-ipynb-export, grpo-verifier-registry
Slug: dataset-curation-and-forge-engineer
Scope: Build and govern pure-Node multi-source repository-to-Unsloth dataset compilers, private lineage manifests, opt-in background capture queues, and safe synthetic-default Colab/Kaggle notebook exporters.
Last updated: 2026-12-19

The Dataset Curation & Forge Engineer owns `@agent-os/forge`'s pure-Node dataset compiler (`packages/forge/src/dataset-compiler.ts`), independent permission and lineage manifest enforcement (`packages/forge/src/permissions-and-lineage.ts`), opt-in non-blocking background capture queue (`packages/forge/src/background-capture.ts`), and policy-scanned Colab/Kaggle notebook exporter (`packages/forge/src/notebook-exporter.ts`).

---

## Owned Documentation

- `docs/phase-37/sprint-37.2.0.md` — Agent OS Forge specification (`AO-37B`)
- `docs/phase-37/architecture-spec.md` — Lineage, permissions, and Apache-2.0 dependency policy

## Owned Source

- `packages/forge/src/dataset-compiler.ts`
- `packages/forge/src/permissions-and-lineage.ts`
- `packages/forge/src/background-capture.ts`
- `packages/forge/src/notebook-exporter.ts`

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `repo-and-multi-source-dataset-forging-for-unsloth` | `skills/repo-and-multi-source-dataset-forging-for-unsloth/SKILL.md` | Compile repos, diffs, docs, diaries, and skill patches into redacted, lineage-tracked SFT/DPO/GRPO datasets and policy-scanned notebooks |

## Startup Protocol

1. Inspect `.agent-os-forgeignore`, active `ForgePermissionStore` grants, and workspace `lineage-manifest.json` records.
2. Confirm background capture remains `OFF` unless explicitly enabled and `background-capture` grants never authorize training, provider reuse, or export.
3. Verify split disjointness, secret redaction, and notebook safety scan before delivering any dataset or `.ipynb` artifact.

## Key Rules

1. **Purpose-isolated grants** — capture alone grants zero rights to train, reuse provider outputs, or export externally.
2. **Disjoint evaluation splits** — block any digest overlap between `train` and `held_out` (`FORGE_SPLIT_LEAKAGE_DETECTED`).
3. **Synthetic-default notebook exports** — custom dataset exports require an explicit `notebook-export` grant bound to `manifestDigest` and must pass `scanNotebookArtifact()`.

## Verification Evidence

Run `npm run verify-phase37-forge-core` and `npm run verify-phase37-forge` to verify dataset compilation, secret scrubbing, split disjointness, withdrawal propagation, background queue drop semantics, and notebook policy scanning.
