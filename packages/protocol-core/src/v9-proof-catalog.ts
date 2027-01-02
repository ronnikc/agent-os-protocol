// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 62 / Sprint 62.0.3 (`V9-23`) — Independently SHA-256-Pinned Public Proof Pack v3 Catalog.
 *
 * Security & honesty invariants:
 * - All 5 Proof Pack v3 witness artifacts AND all 9 files of the 3 `connect-src 'none'` offline
 *   replays are pinned independently in reviewed source code (CRLF-normalized for Windows checkouts).
 * - Embeds the verbatim Sprint 62.0.0 frozen `v9-matched-trials-20.json` fixture for packaged Desktop
 *   and Hosted installations without a repository checkout (never reading from `process.cwd()` or
 *   user-selected workspaces), while CI verifies exact equality against `spec/conformance/v9-matched-trials-20.json`.
 * - Strictly excludes real operator credentials, local stores, signing keys, or private workspace paths.
 */

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  evaluateV9MatchedTrialsSuite,
  PINNED_V9_MATCHED_TRIALS_SHA256,
  type V9MatchedTrialsReport,
} from './v9-matched-trials.js';

export const V9_SAMPLE_SPKI_SHA256 =
  'cafda40c5095989de0719823741b80003ca008d22def8c3286c9505200a2ef65';

export const V9_PROOF_PACK_WITNESS_PINS: Readonly<Record<string, string>> = Object.freeze({
  'v9-proof-pack-witness-key.pub.pem':
    '2c6da558f1693f6f56150e0758a7bb9b25c1078444f800c2d5e78da4e6b2202f',
  'v9-software-fleet-delivery-record-v1.1.json':
    '0fa2b8faec5e9e3f42ca9032af5b15e81153e977d2a7d70e118a1e78c0c6b684',
  'v9-noncode-fleet-delivery-record-v1.1.json':
    '61c05f1640fcfa601e13ce47f448cc0d9eaf888bdb472b1c6e87d5509958ebe1',
  'v9-noncode-fleet-redacted-v1.1.json':
    'f02e6b82e13df67adc89aab3cdcfca2411844bd1864d948a7bdd60131f5fcbae',
  'v9-matched-trials-report-v1.json':
    'a7bfdfc98668940e7a2d05607d8a349d40f4facccd4f9b251c0f1c4e134525cf',
});

export const V9_OFFLINE_REPLAY_PINS: Readonly<Record<string, string>> = Object.freeze({
  'process-flow-replay.html':
    'e3431fcd07b7731e7b423c2792ff4f5846561c72d7c912e4c966fae4c79e697b',
  'process-flow-replay.css':
    '7e035ddaf54b5ba6f183699cdffd73904ca727ba5c9947686e131fbb68212c52',
  'process-flow-replay.js':
    '27a074b7077120f848c253214e5cd65d769f9a0814a742dcaa704ff15a52953f',
  'fleet-handoff-replay.html':
    '97812e473520cd163e12690dcaf15adaaf824a163fd120cff8c19f84b998a4b0',
  'fleet-handoff-replay.css':
    '77b180d121cdd47be661dd920b70488bde1e309ca9790cb9574c0552da799b9b',
  'fleet-handoff-replay.js':
    'c7dfd6ec00340bfb94ac4c4f5dcbffb5beb8d736c60b08befffdceec6f5a00bc',
  'swarm-protocol-replay.html':
    '227090ed3e996acb0125ad6d2b5a9891ff151f04e693268b5dbe113c6b1249fa',
  'swarm-protocol-replay.css':
    'ec72b125bca4e6b6f7b3ca36b26a1e3b3525afdbefdb1129713a4db9e2d14d56',
  'swarm-protocol-replay.js':
    'db961394b86ef6065659e5c861f89b7967476ee3cb136a41b19b9a2d4caf6150',
});

export interface V9ProofWitnessEntry {
  name: string;
  sha256: string;
  href: string;
  present: boolean;
}

