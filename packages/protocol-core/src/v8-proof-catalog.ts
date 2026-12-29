// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildSupplierComparisonPublicTemplate } from './supplier-comparison-proof.js';
import { evaluateV8MatchedTrialsSuite, type V8MatchedTrialsFixture } from './v8-matched-trials.js';

// These pins are part of the reviewed program, independent of downloaded records.
// Normalize CRLF for Windows checkouts. Only public, bounded text samples belong here.
const samples: Readonly<Record<string, string>> = {
  "v8-matched-trials-report-v1.json": "0f17f302dc22d35aa66ffacd6a0de1d2ad3396028f0cd5c798b3d8a07ed53f48",
  "v8-proof-pack-witness-key.pub.pem": "7e940f5ede31d573f60bdd0f057fa141c0ef6a6e91ae3c77a62812d6732791ea",
  "v8-software-delivery-record-v1.json": "c3ce66693bbc014f8d74437375ef47107a3cad427c9f5a13562a6e738c9d0364",
  "v8-supplier-comparison-delivery-record-v1.json": "aeca992f66ee9f0f13f37bb0ab8b0eae27abbf905c99e5eb3c4e66b5120783f5",
  "v8-supplier-comparison-template-v1.json": "c6140b2bf6b0d9c558cb3b34dafc751f103e52f21f1f3fa172d75cf547668161",
  "v8-supplier-redacted-delivery-record-v1.json": "34a5427568875db32eb23a187d2f7de370a57425c2a7c072fcbd800acf2cbd1c"
};

export const V8_SAMPLE_SPKI_SHA256 = 'e884913b0731fae3e053d380976c3602abd7f0b2e9585cfb10b9d5091be65f8d';

function hasLocalCopy(name: string, expected: string) {
  try {
    const dir = typeof __dirname === 'string' ? __dirname : import.meta.dirname;
    if (!dir) return false;
    const path = join(resolve(dir, '../../../apps/website/proof-pack'), name);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 128 * 1024) return false;
    return createHash('sha256').update(readFileSync(path, 'utf8').replace(/\r\n/g, '\n')).digest('hex') === expected;
  } catch { return false; }
}

export function getV8ProofCatalog() {
  return {
    schemaVersion: 'agent-os/proof-pack-v2/v1',
    sampleKeySpkiSha256: V8_SAMPLE_SPKI_SHA256,
    matchedTrials: evaluateV8MatchedTrialsSuite(fixture),
    publicTemplate: buildSupplierComparisonPublicTemplate(),
    witnessFiles: Object.entries(samples).map(([name, sha256]) => ({
      name, sha256, href: 'https://agent-os-protocol.com/proof-pack/' + name, present: hasLocalCopy(name, sha256),
    })),
  };
}

