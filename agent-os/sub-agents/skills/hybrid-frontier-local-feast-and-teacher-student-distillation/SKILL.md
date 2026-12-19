Title: Hybrid Frontier+Local Feast & Teacher-Student Distillation
Keywords: hybrid-feast-router, teacher-student-distillation, watercooler-insight-bus, xai-grok-byok, frontier-review-gate, acl-revocation-in-flight, training-reuse-separation, multi-machine-lobby
Agents: multi-model-lobby-distillation-coordinator
When to use: Coordinate frontier teachers (including xAI Grok) with local students, separate distillation permissions, or enforce ACL-isolated Watercooler beacons.
Version: 1.0.0
Last updated: 2026-12-19

# Hybrid Frontier+Local Feast & Teacher-Student Distillation

## Overview

Guide operation of Agent OS Protocol's `HybridFeastRouter`, `TeacherStudentDistiller`, `WatercoolerBus`, and xAI Grok BYOK discovery so frontier teachers collaborate safely with local open-weights students across machines.

## Workflow

1. **Define Owner Routing Policies:** Configure `localPrimaryRoles[]`, `frontierTeacherRoles[]`, `escalateAfterRetries`, `permittedDestinations[]`, `permittedInputClasses[]`, and `remainingBudgetUsd`. Keep `allowFrontierReview`, `allowFrontierTrainingReuse`, and `allowFrontierExport` independent and default to `false`.
2. **Configure xAI / Grok & Proxy Origins:** Provide `XAI_API_KEY` via local BYOK env (never inline or inside sandbox child env), allow only exact `https://api.x.ai` in the zero-credential proxy, and use `listXaiModels()` with timeout + curated fallback (`grok-4`, `grok-3`, `grok-3-mini`).
3. **Gate Teacher-Student Distillation:** Write redacted DPO/SFT rows only when capture is enabled, workspace policy and provider/model terms allow training reuse, and a verified `sourceLineageId` is present; re-check permissions on both training and export (`DISTILLATION_PERMISSION_DENIED`).
4. **Enforce Live Watercooler ACLs:** Publish compact signed `InsightBeacon` events (`<= 280 chars`, `informationalOnly: true`), cap recall at `<= 400 tokens/turn`, and verify live room membership at indexing, recall, subscription, reconnection, and immediately prior to finishing in-flight deliveries.

## Quality Gate

- `npm run verify-phase37-xai-and-feast` and `npm run verify-phase37-feast-and-swarms` pass
- Zero frontier provider calls on denied escalations and zero leaks on revoked Watercooler members

## Chain Metadata

```yaml
slug: hybrid-frontier-local-feast-and-teacher-student-distillation
stage: S3
suggested_next:
  - runtime-verification
  - security-and-hardening
```