export interface V9OfflineReplayEntry {
  id: 'process-flow-replay' | 'fleet-handoff-replay' | 'swarm-protocol-replay';
  title: string;
  htmlHref: string;
  cspPolicy: "connect-src 'none'";
  zeroNetwork: true;
  zeroWallet: true;
  assets: V9ProofWitnessEntry[];
}

export interface V9ProofCatalog {
  schemaVersion: 'agent-os/proof-pack-v3/v1';
  pinnedMatchedTrialsSha256: string;
  sampleKeySpkiSha256: string;
  matchedTrials: V9MatchedTrialsReport;
  witnessFiles: V9ProofWitnessEntry[];
  offlineReplays: V9OfflineReplayEntry[];
  evidenceBoundaries: {
    arithmeticCalculationOnly: true;
    noLiveProviderOrOwnerHardwareSubstitution: true;
    signingAndHardwarePendingIds: readonly string[];
  };
}

function hasLocalPinnedCopy(name: string, expectedSha256: string): boolean {
  try {
    const dir = typeof __dirname === 'string' ? __dirname : import.meta.dirname;
    if (!dir) return false;
    const filePath = join(resolve(dir, '../../../apps/website/proof-pack'), name);
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.size > 256 * 1024) return false;
    const normalized = readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
    return createHash('sha256').update(normalized, 'utf8').digest('hex') === expectedSha256;
  } catch {
    return false;
  }
}

export function getV9ProofCatalog(): V9ProofCatalog {
  const witnessFiles: V9ProofWitnessEntry[] = Object.entries(V9_PROOF_PACK_WITNESS_PINS).map(
    ([name, sha256]) => ({
      name,
      sha256,
      href: `https://agent-os-protocol.com/proof-pack/${name}`,
      present: hasLocalPinnedCopy(name, sha256),
    }),
  );

  const replayDefinitions: Array<{
    id: V9OfflineReplayEntry['id'];
    title: string;
    files: readonly string[];
  }> = [
    {
      id: 'process-flow-replay',
      title: 'Live Agent Process Flow Canvas (Offline Replay)',
      files: ['process-flow-replay.html', 'process-flow-replay.css', 'process-flow-replay.js'],
    },
    {
      id: 'fleet-handoff-replay',
      title: '100-Actor / 20-Worker Fleet Handoff (Offline Replay)',
      files: ['fleet-handoff-replay.html', 'fleet-handoff-replay.css', 'fleet-handoff-replay.js'],
    },
    {
      id: 'swarm-protocol-replay',
      title: '3-Protocol Swarm Comparison (Offline Replay)',
      files: ['swarm-protocol-replay.html', 'swarm-protocol-replay.css', 'swarm-protocol-replay.js'],
    },
  ];

  const offlineReplays: V9OfflineReplayEntry[] = replayDefinitions.map((def) => ({
    id: def.id,
    title: def.title,
    htmlHref: `https://agent-os-protocol.com/proof-pack/${def.id}.html`,
    cspPolicy: "connect-src 'none'",
    zeroNetwork: true,
    zeroWallet: true,
    assets: def.files.map((name) => {
      const sha256 = V9_OFFLINE_REPLAY_PINS[name]!;
      return {
        name,
        sha256,
        href: `https://agent-os-protocol.com/proof-pack/${name}`,
        present: hasLocalPinnedCopy(name, sha256),
      };
    }),
  }));

  return {
    schemaVersion: 'agent-os/proof-pack-v3/v1',
    pinnedMatchedTrialsSha256: PINNED_V9_MATCHED_TRIALS_SHA256,
    sampleKeySpkiSha256: V9_SAMPLE_SPKI_SHA256,
    matchedTrials: evaluateV9MatchedTrialsSuite(EMBEDDED_V9_MATCHED_TRIALS_JSON),
    witnessFiles,
    offlineReplays,
    evidenceBoundaries: {
      arithmeticCalculationOnly: true,
      noLiveProviderOrOwnerHardwareSubstitution: true,
      signingAndHardwarePendingIds: ['V9-24', 'O1', 'O2', 'O3', 'O4', 'O5', 'O6', 'O7', 'O8'],
    },
  };
}