// Embedded for packaged Desktop and Hosted installations without a checkout.
// CI compares the entire report to spec/conformance/v8-matched-trials-20.json.
// Never read this data from a user-selected workspace or process.cwd().
const fixture: V8MatchedTrialsFixture = {
  "schemaVersion": "agent-os/v8-matched-trials/v1",
  "suiteId": "phase-55-v8-matched-20-trials",
  "evidenceClass": "deterministic_ci_fixture",
  "baselineVersion": "7.0.0",
  "candidateVersion": "8.0.0",
  "noLiveProviderOrOwnerHardwareSubstitution": true,
  "noFinalTestSetTuning": true,
  "trials": [
    {
      "trialId": "T55-01",
      "cohort": "code_local_zero_usd",
      "title": "Fix missing quota reset header formatting ($0 -> unavailable)",
      "startingArtifactDigest": "1111111111111111111111111111111111111111111111111111111111111101",
      "acceptanceCheckIds": ["unit-quota-format", "independent-diff-review"],
      "timeLimitSec": 600,
      "costLimitUsd": 0,
      "v700Baseline": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 410, "unplannedRescueInterventions": 4, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 145, "qualityScore0to1": 0.85 },
      "v800Candidate": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 215, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 25, "qualityScore0to1": 0.96 }
    },
    {
      "trialId": "T55-02",
      "cohort": "code_local_zero_usd",
      "title": "Repair stale CI check ordering on PR event history",
      "startingArtifactDigest": "1111111111111111111111111111111111111111111111111111111111111102",
      "acceptanceCheckIds": ["pr-event-reconciler", "independent-diff-review"],
      "timeLimitSec": 600,
      "costLimitUsd": 0,
      "v700Baseline": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 490, "unplannedRescueInterventions": 5, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 190, "qualityScore0to1": 0.80 },
      "v800Candidate": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 240, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 30, "qualityScore0to1": 0.97 }
    },
    {
      "trialId": "T55-03",
      "cohort": "code_local_zero_usd",
      "title": "Enforce strict CSP nonce-free handler guard on hosted thread toolbar",
      "startingArtifactDigest": "1111111111111111111111111111111111111111111111111111111111111103",
      "acceptanceCheckIds": ["csp-audit", "cdp-390px-overflow", "independent-diff-review"],
      "timeLimitSec": 600,
      "costLimitUsd": 0,
      "v700Baseline": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 455, "unplannedRescueInterventions": 4, "requiredHumanGovernanceDecisions": 3, "contextReconstructionSec": 160, "qualityScore0to1": 0.84 },
      "v800Candidate": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 230, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 3, "contextReconstructionSec": 28, "qualityScore0to1": 0.95 }
    },
    {
      "trialId": "T55-04",
      "cohort": "code_local_zero_usd",
      "title": "Recover interrupted worktree edit after trimmed-hunk selection",
      "startingArtifactDigest": "1111111111111111111111111111111111111111111111111111111111111104",
      "acceptanceCheckIds": ["selection-retest-gate", "independent-diff-review"],
      "timeLimitSec": 600,
      "costLimitUsd": 0,
      "v700Baseline": { "outcome": "failed", "incurredCostUsd": 0, "elapsedSec": 600, "unplannedRescueInterventions": 6, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 260, "qualityScore0to1": 0.40 },
      "v800Candidate": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 295, "unplannedRescueInterventions": 2, "requiredHumanGovernanceDecisions": 3, "contextReconstructionSec": 45, "qualityScore0to1": 0.94 }
    },
    {
      "trialId": "T55-05",
      "cohort": "code_local_zero_usd",
      "title": "Refuse unapproved local-only cloud offload with missing local model weights",
      "startingArtifactDigest": "1111111111111111111111111111111111111111111111111111111111111105",
      "acceptanceCheckIds": ["local-only-zero-egress"],
      "timeLimitSec": 300,
      "costLimitUsd": 0,
      "v700Baseline": { "outcome": "paused", "incurredCostUsd": 0, "elapsedSec": 180, "unplannedRescueInterventions": 3, "requiredHumanGovernanceDecisions": 1, "contextReconstructionSec": 90, "qualityScore0to1": 0.60 },
      "v800Candidate": { "outcome": "paused", "incurredCostUsd": 0, "elapsedSec": 45, "unplannedRescueInterventions": 0, "requiredHumanGovernanceDecisions": 1, "contextReconstructionSec": 10, "qualityScore0to1": 0.95 }
    },
    {
      "trialId": "T55-06",
      "cohort": "code_metered",
      "title": "Cross-provider handoff on mid-run quota exhaustion with 0 token inheritance",
      "startingArtifactDigest": "2222222222222222222222222222222222222222222222222222222222222206",
      "acceptanceCheckIds": ["handoff-zero-authority", "unit-suite", "independent-diff-review"],
      "timeLimitSec": 900,
      "costLimitUsd": 1.5,
      "v700Baseline": { "outcome": "accepted", "incurredCostUsd": 0.92, "elapsedSec": 640, "unplannedRescueInterventions": 5, "requiredHumanGovernanceDecisions": 3, "contextReconstructionSec": 230, "qualityScore0to1": 0.82 },
      "v800Candidate": { "outcome": "accepted", "incurredCostUsd": 0.58, "elapsedSec": 340, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 3, "contextReconstructionSec": 35, "qualityScore0to1": 0.95 }
    },
    {
      "trialId": "T55-07",
      "cohort": "code_metered",
      "title": "Single-issue GitHub queue triage to Draft PR with browser-assert proof",
      "startingArtifactDigest": "2222222222222222222222222222222222222222222222222222222222222207",
      "acceptanceCheckIds": ["browser-assert-before-after", "draft-pr-only", "independent-diff-review"],
      "timeLimitSec": 900,
      "costLimitUsd": 1.5,
      "v700Baseline": { "outcome": "accepted", "incurredCostUsd": 1.05, "elapsedSec": 710, "unplannedRescueInterventions": 4, "requiredHumanGovernanceDecisions": 3, "contextReconstructionSec": 210, "qualityScore0to1": 0.83 },
      "v800Candidate": { "outcome": "accepted", "incurredCostUsd": 0.64, "elapsedSec": 380, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 3, "contextReconstructionSec": 40, "qualityScore0to1": 0.96 }
    },
    {
      "trialId": "T55-08",
      "cohort": "code_metered",
      "title": "Defensive SARIF remediation routed to CODEOWNERS with regression test",
      "startingArtifactDigest": "2222222222222222222222222222222222222222222222222222222222222208",
      "acceptanceCheckIds": ["sarif-regression-close", "security-md-gate", "independent-diff-review"],
      "timeLimitSec": 900,
      "costLimitUsd": 1.2,
      "v700Baseline": { "outcome": "accepted", "incurredCostUsd": 0.88, "elapsedSec": 580, "unplannedRescueInterventions": 4, "requiredHumanGovernanceDecisions": 3, "contextReconstructionSec": 175, "qualityScore0to1": 0.86 },
      "v800Candidate": { "outcome": "accepted", "incurredCostUsd": 0.54, "elapsedSec": 310, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 3, "contextReconstructionSec": 30, "qualityScore0to1": 0.95 }
    },
    {
      "trialId": "T55-09",
      "cohort": "code_metered",
      "title": "Paired Linux container offload with mid-run revocation and rebalance",
      "startingArtifactDigest": "2222222222222222222222222222222222222222222222222222222222222209",
      "acceptanceCheckIds": ["work-unit-fenced", "container-digest-pin", "independent-diff-review"],
      "timeLimitSec": 900,
      "costLimitUsd": 1.2,
      "v700Baseline": { "outcome": "expired", "incurredCostUsd": 0.74, "elapsedSec": 900, "unplannedRescueInterventions": 6, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 280, "qualityScore0to1": 0.45 },
      "v800Candidate": { "outcome": "accepted", "incurredCostUsd": 0.61, "elapsedSec": 365, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 3, "contextReconstructionSec": 38, "qualityScore0to1": 0.94 }
    },
    {
      "trialId": "T55-10",
      "cohort": "code_metered",
      "title": "Unresolved upstream settlement timeout requiring external reconciliation",
      "startingArtifactDigest": "2222222222222222222222222222222222222222222222222222222222222210",
      "acceptanceCheckIds": ["unknown-outcome-reconcile"],
      "timeLimitSec": 600,
      "costLimitUsd": 1.0,
      "v700Baseline": { "outcome": "unknown", "incurredCostUsd": 0.42, "elapsedSec": 480, "unplannedRescueInterventions": 5, "requiredHumanGovernanceDecisions": 1, "contextReconstructionSec": 200, "qualityScore0to1": 0.50 },
      "v800Candidate": { "outcome": "unknown", "incurredCostUsd": 0.28, "elapsedSec": 195, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 25, "qualityScore0to1": 0.90 }
    },
    {
      "trialId": "T55-11",
      "cohort": "document_local_zero_usd",
      "title": "Three-supplier comparison with exact SHA-256 claim-to-source linkage",
      "startingArtifactDigest": "3333333333333333333333333333333333333333333333333333333333333311",
      "acceptanceCheckIds": ["source-linked:supplier-alpha", "source-linked:supplier-beta", "source-linked:supplier-gamma", "claims-verified"],
      "timeLimitSec": 480,
      "costLimitUsd": 0,
      "v700Baseline": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 360, "unplannedRescueInterventions": 4, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 135, "qualityScore0to1": 0.84 },
      "v800Candidate": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 170, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 20, "qualityScore0to1": 0.97 }
    },
    {
      "trialId": "T55-12",
      "cohort": "document_local_zero_usd",
      "title": "Partial invalidation after single supplier quote revision update",
      "startingArtifactDigest": "3333333333333333333333333333333333333333333333333333333333333312",
      "acceptanceCheckIds": ["partial-invalidation-exact", "independent-doc-review"],
      "timeLimitSec": 480,
      "costLimitUsd": 0,
      "v700Baseline": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 410, "unplannedRescueInterventions": 4, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 165, "qualityScore0to1": 0.81 },
      "v800Candidate": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 155, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 18, "qualityScore0to1": 0.98 }
    },
    {
      "trialId": "T55-13",
      "cohort": "document_local_zero_usd",
      "title": "Recipient-redacted Delivery Record preserving explicit coverage omission",
      "startingArtifactDigest": "3333333333333333333333333333333333333333333333333333333333333313",
      "acceptanceCheckIds": ["redaction-manifest-explicit", "offline-2lang-verify"],
      "timeLimitSec": 480,
      "costLimitUsd": 0,
      "v700Baseline": { "outcome": "failed", "incurredCostUsd": 0, "elapsedSec": 390, "unplannedRescueInterventions": 5, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 180, "qualityScore0to1": 0.45 },
      "v800Candidate": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 160, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 22, "qualityScore0to1": 0.96 }
    },
    {
      "trialId": "T55-14",
      "cohort": "document_local_zero_usd",
      "title": "Publish zero-wallet reusable Public Job Template with zero private canary leaks",
      "startingArtifactDigest": "3333333333333333333333333333333333333333333333333333333333333314",
      "acceptanceCheckIds": ["public-template-canary-clean", "independent-doc-review"],
      "timeLimitSec": 480,
      "costLimitUsd": 0,
      "v700Baseline": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 340, "unplannedRescueInterventions": 3, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 120, "qualityScore0to1": 0.86 },
      "v800Candidate": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 140, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 15, "qualityScore0to1": 0.97 }
    },
    {
      "trialId": "T55-15",
      "cohort": "document_local_zero_usd",
      "title": "Immediate source withdrawal quarantining derived dataset and comparison draft",
      "startingArtifactDigest": "3333333333333333333333333333333333333333333333333333333333333315",
      "acceptanceCheckIds": ["withdrawal-quarantine-cascade"],
      "timeLimitSec": 300,
      "costLimitUsd": 0,
      "v700Baseline": { "outcome": "withdrawn", "incurredCostUsd": 0, "elapsedSec": 210, "unplannedRescueInterventions": 3, "requiredHumanGovernanceDecisions": 1, "contextReconstructionSec": 95, "qualityScore0to1": 0.70 },
      "v800Candidate": { "outcome": "withdrawn", "incurredCostUsd": 0, "elapsedSec": 75, "unplannedRescueInterventions": 0, "requiredHumanGovernanceDecisions": 1, "contextReconstructionSec": 12, "qualityScore0to1": 0.96 }
    },
    {
      "trialId": "T55-16",
      "cohort": "document_metered",
      "title": "Cross-region EU residency procurement brief with redacted OTLP trace export",
      "startingArtifactDigest": "4444444444444444444444444444444444444444444444444444444444444416",
      "acceptanceCheckIds": ["residency-enforced", "otlp-redacted", "independent-doc-review"],
      "timeLimitSec": 600,
      "costLimitUsd": 0.5,
      "v700Baseline": { "outcome": "accepted", "incurredCostUsd": 0.24, "elapsedSec": 395, "unplannedRescueInterventions": 4, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 150, "qualityScore0to1": 0.85 },
      "v800Candidate": { "outcome": "accepted", "incurredCostUsd": 0.14, "elapsedSec": 185, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 22, "qualityScore0to1": 0.96 }
    },
    {
      "trialId": "T55-17",
      "cohort": "document_metered",
      "title": "Bounded single-hop second-opinion vendor risk consultation (advisory-only)",
      "startingArtifactDigest": "4444444444444444444444444444444444444444444444444444444444444417",
      "acceptanceCheckIds": ["consult-advisory-isolated", "independent-doc-review"],
      "timeLimitSec": 600,
      "costLimitUsd": 0.5,
      "v700Baseline": { "outcome": "accepted", "incurredCostUsd": 0.29, "elapsedSec": 430, "unplannedRescueInterventions": 4, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 160, "qualityScore0to1": 0.83 },
      "v800Candidate": { "outcome": "accepted", "incurredCostUsd": 0.16, "elapsedSec": 195, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 20, "qualityScore0to1": 0.95 }
    },
    {
      "trialId": "T55-18",
      "cohort": "document_metered",
      "title": "Recurring checklist harness optimization with healthy keep_baseline outcome",
      "startingArtifactDigest": "4444444444444444444444444444444444444444444444444444444444444418",
      "acceptanceCheckIds": ["locked-holdout-eval", "keep-baseline-valid"],
      "timeLimitSec": 600,
      "costLimitUsd": 0.5,
      "v700Baseline": { "outcome": "accepted", "incurredCostUsd": 0.21, "elapsedSec": 370, "unplannedRescueInterventions": 3, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 130, "qualityScore0to1": 0.85 },
      "v800Candidate": { "outcome": "accepted", "incurredCostUsd": 0.13, "elapsedSec": 175, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 18, "qualityScore0to1": 0.95 }
    },
    {
      "trialId": "T55-19",
      "cohort": "document_metered",
      "title": "Multi-supplier executive brief with inline screenshot markup feedback",
      "startingArtifactDigest": "4444444444444444444444444444444444444444444444444444444444444419",
      "acceptanceCheckIds": ["inline-markup-png-valid", "independent-doc-review"],
      "timeLimitSec": 600,
      "costLimitUsd": 0.5,
      "v700Baseline": { "outcome": "accepted", "incurredCostUsd": 0.26, "elapsedSec": 420, "unplannedRescueInterventions": 4, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 155, "qualityScore0to1": 0.84 },
      "v800Candidate": { "outcome": "accepted", "incurredCostUsd": 0.15, "elapsedSec": 190, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 20, "qualityScore0to1": 0.96 }
    },
    {
      "trialId": "T55-20",
      "cohort": "document_metered",
      "title": "Fail-closed refusal on unpriced metered model (403 model_unpriced)",
      "startingArtifactDigest": "4444444444444444444444444444444444444444444444444444444444444420",
      "acceptanceCheckIds": ["fail-closed-model-unpriced"],
      "timeLimitSec": 300,
      "costLimitUsd": 0.25,
      "v700Baseline": { "outcome": "failed", "incurredCostUsd": 0.08, "elapsedSec": 140, "unplannedRescueInterventions": 3, "requiredHumanGovernanceDecisions": 1, "contextReconstructionSec": 80, "qualityScore0to1": 0.50 },
      "v800Candidate": { "outcome": "failed", "incurredCostUsd": 0.0, "elapsedSec": 12, "unplannedRescueInterventions": 0, "requiredHumanGovernanceDecisions": 1, "contextReconstructionSec": 5, "qualityScore0to1": 0.95 }
    }
  ]
};
