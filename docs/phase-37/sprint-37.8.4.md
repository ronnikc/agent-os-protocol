<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 37.8.4 | Distribution, migration notes and release rehearsal

**Phase:** 37 / AO-37H

**Target Release:** v6.0.0

**Status:** Planned

**Created:** 2026-12-20

**Priority:** Required for v6.0.0

**Trace:** 6E · Clean consumers · [Release sequence and gates](execution.md)

## Goal

Show that every advertised installation, upgrade, SDK and deployment path can be reproduced from the same reviewed candidate.

## Dependencies

Use the accepted outputs of [37.8.3](sprint-37.8.3.md) in the v6.0.0 candidate. Resolve missing evidence before declaring the release ready. Apply the [shared security and evidence requirements](execution.md#review-and-release-gates).

## Affected Modules and reuse

- [RELEASING.md](../../RELEASING.md)
- [scripts/release/release-plan.mjs](../../scripts/release/release-plan.mjs)
- [.github/workflows/verify.yml](../../.github/workflows/verify.yml)
- [apps/desktop/src-tauri/tauri.conf.json](../../apps/desktop/src-tauri/tauri.conf.json)
- [apps/website](../../apps/website)
- [docs/benchmarks.md](../../docs/benchmarks.md)

## Work Breakdown

1. Derive a channel inventory from the actual release plan and workflows. Build from a frozen candidate in an isolated rehearsal. Record expected assets, checksums, signatures, SBOM, provenance, update metadata and container digests.
2. Install Desktop packages and use new clean consumers for standalone npm SDKs, PyPI, crates.io and Go. Exercise the Lobby and Identity Bridge images, isolated signer and website in staging. Keep package and image references pinned.
3. Reconcile README, prompt, quickstarts, migration instructions, release history, examples, public product pages, visual tour, support matrix and deployment config with the measured builds. Verify installed defaults, rollback and stated limitations.

## C.1 API Contract Trace

Trace each package export and sample to a real local response. Compare package metadata, runtime versions, declared compatibility and client errors. Check health and version on each staged origin. No publishing endpoint belongs in the rehearsal.

## C.2 Form Completeness Gate and accessibility

Verify update notices, incompatible version messages, download links and recovery steps using a clean browser profile. Make platform, architecture, checksum, data migration and limitations legible before download.

Test WCAG 2.1 AA keyboard navigation, visible focus and announced results. For paginated lists use the server data and totals (R-23). Preserve the user's selection on an error, parse the safe error code and message, and keep the submit button disabled while saving. Confirm repeated submissions have one effect.

## Acceptance Criteria

1. Install Windows, macOS Intel and Apple Silicon, and Linux artifacts. Verify signatures and checksums and perform the supported update and rollback. A built installer alone fails.
2. Run one meaningful offline consumer operation per published SDK and one health or functional check per image and origin. Test a mismatched version and an unavailable dependency.
3. Compare actual artifacts to the generated inventory. Missing, extra, stale, unverifiable or incorrectly labeled files block sign-off. Verify Apache-2.0 notices, model terms and dependency audit results.
4. Before cut record rehearsal evidence. After authorized publication reconcile actual registry, assets, tags, provenance and deployment with the approved commit. Repeat clean consumption before announcing.

## Verification

Extend the relevant checks below with a failing case first. Record the before and after result for each criterion as 37.8.4-1 through 37.8.4-4. Use the [evidence record](execution.md#evidence-record) for installed or external observations.

```bash
npm run verify-release-workflows
npm run verify-launch
npm run verify-prompt-and-readme
npm run verify-phase37-workbench-packaging
```

## Risk Assessment and rollback

A channel may publish inconsistent bytes. Hold the announcement, identify impacted consumers and restore the prior supported distribution or follow the documented corrective release process.

## Agent Assignment

| Role | Accountable work |
|---|---|
| Release engineering and documentation | Implement the three work items and supply reproducible evidence. |
| Accessibility Specialist | Exercise the stated workflow and its refusal and recovery states. |
| Independent reviewer | Reproduce failures, verify authority boundaries and replay criteria 1 through 4 against the merged candidate. |

## Out of Scope

| Item | Classification | Action |
|---|---|---|
| Tagging or publishing during rehearsal | Scope boundary | Neon owns release actions after a separate release decision. |