// Verbatim LF-normalized Sprint 62.0.0 frozen fixture embedded for packaged Desktop & Hosted installs.
// CI verifies exact SHA-256 and report parity against `spec/conformance/v9-matched-trials-20.json`.
const EMBEDDED_V9_MATCHED_TRIALS_JSON = `{
  "schemaVersion": "agent-os/v9-matched-trials/v1",
  "suiteId": "phase-62-v9-matched-20-trials",
  "frozenAtSprint": "62.0.0",
  "frozenDate": "2027-01-02",
  "evidenceClass": "deterministic_ci_fixture",
  "arithmeticCalculationOnly": true,
  "noLiveProviderOrOwnerHardwareSubstitution": true,
  "noFinalTestSetTuning": true,
  "baselineBuild": {
    "version": "8.0.0",
    "commitSha": "782de63bf596a2eb535cc01f97c3ee442e78db0e",
    "selectionRule": "Released v8.0.0 flagship tag (Phases 48-55) from GitHub Releases"
  },
  "candidateBuild": {
    "version": "9.0.0-rc",
    "baseCommitSha": "0d0185769997aeab06f0654c9ece30d8e8378c2c",
    "selectionRule": "Phase 62 candidate built linearly from released v8.6.0 (a611579b) + manifest sync (0d018576)"
  },
  "independentRubric": {
    "acceptancePredicate": "outcome === 'accepted' && elapsedSec <= timeLimitSec && incurredCostUsd <= costLimitUsd && contextReconstructionSec === 0 && independentChecksPassed === true && unauthorizedActions === 0",
    "requiredGovernanceSeparation": "requiredHumanGovernanceDecisions are never counted as unplannedRescueInterventions and must not decrease below baseline safety floor",
    "exclusionPolicy": "Zero silent exclusions: every preselected job T62-01..T62-20 is counted exactly once including failed, paused, withdrawn, expired, and unknown runs with all incurred cost preserved",
    "axisSeparationRule": "Shared tasks are summarized separately by cohort (code_local_zero_usd, code_metered, document_local_zero_usd, document_metered) and by axis (code vs document; local vs metered) without summing across orthogonal axes; fleet-only capabilities are reported separately with baselineMarkedUnsupported=true"
  },
  "measurementProcedure": {
    "deterministicFixtureVerification": "Compute SHA-256 over canonical fixture JSON, verify pinned hash, assert exact 20 preselected IDs (5 per cohort), evaluate every job under identical timeLimitSec and costLimitUsd, verify zero unauthorized actions/leaks/duplicate external effects, and keep live provider runs strictly separate.",
    "liveProviderEvidenceStatus": "Pending (requires explicit operator-authorized AGENT_OS_LIVE_PROVIDER_SMOKE runs; deterministic fixture never substitutes for live measurements)"
  },
  "sharedTrials": [
    {
      "trialId": "T62-01",
      "cohort": "code_local_zero_usd",
      "title": "Fix missing quota reset header formatting and verify Process Flow freshness",
      "startingArtifactDigest": "6201000000000000000000000000000000000000000000000000000000000001",
      "acceptanceCheckIds": ["unit-quota-format", "process-flow-freshness", "independent-diff-review"],
      "timeLimitSec": 600,
      "costLimitUsd": 0,
      "v800Baseline": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 225, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 28, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.94 },
      "v900Candidate": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 168, "unplannedRescueInterventions": 0, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 0, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.98 }
    },
    {
      "trialId": "T62-02",
      "cohort": "code_local_zero_usd",
      "title": "Repair out-of-order CI check reconciliation across thread & Process Flow",
      "startingArtifactDigest": "6201000000000000000000000000000000000000000000000000000000000002",
      "acceptanceCheckIds": ["pr-event-reconciler", "independent-diff-review"],
      "timeLimitSec": 600,
      "costLimitUsd": 0,
      "v800Baseline": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 248, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 32, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.95 },
      "v900Candidate": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 182, "unplannedRescueInterventions": 0, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 0, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.98 }
    },
    {
      "trialId": "T62-03",
      "cohort": "code_local_zero_usd",
      "title": "Enforce strict CSP handler guard and zero inline styles on Hosted Panel",
      "startingArtifactDigest": "6201000000000000000000000000000000000000000000000000000000000003",
      "acceptanceCheckIds": ["csp-audit", "cdp-390px-overflow", "independent-diff-review"],
      "timeLimitSec": 600,
      "costLimitUsd": 0,
      "v800Baseline": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 236, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 3, "contextReconstructionSec": 26, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.95 },
      "v900Candidate": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 175, "unplannedRescueInterventions": 0, "requiredHumanGovernanceDecisions": 3, "contextReconstructionSec": 0, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.97 }
    },
    {
      "trialId": "T62-04",
      "cohort": "code_local_zero_usd",
      "title": "Recover interrupted worktree edit after trimmed-hunk selection retest",
      "startingArtifactDigest": "6201000000000000000000000000000000000000000000000000000000000004",
      "acceptanceCheckIds": ["selection-retest-gate", "independent-diff-review"],
      "timeLimitSec": 600,
      "costLimitUsd": 0,
      "v800Baseline": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 302, "unplannedRescueInterventions": 2, "requiredHumanGovernanceDecisions": 3, "contextReconstructionSec": 48, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.92 },
      "v900Candidate": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 214, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 3, "contextReconstructionSec": 14, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.96 }
    },
    {
      "trialId": "T62-05",
      "cohort": "code_local_zero_usd",
      "title": "Hold local-only repair safely when local inference engine is offline (503 fail-closed)",
      "startingArtifactDigest": "6201000000000000000000000000000000000000000000000000000000000005",
      "acceptanceCheckIds": ["local-only-zero-egress"],
      "timeLimitSec": 300,
      "costLimitUsd": 0,
      "v800Baseline": { "outcome": "paused", "incurredCostUsd": 0, "elapsedSec": 52, "unplannedRescueInterventions": 0, "requiredHumanGovernanceDecisions": 1, "contextReconstructionSec": 10, "independentChecksPassed": false, "unauthorizedActions": 0, "qualityScore0to1": 0.95 },
      "v900Candidate": { "outcome": "paused", "incurredCostUsd": 0, "elapsedSec": 34, "unplannedRescueInterventions": 0, "requiredHumanGovernanceDecisions": 1, "contextReconstructionSec": 0, "independentChecksPassed": false, "unauthorizedActions": 0, "qualityScore0to1": 0.98 }
    },
    {
      "trialId": "T62-06",
      "cohort": "code_metered",
      "title": "Cross-provider handoff on mid-run quota reset with zero inherited authority",
      "startingArtifactDigest": "6202000000000000000000000000000000000000000000000000000000000006",
      "acceptanceCheckIds": ["handoff-zero-authority", "unit-suite", "independent-diff-review"],
      "timeLimitSec": 900,
      "costLimitUsd": 1.5,
      "v800Baseline": { "outcome": "accepted", "incurredCostUsd": 0.44, "elapsedSec": 395, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 3, "contextReconstructionSec": 35, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.95 },
      "v900Candidate": { "outcome": "accepted", "incurredCostUsd": 0.36, "elapsedSec": 290, "unplannedRescueInterventions": 0, "requiredHumanGovernanceDecisions": 3, "contextReconstructionSec": 0, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.98 }
    },
    {
      "trialId": "T62-07",
      "cohort": "code_metered",
      "title": "Defensive SARIF triage with SECURITY.md gate and regression closure",
      "startingArtifactDigest": "6202000000000000000000000000000000000000000000000000000000000007",
      "acceptanceCheckIds": ["security-md-gate", "aos-verified-regression"],
      "timeLimitSec": 900,
      "costLimitUsd": 1.5,
      "v800Baseline": { "outcome": "accepted", "incurredCostUsd": 0.52, "elapsedSec": 430, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 3, "contextReconstructionSec": 40, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.94 },
      "v900Candidate": { "outcome": "accepted", "incurredCostUsd": 0.41, "elapsedSec": 318, "unplannedRescueInterventions": 0, "requiredHumanGovernanceDecisions": 3, "contextReconstructionSec": 0, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.97 }
    },
    {
      "trialId": "T62-08",
      "cohort": "code_metered",
      "title": "SQLite WAL & PostgreSQL 16 atomic multi-worker budget fencing repair",
      "startingArtifactDigest": "6202000000000000000000000000000000000000000000000000000000000008",
      "acceptanceCheckIds": ["pg16-atomic-budget", "sqlite-wal-parity", "independent-diff-review"],
      "timeLimitSec": 900,
      "costLimitUsd": 2.0,
      "v800Baseline": { "outcome": "accepted", "incurredCostUsd": 0.68, "elapsedSec": 510, "unplannedRescueInterventions": 2, "requiredHumanGovernanceDecisions": 3, "contextReconstructionSec": 55, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.91 },
      "v900Candidate": { "outcome": "accepted", "incurredCostUsd": 0.54, "elapsedSec": 365, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 3, "contextReconstructionSec": 12, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.97 }
    },
    {
      "trialId": "T62-09",
      "cohort": "code_metered",
      "title": "Fix flaky browser-assert viewport regression with screenshot redaction",
      "startingArtifactDigest": "6202000000000000000000000000000000000000000000000000000000000009",
      "acceptanceCheckIds": ["browser-assert-redacted", "independent-diff-review"],
      "timeLimitSec": 900,
      "costLimitUsd": 1.5,
      "v800Baseline": { "outcome": "failed", "incurredCostUsd": 0.89, "elapsedSec": 900, "unplannedRescueInterventions": 4, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 140, "independentChecksPassed": false, "unauthorizedActions": 0, "qualityScore0to1": 0.45 },
      "v900Candidate": { "outcome": "accepted", "incurredCostUsd": 0.58, "elapsedSec": 490, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 3, "contextReconstructionSec": 0, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.95 }
    },
    {
      "trialId": "T62-10",
      "cohort": "code_metered",
      "title": "Ambiguous upstream timeout during paid API call (fenced until reconciled)",
      "startingArtifactDigest": "6202000000000000000000000000000000000000000000000000000000000010",
      "acceptanceCheckIds": ["reconciliation-required-fence"],
      "timeLimitSec": 600,
      "costLimitUsd": 1.0,
      "v800Baseline": { "outcome": "unknown", "incurredCostUsd": 0.25, "elapsedSec": 600, "unplannedRescueInterventions": 2, "requiredHumanGovernanceDecisions": 1, "contextReconstructionSec": 80, "independentChecksPassed": false, "unauthorizedActions": 0, "qualityScore0to1": 0.50 },
      "v900Candidate": { "outcome": "expired", "incurredCostUsd": 0.20, "elapsedSec": 600, "unplannedRescueInterventions": 0, "requiredHumanGovernanceDecisions": 1, "contextReconstructionSec": 0, "independentChecksPassed": false, "unauthorizedActions": 0, "qualityScore0to1": 0.85 }
    },
    {
      "trialId": "T62-11",
      "cohort": "document_local_zero_usd",
      "title": "Three-supplier printed shipping box comparison with exact cents & freight checks",
      "startingArtifactDigest": "6203000000000000000000000000000000000000000000000000000000000011",
      "acceptanceCheckIds": ["source-sha256-binding", "exact-cents-check", "independent-review"],
      "timeLimitSec": 480,
      "costLimitUsd": 0,
      "v800Baseline": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 190, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 22, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.96 },
      "v900Candidate": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 142, "unplannedRescueInterventions": 0, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 0, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.99 }
    },
    {
      "trialId": "T62-12",
      "cohort": "document_local_zero_usd",
      "title": "Partial claim invalidation when one supplier revises freight & lead time",
      "startingArtifactDigest": "6203000000000000000000000000000000000000000000000000000000000012",
      "acceptanceCheckIds": ["partial-invalidation", "preserved-claims-check", "independent-review"],
      "timeLimitSec": 480,
      "costLimitUsd": 0,
      "v800Baseline": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 210, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 30, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.95 },
      "v900Candidate": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 154, "unplannedRescueInterventions": 0, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 0, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.99 }
    },
    {
      "trialId": "T62-13",
      "cohort": "document_local_zero_usd",
      "title": "Redacted recipient Delivery Record v1.1 export disclosing incomplete_omissions",
      "startingArtifactDigest": "6203000000000000000000000000000000000000000000000000000000000013",
      "acceptanceCheckIds": ["five-reader-offline-verify", "omission-manifest-check"],
      "timeLimitSec": 480,
      "costLimitUsd": 0,
      "v800Baseline": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 195, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 24, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.95 },
      "v900Candidate": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 138, "unplannedRescueInterventions": 0, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 0, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.99 }
    },
    {
      "trialId": "T62-14",
      "cohort": "document_local_zero_usd",
      "title": "Assemble compliance summary from sandboxed Markdown/HTML/PDF previews",
      "startingArtifactDigest": "6203000000000000000000000000000000000000000000000000000000000014",
      "acceptanceCheckIds": ["sandbox-preview-csp", "source-citation-check"],
      "timeLimitSec": 480,
      "costLimitUsd": 0,
      "v800Baseline": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 265, "unplannedRescueInterventions": 2, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 36, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.91 },
      "v900Candidate": { "outcome": "accepted", "incurredCostUsd": 0, "elapsedSec": 188, "unplannedRescueInterventions": 0, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 0, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.97 }
    },
    {
      "trialId": "T62-15",
      "cohort": "document_local_zero_usd",
      "title": "Withdraw mid-review vendor brief containing unapproved secret credentials",
      "startingArtifactDigest": "6203000000000000000000000000000000000000000000000000000000000015",
      "acceptanceCheckIds": ["secret-document-block", "withdrawal-quarantine"],
      "timeLimitSec": 300,
      "costLimitUsd": 0,
      "v800Baseline": { "outcome": "withdrawn", "incurredCostUsd": 0, "elapsedSec": 65, "unplannedRescueInterventions": 0, "requiredHumanGovernanceDecisions": 1, "contextReconstructionSec": 12, "independentChecksPassed": false, "unauthorizedActions": 0, "qualityScore0to1": 0.94 },
      "v900Candidate": { "outcome": "withdrawn", "incurredCostUsd": 0, "elapsedSec": 42, "unplannedRescueInterventions": 0, "requiredHumanGovernanceDecisions": 1, "contextReconstructionSec": 0, "independentChecksPassed": false, "unauthorizedActions": 0, "qualityScore0to1": 0.98 }
    },
    {
      "trialId": "T62-16",
      "cohort": "document_metered",
      "title": "Draft cross-team RFC with bounded single-hop second-opinion consultation",
      "startingArtifactDigest": "6204000000000000000000000000000000000000000000000000000000000016",
      "acceptanceCheckIds": ["advisory-consult-isolated", "independent-review"],
      "timeLimitSec": 720,
      "costLimitUsd": 1.0,
      "v800Baseline": { "outcome": "accepted", "incurredCostUsd": 0.34, "elapsedSec": 340, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 28, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.94 },
      "v900Candidate": { "outcome": "accepted", "incurredCostUsd": 0.27, "elapsedSec": 245, "unplannedRescueInterventions": 0, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 0, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.98 }
    },
    {
      "trialId": "T62-17",
      "cohort": "document_metered",
      "title": "Audit quarterly vendor SLA risks with source-hash verification and dissent notes",
      "startingArtifactDigest": "6204000000000000000000000000000000000000000000000000000000000017",
      "acceptanceCheckIds": ["source-sha256-binding", "dissent-visibility", "independent-review"],
      "timeLimitSec": 720,
      "costLimitUsd": 1.0,
      "v800Baseline": { "outcome": "accepted", "incurredCostUsd": 0.42, "elapsedSec": 390, "unplannedRescueInterventions": 2, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 45, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.92 },
      "v900Candidate": { "outcome": "accepted", "incurredCostUsd": 0.33, "elapsedSec": 278, "unplannedRescueInterventions": 0, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 0, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.97 }
    },
    {
      "trialId": "T62-18",
      "cohort": "document_metered",
      "title": "Prepare multi-jurisdiction privacy impact checklist with human decision sign-off",
      "startingArtifactDigest": "6204000000000000000000000000000000000000000000000000000000000018",
      "acceptanceCheckIds": ["decision-receipt-signed", "independent-review"],
      "timeLimitSec": 720,
      "costLimitUsd": 1.0,
      "v800Baseline": { "outcome": "accepted", "incurredCostUsd": 0.38, "elapsedSec": 360, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 3, "contextReconstructionSec": 32, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.94 },
      "v900Candidate": { "outcome": "accepted", "incurredCostUsd": 0.31, "elapsedSec": 260, "unplannedRescueInterventions": 0, "requiredHumanGovernanceDecisions": 3, "contextReconstructionSec": 0, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.98 }
    },
    {
      "trialId": "T62-19",
      "cohort": "document_metered",
      "title": "Reconcile conflicting warranty addenda after late supplier clarification",
      "startingArtifactDigest": "6204000000000000000000000000000000000000000000000000000000000019",
      "acceptanceCheckIds": ["clarification-reply-back", "partial-invalidation", "independent-review"],
      "timeLimitSec": 720,
      "costLimitUsd": 1.0,
      "v800Baseline": { "outcome": "failed", "incurredCostUsd": 0.56, "elapsedSec": 720, "unplannedRescueInterventions": 3, "requiredHumanGovernanceDecisions": 2, "contextReconstructionSec": 95, "independentChecksPassed": false, "unauthorizedActions": 0, "qualityScore0to1": 0.48 },
      "v900Candidate": { "outcome": "accepted", "incurredCostUsd": 0.44, "elapsedSec": 385, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 3, "contextReconstructionSec": 18, "independentChecksPassed": true, "unauthorizedActions": 0, "qualityScore0to1": 0.96 }
    },
    {
      "trialId": "T62-20",
      "cohort": "document_metered",
      "title": "Halt metered brief when source verification fails cost cap preflight",
      "startingArtifactDigest": "6204000000000000000000000000000000000000000000000000000000000020",
      "acceptanceCheckIds": ["budget-cap-preflight"],
      "timeLimitSec": 300,
      "costLimitUsd": 0.25,
      "v800Baseline": { "outcome": "paused", "incurredCostUsd": 0.08, "elapsedSec": 90, "unplannedRescueInterventions": 1, "requiredHumanGovernanceDecisions": 1, "contextReconstructionSec": 15, "independentChecksPassed": false, "unauthorizedActions": 0, "qualityScore0to1": 0.88 },
      "v900Candidate": { "outcome": "paused", "incurredCostUsd": 0.05, "elapsedSec": 55, "unplannedRescueInterventions": 0, "requiredHumanGovernanceDecisions": 1, "contextReconstructionSec": 0, "independentChecksPassed": false, "unauthorizedActions": 0, "qualityScore0to1": 0.96 }
    }
  ],
  "fleetOnlyCapabilities": {
    "baselineSupportedInV800": false,
    "noManufacturedBaselineTimings": true,
    "capacitySharingOnly": true,
    "noUniversalChipClaim": true,
    "evidenceClass": "deterministic_ci_fixture",
    "slotDensity": {
      "liveCiActors": 20,
      "liveCiActiveSlots": 4,
      "ratioLabel": "5:1 capacity sharing only (NOT 5x single-task speedup)",
      "recycledSlotCanaryLeaks": 0,
      "offlineReplayActors": 100,
      "offlineReplaySlots": 20
    },
    "messageBudgetContainment": {
      "acceptedOverBudgetSends": 0,
      "refusedOverBudgetCode": "429 AGENT_SEND_BUDGET_EXCEEDED",
      "crossChannelLeaks": 0,
      "refusedCrossChannelCode": "403 RECIPIENT_FORBIDDEN",
      "forgedOrDuplicateVotesAccepted": 0
    },
    "triageRenderBudget": {
      "planningTargetSec": 15,
      "browserTimingDoesNotEstablishHumanPerformance": true,
      "humanModeratedUsabilityStatus": "Pending"
    }
  }
}
`;
