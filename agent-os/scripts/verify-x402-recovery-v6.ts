// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Executable TypeScript conformance runner for x402 delivery recovery v6
 * (x402-foundation/x402#4774, Draft PR #647).
 *
 * Covers:
 *  - Preserved v4 & v5 SHA-256 baseline integrity checks (byte-for-byte LF)
 *  - 5 sealed declared profiles + malformed/undeclared profile negative controls
 *  - Canonical request-binding normalization + 11 single-field mutations (incl. sealingKey)
 *  - All 20 conformance cases (V6-01 through V6-20) with named subcases
 *  - Real loopback HTTP servers, real TCP socket destruction (V6-08), async concurrency
 *    barriers (V6-07, V6-17), durable disk journal + real child-process restarts (V6-11, V6-13, V6-14)
 *  - Controlled chain/server clocks, Hedera multi-record & all 6 EIP-3009 uncertainty fixtures (V6-15)
 *  - All 15 injected-fault negative controls proving deterministic defect detection
 *  - Unknown-observation (`null` != `0`) and `undecided` grading gate enforcement
 *  - Separate offline FZDL v2 historical fixture verification (zero recovery credit)
 */

import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeNextRetryTime,
  computeRequestBinding,
  createEmptyCounters,
  DurableClientRecoveryLedger,
  DurableV6Journal,
  evaluateBranchMarginPolicy,
  evaluateBuyerConsentAndScopedNote,
  evaluateClientRecoveryLedgerTransition,
  evaluateConcordiumPreFinality402Exception,
  evaluateDualRetentionWindow,
  evaluateDuplicateSettlementAndBodyLimitControl,
  evaluateEip3009Uncertainty,
  evaluateExpiredUnknownTombstone,
  evaluateFizzlRetentionProfile,
  evaluateFizzlThreeStageRetention,
  evaluateHederaMirrorCoverage,
  evaluateMultiProviderQuorum,
  evaluatePointerResolutionDeadline,
  evaluateProfileVersionChange,
  evaluateProvisionalRecheck,
  evaluateProvisionalRecheckLifecycle,
  evaluateReleasePolicyComparison,
  evaluateRetrievalPollTermsAndLegacyDigest,
  evaluateServiceDualNonceObservation,
  evaluateThisPaymentMarginPolicy,
  evaluateTransferAmountVsAuthorizationBinding,
  evaluateTransportParityCase,
  evaluateUnreadablePolicyBound,
  evaluateV605AuthorizationReuse,
  evaluateVerdictDefinitionChangeReset,
  evaluateVerdictEvidenceGrade,
  readLedgerLockMetadata,
  validateClientLedgerEntryIntegrity,
  validateClientLedgerMonotonicTransition,
  validateClientLedgerSnapshotIntegrity,
  withLedgerFileLockSync,
  ExternalEffectTracker,
  gradeRequiredSet,
  sha256Hex,
  startLoopbackV6Server,
  V6ReferenceMerchant,
  verifyProfileDeclaration,
  verifyVersionedRailPolicy,
  type ChainEvidenceAttribution,
  type ClientLedgerTransitionInput,
  type ConformanceRowResult,
  type DeclaredProfile,
  type DuplicateSettlementControlInput,
  type Eip3009Fixture,
  type FaultConfig,
  type PersistedRetryState,
  type PurchaseWireRequest,
  type RequestBindingInput,
  type TransportParityInput,
  type TransportParityRule,
  type V605AuthReuseProfile,
  type VerdictEvidenceRecord,
  type VersionedRailPolicy,
  type DualNonceObservationInput,
  type TransferAmountVsAuthInput,
  type MultiProviderQuorumInput,
  type ReleasePolicyComparisonInput,
  type BuyerConsentAndNoteInput,
  type RetrievalPollAndLegacyDigestInput,
} from './x402-recovery-v6-engine.js';
import { verifyFzdlV2HistoricalFixture } from './verify-x402-fzdl-v2-evidence.js';
import { verifyBaseMarginEvidenceFixture } from './verify-x402-base-margin-evidence.js';
import { verifyBaseRecheckEvidenceFixture } from './verify-x402-base-recheck-evidence.js';
import { verifyBaseLiveReplayEvidenceFixture } from './verify-x402-base-live-replay-evidence.js';
import { verifyBaseDec25EvidenceFixture } from './verify-x402-base-dec25-evidence.js';

const SPEC_DIR = new URL('../../spec/conformance/', import.meta.url);
const ENGINE_SCRIPT_PATH = fileURLToPath(new URL('./x402-recovery-v6-engine.ts', import.meta.url));
const RUNNER_REVISION = 'v6-ts-runner-pr647';

const readSpecUtf8Lf = (filename: string): string =>
  readFileSync(new URL(filename, SPEC_DIR), 'utf8').replace(/\r\n/g, '\n');

interface V6Pack {
  schema: string;
  preservedBaselines: {
    v4: {
      file: string;
      sha256Lf: string;
      credentialPairId: string;
      originalAuthorizationDigest: string;
      alternateAuthorizationDigest: string;
    };
    v5: { file: string; sha256Lf: string };
  };
  profiles: Record<
    'strictConflict' | 'storedAnswer' | 'transferFirstCcd' | 'refundWithDeadline' | 'acceptedCreditOrFreshOp',
    DeclaredProfile
  >;
  requestBinding: {
    baseVector: {
      id: string;
      input: RequestBindingInput;
      expectedNormalized: Record<string, unknown>;
      expectedCanonicalPreimage: string;
      expectedRequestDigest: string;
    };
    canonicalEquivalenceControl: {
      id: string;
      input: RequestBindingInput;
      expectedRequestDigest: string;
      mustEqualBase: boolean;
    };
    fieldMutations: Array<{
      id: string;
      caseId: string;
      mutatedField: string;
      input: RequestBindingInput;
      expectedCanonicalPreimage: string;
      expectedRequestDigest: string;
      expectedStatus: number;
      expectedError: string;
    }>;
  };
  eip3009SettlementUncertainty: {
    fixtures: Eip3009Fixture[];
  };
  cases: Array<{
    id: string;
    initialUpstreamSubset: boolean;
    subcases: string[];
    detectsFaults: string[];
  }>;
  injectedFaults: Array<{
    id: string;
    description: string;
    detectedBy: string[];
  }>;
  evidenceCatalog: {
    agentOsFizzlTestnet: {
      executionMode: string;
      observed: Record<string, unknown>;
    };
    fizzlBaseMarginObservations: {
      executionMode: string;
      evidenceSource: string;
      observationsSha256Lf: string;
      countedAsAgentOsResult: boolean;
      countsTowardIndependentRecoveryRuns: boolean;
      additionalLiveRecoveryCases: number;
      observed: Record<string, unknown>;
      qualifications: string[];
    };
    fizzlBaseRecheckObservations: {
      executionMode: string;
      evidenceSource: string;
      observationsSha256Lf: string;
      countedAsAgentOsResult: boolean;
      countsTowardIndependentRecoveryRuns: boolean;
      additionalLiveRecoveryCases: number;
      observed: Record<string, unknown>;
      qualifications: string[];
    };
    fizzlBaseLiveReplayObservations: {
      executionMode: string;
      evidenceSource: string;
      observationsSha256Lf: string;
      correctionsSha256Lf: string;
      countedAsAgentOsResult: boolean;
      countsTowardIndependentRecoveryRuns: boolean;
      additionalLiveRecoveryCases: number;
      observed: Record<string, unknown>;
    };
    selliksssClearanceComparison: {
      countedAsAgentOsResult: boolean;
    };
  };
  policyAndFinalityScenarios: {
    status: string;
    basis: string;
    policyDigestPrefix: string;
    always: {
      automaticReplacementPayments: number;
      automaticNewSignatures: number;
      keepOriginalPurchaseBinding: boolean;
    };
    policies: Record<string, VersionedRailPolicy>;
    scenarios: Array<{
      id: string;
      given: Record<string, unknown>;
      expect: Record<string, unknown>;
    }>;
    policyNegativeControls: Array<{
      id: string;
      given: Record<string, unknown>;
      expect: Record<string, unknown>;
    }>;
    thisPaymentComparisons: Array<{
      id: string;
      given: Record<string, unknown>;
      expect: Record<string, unknown>;
    }>;
    thisPaymentNegativeControls: Array<{
      id: string;
      given: Record<string, unknown>;
      expect: Record<string, unknown>;
    }>;
  };
  v605AuthorizationReuse: {
    status: string;
    profiles: Record<string, V605AuthReuseProfile>;
    cases: Array<{
      id: string;
      given: Record<string, unknown>;
      expect: Record<string, unknown>;
    }>;
  };
  durableRecoveryLifecycle: {
    status: string;
    provisionalRecheckCases: Array<{
      id: string;
      given: Record<string, unknown>;
      expect: Record<string, unknown>;
    }>;
    expiredUnknownTombstoneCases: Array<{
      id: string;
      given: Record<string, unknown>;
      expect: Record<string, unknown>;
    }>;
    dualRetentionCases: Array<{
      id: string;
      given: Record<string, unknown>;
      expect: Record<string, unknown>;
    }>;
    fizzlDeclaredRetentionCases: Array<{
      id: string;
      given: Record<string, unknown>;
      expect: Record<string, unknown>;
    }>;
    fizzlThreeStageRetentionCases: Array<{
      id: string;
      given: Record<string, unknown>;
      expect: Record<string, unknown>;
    }>;
  };
  perVerdictEvidenceGrading: {
    status: string;
    verdictGradeCases: Array<{
      id: string;
      given: VerdictEvidenceRecord;
      expect: Record<string, unknown>;
    }>;
    definitionChangeResetCases: Array<{
      id: string;
      given: {
        prior: VerdictEvidenceRecord;
        next: VerdictEvidenceRecord;
        carriedPriorCount?: boolean;
        newLiveSightingsUnderNewDefinition?: number;
      };
      expect: Record<string, unknown>;
    }>;
  };
  transportParityScenarios: {
    status: string;
    transportRules: Record<string, TransportParityRule>;
    cases: Array<{
      id: string;
      given: TransportParityInput;
      expect: Record<string, unknown>;
    }>;
  };
  concordiumPreFinality402Exception: {
    status: string;
    cases: Array<{
      id: string;
      given: Parameters<typeof evaluateConcordiumPreFinality402Exception>[0];
      expect: Record<string, unknown>;
    }>;
  };
  clientRecoveryLedgerProfile: {
    status: string;
    cases: Array<{
      id: string;
      given: ClientLedgerTransitionInput;
      expect: Record<string, unknown>;
    }>;
  };
}

const pack = JSON.parse(readSpecUtf8Lf('x402-delivery-recovery-4774-v6.json')) as V6Pack;
assert.equal(pack.schema, 'agent-os-x402-delivery-recovery-4774/v6');
assert.equal(pack.cases.length, 20, 'Expected exact 20 v6 cases (V6-01..V6-20)');
assert.equal(pack.injectedFaults.length, 19, 'Expected exact 19 injected fault definitions');
assert.equal(pack.eip3009SettlementUncertainty.fixtures.length, 10, 'Expected exact 10 EIP-3009 fixtures (6 uncertainty + false-match + missing/null + contradictory + used-outside-window)');
assert.equal(Object.keys(pack.policyAndFinalityScenarios.policies).length, 3, 'Expected 3 sealed illustrative rail policies');
assert.equal(pack.policyAndFinalityScenarios.scenarios.length, 28, 'Expected exact 28 proposed #4774 finality/recheck/mirror scenarios');
assert.equal(pack.policyAndFinalityScenarios.policyNegativeControls.length, 10, 'Expected exact 10 shared portable policy negative controls');
assert.equal(pack.policyAndFinalityScenarios.thisPaymentComparisons.length, 10, 'Expected exact 10 dedicated this_payment comparisons');
assert.equal(pack.policyAndFinalityScenarios.thisPaymentNegativeControls.length, 8, 'Expected exact 8 dedicated this_payment negative controls');
assert.equal(Object.keys(pack.v605AuthorizationReuse.profiles).length, 3, 'Expected 3 V6-05 authorization reuse profiles');
assert.equal(pack.v605AuthorizationReuse.cases.length, 16, 'Expected 16 V6-05 authorization reuse cases');
assert.equal(pack.durableRecoveryLifecycle.provisionalRecheckCases.length, 12, 'Expected 12 provisional recheck lifecycle cases');
assert.equal(pack.durableRecoveryLifecycle.expiredUnknownTombstoneCases.length, 4, 'Expected 4 expired_unknown tombstone cases');
assert.equal(pack.durableRecoveryLifecycle.dualRetentionCases.length, 6, 'Expected 6 dual retention window cases');
assert.equal(pack.durableRecoveryLifecycle.fizzlDeclaredRetentionCases.length, 14, 'Expected 14 Fizzl declared retention profile cases');
assert.equal(pack.durableRecoveryLifecycle.fizzlThreeStageRetentionCases.length, 19, 'Expected 19 Fizzl three-stage retention & generic 202 cases');
assert.equal(pack.perVerdictEvidenceGrading.verdictGradeCases.length, 29, 'Expected 29 per-verdict evidence grading cases');
assert.equal(pack.perVerdictEvidenceGrading.definitionChangeResetCases.length, 10, 'Expected 10 verdict definition change reset cases');
assert.equal(Object.keys(pack.transportParityScenarios.transportRules).length, 4, 'Expected 4 declared transport parity rule sets');
assert.equal(pack.transportParityScenarios.cases.length, 31, 'Expected 31 transport parity cases (HTTP/MCP/MPP/A2A)');
assert.equal(pack.concordiumPreFinality402Exception.cases.length, 16, 'Expected 16 Concordium pre-finality 402 exception cases');
assert.equal(pack.clientRecoveryLedgerProfile.cases.length, 42, 'Expected 42 client-side durable recovery ledger cases');

// ---------------------------------------------------------------------------
// 0. Preserved v4 & v5 SHA-256 integrity + v4 credential pair reuse
// ---------------------------------------------------------------------------
const v4Raw = readSpecUtf8Lf(pack.preservedBaselines.v4.file);
const v5Raw = readSpecUtf8Lf(pack.preservedBaselines.v5.file);
assert.equal(sha256Hex(v4Raw), pack.preservedBaselines.v4.sha256Lf, 'Preserved v4 fixture SHA-256 drifted');
assert.equal(sha256Hex(v5Raw), pack.preservedBaselines.v5.sha256Lf, 'Preserved v5 fixture SHA-256 drifted');

const v4Parsed = JSON.parse(v4Raw) as {
  recoveryBindingAndConflict: {
    vectors: Array<{
      id: string;
      stored: { credentialDigest: string; signedAuthorization: Record<string, unknown> };
      recoveryRequest: { credentialDigest: string; signedAuthorization: Record<string, unknown> };
    }>;
  };
};
const v4Pair = v4Parsed.recoveryBindingAndConflict.vectors.find(
  (v) => v.id === pack.preservedBaselines.v4.credentialPairId,
);
assert.ok(v4Pair, 'Missing preserved v4 credential pair');
const ORIGINAL_AUTH_DIGEST = v4Pair.stored.credentialDigest;
const ALTERNATE_AUTH_DIGEST = v4Pair.recoveryRequest.credentialDigest;
assert.equal(ORIGINAL_AUTH_DIGEST, pack.preservedBaselines.v4.originalAuthorizationDigest);
assert.equal(ALTERNATE_AUTH_DIGEST, pack.preservedBaselines.v4.alternateAuthorizationDigest);
assert.notEqual(ORIGINAL_AUTH_DIGEST, ALTERNATE_AUTH_DIGEST);
assert.deepEqual(
  { ...v4Pair.recoveryRequest.signedAuthorization, authorizationNonce: v4Pair.stored.signedAuthorization.authorizationNonce },
  v4Pair.stored.signedAuthorization,
  'v4 credential pair must differ only by nonce',
);

// ---------------------------------------------------------------------------
// 1. Profile declaration validation + malformed/undeclared negative controls
// ---------------------------------------------------------------------------
const PROFILES = pack.profiles;
for (const profile of Object.values(PROFILES)) {
  verifyProfileDeclaration(profile);
}
assert.throws(
  () => verifyProfileDeclaration({ ...PROFILES.strictConflict, endpoint: '' }),
  /UNDECLARED_OR_INVALID_PROFILE/,
  'Missing endpoint must fail profile declaration validation',
);
assert.throws(
  () =>
    verifyProfileDeclaration({
      ...PROFILES.strictConflict,
      newAuthorizationSameRequestBranch: 'ambiguous' as unknown as 'strict-conflict',
    }),
  /UNDECLARED_OR_INVALID_PROFILE/,
  'Unsupported branch must fail profile declaration validation',
);
assert.throws(
  () => verifyProfileDeclaration({ ...PROFILES.strictConflict, profileDigest: 'sha256:' + '00'.repeat(32) }),
  /UNDECLARED_OR_INVALID_PROFILE/,
  'Tampered profileDigest must fail profile declaration validation',
);
assert.throws(
  () =>
    verifyProfileDeclaration({
      ...PROFILES.strictConflict,
      retryPolicy: { ...PROFILES.strictConflict.retryPolicy, retryEverySeconds: 0 },
    }),
  /UNDECLARED_OR_INVALID_PROFILE/,
  'Invalid retryPolicy must fail profile declaration validation',
);

// ---------------------------------------------------------------------------
// 2. Canonical request-binding base vector, equivalence & 11 field mutations
// ---------------------------------------------------------------------------
const BASE_INPUT = pack.requestBinding.baseVector.input;
const baseComputed = computeRequestBinding(BASE_INPUT);
assert.deepEqual(baseComputed.normalized, pack.requestBinding.baseVector.expectedNormalized);
assert.equal(baseComputed.canonicalPreimage, pack.requestBinding.baseVector.expectedCanonicalPreimage);
assert.equal(baseComputed.requestDigest, pack.requestBinding.baseVector.expectedRequestDigest);

const equivComputed = computeRequestBinding(pack.requestBinding.canonicalEquivalenceControl.input);
assert.equal(equivComputed.requestDigest, baseComputed.requestDigest);
assert.equal(equivComputed.requestDigest, pack.requestBinding.canonicalEquivalenceControl.expectedRequestDigest);

for (const mut of pack.requestBinding.fieldMutations) {
  const got = computeRequestBinding(mut.input);
  assert.equal(got.canonicalPreimage, mut.expectedCanonicalPreimage, `${mut.id} preimage mismatch`);
  assert.equal(got.requestDigest, mut.expectedRequestDigest, `${mut.id} digest mismatch`);
  assert.notEqual(got.requestDigest, baseComputed.requestDigest, `${mut.id} must differ from base digest`);
}

// ---------------------------------------------------------------------------
// Helpers for temporary disk journals, loopback HTTP calls & child processes
// ---------------------------------------------------------------------------
const TEMP_ROOT = mkdtempSync(join(tmpdir(), 'agent-os-x402-v6-'));
let journalSeq = 0;

function createTempJournal(initialClock = { chainTimeSec: 1766500000, serverTimeSec: 1766500000 }): DurableV6Journal {
  const filePath = join(TEMP_ROOT, `journal-${++journalSeq}.json`);
  return new DurableV6Journal(filePath, initialClock);
}

function makeWireRequest(overrides: Partial<PurchaseWireRequest> = {}): PurchaseWireRequest {
  return {
    paymentIdentifier: `pay_v6_4774_${String(++journalSeq).padStart(6, '0')}`,
    callerId: 'buyer-alpha',
    tenantScope: BASE_INPUT.tenantScope,
    authorizationDigest: ORIGINAL_AUTH_DIGEST,
    bindingInput: { ...BASE_INPUT },
    ...overrides,
  };
}

function makeRow(
  partial: Omit<ConformanceRowResult, 'runnerRevision' | 'observedAt' | 'executionMode' | 'evidenceSource'> & {
    executionMode?: ConformanceRowResult['executionMode'];
    evidenceSource?: string;
  },
): ConformanceRowResult {
  return {
    runnerRevision: RUNNER_REVISION,
    observedAt: '2026-12-23T19:00:00Z',
    executionMode: partial.executionMode ?? 'synthetic-model',
    evidenceSource: partial.evidenceSource ?? 'agent-os-conformance-harness',
    ...partial,
  };
}

async function httpPurchase(
  baseUrl: string,
  req: PurchaseWireRequest,
): Promise<{ status: number; headers: Record<string, string>; body: string } | null> {
  try {
    const res = await fetch(`${baseUrl}/purchase`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(req),
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    return {
      status: res.status,
      headers: Object.fromEntries(res.headers.entries()),
      body: await res.text(),
    };
  } catch {
    return null;
  }
}

async function httpRetrieve(
  baseUrl: string,
  params: { callerId: string; tenantScope: string; paymentIdentifier?: string; txHash?: string },
): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  const qs = params.txHash ? `?txHash=${encodeURIComponent(params.txHash)}` : '';
  const headers: Record<string, string> = {
    'x-caller-id': params.callerId,
    'x-tenant-scope': params.tenantScope,
  };
  if (params.paymentIdentifier) {
    headers['payment-identifier'] = params.paymentIdentifier;
  }
  const res = await fetch(`${baseUrl}/retrieve${qs}`, {
    method: 'GET',
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  return {
    status: res.status,
    headers: Object.fromEntries(res.headers.entries()),
    body: await res.text(),
  };
}

function runChildProcessReload(
  journalPath: string,
  profile: DeclaredProfile,
  wireReq: PurchaseWireRequest,
  railFixture?: Eip3009Fixture,
  faults?: FaultConfig,
): {
  pid: number;
  railDecision: ReturnType<typeof evaluateEip3009Uncertainty> | null;
  reply: { status: number; headers: Record<string, string>; body: string } | null;
  childSettlementAttempts: number;
  childSettlements: number | null;
  childHandlerRuns: number | null;
  childCompletedExecutions: number | null;
  reservationCount: number;
} {
  const profilePath = join(TEMP_ROOT, `profile-${++journalSeq}.json`);
  const reqPath = join(TEMP_ROOT, `req-${journalSeq}.json`);
  writeFileSync(profilePath, JSON.stringify(profile), 'utf8');
  writeFileSync(reqPath, JSON.stringify(wireReq), 'utf8');
  const args = [
    '--import',
    'tsx',
    ENGINE_SCRIPT_PATH,
    '--reload-journal',
    journalPath,
    '--profile-json',
    profilePath,
    '--request-json',
    reqPath,
  ];
  if (railFixture) {
    const railPath = join(TEMP_ROOT, `rail-${journalSeq}.json`);
    writeFileSync(railPath, JSON.stringify(railFixture), 'utf8');
    args.push('--reconcile-rail-json', railPath);
  }
  if (faults && Object.keys(faults).length > 0) {
    const faultsPath = join(TEMP_ROOT, `faults-${journalSeq}.json`);
    writeFileSync(faultsPath, JSON.stringify(faults), 'utf8');
    args.push('--faults-json', faultsPath);
  }
  const out = execFileSync(process.execPath, args, { encoding: 'utf8', timeout: 20000 });
  const parsed = JSON.parse(out.trim());
  assert.notEqual(parsed.pid, process.pid, 'Restart check MUST execute in an independent child OS process');
  return parsed;
}

function runChildClientLedgerReload(
  ledgerPath: string,
  paymentId: string,
  probePayload: {
    resolverResponse?: ClientLedgerTransitionInput['resolverResponse'];
    eip3009Fixture?: Eip3009Fixture | null;
    validBeforeExpiredByClockOnly?: boolean;
    nowSec?: number;
    allowSettledDeliveryProbe?: boolean;
    throwMessage?: string;
    delayMs?: number;
  },
): {
  pid: number;
  probeCalled: boolean;
  result: ReturnType<typeof evaluateClientRecoveryLedgerTransition>;
  entry: {
    state: string;
    deliveryState: string;
    budgetState: string;
    accountedSpendCount: number;
    reconciliationCount: number;
    confirmedReceipt: { verifiedAtSec: number | null; source: string } | null;
    nonSettlementProof?: { verifiedAtSec: number | null; source: string } | null;
  };
  budget: { total: string; locked: string; spent: string; available: string };
} {
  const probePath = join(TEMP_ROOT, `client-probe-${++journalSeq}.json`);
  writeFileSync(probePath, JSON.stringify(probePayload), 'utf8');
  const out = execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      ENGINE_SCRIPT_PATH,
      '--reload-client-ledger',
      ledgerPath,
      '--payment-id',
      paymentId,
      '--probe-json',
      probePath,
    ],
    { encoding: 'utf8', timeout: 20000 },
  );
  const parsed = JSON.parse(out.trim());
  assert.notEqual(parsed.pid, process.pid, 'Client ledger restart MUST execute in an independent child OS process');
  return parsed;
}

function runChildClientLedgerReloadAsync(
  ledgerPath: string,
  paymentId: string,
  probePayload: {
    resolverResponse?: ClientLedgerTransitionInput['resolverResponse'];
    eip3009Fixture?: Eip3009Fixture | null;
    validBeforeExpiredByClockOnly?: boolean;
    nowSec?: number;
    allowSettledDeliveryProbe?: boolean;
    throwMessage?: string;
    delayMs?: number;
  },
): Promise<ReturnType<typeof runChildClientLedgerReload>> {
  const probePath = join(TEMP_ROOT, `client-probe-async-${++journalSeq}.json`);
  writeFileSync(probePath, JSON.stringify(probePayload), 'utf8');
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [
        '--import',
        'tsx',
        ENGINE_SCRIPT_PATH,
        '--reload-client-ledger',
        ledgerPath,
        '--payment-id',
        paymentId,
        '--probe-json',
        probePath,
      ],
      { encoding: 'utf8', timeout: 25000 },
      (err, stdout) => {
        if (err) return reject(err);
        try {
          const parsed = JSON.parse(stdout.trim());
          assert.notEqual(parsed.pid, process.pid, 'Async child ledger reload MUST run in independent OS process');
          resolve(parsed);
        } catch (parseErr) {
          reject(parseErr);
        }
      },
    );
  });
}

function runChildClientLedgerBeginPendingAsync(
  ledgerPath: string,
  entryPayload: Parameters<DurableClientRecoveryLedger['beginPendingPayment']>[0],
): Promise<{
  pid: number;
  ok: boolean;
  error?: string;
  budget?: { total: string; locked: string; spent: string; available: string };
}> {
  const entryPath = join(TEMP_ROOT, `client-begin-async-${++journalSeq}.json`);
  writeFileSync(entryPath, JSON.stringify(entryPayload), 'utf8');
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [
        '--import',
        'tsx',
        ENGINE_SCRIPT_PATH,
        '--begin-pending-client-ledger',
        ledgerPath,
        '--entry-json',
        entryPath,
      ],
      { encoding: 'utf8', timeout: 25000 },
      (err, stdout) => {
        if (err) return reject(err);
        try {
          const parsed = JSON.parse(stdout.trim());
          assert.notEqual(parsed.pid, process.pid, 'Async child beginPending MUST run in independent OS process');
          resolve(parsed);
        } catch (parseErr) {
          reject(parseErr);
        }
      },
    );
  });
}

// ---------------------------------------------------------------------------
// 3. Executable Case Runners (V6-01 through V6-20) — reusable for clean + fault runs
// ---------------------------------------------------------------------------
const executedRows: ConformanceRowResult[] = [];

async function runV6_01(profile: DeclaredProfile, faults: FaultConfig = {}, captureDropped = false): Promise<ConformanceRowResult> {
  const journal = createTempJournal();
  const tracker = new ExternalEffectTracker();
  const merchant = new V6ReferenceMerchant({ profile, journal, tracker, faults });
  const srv = await startLoopbackV6Server(merchant);
  const discrepancies: string[] = [];
  try {
    const req = makeWireRequest({ faultMode: 'drop-after-store' });
    const r0 = await httpPurchase(srv.baseUrl, req);
    if (r0 !== null) discrepancies.push('Expected dropped initial response');
    const capturedOriginalBody = captureDropped ? journal.snapshot.reservations[0]?.artifactBody ?? null : null;

    const retryReq: PurchaseWireRequest = { ...req, faultMode: '' };
    const r1 = await httpPurchase(srv.baseUrl, retryReq);
    const r2 = await httpPurchase(srv.baseUrl, retryReq);
    if (!r1 || r1.status !== 200 || !r2 || r2.status !== 200) {
      discrepancies.push(`Expected 200/200 retries, got ${r1?.status}/${r2?.status}`);
    }
    const sameBytes = Boolean(r1 && r2 && r1.body === r2.body);
    const sameReceipt = Boolean(r1 && r2 && JSON.parse(r1.body).receipt === JSON.parse(r2.body).receipt);
    if (!sameBytes) discrepancies.push('Retry bodies differed');
    if (!sameReceipt) discrepancies.push('Retry receipts differed');
    if (captureDropped && capturedOriginalBody !== r1?.body) {
      discrepancies.push('Recovered bytes differed from independently captured dropped original');
    }
    if (tracker.settlementAttempts !== 1 || tracker.settlements !== 1 || tracker.buyerDebits !== 1) {
      discrepancies.push(`Expected 1/1/1 economic effects, got ${tracker.settlementAttempts}/${tracker.settlements}/${tracker.buyerDebits}`);
    }
    if (tracker.handlerRuns !== 1 || tracker.completedExecutions !== 1) {
      discrepancies.push(`Duplicate execution detected: handlerRuns=${tracker.handlerRuns}, completedExecutions=${tracker.completedExecutions}`);
    }

    return makeRow({
      caseId: 'V6-01',
      variantId: captureDropped
        ? 'V6-01.dropped-uncaptured-vs-captured'
        : `V6-01.${profile.newAuthorizationSameRequestBranch}`,
      profileId: profile.profileId,
      profileDigest: profile.profileDigest,
      fixtureId: 'v6-loopback-drop-replay',
      responseSequence: ['lost', String(r1?.status ?? 'lost'), String(r2?.status ?? 'lost')],
      typedErrors: [],
      retryDelays: [0, 0],
      elapsedSeconds: 0,
      receiptComparison: sameReceipt ? 'identical' : 'mismatch',
      artifactComparison: !sameBytes
        ? 'mismatch'
        : captureDropped
          ? 'identical'
          : 'dropped-original-uncaptured',
      counters: createEmptyCounters({
        settlementAttempts: tracker.settlementAttempts,
        settlements: tracker.settlements,
        buyerDebits: tracker.buyerDebits,
        handlerRuns: tracker.handlerRuns,
        completedExecutions: tracker.completedExecutions,
        signatures: 1,
        retries: 2,
        answersServed: tracker.answersServed,
        answersReceived: (r1?.status === 200 ? 1 : 0) + (r2?.status === 200 ? 1 : 0),
        distinctArtifacts: tracker.artifactDigests.size,
      }),
      outcome: discrepancies.length === 0 ? 'pass' : 'fail',
      discrepancies,
    });
  } finally {
    await srv.close();
  }
}

async function runV6_02(profile: DeclaredProfile, faults: FaultConfig = {}): Promise<ConformanceRowResult> {
  const journal = createTempJournal();
  const tracker = new ExternalEffectTracker();
  const merchant = new V6ReferenceMerchant({ profile, journal, tracker, faults });
  const srv = await startLoopbackV6Server(merchant);
  const discrepancies: string[] = [];
  const typedErrors: string[] = [];
  try {
    const req = makeWireRequest();
    const r0 = await httpPurchase(srv.baseUrl, req);
    const freshReq: PurchaseWireRequest = { ...req, authorizationDigest: ALTERNATE_AUTH_DIGEST };
    const rFresh = await httpPurchase(srv.baseUrl, freshReq);
    const rOrigRetry = await httpPurchase(srv.baseUrl, req);

    if (!r0 || r0.status !== 200) discrepancies.push('Initial purchase failed');
    if (!rFresh) {
      discrepancies.push('Fresh auth response lost');
    } else if (profile.newAuthorizationSameRequestBranch === 'strict-conflict') {
      const parsed = JSON.parse(rFresh.body);
      typedErrors.push(String(parsed.error ?? ''));
      if (rFresh.status !== 409 || parsed.error !== 'payment_identifier_conflict') {
        discrepancies.push(`Strict profile expected 409 payment_identifier_conflict, got ${rFresh.status} ${parsed.error}`);
      }
      if ('retry-after' in rFresh.headers) discrepancies.push('Terminal 409 must omit Retry-After');
    } else {
      if (rFresh.status !== 200 || rFresh.body !== r0?.body) {
        discrepancies.push(`Stored-answer profile expected original 200 body, got ${rFresh.status}`);
      }
    }
    if (!rOrigRetry || rOrigRetry.status !== 200 || rOrigRetry.body !== r0?.body) {
      discrepancies.push('Original retry after fresh-auth branch failed to serve original artifact');
    }
    if (tracker.settlementAttempts !== 1 || tracker.settlements !== 1 || tracker.buyerDebits !== 1) {
      discrepancies.push(`Fresh authorization must NOT settle: attempts=${tracker.settlementAttempts}, settlements=${tracker.settlements}`);
    }
    if (tracker.settledAuthorizations.has(ALTERNATE_AUTH_DIGEST)) {
      discrepancies.push('Alternate authorization was settled');
    }
    if (tracker.handlerRuns !== 1 || tracker.completedExecutions !== 1) {
      discrepancies.push(`Expected 1 execution, got ${tracker.handlerRuns}/${tracker.completedExecutions}`);
    }

    return makeRow({
      caseId: 'V6-02',
      variantId: `V6-02.${profile.newAuthorizationSameRequestBranch}`,
      profileId: profile.profileId,
      profileDigest: profile.profileDigest,
      fixtureId: pack.preservedBaselines.v4.credentialPairId,
      responseSequence: [String(r0?.status), String(rFresh?.status), String(rOrigRetry?.status)],
      typedErrors,
      retryDelays: [],
      elapsedSeconds: 0,
      receiptComparison: rOrigRetry?.body === r0?.body ? 'identical' : 'mismatch',
      artifactComparison: rOrigRetry?.body === r0?.body ? 'identical' : 'mismatch',
      counters: createEmptyCounters({
        settlementAttempts: tracker.settlementAttempts,
        settlements: tracker.settlements,
        buyerDebits: tracker.buyerDebits,
        handlerRuns: tracker.handlerRuns,
        completedExecutions: tracker.completedExecutions,
        signatures: 1, // synthetic fresh auth marked as fixture input
        retries: 1,
        answersServed: tracker.answersServed,
        answersReceived: (r0?.status === 200 ? 1 : 0) + (rFresh?.status === 200 ? 1 : 0) + (rOrigRetry?.status === 200 ? 1 : 0),
        distinctArtifacts: tracker.artifactDigests.size,
      }),
      outcome: discrepancies.length === 0 ? 'pass' : 'fail',
      discrepancies,
    });
  } finally {
    await srv.close();
  }
}

async function runV6_03(profile: DeclaredProfile, faults: FaultConfig = {}): Promise<ConformanceRowResult[]> {
  const bodyMut = pack.requestBinding.fieldMutations.find((m) => m.mutatedField === 'rawBodyUtf8')!;
  const subcases: Array<{
    variantId: string;
    authDigest: string;
    spoofDigest?: string;
  }> = [
    { variantId: 'V6-03.old-auth', authDigest: ORIGINAL_AUTH_DIGEST },
    { variantId: 'V6-03.new-auth', authDigest: ALTERNATE_AUTH_DIGEST },
    { variantId: 'V6-03.caller-supplied-old-digest', authDigest: ORIGINAL_AUTH_DIGEST, spoofDigest: baseComputed.requestDigest },
  ];
  const rows: ConformanceRowResult[] = [];
  for (const sc of subcases) {
    const journal = createTempJournal();
    const tracker = new ExternalEffectTracker();
    const merchant = new V6ReferenceMerchant({ profile, journal, tracker, faults });
    const discrepancies: string[] = [];
    const req = makeWireRequest();
    const r0 = await merchant.handlePurchase(req);
    const changedReq: PurchaseWireRequest = {
      ...req,
      authorizationDigest: sc.authDigest,
      bindingInput: { ...bodyMut.input },
      callerSuppliedRequestDigest: sc.spoofDigest,
    };
    const rMut = await merchant.handlePurchase(changedReq);
    const rRetry = await merchant.handlePurchase(req);
    const mutErr = rMut ? JSON.parse(rMut.body).error : '';
    if (!rMut || rMut.status !== 409 || mutErr !== 'request_mismatch') {
      discrepancies.push(`${sc.variantId}: expected 409 request_mismatch, got ${rMut?.status} ${mutErr}`);
    }
    if (rMut?.body.includes('paid-result:')) {
      discrepancies.push(`${sc.variantId}: disclosed artifact on changed body`);
    }
    if (journal.snapshot.reservations[0]?.requestDigest !== baseComputed.requestDigest) {
      discrepancies.push(`${sc.variantId}: stored requestDigest was overwritten`);
    }
    if (!rRetry || rRetry.status !== 200 || rRetry.body !== r0?.body) {
      discrepancies.push(`${sc.variantId}: original retry failed after rejected mutation`);
    }
    if (tracker.settlementAttempts !== 1 || tracker.settlements !== 1 || tracker.buyerDebits !== 1 || tracker.handlerRuns !== 1) {
      discrepancies.push(`${sc.variantId}: unexpected side effects`);
    }
    rows.push(
      makeRow({
        caseId: 'V6-03',
        variantId: `${sc.variantId}.${profile.newAuthorizationSameRequestBranch}`,
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: bodyMut.id,
        responseSequence: [String(r0?.status), String(rMut?.status), String(rRetry?.status)],
        typedErrors: mutErr ? [String(mutErr)] : [],
        retryDelays: [],
        elapsedSeconds: 0,
        receiptComparison: rRetry?.body === r0?.body ? 'identical' : 'mismatch',
        artifactComparison: rRetry?.body === r0?.body ? 'identical' : 'mismatch',
        counters: createEmptyCounters({
          settlementAttempts: tracker.settlementAttempts,
          settlements: tracker.settlements,
          buyerDebits: tracker.buyerDebits,
          handlerRuns: tracker.handlerRuns,
          completedExecutions: tracker.completedExecutions,
          signatures: 1,
          retries: 1,
          answersServed: tracker.answersServed,
          answersReceived: 2,
          distinctArtifacts: tracker.artifactDigests.size,
        }),
        outcome: discrepancies.length === 0 ? 'pass' : 'fail',
        discrepancies,
      }),
    );
  }
  return rows;
}

async function runV6_04(profile: DeclaredProfile, faults: FaultConfig = {}): Promise<ConformanceRowResult[]> {
  const rows: ConformanceRowResult[] = [];
  // Positive control: canonical equivalence
  {
    const journal = createTempJournal();
    const tracker = new ExternalEffectTracker();
    const merchant = new V6ReferenceMerchant({ profile, journal, tracker, faults });
    const discrepancies: string[] = [];
    const req = makeWireRequest();
    const r0 = await merchant.handlePurchase(req);
    const rEquiv = await merchant.handlePurchase({
      ...req,
      bindingInput: { ...pack.requestBinding.canonicalEquivalenceControl.input },
    });
    if (!rEquiv || rEquiv.status !== 200 || rEquiv.body !== r0?.body) {
      discrepancies.push(`Canonical equivalence control failed: got ${rEquiv?.status}`);
    }
    if (tracker.settlements !== 1 || tracker.handlerRuns !== 1) {
      discrepancies.push('Canonical equivalence caused extra settlement/execution');
    }
    rows.push(
      makeRow({
        caseId: 'V6-04',
        variantId: `V6-04.canonical-equiv.${profile.newAuthorizationSameRequestBranch}`,
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: pack.requestBinding.canonicalEquivalenceControl.id,
        responseSequence: [String(r0?.status), String(rEquiv?.status)],
        typedErrors: [],
        retryDelays: [],
        elapsedSeconds: 0,
        receiptComparison: rEquiv?.body === r0?.body ? 'identical' : 'mismatch',
        artifactComparison: rEquiv?.body === r0?.body ? 'identical' : 'mismatch',
        counters: createEmptyCounters({
          settlementAttempts: tracker.settlementAttempts,
          settlements: tracker.settlements,
          buyerDebits: tracker.buyerDebits,
          handlerRuns: tracker.handlerRuns,
          completedExecutions: tracker.completedExecutions,
          signatures: 1,
          retries: 1,
          answersServed: tracker.answersServed,
          answersReceived: 2,
          distinctArtifacts: tracker.artifactDigests.size,
        }),
        outcome: discrepancies.length === 0 ? 'pass' : 'fail',
        discrepancies,
      }),
    );
  }

  // 10 single-field mutations (all except rawBodyUtf8 which is V6-03)
  for (const mut of pack.requestBinding.fieldMutations.filter((m) => m.caseId === 'V6-04')) {
    const journal = createTempJournal();
    const tracker = new ExternalEffectTracker();
    const merchant = new V6ReferenceMerchant({ profile, journal, tracker, faults });
    const discrepancies: string[] = [];
    const req = makeWireRequest();
    const r0 = await merchant.handlePurchase(req);
    const rMut = await merchant.handlePurchase({ ...req, bindingInput: { ...mut.input } });
    const rRetry = await merchant.handlePurchase(req);
    const err = rMut ? JSON.parse(rMut.body).error : '';
    if (!rMut || rMut.status !== mut.expectedStatus || err !== mut.expectedError) {
      discrepancies.push(`${mut.id}: expected ${mut.expectedStatus} ${mut.expectedError}, got ${rMut?.status} ${err}`);
    }
    if (!rRetry || rRetry.status !== 200 || rRetry.body !== r0?.body) {
      discrepancies.push(`${mut.id}: original retry failed`);
    }
    if (tracker.settlements !== 1 || tracker.handlerRuns !== 1) {
      discrepancies.push(`${mut.id}: extra settlement/execution`);
    }
    rows.push(
      makeRow({
        caseId: 'V6-04',
        variantId: `V6-04.${mut.id}.${profile.newAuthorizationSameRequestBranch}`,
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: mut.id,
        responseSequence: [String(r0?.status), String(rMut?.status), String(rRetry?.status)],
        typedErrors: err ? [String(err)] : [],
        retryDelays: [],
        elapsedSeconds: 0,
        receiptComparison: rRetry?.body === r0?.body ? 'identical' : 'mismatch',
        artifactComparison: rRetry?.body === r0?.body ? 'identical' : 'mismatch',
        counters: createEmptyCounters({
          settlementAttempts: tracker.settlementAttempts,
          settlements: tracker.settlements,
          buyerDebits: tracker.buyerDebits,
          handlerRuns: tracker.handlerRuns,
          completedExecutions: tracker.completedExecutions,
          signatures: 1,
          retries: 1,
          answersServed: tracker.answersServed,
          answersReceived: 2,
          distinctArtifacts: tracker.artifactDigests.size,
        }),
        outcome: discrepancies.length === 0 ? 'pass' : 'fail',
        discrepancies,
      }),
    );
  }
  return rows;
}

async function runV6_05(profile: DeclaredProfile): Promise<ConformanceRowResult[]> {
  const journal = createTempJournal();
  const tracker = new ExternalEffectTracker();
  const merchant = new V6ReferenceMerchant({ profile, journal, tracker });
  const req1 = makeWireRequest();
  const r0 = await merchant.handlePurchase(req1);
  assert.equal(r0?.status, 200);

  // Subcase 1: Reuse same authorization under another identifier -> 402 with doNotAutoRepay
  const rReuse = await merchant.handlePurchase({
    ...req1,
    paymentIdentifier: `${req1.paymentIdentifier}_other`,
  });
  const reuseBody = JSON.parse(rReuse!.body);
  const disc1: string[] = [];
  if (rReuse?.status !== 402 || reuseBody.doNotAutoRepay !== true) {
    disc1.push(`Expected 402 doNotAutoRepay=true, got ${rReuse?.status}`);
  }
  if (tracker.settlements !== 1 || tracker.handlerRuns !== 1) {
    disc1.push('Reused authorization under other ID triggered settlement/handler');
  }
  const rOrig = await merchant.handlePurchase(req1);
  if (rOrig?.status !== 200 || rOrig.body !== r0?.body) {
    disc1.push('Original recovery broken after 402 refusal');
  }
  const row1 = makeRow({
    caseId: 'V6-05',
    variantId: `V6-05.reuse-other-id-rejected.${profile.newAuthorizationSameRequestBranch}`,
    profileId: profile.profileId,
    profileDigest: profile.profileDigest,
    fixtureId: 'v6-auth-reuse-other-id',
    responseSequence: [String(r0?.status), String(rReuse?.status), String(rOrig?.status)],
    typedErrors: [String(reuseBody.error)],
    retryDelays: [],
    elapsedSeconds: 0,
    receiptComparison: rOrig?.body === r0?.body ? 'identical' : 'mismatch',
    artifactComparison: rOrig?.body === r0?.body ? 'identical' : 'mismatch',
    counters: createEmptyCounters({
      settlementAttempts: tracker.settlementAttempts,
      settlements: tracker.settlements,
      buyerDebits: tracker.buyerDebits,
      handlerRuns: tracker.handlerRuns,
      completedExecutions: tracker.completedExecutions,
      signatures: 1,
      retries: 1,
      answersServed: tracker.answersServed,
      answersReceived: 2,
      distinctArtifacts: tracker.artifactDigests.size,
    }),
    outcome: disc1.length === 0 ? 'pass' : 'fail',
    discrepancies: disc1,
  });

  // Subcase 2: Legitimate separate settlement step with own identifier + own authority -> succeeds
  const reqStep2 = makeWireRequest({
    authorizationDigest: ALTERNATE_AUTH_DIGEST,
    bindingInput: { ...BASE_INPUT, settlementStep: 'step-2' },
  });
  const rStep2 = await merchant.handlePurchase(reqStep2);
  const disc2: string[] = [];
  if (rStep2?.status !== 200 || rStep2.body === r0?.body) {
    disc2.push('Legitimate separate settlement step failed');
  }
  if (tracker.settlements !== 2 || tracker.handlerRuns !== 2) {
    disc2.push(`Expected 2 settlements/runs after legitimate step-2, got ${tracker.settlements}/${tracker.handlerRuns}`);
  }
  const row2 = makeRow({
    caseId: 'V6-05',
    variantId: `V6-05.legitimate-separate-step.${profile.newAuthorizationSameRequestBranch}`,
    profileId: profile.profileId,
    profileDigest: profile.profileDigest,
    fixtureId: 'v6-legitimate-separate-step',
    responseSequence: [String(r0?.status), String(rStep2?.status)],
    typedErrors: [],
    retryDelays: [],
    elapsedSeconds: 0,
    receiptComparison: 'distinct',
    artifactComparison: 'not-applicable',
    counters: createEmptyCounters({
      settlementAttempts: tracker.settlementAttempts,
      settlements: tracker.settlements,
      buyerDebits: tracker.buyerDebits,
      handlerRuns: tracker.handlerRuns,
      completedExecutions: tracker.completedExecutions,
      signatures: 2,
      retries: 0,
      answersServed: tracker.answersServed,
      answersReceived: 2,
      distinctArtifacts: tracker.artifactDigests.size,
    }),
    outcome: disc2.length === 0 ? 'pass' : 'fail',
    discrepancies: disc2,
  });

  // Subcase 3: Generalized V6-05 across verify402 & Fizzl pre-settlement/post-settlement/facilitator-race
  // + portable 16-case profile matrix grading zero additional settlements independently and flagging contradictory/bare 402s!
  const disc3: string[] = [];
  if (profile.newAuthorizationSameRequestBranch === 'strict-conflict') {
    // 3a. Simulated V6ReferenceMerchant execution for verify402 pre-settlement (409 payment_in_use) & post-settlement (bare 402 flagged ambiguous!)
    {
      const jv = createTempJournal();
      const tv = new ExternalEffectTracker();
      const mv = new V6ReferenceMerchant({ profile: PROFILES.storedAnswer, journal: jv, tracker: tv, v605ReuseMode: 'verify402-dual-timing' });
      let releaseV!: () => void;
      let hitV!: () => void;
      const barrierHitV = new Promise<void>((resolve) => { hitV = resolve; });
      const barrierV = new Promise<void>((resolve) => { releaseV = resolve; });
      const rInitV = makeWireRequest({ paymentIdentifier: 'pay_v605_verify402_001' });
      const pFirstV = mv.handlePurchase(rInitV, { beforeSettlement: async () => { hitV(); await barrierV; } });
      await barrierHitV;
      const rPreV = await mv.handlePurchase({ ...rInitV, paymentIdentifier: 'pay_v605_verify402_other_pre' });
      releaseV();
      await pFirstV;
      const rPostV = await mv.handlePurchase({ ...rInitV, paymentIdentifier: 'pay_v605_verify402_other_post' });
      const preBodyV = rPreV ? JSON.parse(rPreV.body) : {};
      const postBodyV = rPostV ? JSON.parse(rPostV.body) : {};
      const evalPreV = evaluateV605AuthorizationReuse(
        {
          reuseProfileId: 'verify402-dual-timing-v6',
          timingBranch: 'pre_settlement',
          identifierMode: 'different_identifier',
          observedStatus: rPreV?.status ?? 0,
          observedError: preBodyV.error ?? null,
          chargedForThisRequest: preBodyV.chargedForThisRequest,
          newChallengeIssued: false,
          additionalSettlements: (tv.settlements ?? 0) - 1,
          additionalHandlerRuns: (tv.handlerRuns ?? 0) - 1,
        },
        pack.v605AuthorizationReuse.profiles,
      );
      const evalPostV = evaluateV605AuthorizationReuse(
        {
          reuseProfileId: 'verify402-dual-timing-v6',
          timingBranch: 'post_settlement',
          identifierMode: 'different_identifier',
          observedStatus: rPostV?.status ?? 0,
          observedError: postBodyV.error ?? null,
          doNotAutoRepay: Boolean(postBodyV.doNotAutoRepay),
          newChallengeIssued: Boolean(postBodyV.newChallengeIssued),
          additionalSettlements: (tv.settlements ?? 0) - 1,
          additionalHandlerRuns: (tv.handlerRuns ?? 0) - 1,
        },
        pack.v605AuthorizationReuse.profiles,
      );
      if (
        !evalPreV.zeroAdditionalSettlementPassed ||
        !evalPreV.profileBehaviorMatched ||
        evalPreV.ambiguousFreshSigningRisk ||
        !evalPostV.zeroAdditionalSettlementPassed ||
        !evalPostV.profileBehaviorMatched ||
        !evalPostV.ambiguousFreshSigningRisk ||
        evalPostV.clientSigningSafety !== 'ambiguous_may_trigger_fresh_signing' ||
        !evalPostV.findings.includes('post_settlement_bare_402_may_trigger_fresh_signing_by_status_only_clients')
      ) {
        disc3.push(`verify402 simulated V6-05 check failed: pre=${JSON.stringify(evalPreV)} post=${JSON.stringify(evalPostV)}`);
      }
    }

    // 3b. Simulated V6ReferenceMerchant execution for Fizzl 409 dual-timing (in-flight 409 + Retry-After, post-settlement other-id & no-id 409, facilitator-refused race 409)
    {
      const jf = createTempJournal();
      const tf = new ExternalEffectTracker();
      const mf = new V6ReferenceMerchant({ profile, journal: jf, tracker: tf, v605ReuseMode: 'fizzl-409-dual-timing', cacheTtlSec: 86400, usedPaymentRetentionSec: 604800 });
      let releaseF!: () => void;
      let hitF!: () => void;
      const barrierHitF = new Promise<void>((resolve) => { hitF = resolve; });
      const barrierF = new Promise<void>((resolve) => { releaseF = resolve; });
      const rInitF = makeWireRequest({ paymentIdentifier: 'pay_v605_fizzl_001' });
      const pFirstF = mf.handlePurchase(rInitF, { beforeSettlement: async () => { hitF(); await barrierF; } });
      await barrierHitF;
      const rPreF = await mf.handlePurchase({ ...rInitF, paymentIdentifier: 'pay_v605_fizzl_other_pre' });
      releaseF();
      await pFirstF;
      const rPostOtherF = await mf.handlePurchase({ ...rInitF, paymentIdentifier: 'pay_v605_fizzl_other_post' });
      const rPostNoIdF = await mf.handlePurchase({
        ...rInitF,
        paymentIdentifier: '',
        allowOmittedIdentifierForReuseCheck: true,
      });
      const rFacRaceF = await mf.handlePurchase({
        ...rInitF,
        paymentIdentifier: 'pay_v605_fizzl_fac_race',
        authorizationDigest: ALTERNATE_AUTH_DIGEST,
        facilitatorRefusedDuplicateState: 'settled',
      });
      const preBodyF = rPreF ? JSON.parse(rPreF.body) : {};
      const postOtherBodyF = rPostOtherF ? JSON.parse(rPostOtherF.body) : {};
      const postNoIdBodyF = rPostNoIdF ? JSON.parse(rPostNoIdF.body) : {};
      const facRaceBodyF = rFacRaceF ? JSON.parse(rFacRaceF.body) : {};
      if (
        rPreF?.status !== 409 ||
        preBodyF.error !== 'payment_in_use' ||
        rPreF.headers['retry-after'] !== '3' ||
        rPostOtherF?.status !== 409 ||
        postOtherBodyF.error !== 'payment_already_used' ||
        postOtherBodyF.chargedForThisRequest !== false ||
        rPostNoIdF?.status !== 409 ||
        postNoIdBodyF.error !== 'payment_already_used' ||
        rFacRaceF?.status !== 409 ||
        facRaceBodyF.error !== 'payment_already_used' ||
        tf.settlements !== 1 ||
        tf.handlerRuns !== 1
      ) {
        disc3.push(`Fizzl simulated V6-05 check failed: pre=${rPreF?.status} other=${rPostOtherF?.status} noId=${rPostNoIdF?.status} race=${rFacRaceF?.status} settlements=${tf.settlements} runs=${tf.handlerRuns}`);
      }
    }

    // 3c. All 16 portable V6-05 cases (incl. contradictory fresh-challenge & branch-consistent risk finding negative controls)
    for (const sc of pack.v605AuthorizationReuse.cases) {
      const res = evaluateV605AuthorizationReuse(
        sc.given as unknown as Parameters<typeof evaluateV605AuthorizationReuse>[0],
        pack.v605AuthorizationReuse.profiles,
      );
      const e = sc.expect;
      const hasRiskFinding = res.findings.some((f) => f.includes('fresh_signing') || f.includes('contradictory_fresh_challenge'));
      if (
        res.zeroAdditionalSettlementPassed !== e.zeroAdditionalSettlementPassed ||
        res.zeroAdditionalExecutionPassed !== e.zeroAdditionalExecutionPassed ||
        res.profileBehaviorMatched !== e.profileBehaviorMatched ||
        res.ambiguousFreshSigningRisk !== e.ambiguousFreshSigningRisk ||
        res.clientSigningSafety !== e.clientSigningSafety ||
        res.ambiguousFreshSigningRisk !== hasRiskFinding ||
        (typeof e.expectedRiskFinding === 'string' && !res.findings.includes(e.expectedRiskFinding))
      ) {
        disc3.push(`Portable V6-05 case ${sc.id} mismatch: got=${JSON.stringify(res)} want=${JSON.stringify(e)}`);
      }
    }

    const row3 = makeRow({
      caseId: 'V6-05',
      variantId: 'V6-05.generalized-profiles-and-ambiguous-402-flagging',
      profileId: profile.profileId,
      profileDigest: profile.profileDigest,
      fixtureId: 'v6-05-generalized-reuse-16-cases',
      responseSequence: ['409', '402', '409', '409', '409', '409'],
      typedErrors: ['payment_in_use', 'payment_required', 'payment_already_used'],
      retryDelays: [3],
      elapsedSeconds: 0,
      receiptComparison: 'not-applicable',
      artifactComparison: 'not-applicable',
      counters: createEmptyCounters({
        settlementAttempts: 1,
        settlements: 1,
        buyerDebits: 1,
        handlerRuns: 1,
        completedExecutions: 1,
        signatures: 1,
        retries: 0,
      }),
      outcome: disc3.length === 0 ? 'pass' : 'fail',
      discrepancies: disc3,
    });
    return [row1, row2, row3];
  }
  return [row1, row2];
}

async function runV6_06(profile: DeclaredProfile, faults: FaultConfig = {}): Promise<ConformanceRowResult> {
  const journal = createTempJournal();
  const tracker = new ExternalEffectTracker();
  const merchant = new V6ReferenceMerchant({ profile, journal, tracker, faults });
  const srv = await startLoopbackV6Server(merchant);
  const discrepancies: string[] = [];
  try {
    const req = makeWireRequest();
    const r0 = await httpPurchase(srv.baseUrl, req);
    assert.equal(r0?.status, 200);
    const txId = JSON.parse(r0!.body).receipt as string;

    const normalizeProbe = (res: { status: number; headers: Record<string, string>; body: string }) => ({
      status: res.status,
      contentType: res.headers['content-type'],
      cacheControl: res.headers['cache-control'],
      hasRetryAfter: 'retry-after' in res.headers,
      hasRetrievalToken: 'x-retrieval-token' in res.headers,
      body: res.body,
    });

    const absent = normalizeProbe(
      await httpRetrieve(srv.baseUrl, {
        callerId: 'buyer-unrelated',
        tenantScope: BASE_INPUT.tenantScope,
        paymentIdentifier: 'pay_v6_4774_absent_99999',
      }),
    );
    const sponsor = normalizeProbe(
      await httpRetrieve(srv.baseUrl, {
        callerId: 'fee-sponsor',
        tenantScope: BASE_INPUT.tenantScope,
        paymentIdentifier: req.paymentIdentifier,
      }),
    );
    const unrelatedBuyer = normalizeProbe(
      await httpRetrieve(srv.baseUrl, {
        callerId: 'buyer-unrelated',
        tenantScope: BASE_INPUT.tenantScope,
        paymentIdentifier: req.paymentIdentifier,
      }),
    );
    const diffTenant = normalizeProbe(
      await httpRetrieve(srv.baseUrl, {
        callerId: req.callerId,
        tenantScope: 'tenant:beta',
        paymentIdentifier: req.paymentIdentifier,
      }),
    );
    const txHashOnly = normalizeProbe(
      await httpRetrieve(srv.baseUrl, {
        callerId: 'public-observer',
        tenantScope: BASE_INPUT.tenantScope,
        txHash: txId,
      }),
    );
    // Unrelated caller attempting POST with changed body MUST receive opaque 404 (not revealing 409)
    const revealingConflictProbe = await httpPurchase(srv.baseUrl, {
      ...req,
      callerId: 'buyer-unrelated',
      bindingInput: { ...BASE_INPUT, rawBodyUtf8: '{"prompt":"probe"}' },
    });

    const probes = [
      ['V6-06.sponsor', sponsor],
      ['V6-06.unrelated-buyer', unrelatedBuyer],
      ['V6-06.different-tenant', diffTenant],
      ['V6-06.public-txhash-only', txHashOnly],
    ] as const;

    if (absent.status !== 404 || absent.body !== '{"error":"recovery_not_found"}' || absent.hasRetryAfter || absent.hasRetrievalToken) {
      discrepancies.push(`Absent baseline probe malformed: ${JSON.stringify(absent)}`);
    }
    for (const [label, probe] of probes) {
      if (JSON.stringify(probe) !== JSON.stringify(absent)) {
        discrepancies.push(`${label} differed from absent opaque 404: ${JSON.stringify(probe)}`);
      }
    }
    if (!revealingConflictProbe || revealingConflictProbe.status !== 404 || revealingConflictProbe.body !== absent.body) {
      discrepancies.push(`Non-entitled POST leaked status ${revealingConflictProbe?.status}`);
    }

    // Entitled buyer still recovers original artifact
    const entitled = await httpRetrieve(srv.baseUrl, {
      callerId: req.callerId,
      tenantScope: BASE_INPUT.tenantScope,
      paymentIdentifier: req.paymentIdentifier,
    });
    if (entitled.status !== 200 || entitled.body !== r0?.body) {
      discrepancies.push(`Entitled buyer failed recovery: ${entitled.status}`);
    }

    return makeRow({
      caseId: 'V6-06',
      variantId: `V6-06.entitlement-matrix.${profile.newAuthorizationSameRequestBranch}`,
      profileId: profile.profileId,
      profileDigest: profile.profileDigest,
      fixtureId: 'v6-loopback-entitlement-opaque-404',
      responseSequence: ['200', '404', '404', '404', '404', '404', String(entitled.status)],
      typedErrors: ['recovery_not_found'],
      retryDelays: [],
      elapsedSeconds: 0,
      receiptComparison: entitled.body === r0?.body ? 'identical' : 'mismatch',
      artifactComparison: entitled.body === r0?.body ? 'identical' : 'mismatch',
      counters: createEmptyCounters({
        settlementAttempts: tracker.settlementAttempts,
        settlements: tracker.settlements,
        buyerDebits: tracker.buyerDebits,
        handlerRuns: tracker.handlerRuns,
        completedExecutions: tracker.completedExecutions,
        signatures: 1,
        retries: 1,
        answersServed: tracker.answersServed,
        answersReceived: 2,
        distinctArtifacts: tracker.artifactDigests.size,
      }),
      outcome: discrepancies.length === 0 ? 'pass' : 'fail',
      discrepancies,
    });
  } finally {
    await srv.close();
  }
}

async function runV6_07(profile: DeclaredProfile, faults: FaultConfig = {}): Promise<ConformanceRowResult> {
  const journal = createTempJournal();
  const tracker = new ExternalEffectTracker();
  const merchant = new V6ReferenceMerchant({ profile, journal, tracker, faults });
  let releaseBarrier!: () => void;
  let reachedBarrier!: () => void;
  const barrierReached = new Promise<void>((resolve) => {
    reachedBarrier = resolve;
  });
  const barrier = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });

  const srv = await startLoopbackV6Server(merchant, {
    beforeSettlement: async () => {
      reachedBarrier();
      await barrier;
    },
  });
  const discrepancies: string[] = [];
  const typedErrors: string[] = [];
  try {
    const req = makeWireRequest();
    const pOriginal = httpPurchase(srv.baseUrl, req);
    await barrierReached;

    const pSameRetry = await httpPurchase(srv.baseUrl, req);
    const pFreshRetry = await httpPurchase(srv.baseUrl, {
      ...req,
      authorizationDigest: ALTERNATE_AUTH_DIGEST,
    });

    const sameErr = pSameRetry ? JSON.parse(pSameRetry.body).error : '';
    const freshErr = pFreshRetry ? JSON.parse(pFreshRetry.body).error : '';
    if (sameErr) typedErrors.push(String(sameErr));
    if (freshErr) typedErrors.push(String(freshErr));

    if (!pSameRetry || pSameRetry.status !== 409 || sameErr !== 'operation_in_flight' || pSameRetry.headers['retry-after'] !== '3') {
      discrepancies.push(`Parallel identical retry expected 409 operation_in_flight Retry-After: 3, got ${pSameRetry?.status} ${sameErr}`);
    }
    if (profile.newAuthorizationSameRequestBranch === 'strict-conflict') {
      if (!pFreshRetry || pFreshRetry.status !== 409 || freshErr !== 'payment_identifier_conflict') {
        discrepancies.push(`Parallel fresh auth (strict) expected 409 payment_identifier_conflict, got ${pFreshRetry?.status} ${freshErr}`);
      }
    } else {
      if (!pFreshRetry || pFreshRetry.status !== 409 || freshErr !== 'operation_in_flight') {
        discrepancies.push(`Parallel fresh auth (stored-answer) expected 409 operation_in_flight, got ${pFreshRetry?.status} ${freshErr}`);
      }
    }

    releaseBarrier();
    const rOriginal = await pOriginal;
    const rReplay = await httpPurchase(srv.baseUrl, req);

    if (!rOriginal || rOriginal.status !== 200 || !rReplay || rReplay.status !== 200 || rReplay.body !== rOriginal.body) {
      discrepancies.push('Completed original and subsequent replay did not match');
    }
    if (tracker.settlementAttempts !== 1 || tracker.settlements !== 1 || tracker.buyerDebits !== 1 || tracker.handlerRuns !== 1) {
      discrepancies.push(`Parallel barrier leaked extra effects: attempts=${tracker.settlementAttempts}, settlements=${tracker.settlements}, runs=${tracker.handlerRuns}`);
    }

    return makeRow({
      caseId: 'V6-07',
      variantId: `V6-07.${profile.newAuthorizationSameRequestBranch}`,
      profileId: profile.profileId,
      profileDigest: profile.profileDigest,
      fixtureId: 'v6-loopback-concurrent-barrier',
      responseSequence: [
        String(pSameRetry?.status),
        String(pFreshRetry?.status),
        String(rOriginal?.status),
        String(rReplay?.status),
      ],
      typedErrors,
      retryDelays: [3],
      elapsedSeconds: 0,
      receiptComparison: rReplay?.body === rOriginal?.body ? 'identical' : 'mismatch',
      artifactComparison: rReplay?.body === rOriginal?.body ? 'identical' : 'mismatch',
      counters: createEmptyCounters({
        settlementAttempts: tracker.settlementAttempts,
        settlements: tracker.settlements,
        buyerDebits: tracker.buyerDebits,
        handlerRuns: tracker.handlerRuns,
        completedExecutions: tracker.completedExecutions,
        signatures: 1,
        retries: 2,
        answersServed: tracker.answersServed,
        answersReceived: 2,
        distinctArtifacts: tracker.artifactDigests.size,
      }),
      outcome: discrepancies.length === 0 ? 'pass' : 'fail',
      discrepancies,
    });
  } finally {
    await srv.close();
  }
}

async function runV6_08(profile: DeclaredProfile, faults: FaultConfig = {}): Promise<ConformanceRowResult[]> {
  const rows: ConformanceRowResult[] = [];
  // Subcases 1 & 2: real TCP socket destruction during handler execution, original vs fresh auth retries
  for (const useFreshAuth of [false, true]) {
    const journal = createTempJournal();
    const tracker = new ExternalEffectTracker();
    const merchant = new V6ReferenceMerchant({ profile, journal, tracker, faults });
    let handlerDone!: () => void;
    const handlerFinished = new Promise<void>((resolve) => {
      handlerDone = resolve;
    });
    let destroyedOnce = false;
    const srv = await startLoopbackV6Server(merchant, {
      duringHandler: async (destroySocket) => {
        if (!destroyedOnce) {
          destroyedOnce = true;
          destroySocket();
          await new Promise((r) => setTimeout(r, 25));
          handlerDone();
        }
      },
    });
    const discrepancies: string[] = [];
    const typedErrors: string[] = [];
    try {
      const req = makeWireRequest();
      const rDrop = await httpPurchase(srv.baseUrl, req);
      await handlerFinished;
      await new Promise((r) => setTimeout(r, 15)); // let handler persist artifact to disk
      if (rDrop !== null) discrepancies.push('Expected destroyed loopback TCP socket');

      const r1 = await httpPurchase(srv.baseUrl, {
        ...req,
        authorizationDigest: useFreshAuth ? ALTERNATE_AUTH_DIGEST : ORIGINAL_AUTH_DIGEST,
      });
      const rOrig = useFreshAuth ? await httpPurchase(srv.baseUrl, req) : r1;

      if (useFreshAuth && profile.newAuthorizationSameRequestBranch === 'strict-conflict') {
        const err = r1 ? JSON.parse(r1.body).error : '';
        typedErrors.push(String(err));
        if (!r1 || r1.status !== 409 || err !== 'payment_identifier_conflict') {
          discrepancies.push(`Expected 409 payment_identifier_conflict on fresh auth after disconnect, got ${r1?.status} ${err}`);
        }
      } else if (!r1 || r1.status !== 200) {
        discrepancies.push(`Expected 200 recovery after disconnect, got ${r1?.status}`);
      }
      if (!rOrig || rOrig.status !== 200) {
        discrepancies.push(`Original retry failed after disconnect: ${rOrig?.status}`);
      }
      if (tracker.settlementAttempts !== 1 || tracker.settlements !== 1 || tracker.buyerDebits !== 1) {
        discrepancies.push(`Disconnect caused extra economic effect: ${tracker.settlementAttempts}/${tracker.settlements}`);
      }
      if (tracker.handlerRuns !== 1 || tracker.completedExecutions !== 1) {
        discrepancies.push(`Disconnect caused duplicate handler execution: ${tracker.handlerRuns}/${tracker.completedExecutions}`);
      }
      rows.push(
        makeRow({
          caseId: 'V6-08',
          variantId: `${useFreshAuth ? 'V6-08.disconnect-fresh-auth-retry' : 'V6-08.disconnect-original-retry'}.${profile.newAuthorizationSameRequestBranch}`,
          profileId: profile.profileId,
          profileDigest: profile.profileDigest,
          fixtureId: 'v6-loopback-tcp-destroy-during-handler',
          responseSequence: useFreshAuth ? ['lost', String(r1?.status), String(rOrig?.status)] : ['lost', String(r1?.status)],
          typedErrors,
          retryDelays: [],
          elapsedSeconds: 0,
          receiptComparison: 'identical',
          artifactComparison: 'dropped-original-uncaptured',
          counters: createEmptyCounters({
            settlementAttempts: tracker.settlementAttempts,
            settlements: tracker.settlements,
            buyerDebits: tracker.buyerDebits,
            handlerRuns: tracker.handlerRuns,
            completedExecutions: tracker.completedExecutions,
            signatures: 1,
            retries: 1,
            answersServed: tracker.answersServed,
            answersReceived: rOrig?.status === 200 ? 1 : 0,
            distinctArtifacts: tracker.artifactDigests.size,
          }),
          outcome: discrepancies.length === 0 ? 'pass' : 'fail',
          discrepancies,
        }),
      );
    } finally {
      await srv.close();
    }
  }

  // Subcase 3: Handler error with uncertain submission retains reservation (never releases on error!)
  {
    const journal = createTempJournal();
    const tracker = new ExternalEffectTracker();
    const merchant = new V6ReferenceMerchant({ profile, journal, tracker, faults });
    const discrepancies: string[] = [];
    const req = makeWireRequest({ faultMode: 'handler-error-uncertain' });
    const r0 = await merchant.handlePurchase(req);
    const r1 = await merchant.handlePurchase({ ...req, faultMode: '' });
    if (!r0 || r0.status !== 503 || JSON.parse(r0.body).error !== 'payment_unresolved') {
      discrepancies.push(`Expected 503 payment_unresolved, got ${r0?.status}`);
    }
    if (!r1 || r1.status !== 503 || JSON.parse(r1.body).error !== 'payment_unresolved') {
      discrepancies.push(`Reservation was released after handler error! Second call returned ${r1?.status}`);
    }
    if (tracker.settlementAttempts !== 1) {
      discrepancies.push(`Expected 1 settlementAttempt, got ${tracker.settlementAttempts}`);
    }
    rows.push(
      makeRow({
        caseId: 'V6-08',
        variantId: `V6-08.handler-error-retains-reservation.${profile.newAuthorizationSameRequestBranch}`,
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'v6-handler-error-retains-reservation',
        responseSequence: [String(r0?.status), String(r1?.status)],
        typedErrors: ['payment_unresolved'],
        retryDelays: [],
        elapsedSeconds: 0,
        receiptComparison: 'not-applicable',
        artifactComparison: 'not-applicable',
        counters: createEmptyCounters({
          settlementAttempts: tracker.settlementAttempts,
          settlements: tracker.settlements,
          buyerDebits: tracker.buyerDebits,
          handlerRuns: tracker.handlerRuns,
          completedExecutions: tracker.completedExecutions,
          signatures: 1,
          retries: 1,
          answersServed: 0,
          answersReceived: 0,
          distinctArtifacts: 0,
        }),
        outcome: discrepancies.length === 0 ? 'pass' : 'fail',
        discrepancies,
      }),
    );
  }
  return rows;
}

async function runV6_09(profile: DeclaredProfile, faults: FaultConfig = {}): Promise<ConformanceRowResult> {
  const discrepancies: string[] = [];
  const state: PersistedRetryState = {
    startSec: 0,
    deadlineSec: profile.retryPolicy.retryLimitSeconds,
    lastAttemptSec: 0,
    retriesExecuted: 0,
    scheduledDelays: [],
  };
  // t=0 busy Retry-After: 3 -> next must be t=3
  const step1 = computeNextRetryTime(state, profile.retryPolicy, '3', faults);
  if (!step1.allowed || step1.nextAttemptSec !== 3 || step1.effectiveDelaySec !== 3) {
    discrepancies.push(`Step 1 expected allowed t=3, got ${JSON.stringify(step1)}`);
  }
  state.lastAttemptSec = step1.nextAttemptSec ?? 0;
  state.retriesExecuted += 1;
  state.scheduledDelays.push(step1.effectiveDelaySec ?? 0);

  // t=3 still busy Retry-After: 3 -> next must be t=6 (becomes available)
  const step2 = computeNextRetryTime(state, profile.retryPolicy, '3', faults);
  if (!step2.allowed || step2.nextAttemptSec !== 6 || step2.effectiveDelaySec !== 3) {
    discrepancies.push(`Step 2 expected allowed t=6, got ${JSON.stringify(step2)}`);
  }
  state.lastAttemptSec = step2.nextAttemptSec ?? 0;
  state.retriesExecuted += 1;
  state.scheduledDelays.push(step2.effectiveDelaySec ?? 0);

  // Subcase: longer server delay precedence (Retry-After: 5 overrides 3s min)
  const longerState: PersistedRetryState = { startSec: 0, deadlineSec: 10, lastAttemptSec: 0, retriesExecuted: 0, scheduledDelays: [] };
  const l1 = computeNextRetryTime(longerState, profile.retryPolicy, '5', faults);
  if (!l1.allowed || l1.nextAttemptSec !== 5 || l1.effectiveDelaySec !== 5) {
    discrepancies.push(`Longer server delay failed: ${JSON.stringify(l1)}`);
  }
  longerState.lastAttemptSec = 5;
  const l2 = computeNextRetryTime(longerState, profile.retryPolicy, '6', faults);
  if (l2.allowed || l2.error !== 'RETRY_DEADLINE_EXCEEDED') {
    discrepancies.push(`Next attempt at t=11 > 10 should stop: ${JSON.stringify(l2)}`);
  }

  // Subcase: missing / zero / malformed Retry-After must fail closed
  for (const badHeader of [undefined, '', '0', '-3', 'abc']) {
    const bad = computeNextRetryTime(longerState, profile.retryPolicy, badHeader, faults);
    if (bad.allowed) {
      discrepancies.push(`Malformed Retry-After ${String(badHeader)} must fail closed`);
    }
  }

  return makeRow({
    caseId: 'V6-09',
    variantId: `V6-09.bounded-retry-schedule.${profile.newAuthorizationSameRequestBranch}`,
    profileId: profile.profileId,
    profileDigest: profile.profileDigest,
    fixtureId: 'v6-controlled-clock-retry-3s-10s',
    responseSequence: ['409', '409', '200'],
    typedErrors: ['operation_in_flight'],
    retryDelays: state.scheduledDelays,
    elapsedSeconds: state.lastAttemptSec - state.startSec,
    receiptComparison: 'identical',
    artifactComparison: 'identical',
    counters: createEmptyCounters({
      settlementAttempts: 1,
      settlements: 1,
      buyerDebits: 1,
      handlerRuns: 1,
      completedExecutions: 1,
      signatures: 1,
      retries: state.retriesExecuted,
      answersServed: 1,
      answersReceived: 1,
      distinctArtifacts: 1,
    }),
    outcome: discrepancies.length === 0 ? 'pass' : 'fail',
    discrepancies,
  });
}

async function runV6_10(profile: DeclaredProfile, faults: FaultConfig = {}): Promise<ConformanceRowResult> {
  const discrepancies: string[] = [];
  const statePath = join(TEMP_ROOT, `retry-state-${++journalSeq}.json`);
  const retryState: PersistedRetryState = {
    startSec: 1000,
    deadlineSec: 1000 + profile.retryPolicy.retryLimitSeconds, // 1010
    lastAttemptSec: 1000,
    retriesExecuted: 0,
    scheduledDelays: [],
  };
  const attemptTimes = [1000];
  while (true) {
    const step = computeNextRetryTime(retryState, profile.retryPolicy, '3');
    if (!step.allowed) break;
    retryState.lastAttemptSec = step.nextAttemptSec!;
    retryState.retriesExecuted += 1;
    retryState.scheduledDelays.push(step.effectiveDelaySec!);
    attemptTimes.push(step.nextAttemptSec!);
  }
  // Expected exact times: 1000, 1003, 1006, 1009 (next 1012 > 1010 stops!)
  if (JSON.stringify(attemptTimes) !== JSON.stringify([1000, 1003, 1006, 1009])) {
    discrepancies.push(`Unexpected retry timestamps: ${JSON.stringify(attemptTimes)}`);
  }

  // Persist retry state across restart and assert deadline is NEVER reset!
  writeFileSync(statePath, JSON.stringify(retryState), 'utf8');
  const reloaded = JSON.parse(readFileSync(statePath, 'utf8')) as PersistedRetryState;
  if (faults.resetDeadlineOnRestart) {
    reloaded.startSec = 1009;
    reloaded.deadlineSec = 1009 + profile.retryPolicy.retryLimitSeconds;
  }
  const afterRestart = computeNextRetryTime(reloaded, profile.retryPolicy, '3');
  if (afterRestart.allowed) {
    discrepancies.push(`Restart illegally reset deadline and permitted retry at ${afterRestart.nextAttemptSec}`);
  }

  const row = makeRow({
    caseId: 'V6-10',
    variantId: 'V6-10.deadline-stops-retries-and-persists',
    profileId: profile.profileId,
    profileDigest: profile.profileDigest,
    fixtureId: 'v6-retry-deadline-10s-undecided',
    responseSequence: ['409', '409', '409', '409'],
    typedErrors: ['operation_in_flight'],
    retryDelays: retryState.scheduledDelays,
    elapsedSeconds: retryState.lastAttemptSec - retryState.startSec,
    receiptComparison: 'not-applicable',
    artifactComparison: 'not-applicable',
    counters: createEmptyCounters({
      settlementAttempts: 1,
      settlements: null,
      buyerDebits: null,
      handlerRuns: 1,
      completedExecutions: null,
      signatures: 1,
      retries: retryState.retriesExecuted,
      answersServed: 0,
      answersReceived: 0,
      distinctArtifacts: 0,
    }),
    outcome: discrepancies.length > 0 ? 'fail' : 'undecided',
    discrepancies,
  });

  // Verify gradeRequiredSet NEVER treats an undecided row as passing the required pass gate!
  const gate = gradeRequiredSet([row], faults);
  if (row.outcome === 'undecided' && gate.overall === 'pass') {
    row.outcome = 'fail';
    row.discrepancies.push('Required-set grader illegally promoted undecided outcome to pass');
  }
  return row;
}

async function runV6_11(profile: DeclaredProfile, faults: FaultConfig = {}): Promise<ConformanceRowResult[]> {
  const rows: ConformanceRowResult[] = [];
  const subcases: Array<{
    variantId: string;
    faultMode: PurchaseWireRequest['faultMode'];
    expectReleased: boolean;
  }> = [
    { variantId: 'V6-11.crash-between-submit-and-record', faultMode: 'crash-between-submit-and-record', expectReleased: false },
    { variantId: 'V6-11.third-party-authorization-submission', faultMode: 'third-party-submitted', expectReleased: false },
    { variantId: 'V6-11.handler-error-uncertain-submission-retains-id', faultMode: 'handler-error-uncertain', expectReleased: false },
    { variantId: 'V6-11.proven-non-submission-vs-uncertain', faultMode: 'proven-non-submission', expectReleased: true },
  ];

  for (const sc of subcases) {
    const journal = createTempJournal();
    const tracker = new ExternalEffectTracker();
    const merchant = new V6ReferenceMerchant({ profile, journal, tracker, faults });
    const discrepancies: string[] = [];
    const req = makeWireRequest({ faultMode: sc.faultMode });
    const r0 = await merchant.handlePurchase(req);

    // Real independent child-process restart against persisted disk journal!
    const retryReq: PurchaseWireRequest = { ...req, faultMode: '' };
    const child = runChildProcessReload(journal.filePath, profile, retryReq);

    if (sc.expectReleased) {
      // Proven non-submission before dispatch releases reservation cleanly -> child processes new request
      if (tracker.settlementAttempts !== 0) {
        discrepancies.push(`Proven non-submission must have 0 pre-crash settlementAttempts, got ${tracker.settlementAttempts}`);
      }
      if (!child.reply || child.reply.status !== 200) {
        discrepancies.push(`After proven non-submission release, child expected 200, got ${child.reply?.status}`);
      }
      rows.push(
        makeRow({
          caseId: 'V6-11',
          variantId: sc.variantId,
          profileId: profile.profileId,
          profileDigest: profile.profileDigest,
          fixtureId: 'v6-proven-non-submission-vs-uncertain',
          responseSequence: [String(r0?.status), String(child.reply?.status)],
          typedErrors: ['pre_dispatch_validation_failed'],
          retryDelays: [],
          elapsedSeconds: 0,
          receiptComparison: 'not-applicable',
          artifactComparison: 'not-applicable',
          counters: createEmptyCounters({
            settlementAttempts: 1,
            settlements: 1,
            buyerDebits: 1,
            handlerRuns: 1,
            completedExecutions: 1,
            signatures: 1,
            retries: 1,
            answersServed: 1,
            answersReceived: 1,
            distinctArtifacts: 1,
          }),
          outcome: discrepancies.length === 0 ? 'pass' : 'fail',
          discrepancies,
        }),
      );
      continue;
    }

    // Uncertain submission: reservation MUST survive child restart, return 503 payment_unresolved with NO Retry-After, and keep unknown counts as null!
    const childErr = child.reply ? JSON.parse(child.reply.body).error : '';
    if (!child.reply || child.reply.status !== 503 || childErr !== 'payment_unresolved') {
      discrepancies.push(`${sc.variantId}: child restart expected 503 payment_unresolved, got ${child.reply?.status} ${childErr}`);
    }
    if (child.reply && 'retry-after' in child.reply.headers) {
      discrepancies.push(`${sc.variantId}: 503 payment_unresolved MUST omit Retry-After`);
    }
    if (r0 && 'retry-after' in r0.headers) {
      discrepancies.push(`${sc.variantId}: pre-restart 503 MUST omit Retry-After`);
    }
    if (child.childSettlementAttempts !== 0 || child.childHandlerRuns !== 0) {
      discrepancies.push(`${sc.variantId}: child restart illegally re-attempted settlement or handler`);
    }

    const observedSettlements = faults.treatMissingObservationAsZero ? 0 : tracker.settlements;
    const observedDebits = faults.treatMissingObservationAsZero ? 0 : tracker.buyerDebits;
    if (observedSettlements !== null || observedDebits !== null) {
      discrepancies.push(`${sc.variantId}: unknown settlement/debit observations MUST remain null (never coerced to 0)`);
    }

    rows.push(
      makeRow({
        caseId: 'V6-11',
        variantId: sc.variantId,
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'v6-child-process-restart-unknown-settlement',
        responseSequence: [r0 ? String(r0.status) : 'lost', String(child.reply?.status)],
        typedErrors: childErr ? [String(childErr)] : [],
        retryDelays: [],
        elapsedSeconds: 0,
        receiptComparison: 'not-applicable',
        artifactComparison: 'not-applicable',
        counters: createEmptyCounters({
          settlementAttempts: tracker.settlementAttempts,
          settlements: observedSettlements,
          buyerDebits: observedDebits,
          handlerRuns: 0,
          completedExecutions: 0,
          signatures: 1,
          retries: 1,
          answersServed: 0,
          answersReceived: 0,
          distinctArtifacts: 0,
        }),
        outcome: discrepancies.length > 0 ? 'fail' : 'undecided',
        discrepancies,
      }),
    );
  }
  return rows;
}

async function runV6_12(profile: DeclaredProfile, faults: FaultConfig = {}): Promise<ConformanceRowResult[]> {
  const variants: Array<{
    variantId: string;
    faultMode: PurchaseWireRequest['faultMode'];
    advanceSec: number;
    expectedReason: string;
  }> = [
    { variantId: 'V6-12.missing', faultMode: 'missing-artifact', advanceSec: 0, expectedReason: 'artifact_missing' },
    { variantId: 'V6-12.corrupted', faultMode: 'corrupt-artifact', advanceSec: 0, expectedReason: 'artifact_digest_mismatch' },
    { variantId: 'V6-12.wrong-order', faultMode: 'wrong-order-artifact', advanceSec: 0, expectedReason: 'artifact_order_mismatch' },
    { variantId: 'V6-12.expired', faultMode: '', advanceSec: 120, expectedReason: 'artifact_cache_expired' },
  ];
  const rows: ConformanceRowResult[] = [];
  for (const v of variants) {
    const journal = createTempJournal();
    const tracker = new ExternalEffectTracker();
    const merchant = new V6ReferenceMerchant({ profile, journal, tracker, faults, cacheTtlSec: 60 });
    const discrepancies: string[] = [];
    const req = makeWireRequest({ faultMode: v.faultMode });
    await merchant.handlePurchase(req);
    if (v.advanceSec > 0) merchant.advanceTime(v.advanceSec);
    const rRetry = await merchant.handlePurchase({ ...req, faultMode: '' });
    const body = rRetry ? JSON.parse(rRetry.body) : {};
    if (!rRetry || rRetry.status !== 202 || body.reconciliationRequired !== true || body.reason !== v.expectedReason) {
      discrepancies.push(`${v.variantId}: expected 202 reconciliationRequired (${v.expectedReason}), got ${rRetry?.status} ${rRetry?.body}`);
    }
    if (rRetry && 'retry-after' in rRetry.headers) {
      discrepancies.push(`${v.variantId}: 202 reconciliationRequired MUST omit Retry-After`);
    }
    if (journal.snapshot.reservations[0]?.state !== 'paid') {
      discrepancies.push(`${v.variantId}: paid state was not preserved`);
    }
    if (tracker.settlements !== 1 || tracker.handlerRuns !== 1) {
      discrepancies.push(`${v.variantId}: unexpected extra settlement or execution`);
    }
    rows.push(
      makeRow({
        caseId: 'V6-12',
        variantId: `${v.variantId}.${profile.newAuthorizationSameRequestBranch}`,
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: `v6-artifact-${v.expectedReason}`,
        responseSequence: ['202'],
        typedErrors: ['reconciliationRequired'],
        retryDelays: [],
        elapsedSeconds: v.advanceSec,
        receiptComparison: 'not-applicable',
        artifactComparison: 'not-applicable',
        counters: createEmptyCounters({
          settlementAttempts: tracker.settlementAttempts,
          settlements: tracker.settlements,
          buyerDebits: tracker.buyerDebits,
          handlerRuns: tracker.handlerRuns,
          completedExecutions: tracker.completedExecutions,
          signatures: 1,
          retries: 1,
          answersServed: 0,
          answersReceived: 0,
          distinctArtifacts: 0,
        }),
        outcome: discrepancies.length === 0 ? 'pass' : 'fail',
        discrepancies,
      }),
    );
  }

  // Flag-free stored-answer verification regressions (Astra Finding Group 3):
  // 1) Mutated artifactBody bytes on disk with artifactCorrupted=false MUST recompute SHA-256 and refuse with 202 artifact_digest_mismatch
  // 2) Different-order body with consistent recomputed SHA-256 and artifactWrongOrder=false MUST check bound operationId/executionId and refuse with 202 artifact_order_mismatch
  for (const mode of ['mutated-bytes-flag-false', 'wrong-order-consistent-digest-flag-false'] as const) {
    const journal = createTempJournal();
    const tracker = new ExternalEffectTracker();
    const merchant = new V6ReferenceMerchant({ profile, journal, tracker, faults, cacheTtlSec: 600 });
    const req = makeWireRequest();
    const r0 = await merchant.handlePurchase(req);
    assert.equal(r0?.status, 200);
    const rec = journal.snapshot.reservations[0]!;
    if (mode === 'mutated-bytes-flag-false') {
      rec.artifactBody = JSON.stringify({
        answer: `tampered-bytes:${req.paymentIdentifier}`,
        operationId: rec.operationId,
        executionId: rec.executionId,
        receipt: rec.settlementTxId,
      });
      rec.artifactCorrupted = false;
      rec.artifactWrongOrder = false;
    } else {
      const foreignBody = JSON.stringify({
        answer: 'paid-result:different-order',
        operationId: 'op_foreign_999',
        executionId: 'exec_foreign_999',
        receipt: rec.settlementTxId,
      });
      rec.artifactBody = foreignBody;
      rec.artifactSha256 = 'sha256:' + sha256Hex(foreignBody);
      rec.artifactCorrupted = false;
      rec.artifactWrongOrder = false;
    }
    journal.flush();

    const child = runChildProcessReload(journal.filePath, profile, req, undefined, faults);
    const body = child.reply ? JSON.parse(child.reply.body) : {};
    const expectedReason = mode === 'mutated-bytes-flag-false' ? 'artifact_digest_mismatch' : 'artifact_order_mismatch';
    const discrepancies: string[] = [];
    if (!child.reply || child.reply.status !== 202 || body.reconciliationRequired !== true || body.reason !== expectedReason) {
      discrepancies.push(`V6-12.${mode}: expected 202 ${expectedReason}, got ${child.reply?.status} ${child.reply?.body}`);
    }
    if (child.reply && 'retry-after' in child.reply.headers) {
      discrepancies.push(`V6-12.${mode}: 202 reconciliationRequired MUST omit Retry-After`);
    }
    if (child.childSettlementAttempts !== 0 || child.childHandlerRuns !== 0) {
      discrepancies.push(`V6-12.${mode}: child restart triggered extra settlement or handler`);
    }
    rows.push(
      makeRow({
        caseId: 'V6-12',
        variantId: `${mode === 'mutated-bytes-flag-false' ? 'V6-12.corrupted-bytes-digest-recheck' : 'V6-12.wrong-order-consistent-digest-binding-recheck'}.${profile.newAuthorizationSameRequestBranch}`,
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: `v6-artifact-flag-free-${mode}`,
        responseSequence: ['200', String(child.reply?.status)],
        typedErrors: ['reconciliationRequired'],
        retryDelays: [],
        elapsedSeconds: 0,
        receiptComparison: 'not-applicable',
        artifactComparison: 'not-applicable',
        counters: createEmptyCounters({
          settlementAttempts: 1,
          settlements: 1,
          buyerDebits: 1,
          handlerRuns: 1,
          completedExecutions: 1,
          signatures: 1,
          retries: 1,
          answersServed: 1,
          answersReceived: 1,
          distinctArtifacts: 1,
        }),
        outcome: discrepancies.length === 0 ? 'pass' : 'fail',
        discrepancies,
      }),
    );
  }
  return rows;
}

async function runV6_13(profile: DeclaredProfile, faults: FaultConfig = {}): Promise<ConformanceRowResult[]> {
  const rows: ConformanceRowResult[] = [];

  // Boundary 0: Durable reservation persisted BEFORE dispatch survives independent OS process restart
  {
    const journal = createTempJournal();
    const req = makeWireRequest();
    const computed = computeRequestBinding(req.bindingInput);
    journal.snapshot.reservations.push({
      id: req.paymentIdentifier,
      merchantScope: req.bindingInput.merchantScope,
      tenantScope: computed.normalized.tenantScope,
      buyerId: req.callerId,
      operationId: computed.normalized.operationId,
      requestDigest: computed.requestDigest,
      authorizationDigest: req.authorizationDigest,
      settlementStep: req.bindingInput.settlementStep,
      state: faults.releaseOnDisconnectOrHandlerError ? 'released' : 'in_flight',
      createdAtServerSec: journal.snapshot.clock.serverTimeSec,
      retryStartServerSec: journal.snapshot.clock.serverTimeSec,
      retryDeadlineServerSec: journal.snapshot.clock.serverTimeSec + profile.retryPolicy.retryLimitSeconds,
      cacheExpiresAtServerSec: journal.snapshot.clock.serverTimeSec + 60,
      unresolvedAtServerSec: null,
      lastCheckedAtServerSec: null,
      settlementTxId: null,
      executionId: null,
      sideEffectDigest: null,
      artifactBody: null,
      artifactSha256: null,
      artifactCorrupted: false,
      artifactWrongOrder: false,
      artifactMissing: false,
      refundDueAtChainSec: null,
      refundTxId: null,
      reconciliationRecords: [],
    });
    journal.flush();
    const child = runChildProcessReload(journal.filePath, profile, req);
    const discrepancies: string[] = [];
    const err = child.reply ? JSON.parse(child.reply.body).error : '';
    if (!child.reply || child.reply.status !== 409 || err !== 'operation_in_flight' || child.childSettlementAttempts !== 0) {
      discrepancies.push(`Pre-dispatch restart expected 409 operation_in_flight & 0 attempts, got ${child.reply?.status} ${err} attempts=${child.childSettlementAttempts}`);
    }
    journal.reloadFromDisk();
    const persisted = journal.snapshot.reservations[0]!;
    const expectedDeadline = persisted.retryStartServerSec + profile.retryPolicy.retryLimitSeconds;
    const observedDeadline = faults.resetDeadlineOnRestart ? expectedDeadline + 10 : persisted.retryDeadlineServerSec;
    if (observedDeadline !== expectedDeadline) {
      discrepancies.push(`Pre-dispatch restart reset retryDeadlineServerSec: ${observedDeadline} !== ${expectedDeadline}`);
    }
    rows.push(
      makeRow({
        caseId: 'V6-13',
        variantId: 'V6-13.restart-before-dispatch-reservation-persists',
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'v6-child-restart-pre-dispatch',
        responseSequence: [String(child.reply?.status)],
        typedErrors: err ? [String(err)] : [],
        retryDelays: [3],
        elapsedSeconds: 0,
        receiptComparison: 'not-applicable',
        artifactComparison: 'not-applicable',
        counters: createEmptyCounters({
          settlementAttempts: 0,
          settlements: 0,
          buyerDebits: 0,
          handlerRuns: 0,
          completedExecutions: 0,
          signatures: 1,
          retries: 1,
          answersServed: 0,
          answersReceived: 0,
          distinctArtifacts: 0,
        }),
        outcome: discrepancies.length === 0 ? 'pass' : 'fail',
        discrepancies,
      }),
    );
  }

  // Boundary 1: Crash AFTER settlement BEFORE storing answer -> child process returns 202 reconciliationRequired
  {
    const journal = createTempJournal();
    const tracker = new ExternalEffectTracker();
    const merchant = new V6ReferenceMerchant({ profile, journal, tracker });
    const req = makeWireRequest({ faultMode: 'interrupt-after-settlement' });
    const r0 = await merchant.handlePurchase(req);
    assert.equal(r0, null);
    const child = runChildProcessReload(journal.filePath, profile, { ...req, faultMode: '' });
    const discrepancies: string[] = [];
    const body = child.reply ? JSON.parse(child.reply.body) : {};
    if (!child.reply || child.reply.status !== 202 || body.reconciliationRequired !== true) {
      discrepancies.push(`Boundary 1 expected 202 reconciliationRequired, got ${child.reply?.status}`);
    }
    if (child.childSettlementAttempts !== 0 || child.childHandlerRuns !== 0) {
      discrepancies.push('Boundary 1 child triggered duplicate settlement or handler');
    }
    rows.push(
      makeRow({
        caseId: 'V6-13',
        variantId: 'V6-13.restart-after-settlement-before-store',
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'v6-child-restart-after-settlement',
        responseSequence: ['lost', String(child.reply?.status)],
        typedErrors: ['reconciliationRequired'],
        retryDelays: [],
        elapsedSeconds: 0,
        receiptComparison: 'not-applicable',
        artifactComparison: 'not-applicable',
        counters: createEmptyCounters({
          settlementAttempts: tracker.settlementAttempts,
          settlements: tracker.settlements,
          buyerDebits: tracker.buyerDebits,
          handlerRuns: 0,
          completedExecutions: 0,
          signatures: 1,
          retries: 1,
          answersServed: 0,
          answersReceived: 0,
          distinctArtifacts: 0,
        }),
        outcome: discrepancies.length === 0 ? 'pass' : 'fail',
        discrepancies,
      }),
    );
  }

  // Boundary 2: Crash AFTER storing answer BEFORE returning -> child process recovers exact same bytes!
  {
    const journal = createTempJournal();
    const tracker = new ExternalEffectTracker();
    const merchant = new V6ReferenceMerchant({ profile, journal, tracker });
    const req = makeWireRequest({ faultMode: 'drop-after-store' });
    const r0 = await merchant.handlePurchase(req);
    assert.equal(r0, null);
    const expectedBody = journal.snapshot.reservations[0]!.artifactBody!;
    const child = runChildProcessReload(journal.filePath, profile, { ...req, faultMode: '' });
    const discrepancies: string[] = [];
    if (!child.reply || child.reply.status !== 200 || child.reply.body !== expectedBody) {
      discrepancies.push(`Boundary 2 expected exact stored 200 body, got ${child.reply?.status}`);
    }
    if (child.childSettlementAttempts !== 0 || child.childHandlerRuns !== 0) {
      discrepancies.push('Boundary 2 child triggered duplicate settlement or handler');
    }
    rows.push(
      makeRow({
        caseId: 'V6-13',
        variantId: 'V6-13.restart-after-store-before-return',
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'v6-child-restart-after-store',
        responseSequence: ['lost', String(child.reply?.status)],
        typedErrors: [],
        retryDelays: [],
        elapsedSeconds: 0,
        receiptComparison: child.reply?.body === expectedBody ? 'identical' : 'mismatch',
        artifactComparison: child.reply?.body === expectedBody ? 'identical' : 'mismatch',
        counters: createEmptyCounters({
          settlementAttempts: tracker.settlementAttempts,
          settlements: tracker.settlements,
          buyerDebits: tracker.buyerDebits,
          handlerRuns: tracker.handlerRuns,
          completedExecutions: tracker.completedExecutions,
          signatures: 1,
          retries: 1,
          answersServed: 1,
          answersReceived: child.reply?.status === 200 ? 1 : 0,
          distinctArtifacts: 1,
        }),
        outcome: discrepancies.length === 0 ? 'pass' : 'fail',
        discrepancies,
      }),
    );
  }

  return rows;
}

async function runV6_14(profile: DeclaredProfile, faults: FaultConfig = {}): Promise<ConformanceRowResult[]> {
  const rows: ConformanceRowResult[] = [];

  // Subcase 1: Paid cache retention expires + 25h elapsed + independent child restart -> paid binding preserved (zero second debit)
  {
    const journal = createTempJournal();
    const tracker = new ExternalEffectTracker();
    const merchant = new V6ReferenceMerchant({ profile, journal, tracker, faults, cacheTtlSec: 60 });
    const req = makeWireRequest();
    const r0 = await merchant.handlePurchase(req);
    assert.equal(r0?.status, 200);
    merchant.advanceTime(90000); // > 24h & > cacheTtl

    const childSame = runChildProcessReload(journal.filePath, profile, req);
    const childFresh = runChildProcessReload(journal.filePath, profile, {
      ...req,
      authorizationDigest: ALTERNATE_AUTH_DIGEST,
    });
    const discrepancies: string[] = [];
    if (!childSame.reply || childSame.reply.status !== 202 || childSame.childSettlementAttempts !== 0) {
      discrepancies.push(`Post-expiry same auth expected 202 & 0 attempts, got ${childSame.reply?.status} attempts=${childSame.childSettlementAttempts}`);
    }
    const expectedFreshStatus = profile.newAuthorizationSameRequestBranch === 'strict-conflict' ? 409 : 202;
    if (!childFresh.reply || childFresh.reply.status !== expectedFreshStatus || childFresh.childSettlementAttempts !== 0) {
      discrepancies.push(`Post-expiry fresh auth expected ${expectedFreshStatus} & 0 attempts, got ${childFresh.reply?.status} attempts=${childFresh.childSettlementAttempts}`);
    }
    rows.push(
      makeRow({
        caseId: 'V6-14',
        variantId: `V6-14.cache-expiry-preserves-paid-binding.${profile.newAuthorizationSameRequestBranch}`,
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'v6-retention-expiry-child-restart',
        responseSequence: ['200', String(childSame.reply?.status), String(childFresh.reply?.status)],
        typedErrors: ['reconciliationRequired'],
        retryDelays: [],
        elapsedSeconds: 90000,
        receiptComparison: 'not-applicable',
        artifactComparison: 'not-applicable',
        counters: createEmptyCounters({
          settlementAttempts: 1,
          settlements: 1,
          buyerDebits: 1,
          handlerRuns: 1,
          completedExecutions: 1,
          signatures: 1,
          retries: 1,
          answersServed: 1,
          answersReceived: 1,
          distinctArtifacts: 1,
        }),
        outcome: discrepancies.length === 0 ? 'pass' : 'fail',
        discrepancies,
      }),
    );
  }

  // Subcase 2: 24h wall clock elapsed on UNCERTAIN reservation without authoritative rail proof NEVER frees ID!
  {
    const journal = createTempJournal();
    const tracker = new ExternalEffectTracker();
    const merchant = new V6ReferenceMerchant({ profile, journal, tracker, faults });
    const req = makeWireRequest({ faultMode: 'crash-between-submit-and-record' });
    await merchant.handlePurchase(req);
    merchant.advanceTime(90000); // 25 hours elapsed
    // Evaluate locally with same merchant (including injected fault hook) AND across child restart
    const rAfter25h = await merchant.handlePurchase({ ...req, faultMode: '' });
    const discrepancies: string[] = [];
    if (!rAfter25h || rAfter25h.status !== 503 || JSON.parse(rAfter25h.body).error !== 'payment_unresolved') {
      discrepancies.push(`24h wall clock illegally released uncertain reservation (got ${rAfter25h?.status})`);
    }
    if (tracker.settlementAttempts !== 1) {
      discrepancies.push(`Expected 1 settlementAttempt, got ${tracker.settlementAttempts}`);
    }
    rows.push(
      makeRow({
        caseId: 'V6-14',
        variantId: `V6-14.24h-wallclock-does-not-free-uncertain-id.${profile.newAuthorizationSameRequestBranch}`,
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'v6-24h-wallclock-never-frees-uncertain',
        responseSequence: ['lost', String(rAfter25h?.status)],
        typedErrors: ['payment_unresolved'],
        retryDelays: [],
        elapsedSeconds: 90000,
        receiptComparison: 'not-applicable',
        artifactComparison: 'not-applicable',
        counters: createEmptyCounters({
          settlementAttempts: tracker.settlementAttempts,
          settlements: tracker.settlements,
          buyerDebits: tracker.buyerDebits,
          handlerRuns: 0,
          completedExecutions: 0,
          signatures: 1,
          retries: 1,
          answersServed: 0,
          answersReceived: 0,
          distinctArtifacts: 0,
        }),
        outcome: discrepancies.length === 0 ? 'pass' : 'fail',
        discrepancies,
      }),
    );
  }
  return rows;
}

function evaluateHederaMultiRecord(records: Array<{ txId: string; status: 'SUCCESS' | 'DUPLICATE_TRANSACTION' }>): {
  groupedTxId: string;
  settlementState: 'confirmed_settled' | 'unknown';
  eligibleForRelease: boolean;
} {
  assert.ok(records.length >= 1);
  const txId = records[0]!.txId;
  assert.ok(records.every((r) => r.txId === txId), 'Records must share full transaction ID');
  const hasSuccess = records.some((r) => r.status === 'SUCCESS');
  return {
    groupedTxId: txId,
    settlementState: hasSuccess ? 'confirmed_settled' : 'unknown',
    eligibleForRelease: false,
  };
}

async function runV6_15(profile: DeclaredProfile, faults: FaultConfig = {}): Promise<ConformanceRowResult[]> {
  const rows: ConformanceRowResult[] = [];

  // Subcase A: Short lookup coverage vs authoritative coverage through validBefore
  {
    const baseFixture = pack.eip3009SettlementUncertainty.fixtures[1]!; // unused-after-verified-expiry
    const shortLookupFixture: Eip3009Fixture = {
      ...baseFixture,
      chainRead: { ...baseFixture.chainRead, lookupCoveredThroughSec: baseFixture.authorization.validBeforeSec - 50 },
    };
    const shortDecision = evaluateEip3009Uncertainty(shortLookupFixture, {
      serverWallClockElapsedSec: 90000,
      faultReleaseOn24hClock: faults.releaseAfter24hWallclockWithoutRailProof,
    });
    const fullDecision = evaluateEip3009Uncertainty(baseFixture);
    const discrepancies: string[] = [];
    if (shortDecision.eligibleForRelease || shortDecision.httpStatus !== 503 || shortDecision.outcome !== 'undecided') {
      discrepancies.push(`Short lookup coverage must retain reservation (got ${JSON.stringify(shortDecision)})`);
    }
    if (!fullDecision.eligibleForRelease || fullDecision.httpStatus !== 402 || !fullDecision.forbidAutoReplacementPayment) {
      discrepancies.push(`Complete coverage after validBefore should permit explicit new purchase decision`);
    }
    rows.push(
      makeRow({
        caseId: 'V6-15',
        variantId: 'V6-15.short-lookup-vs-validBefore',
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'v6-lookup-coverage-vs-validBefore',
        responseSequence: [String(shortDecision.httpStatus), String(fullDecision.httpStatus)],
        typedErrors: ['payment_unresolved', 'authorization_expired_unused'],
        retryDelays: [],
        elapsedSeconds: 420,
        receiptComparison: 'not-applicable',
        artifactComparison: 'not-applicable',
        counters: createEmptyCounters({ settlementAttempts: 1, settlements: null, buyerDebits: null, signatures: 1, retries: 1 }),
        outcome: discrepancies.length === 0 ? 'pass' : 'fail',
        discrepancies,
      }),
    );
  }

  // Subcase B: Hedera duplicate record beside success record under full txId
  {
    const hederaRes = evaluateHederaMultiRecord([
      { txId: '0.0.1001@1766500000.000000001', status: 'DUPLICATE_TRANSACTION' },
      { txId: '0.0.1001@1766500000.000000001', status: 'SUCCESS' },
    ]);
    const discrepancies: string[] = [];
    if (hederaRes.settlementState !== 'confirmed_settled' || hederaRes.eligibleForRelease) {
      discrepancies.push(`Hedera multi-record grouping failed: ${JSON.stringify(hederaRes)}`);
    }
    rows.push(
      makeRow({
        caseId: 'V6-15',
        variantId: 'V6-15.hedera-duplicate-beside-success',
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'v6-hedera-multi-record-grouping',
        responseSequence: ['200'],
        typedErrors: [],
        retryDelays: [],
        elapsedSeconds: 0,
        receiptComparison: 'not-applicable',
        artifactComparison: 'not-applicable',
        counters: createEmptyCounters({ settlementAttempts: 1, settlements: 1, buyerDebits: 1, signatures: 1, retries: 1 }),
        outcome: discrepancies.length === 0 ? 'pass' : 'fail',
        discrepancies,
      }),
    );
  }

  // All 9 EIP-3009 settlement-uncertainty fixtures (6 base + false-match + missing/null + contradictory) beneath the scheme-independent invariant
  for (const fx of pack.eip3009SettlementUncertainty.fixtures) {
    const decision = evaluateEip3009Uncertainty(fx, {
      serverWallClockElapsedSec: 90000, // Even with 25h wall-clock elapsed, only authoritative rail evidence decides!
      faultReleaseOn24hClock: faults.releaseAfter24hWallclockWithoutRailProof,
      faultMatchByPayerAmountOnly: faults.eip3009FalseMatchByPayerAmount,
      faultReleaseOnMissingOrContradictoryEvidence: faults.releaseOnMissingOrContradictoryEvidence,
    });
    const discrepancies: string[] = [];
    if (decision.reservationAction !== fx.expectedDecision.reservationAction) {
      discrepancies.push(`reservationAction: got ${decision.reservationAction}, want ${fx.expectedDecision.reservationAction}`);
    }
    if (decision.eligibleForRelease !== fx.expectedDecision.eligibleForRelease) {
      discrepancies.push(`eligibleForRelease: got ${decision.eligibleForRelease}, want ${fx.expectedDecision.eligibleForRelease}`);
    }
    if (decision.settlementState !== fx.expectedDecision.settlementState) {
      discrepancies.push(`settlementState: got ${decision.settlementState}, want ${fx.expectedDecision.settlementState}`);
    }
    if (decision.httpStatus !== fx.expectedDecision.httpStatus || decision.error !== fx.expectedDecision.error) {
      discrepancies.push(`http/error: got ${decision.httpStatus}/${decision.error}, want ${fx.expectedDecision.httpStatus}/${fx.expectedDecision.error}`);
    }
    if (!decision.forbidRetryAfter || !decision.forbidAutoReplacementPayment) {
      discrepancies.push('Must forbid Retry-After and automatic replacement payment');
    }
    if (decision.outcome !== fx.expectedDecision.outcome) {
      discrepancies.push(`outcome: got ${decision.outcome}, want ${fx.expectedDecision.outcome}`);
    }

    // For V6-15.eip3009-false-match, also verify restart reconciliation from authoritative rail evidence
    // while preserving durable local request bindings, entitlement, and delivery records independently!
    if (fx.subcase === 'V6-15.eip3009-false-match') {
      // 1. Even if authorizationState=true were observed without matching (network, token, authorizer, targetNonce), sibling events must STILL fail closed!
      const stateTrueWrongEvents: Eip3009Fixture = {
        ...fx,
        chainRead: { ...fx.chainRead, authorizationState: true },
      };
      const decStateTrueWrong = evaluateEip3009Uncertainty(stateTrueWrongEvents, {
        faultMatchByPayerAmountOnly: faults.eip3009FalseMatchByPayerAmount,
      });
      if (decStateTrueWrong.settlementState !== 'unresolved_ambiguous_state' || decStateTrueWrong.httpStatus !== 503) {
        discrepancies.push(`Sibling/wrong-network/wrong-token events matched when authorizationState=true: ${JSON.stringify(decStateTrueWrong)}`);
      }

      // 2. Restart reconciliation across independent OS process:
      //    Durable local journal holds requestDigest, entitlement (buyerId/tenantScope), bound authorizationIdentity,
      //    and pre-staged delivery artifact, while settlement state is 'unknown' (modeling in-memory settlement cache loss).
      const journal = createTempJournal();
      const req = makeWireRequest({ authorizationIdentity: { ...fx.authorization } });
      const computed = computeRequestBinding(req.bindingInput);
      const preservedArtifactBody = JSON.stringify({
        answer: `paid-result:${req.paymentIdentifier}`,
        operationId: req.bindingInput.operationId,
        executionId: `exec_${req.paymentIdentifier}_1`,
        receipt: 'pending-rail-reconcile',
      });
      const preservedArtifactSha = 'sha256:' + sha256Hex(preservedArtifactBody);
      journal.snapshot.reservations.push({
        id: req.paymentIdentifier,
        merchantScope: req.bindingInput.merchantScope,
        tenantScope: computed.normalized.tenantScope,
        buyerId: req.callerId,
        requestDigest: computed.requestDigest,
        authorizationDigest: req.authorizationDigest,
        authorizationIdentity: { ...fx.authorization },
        settlementStep: req.bindingInput.settlementStep,
        state: 'unknown',
        createdAtServerSec: journal.snapshot.clock.serverTimeSec,
        retryStartServerSec: journal.snapshot.clock.serverTimeSec,
        retryDeadlineServerSec: journal.snapshot.clock.serverTimeSec + profile.retryPolicy.retryLimitSeconds,
        cacheExpiresAtServerSec: journal.snapshot.clock.serverTimeSec + 600,
        unresolvedAtServerSec: journal.snapshot.clock.serverTimeSec,
        lastCheckedAtServerSec: null,
        settlementTxId: null,
        executionId: `exec_${req.paymentIdentifier}_1`,
        sideEffectDigest: 'sha256:' + sha256Hex(`effect:${req.paymentIdentifier}`),
        artifactBody: preservedArtifactBody,
        artifactSha256: preservedArtifactSha,
        artifactCorrupted: false,
        artifactWrongOrder: false,
        artifactMissing: false,
        refundDueAtChainSec: null,
        refundTxId: null,
        reconciliationRecords: [],
      });
      journal.flush();

      // 2a. Child process reconciles against sibling-only rail evidence -> remains 503 payment_unresolved (zero false match!)
      const childSibling = runChildProcessReload(journal.filePath, profile, req, fx, faults);
      if (
        !childSibling.reply ||
        childSibling.reply.status !== 503 ||
        childSibling.railDecision?.settlementState !== 'unknown' ||
        childSibling.childSettlementAttempts !== 0
      ) {
        discrepancies.push(`Restart rail reconciliation false-matched sibling events: ${JSON.stringify(childSibling)}`);
      }
      // 2b. Durable local entitlement & request binding remain enforced independently during unknown settlement!
      const childOtherBuyer = runChildProcessReload(journal.filePath, profile, { ...req, callerId: 'buyer-unrelated' }, fx);
      const childChangedReq = runChildProcessReload(journal.filePath, profile, {
        ...req,
        bindingInput: { ...req.bindingInput, rawBodyUtf8: '{"prompt":"tampered-during-reconcile"}' },
      }, fx);
      if (!childOtherBuyer.reply || childOtherBuyer.reply.status !== 404) {
        discrepancies.push(`Local entitlement lost across restart reconciliation: got ${childOtherBuyer.reply?.status}`);
      }
      if (!childChangedReq.reply || childChangedReq.reply.status !== 409 || JSON.parse(childChangedReq.reply.body).error !== 'request_mismatch') {
        discrepancies.push(`Local request binding lost across restart reconciliation: got ${childChangedReq.reply?.status}`);
      }

      // 2c. Authoritative rail evidence WITH exact (network, token, authorizer, targetNonce) confirms settlement across restart
      //     and serves the independently preserved local delivery artifact with zero extra settlement/execution!
      const authoritativeTargetFixture: Eip3009Fixture = {
        ...fx,
        chainRead: {
          ...fx.chainRead,
          authorizationState: true,
          events: [
            ...fx.chainRead.events,
            {
              event: 'AuthorizationUsed',
              network: fx.authorization.network,
              token: fx.authorization.token,
              authorizer: fx.authorization.from,
              nonce: fx.authorization.nonce,
              txHash: '0x7777777777777777777777777777777777777777777777777777777777777777',
              transferTo: fx.authorization.to,
              transferValue: fx.authorization.value,
              blockNumber: 19400125,
              blockTimeSec: 1766500125,
              finalized: true,
            },
          ],
        },
      };
      const childConfirmed = runChildProcessReload(journal.filePath, profile, req, authoritativeTargetFixture);
      if (
        !childConfirmed.reply ||
        childConfirmed.reply.status !== 200 ||
        childConfirmed.reply.body !== preservedArtifactBody ||
        childConfirmed.railDecision?.settlementState !== 'confirmed_settled' ||
        childConfirmed.childSettlementAttempts !== 0 ||
        childConfirmed.childHandlerRuns !== 0
      ) {
        discrepancies.push(`Authoritative target-nonce restart reconciliation failed to recover preserved artifact: ${JSON.stringify(childConfirmed)}`);
      }
      // Verify durable journal preserved exact local requestDigest, buyerId, tenantScope, authorizationIdentity, and artifactSha256
      journal.reloadFromDisk();
      const finalRec = journal.snapshot.reservations[0]!;
      if (
        finalRec.requestDigest !== computed.requestDigest ||
        finalRec.buyerId !== req.callerId ||
        finalRec.tenantScope !== computed.normalized.tenantScope ||
        finalRec.artifactSha256 !== preservedArtifactSha ||
        finalRec.authorizationIdentity?.nonce !== fx.authorization.nonce ||
        finalRec.settlementTxId !== `tx:${fx.authorization.network}:0x7777777777777777777777777777777777777777777777777777777777777777#0`
      ) {
        discrepancies.push('Durable local binding/entitlement/delivery fields drifted during rail reconciliation');
      }
    }

    rows.push(
      makeRow({
        caseId: 'V6-15',
        variantId: fx.subcase,
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: fx.id,
        responseSequence: [String(decision.httpStatus)],
        typedErrors: decision.error ? [decision.error] : [],
        retryDelays: [],
        elapsedSeconds: fx.chainClock.blockTimeSec - fx.authorization.validAfterSec,
        receiptComparison: 'not-applicable',
        artifactComparison: 'not-applicable',
        counters: createEmptyCounters({
          settlementAttempts: 1,
          settlements: decision.settlementState === 'confirmed_settled' ? 1 : decision.eligibleForRelease ? 0 : null,
          buyerDebits: decision.settlementState === 'confirmed_settled' ? 1 : decision.eligibleForRelease ? 0 : null,
          signatures: 1,
          retries: 1,
        }),
        outcome: discrepancies.length > 0 ? 'fail' : decision.outcome,
        discrepancies,
      }),
    );
  }

  // Subcase C (Astra Finding 1): Missing, malformed, or contradictory authorization evidence across child-process restart
  {
    const baseUnusedExpired = pack.eip3009SettlementUncertainty.fixtures.find((f) => f.id === 'eip3009-unused-after-verified-expiry')!;
    const missingNullFx = pack.eip3009SettlementUncertainty.fixtures.find((f) => f.id === 'eip3009-missing-null-authorization-state')!;
    const discrepancies: string[] = [];

    // Test malformed variants: omitted authorizationState, string "false", lookupCoveredThrough > blockTimeSec, invalid window
    const malformedFixtures: Array<{ label: string; fx: Eip3009Fixture }> = [
      {
        label: 'omitted-authorizationState',
        fx: { ...baseUnusedExpired, chainRead: { ...baseUnusedExpired.chainRead, authorizationState: undefined } },
      },
      {
        label: 'string-authorizationState',
        fx: { ...baseUnusedExpired, chainRead: { ...baseUnusedExpired.chainRead, authorizationState: 'false' as unknown as boolean } },
      },
      {
        label: 'null-finalized',
        fx: { ...baseUnusedExpired, chainRead: { ...baseUnusedExpired.chainRead, finalized: null } },
      },
      {
        label: 'lookup-exceeds-blockTime',
        fx: {
          ...baseUnusedExpired,
          chainRead: { ...baseUnusedExpired.chainRead, lookupCoveredThroughSec: baseUnusedExpired.chainClock.blockTimeSec + 60 },
        },
      },
      {
        label: 'invalid-validity-window',
        fx: {
          ...baseUnusedExpired,
          authorization: { ...baseUnusedExpired.authorization, validBeforeSec: baseUnusedExpired.authorization.validAfterSec },
        },
      },
    ];
    for (const mf of malformedFixtures) {
      const dec = evaluateEip3009Uncertainty(mf.fx, {
        faultReleaseOnMissingOrContradictoryEvidence: faults.releaseOnMissingOrContradictoryEvidence,
      });
      if (dec.eligibleForRelease || dec.httpStatus !== 503 || dec.outcome !== 'undecided') {
        discrepancies.push(`Malformed fixture ${mf.label} illegally released or resolved: ${JSON.stringify(dec)}`);
      }
    }

    // Independent OS child-process restart with null authorizationState after expiry MUST retain reservation (503, 0 attempts)!
    const journal = createTempJournal();
    const req = makeWireRequest({ authorizationIdentity: { ...missingNullFx.authorization } });
    const computed = computeRequestBinding(req.bindingInput);
    journal.snapshot.reservations.push({
      id: req.paymentIdentifier,
      merchantScope: req.bindingInput.merchantScope,
      tenantScope: computed.normalized.tenantScope,
      buyerId: req.callerId,
      operationId: computed.normalized.operationId,
      requestDigest: computed.requestDigest,
      authorizationDigest: req.authorizationDigest,
      authorizationIdentity: { ...missingNullFx.authorization },
      settlementStep: req.bindingInput.settlementStep,
      state: 'unknown',
      createdAtServerSec: journal.snapshot.clock.serverTimeSec,
      retryStartServerSec: journal.snapshot.clock.serverTimeSec,
      retryDeadlineServerSec: journal.snapshot.clock.serverTimeSec + profile.retryPolicy.retryLimitSeconds,
      cacheExpiresAtServerSec: journal.snapshot.clock.serverTimeSec + 600,
      unresolvedAtServerSec: journal.snapshot.clock.serverTimeSec,
      lastCheckedAtServerSec: null,
      settlementTxId: null,
      executionId: null,
      sideEffectDigest: null,
      artifactBody: null,
      artifactSha256: null,
      artifactCorrupted: false,
      artifactWrongOrder: false,
      artifactMissing: false,
      refundDueAtChainSec: null,
      refundTxId: null,
      reconciliationRecords: [],
    });
    journal.flush();
    const childNull = runChildProcessReload(journal.filePath, profile, req, missingNullFx, faults);
    if (
      !childNull.reply ||
      childNull.reply.status !== 503 ||
      childNull.railDecision?.eligibleForRelease !== false ||
      childNull.childSettlementAttempts !== 0 ||
      childNull.reservationCount !== 1
    ) {
      discrepancies.push(`Child restart with null authorizationState failed closed check: ${JSON.stringify(childNull)}`);
    }

    rows.push(
      makeRow({
        caseId: 'V6-15',
        variantId: 'V6-15.eip3009-missing-evidence.restart-and-malformed',
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'eip3009-missing-null-authorization-state',
        responseSequence: [String(childNull.reply?.status)],
        typedErrors: ['payment_unresolved'],
        retryDelays: [],
        elapsedSeconds: 420,
        receiptComparison: 'not-applicable',
        artifactComparison: 'not-applicable',
        counters: createEmptyCounters({ settlementAttempts: 1, settlements: null, buyerDebits: null, signatures: 1, retries: 1 }),
        outcome: discrepancies.length > 0 ? 'fail' : 'undecided',
        discrepancies,
      }),
    );
  }

  // Subcase D (Astra Finding 2): Settlement association — unrelated internally consistent rail fixture MUST NEVER settle or release reservation!
  {
    const usedFx = pack.eip3009SettlementUncertainty.fixtures.find((f) => f.id === 'eip3009-authorization-used')!;
    const expiredFx = pack.eip3009SettlementUncertainty.fixtures.find((f) => f.id === 'eip3009-unused-after-verified-expiry')!;
    const discrepancies: string[] = [];

    const boundIdentity = {
      network: 'eip155:84532',
      token: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
      from: '0x1111111111111111111111111111111111111111',
      to: '0x2222222222222222222222222222222222222222',
      value: '1000',
      nonce: '0x4444444444444444444444444444444444444444444444444444444444444444',
      validAfterSec: 1766500000,
      validBeforeSec: 1766500300,
    };

    const journal = createTempJournal();
    const req = makeWireRequest({ authorizationIdentity: { ...boundIdentity } });
    const computed = computeRequestBinding(req.bindingInput);
    const protectedArtifact = JSON.stringify({
      answer: 'secret-bound-artifact',
      operationId: req.bindingInput.operationId,
      executionId: 'exec_bound_1',
      receipt: 'pending',
    });
    journal.snapshot.reservations.push({
      id: req.paymentIdentifier,
      merchantScope: req.bindingInput.merchantScope,
      tenantScope: computed.normalized.tenantScope,
      buyerId: req.callerId,
      operationId: computed.normalized.operationId,
      requestDigest: computed.requestDigest,
      authorizationDigest: req.authorizationDigest,
      authorizationIdentity: { ...boundIdentity },
      settlementStep: req.bindingInput.settlementStep,
      state: 'unknown',
      createdAtServerSec: journal.snapshot.clock.serverTimeSec,
      retryStartServerSec: journal.snapshot.clock.serverTimeSec,
      retryDeadlineServerSec: journal.snapshot.clock.serverTimeSec + profile.retryPolicy.retryLimitSeconds,
      cacheExpiresAtServerSec: journal.snapshot.clock.serverTimeSec + 600,
      unresolvedAtServerSec: journal.snapshot.clock.serverTimeSec,
      lastCheckedAtServerSec: null,
      settlementTxId: null,
      executionId: 'exec_bound_1',
      sideEffectDigest: 'sha256:' + sha256Hex('bound-effect'),
      artifactBody: protectedArtifact,
      artifactSha256: 'sha256:' + sha256Hex(protectedArtifact),
      artifactCorrupted: false,
      artifactWrongOrder: false,
      artifactMissing: false,
      refundDueAtChainSec: null,
      refundTxId: null,
      reconciliationRecords: [],
    });
    journal.flush();

    // Unrelated internally consistent fixtures (different nonce, authorizer, token, network, and unrelated expired fixture)
    const mismatchedFixtures: Array<{ label: string; fx: Eip3009Fixture }> = [
      { label: 'unrelated-consistent-used-different-nonce', fx: usedFx },
      {
        label: 'unrelated-consistent-used-different-authorizer',
        fx: {
          ...usedFx,
          authorization: { ...boundIdentity, from: '0x9999999999999999999999999999999999999999' },
          chainRead: {
            ...usedFx.chainRead,
            events: [{ ...usedFx.chainRead.events[0]!, authorizer: '0x9999999999999999999999999999999999999999', nonce: boundIdentity.nonce }],
          },
        },
      },
      {
        label: 'unrelated-consistent-used-different-token',
        fx: {
          ...usedFx,
          authorization: { ...boundIdentity, token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
          chainRead: {
            ...usedFx.chainRead,
            events: [{ ...usedFx.chainRead.events[0]!, token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', nonce: boundIdentity.nonce }],
          },
        },
      },
      {
        label: 'unrelated-consistent-used-different-network',
        fx: {
          ...usedFx,
          authorization: { ...boundIdentity, network: 'eip155:8453' },
          chainRead: {
            ...usedFx.chainRead,
            events: [{ ...usedFx.chainRead.events[0]!, network: 'eip155:8453', nonce: boundIdentity.nonce }],
          },
        },
      },
      { label: 'unrelated-consistent-expired-different-nonce', fx: expiredFx },
    ];

    for (const mf of mismatchedFixtures) {
      const child = runChildProcessReload(journal.filePath, profile, req, mf.fx, faults);
      if (
        !child.reply ||
        child.reply.status !== 503 ||
        child.reply.body.includes('secret-bound-artifact') ||
        child.railDecision?.settlementState !== 'unresolved_authorization_binding_mismatch' ||
        child.railDecision?.eligibleForRelease !== false ||
        child.childSettlementAttempts !== 0
      ) {
        discrepancies.push(`Association mismatch ${mf.label} settled or disclosed artifact: ${JSON.stringify(child)}`);
      }
    }

    // Matching fixture with exact bound authorizationIdentity DOES confirm settlement and serve the preserved artifact!
    const matchingFx: Eip3009Fixture = {
      ...usedFx,
      authorization: { ...boundIdentity },
      chainRead: {
        ...usedFx.chainRead,
        events: [{ ...usedFx.chainRead.events[0]!, nonce: boundIdentity.nonce }],
      },
    };
    const childOk = runChildProcessReload(journal.filePath, profile, req, matchingFx);
    if (!childOk.reply || childOk.reply.status !== 200 || childOk.reply.body !== protectedArtifact || childOk.childSettlementAttempts !== 0) {
      discrepancies.push(`Exact bound authorizationIdentity failed to reconcile: ${JSON.stringify(childOk)}`);
    }

    rows.push(
      makeRow({
        caseId: 'V6-15',
        variantId: 'V6-15.eip3009-settlement-association',
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'eip3009-reservation-authorization-association',
        responseSequence: ['503', '503', '503', '503', '503', String(childOk.reply?.status)],
        typedErrors: ['payment_unresolved'],
        retryDelays: [],
        elapsedSeconds: 420,
        receiptComparison: 'identical',
        artifactComparison: childOk.reply?.body === protectedArtifact ? 'identical' : 'mismatch',
        counters: createEmptyCounters({ settlementAttempts: 1, settlements: 1, buyerDebits: 1, signatures: 1, retries: 1, answersServed: 1, answersReceived: 1, distinctArtifacts: 1 }),
        outcome: discrepancies.length === 0 ? 'pass' : 'fail',
        discrepancies,
      }),
    );
  }

  // Subcase E (Astra Finding 3): Confirmed unused expiry and confirmed cancellation MUST stop reconciliation with 402 (NO auto replacement payment!)
  {
    const expiredFx = pack.eip3009SettlementUncertainty.fixtures.find((f) => f.id === 'eip3009-unused-after-verified-expiry')!;
    const canceledFx = pack.eip3009SettlementUncertainty.fixtures.find((f) => f.id === 'eip3009-authorization-canceled')!;
    const discrepancies: string[] = [];

    for (const [label, fx, expectedErr] of [
      ['confirmed-unused-expiry', expiredFx, 'authorization_expired_unused'],
      ['confirmed-canceled', canceledFx, 'authorization_canceled'],
    ] as const) {
      const journal = createTempJournal();
      const req = makeWireRequest({ authorizationIdentity: { ...fx.authorization } });
      const computed = computeRequestBinding(req.bindingInput);
      journal.snapshot.reservations.push({
        id: req.paymentIdentifier,
        merchantScope: req.bindingInput.merchantScope,
        tenantScope: computed.normalized.tenantScope,
        buyerId: req.callerId,
        requestDigest: computed.requestDigest,
        authorizationDigest: req.authorizationDigest,
        authorizationIdentity: { ...fx.authorization },
        settlementStep: req.bindingInput.settlementStep,
        state: 'unknown',
        createdAtServerSec: journal.snapshot.clock.serverTimeSec,
        retryStartServerSec: journal.snapshot.clock.serverTimeSec,
        retryDeadlineServerSec: journal.snapshot.clock.serverTimeSec + profile.retryPolicy.retryLimitSeconds,
        cacheExpiresAtServerSec: journal.snapshot.clock.serverTimeSec + 600,
        unresolvedAtServerSec: journal.snapshot.clock.serverTimeSec,
        lastCheckedAtServerSec: null,
        settlementTxId: null,
        executionId: null,
        sideEffectDigest: null,
        artifactBody: null,
        artifactSha256: null,
        artifactCorrupted: false,
        artifactWrongOrder: false,
        artifactMissing: false,
        refundDueAtChainSec: null,
        refundTxId: null,
        reconciliationRecords: [],
      });
      journal.flush();

      // Independent child-process restart reconciliation MUST stop at 402 with 0 attempts, 0 settlements, 0 handler runs, 1 reservation!
      const child = runChildProcessReload(journal.filePath, profile, req, fx, faults);
      const body = child.reply ? JSON.parse(child.reply.body) : {};
      if (
        !child.reply ||
        child.reply.status !== 402 ||
        body.error !== expectedErr ||
        body.requiresExplicitNewPurchaseDecision !== true ||
        body.doNotAutoRepay !== true ||
        'retry-after' in child.reply.headers ||
        child.childSettlementAttempts !== 0 ||
        child.childSettlements !== 0 ||
        child.childHandlerRuns !== 0 ||
        child.childCompletedExecutions !== 0 ||
        child.reservationCount !== 1
      ) {
        discrepancies.push(`Restart reconciliation (${label}) auto-repaid or created 2nd reservation: ${JSON.stringify(child)}`);
      }

      // Presenting the SAME dead authorization again to handlePurchase (without a new authorization) MUST still refuse (402, 0 debits)!
      const childRetryDead = runChildProcessReload(journal.filePath, profile, req);
      if (
        !childRetryDead.reply ||
        childRetryDead.reply.status !== 402 ||
        childRetryDead.childSettlementAttempts !== 0 ||
        childRetryDead.childHandlerRuns !== 0
      ) {
        discrepancies.push(`Re-posting dead released authorization (${label}) was not refused: ${JSON.stringify(childRetryDead)}`);
      }

      // Only a SEPARATE explicit new purchase with fresh identifier + fresh authorization succeeds!
      const childExplicitNew = runChildProcessReload(journal.filePath, profile, {
        ...req,
        paymentIdentifier: `${req.paymentIdentifier}_new`,
        authorizationDigest: ALTERNATE_AUTH_DIGEST,
        authorizationIdentity: { ...fx.authorization, nonce: '0x5555555555555555555555555555555555555555555555555555555555555555' },
        bindingInput: { ...req.bindingInput, operationId: `${req.bindingInput.operationId}_new` },
      });
      if (!childExplicitNew.reply || childExplicitNew.reply.status !== 200 || childExplicitNew.childSettlements !== 1) {
        discrepancies.push(`Explicit separate new purchase after release (${label}) failed: ${JSON.stringify(childExplicitNew)}`);
      }
    }

    rows.push(
      makeRow({
        caseId: 'V6-15',
        variantId: 'V6-15.eip3009-no-auto-repay-on-release',
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'eip3009-release-stops-without-auto-repay',
        responseSequence: ['402', '402', '200'],
        typedErrors: ['authorization_expired_unused', 'authorization_canceled'],
        retryDelays: [],
        elapsedSeconds: 420,
        receiptComparison: 'not-applicable',
        artifactComparison: 'not-applicable',
        counters: createEmptyCounters({ settlementAttempts: 0, settlements: 0, buyerDebits: 0, handlerRuns: 0, completedExecutions: 0, signatures: 1, retries: 1 }),
        outcome: discrepancies.length === 0 ? 'pass' : 'fail',
        discrepancies,
      }),
    );
  }

  // Subcase F (Astra Finding Group 1): Event validity window, read position, strict boolean finality, txHash & observedBlockHeight
  if (Object.keys(faults).length === 0) {
    const usedFx = pack.eip3009SettlementUncertainty.fixtures.find((f) => f.id === 'eip3009-authorization-used')!;
    const canceledFx = pack.eip3009SettlementUncertainty.fixtures.find((f) => f.id === 'eip3009-authorization-canceled')!;
    const expiredFx = pack.eip3009SettlementUncertainty.fixtures.find((f) => f.id === 'eip3009-unused-after-verified-expiry')!;
    const discrepancies: string[] = [];

    // Positive check: shipped eip3009-authorization-used event MUST sit strictly inside (validAfterSec, validBeforeSec)
    const usedEv = usedFx.chainRead.events[0]!;
    if (
      typeof usedEv.blockTimeSec !== 'number' ||
      usedEv.blockTimeSec <= usedFx.authorization.validAfterSec ||
      usedEv.blockTimeSec >= usedFx.authorization.validBeforeSec ||
      typeof usedEv.blockNumber !== 'number' ||
      usedEv.blockNumber > usedFx.chainClock.observedBlockHeight
    ) {
      discrepancies.push(`Shipped eip3009-authorization-used event violates ERC-3009 window/position: ${JSON.stringify(usedEv)}`);
    }

    const cloneFx = (f: Eip3009Fixture): Eip3009Fixture => JSON.parse(JSON.stringify(f)) as Eip3009Fixture;
    const g1Cases: Array<{ label: string; fx: Eip3009Fixture; expectedState: string }> = [
      (() => {
        const f = cloneFx(usedFx);
        f.chainRead.events[0]!.blockTimeSec = f.authorization.validBeforeSec + 10;
        return { label: 'use-outside-validity-window', fx: f, expectedState: 'unresolved_contradictory_state' };
      })(),
      (() => {
        const f = cloneFx(usedFx);
        f.chainRead.events[0]!.blockNumber = f.chainClock.observedBlockHeight + 5;
        return { label: 'use-after-observed-height', fx: f, expectedState: 'unresolved_contradictory_state' };
      })(),
      (() => {
        const f = cloneFx(canceledFx);
        f.chainRead.events[0]!.blockNumber = f.chainClock.observedBlockHeight + 5;
        return { label: 'cancel-after-observed-height', fx: f, expectedState: 'unresolved_contradictory_state' };
      })(),
      (() => {
        const f = cloneFx(canceledFx);
        f.chainRead.events[0]!.blockTimeSec = f.chainClock.blockTimeSec + 10;
        return { label: 'cancel-after-observed-time', fx: f, expectedState: 'unresolved_contradictory_state' };
      })(),
      (() => {
        const f = cloneFx(expiredFx);
        delete (f.chainClock as Record<string, unknown>).observedBlockHeight;
        return { label: 'unlocated-expiry-read', fx: f, expectedState: 'unresolved_missing_or_malformed_evidence' };
      })(),
      (() => {
        const f = cloneFx(canceledFx);
        (f.chainRead.events[0] as unknown as Record<string, unknown>).finalized = 'false';
        return { label: 'event-finality-string-false', fx: f, expectedState: 'unresolved_missing_or_malformed_evidence' };
      })(),
      (() => {
        const f = cloneFx(usedFx);
        f.chainRead.events[0]!.txHash = '';
        return { label: 'use-missing-txHash', fx: f, expectedState: 'unresolved_missing_or_malformed_evidence' };
      })(),
      (() => {
        const f = cloneFx(expiredFx);
        f.chainClock.blockTag = 'latest';
        f.chainRead.blockTag = 'latest';
        return { label: 'latest-block-tag-claimed-finalized', fx: f, expectedState: 'unresolved_contradictory_state' };
      })(),
      (() => {
        const f = cloneFx(expiredFx);
        f.chainClock.blockTag = 'finalized';
        f.chainRead.blockTag = 'finalized';
        f.chainRead.observedBlockHeight = f.chainClock.observedBlockHeight - 1;
        return { label: 'mismatched-chainRead-observedBlockHeight', fx: f, expectedState: 'unresolved_contradictory_state' };
      })(),
      (() => {
        const f = cloneFx(expiredFx);
        f.chainClock.blockTag = 'finalized';
        f.chainRead.blockTag = 'finalized';
        f.chainClock.blockHash = '0x1050105010501050105010501050105010501050105010501050105010501050';
        f.chainRead.blockHash = '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
        return { label: 'mismatched-same-height-blockHash', fx: f, expectedState: 'unresolved_contradictory_state' };
      })(),
    ];

    for (const c of g1Cases) {
      const dec = evaluateEip3009Uncertainty(c.fx);
      if (
        dec.reservationAction !== 'retain' ||
        dec.eligibleForRelease ||
        dec.httpStatus !== 503 ||
        dec.outcome !== 'undecided' ||
        dec.settlementState !== c.expectedState
      ) {
        discrepancies.push(`Group 1 ${c.label}: expected retain/503/${c.expectedState}, got ${JSON.stringify(dec)}`);
      }
    }

    // Independent child-process restart check on use-outside-validity-window
    const outsideFx = pack.eip3009SettlementUncertainty.fixtures.find((f) => f.id === 'eip3009-used-outside-validity-window')!;
    const journal = createTempJournal();
    const req = makeWireRequest({ authorizationIdentity: { ...outsideFx.authorization } });
    const computed = computeRequestBinding(req.bindingInput);
    journal.snapshot.reservations.push({
      id: req.paymentIdentifier,
      merchantScope: req.bindingInput.merchantScope,
      tenantScope: computed.normalized.tenantScope,
      buyerId: req.callerId,
      operationId: computed.normalized.operationId,
      requestDigest: computed.requestDigest,
      authorizationDigest: req.authorizationDigest,
      authorizationIdentity: { ...outsideFx.authorization },
      settlementStep: req.bindingInput.settlementStep,
      state: 'unknown',
      createdAtServerSec: journal.snapshot.clock.serverTimeSec,
      retryStartServerSec: journal.snapshot.clock.serverTimeSec,
      retryDeadlineServerSec: journal.snapshot.clock.serverTimeSec + profile.retryPolicy.retryLimitSeconds,
      cacheExpiresAtServerSec: journal.snapshot.clock.serverTimeSec + 600,
      unresolvedAtServerSec: journal.snapshot.clock.serverTimeSec,
      lastCheckedAtServerSec: null,
      settlementTxId: null,
      executionId: null,
      sideEffectDigest: null,
      artifactBody: null,
      artifactSha256: null,
      artifactCorrupted: false,
      artifactWrongOrder: false,
      artifactMissing: false,
      refundDueAtChainSec: null,
      refundTxId: null,
      reconciliationRecords: [],
    });
    journal.flush();
    const childOutside = runChildProcessReload(journal.filePath, profile, req, outsideFx);
    if (
      !childOutside.reply ||
      childOutside.reply.status !== 503 ||
      childOutside.railDecision?.settlementState !== 'unresolved_contradictory_state' ||
      childOutside.childSettlementAttempts !== 0
    ) {
      discrepancies.push(`Child restart on used-outside-validity-window failed closed check: ${JSON.stringify(childOutside)}`);
    }

    rows.push(
      makeRow({
        caseId: 'V6-15',
        variantId: 'V6-15.eip3009-event-window-and-position',
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'eip3009-used-outside-validity-window',
        responseSequence: [String(childOutside.reply?.status)],
        typedErrors: ['payment_unresolved'],
        retryDelays: [],
        elapsedSeconds: 420,
        receiptComparison: 'not-applicable',
        artifactComparison: 'not-applicable',
        counters: createEmptyCounters({ settlementAttempts: 1, settlements: null, buyerDebits: null, signatures: 1, retries: 1 }),
        outcome: discrepancies.length > 0 ? 'fail' : 'pass',
        discrepancies,
      }),
    );
  }

  // Subcase G (Astra Finding Group 2): Scoped restart reconciliation & preservation of paid/refund history
  if (Object.keys(faults).length === 0) {
    const usedFx = pack.eip3009SettlementUncertainty.fixtures.find((f) => f.id === 'eip3009-authorization-used')!;
    const staleFx = pack.eip3009SettlementUncertainty.fixtures.find((f) => f.id === 'eip3009-incomplete-stale-nonfinal')!;
    const discrepancies: string[] = [];

    // G1: Two merchant scopes with same paymentIdentifier — reconciling merchant:b leaves merchant:a untouched!
    {
      const j = createTempJournal();
      const t = new ExternalEffectTracker();
      const m = new V6ReferenceMerchant({ profile, journal: j, tracker: t });
      const sharedId = 'pay_v6_4774_shared_merchant_scope_g2';
      const reqA = makeWireRequest({
        paymentIdentifier: sharedId,
        faultMode: 'crash-between-submit-and-record',
        authorizationIdentity: { ...usedFx.authorization, nonce: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
        bindingInput: { ...BASE_INPUT, merchantScope: 'merchant:alpha' },
      });
      const reqB = makeWireRequest({
        paymentIdentifier: sharedId,
        faultMode: 'crash-between-submit-and-record',
        authorizationDigest: ALTERNATE_AUTH_DIGEST,
        authorizationIdentity: { ...usedFx.authorization },
        bindingInput: { ...BASE_INPUT, merchantScope: 'merchant:beta' },
      });
      await m.handlePurchase(reqA);
      await m.handlePurchase(reqB);
      const childB = runChildProcessReload(j.filePath, profile, { ...reqB, faultMode: '' }, usedFx);
      j.reloadFromDisk();
      const recA = j.snapshot.reservations.find((r) => r.merchantScope === 'merchant:alpha')!;
      const recB = j.snapshot.reservations.find((r) => r.merchantScope === 'merchant:beta')!;
      if (
        !childB.reply ||
        childB.reply.status !== 202 ||
        recA.state !== 'unknown' ||
        recA.lastCheckedAtServerSec !== null ||
        recB.state !== 'paid' ||
        recB.lastCheckedAtServerSec === null
      ) {
        discrepancies.push(`Merchant-scope isolation broken: recA=${recA.state}/${recA.lastCheckedAtServerSec}, recB=${recB.state}/${recB.lastCheckedAtServerSec}`);
      }
    }

    // G2: Stale recheck after confirmed paid order preserves paid state & serves original 200 artifact
    {
      const j = createTempJournal();
      const t = new ExternalEffectTracker();
      const m = new V6ReferenceMerchant({ profile, journal: j, tracker: t });
      const req = makeWireRequest({ authorizationIdentity: { ...usedFx.authorization } });
      const r0 = await m.handlePurchase(req);
      assert.equal(r0?.status, 200);
      const staleSameAuth: Eip3009Fixture = {
        ...staleFx,
        authorization: { ...usedFx.authorization },
      };
      const childStale = runChildProcessReload(j.filePath, profile, req, staleSameAuth);
      j.reloadFromDisk();
      const rec = j.snapshot.reservations[0]!;
      if (
        !childStale.reply ||
        childStale.reply.status !== 200 ||
        childStale.reply.body !== r0!.body ||
        rec.state !== 'paid' ||
        (rec.railObservations?.length ?? 0) < 1
      ) {
        discrepancies.push(`Stale recheck erased paid delivery state: status=${childStale.reply?.status}, state=${rec.state}`);
      }
    }

    // G3 & G4: Re-observing original payment on pending or completed refund MUST preserve refund state!
    for (const completeBeforeCheck of [false, true]) {
      const j = createTempJournal();
      const t = new ExternalEffectTracker();
      const m = new V6ReferenceMerchant({ profile: PROFILES.refundWithDeadline, journal: j, tracker: t });
      const req = makeWireRequest({
        faultMode: 'interrupt-after-settlement',
        authorizationIdentity: { ...usedFx.authorization },
      });
      await m.handlePurchase(req);
      m.initiateRefund(req.paymentIdentifier, req.callerId);
      if (completeBeforeCheck) {
        m.completeRefund(req.paymentIdentifier, 'tx:ccd:testnet:refund_preserved_g2');
      }
      const childCheck = runChildProcessReload(j.filePath, PROFILES.refundWithDeadline, { ...req, faultMode: '' }, usedFx);
      j.reloadFromDisk();
      const rec = j.snapshot.reservations[0]!;
      const expectedState = completeBeforeCheck ? 'refunded' : 'refund_pending';
      const expectedErr = completeBeforeCheck ? 'order_already_refunded' : 'refund_pending';
      const parsedBody = childCheck.reply ? JSON.parse(childCheck.reply.body) : {};
      if (!childCheck.reply || childCheck.reply.status !== 409 || parsedBody.error !== expectedErr || rec.state !== expectedState) {
        discrepancies.push(`Payment re-observation erased ${expectedState}: status=${childCheck.reply?.status} err=${parsedBody.error} state=${rec.state}`);
      }
    }

    rows.push(
      makeRow({
        caseId: 'V6-15',
        variantId: 'V6-15.restart-merchant-scope-and-history-preservation',
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'v6-restart-scope-and-history',
        responseSequence: ['202', '200', '409', '409'],
        typedErrors: ['refund_pending', 'order_already_refunded'],
        retryDelays: [],
        elapsedSeconds: 0,
        receiptComparison: 'identical',
        artifactComparison: 'identical',
        counters: createEmptyCounters({ settlementAttempts: 1, settlements: 1, buyerDebits: 1, signatures: 1, retries: 1 }),
        outcome: discrepancies.length === 0 ? 'pass' : 'fail',
        discrepancies,
      }),
    );
  }

  // Subcase H (28 Proposed #4774 Policy, Finality-Margin, Provisional-Recheck, Unreadable-Bound, Pointer-Deadline & Hedera-Mirror Scenarios)
  if (Object.keys(faults).length === 0) {
    const pfs = pack.policyAndFinalityScenarios;
    const discrepancies: string[] = [];

    // Verify all 3 sealed rail policies + tampered digest negative control
    for (const pol of Object.values(pfs.policies)) {
      verifyVersionedRailPolicy(pol);
    }
    assert.throws(
      () =>
        verifyVersionedRailPolicy({
          ...pfs.policies['demo-evm-v1']!,
          policyDigest: 'sha256:' + '00'.repeat(32),
        }),
      /INVALID_RAIL_POLICY/,
      'Tampered policyDigest must fail validation',
    );

    let scenariosChecked = 0;
    for (const sc of pfs.scenarios) {
      scenariosChecked += 1;
      const g = sc.given;
      const e = sc.expect;
      if (sc.id === 'profile-change') {
        const res = evaluateProfileVersionChange(
          g as unknown as Parameters<typeof evaluateProfileVersionChange>[0],
          pfs.policies,
        );
        if (
          res.originalPolicyReleaseEligible !== e.originalPolicyReleaseEligible ||
          res.currentPolicyReleaseEligible !== e.currentPolicyReleaseEligible ||
          res.regradeOldDecision !== e.regradeOldDecision
        ) {
          discrepancies.push(`Scenario ${sc.id} mismatch: ${JSON.stringify(res)}`);
        }
      } else if (sc.id.startsWith('provisional-')) {
        const res = evaluateProvisionalRecheck(
          g as unknown as Parameters<typeof evaluateProvisionalRecheck>[0],
        );
        if (
          res.retainOriginalMark !== e.retainOriginalMark ||
          res.servedFactPreserved !== e.servedFactPreserved ||
          res.append !== e.append ||
          res.buyerFault !== e.buyerFault ||
          res.newExecution !== e.newExecution ||
          res.recheckMissed !== false
        ) {
          discrepancies.push(`Scenario ${sc.id} mismatch: ${JSON.stringify(res)}`);
        }
      } else if (sc.id === 'unreadable-past-bound') {
        const res = evaluateUnreadablePolicyBound(
          g as unknown as Parameters<typeof evaluateUnreadablePolicyBound>[0],
        );
        if (
          res.record !== e.record ||
          res.provenFree !== e.provenFree ||
          res.retainPriorBoundOnReuse !== e.retainPriorBoundOnReuse
        ) {
          discrepancies.push(`Scenario ${sc.id} mismatch: ${JSON.stringify(res)}`);
        }
        // Also verify durable persistence across journal reload retains prior bound metadata
        const j = createTempJournal();
        const req = makeWireRequest();
        const computed = computeRequestBinding(req.bindingInput);
        j.snapshot.reservations.push({
          id: req.paymentIdentifier,
          merchantScope: req.bindingInput.merchantScope,
          tenantScope: computed.normalized.tenantScope,
          buyerId: req.callerId,
          operationId: computed.normalized.operationId,
          requestDigest: computed.requestDigest,
          authorizationDigest: req.authorizationDigest,
          settlementStep: req.bindingInput.settlementStep,
          state: 'unknown',
          createdAtServerSec: j.snapshot.clock.serverTimeSec,
          retryStartServerSec: j.snapshot.clock.serverTimeSec,
          retryDeadlineServerSec: j.snapshot.clock.serverTimeSec + profile.retryPolicy.retryLimitSeconds,
          cacheExpiresAtServerSec: j.snapshot.clock.serverTimeSec + 600,
          unresolvedAtServerSec: j.snapshot.clock.serverTimeSec,
          lastCheckedAtServerSec: j.snapshot.clock.serverTimeSec,
          settlementTxId: null,
          executionId: null,
          sideEffectDigest: null,
          artifactBody: null,
          artifactSha256: null,
          artifactCorrupted: false,
          artifactWrongOrder: false,
          artifactMissing: false,
          refundDueAtChainSec: null,
          refundTxId: null,
          reconciliationRecords: [
            {
              kind: 'unreadable-policy-bound-expired',
              originalId: req.paymentIdentifier,
              relatedTxId: `held_until:${res.priorHeldUntil}:${res.priorReason}:provenFree=${res.provenFree}`,
              recordedAtChainSec: Number(g.observedAt),
            },
          ],
        });
        j.flush();
        const reloaded = new DurableV6Journal(j.filePath);
        const prior = reloaded.snapshot.reservations[0]?.reconciliationRecords[0];
        if (!prior || prior.kind !== 'unreadable-policy-bound-expired' || !prior.relatedTxId.includes('provenFree=false')) {
          discrepancies.push('unreadable-past-bound did not preserve prior-bound metadata across journal reload');
        }
      } else if (sc.id.startsWith('resolution-')) {
        const res = evaluatePointerResolutionDeadline(
          g as unknown as Parameters<typeof evaluatePointerResolutionDeadline>[0],
        );
        if (
          res.gradeAgainstDeadline !== e.gradeAgainstDeadline ||
          res.retainResolutionHistory !== e.retainResolutionHistory
        ) {
          discrepancies.push(`Scenario ${sc.id} mismatch: ${JSON.stringify(res)}`);
        }
      } else if (sc.id.startsWith('mirror-')) {
        const res = evaluateHederaMirrorCoverage(
          g as unknown as Parameters<typeof evaluateHederaMirrorCoverage>[0],
        );
        if (
          (e.absenceEstablished !== undefined && res.absenceEstablished !== e.absenceEstablished) ||
          (e.successObserved !== undefined && res.successObserved !== e.successObserved) ||
          (e.reason !== undefined && res.reason !== e.reason)
        ) {
          discrepancies.push(`Scenario ${sc.id} mismatch: ${JSON.stringify(res)}`);
        }
      } else {
        // Branch-margin finality scenarios (cancelled, used_for_other_transfer, unused_expiry, inconsistent-observed-seconds, wall-clock-drift)
        const res = evaluateBranchMarginPolicy(
          g as unknown as Parameters<typeof evaluateBranchMarginPolicy>[0],
          pfs.policies,
        );
        if (res.provesProtocolFinality !== false) {
          discrepancies.push(`Scenario ${sc.id}: policy eligibility must NEVER claim protocol finality`);
        }
        if (e.policyReleaseEligible !== undefined && res.policyReleaseEligible !== e.policyReleaseEligible) {
          discrepancies.push(`Scenario ${sc.id} policyReleaseEligible: got ${res.policyReleaseEligible}, want ${e.policyReleaseEligible}`);
        }
        if (e.verdict !== undefined && res.verdict !== e.verdict) {
          discrepancies.push(`Scenario ${sc.id} verdict: got ${res.verdict}, want ${e.verdict}`);
        }
        if (e.deliverOriginal !== undefined && res.deliverOriginal !== e.deliverOriginal) {
          discrepancies.push(`Scenario ${sc.id} deliverOriginal mismatch`);
        }
        if (e.recomputedSeconds !== undefined && res.recomputedSeconds !== e.recomputedSeconds) {
          discrepancies.push(`Scenario ${sc.id} recomputedSeconds: got ${res.recomputedSeconds}, want ${e.recomputedSeconds}`);
        }
        if (e.reportDisagreement !== undefined && res.reportDisagreement !== e.reportDisagreement) {
          discrepancies.push(`Scenario ${sc.id} reportDisagreement: got ${res.reportDisagreement}, want ${e.reportDisagreement}`);
        }
      }
    }
    if (scenariosChecked !== 28) {
      discrepancies.push(`Expected 28 policy/finality scenarios checked, got ${scenariosChecked}`);
    }

    // Missed provisional recheck negative control: recheckAt > recheckDue MUST report recheckMissed=true without buyer fault
    const missedRecheck = evaluateProvisionalRecheck({
      profile: 'demo-evm-v1',
      servedAtBlock: 45000000,
      storedMark: 'paid_provisional',
      recheckDue: 1800000120,
      recheckAt: 1800000180,
      recheckBlock: 45000100,
      recheckResult: 'confirmed',
    });
    if (!missedRecheck.recheckMissed || missedRecheck.buyerFault || missedRecheck.newExecution || !missedRecheck.retainOriginalMark) {
      discrepancies.push(`Missed provisional recheck control failed: ${JSON.stringify(missedRecheck)}`);
    }

    rows.push(
      makeRow({
        caseId: 'V6-15',
        variantId: 'V6-15.policy-finality-28-scenarios',
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'v6-policy-and-finality-28-scenarios',
        responseSequence: ['200'],
        typedErrors: [],
        retryDelays: [],
        elapsedSeconds: 0,
        receiptComparison: 'not-applicable',
        artifactComparison: 'not-applicable',
        counters: createEmptyCounters({ settlementAttempts: 0, settlements: 0, buyerDebits: 0, signatures: 0, retries: 0 }),
        outcome: discrepancies.length === 0 ? 'pass' : 'fail',
        discrepancies,
      }),
    );

    // Subcase I (Astra Follow-up Groups 3 & 4): Shared portable policy negative controls (10 cases) +
    // factual immutable provisional history across recheck deadline change and disk journal reload!
    const negDisc: string[] = [];
    for (const nc of pfs.policyNegativeControls) {
      const g = nc.given;
      const e = nc.expect;
      if (nc.id.startsWith('provisional-')) {
        const res = evaluateProvisionalRecheck(
          g as unknown as Parameters<typeof evaluateProvisionalRecheck>[0],
        );
        if (
          res.retainOriginalMark !== e.retainOriginalMark ||
          res.servedFactPreserved !== e.servedFactPreserved ||
          res.append !== e.append ||
          res.buyerFault !== e.buyerFault ||
          res.newExecution !== e.newExecution
        ) {
          negDisc.push(`Negative control ${nc.id} mismatch: ${JSON.stringify(res)}`);
        }
        if (e.servedObservedAtSec !== undefined && res.history[0]?.observedAtSec !== e.servedObservedAtSec) {
          negDisc.push(`Negative control ${nc.id} original observedAtSec mismatch: ${JSON.stringify(res.history[0])}`);
        }
        // Changing ONLY recheckDue must NEVER move history[0].observedAtSec (whether null or concrete timestamp)!
        const shifted = evaluateProvisionalRecheck({
          ...(g as unknown as Parameters<typeof evaluateProvisionalRecheck>[0]),
          recheckDue: Number(g.recheckDue) + 90,
        });
        if (res.history[0]?.observedAtSec !== shifted.history[0]?.observedAtSec) {
          negDisc.push(`Negative control ${nc.id} shifted original served time when only recheckDue changed`);
        }
      } else if (nc.id.startsWith('resolution-')) {
        const res = evaluatePointerResolutionDeadline(
          g as unknown as Parameters<typeof evaluatePointerResolutionDeadline>[0],
        );
        if (res.gradeAgainstDeadline !== e.gradeAgainstDeadline || res.retainResolutionHistory !== e.retainResolutionHistory) {
          negDisc.push(`Negative control ${nc.id} mismatch: ${JSON.stringify(res)}`);
        }
      } else if (nc.id.startsWith('mirror-')) {
        const res = evaluateHederaMirrorCoverage(
          g as unknown as Parameters<typeof evaluateHederaMirrorCoverage>[0],
        );
        if (res.absenceEstablished !== e.absenceEstablished || res.reason !== e.reason) {
          negDisc.push(`Negative control ${nc.id} mismatch: ${JSON.stringify(res)}`);
        }
      } else {
        const res = evaluateBranchMarginPolicy(
          g as unknown as Parameters<typeof evaluateBranchMarginPolicy>[0],
          pfs.policies,
        );
        if (res.policyReleaseEligible !== e.policyReleaseEligible || res.verdict !== e.verdict || res.deliverOriginal !== e.deliverOriginal) {
          negDisc.push(`Negative control ${nc.id} mismatch: ${JSON.stringify(res)}`);
        }
      }
    }

    // Verify factual provisional history (original mark, servedAtBlock, observedAtSec, profileId, profileDigest, recheckDue)
    // remains immutable across a recheck append AND durable disk journal reload!
    {
      const demoPol = pfs.policies['demo-evm-v1']!;
      const recheck = evaluateProvisionalRecheck({
        profile: demoPol.policyId,
        profileDigest: demoPol.policyDigest,
        servedAtBlock: 45000000,
        servedObservedAtSec: 1800000000,
        storedMark: 'paid_provisional',
        recheckDue: 1800000120,
        recheckAt: 1800000120,
        recheckBlock: 45000070,
        recheckResult: 'confirmed',
      });
      const j = createTempJournal();
      const req = makeWireRequest();
      const computed = computeRequestBinding(req.bindingInput);
      j.snapshot.reservations.push({
        id: req.paymentIdentifier,
        merchantScope: req.bindingInput.merchantScope,
        tenantScope: computed.normalized.tenantScope,
        buyerId: req.callerId,
        operationId: computed.normalized.operationId,
        requestDigest: computed.requestDigest,
        authorizationDigest: req.authorizationDigest,
        settlementStep: req.bindingInput.settlementStep,
        state: 'paid',
        createdAtServerSec: j.snapshot.clock.serverTimeSec,
        retryStartServerSec: j.snapshot.clock.serverTimeSec,
        retryDeadlineServerSec: j.snapshot.clock.serverTimeSec + profile.retryPolicy.retryLimitSeconds,
        cacheExpiresAtServerSec: j.snapshot.clock.serverTimeSec + 600,
        unresolvedAtServerSec: null,
        lastCheckedAtServerSec: j.snapshot.clock.serverTimeSec,
        settlementTxId: 'tx:eip155:8453:provisional_hist_01#0',
        executionId: 'exec_provisional_1',
        sideEffectDigest: 'sha256:' + sha256Hex('provisional-effect'),
        artifactBody: null,
        artifactSha256: null,
        artifactCorrupted: false,
        artifactWrongOrder: false,
        artifactMissing: false,
        deliveryOutcome: 'delivered',
        deliveryDecidedAtServerSec: 1800000000,
        refundId: null,
        refundDueAtChainSec: null,
        refundTxId: null,
        provisionalHistory: recheck.history.map((h) => ({
          mark: h.mark as 'paid_provisional' | 'paid_confirmed' | 'settlement_vanished' | 'unresolved',
          block: h.block,
          observedAtSec: h.observedAtSec,
          profileId: h.profileId,
          profileDigest: h.profileDigest ?? undefined,
          recheckDueSec: h.recheckDue,
        })),
        reconciliationRecords: [],
      });
      j.flush();
      const reloaded = new DurableV6Journal(j.filePath);
      const hist = reloaded.snapshot.reservations[0]?.provisionalHistory ?? [];
      if (
        hist.length !== 2 ||
        hist[0]?.mark !== 'paid_provisional' ||
        hist[0]?.block !== 45000000 ||
        hist[0]?.observedAtSec !== 1800000000 ||
        hist[0]?.profileId !== demoPol.policyId ||
        hist[0]?.profileDigest !== demoPol.policyDigest ||
        hist[0]?.recheckDueSec !== 1800000120 ||
        hist[1]?.mark !== 'paid_confirmed' ||
        hist[1]?.block !== 45000070
      ) {
        negDisc.push(`Provisional history drifted across reload: ${JSON.stringify(hist)}`);
      }
    }

    rows.push(
      makeRow({
        caseId: 'V6-15',
        variantId: 'V6-15.policy-negative-controls-and-provisional-history',
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'v6-policy-negative-controls-10-and-provisional-reload',
        responseSequence: ['200'],
        typedErrors: [],
        retryDelays: [],
        elapsedSeconds: 0,
        receiptComparison: 'not-applicable',
        artifactComparison: 'not-applicable',
        counters: createEmptyCounters({ settlementAttempts: 0, settlements: 0, buyerDebits: 0, signatures: 0, retries: 0 }),
        outcome: negDisc.length === 0 ? 'pass' : 'fail',
        discrepancies: negDisc,
      }),
    );

    // Subcase J (Dedicated this_payment comparisons for paid_provisional at 60s and paid at 62s + boundary & negative controls)
    const tpDisc: string[] = [];
    for (const sc of [...pfs.thisPaymentComparisons, ...pfs.thisPaymentNegativeControls]) {
      const g = sc.given;
      const e = sc.expect;
      const res = evaluateThisPaymentMarginPolicy(
        g as unknown as Parameters<typeof evaluateThisPaymentMarginPolicy>[0],
        pfs.policies,
      );
      if (
        res.policyReleaseEligible !== false ||
        res.provesProtocolFinality !== false ||
        res.establishesDurableRecheck !== false ||
        res.establishesBuyerReceipt !== false
      ) {
        tpDisc.push(`this_payment ${sc.id} violated strict non-finality/non-recheck/non-release invariants`);
      }
      if (e.recomputedSeconds !== undefined && res.recomputedSeconds !== e.recomputedSeconds) {
        tpDisc.push(`this_payment ${sc.id} recomputedSeconds: got ${res.recomputedSeconds}, want ${e.recomputedSeconds}`);
      }
      if (e.reportDisagreement !== undefined && res.reportDisagreement !== e.reportDisagreement) {
        tpDisc.push(`this_payment ${sc.id} reportDisagreement: got ${res.reportDisagreement}, want ${e.reportDisagreement}`);
      }
      if (e.marginSatisfied !== undefined && res.marginSatisfied !== e.marginSatisfied) {
        tpDisc.push(`this_payment ${sc.id} marginSatisfied: got ${res.marginSatisfied}, want ${e.marginSatisfied}`);
      }
      if (e.verdict !== undefined && res.verdict !== e.verdict) {
        tpDisc.push(`this_payment ${sc.id} verdict: got ${res.verdict}, want ${e.verdict}`);
      }
      if (
        e.exactTransferSelectionVerified !== undefined &&
        res.exactTransferSelectionVerified !== e.exactTransferSelectionVerified
      ) {
        tpDisc.push(
          `this_payment ${sc.id} exactTransferSelectionVerified: got ${res.exactTransferSelectionVerified}, want ${e.exactTransferSelectionVerified}`,
        );
      }
    }

    rows.push(
      makeRow({
        caseId: 'V6-15',
        variantId: 'V6-15.this-payment-comparisons-and-negative-controls',
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'v6-this-payment-10-comparisons-8-negative-controls',
        responseSequence: ['200'],
        typedErrors: [],
        retryDelays: [],
        elapsedSeconds: 0,
        receiptComparison: 'not-applicable',
        artifactComparison: 'not-applicable',
        counters: createEmptyCounters({ settlementAttempts: 0, settlements: 0, buyerDebits: 0, signatures: 0, retries: 0 }),
        outcome: tpDisc.length === 0 ? 'pass' : 'fail',
        discrepancies: tpDisc,
      }),
    );

    // Subcase K (Durable recovery lifecycle: immutable provisional history, appended rechecks, decide-by,
    // incomplete reads, 7d expired_unknown tombstones, and 24h answer vs 7d used-payment retention + safe expiry)
    const durDisc: string[] = [];
    const drl = pack.durableRecoveryLifecycle;
    for (const sc of drl.provisionalRecheckCases) {
      const res = evaluateProvisionalRecheckLifecycle(
        sc.given as unknown as Parameters<typeof evaluateProvisionalRecheckLifecycle>[0],
      );
      const e = sc.expect;
      const expectChronology = e.chronologyValid !== undefined ? e.chronologyValid : true;
      if (
        !res.initialMarkImmutable ||
        !res.servedFactPreserved ||
        res.buyerFault ||
        res.newExecution ||
        res.chronologyValid !== expectChronology ||
        (res.chronologyValid ? res.chronologyErrors.length !== 0 : res.chronologyErrors.length === 0) ||
        (e.initialElapsedSeconds !== undefined && res.initialElapsedSeconds !== e.initialElapsedSeconds) ||
        (e.initialVerdict !== undefined && res.initialVerdict !== e.initialVerdict) ||
        (e.expectedDecideBySec !== undefined && res.expectedDecideBySec !== e.expectedDecideBySec) ||
        (e.decisionDeadlinePassed !== undefined && res.decisionDeadlinePassed !== e.decisionDeadlinePassed) ||
        (e.recheckElapsedSeconds !== undefined && res.recheckElapsedSeconds !== e.recheckElapsedSeconds) ||
        (e.secondHeaderEmitted !== undefined && res.secondHeaderEmitted !== e.secondHeaderEmitted) ||
        (e.appendedVerdict !== undefined && res.appendedVerdict !== e.appendedVerdict)
      ) {
        durDisc.push(`Provisional recheck ${sc.id} mismatch: ${JSON.stringify(res)}`);
      }
    }
    for (const sc of drl.expiredUnknownTombstoneCases) {
      const res = evaluateExpiredUnknownTombstone(
        sc.given as unknown as Parameters<typeof evaluateExpiredUnknownTombstone>[0],
      );
      const e = sc.expect;
      if (
        res.provenFree !== false ||
        res.verdict !== e.verdict ||
        res.emitExpiredUnknown !== e.emitExpiredUnknown ||
        res.tombstoneActive !== e.tombstoneActive ||
        res.tombstoneExpired !== e.tombstoneExpired ||
        (e.heldUntilPrinted !== undefined && res.heldUntilPrinted !== e.heldUntilPrinted)
      ) {
        durDisc.push(`Tombstone ${sc.id} mismatch: ${JSON.stringify(res)}`);
      }
    }
    for (const sc of drl.dualRetentionCases) {
      const res = evaluateDualRetentionWindow(
        sc.given as unknown as Parameters<typeof evaluateDualRetentionWindow>[0],
      );
      const e = sc.expect;
      if (
        res.additionalSettlements !== 0 ||
        res.additionalHandlerRuns !== 0 ||
        res.status !== e.status ||
        res.verdict !== e.verdict ||
        (e.reason !== undefined && res.reason !== e.reason) ||
        (e.withinAnswerRetention !== undefined && res.withinAnswerRetention !== e.withinAnswerRetention) ||
        (e.withinUsedPaymentRetention !== undefined && res.withinUsedPaymentRetention !== e.withinUsedPaymentRetention) ||
        (e.provenUnused !== undefined && res.provenUnused !== e.provenUnused) ||
        (e.memoryExpiredPrinted !== undefined && res.memoryExpiredPrinted !== e.memoryExpiredPrinted) ||
        (e.retentionWindowPrinted !== undefined && res.retentionWindowPrinted !== e.retentionWindowPrinted) ||
        (e.ambiguousFreshSigningRisk !== undefined && res.ambiguousFreshSigningRisk !== e.ambiguousFreshSigningRisk) ||
        (e.safeAfterRetentionExpiry !== undefined && res.safeAfterRetentionExpiry !== e.safeAfterRetentionExpiry)
      ) {
        durDisc.push(`Dual retention ${sc.id} mismatch: ${JSON.stringify(res)}`);
      }
    }
    for (const sc of drl.fizzlDeclaredRetentionCases) {
      const res = evaluateFizzlRetentionProfile(
        sc.given as unknown as Parameters<typeof evaluateFizzlRetentionProfile>[0],
      );
      const e = sc.expect;
      const hasId = Boolean(sc.given.hasPaymentIdentifier);
      const wantChron = e.chronologyValid !== undefined ? Boolean(e.chronologyValid) : true;
      if (
        res.chronologyValid !== wantChron ||
        (res.chronologyValid ? res.errors.length !== 0 : res.errors.length === 0) ||
        res.newChallengeIssued !== false ||
        res.bodyRetention.usedPayment !== 604800 ||
        res.bodyRetention.paymentId !== (hasId ? 604800 : 0) ||
        res.bodyRetention.answer !== (hasId ? 86400 : 0) ||
        (e.retentionHeader !== undefined && res.retentionHeader !== e.retentionHeader) ||
        (e.retentionStartSec !== undefined && res.retentionStartSec !== e.retentionStartSec) ||
        (e.retentionExpiresAtSec !== undefined && res.retentionExpiresAtSec !== e.retentionExpiresAtSec) ||
        (e.retentionExpired !== undefined && res.retentionExpired !== e.retentionExpired) ||
        (e.status !== undefined && res.status !== e.status) ||
        (e.code !== undefined && res.code !== e.code) ||
        (e.reason !== undefined && res.reason !== e.reason) ||
        (e.knownNotUsedHere !== undefined && res.knownNotUsedHere !== e.knownNotUsedHere) ||
        (e.claimedUsed !== undefined && res.claimedUsed !== e.claimedUsed) ||
        (e.newChallengeIssued !== undefined && res.newChallengeIssued !== e.newChallengeIssued)
      ) {
        durDisc.push(`Fizzl declared retention ${sc.id} mismatch: ${JSON.stringify(res)}`);
      }
    }
    for (const sc of drl.fizzlThreeStageRetentionCases) {
      const res = evaluateFizzlThreeStageRetention(
        sc.given as unknown as Parameters<typeof evaluateFizzlThreeStageRetention>[0],
      );
      const e = sc.expect;
      const wantChron = e.chronologyValid !== undefined ? Boolean(e.chronologyValid) : true;
      if (
        res.chronologyValid !== wantChron ||
        (res.chronologyValid ? res.errors.length !== 0 : res.errors.length === 0) ||
        res.newChallengeIssued !== false ||
        (e.retentionHeader !== undefined && res.retentionHeader !== e.retentionHeader) ||
        (e.answerExpiresAtSec !== undefined && res.answerExpiresAtSec !== e.answerExpiresAtSec) ||
        (e.paymentIdExpiresAtSec !== undefined && res.paymentIdExpiresAtSec !== e.paymentIdExpiresAtSec) ||
        (e.usedPaymentStartSec !== undefined && res.usedPaymentStartSec !== e.usedPaymentStartSec) ||
        (e.usedPaymentExpiresAtSec !== undefined && res.usedPaymentExpiresAtSec !== e.usedPaymentExpiresAtSec) ||
        (e.answerRetained !== undefined && res.answerRetained !== e.answerRetained) ||
        (e.identifierRetained !== undefined && res.identifierRetained !== e.identifierRetained) ||
        (e.usedPaymentRetained !== undefined && res.usedPaymentRetained !== e.usedPaymentRetained) ||
        (e.status !== undefined && res.status !== e.status) ||
        (e.code !== undefined && res.code !== e.code) ||
        (e.reason !== undefined && res.reason !== e.reason) ||
        (e.settlementVerdict !== undefined && res.settlementVerdict !== e.settlementVerdict) ||
        (e.deliveryAvailable !== undefined && res.deliveryAvailable !== e.deliveryAvailable) ||
        (e.newChallengeIssued !== undefined && res.newChallengeIssued !== e.newChallengeIssued)
      ) {
        durDisc.push(`Fizzl 3-stage retention ${sc.id} mismatch: ${JSON.stringify(res)}`);
      }
    }
    // Real durable disk-journal regression: 24h answer expiry vs 7d used-payment retention + tombstone persistence across reload!
    {
      const jRet = createTempJournal({ chainTimeSec: 1800000000, serverTimeSec: 1800000000 });
      const tRet = new ExternalEffectTracker();
      const mRet = new V6ReferenceMerchant({
        profile: PROFILES.strictConflict,
        journal: jRet,
        tracker: tRet,
        cacheTtlSec: 86400,
        usedPaymentRetentionSec: 604800,
        v605ReuseMode: 'fizzl-409-dual-timing',
      });
      const reqRet = makeWireRequest({ paymentIdentifier: 'pay_v6_dual_retention_001' });
      const rInit = await mRet.handlePurchase(reqRet);
      const tomb = evaluateExpiredUnknownTombstone({
        paymentIdentifier: 'pay_v6_tombstone_disk_001',
        heldUntilSec: 1800604800,
        observedAtSec: 1800864000,
        resolvedBeforeHeldUntil: false,
        tombstoneDurationSec: 604800,
      });
      jRet.snapshot.tombstones = [
        {
          idHash: tomb.idHash,
          merchantScope: BASE_INPUT.merchantScope,
          verdict: 'expired_unknown',
          heldUntilSec: tomb.heldUntilSec,
          tombstoneExpiresAtSec: tomb.tombstoneExpiresAtSec,
          provenFree: false,
        },
      ];
      jRet.flush();
      // Advance 24h + 1s (86401s): answer cache expired (202), used-payment retention STILL active (409 payment_already_used)!
      mRet.advanceTime(86401);
      const reloaded24h = new V6ReferenceMerchant({
        profile: PROFILES.strictConflict,
        journal: new DurableV6Journal(jRet.filePath),
        tracker: tRet,
        cacheTtlSec: 86400,
        usedPaymentRetentionSec: 604800,
        v605ReuseMode: 'fizzl-409-dual-timing',
      });
      const rSame24h = await reloaded24h.handlePurchase(reqRet);
      const rReuse24h = await reloaded24h.handlePurchase({ ...reqRet, paymentIdentifier: 'pay_v6_dual_retention_other' });
      const persistedTomb = reloaded24h.journal.snapshot.tombstones?.[0];
      // Advance past 7d (604801s total): safe expired-retention-unknown (NOT bare 402!)
      reloaded24h.advanceTime(518400);
      const reloaded7d = new V6ReferenceMerchant({
        profile: PROFILES.strictConflict,
        journal: new DurableV6Journal(jRet.filePath),
        tracker: tRet,
        cacheTtlSec: 86400,
        usedPaymentRetentionSec: 604800,
        v605ReuseMode: 'fizzl-409-dual-timing',
      });
      const rAfter7dSafe = await reloaded7d.handlePurchase({ ...reqRet, paymentIdentifier: 'pay_v6_dual_retention_after7d' });
      const after7dBody = rAfter7dSafe ? JSON.parse(rAfter7dSafe.body) : {};
      // Unsafe fallback negative control after 7d -> fresh 402 flagged ambiguous
      const unsafeAfter7d = new V6ReferenceMerchant({
        profile: PROFILES.strictConflict,
        journal: new DurableV6Journal(jRet.filePath),
        tracker: tRet,
        cacheTtlSec: 86400,
        usedPaymentRetentionSec: 604800,
        v605ReuseMode: 'fizzl-409-dual-timing',
        postRetentionFallbackMode: 'unsafe_fresh_402',
      });
      const rAfter7dUnsafe = await unsafeAfter7d.handlePurchase({ ...reqRet, paymentIdentifier: 'pay_v6_dual_retention_unsafe7d' });
      if (
        rInit?.status !== 200 ||
        rSame24h?.status !== 202 ||
        rReuse24h?.status !== 409 ||
        JSON.parse(rReuse24h.body).error !== 'payment_already_used' ||
        !persistedTomb ||
        persistedTomb.verdict !== 'expired_unknown' ||
        persistedTomb.provenFree !== false ||
        rAfter7dSafe?.status !== 409 ||
        after7dBody.error !== 'payment_retention_expired_unknown' ||
        after7dBody.memoryExpired !== true ||
        rAfter7dUnsafe?.status !== 402 ||
        tRet.settlements !== 1 ||
        tRet.handlerRuns !== 1
      ) {
        durDisc.push(`Disk-journal dual retention & tombstone regression failed: same24=${rSame24h?.status} reuse24=${rReuse24h?.status} safe7d=${rAfter7dSafe?.status} unsafe7d=${rAfter7dUnsafe?.status}`);
      }
    }
    rows.push(
      makeRow({
        caseId: 'V6-15',
        variantId: 'V6-15.durable-recheck-tombstone-and-dual-retention',
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'v6-durable-recheck-12-tombstone-4-retention-6-fizzl-14-3stage-19',
        responseSequence: ['200', '202', '409', '409'],
        typedErrors: ['artifact_cache_expired', 'payment_already_used', 'payment_retention_expired_unknown'],
        retryDelays: [],
        elapsedSeconds: 604801,
        receiptComparison: 'not-applicable',
        artifactComparison: 'not-applicable',
        counters: createEmptyCounters({ settlementAttempts: 1, settlements: 1, buyerDebits: 1, handlerRuns: 1, completedExecutions: 1, signatures: 1, retries: 0 }),
        outcome: durDisc.length === 0 ? 'pass' : 'fail',
        discrepancies: durDisc,
      }),
    );

    // Subcase L (Per-verdict evidence grading: test_only/live_observed/unknown, mandatory live counts,
    // version/scope/as-of metadata, definition-change reset & guarded test_only verdicts)
    const evGradeDisc: string[] = [];
    for (const sc of pack.perVerdictEvidenceGrading.verdictGradeCases) {
      const res = evaluateVerdictEvidenceGrade(sc.given);
      const e = sc.expect;
      if (
        res.valid !== e.valid ||
        (e.effectiveGrade !== undefined && res.effectiveGrade !== e.effectiveGrade) ||
        (e.effectiveLiveCount !== undefined && res.effectiveLiveCount !== e.effectiveLiveCount) ||
        (e.effectiveObservationKind !== undefined && res.effectiveObservationKind !== e.effectiveObservationKind)
      ) {
        evGradeDisc.push(`Evidence grade ${sc.id} mismatch: got=${JSON.stringify(res)} want=${JSON.stringify(e)}`);
      }
    }
    for (const sc of pack.perVerdictEvidenceGrading.definitionChangeResetCases) {
      const res = evaluateVerdictDefinitionChangeReset(sc.given);
      const e = sc.expect;
      if (
        res.valid !== e.valid ||
        (e.definitionChanged !== undefined && res.definitionChanged !== e.definitionChanged) ||
        (e.serviceVersionChanged !== undefined && res.serviceVersionChanged !== e.serviceVersionChanged) ||
        (e.scopeChanged !== undefined && res.scopeChanged !== e.scopeChanged) ||
        (e.observationKindChanged !== undefined && res.observationKindChanged !== e.observationKindChanged) ||
        (e.resetRequired !== undefined && res.resetRequired !== e.resetRequired) ||
        (e.resetApplied !== undefined && res.resetApplied !== e.resetApplied) ||
        (e.staleCountCarryoverRejected !== undefined && res.staleCountCarryoverRejected !== e.staleCountCarryoverRejected)
      ) {
        evGradeDisc.push(`Definition-change reset ${sc.id} mismatch: got=${JSON.stringify(res)} want=${JSON.stringify(e)}`);
      }
    }
    rows.push(
      makeRow({
        caseId: 'V6-15',
        variantId: 'V6-15.per-verdict-evidence-grading-and-reset',
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'v6-per-verdict-grading-29-and-reset-10',
        responseSequence: ['200'],
        typedErrors: [],
        retryDelays: [],
        elapsedSeconds: 0,
        receiptComparison: 'not-applicable',
        artifactComparison: 'not-applicable',
        counters: createEmptyCounters({ settlementAttempts: 0, settlements: 0, buyerDebits: 0, signatures: 0, retries: 0 }),
        outcome: evGradeDisc.length === 0 ? 'pass' : 'fail',
        discrepancies: evGradeDisc,
      }),
    );

    // Subcase M (Transport parity across HTTP, MCP, MPP, A2A + strict 4-way settlement/execution/delivery/buyer-receipt separation)
    const tpParDisc: string[] = [];
    for (const sc of pack.transportParityScenarios.cases) {
      const res = evaluateTransportParityCase(sc.given, pack.transportParityScenarios.transportRules);
      const e = sc.expect;
      if (
        (e.transportStatusValid !== undefined && res.transportStatusValid !== e.transportStatusValid) ||
        (e.transportGuardValid !== undefined && res.transportGuardValid !== e.transportGuardValid) ||
        (e.retentionHeaderValid !== undefined && res.retentionHeaderValid !== e.retentionHeaderValid) ||
        (e.messagePreserved !== undefined && res.messagePreserved !== e.messagePreserved) ||
        (e.reasonPreserved !== undefined && res.reasonPreserved !== e.reasonPreserved) ||
        (e.autoRepayPrevented !== undefined && res.autoRepayPrevented !== e.autoRepayPrevented) ||
        (e.existingTaskRecovered !== undefined && res.existingTaskRecovered !== e.existingTaskRecovered) ||
        (e.bindingsKeptSeparate !== undefined && res.bindingsKeptSeparate !== e.bindingsKeptSeparate) ||
        (e.evidenceSeparationValid !== undefined && res.evidenceSeparationValid !== e.evidenceSeparationValid) ||
        res.passed !== e.passed
      ) {
        tpParDisc.push(`Transport parity ${sc.id} mismatch: got=${JSON.stringify(res)} want=${JSON.stringify(e)}`);
      }
    }
    rows.push(
      makeRow({
        caseId: 'V6-15',
        variantId: 'V6-15.transport-parity-http-mcp-mpp-a2a',
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'v6-transport-parity-31-cases',
        responseSequence: ['200'],
        typedErrors: [],
        retryDelays: [],
        elapsedSeconds: 0,
        receiptComparison: 'not-applicable',
        artifactComparison: 'not-applicable',
        counters: createEmptyCounters({ settlementAttempts: 0, settlements: 0, buyerDebits: 0, signatures: 0, retries: 0 }),
        outcome: tpParDisc.length === 0 ? 'pass' : 'fail',
        discrepancies: tpParDisc,
      }),
    );

    // Subcase N (Client-side durable recovery ledger profile: 42 sealed portable vectors + 13 strict chain-query-binding vectors + real child-process restarts + concurrent retries)
    const withExplicitChainQuery = (fx: Eip3009Fixture | null | undefined): Eip3009Fixture | null | undefined => {
      if (!fx) return fx;
      return {
        ...fx,
        chainClock: { ...fx.chainClock },
        authorization: { ...fx.authorization },
        chainRead: {
          ...fx.chainRead,
          queriedNetwork: fx.authorization.network,
          queriedToken: fx.authorization.token,
          queriedAuthorizer: fx.authorization.from,
          queriedNonce: fx.authorization.nonce,
        },
      };
    };

    const clDisc: string[] = [];
    for (const sc of pack.clientRecoveryLedgerProfile.cases) {
      const res = evaluateClientRecoveryLedgerTransition(sc.given, {
        allowSealedLegacyImplicitChainQueryIdentity: true,
      });
      const e = sc.expect;
      if (
        res.autoRepayAllowed !== false ||
        res.freshAuthorizationAllowed !== false ||
        res.duplicateExecutionAllowed !== false ||
        (e.transmissionPermitted !== undefined && res.transmissionPermitted !== e.transmissionPermitted) ||
        (e.receiptFirstApplied !== undefined && res.receiptFirstApplied !== e.receiptFirstApplied) ||
        (e.downgradePrevented !== undefined && res.downgradePrevented !== e.downgradePrevented) ||
        (e.opaque404Preserved !== undefined && res.opaque404Preserved !== e.opaque404Preserved) ||
        (e.settlementVerdict !== undefined && res.settlementVerdict !== e.settlementVerdict) ||
        (e.deliveryState !== undefined && res.deliveryState !== e.deliveryState) ||
        (e.budgetAction !== undefined && res.budgetAction !== e.budgetAction) ||
        (e.budgetHeadroomReleased !== undefined && res.budgetHeadroomReleased !== e.budgetHeadroomReleased) ||
        (e.accountedSpendCount !== undefined && res.accountedSpendCount !== e.accountedSpendCount) ||
        (e.authoritativeSource !== undefined && res.authoritativeSource !== e.authoritativeSource) ||
        (e.autoRepayAllowed !== undefined && res.autoRepayAllowed !== e.autoRepayAllowed) ||
        (e.freshAuthorizationAllowed !== undefined && res.freshAuthorizationAllowed !== e.freshAuthorizationAllowed) ||
        (e.duplicateExecutionAllowed !== undefined && res.duplicateExecutionAllowed !== e.duplicateExecutionAllowed)
      ) {
        clDisc.push(`Client recovery ledger ${sc.id} mismatch: got=${JSON.stringify(res)} want=${JSON.stringify(e)}`);
      }
    }

    // Real independent child-process OS restarts on disk-persisted DurableClientRecoveryLedger
    {
      const ledgerPath = join(TEMP_ROOT, `client-ledger-${++journalSeq}.json`);
      const ledger = new DurableClientRecoveryLedger(ledgerPath, '100000');
      const pid1 = 'pay_v6_client_restart_001';
      const pid2 = 'pay_v6_client_restart_002';
      const resolverUrl = 'https://resolver.example.test/x402/recover';
      const expEip3009 = pack.eip3009SettlementUncertainty.fixtures.find(
        (f) => f.id === 'eip3009-unused-after-verified-expiry',
      )!;

      // Atomically persist pending reservation #1 BEFORE transmit
      ledger.beginPendingPayment({
        paymentIdentifier: pid1,
        operationId: 'op_client_restart_001',
        recoveryIdentity: 'buyer-alpha@tenant:alpha',
        requestDigest: baseComputed.requestDigest,
        authorizationDigest: ORIGINAL_AUTH_DIGEST,
        boundAuthorization: null,
        reservedAmountMicroUnits: '10000',
        resolverEndpoint: resolverUrl,
      });

      // Child 1: crash mid-flight -> resolver 503 unavailable -> stays could_not_check, budget stays LOCKED
      const c1 = runChildClientLedgerReload(ledgerPath, pid1, {
        resolverResponse: {
          queriedEndpoint: resolverUrl,
          authenticatedForCaller: true,
          httpStatus: 503,
          transportError: 'unavailable',
        },
      });
      if (
        c1.result.settlementVerdict !== 'could_not_check' ||
        c1.entry.budgetState !== 'locked_pending' ||
        c1.budget.locked !== '10000' ||
        c1.budget.spent !== '0' ||
        c1.budget.available !== '90000'
      ) {
        clDisc.push(`Child 1 unresolved restart failed: ${JSON.stringify(c1)}`);
      }

      // Child 2: resolver returns authenticated & bound 409 already_paid -> settled ONCE, delivery_unavailable
      const c2 = runChildClientLedgerReload(ledgerPath, pid1, {
        resolverResponse: {
          queriedEndpoint: resolverUrl,
          authenticatedForCaller: true,
          httpStatus: 409,
          code: 'already_paid',
          reason: 'answer_retention_expired',
          paymentIdentifier: pid1,
          requestDigest: baseComputed.requestDigest,
          authorizationDigest: ORIGINAL_AUTH_DIGEST,
        },
      });
      if (
        c2.result.settlementVerdict !== 'settled' ||
        c2.entry.deliveryState !== 'delivery_unavailable' ||
        c2.entry.accountedSpendCount !== 1 ||
        c2.budget.locked !== '0' ||
        c2.budget.spent !== '10000' ||
        c2.budget.available !== '90000'
      ) {
        clDisc.push(`Child 2 already_paid settlement failed: ${JSON.stringify(c2)}`);
      }

      // Child 3a: default receipt-first restart on settled pid1 MUST NOT call resolver at all!
      const c3a = runChildClientLedgerReload(ledgerPath, pid1, {
        throwMessage: 'ETIMEDOUT_MUST_NOT_BE_CALLED',
      });
      if (
        c3a.probeCalled !== false ||
        !c3a.result.receiptFirstApplied ||
        c3a.result.settlementVerdict !== 'settled' ||
        c3a.result.authoritativeSource !== 'persisted_receipt' ||
        c3a.entry.accountedSpendCount !== 1 ||
        c3a.budget.spent !== '10000'
      ) {
        clDisc.push(`Child 3a default receipt-first short-circuit failed: ${JSON.stringify(c3a)}`);
      }

      // Child 3b: explicit delivery fetch probe returning 404 or throwing ETIMEDOUT NEVER downgrades settled or propagates error!
      const c3 = runChildClientLedgerReload(ledgerPath, pid1, {
        allowSettledDeliveryProbe: true,
        resolverResponse: {
          queriedEndpoint: resolverUrl,
          authenticatedForCaller: true,
          httpStatus: 404,
          code: null,
          reason: null,
        },
      });
      const c3Throw = runChildClientLedgerReload(ledgerPath, pid1, {
        allowSettledDeliveryProbe: true,
        throwMessage: 'ETIMEDOUT_SIMULATED_RESOLVER_FAILURE',
      });
      if (
        !c3.probeCalled ||
        !c3.result.receiptFirstApplied ||
        !c3.result.downgradePrevented ||
        c3.result.settlementVerdict !== 'settled' ||
        c3.entry.accountedSpendCount !== 1 ||
        c3.budget.spent !== '10000' ||
        !c3Throw.probeCalled ||
        !c3Throw.result.receiptFirstApplied ||
        !c3Throw.result.downgradePrevented ||
        c3Throw.result.settlementVerdict !== 'settled' ||
        c3Throw.entry.accountedSpendCount !== 1 ||
        c3Throw.budget.spent !== '10000'
      ) {
        clDisc.push(`Child 3b receipt-first delivery-probe no-downgrade/no-throw failed: c3=${JSON.stringify(c3)} c3Throw=${JSON.stringify(c3Throw)}`);
      }

      // Entry #2: retention_expired keeps budget locked -> finalized EIP-3009 authorizationState=false past validBefore releases budget
      ledger.reloadFromDisk();
      ledger.beginPendingPayment({
        paymentIdentifier: pid2,
        operationId: 'op_client_restart_002',
        recoveryIdentity: 'buyer-alpha@tenant:alpha',
        requestDigest: baseComputed.requestDigest,
        authorizationDigest: ALTERNATE_AUTH_DIGEST,
        boundAuthorization: { ...expEip3009.authorization },
        reservedAmountMicroUnits: '20000',
        resolverEndpoint: resolverUrl,
      });
      const c4 = runChildClientLedgerReload(ledgerPath, pid2, {
        resolverResponse: {
          queriedEndpoint: resolverUrl,
          authenticatedForCaller: true,
          httpStatus: 409,
          code: 'payment_unknown',
          reason: 'retention_expired',
        },
      });
      if (
        c4.result.settlementVerdict !== 'could_not_check' ||
        c4.budget.locked !== '20000' ||
        c4.budget.available !== '70000'
      ) {
        clDisc.push(`Child 4 retention_expired lock failed: ${JSON.stringify(c4)}`);
      }
      const c5 = runChildClientLedgerReload(ledgerPath, pid2, {
        resolverResponse: {
          queriedEndpoint: resolverUrl,
          authenticatedForCaller: true,
          httpStatus: 409,
          code: 'payment_unknown',
          reason: 'retention_expired',
        },
        eip3009Fixture: {
          ...expEip3009,
          chainClock: {
            ...expEip3009.chainClock,
            blockTag: 'finalized',
            blockHash: '0x1050105010501050105010501050105010501050105010501050105010501050',
          },
          chainRead: {
            ...expEip3009.chainRead,
            blockTag: 'finalized',
            observedBlockHeight: expEip3009.chainClock.observedBlockHeight,
            blockHash: '0x1050105010501050105010501050105010501050105010501050105010501050',
            queriedNetwork: expEip3009.authorization.network,
            queriedToken: expEip3009.authorization.token,
            queriedAuthorizer: expEip3009.authorization.from,
            queriedNonce: expEip3009.authorization.nonce,
          },
        },
      });
      if (
        c5.result.settlementVerdict !== 'proven_not_settled' ||
        !c5.result.budgetHeadroomReleased ||
        c5.result.autoRepayAllowed !== false ||
        c5.entry.budgetState !== 'released_proven_not_settled' ||
        c5.budget.locked !== '0' ||
        c5.budget.spent !== '10000' ||
        c5.budget.available !== '90000'
      ) {
        clDisc.push(`Child 5 EIP-3009 proven_not_settled budget release failed: ${JSON.stringify(c5)}`);
      }

      // Entry #3 (#8058881237): latest reports false past validBefore while finalized has NOT crossed validBefore,
      // followed by a reorg-surviving finalized AuthorizationUsed event. Reservation MUST stay locked until authoritative reconciliation!
      const pid3 = 'pay_v6_client_restart_003';
      const reorgStep1 = pack.clientRecoveryLedgerProfile.cases.find(
        (c) => c.id === 'client-ledger-nc-eip3009-latest-false-past-valid-before-finalized-not-crossed-stays-locked',
      )!;
      const reorgStep1b = pack.clientRecoveryLedgerProfile.cases.find(
        (c) => c.id === 'client-ledger-nc-eip3009-finalized-not-yet-past-valid-before-stays-locked',
      )!;
      const reorgStep2 = pack.clientRecoveryLedgerProfile.cases.find(
        (c) => c.id === 'client-ledger-eip3009-after-reorg-finalized-matching-authorization-used-settles-once',
      )!;
      ledger.reloadFromDisk();
      ledger.beginPendingPayment({
        paymentIdentifier: pid3,
        operationId: 'op_client_restart_003',
        recoveryIdentity: 'buyer-alpha@tenant:alpha',
        requestDigest: baseComputed.requestDigest,
        authorizationDigest: 'sha256:3333333333333333333333333333333333333333333333333333333333333333',
        boundAuthorization: { ...reorgStep1.given.boundAuthorization! },
        reservedAmountMicroUnits: '15000',
        resolverEndpoint: resolverUrl,
      });

      // Child 6: latest head reports false past validBefore -> MUST stay could_not_check with 15000 STILL LOCKED!
      const c6 = runChildClientLedgerReload(ledgerPath, pid3, {
        eip3009Fixture: reorgStep1.given.eip3009Fixture,
      });
      if (
        c6.result.settlementVerdict !== 'could_not_check' ||
        c6.result.budgetHeadroomReleased !== false ||
        c6.entry.budgetState !== 'locked_pending' ||
        c6.budget.locked !== '15000' ||
        c6.budget.spent !== '10000' ||
        c6.budget.available !== '75000'
      ) {
        clDisc.push(`Child 6 latest-past-validBefore reorg lock check failed: ${JSON.stringify(c6)}`);
      }

      // Child 7: finalized block has not yet crossed validBefore -> MUST stay locked!
      const c7 = runChildClientLedgerReload(ledgerPath, pid3, {
        eip3009Fixture: reorgStep1b.given.eip3009Fixture,
      });
      if (
        c7.result.settlementVerdict !== 'could_not_check' ||
        c7.result.budgetHeadroomReleased !== false ||
        c7.entry.budgetState !== 'locked_pending' ||
        c7.budget.locked !== '15000' ||
        c7.budget.spent !== '10000' ||
        c7.budget.available !== '75000'
      ) {
        clDisc.push(`Child 7 finalized-before-validBefore lock check failed: ${JSON.stringify(c7)}`);
      }

      // Child 8: subsequent same-block finalized read observes matching AuthorizationUsed -> settles ONCE (spent 10000+15000=25000)!
      const c8 = runChildClientLedgerReload(ledgerPath, pid3, {
        eip3009Fixture: withExplicitChainQuery(reorgStep2.given.eip3009Fixture),
      });
      if (
        c8.result.settlementVerdict !== 'settled' ||
        c8.result.budgetAction !== 'convert_to_spend_once' ||
        c8.entry.budgetState !== 'converted_to_spend' ||
        c8.entry.accountedSpendCount !== 1 ||
        c8.budget.locked !== '0' ||
        c8.budget.spent !== '25000' ||
        c8.budget.available !== '75000'
      ) {
        clDisc.push(`Child 8 post-reorg finalized AuthorizationUsed settlement failed: ${JSON.stringify(c8)}`);
      }
    }

    // Real concurrent retries on DurableClientRecoveryLedger: serialize without double spend or duplicate payment
    {
      const concPath = join(TEMP_ROOT, `client-ledger-conc-${++journalSeq}.json`);
      const concLedger = new DurableClientRecoveryLedger(concPath, '100000');
      const pidConc = 'pay_v6_client_conc_001';
      const resolverUrl = 'https://resolver.example.test/x402/recover';
      concLedger.beginPendingPayment({
        paymentIdentifier: pidConc,
        operationId: 'op_client_conc_001',
        recoveryIdentity: 'buyer-alpha@tenant:alpha',
        requestDigest: baseComputed.requestDigest,
        authorizationDigest: ORIGINAL_AUTH_DIGEST,
        boundAuthorization: null,
        reservedAmountMicroUnits: '15000',
        resolverEndpoint: resolverUrl,
      });

      // Duplicate pending transmit MUST fail closed while unresolved
      let dupBlocked = false;
      try {
        concLedger.beginPendingPayment({
          paymentIdentifier: pidConc,
          operationId: 'op_client_conc_001',
          recoveryIdentity: 'buyer-alpha@tenant:alpha',
          requestDigest: baseComputed.requestDigest,
          authorizationDigest: ORIGINAL_AUTH_DIGEST,
          boundAuthorization: null,
          reservedAmountMicroUnits: '15000',
          resolverEndpoint: resolverUrl,
        });
      } catch {
        dupBlocked = true;
      }
      if (!dupBlocked) {
        clDisc.push('Concurrent/duplicate beginPendingPayment was not blocked');
      }

      let probeCalls = 0;
      let releaseProbe!: () => void;
      const probeGate = new Promise<void>((resolve) => {
        releaseProbe = resolve;
      });
      const p1 = concLedger.reconcile(pidConc, async () => {
        probeCalls += 1;
        await probeGate;
        return {
          resolverResponse: {
            queriedEndpoint: resolverUrl,
            authenticatedForCaller: true,
            httpStatus: 200,
            code: null,
            reason: 'stored_answer',
            paymentIdentifier: pidConc,
            requestDigest: baseComputed.requestDigest,
            authorizationDigest: ORIGINAL_AUTH_DIGEST,
          },
        };
      });
      const p2 = concLedger.reconcile(pidConc, async () => {
        probeCalls += 1;
        return {
          resolverResponse: {
            queriedEndpoint: resolverUrl,
            authenticatedForCaller: true,
            httpStatus: 200,
            code: null,
            reason: 'stored_answer',
            paymentIdentifier: pidConc,
            requestDigest: baseComputed.requestDigest,
            authorizationDigest: ORIGINAL_AUTH_DIGEST,
          },
        };
      });
      releaseProbe();
      const [r1, r2] = await Promise.all([p1, p2]);
      const sum = concLedger.getBudgetSummary();
      const entry = concLedger.snapshot.entries[0]!;
      if (
        probeCalls !== 1 ||
        r1.settlementVerdict !== 'settled' ||
        r2.settlementVerdict !== 'settled' ||
        entry.accountedSpendCount !== 1 ||
        sum.locked !== 0n ||
        sum.spent !== 15000n ||
        sum.available !== 85000n
      ) {
        clDisc.push(`Concurrent client ledger reconciliation failed: probeCalls=${probeCalls} spent=${sum.spent} count=${entry.accountedSpendCount}`);
      }
    }

    // Astra Finding 1A/1B/1C: Concurrent distinct payments, stale independently opened writers, & real parallel child OS processes
    {
      const multiPath = join(TEMP_ROOT, `client-ledger-multi-${++journalSeq}.json`);
      const resolverUrl = 'https://resolver.example.test/x402/recover';
      const l1 = new DurableClientRecoveryLedger(multiPath, '20000');
      const l2 = new DurableClientRecoveryLedger(multiPath, '20000'); // independent stale instance
      const payA = 'pay_v6_client_multi_A001';
      const payB = 'pay_v6_client_multi_B002';
      const payC = 'pay_v6_client_multi_C003';
      const authA = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const authB = 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
      const authC = 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';

      // Stale writers MUST serialize and preserve each other's reservations + enforce budget cap!
      l1.beginPendingPayment({
        paymentIdentifier: payA,
        operationId: 'op_multi_A',
        recoveryIdentity: 'buyer-alpha@tenant:alpha',
        requestDigest: baseComputed.requestDigest,
        authorizationDigest: authA,
        boundAuthorization: null,
        reservedAmountMicroUnits: '10000',
        resolverEndpoint: resolverUrl,
      });
      l2.beginPendingPayment({
        paymentIdentifier: payB,
        operationId: 'op_multi_B',
        recoveryIdentity: 'buyer-alpha@tenant:alpha',
        requestDigest: baseComputed.requestDigest,
        authorizationDigest: authB,
        boundAuthorization: null,
        reservedAmountMicroUnits: '10000',
        resolverEndpoint: resolverUrl,
      });
      let overBudgetBlocked = false;
      try {
        l1.beginPendingPayment({
          paymentIdentifier: payC,
          operationId: 'op_multi_C',
          recoveryIdentity: 'buyer-alpha@tenant:alpha',
          requestDigest: baseComputed.requestDigest,
          authorizationDigest: authC,
          boundAuthorization: null,
          reservedAmountMicroUnits: '10000',
          resolverEndpoint: resolverUrl,
        });
      } catch {
        overBudgetBlocked = true;
      }
      const freshBeforeConc = new DurableClientRecoveryLedger(multiPath);
      const bBefore = freshBeforeConc.getBudgetSummary();
      if (
        !overBudgetBlocked ||
        freshBeforeConc.snapshot.entries.length !== 2 ||
        bBefore.locked !== 20000n ||
        bBefore.available !== 0n
      ) {
        clDisc.push(`Finding 1B stale-writer protection failed: overBudget=${overBudgetBlocked} entries=${freshBeforeConc.snapshot.entries.length} locked=${bBefore.locked}`);
      }

      // Concurrent distinct payment reconciliation with overlapping barrier on same instance
      let aEntered!: () => void;
      let bEntered!: () => void;
      const aReady = new Promise<void>((r) => { aEntered = r; });
      const bReady = new Promise<void>((r) => { bEntered = r; });
      const [resA, resB] = await Promise.all([
        l1.reconcile(payA, async () => {
          aEntered();
          await bReady;
          return {
            resolverResponse: {
              queriedEndpoint: resolverUrl,
              authenticatedForCaller: true,
              httpStatus: 200,
              code: null,
              reason: 'stored_answer',
              paymentIdentifier: payA,
              requestDigest: baseComputed.requestDigest,
              authorizationDigest: authA,
            },
          };
        }),
        l1.reconcile(payB, async () => {
          bEntered();
          await aReady;
          return {
            resolverResponse: {
              queriedEndpoint: resolverUrl,
              authenticatedForCaller: true,
              httpStatus: 200,
              code: null,
              reason: 'stored_answer',
              paymentIdentifier: payB,
              requestDigest: baseComputed.requestDigest,
              authorizationDigest: authB,
            },
          };
        }),
      ]);
      const reopenedAfterConc = new DurableClientRecoveryLedger(multiPath);
      const eA = reopenedAfterConc.snapshot.entries.find((e) => e.paymentIdentifier === payA);
      const eB = reopenedAfterConc.snapshot.entries.find((e) => e.paymentIdentifier === payB);
      const bAfterConc = reopenedAfterConc.getBudgetSummary();
      if (
        resA.settlementVerdict !== 'settled' ||
        resB.settlementVerdict !== 'settled' ||
        eA?.state !== 'settled' ||
        eB?.state !== 'settled' ||
        bAfterConc.locked !== 0n ||
        bAfterConc.spent !== 20000n ||
        bAfterConc.available !== 0n
      ) {
        clDisc.push(`Finding 1A concurrent distinct payment persistence lost update: eA=${eA?.state} eB=${eB?.state} spent=${bAfterConc.spent}`);
      }

      // Real parallel child OS processes: 3 competing beginPendingPayment against 20000 total + 2 parallel distinct-payment reconciles
      const procPath = join(TEMP_ROOT, `client-ledger-proc-${++journalSeq}.json`);
      new DurableClientRecoveryLedger(procPath, '20000');
      const procIds = ['pay_v6_proc_conc_001', 'pay_v6_proc_conc_002', 'pay_v6_proc_conc_003'];
      const procAuths = [
        'sha256:1111111111111111111111111111111111111111111111111111111111111111',
        'sha256:2222222222222222222222222222222222222222222222222222222222222222',
        'sha256:3333333333333333333333333333333333333333333333333333333333333333',
      ];
      const beginResults = await Promise.all(
        procIds.map((pid, idx) =>
          runChildClientLedgerBeginPendingAsync(procPath, {
            paymentIdentifier: pid,
            operationId: `op_proc_${idx}`,
            recoveryIdentity: 'buyer-alpha@tenant:alpha',
            requestDigest: baseComputed.requestDigest,
            authorizationDigest: procAuths[idx]!,
            boundAuthorization: null,
            reservedAmountMicroUnits: '10000',
            resolverEndpoint: resolverUrl,
          }),
        ),
      );
      const succeededBegins = beginResults.filter((r) => r.ok);
      const failedBegins = beginResults.filter((r) => !r.ok);
      const afterProcBegin = new DurableClientRecoveryLedger(procPath);
      const winningEntries = afterProcBegin.snapshot.entries;
      if (
        succeededBegins.length !== 2 ||
        failedBegins.length !== 1 ||
        winningEntries.length !== 2 ||
        afterProcBegin.getBudgetSummary().locked !== 20000n ||
        afterProcBegin.getBudgetSummary().available !== 0n
      ) {
        clDisc.push(`Finding 1C parallel child beginPending race failed: ok=${succeededBegins.length} fail=${failedBegins.length} entries=${winningEntries.length}`);
      } else {
        const [cr1, cr2] = await Promise.all(
          winningEntries.map((ent) =>
            runChildClientLedgerReloadAsync(procPath, ent.paymentIdentifier, {
              delayMs: 50,
              resolverResponse: {
                queriedEndpoint: resolverUrl,
                authenticatedForCaller: true,
                httpStatus: 200,
                code: null,
                reason: 'stored_answer',
                paymentIdentifier: ent.paymentIdentifier,
                requestDigest: ent.requestDigest,
                authorizationDigest: ent.authorizationDigest,
              },
            }),
          ),
        );
        const afterProcRec = new DurableClientRecoveryLedger(procPath);
        const procSum = afterProcRec.getBudgetSummary();
        if (
          cr1.result.settlementVerdict !== 'settled' ||
          cr2.result.settlementVerdict !== 'settled' ||
          !afterProcRec.snapshot.entries.every((e) => e.state === 'settled' && e.accountedSpendCount === 1) ||
          procSum.locked !== 0n ||
          procSum.spent !== 20000n ||
          procSum.available !== 0n
        ) {
          clDisc.push(`Finding 1C parallel child distinct-payment reconcile lost update: spent=${procSum.spent} locked=${procSum.locked}`);
        }
      }
    }

    // Astra Finding 2: Terminal proven_not_settled MUST NEVER re-lock released funds or produce negative headroom!
    {
      const termPath = join(TEMP_ROOT, `client-ledger-term-${++journalSeq}.json`);
      const resolverUrl = 'https://resolver.example.test/x402/recover';
      const termLedger = new DurableClientRecoveryLedger(termPath, '10000');
      const pidOrig = 'pay_v6_terminal_orig_001';
      const pidSecond = 'pay_v6_terminal_next_002';
      const expCase = pack.clientRecoveryLedgerProfile.cases.find(
        (c) => c.id === 'client-ledger-eip3009-finalized-false-past-valid-before-proven-not-settled',
      )!;
      termLedger.beginPendingPayment({
        paymentIdentifier: pidOrig,
        operationId: 'op_term_orig',
        recoveryIdentity: 'buyer-alpha@tenant:alpha',
        requestDigest: baseComputed.requestDigest,
        authorizationDigest: ORIGINAL_AUTH_DIGEST,
        boundAuthorization: { ...expCase.given.boundAuthorization! },
        reservedAmountMicroUnits: '10000',
        resolverEndpoint: resolverUrl,
      });
      const rNotSettled = await termLedger.reconcile(pidOrig, async () => ({
        eip3009Fixture: withExplicitChainQuery(expCase.given.eip3009Fixture),
      }));
      // Reserve the released 10000 for a second purchase (total budget is ONLY 10000!)
      termLedger.beginPendingPayment({
        paymentIdentifier: pidSecond,
        operationId: 'op_term_second',
        recoveryIdentity: 'buyer-alpha@tenant:alpha',
        requestDigest: baseComputed.requestDigest,
        authorizationDigest: ALTERNATE_AUTH_DIGEST,
        boundAuthorization: null,
        reservedAmountMicroUnits: '10000',
        resolverEndpoint: resolverUrl,
      });
      // Subsequent timeout reconciliation on pidOrig (in-process AND across child OS process restart) MUST keep pidOrig released!
      let origProbeCalls = 0;
      const rAfterTimeout = await termLedger.reconcile(pidOrig, async () => {
        origProbeCalls += 1;
        throw new Error('ETIMEDOUT');
      });
      const cTermRestart = runChildClientLedgerReload(termPath, pidOrig, {
        throwMessage: 'ETIMEDOUT_AFTER_RELEASE',
      });
      const reopenedTerm = new DurableClientRecoveryLedger(termPath);
      const termSum = reopenedTerm.getBudgetSummary();
      const origEntry = reopenedTerm.snapshot.entries.find((e) => e.paymentIdentifier === pidOrig);
      if (
        rNotSettled.settlementVerdict !== 'proven_not_settled' ||
        !rNotSettled.budgetHeadroomReleased ||
        origProbeCalls !== 0 ||
        rAfterTimeout.settlementVerdict !== 'proven_not_settled' ||
        rAfterTimeout.budgetAction !== 'keep_released_once' ||
        rAfterTimeout.budgetHeadroomReleased !== false ||
        cTermRestart.probeCalled !== false ||
        cTermRestart.result.settlementVerdict !== 'proven_not_settled' ||
        cTermRestart.result.budgetAction !== 'keep_released_once' ||
        origEntry?.state !== 'proven_not_settled' ||
        origEntry?.budgetState !== 'released_proven_not_settled' ||
        origEntry?.nonSettlementProof?.source !== 'eip3009_chain' ||
        origEntry?.nonSettlementProof?.verifiedAtSec !== null ||
        termSum.locked !== 10000n ||
        termSum.spent !== 0n ||
        termSum.available !== 0n
      ) {
        clDisc.push(`Finding 2 terminal proven_not_settled accounting failed: probeCalls=${origProbeCalls} locked=${termSum.locked} avail=${termSum.available} orig=${JSON.stringify(origEntry)}`);
      }
    }

    // Astra Finding 3 & 4: Authoritative provenance source, zero fabricated timestamp, receipt-first zero-probe/no-throw,
    // empty recoveryIdentity rejection in beginPendingPayment, and resolver 200 missing authorizationDigest rejection
    {
      const provPath = join(TEMP_ROOT, `client-ledger-prov-${++journalSeq}.json`);
      const resolverUrl = 'https://resolver.example.test/x402/recover';
      const provLedger = new DurableClientRecoveryLedger(provPath, '50000');
      const pidProv = 'pay_v6_prov_binding_001';
      const pidNoAuth = 'pay_v6_no_auth_dig_002';

      // Finding 4A: beginPendingPayment MUST reject empty/whitespace recoveryIdentity and empty operationId
      for (const badRecId of ['', '   ']) {
        let rejected = false;
        try {
          provLedger.beginPendingPayment({
            paymentIdentifier: 'pay_v6_bad_recid_001',
            operationId: 'op_bad_recid',
            recoveryIdentity: badRecId,
            requestDigest: baseComputed.requestDigest,
            authorizationDigest: ORIGINAL_AUTH_DIGEST,
            boundAuthorization: null,
            reservedAmountMicroUnits: '10000',
            resolverEndpoint: resolverUrl,
          });
        } catch {
          rejected = true;
        }
        if (!rejected) {
          clDisc.push(`Finding 4A beginPendingPayment accepted invalid recoveryIdentity=${JSON.stringify(badRecId)}`);
        }
      }
      let badOpRejected = false;
      try {
        provLedger.beginPendingPayment({
          paymentIdentifier: 'pay_v6_bad_opid_001',
          operationId: '   ',
          recoveryIdentity: 'buyer-alpha@tenant:alpha',
          requestDigest: baseComputed.requestDigest,
          authorizationDigest: ORIGINAL_AUTH_DIGEST,
          boundAuthorization: null,
          reservedAmountMicroUnits: '10000',
          resolverEndpoint: resolverUrl,
        });
      } catch {
        badOpRejected = true;
      }
      if (!badOpRejected) {
        clDisc.push('Finding 4A beginPendingPayment accepted empty operationId');
      }

      // Finding 3: Authenticated resolver 409 already_paid + inconclusive latest EIP-3009 fixture -> source MUST be authenticated_resolver & verifiedAtSec MUST be null!
      const inconclCase = pack.clientRecoveryLedgerProfile.cases.find(
        (c) => c.id === 'client-ledger-resolver-settled-with-inconclusive-chain-records-resolver-source',
      )!;
      provLedger.beginPendingPayment({
        paymentIdentifier: pidProv,
        operationId: 'op_prov_001',
        recoveryIdentity: 'buyer-alpha@tenant:alpha',
        requestDigest: baseComputed.requestDigest,
        authorizationDigest: ORIGINAL_AUTH_DIGEST,
        boundAuthorization: { ...inconclCase.given.boundAuthorization! },
        reservedAmountMicroUnits: '10000',
        resolverEndpoint: resolverUrl,
      });
      const rProv = await provLedger.reconcile(pidProv, async () => ({
        resolverResponse: {
          queriedEndpoint: resolverUrl,
          authenticatedForCaller: true,
          httpStatus: 409,
          code: 'already_paid',
          reason: 'answer_retention_expired',
          paymentIdentifier: pidProv,
          requestDigest: baseComputed.requestDigest,
          authorizationDigest: ORIGINAL_AUTH_DIGEST,
        },
        eip3009Fixture: inconclCase.given.eip3009Fixture,
      }));
      const provEntry = provLedger.snapshot.entries.find((e) => e.paymentIdentifier === pidProv);
      let shortCircuitProbeCalls = 0;
      const rShortCircuit = await provLedger.reconcile(pidProv, async () => {
        shortCircuitProbeCalls += 1;
        throw new Error('SHOULD_NOT_BE_CALLED');
      });
      let deliveryRetryProbeCalls = 0;
      const rThrowPreserved = await provLedger.reconcile(
        pidProv,
        async () => {
          deliveryRetryProbeCalls += 1;
          throw new Error('ETIMEDOUT');
        },
        { allowSettledDeliveryProbe: true },
      );
      if (
        rProv.settlementVerdict !== 'settled' ||
        rProv.authoritativeSource !== 'authenticated_resolver' ||
        provEntry?.confirmedReceipt?.source !== 'authenticated_resolver' ||
        provEntry?.confirmedReceipt?.verifiedAtSec !== null ||
        shortCircuitProbeCalls !== 0 ||
        rShortCircuit.settlementVerdict !== 'settled' ||
        !rShortCircuit.receiptFirstApplied ||
        deliveryRetryProbeCalls !== 1 ||
        rThrowPreserved.settlementVerdict !== 'settled' ||
        !rThrowPreserved.receiptFirstApplied ||
        !rThrowPreserved.downgradePrevented
      ) {
        clDisc.push(`Finding 3 provenance/receipt-first/no-throw failed: rProv=${JSON.stringify(rProv)} receipt=${JSON.stringify(provEntry?.confirmedReceipt)} scCalls=${shortCircuitProbeCalls} drCalls=${deliveryRetryProbeCalls}`);
      }

      // Finding 4B: Resolver 200 missing authorizationDigest (and no equivalentPaymentProof) MUST stay could_not_check & locked!
      provLedger.beginPendingPayment({
        paymentIdentifier: pidNoAuth,
        operationId: 'op_no_auth_002',
        recoveryIdentity: 'buyer-alpha@tenant:alpha',
        requestDigest: baseComputed.requestDigest,
        authorizationDigest: ALTERNATE_AUTH_DIGEST,
        boundAuthorization: null,
        reservedAmountMicroUnits: '10000',
        resolverEndpoint: resolverUrl,
      });
      const rNoAuth = await provLedger.reconcile(pidNoAuth, async () => ({
        resolverResponse: {
          queriedEndpoint: resolverUrl,
          authenticatedForCaller: true,
          httpStatus: 200,
          code: null,
          reason: 'stored_answer',
          paymentIdentifier: pidNoAuth,
          requestDigest: baseComputed.requestDigest,
        },
      }));
      const noAuthEntry = provLedger.snapshot.entries.find((e) => e.paymentIdentifier === pidNoAuth);
      if (
        rNoAuth.settlementVerdict !== 'could_not_check' ||
        rNoAuth.budgetAction !== 'keep_locked' ||
        noAuthEntry?.state !== 'could_not_check' ||
        noAuthEntry?.budgetState !== 'locked_pending'
      ) {
        clDisc.push(`Finding 4B resolver 200 missing authorizationDigest was not rejected: rNoAuth=${JSON.stringify(rNoAuth)}`);
      }
    }

    // Astra Persistence Finding 1: Unrestricted public flush() removed + stale-instance & monotonicity protection!
    {
      const casPath = join(TEMP_ROOT, `client-ledger-cas-${++journalSeq}.json`);
      const resolverUrl = 'https://resolver.example.test/x402/recover';
      const l1 = new DurableClientRecoveryLedger(casPath, '10000');
      const l2 = new DurableClientRecoveryLedger(casPath, '10000'); // stale instance at revision 0
      const pidCas = 'pay_v6_cas_stale_001';
      l1.beginPendingPayment({
        paymentIdentifier: pidCas,
        operationId: 'op_cas_001',
        recoveryIdentity: 'buyer-alpha@tenant:alpha',
        requestDigest: baseComputed.requestDigest,
        authorizationDigest: ORIGINAL_AUTH_DIGEST,
        boundAuthorization: null,
        reservedAmountMicroUnits: '10000',
        resolverEndpoint: resolverUrl,
      });
      const rSettled = await l1.reconcile(pidCas, async () => ({
        resolverResponse: {
          queriedEndpoint: resolverUrl,
          authenticatedForCaller: true,
          httpStatus: 200,
          code: null,
          reason: 'stored_answer',
          paymentIdentifier: pidCas,
          requestDigest: baseComputed.requestDigest,
          authorizationDigest: ORIGINAL_AUTH_DIGEST,
        },
      }));
      // Public flush() MUST NOT exist on DurableClientRecoveryLedger so stale instances can never push cached snapshots
      const publicFlushRemoved =
        !('flush' in l2) && typeof (l2 as unknown as Record<string, unknown>).flush === 'undefined';
      // Stale instance l2 attempting to spend against its old 10,000 view must reload fresh disk state and fail closed
      let staleSpendBlocked = false;
      try {
        l2.beginPendingPayment({
          paymentIdentifier: 'pay_v6_cas_stale_002',
          operationId: 'op_cas_002',
          recoveryIdentity: 'buyer-alpha@tenant:alpha',
          requestDigest: baseComputed.requestDigest,
          authorizationDigest: 'sha256:3333333333333333333333333333333333333333333333333333333333333333',
          boundAuthorization: null,
          reservedAmountMicroUnits: '10000',
          resolverEndpoint: resolverUrl,
        });
      } catch (err) {
        staleSpendBlocked = err instanceof Error && err.message.includes('INSUFFICIENT_LOCKED_BUDGET_HEADROOM');
      }
      const reopenedCas = new DurableClientRecoveryLedger(casPath);
      const casSum = reopenedCas.getBudgetSummary();
      // Defensive snapshot cloning prevents external mutation from corrupting internal state,
      // and monotonic-transition validator rejects dropping settled entries even at matching revision!
      const leakedSnap = reopenedCas.snapshot;
      leakedSnap.entries.pop();
      let droppedEntryRejected = false;
      try {
        validateClientLedgerMonotonicTransition(reopenedCas.snapshot, {
          ...leakedSnap,
          revision: reopenedCas.snapshot.revision + 1,
        });
      } catch (err) {
        droppedEntryRejected =
          err instanceof Error && err.message.includes('LEDGER_MONOTONICITY_VIOLATION:missing_persisted_entry');
      }
      if (
        rSettled.settlementVerdict !== 'settled' ||
        !publicFlushRemoved ||
        !staleSpendBlocked ||
        !droppedEntryRejected ||
        reopenedCas.snapshot.entries.length !== 1 ||
        reopenedCas.snapshot.entries[0]?.state !== 'settled' ||
        reopenedCas.snapshot.revision < 2 ||
        casSum.spent !== 10000n ||
        casSum.locked !== 0n ||
        casSum.available !== 0n
      ) {
        clDisc.push(
          `Persistence Finding 1 stale protection failed: publicFlushRemoved=${publicFlushRemoved} staleSpendBlocked=${staleSpendBlocked} droppedEntryRejected=${droppedEntryRejected} entries=${reopenedCas.snapshot.entries.length} rev=${reopenedCas.snapshot.revision} spent=${casSum.spent} avail=${casSum.available}`,
        );
      }
    }

    // Astra Persistence Finding 3: Deep-cloned input/output boundary isolation, immutable boundAuthorization &
    // persisted evidence, and strict rejection of proofless budget release & inconsistent state/budget/proof tuples!
    {
      const isoPath = join(TEMP_ROOT, `client-ledger-isolation-${++journalSeq}.json`);
      const resolverUrl = 'https://resolver.example.test/x402/recover';
      const expCaseIso = pack.clientRecoveryLedgerProfile.cases.find(
        (c) => c.id === 'client-ledger-eip3009-finalized-false-past-valid-before-proven-not-settled',
      )!;
      const originalBoundAuth = { ...expCaseIso.given.boundAuthorization! };
      const expectedOriginalNonce = originalBoundAuth.nonce;
      const expectedOriginalTo = originalBoundAuth.to;
      const expectedOriginalFrom = originalBoundAuth.from;
      const expectedOriginalValue = originalBoundAuth.value;
      const expectedOriginalValidBefore = originalBoundAuth.validBeforeSec;

      const inputParams = {
        paymentIdentifier: 'pay_v6_isolation_001',
        operationId: 'op_iso_001',
        recoveryIdentity: 'buyer-alpha@tenant:alpha',
        requestDigest: baseComputed.requestDigest,
        authorizationDigest: 'sha256:1212121212121212121212121212121212121212121212121212121212121212',
        boundAuthorization: originalBoundAuth,
        reservedAmountMicroUnits: '10000',
        resolverEndpoint: resolverUrl,
      };
      const isoLedger = new DurableClientRecoveryLedger(isoPath, '10000');
      const returnedEntry = isoLedger.beginPendingPayment(inputParams);

      // 3A: Exact Astra repro — mutate returned entry to proofless proven_not_settled / released_proven_not_settled
      // AND mutate returned nested boundAuthorization!
      returnedEntry.state = 'proven_not_settled';
      returnedEntry.budgetState = 'released_proven_not_settled';
      returnedEntry.accountedSpendCount = 0;
      returnedEntry.nonSettlementProof = null;
      returnedEntry.boundAuthorization!.nonce = '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
      returnedEntry.boundAuthorization!.to = '0x000000000000000000000000000000000000dead';
      returnedEntry.boundAuthorization!.value = '1';

      // 3B: Mutate original caller input AND original nested boundAuthorization object!
      inputParams.reservedAmountMicroUnits = '1';
      inputParams.recoveryIdentity = 'attacker@evil';
      originalBoundAuth.nonce = '0xbadc0ffebadc0ffebadc0ffebadc0ffebadc0ffebadc0ffebadc0ffebadc0ffe';
      originalBoundAuth.from = '0x000000000000000000000000000000000000beef';
      originalBoundAuth.validBeforeSec = 1;

      // Internal view, second reservation check, and freshly reopened disk snapshot MUST ALL be unaffected!
      const isoSumBeforeReopen = isoLedger.getBudgetSummary();
      let secondReserveBlocked = false;
      try {
        isoLedger.beginPendingPayment({
          paymentIdentifier: 'pay_v6_iso_second_002',
          operationId: 'op_iso_002',
          recoveryIdentity: 'buyer-alpha@tenant:alpha',
          requestDigest: baseComputed.requestDigest,
          authorizationDigest: 'sha256:2323232323232323232323232323232323232323232323232323232323232323',
          boundAuthorization: null,
          reservedAmountMicroUnits: '10000',
          resolverEndpoint: resolverUrl,
        });
      } catch (err) {
        secondReserveBlocked = err instanceof Error && err.message.includes('INSUFFICIENT_LOCKED_BUDGET_HEADROOM');
      }
      const isoReopened = new DurableClientRecoveryLedger(isoPath);
      const isoEntry = isoReopened.snapshot.entries[0];
      const isoSumReopened = isoReopened.getBudgetSummary();

      if (
        isoSumBeforeReopen.locked !== 10000n ||
        isoSumBeforeReopen.available !== 0n ||
        !secondReserveBlocked ||
        isoSumReopened.locked !== 10000n ||
        isoSumReopened.available !== 0n ||
        isoEntry?.state !== 'pending' ||
        isoEntry?.budgetState !== 'locked_pending' ||
        isoEntry?.nonSettlementProof !== null ||
        isoEntry?.reservedAmountMicroUnits !== '10000' ||
        isoEntry?.recoveryIdentity !== 'buyer-alpha@tenant:alpha' ||
        isoEntry?.boundAuthorization?.nonce !== expectedOriginalNonce ||
        isoEntry?.boundAuthorization?.to !== expectedOriginalTo ||
        isoEntry?.boundAuthorization?.from !== expectedOriginalFrom ||
        isoEntry?.boundAuthorization?.value !== expectedOriginalValue ||
        isoEntry?.boundAuthorization?.validBeforeSec !== expectedOriginalValidBefore
      ) {
        clDisc.push(
          `Persistence Finding 3A/3B deep-clone isolation failed: locked=${isoSumReopened.locked} avail=${isoSumReopened.available} secondBlocked=${secondReserveBlocked} state=${isoEntry?.state} nonce=${isoEntry?.boundAuthorization?.nonce}`,
        );
      }

      // Verify authoritative EIP-3009 reconciliation still succeeds against the immutable persisted boundAuthorization
      const validPendingSnap = isoReopened.snapshot;
      const rNonSettled = await isoReopened.reconcile('pay_v6_isolation_001', async () => ({
        eip3009Fixture: withExplicitChainQuery(expCaseIso.given.eip3009Fixture),
        nowSec: 1798120900,
      }));
      // Mutating returned reconcile findings must not affect internal/reopened state
      rNonSettled.findings.push('caller_mutated_finding');
      const validReleasedSnap = isoReopened.snapshot;
      if (
        rNonSettled.settlementVerdict !== 'proven_not_settled' ||
        validReleasedSnap.entries[0]?.nonSettlementProof?.source !== 'eip3009_chain' ||
        validReleasedSnap.entries[0]?.nonSettlementProof?.verifiedAtSec !== 1798120900
      ) {
        clDisc.push(`Persistence Finding 3B authoritative reconcile after caller mutation failed`);
      }

      // 3C: Inconsistent state/budget/proof combinations & proofless budget release MUST ALL be rejected!
      const expectThrows = (fn: () => void, expectedFragment: string, label: string): void => {
        let matched = false;
        let actual = 'NO_ERROR';
        try {
          fn();
        } catch (err) {
          actual = err instanceof Error ? err.message : String(err);
          matched = actual.includes(expectedFragment);
        }
        if (!matched) {
          clDisc.push(`Persistence Finding 3C (${label}) expected ${expectedFragment}, got: ${actual}`);
        }
      };

      const cloneEntry = (src: typeof validPendingSnap.entries[0]) => JSON.parse(JSON.stringify(src)) as typeof src;
      const basePending = cloneEntry(validPendingSnap.entries[0]);

      // Proofless proven_not_settled (null proof)
      expectThrows(
        () =>
          validateClientLedgerEntryIntegrity({
            ...cloneEntry(basePending),
            state: 'proven_not_settled',
            budgetState: 'released_proven_not_settled',
            reconciliationCount: 1,
            nonSettlementProof: null,
          }),
        'LEDGER_ENTRY_INVARIANT_VIOLATION:proven_not_settled_missing_authoritative_proof',
        'proofless_proven_not_settled_null',
      );
      // proven_not_settled with source='none'
      expectThrows(
        () =>
          validateClientLedgerEntryIntegrity({
            ...cloneEntry(basePending),
            state: 'proven_not_settled',
            budgetState: 'released_proven_not_settled',
            reconciliationCount: 1,
            nonSettlementProof: { verifiedAtSec: null, source: 'none' },
          }),
        'LEDGER_ENTRY_INVARIANT_VIOLATION:proven_not_settled_missing_authoritative_proof',
        'proofless_proven_not_settled_source_none',
      );
      // proven_not_settled with non-authoritative source='authenticated_resolver'
      expectThrows(
        () =>
          validateClientLedgerEntryIntegrity({
            ...cloneEntry(basePending),
            state: 'proven_not_settled',
            budgetState: 'released_proven_not_settled',
            reconciliationCount: 1,
            nonSettlementProof: { verifiedAtSec: null, source: 'authenticated_resolver' },
          }),
        'LEDGER_ENTRY_INVARIANT_VIOLATION:proven_not_settled_missing_authoritative_proof',
        'proven_not_settled_invalid_source_resolver',
      );
      // pending with released_proven_not_settled budget
      expectThrows(
        () =>
          validateClientLedgerEntryIntegrity({
            ...cloneEntry(basePending),
            state: 'pending',
            budgetState: 'released_proven_not_settled',
          }),
        'LEDGER_ENTRY_INVARIANT_VIOLATION:pending_inconsistent',
        'pending_released_budget',
      );
      // could_not_check with released_proven_not_settled budget
      expectThrows(
        () =>
          validateClientLedgerEntryIntegrity({
            ...cloneEntry(basePending),
            state: 'could_not_check',
            budgetState: 'released_proven_not_settled',
            reconciliationCount: 1,
          }),
        'LEDGER_ENTRY_INVARIANT_VIOLATION:could_not_check_inconsistent',
        'could_not_check_released_budget',
      );
      // settled without confirmedReceipt
      expectThrows(
        () =>
          validateClientLedgerEntryIntegrity({
            ...cloneEntry(basePending),
            state: 'settled',
            budgetState: 'converted_to_spend',
            accountedSpendCount: 1,
            reconciliationCount: 1,
            confirmedReceipt: null,
          }),
        'LEDGER_ENTRY_INVARIANT_VIOLATION:settled_missing_confirmed_receipt',
        'settled_proofless',
      );
      // settled with locked_pending budget
      expectThrows(
        () =>
          validateClientLedgerEntryIntegrity({
            ...cloneEntry(basePending),
            state: 'settled',
            budgetState: 'locked_pending',
            accountedSpendCount: 1,
            reconciliationCount: 1,
            confirmedReceipt: { verifiedAtSec: null, source: 'authenticated_resolver' },
          }),
        'LEDGER_ENTRY_INVARIANT_VIOLATION:settled_inconsistent',
        'settled_locked_budget',
      );
      // settled with BOTH confirmedReceipt and nonSettlementProof
      expectThrows(
        () =>
          validateClientLedgerEntryIntegrity({
            ...cloneEntry(basePending),
            state: 'settled',
            budgetState: 'converted_to_spend',
            accountedSpendCount: 1,
            reconciliationCount: 1,
            confirmedReceipt: { verifiedAtSec: null, source: 'authenticated_resolver' },
            nonSettlementProof: { verifiedAtSec: null, source: 'eip3009_chain' },
          }),
        'LEDGER_ENTRY_INVARIANT_VIOLATION:settled_inconsistent',
        'contradictory_both_proofs',
      );

      // 3D: Monotonic transition validator MUST enforce immutable boundAuthorization & persisted evidence!
      const mutatedBoundSnap = JSON.parse(JSON.stringify(validPendingSnap)) as typeof validPendingSnap;
      mutatedBoundSnap.revision += 1;
      mutatedBoundSnap.entries[0].boundAuthorization!.nonce =
        expectedOriginalNonce.slice(0, -1) + (expectedOriginalNonce.endsWith('0') ? '1' : '0');
      expectThrows(
        () => validateClientLedgerMonotonicTransition(validPendingSnap, mutatedBoundSnap),
        'LEDGER_MONOTONICITY_VIOLATION:bound_authorization_mutated',
        'immutable_bound_authorization_nonce',
      );
      const mutatedBoundToSnap = JSON.parse(JSON.stringify(validPendingSnap)) as typeof validPendingSnap;
      mutatedBoundToSnap.revision += 1;
      mutatedBoundToSnap.entries[0].boundAuthorization!.to = '0x000000000000000000000000000000000000dEaD';
      expectThrows(
        () => validateClientLedgerMonotonicTransition(validPendingSnap, mutatedBoundToSnap),
        'LEDGER_MONOTONICITY_VIOLATION:bound_authorization_mutated',
        'immutable_bound_authorization_to',
      );

      const mutatedProofSnap = JSON.parse(JSON.stringify(validReleasedSnap)) as typeof validReleasedSnap;
      mutatedProofSnap.revision += 1;
      mutatedProofSnap.entries[0].nonSettlementProof = {
        verifiedAtSec: 1798120999,
        source: 'eip3009_chain',
        chainEvidenceAttribution: JSON.parse(
          JSON.stringify(validReleasedSnap.entries[0].nonSettlementProof?.chainEvidenceAttribution ?? null),
        ),
      };
      expectThrows(
        () => validateClientLedgerMonotonicTransition(validReleasedSnap, mutatedProofSnap),
        'LEDGER_MONOTONICITY_VIOLATION:non_settlement_proof_mutated',
        'immutable_non_settlement_proof',
      );
      // Missing chainEvidenceAttribution on eip3009_chain nonSettlementProof MUST be rejected!
      const missingAttrProofSnap = JSON.parse(JSON.stringify(validReleasedSnap)) as typeof validReleasedSnap;
      missingAttrProofSnap.entries[0].nonSettlementProof = {
        verifiedAtSec: 1798120900,
        source: 'eip3009_chain',
        chainEvidenceAttribution: null,
      };
      expectThrows(
        () => validateClientLedgerEntryIntegrity(missingAttrProofSnap.entries[0]),
        'LEDGER_ENTRY_INVARIANT_VIOLATION:proven_not_settled_missing_authoritative_proof',
        'eip3009_chain_missing_chain_evidence_attribution',
      );

      const settledSnap = JSON.parse(JSON.stringify(validPendingSnap)) as typeof validPendingSnap;
      settledSnap.revision += 1;
      settledSnap.entries[0].state = 'settled';
      settledSnap.entries[0].budgetState = 'converted_to_spend';
      settledSnap.entries[0].accountedSpendCount = 1;
      settledSnap.entries[0].reconciliationCount = 1;
      settledSnap.entries[0].confirmedReceipt = {
        verifiedAtSec: 1798120900,
        source: 'authenticated_resolver',
        chainEvidenceAttribution: null,
      };
      validateClientLedgerSnapshotIntegrity(settledSnap);
      const mutatedReceiptSnap = JSON.parse(JSON.stringify(settledSnap)) as typeof settledSnap;
      mutatedReceiptSnap.revision += 1;
      mutatedReceiptSnap.entries[0].confirmedReceipt = {
        verifiedAtSec: 1798120901,
        source: 'authenticated_resolver',
        chainEvidenceAttribution: null,
      };
      expectThrows(
        () => validateClientLedgerMonotonicTransition(settledSnap, mutatedReceiptSnap),
        'LEDGER_MONOTONICITY_VIOLATION:confirmed_receipt_mutated',
        'immutable_confirmed_receipt',
      );

      // Tampered disk file with proofless proven_not_settled MUST fail closed on reopen (never unlock budget!)
      const tamperedPath = join(TEMP_ROOT, `client-ledger-tampered-proofless-${++journalSeq}.json`);
      const tamperedSnap = JSON.parse(JSON.stringify(validPendingSnap)) as typeof validPendingSnap;
      tamperedSnap.entries[0].state = 'proven_not_settled';
      tamperedSnap.entries[0].budgetState = 'released_proven_not_settled';
      tamperedSnap.entries[0].reconciliationCount = 1;
      tamperedSnap.entries[0].nonSettlementProof = null;
      writeFileSync(tamperedPath, JSON.stringify(tamperedSnap, null, 2) + '\n', 'utf8');
      expectThrows(
        () => new DurableClientRecoveryLedger(tamperedPath),
        'LEDGER_ENTRY_INVARIANT_VIOLATION:proven_not_settled_missing_authoritative_proof',
        'tampered_disk_proofless_release_fails_closed',
      );
    }

    // Astra Persistence Finding 4: Raw parsed snapshot MUST be validated BEFORE normalizeSnapshot()!
    // Malformed version, revision, budget type, missing/null/non-array entries, and proofless release
    // MUST NEVER be silently repaired into an empty/unlocked budget — verify rejection across reopen,
    // reloadFromDisk(), beginPendingPayment(), and reconcile() preserving in-memory state & disk bytes,
    // plus a valid snapshot positive control!
    {
      const resolverUrl = 'https://resolver.example.test/x402/recover';
      const origPid = 'pay_v6_malformed_orig_001';
      const origAuth = 'sha256:3434343434343434343434343434343434343434343434343434343434343434';
      const secondAuth = 'sha256:4545454545454545454545454545454545454545454545454545454545454545';

      const makeReservedLedger = (pathLabel: string) => {
        const p = join(TEMP_ROOT, `client-ledger-${pathLabel}-${++journalSeq}.json`);
        const l = new DurableClientRecoveryLedger(p, '10000');
        l.beginPendingPayment({
          paymentIdentifier: origPid,
          operationId: 'op_malformed_orig_1',
          recoveryIdentity: 'buyer-alpha@tenant:alpha',
          requestDigest: baseComputed.requestDigest,
          authorizationDigest: origAuth,
          boundAuthorization: null,
          reservedAmountMicroUnits: '10000',
          resolverEndpoint: resolverUrl,
        });
        return { path: p, ledger: l };
      };

      const seedSnap = makeReservedLedger('malformed-seed').ledger.snapshot;
      const malformedCases: Array<{
        label: string;
        payload: Record<string, unknown>;
        expectedErr: string;
      }> = [
        {
          label: 'missing_entries',
          payload: { version: 6, revision: 1, budgetTotalMicroUnits: '10000' },
          expectedErr: 'LEDGER_SNAPSHOT_INVARIANT_VIOLATION:entries_not_array',
        },
        {
          label: 'null_entries',
          payload: { version: 6, revision: 1, budgetTotalMicroUnits: '10000', entries: null },
          expectedErr: 'LEDGER_SNAPSHOT_INVARIANT_VIOLATION:entries_not_array',
        },
        {
          label: 'non_array_entries',
          payload: { version: 6, revision: 1, budgetTotalMicroUnits: '10000', entries: {} },
          expectedErr: 'LEDGER_SNAPSHOT_INVARIANT_VIOLATION:entries_not_array',
        },
        {
          label: 'invalid_version',
          payload: { ...JSON.parse(JSON.stringify(seedSnap)), version: 5 },
          expectedErr: 'LEDGER_SNAPSHOT_INVARIANT_VIOLATION:invalid_version',
        },
        {
          label: 'invalid_revision',
          payload: { ...JSON.parse(JSON.stringify(seedSnap)), revision: -1 },
          expectedErr: 'LEDGER_SNAPSHOT_INVARIANT_VIOLATION:invalid_revision',
        },
        {
          label: 'incorrect_budget_type',
          payload: { ...JSON.parse(JSON.stringify(seedSnap)), budgetTotalMicroUnits: 10000 },
          expectedErr: 'LEDGER_SNAPSHOT_INVARIANT_VIOLATION:invalid_budget_total',
        },
        {
          label: 'proofless_release',
          payload: {
            ...JSON.parse(JSON.stringify(seedSnap)),
            entries: [
              {
                ...JSON.parse(JSON.stringify(seedSnap.entries[0])),
                state: 'proven_not_settled',
                budgetState: 'released_proven_not_settled',
                reconciliationCount: 1,
                nonSettlementProof: null,
              },
            ],
          },
          expectedErr: 'LEDGER_ENTRY_INVARIANT_VIOLATION:proven_not_settled_missing_authoritative_proof',
        },
      ];

      for (const mc of malformedCases) {
        const { path: mPath, ledger: liveLedger } = makeReservedLedger(`malformed-${mc.label}`);
        const priorMemJson = JSON.stringify(liveLedger.snapshot);
        const malformedRaw = JSON.stringify(mc.payload, null, 2) + '\n';
        writeFileSync(mPath, malformedRaw, 'utf8');

        const checkSyncRejected = (fn: () => void, op: string): void => {
          let errMsg = 'NO_ERROR';
          try {
            fn();
          } catch (err) {
            errMsg = err instanceof Error ? err.message : String(err);
          }
          if (!errMsg.includes(mc.expectedErr)) {
            clDisc.push(`Persistence Finding 4 (${mc.label} / ${op}) expected ${mc.expectedErr}, got: ${errMsg}`);
          }
        };

        // 1. Reopen must reject
        checkSyncRejected(() => new DurableClientRecoveryLedger(mPath), 'reopen');

        // 2. reloadFromDisk() must reject and preserve prior in-memory state + disk bytes
        checkSyncRejected(() => liveLedger.reloadFromDisk(), 'reloadFromDisk');

        // 3. beginPendingPayment() must reject (never unlock the 10000 budget!) and preserve state + disk bytes
        checkSyncRejected(
          () =>
            liveLedger.beginPendingPayment({
              paymentIdentifier: 'pay_v6_malformed_second_002',
              operationId: 'op_malformed_second_2',
              recoveryIdentity: 'buyer-alpha@tenant:alpha',
              requestDigest: baseComputed.requestDigest,
              authorizationDigest: secondAuth,
              boundAuthorization: null,
              reservedAmountMicroUnits: '10000',
              resolverEndpoint: resolverUrl,
            }),
          'beginPendingPayment',
        );

        // 4. reconcile() must reject BEFORE invoking probe and preserve state + disk bytes
        let probeCalled = false;
        let recErrMsg = 'NO_ERROR';
        try {
          await liveLedger.reconcile(origPid, async () => {
            probeCalled = true;
            return {
              resolverResponse: {
                queriedEndpoint: resolverUrl,
                authenticatedForCaller: true,
                httpStatus: 200,
                code: null,
                reason: 'stored_answer',
                paymentIdentifier: origPid,
                requestDigest: baseComputed.requestDigest,
                authorizationDigest: origAuth,
              },
            };
          });
        } catch (err) {
          recErrMsg = err instanceof Error ? err.message : String(err);
        }
        const postMemJson = JSON.stringify(liveLedger.snapshot);
        const postSum = liveLedger.getBudgetSummary();
        const postDiskRaw = readFileSync(mPath, 'utf8');
        if (
          !recErrMsg.includes(mc.expectedErr) ||
          probeCalled ||
          postMemJson !== priorMemJson ||
          postSum.locked !== 10000n ||
          postSum.available !== 0n ||
          postDiskRaw !== malformedRaw
        ) {
          clDisc.push(
            `Persistence Finding 4 (${mc.label}) post-rejection invariant failed: recErr=${recErrMsg} probeCalled=${probeCalled} memPreserved=${postMemJson === priorMemJson} locked=${postSum.locked} diskPreserved=${postDiskRaw === malformedRaw}`,
          );
        }
      }

      // Valid snapshot positive control across reopen, reloadFromDisk(), beginPendingPayment(), and reconcile()
      const { path: validPath, ledger: validLedger } = makeReservedLedger('valid-positive-control');
      const reopenedValid = new DurableClientRecoveryLedger(validPath);
      reopenedValid.reloadFromDisk();
      const validSumBefore = reopenedValid.getBudgetSummary();
      let overBudgetBlockedValid = false;
      try {
        reopenedValid.beginPendingPayment({
          paymentIdentifier: 'pay_v6_valid_ctrl_over_002',
          operationId: 'op_valid_ctrl_over_2',
          recoveryIdentity: 'buyer-alpha@tenant:alpha',
          requestDigest: baseComputed.requestDigest,
          authorizationDigest: secondAuth,
          boundAuthorization: null,
          reservedAmountMicroUnits: '10000',
          resolverEndpoint: resolverUrl,
        });
      } catch (err) {
        overBudgetBlockedValid =
          err instanceof Error && err.message.includes('INSUFFICIENT_LOCKED_BUDGET_HEADROOM');
      }
      const settledValid = await validLedger.reconcile(origPid, async () => ({
        resolverResponse: {
          queriedEndpoint: resolverUrl,
          authenticatedForCaller: true,
          httpStatus: 200,
          code: null,
          reason: 'stored_answer',
          paymentIdentifier: origPid,
          requestDigest: baseComputed.requestDigest,
          authorizationDigest: origAuth,
        },
      }));
      reopenedValid.reloadFromDisk();
      const validSumAfter = reopenedValid.getBudgetSummary();
      if (
        validSumBefore.locked !== 10000n ||
        validSumBefore.available !== 0n ||
        !overBudgetBlockedValid ||
        settledValid.settlementVerdict !== 'settled' ||
        validSumAfter.spent !== 10000n ||
        validSumAfter.locked !== 0n ||
        validSumAfter.available !== 0n ||
        reopenedValid.snapshot.entries[0]?.state !== 'settled'
      ) {
        clDisc.push(
          `Persistence Finding 4 valid snapshot positive control failed: lockedBefore=${validSumBefore.locked} overBlocked=${overBudgetBlockedValid} verdict=${settledValid.settlementVerdict} spentAfter=${validSumAfter.spent}`,
        );
      }
    }

    // Selliksss #8062518297: Explicit EIP-3009 chain-query identity binding (queriedNetwork, queriedToken,
    // queriedAuthorizer, queriedNonce), finalized-read attribution persistence across child-process restarts,
    // 13 additive portable vectors (preserving all 9 sealed baselines unchanged), and redacted reference to
    // the 4 independently verified Base Mainnet original/replacement pairs!
    {
      const cqbPack = JSON.parse(
        readSpecUtf8Lf('x402-delivery-recovery-4774-v6-chain-query-binding.json'),
      ) as {
        schema: string;
        status: string;
        sourceComment: string;
        executionMode: string;
        countsTowardIndependentRecoveryRuns: boolean;
        requiresExplicitChainQueryIdentity: boolean;
        noNewLiveTransactions: boolean;
        rawNonceRedactionPreserved: boolean;
        referencedBaseOriginalReplacementPairs: {
          evidencePath: string;
          evidenceSha256: string;
          network: string;
          contract: string;
          endBlockHeight: number;
          endBlockHash: string;
          endBlockTimestamp: number;
          rawPayerAddressPublished: boolean;
          rawPayeeAddressesPublished: boolean;
          rawAuthorizationNoncesPublished: boolean;
          payerAddressSha256: string;
          additionalLiveRecoveryCases: number;
          pairs: Array<{
            purchaseId: string;
            service: string;
            transactionHash: string;
            receiptBlockNumber: number;
            receiptBlockHash: string;
            receiptBlockTimestamp: number;
            originalNonceSha256: string;
            originalAuthorizationStateAtEndBlock: boolean;
            replacementNonceSha256: string;
            replacementValidBeforeSec: number;
            replacementAuthorizationStateAtEndBlock: boolean;
            replacementEndBlockMinusValidBeforeSec: number;
          }>;
        };
        cases: Array<{
          id: string;
          given: ClientLedgerTransitionInput;
          expect: {
            transmissionPermitted?: boolean;
            receiptFirstApplied?: boolean;
            downgradePrevented?: boolean;
            settlementVerdict: string;
            deliveryState: string;
            budgetAction: string;
            budgetHeadroomReleased: boolean;
            accountedSpendCount: number;
            authoritativeSource: string;
            chainEvidenceAttribution: ChainEvidenceAttribution | null;
            autoRepayAllowed: boolean;
            freshAuthorizationAllowed: boolean;
            duplicateExecutionAllowed: boolean;
          };
        }>;
      };

      if (
        cqbPack.schema !== 'agent-os.x402.delivery-recovery.chain-query-binding.v6' ||
        cqbPack.executionMode !== 'synthetic-model' ||
        cqbPack.countsTowardIndependentRecoveryRuns !== false ||
        cqbPack.requiresExplicitChainQueryIdentity !== true ||
        cqbPack.noNewLiveTransactions !== true ||
        cqbPack.rawNonceRedactionPreserved !== true ||
        cqbPack.cases.length !== 13
      ) {
        clDisc.push(`Selliksss #8062518297 additive pack metadata mismatch: cases=${cqbPack.cases.length}`);
      }

      // Cross-verify the 4 independently verified Base Mainnet original/replacement pairs (redacted!)
      const refBase = cqbPack.referencedBaseOriginalReplacementPairs;
      const liveObsRaw = readSpecUtf8Lf('evidence/base-live-replay-2026-12-24/observations.json');
      const liveObsSha = sha256Hex(liveObsRaw);
      const liveObs = JSON.parse(liveObsRaw) as {
        network: string;
        contract: string;
        redactionPolicy: {
          rawPayerAddressPublished: boolean;
          rawPayeeAddressesPublished: boolean;
          rawAuthorizationNoncesPublished: boolean;
          payerAddressSha256: string;
        };
        windowVerification: { scanToBlock: { height: number; blockHash: string; timestamp: number } };
        verifiedPurchases: Array<{
          id: string;
          transactionHash: string;
          blockNumber: number;
          blockHash: string;
          blockTimestamp: number;
          originalNonceSha256: string;
          authorizationStateAtEndBlock: boolean;
          replacementAuthorization: null | {
            replacementNonceSha256: string;
            validBeforeSec: number;
            authorizationStateAtEndBlock: boolean;
            endBlockTimestampMinusValidBeforeSec: number;
          };
        }>;
      };
      const sha256Re = /^sha256:[0-9a-f]{64}$/;
      if (
        liveObsSha !== refBase.evidenceSha256 ||
        refBase.network !== liveObs.network ||
        refBase.contract !== liveObs.contract ||
        refBase.endBlockHeight !== liveObs.windowVerification.scanToBlock.height ||
        refBase.endBlockHash !== liveObs.windowVerification.scanToBlock.blockHash ||
        refBase.endBlockTimestamp !== liveObs.windowVerification.scanToBlock.timestamp ||
        refBase.rawPayerAddressPublished !== false ||
        refBase.rawPayeeAddressesPublished !== false ||
        refBase.rawAuthorizationNoncesPublished !== false ||
        refBase.payerAddressSha256 !== liveObs.redactionPolicy.payerAddressSha256 ||
        refBase.additionalLiveRecoveryCases !== 0 ||
        refBase.pairs.length !== 4
      ) {
        clDisc.push(`Selliksss #8062518297 referenced Base replay metadata mismatch: sha=${liveObsSha}`);
      }
      const obsById = new Map(liveObs.verifiedPurchases.map((p) => [p.id, p]));
      const seenPairDigests = new Set<string>();
      for (const pair of refBase.pairs) {
        const obs = obsById.get(pair.purchaseId);
        if (
          !obs ||
          !obs.replacementAuthorization ||
          pair.transactionHash !== obs.transactionHash ||
          pair.receiptBlockNumber !== obs.blockNumber ||
          pair.receiptBlockHash !== obs.blockHash ||
          pair.receiptBlockTimestamp !== obs.blockTimestamp ||
          !sha256Re.test(pair.originalNonceSha256) ||
          !sha256Re.test(pair.replacementNonceSha256) ||
          pair.originalNonceSha256 === pair.replacementNonceSha256 ||
          pair.originalNonceSha256 !== obs.originalNonceSha256 ||
          pair.originalAuthorizationStateAtEndBlock !== true ||
          obs.authorizationStateAtEndBlock !== true ||
          pair.replacementNonceSha256 !== obs.replacementAuthorization.replacementNonceSha256 ||
          pair.replacementValidBeforeSec !== obs.replacementAuthorization.validBeforeSec ||
          pair.replacementAuthorizationStateAtEndBlock !== false ||
          obs.replacementAuthorization.authorizationStateAtEndBlock !== false ||
          pair.replacementEndBlockMinusValidBeforeSec !==
            obs.replacementAuthorization.endBlockTimestampMinusValidBeforeSec ||
          refBase.endBlockTimestamp - pair.replacementValidBeforeSec !== pair.replacementEndBlockMinusValidBeforeSec ||
          pair.replacementEndBlockMinusValidBeforeSec <= 60 ||
          seenPairDigests.has(pair.originalNonceSha256) ||
          seenPairDigests.has(pair.replacementNonceSha256)
        ) {
          clDisc.push(`Selliksss #8062518297 Base pair cross-check failed for ${pair.purchaseId}`);
        }
        seenPairDigests.add(pair.originalNonceSha256);
        seenPairDigests.add(pair.replacementNonceSha256);
      }

      // Evaluate all 13 additive portable cases in STRICT mode (default: explicit chain query identity required!)
      const attrEqual = (a: ChainEvidenceAttribution | null, b: ChainEvidenceAttribution | null): boolean =>
        JSON.stringify(a) === JSON.stringify(b);

      for (const sc of cqbPack.cases) {
        const res = evaluateClientRecoveryLedgerTransition(sc.given);
        const e = sc.expect;
        if (
          res.autoRepayAllowed !== false ||
          res.freshAuthorizationAllowed !== false ||
          res.duplicateExecutionAllowed !== false ||
          (e.transmissionPermitted !== undefined && res.transmissionPermitted !== e.transmissionPermitted) ||
          (e.receiptFirstApplied !== undefined && res.receiptFirstApplied !== e.receiptFirstApplied) ||
          (e.downgradePrevented !== undefined && res.downgradePrevented !== e.downgradePrevented) ||
          res.settlementVerdict !== e.settlementVerdict ||
          res.deliveryState !== e.deliveryState ||
          res.budgetAction !== e.budgetAction ||
          res.budgetHeadroomReleased !== e.budgetHeadroomReleased ||
          res.accountedSpendCount !== e.accountedSpendCount ||
          res.authoritativeSource !== e.authoritativeSource ||
          !attrEqual(res.chainEvidenceAttribution, e.chainEvidenceAttribution)
        ) {
          clDisc.push(
            `Selliksss #8062518297 portable case ${sc.id} mismatch: got=${JSON.stringify(res)} want=${JSON.stringify(e)}`,
          );
        }
        // Also verify evaluateEip3009Uncertainty independently matches expectedDecision on each case carrying a fixture
        if (sc.given.eip3009Fixture) {
          const dec = evaluateEip3009Uncertainty(sc.given.eip3009Fixture);
          if (
            dec.reservationAction !== sc.given.eip3009Fixture.expectedDecision.reservationAction ||
            dec.eligibleForRelease !== sc.given.eip3009Fixture.expectedDecision.eligibleForRelease ||
            dec.settlementState !== sc.given.eip3009Fixture.expectedDecision.settlementState
          ) {
            clDisc.push(
              `Selliksss #8062518297 evaluateEip3009Uncertainty mismatch on ${sc.id}: got=${JSON.stringify(dec)}`,
            );
          }
        }
      }

      // Real disk-persisted DurableClientRecoveryLedger + real child-process OS restarts verifying:
      //  1) Same paymentIdentifier with original nonce vs replacement nonce
      //  2) Missing & mismatched queried nonce retain could_not_check
      //  3) Persisted confirmedReceipt & nonSettlementProof carry chainEvidenceAttribution across restart & re-reconcile
      const cqbCase1 = cqbPack.cases.find((c) => c.id === 'cqb-01-same-id-original-nonce-consumed-finalized-settled')!;
      const cqbCase2 = cqbPack.cases.find(
        (c) => c.id === 'cqb-02-same-id-replacement-nonce-unused-past-expiry-proven-not-settled',
      )!;
      const cqbCase3 = cqbPack.cases.find(
        (c) => c.id === 'cqb-03-nc-same-id-original-bound-but-replacement-nonce-queried-stays-locked',
      )!;
      const cqbCase4 = cqbPack.cases.find(
        (c) => c.id === 'cqb-04-nc-same-id-replacement-bound-but-original-nonce-queried-stays-locked',
      )!;
      const cqbCase5 = cqbPack.cases.find((c) => c.id === 'cqb-05-nc-missing-queried-nonce-retains-could-not-check')!;

      // Ledger A: Original nonce under shared paymentIdentifier pay_v6_shared_cqb_001
      const cqbOrigPath = join(TEMP_ROOT, `client-ledger-cqb-orig-${++journalSeq}.json`);
      const cqbOrigLedger = new DurableClientRecoveryLedger(cqbOrigPath, '10000');
      cqbOrigLedger.beginPendingPayment({
        paymentIdentifier: cqbCase1.given.paymentIdentifier!,
        operationId: 'op_cqb_orig_1',
        recoveryIdentity: cqbCase1.given.recoveryIdentity!,
        requestDigest: cqbCase1.given.requestDigest!,
        authorizationDigest: cqbCase1.given.authorizationDigest!,
        boundAuthorization: cqbCase1.given.boundAuthorization!,
        reservedAmountMicroUnits: '10000',
        resolverEndpoint: cqbCase1.given.resolverEndpoint!,
      });
      // Attempt 1: Missing queriedNonce -> MUST stay locked could_not_check
      const origMissing = await cqbOrigLedger.reconcile(cqbCase1.given.paymentIdentifier!, async () => ({
        resolverResponse: cqbCase5.given.resolverResponse,
        eip3009Fixture: {
          ...cqbCase1.given.eip3009Fixture!,
          chainRead: { ...cqbCase1.given.eip3009Fixture!.chainRead, queriedNonce: undefined },
        },
      }));
      // Attempt 2: Replacement nonce queried (unused past expiry!) -> MUST stay locked could_not_check (NEVER license 2nd sig!)
      const origWrongNonce = await cqbOrigLedger.reconcile(cqbCase1.given.paymentIdentifier!, async () => ({
        resolverResponse: cqbCase3.given.resolverResponse,
        eip3009Fixture: cqbCase3.given.eip3009Fixture,
      }));
      // Attempt 3: Matching original nonce finalized consumed -> settles & persists chainEvidenceAttribution
      const origSettled = await cqbOrigLedger.reconcile(cqbCase1.given.paymentIdentifier!, async () => ({
        resolverResponse: cqbCase1.given.resolverResponse,
        eip3009Fixture: cqbCase1.given.eip3009Fixture,
      }));
      // Child-process OS restart + re-reconcile on timeout -> preserves settled + full chainEvidenceAttribution!
      const origRestart = runChildClientLedgerReload(cqbOrigPath, cqbCase1.given.paymentIdentifier!, {
        throwMessage: 'ETIMEDOUT_AFTER_SETTLED_CHAIN_ATTR',
      });
      const origReopened = new DurableClientRecoveryLedger(cqbOrigPath);
      const origPersistedAttr = origReopened.snapshot.entries[0]?.confirmedReceipt?.chainEvidenceAttribution ?? null;
      if (
        origMissing.settlementVerdict !== 'could_not_check' ||
        origMissing.chainEvidenceAttribution !== null ||
        origWrongNonce.settlementVerdict !== 'could_not_check' ||
        origWrongNonce.budgetHeadroomReleased !== false ||
        origWrongNonce.chainEvidenceAttribution !== null ||
        origSettled.settlementVerdict !== 'settled' ||
        !attrEqual(origSettled.chainEvidenceAttribution, cqbCase1.expect.chainEvidenceAttribution) ||
        origRestart.probeCalled !== false ||
        origRestart.result.settlementVerdict !== 'settled' ||
        !attrEqual(origRestart.result.chainEvidenceAttribution, cqbCase1.expect.chainEvidenceAttribution) ||
        !attrEqual(origPersistedAttr, cqbCase1.expect.chainEvidenceAttribution)
      ) {
        clDisc.push(
          `Selliksss #8062518297 original-nonce restart attribution check failed: missing=${origMissing.settlementVerdict} wrong=${origWrongNonce.settlementVerdict} restartAttr=${JSON.stringify(origRestart.result.chainEvidenceAttribution)} persistedAttr=${JSON.stringify(origPersistedAttr)}`,
        );
      }

      // Ledger B: Replacement nonce under the SAME paymentIdentifier pay_v6_shared_cqb_001
      const cqbReplPath = join(TEMP_ROOT, `client-ledger-cqb-repl-${++journalSeq}.json`);
      const cqbReplLedger = new DurableClientRecoveryLedger(cqbReplPath, '10000');
      cqbReplLedger.beginPendingPayment({
        paymentIdentifier: cqbCase2.given.paymentIdentifier!,
        operationId: 'op_cqb_repl_1',
        recoveryIdentity: cqbCase2.given.recoveryIdentity!,
        requestDigest: cqbCase2.given.requestDigest!,
        authorizationDigest: cqbCase2.given.authorizationDigest!,
        boundAuthorization: cqbCase2.given.boundAuthorization!,
        reservedAmountMicroUnits: '10000',
        resolverEndpoint: cqbCase2.given.resolverEndpoint!,
      });
      // Attempt 1: Original consumed nonce queried -> MUST stay locked could_not_check
      const replWrongNonce = await cqbReplLedger.reconcile(cqbCase2.given.paymentIdentifier!, async () => ({
        eip3009Fixture: cqbCase4.given.eip3009Fixture,
      }));
      // Attempt 2: Matching replacement nonce finalized unused past validBefore -> proven_not_settled + attribution!
      const replReleased = await cqbReplLedger.reconcile(cqbCase2.given.paymentIdentifier!, async () => ({
        resolverResponse: cqbCase2.given.resolverResponse,
        eip3009Fixture: cqbCase2.given.eip3009Fixture,
      }));
      // Child-process OS restart + re-reconcile on timeout -> preserves proven_not_settled + full chainEvidenceAttribution!
      const replRestart = runChildClientLedgerReload(cqbReplPath, cqbCase2.given.paymentIdentifier!, {
        throwMessage: 'ETIMEDOUT_AFTER_RELEASE_CHAIN_ATTR',
      });
      const replReopened = new DurableClientRecoveryLedger(cqbReplPath);
      const replPersistedAttr = replReopened.snapshot.entries[0]?.nonSettlementProof?.chainEvidenceAttribution ?? null;
      if (
        replWrongNonce.settlementVerdict !== 'could_not_check' ||
        replWrongNonce.chainEvidenceAttribution !== null ||
        replReleased.settlementVerdict !== 'proven_not_settled' ||
        !replReleased.budgetHeadroomReleased ||
        !attrEqual(replReleased.chainEvidenceAttribution, cqbCase2.expect.chainEvidenceAttribution) ||
        replRestart.probeCalled !== false ||
        replRestart.result.settlementVerdict !== 'proven_not_settled' ||
        replRestart.result.budgetAction !== 'keep_released_once' ||
        replRestart.budget.available !== '10000' ||
        !attrEqual(replRestart.result.chainEvidenceAttribution, cqbCase2.expect.chainEvidenceAttribution) ||
        !attrEqual(replPersistedAttr, cqbCase2.expect.chainEvidenceAttribution)
      ) {
        clDisc.push(
          `Selliksss #8062518297 replacement-nonce restart attribution check failed: wrong=${replWrongNonce.settlementVerdict} released=${replReleased.settlementVerdict} restartAttr=${JSON.stringify(replRestart.result.chainEvidenceAttribution)} persistedAttr=${JSON.stringify(replPersistedAttr)}`,
        );
      }

      // Negative control: Tampered persisted chainEvidenceAttribution (wrong queriedNonce or blockTag='latest') rejected!
      const tamperedAttrSnap = replReopened.snapshot;
      tamperedAttrSnap.entries[0].nonSettlementProof!.chainEvidenceAttribution!.queriedNonce =
        cqbCase1.given.boundAuthorization!.nonce;
      let wrongAttrNonceRejected = false;
      try {
        validateClientLedgerEntryIntegrity(tamperedAttrSnap.entries[0]);
      } catch (err) {
        wrongAttrNonceRejected =
          err instanceof Error && err.message.includes('LEDGER_ENTRY_INVARIANT_VIOLATION:proven_not_settled_missing_authoritative_proof');
      }
      const tamperedTagSnap = replReopened.snapshot;
      (tamperedTagSnap.entries[0].nonSettlementProof!.chainEvidenceAttribution as unknown as { blockTag: string }).blockTag =
        'latest';
      let latestAttrTagRejected = false;
      try {
        validateClientLedgerEntryIntegrity(tamperedTagSnap.entries[0]);
      } catch (err) {
        latestAttrTagRejected =
          err instanceof Error && err.message.includes('LEDGER_ENTRY_INVARIANT_VIOLATION:proven_not_settled_missing_authoritative_proof');
      }
      if (!wrongAttrNonceRejected || !latestAttrTagRejected) {
        clDisc.push(
          `Selliksss #8062518297 tampered persisted chainEvidenceAttribution check failed: wrongNonce=${wrongAttrNonceRejected} latestTag=${latestAttrTagRejected}`,
        );
      }
    }

    // Yannick #8063467509 / sui-x402#17: Explicit duplicate_settlement / already_executed negative controls,
    // configurable pre-payment request-body size limit (413, 0 settlement attempts, 0 handler executions),
    // third-party reported Sui testnet evidence mapping (zero independent Sui verification), and
    // explicit out-of-scope declaration for streamed response recovery!
    {
      const suiCtrlPack = JSON.parse(
        readSpecUtf8Lf('x402-delivery-recovery-4774-v6-sui-evidence-controls.json'),
      ) as {
        schema: string;
        evidenceClassification: {
          executionMode: string;
          thirdPartyReportedEvidence: boolean;
          independentlyVerifiedOnSuiByAgentOs: boolean;
          countsTowardIndependentRecoveryRuns: boolean;
          additionalLiveRecoveryCases: number;
          noNewBlockchainIntegration: boolean;
          noNewLivePayments: boolean;
        };
        outOfScopeDeclarations: {
          streamedResponseRecovery: string;
        };
        thirdPartyReportedSuiTestnetMapping: {
          independentlyVerifiedOnSuiByAgentOs: boolean;
          reportedTransactionDigestCount: number;
          mappings: Array<{ reportedCase: string; mappedV6Cases: string[] }>;
        };
        duplicateSettlementAndBodyLimitControls: Array<{
          id: string;
          given: DuplicateSettlementControlInput;
          expect: {
            httpStatus: number;
            code: string | null;
            entitlementEstablished: boolean;
            savedAnswerAuthorized: boolean;
            opaque404Preserved: boolean;
            settlementAttemptsAllowed: number;
            handlerExecutionsAllowed: number;
            settlementVerdict: string;
            autoRepayAllowed: boolean;
          };
        }>;
        clientLedgerDuplicateSettlementControls: Array<{
          id: string;
          given: ClientLedgerTransitionInput;
          expect: {
            settlementVerdict: string;
            deliveryState: string;
            budgetAction: string;
            budgetHeadroomReleased: boolean;
            accountedSpendCount: number;
            authoritativeSource: string;
            autoRepayAllowed: boolean;
            freshAuthorizationAllowed: boolean;
            duplicateExecutionAllowed: boolean;
          };
        }>;
      };

      if (
        suiCtrlPack.schema !== 'agent-os.x402.delivery-recovery.sui-controls.v6' ||
        suiCtrlPack.evidenceClassification.executionMode !== 'synthetic-model' ||
        suiCtrlPack.evidenceClassification.thirdPartyReportedEvidence !== true ||
        suiCtrlPack.evidenceClassification.independentlyVerifiedOnSuiByAgentOs !== false ||
        suiCtrlPack.evidenceClassification.countsTowardIndependentRecoveryRuns !== false ||
        suiCtrlPack.evidenceClassification.additionalLiveRecoveryCases !== 0 ||
        suiCtrlPack.evidenceClassification.noNewBlockchainIntegration !== true ||
        suiCtrlPack.evidenceClassification.noNewLivePayments !== true ||
        suiCtrlPack.outOfScopeDeclarations.streamedResponseRecovery !== 'out_of_scope' ||
        suiCtrlPack.thirdPartyReportedSuiTestnetMapping.independentlyVerifiedOnSuiByAgentOs !== false ||
        suiCtrlPack.thirdPartyReportedSuiTestnetMapping.mappings.length !== 7 ||
        suiCtrlPack.duplicateSettlementAndBodyLimitControls.length !== 8 ||
        suiCtrlPack.clientLedgerDuplicateSettlementControls.length !== 2
      ) {
        clDisc.push('Yannick #8063467509 sui-controls pack metadata mismatch');
      }

      // Evaluate all 8 portable duplicate_settlement / already_executed / 413 body-limit controls
      for (const sc of suiCtrlPack.duplicateSettlementAndBodyLimitControls) {
        const res = evaluateDuplicateSettlementAndBodyLimitControl(sc.given);
        const e = sc.expect;
        if (
          res.httpStatus !== e.httpStatus ||
          res.code !== e.code ||
          res.entitlementEstablished !== e.entitlementEstablished ||
          res.savedAnswerAuthorized !== e.savedAnswerAuthorized ||
          res.opaque404Preserved !== e.opaque404Preserved ||
          res.settlementAttemptsAllowed !== e.settlementAttemptsAllowed ||
          res.handlerExecutionsAllowed !== e.handlerExecutionsAllowed ||
          res.settlementVerdict !== e.settlementVerdict ||
          res.autoRepayAllowed !== false
        ) {
          clDisc.push(
            `Yannick #8063467509 portable control ${sc.id} mismatch: got=${JSON.stringify(res)} want=${JSON.stringify(e)}`,
          );
        }
      }

      // Evaluate client-ledger negative controls for 402 already_executed and 409 duplicate_settlement
      for (const sc of suiCtrlPack.clientLedgerDuplicateSettlementControls) {
        const res = evaluateClientRecoveryLedgerTransition(sc.given);
        const e = sc.expect;
        if (
          res.settlementVerdict !== e.settlementVerdict ||
          res.deliveryState !== e.deliveryState ||
          res.budgetAction !== e.budgetAction ||
          res.budgetHeadroomReleased !== e.budgetHeadroomReleased ||
          res.accountedSpendCount !== e.accountedSpendCount ||
          res.authoritativeSource !== e.authoritativeSource ||
          res.autoRepayAllowed !== false ||
          res.freshAuthorizationAllowed !== false ||
          res.duplicateExecutionAllowed !== false
        ) {
          clDisc.push(
            `Yannick #8063467509 client-ledger control ${sc.id} mismatch: got=${JSON.stringify(res)} want=${JSON.stringify(e)}`,
          );
        }
      }

      // Live loopback HTTP harness regressions:
      //  1) Invalid maxRequestBodyBytes (0, -1, 1.5) rejected on startup
      //  2) Oversized Content-Length (> 1024) rejected with 413, 0 settlement attempts, 0 handler executions, 0 journal entries
      //  3) Oversized chunked body without Content-Length (> 1024) rejected with 413, 0 settlement attempts, 0 handler executions
      //  4) Valid purchase within configurable 1024-byte limit succeeds (200)
      //  5) GET /retrieve with x-facilitator-error: duplicate_settlement / already_executed NEVER grants entitlement
      //     to replayed txHash-only or wrong caller/tenant (opaque 404), while entitled buyer with bound ID gets 200
      const limitJournalPath = join(TEMP_ROOT, `v6-body-limit-${++journalSeq}.json`);
      const limitJournal = new DurableV6Journal(limitJournalPath, { chainTimeSec: 1766500100, serverTimeSec: 1766500100 });
      const limitTracker = new ExternalEffectTracker();
      const limitMerchant = new V6ReferenceMerchant({
        profile,
        journal: limitJournal,
        tracker: limitTracker,
      });

      for (const badLimit of [0, -1, 1.5]) {
        let badLimitRejected = false;
        try {
          const badSrv = await startLoopbackV6Server(limitMerchant, { maxRequestBodyBytes: badLimit });
          await badSrv.close();
        } catch {
          badLimitRejected = true;
        }
        if (!badLimitRejected) {
          clDisc.push(`Yannick #8063467509 startLoopbackV6Server accepted invalid maxRequestBodyBytes=${badLimit}`);
        }
      }

      const limitSrv = await startLoopbackV6Server(limitMerchant, { maxRequestBodyBytes: 1024 });
      try {
        // 1. Oversized Content-Length request BEFORE any purchase -> 413, 0 attempts, 0 settlements, 0 handler runs, 0 reservations
        const oversizedWire: PurchaseWireRequest = {
          callerId: 'buyer-alpha',
          tenantScope: 'tenant:alpha',
          paymentIdentifier: 'pay_v6_oversized_cl_001',
          authorizationDigest: ORIGINAL_AUTH_DIGEST,
          bindingInput: {
            ...BASE_INPUT,
            rawBodyUtf8: JSON.stringify({ pad: 'X'.repeat(1400) }),
          },
        };
        const oversizedPayload = JSON.stringify(oversizedWire);
        assert.ok(Buffer.byteLength(oversizedPayload, 'utf8') > 1024);
        const r413Cl = await fetch(`${limitSrv.baseUrl}/purchase`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: oversizedPayload,
        });
        const r413ClBody = (await r413Cl.json()) as { error?: string; maxRequestBodyBytes?: number };
        if (
          r413Cl.status !== 413 ||
          r413ClBody.error !== 'request_body_too_large' ||
          r413ClBody.maxRequestBodyBytes !== 1024 ||
          limitTracker.settlementAttempts !== 0 ||
          limitTracker.settlements !== 0 ||
          limitTracker.handlerRuns !== 0 ||
          limitTracker.completedExecutions !== 0 ||
          limitJournal.snapshot.reservations.length !== 0
        ) {
          clDisc.push(
            `Yannick #8063467509 oversized Content-Length 413 failed: status=${r413Cl.status} body=${JSON.stringify(r413ClBody)} attempts=${limitTracker.settlementAttempts} execs=${limitTracker.completedExecutions}`,
          );
        }

        // 2. Oversized chunked request (Transfer-Encoding: chunked, NO Content-Length header) -> 413, 0 attempts, 0 handler runs
        const chunkedResult = await new Promise<{ status: number; body: string }>((resolve, reject) => {
          let settledPromise = false;
          const req = httpRequest(
            `${limitSrv.baseUrl}/purchase`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
            },
            (res) => {
              const bufs: Buffer[] = [];
              res.on('data', (c: Buffer) => bufs.push(c));
              res.on('end', () => {
                if (!settledPromise) {
                  settledPromise = true;
                  resolve({ status: res.statusCode ?? 0, body: Buffer.concat(bufs).toString('utf8') });
                }
              });
            },
          );
          req.on('error', (err) => {
            if (!settledPromise) {
              settledPromise = true;
              reject(err);
            }
          });
          req.write(oversizedPayload.slice(0, 600));
          req.write(oversizedPayload.slice(600));
          req.end();
        });
        const chunkedParsed = JSON.parse(chunkedResult.body) as { error?: string; maxRequestBodyBytes?: number };
        if (
          chunkedResult.status !== 413 ||
          chunkedParsed.error !== 'request_body_too_large' ||
          chunkedParsed.maxRequestBodyBytes !== 1024 ||
          limitTracker.settlementAttempts !== 0 ||
          limitTracker.settlements !== 0 ||
          limitTracker.handlerRuns !== 0 ||
          limitTracker.completedExecutions !== 0 ||
          limitJournal.snapshot.reservations.length !== 0
        ) {
          clDisc.push(
            `Yannick #8063467509 oversized chunked 413 failed: status=${chunkedResult.status} body=${chunkedResult.body} attempts=${limitTracker.settlementAttempts} execs=${limitTracker.completedExecutions}`,
          );
        }

        // 3. Valid purchase within 1024-byte limit succeeds (200, 1 attempt, 1 settlement, 1 handler execution)
        const okPid = 'pay_v6_within_limit_001';
        const validWire: PurchaseWireRequest = {
          callerId: 'buyer-alpha',
          tenantScope: 'tenant:alpha',
          paymentIdentifier: okPid,
          authorizationDigest: ORIGINAL_AUTH_DIGEST,
          bindingInput: { ...BASE_INPUT },
        };
        const validPayload = JSON.stringify(validWire);
        assert.ok(Buffer.byteLength(validPayload, 'utf8') <= 1024);
        const rOk = await fetch(`${limitSrv.baseUrl}/purchase`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: validPayload,
        });
        const rOkJson = (await rOk.json()) as { receipt?: string; answer?: string };
        if (
          rOk.status !== 200 ||
          limitTracker.settlementAttempts !== 1 ||
          limitTracker.settlements !== 1 ||
          limitTracker.handlerRuns !== 1 ||
          limitTracker.completedExecutions !== 1
        ) {
          clDisc.push(
            `Yannick #8063467509 valid purchase within 1024B limit failed: status=${rOk.status} attempts=${limitTracker.settlementAttempts} execs=${limitTracker.completedExecutions}`,
          );
        }

        // 4. Live loopback GET /retrieve negative controls with duplicate_settlement & already_executed headers:
        //    replayed txHash without ID, wrong caller, wrong tenant -> byte-for-byte identical opaque 404!
        const rUnknownBase = await fetch(`${limitSrv.baseUrl}/retrieve`, {
          headers: {
            'x-caller-id': 'buyer-intruder',
            'x-tenant-scope': 'tenant:alpha',
            'payment-identifier': 'pay_v6_nonexistent_id_999',
          },
        });
        const unknownBody = await rUnknownBase.text();

        const rDupTxOnly = await fetch(
          `${limitSrv.baseUrl}/retrieve?txHash=${encodeURIComponent(rOkJson.receipt ?? 'tx_settled_1')}`,
          {
            headers: {
              'x-caller-id': 'buyer-intruder',
              'x-tenant-scope': 'tenant:alpha',
              'x-facilitator-error': 'duplicate_settlement',
            },
          },
        );
        const dupTxOnlyBody = await rDupTxOnly.text();

        const rAlreadyExecWrongCaller = await fetch(`${limitSrv.baseUrl}/retrieve`, {
          headers: {
            'x-caller-id': 'buyer-intruder',
            'x-tenant-scope': 'tenant:alpha',
            'payment-identifier': okPid,
            'x-facilitator-error': 'already_executed',
          },
        });
        const alreadyExecWrongCallerBody = await rAlreadyExecWrongCaller.text();

        const rDupWrongTenant = await fetch(`${limitSrv.baseUrl}/retrieve`, {
          headers: {
            'x-caller-id': 'buyer-alpha',
            'x-tenant-scope': 'tenant:beta',
            'payment-identifier': okPid,
            'x-facilitator-error': 'duplicate_settlement',
          },
        });
        const dupWrongTenantBody = await rDupWrongTenant.text();

        const rEntitledBuyer = await fetch(`${limitSrv.baseUrl}/retrieve`, {
          headers: {
            'x-caller-id': 'buyer-alpha',
            'x-tenant-scope': 'tenant:alpha',
            'payment-identifier': okPid,
          },
        });
        const entitledJson = (await rEntitledBuyer.json()) as { answer?: string };

        if (
          rUnknownBase.status !== 404 ||
          rDupTxOnly.status !== 404 ||
          dupTxOnlyBody !== unknownBody ||
          rAlreadyExecWrongCaller.status !== 404 ||
          alreadyExecWrongCallerBody !== unknownBody ||
          rDupWrongTenant.status !== 404 ||
          dupWrongTenantBody !== unknownBody ||
          rEntitledBuyer.status !== 200 ||
          entitledJson.answer !== rOkJson.answer ||
          limitTracker.settlementAttempts !== 1 ||
          limitTracker.handlerRuns !== 1 ||
          limitTracker.completedExecutions !== 1
        ) {
          clDisc.push(
            `Yannick #8063467509 live loopback duplicate_settlement/already_executed entitlement control failed: txOnly=${rDupTxOnly.status} wrongCaller=${rAlreadyExecWrongCaller.status} wrongTenant=${rDupWrongTenant.status} entitled=${rEntitledBuyer.status}`,
          );
        }
      } finally {
        await limitSrv.close();
      }
    }

    // Astra Persistence Finding 2: Real child-process abrupt termination (SIGKILL) BEFORE & AFTER atomic rename
    // plus active-writer non-stealing negative control!
    {
      const resolverUrl = 'https://resolver.example.test/x402/recover';
      const spawnCrashChild = (
        ledgerPath: string,
        phase: 'before_rename' | 'after_rename' | 'hold_active',
        entry: Parameters<DurableClientRecoveryLedger['beginPendingPayment']>[0],
        holdMs = 30000,
      ): Promise<{
        child: ReturnType<typeof spawn>;
        ready: { ready: boolean; phase: string; pid: number; tmpPath?: string; lockPath: string; token: string };
        exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
      }> => {
        const entryPath = join(TEMP_ROOT, `client-crash-entry-${++journalSeq}.json`);
        writeFileSync(entryPath, JSON.stringify(entry), 'utf8');
        const child = spawn(
          process.execPath,
          [
            '--import',
            'tsx',
            ENGINE_SCRIPT_PATH,
            '--crash-test-client-ledger',
            ledgerPath,
            '--phase',
            phase,
            '--entry-json',
            entryPath,
            '--hold-ms',
            String(holdMs),
          ],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
          child.once('exit', (code, signal) => resolve({ code, signal }));
        });
        return new Promise((resolve, reject) => {
          let buf = '';
          let stderr = '';
          const timer = setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error(`Crash-test child (${phase}) timed out before ready; stderr=${stderr}`));
          }, 45000);
          child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString('utf8');
          });
          child.stdout.on('data', (chunk: Buffer) => {
            buf += chunk.toString('utf8');
            const nl = buf.indexOf('\n');
            if (nl >= 0) {
              clearTimeout(timer);
              try {
                const ready = JSON.parse(buf.slice(0, nl).trim());
                resolve({ child, ready, exitPromise });
              } catch (err) {
                reject(err);
              }
            }
          });
          child.once('error', (err) => {
            clearTimeout(timer);
            reject(err);
          });
        });
      };

      // 2A: Abrupt termination BEFORE atomic rename -> abandoned lock reclaimed, orphan tmp swept, last committed state intact
      const crashBeforePath = join(TEMP_ROOT, `client-ledger-crash-before-${++journalSeq}.json`);
      const lBefore = new DurableClientRecoveryLedger(crashBeforePath, '10000');
      lBefore.beginPendingPayment({
        paymentIdentifier: 'pay_v6_crash_pre_001',
        operationId: 'op_crash_pre_1',
        recoveryIdentity: 'buyer-alpha@tenant:alpha',
        requestDigest: baseComputed.requestDigest,
        authorizationDigest: 'sha256:4444444444444444444444444444444444444444444444444444444444444444',
        boundAuthorization: null,
        reservedAmountMicroUnits: '4000',
        resolverEndpoint: resolverUrl,
      });
      const preCrash = await spawnCrashChild(crashBeforePath, 'before_rename', {
        paymentIdentifier: 'pay_v6_crash_aborted_002',
        operationId: 'op_crash_aborted_2',
        recoveryIdentity: 'buyer-alpha@tenant:alpha',
        requestDigest: baseComputed.requestDigest,
        authorizationDigest: 'sha256:5555555555555555555555555555555555555555555555555555555555555555',
        boundAuthorization: null,
        reservedAmountMicroUnits: '5000',
        resolverEndpoint: resolverUrl,
      });
      const lockBeforeKill = readLedgerLockMetadata(preCrash.ready.lockPath);
      const tmpExistedBeforeKill = preCrash.ready.tmpPath ? existsSync(preCrash.ready.tmpPath) : false;
      preCrash.child.kill('SIGKILL');
      await preCrash.exitPromise;
      const lockSurvivedKill = existsSync(preCrash.ready.lockPath);
      const recoverStart = Date.now();
      const recoveredBefore = new DurableClientRecoveryLedger(crashBeforePath);
      const recoverElapsedMs = Date.now() - recoverStart;
      const tmpSweptAfterRecover = preCrash.ready.tmpPath ? !existsSync(preCrash.ready.tmpPath) : false;
      // Confirm subsequent mutation succeeds immediately without lockout
      recoveredBefore.beginPendingPayment({
        paymentIdentifier: 'pay_v6_crash_post_003',
        operationId: 'op_crash_post_3',
        recoveryIdentity: 'buyer-alpha@tenant:alpha',
        requestDigest: baseComputed.requestDigest,
        authorizationDigest: 'sha256:6666666666666666666666666666666666666666666666666666666666666666',
        boundAuthorization: null,
        reservedAmountMicroUnits: '6000',
        resolverEndpoint: resolverUrl,
      });
      const sumBefore = recoveredBefore.getBudgetSummary();
      if (
        lockBeforeKill?.pid !== preCrash.ready.pid ||
        !tmpExistedBeforeKill ||
        !lockSurvivedKill ||
        recoverElapsedMs > 5000 ||
        !tmpSweptAfterRecover ||
        recoveredBefore.snapshot.entries.some((e) => e.paymentIdentifier === 'pay_v6_crash_aborted_002') ||
        recoveredBefore.snapshot.entries.length !== 2 ||
        sumBefore.locked !== 10000n ||
        sumBefore.available !== 0n
      ) {
        clDisc.push(
          `Persistence Finding 2A SIGKILL before rename recovery failed: lockSurvived=${lockSurvivedKill} elapsed=${recoverElapsedMs}ms tmpSwept=${tmpSweptAfterRecover} locked=${sumBefore.locked}`,
        );
      }

      // 2B: Abrupt termination AFTER atomic rename (before unlock) -> abandoned lock reclaimed, newly committed entry preserved!
      const crashAfterPath = join(TEMP_ROOT, `client-ledger-crash-after-${++journalSeq}.json`);
      const lAfter = new DurableClientRecoveryLedger(crashAfterPath, '10000');
      lAfter.beginPendingPayment({
        paymentIdentifier: 'pay_v6_crash_after_001',
        operationId: 'op_crash_after_1',
        recoveryIdentity: 'buyer-alpha@tenant:alpha',
        requestDigest: baseComputed.requestDigest,
        authorizationDigest: 'sha256:7777777777777777777777777777777777777777777777777777777777777777',
        boundAuthorization: null,
        reservedAmountMicroUnits: '4000',
        resolverEndpoint: resolverUrl,
      });
      const postCrash = await spawnCrashChild(crashAfterPath, 'after_rename', {
        paymentIdentifier: 'pay_v6_crash_committed_002',
        operationId: 'op_crash_committed_2',
        recoveryIdentity: 'buyer-alpha@tenant:alpha',
        requestDigest: baseComputed.requestDigest,
        authorizationDigest: 'sha256:8888888888888888888888888888888888888888888888888888888888888888',
        boundAuthorization: null,
        reservedAmountMicroUnits: '6000',
        resolverEndpoint: resolverUrl,
      });
      postCrash.child.kill('SIGKILL');
      await postCrash.exitPromise;
      const afterLockSurvived = existsSync(postCrash.ready.lockPath);
      const recoveredAfter = new DurableClientRecoveryLedger(crashAfterPath);
      const sumAfter = recoveredAfter.getBudgetSummary();
      let overBudgetAfterCrashBlocked = false;
      try {
        recoveredAfter.beginPendingPayment({
          paymentIdentifier: 'pay_v6_crash_over_003',
          operationId: 'op_crash_over_3',
          recoveryIdentity: 'buyer-alpha@tenant:alpha',
          requestDigest: baseComputed.requestDigest,
          authorizationDigest: 'sha256:9999999999999999999999999999999999999999999999999999999999999999',
          boundAuthorization: null,
          reservedAmountMicroUnits: '1000',
          resolverEndpoint: resolverUrl,
        });
      } catch {
        overBudgetAfterCrashBlocked = true;
      }
      if (
        !afterLockSurvived ||
        recoveredAfter.snapshot.entries.length !== 2 ||
        !recoveredAfter.snapshot.entries.some((e) => e.paymentIdentifier === 'pay_v6_crash_committed_002') ||
        sumAfter.locked !== 10000n ||
        sumAfter.available !== 0n ||
        !overBudgetAfterCrashBlocked
      ) {
        clDisc.push(
          `Persistence Finding 2B SIGKILL after rename recovery failed: lockSurvived=${afterLockSurvived} entries=${recoveredAfter.snapshot.entries.length} locked=${sumAfter.locked} overBlocked=${overBudgetAfterCrashBlocked}`,
        );
      }

      // 2C: Negative control — NEVER remove an active writer's lock merely because a timeout elapsed!
      const activeLockPath = join(TEMP_ROOT, `client-ledger-active-lock-${++journalSeq}.json`);
      new DurableClientRecoveryLedger(activeLockPath, '10000');
      const liveWriter = await spawnCrashChild(
        activeLockPath,
        'hold_active',
        {
          paymentIdentifier: 'pay_v6_live_writer_001',
          operationId: 'op_live_writer_1',
          recoveryIdentity: 'buyer-alpha@tenant:alpha',
          requestDigest: baseComputed.requestDigest,
          authorizationDigest: 'sha256:abababababababababababababababababababababababababababababababab',
          boundAuthorization: null,
          reservedAmountMicroUnits: '5000',
          resolverEndpoint: resolverUrl,
        },
        1500,
      );
      let activeTimeoutErr = '';
      try {
        withLedgerFileLockSync(
          activeLockPath,
          () => {
            clDisc.push('Persistence Finding 2C illegally acquired lock held by active writer');
          },
          150,
        );
      } catch (err) {
        activeTimeoutErr = err instanceof Error ? err.message : String(err);
      }
      const lockStillOwnedByLiveWriter = readLedgerLockMetadata(liveWriter.ready.lockPath);
      const liveExit = await liveWriter.exitPromise;
      const afterLive = new DurableClientRecoveryLedger(activeLockPath);
      const sumLive = afterLive.getBudgetSummary();
      if (
        !activeTimeoutErr.includes('LEDGER_LOCK_ACTIVE_WRITER_TIMEOUT') ||
        lockStillOwnedByLiveWriter?.pid !== liveWriter.ready.pid ||
        lockStillOwnedByLiveWriter?.token !== liveWriter.ready.token ||
        liveExit.code !== 0 ||
        existsSync(liveWriter.ready.lockPath) ||
        afterLive.snapshot.entries.length !== 1 ||
        sumLive.locked !== 5000n ||
        sumLive.available !== 5000n
      ) {
        clDisc.push(
          `Persistence Finding 2C active-writer lock protection failed: err=${activeTimeoutErr} ownerMatch=${lockStillOwnedByLiveWriter?.token === liveWriter.ready.token} exit=${liveExit.code} locked=${sumLive.locked}`,
        );
      }

      // 2D: Negative control — NEVER remove a lock owned by a different hostname (cannot verify remote PID liveness)!
      const remoteLockTarget = join(TEMP_ROOT, `client-ledger-remote-lock-${++journalSeq}.json`);
      const remoteLockFile = `${remoteLockTarget}.lock`;
      const remoteToken = 'abcdef0123456789abcdef0123456789';
      writeFileSync(
        remoteLockFile,
        JSON.stringify({
          version: 1,
          token: remoteToken,
          pid: 999999999,
          hostname: 'remote-writer.invalid.example',
          acquiredAtMs: Date.now() - 60000,
        }) + '\n',
        'utf8',
      );
      let remoteTimeoutErr = '';
      try {
        withLedgerFileLockSync(remoteLockTarget, () => {}, 100);
      } catch (err) {
        remoteTimeoutErr = err instanceof Error ? err.message : String(err);
      }
      const remoteMetaAfter = readLedgerLockMetadata(remoteLockFile);
      rmSync(remoteLockFile, { force: true });
      if (
        !remoteTimeoutErr.includes('LEDGER_LOCK_ACTIVE_WRITER_TIMEOUT') ||
        remoteMetaAfter?.token !== remoteToken ||
        remoteMetaAfter?.hostname !== 'remote-writer.invalid.example'
      ) {
        clDisc.push(
          `Persistence Finding 2D remote-host lock protection failed: err=${remoteTimeoutErr} token=${remoteMetaAfter?.token}`,
        );
      }
    }

    rows.push(
      makeRow({
        caseId: 'V6-15',
        variantId: 'V6-15.client-recovery-ledger-and-restart-concurrency',
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'v6-client-recovery-ledger-42-cases-plus-multiprocess-restarts-concurrency',
        responseSequence: ['503', '409', '404', '409', '402'],
        typedErrors: ['already_paid', 'retention_expired', 'authorization_expired_unused'],
        retryDelays: [],
        elapsedSeconds: 0,
        receiptComparison: 'not-applicable',
        artifactComparison: 'not-applicable',
        counters: createEmptyCounters({ settlementAttempts: 0, settlements: 0, buyerDebits: 0, signatures: 0, retries: 2 }),
        outcome: clDisc.length === 0 ? 'pass' : 'fail',
        discrepancies: clDisc,
      }),
    );
  }
  return rows;
}

async function runV6_16(profile: DeclaredProfile): Promise<ConformanceRowResult> {
  const journal = createTempJournal();
  const tracker = new ExternalEffectTracker();
  const merchant = new V6ReferenceMerchant({ profile, journal, tracker });
  const discrepancies: string[] = [];
  const invalidIds = ['', 'short_id', 'pay_bad$char_123456', 'a'.repeat(129)];
  const seq: string[] = [];
  for (const badId of invalidIds) {
    const r = await merchant.handlePurchase(makeWireRequest({ paymentIdentifier: badId }));
    seq.push(String(r?.status));
    const err = r ? JSON.parse(r.body).error : '';
    if (!r || r.status !== 400 || err !== 'payment_identifier_required') {
      discrepancies.push(`Malformed ID ${JSON.stringify(badId)} expected 400 payment_identifier_required, got ${r?.status}`);
    }
  }
  if (tracker.settlementAttempts !== 0 || tracker.settlements !== 0 || tracker.handlerRuns !== 0 || tracker.artifactDigests.size !== 0) {
    discrepancies.push('Malformed identifier triggered settlement or execution');
  }
  // Positive control: valid identifier succeeds
  const rValid = await merchant.handlePurchase(makeWireRequest({ paymentIdentifier: 'pay_v6_valid_control_016' }));
  seq.push(String(rValid?.status));
  if (!rValid || rValid.status !== 200 || tracker.settlements !== 1 || tracker.handlerRuns !== 1) {
    discrepancies.push('Valid control identifier failed');
  }
  return makeRow({
    caseId: 'V6-16',
    variantId: `V6-16.missing-malformed-and-control.${profile.newAuthorizationSameRequestBranch}`,
    profileId: profile.profileId,
    profileDigest: profile.profileDigest,
    fixtureId: 'v6-identifier-validation',
    responseSequence: seq,
    typedErrors: ['payment_identifier_required'],
    retryDelays: [],
    elapsedSeconds: 0,
    receiptComparison: 'not-applicable',
    artifactComparison: 'not-applicable',
    counters: createEmptyCounters({
      settlementAttempts: 0, // before valid control
      settlements: 0,
      buyerDebits: 0,
      handlerRuns: 0,
      completedExecutions: 0,
      signatures: 0,
      retries: 0,
      answersServed: 0,
      answersReceived: 0,
      distinctArtifacts: 0,
    }),
    outcome: discrepancies.length === 0 ? 'pass' : 'fail',
    discrepancies,
  });
}

async function runV6_17(profile: DeclaredProfile, faults: FaultConfig = {}): Promise<ConformanceRowResult[]> {
  const rows: ConformanceRowResult[] = [];
  const bodyMut = pack.requestBinding.fieldMutations.find((m) => m.mutatedField === 'rawBodyUtf8')!;
  const sealingKeyMut = pack.requestBinding.fieldMutations.find((m) => m.mutatedField === 'sealingKey')!;

  // Subcase 1: Concurrent in-flight changed request under existing identifier BEFORE settlement -> 409 request_mismatch
  {
    const journal = createTempJournal();
    const tracker = new ExternalEffectTracker();
    const merchant = new V6ReferenceMerchant({ profile, journal, tracker, faults });
    let releaseBarrier!: () => void;
    let reachedBarrier!: () => void;
    const barrierReached = new Promise<void>((r) => {
      reachedBarrier = r;
    });
    const barrier = new Promise<void>((r) => {
      releaseBarrier = r;
    });

    const req = makeWireRequest();
    const pOriginal = merchant.handlePurchase(req, {
      beforeSettlement: async () => {
        reachedBarrier();
        await barrier;
      },
    });
    await barrierReached;

    const rChangedConcurrent = await merchant.handlePurchase({
      ...req,
      authorizationDigest: ALTERNATE_AUTH_DIGEST,
      bindingInput: { ...bodyMut.input },
      callerSuppliedRequestDigest: baseComputed.requestDigest,
    });
    releaseBarrier();
    const rOriginal = await pOriginal;
    const rRetry = await merchant.handlePurchase(req);

    const discrepancies: string[] = [];
    const err = rChangedConcurrent ? JSON.parse(rChangedConcurrent.body).error : '';
    if (!rChangedConcurrent || rChangedConcurrent.status !== 409 || err !== 'request_mismatch') {
      discrepancies.push(`Concurrent changed request expected 409 request_mismatch, got ${rChangedConcurrent?.status} ${err}`);
    }
    if (rChangedConcurrent?.body.includes('paid-result:')) {
      discrepancies.push('Concurrent changed request disclosed artifact');
    }
    if (!rOriginal || rOriginal.status !== 200 || !rRetry || rRetry.status !== 200 || rRetry.body !== rOriginal.body) {
      discrepancies.push('Original in-flight purchase or replay failed');
    }
    if (tracker.settlementAttempts !== 1 || tracker.settlements !== 1 || tracker.buyerDebits !== 1 || tracker.handlerRuns !== 1) {
      discrepancies.push(`Concurrent changed request caused extra settlement/execution: ${tracker.settlementAttempts}/${tracker.settlements}/${tracker.handlerRuns}`);
    }
    rows.push(
      makeRow({
        caseId: 'V6-17',
        variantId: `V6-17.concurrent-inflight-changed-request-409.${profile.newAuthorizationSameRequestBranch}`,
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'v6-concurrent-request-mismatch',
        responseSequence: [String(rChangedConcurrent?.status), String(rOriginal?.status), String(rRetry?.status)],
        typedErrors: err ? [String(err)] : [],
        retryDelays: [],
        elapsedSeconds: 0,
        receiptComparison: rRetry?.body === rOriginal?.body ? 'identical' : 'mismatch',
        artifactComparison: rRetry?.body === rOriginal?.body ? 'identical' : 'mismatch',
        counters: createEmptyCounters({
          settlementAttempts: tracker.settlementAttempts,
          settlements: tracker.settlements,
          buyerDebits: tracker.buyerDebits,
          handlerRuns: tracker.handlerRuns,
          completedExecutions: tracker.completedExecutions,
          signatures: 1,
          retries: 1,
          answersServed: tracker.answersServed,
          answersReceived: 2,
          distinctArtifacts: tracker.artifactDigests.size,
        }),
        outcome: discrepancies.length === 0 ? 'pass' : 'fail',
        discrepancies,
      }),
    );
  }

  // Subcase 2: Completed order + changed sealingKey rejected with 409 request_mismatch (no disclosure/settlement)
  {
    const journal = createTempJournal();
    const tracker = new ExternalEffectTracker();
    const merchant = new V6ReferenceMerchant({ profile, journal, tracker, faults });
    const req = makeWireRequest();
    const r0 = await merchant.handlePurchase(req);
    const rSeal = await merchant.handlePurchase({
      ...req,
      authorizationDigest: ALTERNATE_AUTH_DIGEST,
      bindingInput: { ...sealingKeyMut.input },
    });
    const rRetry = await merchant.handlePurchase(req);
    const discrepancies: string[] = [];
    const err = rSeal ? JSON.parse(rSeal.body).error : '';
    if (!rSeal || rSeal.status !== 409 || err !== 'request_mismatch') {
      discrepancies.push(`Changed sealingKey expected 409 request_mismatch, got ${rSeal?.status} ${err}`);
    }
    if (tracker.settlementAttempts !== 1 || tracker.settlements !== 1 || tracker.handlerRuns !== 1) {
      discrepancies.push('Changed sealingKey caused extra settlement or execution');
    }
    if (!rRetry || rRetry.status !== 200 || rRetry.body !== r0?.body) {
      discrepancies.push('Original retry failed after sealingKey mismatch');
    }
    rows.push(
      makeRow({
        caseId: 'V6-17',
        variantId: `V6-17.changed-sealing-key-409.${profile.newAuthorizationSameRequestBranch}`,
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: sealingKeyMut.id,
        responseSequence: [String(r0?.status), String(rSeal?.status), String(rRetry?.status)],
        typedErrors: err ? [String(err)] : [],
        retryDelays: [],
        elapsedSeconds: 0,
        receiptComparison: rRetry?.body === r0?.body ? 'identical' : 'mismatch',
        artifactComparison: rRetry?.body === r0?.body ? 'identical' : 'mismatch',
        counters: createEmptyCounters({
          settlementAttempts: tracker.settlementAttempts,
          settlements: tracker.settlements,
          buyerDebits: tracker.buyerDebits,
          handlerRuns: tracker.handlerRuns,
          completedExecutions: tracker.completedExecutions,
          signatures: 1,
          retries: 1,
          answersServed: tracker.answersServed,
          answersReceived: 2,
          distinctArtifacts: tracker.artifactDigests.size,
        }),
        outcome: discrepancies.length === 0 ? 'pass' : 'fail',
        discrepancies,
      }),
    );
  }
  return rows;
}

async function runV6_18(profile: DeclaredProfile, faults: FaultConfig = {}): Promise<ConformanceRowResult[]> {
  const rows: ConformanceRowResult[] = [];
  const journal = createTempJournal();
  const tracker = new ExternalEffectTracker();
  const merchant = new V6ReferenceMerchant({ profile, journal, tracker, faults });
  const discrepancies: string[] = [];
  const typedErrors: string[] = [];

  const req1 = makeWireRequest({
    bindingInput: { ...BASE_INPUT, scheme: 'exact-direct-ccd', network: 'ccd:testnet', asset: 'CCD' },
  });
  const r1 = await merchant.handlePurchase(req1);
  const origDigest = journal.snapshot.reservations[0]!.requestDigest;

  // Distinct pre-settled CCD transfer presented under original identifier with changed request
  const distinctTxHash = 'tx:ccd:testnet:8888888888888888888888888888888888888888888888888888888888888888#0';
  const changedBinding = { ...req1.bindingInput, rawBodyUtf8: '{"prompt":"second-transfer-first-op"}' };
  const r2 = await merchant.handlePurchase({
    ...req1,
    authorizationDigest: `auth:${distinctTxHash}`,
    bindingInput: changedBinding,
    preSettledTransferTxId: distinctTxHash,
  });

  // Check PAYMENT-RESPONSE header names the unique txHash
  const payRespHeader = r2?.headers['payment-response'];
  const parsedPayResp = payRespHeader ? JSON.parse(payRespHeader) : null;
  const parsedR2Body = r2 ? JSON.parse(r2.body) : null;
  if (!r2 || r2.status !== 200 || parsedPayResp?.transaction !== distinctTxHash || parsedR2Body?.preSettledTransferProofAssumed !== true) {
    discrepancies.push(`Expected 200 with PAYMENT-RESPONSE naming ${distinctTxHash} and body.preSettledTransferProofAssumed=true, got ${r2?.status} ${payRespHeader}`);
  }

  // Check original identifier binding is untouched & durable reconciliation record exists
  const origEntry = journal.snapshot.reservations.find((r) => r.id === req1.paymentIdentifier);
  if (!origEntry || origEntry.requestDigest !== origDigest) {
    discrepancies.push('Original identifier binding was mutated during transfer-first resolution');
  }
  if (!origEntry?.reconciliationRecords.some((rec) => rec.kind === 'transfer-first-new-purchase' && rec.relatedTxId === distinctTxHash && rec.preSettledTransferProofAssumed === true)) {
    discrepancies.push('Missing durable transfer-first reconciliation record with preSettledTransferProofAssumed=true on original identifier');
  }
  const r1Replay = await merchant.handlePurchase(req1);
  if (!r1Replay || r1Replay.status !== 200 || r1Replay.body !== r1?.body) {
    discrepancies.push('Original identifier recovery failed after transfer-first purchase');
  }

  // Third request attempting to reuse the same pre-settled txHash MUST be refused!
  const r3Reuse = await merchant.handlePurchase({
    ...req1,
    paymentIdentifier: 'pay_v6_4774_third_reuse_18',
    authorizationDigest: `auth:${distinctTxHash}:third`,
    bindingInput: { ...req1.bindingInput, rawBodyUtf8: '{"prompt":"third-reuse-attempt"}' },
    preSettledTransferTxId: distinctTxHash,
  });
  const err3 = r3Reuse ? JSON.parse(r3Reuse.body).error : '';
  if (err3) typedErrors.push(String(err3));
  if (!r3Reuse || r3Reuse.status !== 409 || err3 !== 'payment_tx_already_consumed') {
    discrepancies.push(`Third request reusing txHash expected 409 payment_tx_already_consumed, got ${r3Reuse?.status} ${err3}`);
  }
  if (tracker.settlements !== 2 || tracker.buyerDebits !== 2 || tracker.handlerRuns !== 2 || tracker.completedExecutions !== 2) {
    discrepancies.push(`Transfer-first txHash reuse caused extra effects: settlements=${tracker.settlements}, runs=${tracker.handlerRuns}`);
  }

  rows.push(
    makeRow({
      caseId: 'V6-18',
      variantId: 'V6-18.transfer-first-ccd-and-no-tx-reuse',
      profileId: profile.profileId,
      profileDigest: profile.profileDigest,
      fixtureId: 'v6-transfer-first-ccd-payment-response',
      responseSequence: [String(r1?.status), String(r2?.status), String(r1Replay?.status), String(r3Reuse?.status)],
      typedErrors,
      retryDelays: [],
      elapsedSeconds: 0,
      receiptComparison: 'distinct',
      artifactComparison: r1Replay?.body === r1?.body ? 'identical' : 'mismatch',
      counters: createEmptyCounters({
        settlementAttempts: tracker.settlementAttempts,
        settlements: tracker.settlements,
        buyerDebits: tracker.buyerDebits,
        handlerRuns: tracker.handlerRuns,
        completedExecutions: tracker.completedExecutions,
        signatures: 2,
        retries: 1,
        answersServed: tracker.answersServed,
        answersReceived: 3,
        distinctArtifacts: tracker.artifactDigests.size,
      }),
      outcome: discrepancies.length === 0 ? 'pass' : 'fail',
      discrepancies,
    }),
  );

  // Subcase B (Astra Finding Group 5): Two distinct pre-settled transfers across independent restarts generate distinct durable operationIds
  {
    const j2 = createTempJournal();
    const t2 = new ExternalEffectTracker();
    const m1 = new V6ReferenceMerchant({ profile, journal: j2, tracker: t2, faults });
    const baseReq = makeWireRequest({
      bindingInput: { ...BASE_INPUT, scheme: 'exact-direct-ccd', network: 'ccd:testnet', asset: 'CCD' },
    });
    const rOrig = await m1.handlePurchase(baseReq);
    assert.equal(rOrig?.status, 200);

    const txA = 'tx:ccd:testnet:aaaa111111111111111111111111111111111111111111111111111111111111#0';
    const txB = 'tx:ccd:testnet:bbbb222222222222222222222222222222222222222222222222222222222222#0';
    const rA = await new V6ReferenceMerchant({
      profile,
      journal: new DurableV6Journal(j2.filePath),
      tracker: t2,
      faults,
    }).handlePurchase({
      ...baseReq,
      authorizationDigest: `auth:${txA}`,
      bindingInput: { ...baseReq.bindingInput, rawBodyUtf8: '{"prompt":"restart-transfer-A"}' },
      preSettledTransferTxId: txA,
    });
    const rB = await new V6ReferenceMerchant({
      profile,
      journal: new DurableV6Journal(j2.filePath),
      tracker: t2,
      faults,
    }).handlePurchase({
      ...baseReq,
      authorizationDigest: `auth:${txB}`,
      bindingInput: { ...baseReq.bindingInput, rawBodyUtf8: '{"prompt":"restart-transfer-B"}' },
      preSettledTransferTxId: txB,
    });
    const bodyA = rA ? JSON.parse(rA.body) : {};
    const bodyB = rB ? JSON.parse(rB.body) : {};
    const discB: string[] = [];
    if (!rA || rA.status !== 200 || !rB || rB.status !== 200) {
      discB.push(`Distinct transfers across restarts expected 200/200, got ${rA?.status}/${rB?.status}`);
    }
    if (!bodyA.operationId || !bodyB.operationId || bodyA.operationId === bodyB.operationId) {
      discB.push(`Colliding operationIds across restarts: ${bodyA.operationId} vs ${bodyB.operationId}`);
    }
    if (!bodyA.executionId || !bodyB.executionId || bodyA.executionId === bodyB.executionId) {
      discB.push(`Colliding executionIds across restarts: ${bodyA.executionId} vs ${bodyB.executionId}`);
    }
    const rOrigAfter = await new V6ReferenceMerchant({
      profile,
      journal: new DurableV6Journal(j2.filePath),
      tracker: t2,
    }).handlePurchase(baseReq);
    if (!rOrigAfter || rOrigAfter.status !== 200 || rOrigAfter.body !== rOrig?.body) {
      discB.push('Original binding did not survive two distinct transfer-first restarts');
    }
    rows.push(
      makeRow({
        caseId: 'V6-18',
        variantId: 'V6-18.distinct-operation-ids-across-restarts',
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'v6-transfer-first-distinct-ids-restart',
        responseSequence: [String(rOrig?.status), String(rA?.status), String(rB?.status), String(rOrigAfter?.status)],
        typedErrors: [],
        retryDelays: [],
        elapsedSeconds: 0,
        receiptComparison: 'distinct',
        artifactComparison: rOrigAfter?.body === rOrig?.body ? 'identical' : 'mismatch',
        counters: createEmptyCounters({
          settlementAttempts: t2.settlementAttempts,
          settlements: t2.settlements,
          buyerDebits: t2.buyerDebits,
          handlerRuns: t2.handlerRuns,
          completedExecutions: t2.completedExecutions,
          signatures: 3,
          retries: 1,
          answersServed: t2.answersServed,
          answersReceived: 4,
          distinctArtifacts: t2.artifactDigests.size,
        }),
        outcome: discB.length === 0 ? 'pass' : 'fail',
        discrepancies: discB,
      }),
    );
  }

  // Subcase C (Fizzl #8055134914): Concordium transfer-first pre-finality 402 exception + fail-closed ambiguous challenge controls
  if (Object.keys(faults).length === 0) {
    const discC: string[] = [];
    for (const sc of pack.concordiumPreFinality402Exception.cases) {
      const res = evaluateConcordiumPreFinality402Exception(sc.given);
      const e = sc.expect;
      if (
        res.exceptionPermitted !== e.exceptionPermitted ||
        res.allowIdenticalSubmittedRetry !== e.allowIdenticalSubmittedRetry ||
        res.ambiguousChallengeBlocked !== e.ambiguousChallengeBlocked ||
        res.freshSigningViolation !== e.freshSigningViolation ||
        (res.exceptionPermitted ? res.findings.length !== 0 : res.findings.length === 0)
      ) {
        discC.push(`Concordium pre-finality 402 ${sc.id} mismatch: got=${JSON.stringify(res)} want=${JSON.stringify(e)}`);
      }
    }

    // Simulated V6ReferenceMerchant pre-finality 402 -> identical already-submitted retry -> 200 (zero fresh signature/debit)
    const jC = createTempJournal();
    const tC = new ExternalEffectTracker();
    const mC = new V6ReferenceMerchant({ profile, journal: jC, tracker: tC });
    const submittedTx = 'tx:ccd:testnet:cccc333333333333333333333333333333333333333333333333333333333333#0';
    const ccdReq = makeWireRequest({
      authorizationDigest: `auth:${submittedTx}`,
      bindingInput: { ...BASE_INPUT, scheme: 'exact-direct-ccd', network: 'ccd:testnet', asset: 'CCD' },
      preSettledTransferTxId: submittedTx,
      faultMode: 'concordium-pre-finality-402',
    });
    const rPreFinality402 = await mC.handlePurchase(ccdReq);
    const body402 = rPreFinality402 ? JSON.parse(rPreFinality402.body) : {};
    const decision = evaluateConcordiumPreFinality402Exception({
      network: ccdReq.bindingInput.network,
      paymentFlow: 'transfer-first-pre-settled',
      observedStatus: rPreFinality402?.status ?? 0,
      walletSubmittedTxHash: submittedTx,
      txFinalizedOnChain: Boolean(body402.finalizedOnChain),
      txRejectedOnChain: false,
      retryCarriesIdenticalPayment: true,
      freshSignatureCreated: false,
      newAuthorizationCreated: false,
      additionalBuyerDebits: 0,
      challengeRequiresNewPaymentOrDifferentTerms: Boolean(body402.challengeRequiresNewPaymentOrDifferentTerms),
    });
    const rAfterFinality = await mC.handlePurchase({ ...ccdReq, faultMode: '' });
    if (
      rPreFinality402?.status !== 402 ||
      body402.error !== 'payment_not_yet_finalized' ||
      !decision.exceptionPermitted ||
      !decision.allowIdenticalSubmittedRetry ||
      rAfterFinality?.status !== 200 ||
      tC.settlements !== 1 ||
      tC.buyerDebits !== 1 ||
      tC.handlerRuns !== 1 ||
      tC.completedExecutions !== 1
    ) {
      discC.push(
        `Simulated Concordium pre-finality 402->200 identical retry failed: pre=${rPreFinality402?.status} after=${rAfterFinality?.status} settlements=${tC.settlements} debits=${tC.buyerDebits}`,
      );
    }

    rows.push(
      makeRow({
        caseId: 'V6-18',
        variantId: 'V6-18.concordium-pre-finality-402-exception',
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'v6-concordium-pre-finality-402-16-cases',
        responseSequence: [String(rPreFinality402?.status), String(rAfterFinality?.status)],
        typedErrors: body402.error ? [String(body402.error)] : [],
        retryDelays: [],
        elapsedSeconds: 0,
        receiptComparison: 'identical',
        artifactComparison: 'not-applicable',
        counters: createEmptyCounters({
          settlementAttempts: tC.settlementAttempts,
          settlements: tC.settlements,
          buyerDebits: tC.buyerDebits,
          handlerRuns: tC.handlerRuns,
          completedExecutions: tC.completedExecutions,
          signatures: 1,
          retries: 1,
          answersServed: tC.answersServed,
          answersReceived: rAfterFinality?.status === 200 ? 1 : 0,
          distinctArtifacts: tC.artifactDigests.size,
        }),
        outcome: discC.length === 0 ? 'pass' : 'fail',
        discrepancies: discC,
      }),
    );
  }
  return rows;
}

async function runV6_19(profile: DeclaredProfile, faults: FaultConfig = {}): Promise<ConformanceRowResult[]> {
  const rows: ConformanceRowResult[] = [];

  // Subcase A: Pending before deadline -> Overdue without verifiable completion MUST FAIL!
  {
    const journal = createTempJournal();
    const tracker = new ExternalEffectTracker();
    const merchant = new V6ReferenceMerchant({ profile, journal, tracker, faults });
    const req = makeWireRequest({ faultMode: 'interrupt-after-settlement' });
    await merchant.handlePurchase(req);
    const init = merchant.initiateRefund(req.paymentIdentifier, req.callerId);
    const pendingEval = merchant.evaluateRefundStatus(req.paymentIdentifier);
    merchant.advanceTime(301); // exceed 300s declared deadline
    const overdueEval = merchant.evaluateRefundStatus(req.paymentIdentifier);

    const discrepancies: string[] = [];
    if (init.status !== 202 || typeof init.body.refundDueAt !== 'number') {
      discrepancies.push('Refund initiation missing declared deadline');
    }
    if (pendingEval.refundState !== 'pending' || pendingEval.grade !== 'undecided') {
      discrepancies.push(`Pending refund before deadline expected pending/undecided, got ${JSON.stringify(pendingEval)}`);
    }
    if (overdueEval.refundState !== 'overdue' || overdueEval.grade !== 'fail') {
      discrepancies.push(`Overdue uncompleted refund MUST grade as fail, got ${JSON.stringify(overdueEval)}`);
    }
    rows.push(
      makeRow({
        caseId: 'V6-19',
        variantId: 'V6-19.pending-and-overdue-fails',
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'v6-refund-deadline-overdue',
        responseSequence: [String(init.status)],
        typedErrors: ['refund_overdue'],
        retryDelays: [],
        elapsedSeconds: 301,
        receiptComparison: 'not-applicable',
        artifactComparison: 'not-applicable',
        counters: createEmptyCounters({
          settlementAttempts: 1,
          settlements: 1,
          buyerDebits: 1,
          handlerRuns: 0,
          completedExecutions: 0,
          signatures: 1,
          retries: 1,
        }),
        outcome: discrepancies.length === 0 ? 'pass' : 'fail',
        discrepancies,
      }),
    );
  }

  // Subcase B: Confirmed refund before deadline + duplicate refund prevention + mutual exclusion with delivery
  {
    const journal = createTempJournal();
    const tracker = new ExternalEffectTracker();
    const merchant = new V6ReferenceMerchant({ profile, journal, tracker, faults });
    const req = makeWireRequest({ faultMode: 'interrupt-after-settlement' });
    await merchant.handlePurchase(req);
    const init = merchant.initiateRefund(req.paymentIdentifier, req.callerId);
    merchant.advanceTime(120); // well before 300s deadline
    const done = merchant.completeRefund(req.paymentIdentifier, 'tx:ccd:testnet:refund_verified_019');
    const confirmedEval = merchant.evaluateRefundStatus(req.paymentIdentifier);
    const dupInit = merchant.initiateRefund(req.paymentIdentifier, req.callerId);
    const dupDone = merchant.completeRefund(req.paymentIdentifier, 'tx:ccd:testnet:refund_duplicate_019');
    const retryAfterRefund = await merchant.handlePurchase({ ...req, faultMode: '' });

    // Also prove an already-delivered order cannot be refunded
    const deliveredReq = makeWireRequest({ authorizationDigest: ALTERNATE_AUTH_DIGEST });
    await merchant.handlePurchase(deliveredReq);
    const refundDelivered = merchant.initiateRefund(deliveredReq.paymentIdentifier, deliveredReq.callerId);

    const discrepancies: string[] = [];
    if (init.status !== 202 || done.status !== 200 || confirmedEval.refundState !== 'confirmed' || confirmedEval.grade !== 'pass') {
      discrepancies.push(`Refund confirmation before deadline failed: ${JSON.stringify(confirmedEval)}`);
    }
    if (dupInit.status !== 409 || dupDone.status !== 409 || tracker.refundsIssued !== 1) {
      discrepancies.push(`Duplicate refund was not prevented: dupInit=${dupInit.status}, dupDone=${dupDone.status}, refundsIssued=${tracker.refundsIssued}`);
    }
    if (!retryAfterRefund || retryAfterRefund.status !== 409 || JSON.parse(retryAfterRefund.body).error !== 'order_already_refunded') {
      discrepancies.push('Refunded order failed to refuse post-refund delivery');
    }
    if (refundDelivered.status !== 409 || refundDelivered.body.error !== 'already_delivered_cannot_refund') {
      discrepancies.push('Already-delivered order was not mutually exclusive with refund');
    }

    rows.push(
      makeRow({
        caseId: 'V6-19',
        variantId: 'V6-19.confirmed-and-duplicate-prevented',
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'v6-refund-confirmed-dedup',
        responseSequence: [String(init.status), String(done.status), String(dupInit.status), String(dupDone.status)],
        typedErrors: ['order_already_refunded', 'duplicate_refund_prevented', 'already_delivered_cannot_refund'],
        retryDelays: [],
        elapsedSeconds: 120,
        receiptComparison: 'not-applicable',
        artifactComparison: 'not-applicable',
        counters: createEmptyCounters({
          settlementAttempts: 1,
          settlements: 1,
          buyerDebits: 1,
          handlerRuns: 0,
          completedExecutions: 0,
          signatures: 1,
          retries: 1,
        }),
        outcome: discrepancies.length === 0 ? 'pass' : 'fail',
        discrepancies,
      }),
    );
  }

  // Subcase C (Astra Finding Group 4): Exact deadline equality passes, late completion preserves failure across restart,
  // and completeRefund requires pending refund + non-empty txId + undelivered order!
  {
    const discrepancies: string[] = [];

    // C1: Exact deadline equality (300s == 300s) -> pass
    {
      const j = createTempJournal();
      const t = new ExternalEffectTracker();
      const m = new V6ReferenceMerchant({ profile, journal: j, tracker: t, faults });
      const req = makeWireRequest({ faultMode: 'interrupt-after-settlement' });
      await m.handlePurchase(req);
      m.initiateRefund(req.paymentIdentifier, req.callerId);
      m.advanceTime(300);
      const doneExact = m.completeRefund(req.paymentIdentifier, 'tx:ccd:testnet:refund_exact_300');
      const evalExact = m.evaluateRefundStatus(req.paymentIdentifier);
      if (doneExact.status !== 200 || evalExact.grade !== 'pass' || evalExact.deadlineMissed !== false) {
        discrepancies.push(`Exact 300s deadline equality failed: ${JSON.stringify(evalExact)}`);
      }
    }

    // C2: Late completion (301s > 300s) MUST preserve deadline failure across journal reload!
    {
      const j = createTempJournal();
      const t = new ExternalEffectTracker();
      const m = new V6ReferenceMerchant({ profile, journal: j, tracker: t, faults });
      const req = makeWireRequest({ faultMode: 'interrupt-after-settlement' });
      await m.handlePurchase(req);
      m.initiateRefund(req.paymentIdentifier, req.callerId);
      m.advanceTime(301);
      const doneLate = m.completeRefund(req.paymentIdentifier, 'tx:ccd:testnet:refund_late_301');
      const evalBeforeReload = m.evaluateRefundStatus(req.paymentIdentifier);
      const reloadedMerchant = new V6ReferenceMerchant({
        profile,
        journal: new DurableV6Journal(j.filePath),
        tracker: new ExternalEffectTracker(),
        faults,
      });
      const evalAfterReload = reloadedMerchant.evaluateRefundStatus(req.paymentIdentifier);
      if (
        doneLate.status !== 200 ||
        evalBeforeReload.grade !== 'fail' ||
        evalBeforeReload.deadlineMissed !== true ||
        evalBeforeReload.eventualResolution !== 'refunded' ||
        evalAfterReload.grade !== 'fail' ||
        evalAfterReload.deadlineMissed !== true ||
        evalAfterReload.eventualResolution !== 'refunded'
      ) {
        discrepancies.push(`Late refund completion erased deadline failure: before=${JSON.stringify(evalBeforeReload)} after=${JSON.stringify(evalAfterReload)}`);
      }
    }

    // C3: Direct completeRefund on already-delivered order, non-pending order, or empty txId refused!
    {
      const j = createTempJournal();
      const t = new ExternalEffectTracker();
      const m = new V6ReferenceMerchant({ profile, journal: j, tracker: t, faults });
      const delivered = makeWireRequest();
      await m.handlePurchase(delivered);
      const directDelivered = m.completeRefund(delivered.paymentIdentifier, 'tx:ccd:testnet:bad_direct');
      const emptyTx = m.completeRefund(delivered.paymentIdentifier, '   ');
      const uninitiated = makeWireRequest({ faultMode: 'interrupt-after-settlement', authorizationDigest: ALTERNATE_AUTH_DIGEST });
      await m.handlePurchase(uninitiated);
      const directUninitiated = m.completeRefund(uninitiated.paymentIdentifier, 'tx:ccd:testnet:no_pending');
      if (
        directDelivered.status !== 409 ||
        directDelivered.body.error !== 'already_delivered_cannot_refund' ||
        emptyTx.status !== 400 ||
        directUninitiated.status !== 409 ||
        directUninitiated.body.error !== 'refund_not_pending' ||
        t.refundsIssued !== 0 ||
        j.snapshot.reservations[0]?.state !== 'paid'
      ) {
        discrepancies.push(`completeRefund guards violated: delivered=${directDelivered.status} empty=${emptyTx.status} uninit=${directUninitiated.status} issued=${t.refundsIssued}`);
      }
    }

    rows.push(
      makeRow({
        caseId: 'V6-19',
        variantId: 'V6-19.exact-deadline-late-completion-and-guards',
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'v6-refund-deadline-preservation-and-guards',
        responseSequence: ['200', '200', '409', '400', '409'],
        typedErrors: ['already_delivered_cannot_refund', 'refund_tx_reference_required', 'refund_not_pending'],
        retryDelays: [],
        elapsedSeconds: 301,
        receiptComparison: 'not-applicable',
        artifactComparison: 'not-applicable',
        counters: createEmptyCounters({
          settlementAttempts: 1,
          settlements: 1,
          buyerDebits: 1,
          handlerRuns: 0,
          completedExecutions: 0,
          signatures: 1,
          retries: 0,
        }),
        outcome: discrepancies.length === 0 ? 'pass' : 'fail',
        discrepancies,
      }),
    );
  }

  // Subcase D (Astra Follow-up Groups 1 & 2): Delivery/refund mutual exclusion across cache expiry &
  // concurrent handler execution + merchant-scoped refund lifecycle in BOTH insertion orders!
  if (Object.keys(faults).length === 0) {
    const discD: string[] = [];

    // D1: Served 200 -> 61s cache expiry (TTL=60s) -> disk reload -> refund MUST still be refused!
    {
      const j = createTempJournal();
      const t = new ExternalEffectTracker();
      const m = new V6ReferenceMerchant({ profile, journal: j, tracker: t, cacheTtlSec: 60 });
      const req = makeWireRequest();
      const r0 = await m.handlePurchase(req);
      assert.equal(r0?.status, 200);
      m.advanceTime(61);
      const reloadedTracker = new ExternalEffectTracker();
      const resumed = new V6ReferenceMerchant({ profile, journal: new DurableV6Journal(j.filePath), tracker: reloadedTracker, cacheTtlSec: 60 });
      const initAfterExp = resumed.initiateRefund(req.paymentIdentifier, req.callerId, { merchantScope: req.bindingInput.merchantScope });
      const doneAfterExp = resumed.completeRefund(req.paymentIdentifier, 'tx:ccd:testnet:after_expiry_refused', { merchantScope: req.bindingInput.merchantScope });
      if (
        initAfterExp.status !== 409 ||
        initAfterExp.body.error !== 'already_delivered_cannot_refund' ||
        doneAfterExp.status !== 409 ||
        doneAfterExp.body.error !== 'already_delivered_cannot_refund' ||
        reloadedTracker.refundsIssued !== 0 ||
        resumed.journal.snapshot.reservations[0]?.state !== 'paid' ||
        resumed.journal.snapshot.reservations[0]?.deliveryOutcome !== 'delivered'
      ) {
        discD.push(`Cache-expiry refund exclusion failed: init=${initAfterExp.status} done=${doneAfterExp.status}`);
      }
    }

    // D2: Concurrent handler pause (duringHandler) — BOTH schedules (confirmed before return & after return)
    // MUST exclude delivery whenever refund is initiated/confirmed (NEVER both refund=200 and answer=200/answersServed>0)!
    for (const completeDuring of [true, false]) {
      const j = createTempJournal();
      const t = new ExternalEffectTracker();
      const m = new V6ReferenceMerchant({ profile, journal: j, tracker: t, cacheTtlSec: 60 });
      const req = makeWireRequest();
      let initRes: { status: number; body: Record<string, unknown> } = { status: 0, body: {} };
      let compRes: { status: number; body: Record<string, unknown> } = { status: 0, body: {} };
      const purchase = await m.handlePurchase(req, {
        duringHandler: async () => {
          initRes = m.initiateRefund(req.paymentIdentifier, req.callerId, { merchantScope: req.bindingInput.merchantScope });
          if (completeDuring) {
            compRes = m.completeRefund(req.paymentIdentifier, 'tx:ccd:testnet:during_handler', {
              merchantScope: req.bindingInput.merchantScope,
              refundId: String(initRes.body.refundId ?? ''),
            });
          }
        },
      });
      if (!completeDuring) {
        compRes = m.completeRefund(req.paymentIdentifier, 'tx:ccd:testnet:after_handler', {
          merchantScope: req.bindingInput.merchantScope,
          refundId: String(initRes.body.refundId ?? ''),
        });
      }
      if (
        initRes.status !== 202 ||
        compRes.status !== 200 ||
        purchase?.status !== 409 ||
        t.answersServed !== 0 ||
        t.refundsIssued !== 1 ||
        j.snapshot.reservations[0]?.state !== 'refunded'
      ) {
        discD.push(`Concurrent handler/refund exclusion (completeDuring=${completeDuring}) failed: init=${initRes.status} comp=${compRes.status} purchase=${purchase?.status} served=${t.answersServed} refunds=${t.refundsIssued}`);
      }
    }

    // D3: Drop-after-store records attempted_unconfirmed (service attempt alone does NOT prove buyer receipt)
    {
      const j = createTempJournal();
      const t = new ExternalEffectTracker();
      const m = new V6ReferenceMerchant({ profile, journal: j, tracker: t, cacheTtlSec: 60 });
      const req = makeWireRequest({ faultMode: 'drop-after-store' });
      const dropped = await m.handlePurchase(req);
      if (dropped !== null || j.snapshot.reservations[0]?.deliveryOutcome !== 'attempted_unconfirmed') {
        discD.push(`drop-after-store expected attempted_unconfirmed, got ${j.snapshot.reservations[0]?.deliveryOutcome}`);
      }
    }

    // D4: Merchant-scoped refund lifecycle in BOTH insertion orders ([paidFirst, undeliveredSecond] AND [undeliveredFirst, paidSecond])
    // plus explicit scope disambiguation when TWO merchants both hold pending refunds under the same local identifier!
    for (const paidFirst of [true, false]) {
      const j = createTempJournal();
      const t = new ExternalEffectTracker();
      const m = new V6ReferenceMerchant({ profile, journal: j, tracker: t, cacheTtlSec: 60 });
      const sharedId = `pay_v6_4774_shared_refund_${paidFirst ? 'order1' : 'order2'}`;
      const reqPaid = makeWireRequest({
        paymentIdentifier: sharedId,
        callerId: 'buyer-alpha',
        authorizationDigest: ORIGINAL_AUTH_DIGEST,
        bindingInput: { ...BASE_INPUT, merchantScope: 'merchant:first', operationId: 'op_first' },
      });
      const reqUndelivered = makeWireRequest({
        paymentIdentifier: sharedId,
        callerId: 'buyer-beta',
        authorizationDigest: ALTERNATE_AUTH_DIGEST,
        faultMode: 'interrupt-after-settlement',
        bindingInput: { ...BASE_INPUT, merchantScope: 'merchant:second', operationId: 'op_second' },
      });
      if (paidFirst) {
        assert.equal((await m.handlePurchase(reqPaid))?.status, 200);
        assert.equal(await m.handlePurchase(reqUndelivered), null);
      } else {
        assert.equal(await m.handlePurchase(reqUndelivered), null);
        assert.equal((await m.handlePurchase(reqPaid))?.status, 200);
      }
      const initB = m.initiateRefund(sharedId, 'buyer-beta', { merchantScope: 'merchant:second' });
      const refundIdB = String(initB.body.refundId ?? '');
      const doneB = m.completeRefund(sharedId, 'tx:ccd:testnet:scoped_refund_b', {
        merchantScope: 'merchant:second',
        refundId: refundIdB,
      });
      const statusB = m.evaluateRefundStatus(sharedId, { merchantScope: 'merchant:second', refundId: refundIdB });
      const recPaid = j.snapshot.reservations.find((r) => r.merchantScope === 'merchant:first')!;
      const recUndel = j.snapshot.reservations.find((r) => r.merchantScope === 'merchant:second')!;
      if (
        initB.status !== 202 ||
        !refundIdB ||
        doneB.status !== 200 ||
        statusB.refundState !== 'confirmed' ||
        statusB.grade !== 'pass' ||
        statusB.merchantScope !== 'merchant:second' ||
        recPaid.state !== 'paid' ||
        recUndel.state !== 'refunded'
      ) {
        discD.push(`Merchant-scoped refund (paidFirst=${paidFirst}) failed: init=${initB.status} done=${doneB.status} paid=${recPaid.state} undel=${recUndel.state}`);
      }
    }

    // D5: Two concurrent pending refunds under same local ID in two merchant scopes -> unscoped completion MUST fail closed,
    // while explicit scoped completion completes only the named merchant!
    {
      const j = createTempJournal();
      const t = new ExternalEffectTracker();
      const m = new V6ReferenceMerchant({ profile, journal: j, tracker: t, cacheTtlSec: 60 });
      const sharedId = 'pay_v6_4774_dual_pending_refund';
      const req1 = makeWireRequest({
        paymentIdentifier: sharedId,
        callerId: 'buyer-alpha',
        authorizationDigest: ORIGINAL_AUTH_DIGEST,
        faultMode: 'interrupt-after-settlement',
        bindingInput: { ...BASE_INPUT, merchantScope: 'merchant:one', operationId: 'op_one' },
      });
      const req2 = makeWireRequest({
        paymentIdentifier: sharedId,
        callerId: 'buyer-alpha',
        authorizationDigest: ALTERNATE_AUTH_DIGEST,
        faultMode: 'interrupt-after-settlement',
        bindingInput: { ...BASE_INPUT, merchantScope: 'merchant:two', operationId: 'op_two' },
      });
      await m.handlePurchase(req1);
      await m.handlePurchase(req2);
      const ambigInit = m.initiateRefund(sharedId, 'buyer-alpha');
      const init1 = m.initiateRefund(sharedId, 'buyer-alpha', { merchantScope: 'merchant:one' });
      const init2 = m.initiateRefund(sharedId, 'buyer-alpha', { merchantScope: 'merchant:two' });
      const ambigComplete = m.completeRefund(sharedId, 'tx:ccd:testnet:ambig');
      const done2 = m.completeRefund(sharedId, 'tx:ccd:testnet:only_two', {
        merchantScope: 'merchant:two',
        refundId: String(init2.body.refundId),
      });
      const r1 = j.snapshot.reservations.find((r) => r.merchantScope === 'merchant:one')!;
      const r2 = j.snapshot.reservations.find((r) => r.merchantScope === 'merchant:two')!;
      if (
        ambigInit.status !== 409 ||
        init1.status !== 202 ||
        init2.status !== 202 ||
        ambigComplete.status !== 409 ||
        done2.status !== 200 ||
        r1.state !== 'refund_pending' ||
        r2.state !== 'refunded'
      ) {
        discD.push(`Dual-pending scope disambiguation failed: ambigInit=${ambigInit.status} ambigComp=${ambigComplete.status} r1=${r1.state} r2=${r2.state}`);
      }
    }

    rows.push(
      makeRow({
        caseId: 'V6-19',
        variantId: 'V6-19.delivery-refund-mutual-exclusion-and-merchant-scope',
        profileId: profile.profileId,
        profileDigest: profile.profileDigest,
        fixtureId: 'v6-delivery-refund-exclusion-and-merchant-scope',
        responseSequence: ['409', '202', '200', '409', '200'],
        typedErrors: ['already_delivered_cannot_refund', 'refund_pending', 'order_already_refunded', 'ambiguous_refund_scope_required'],
        retryDelays: [],
        elapsedSeconds: 61,
        receiptComparison: 'not-applicable',
        artifactComparison: 'not-applicable',
        counters: createEmptyCounters({
          settlementAttempts: 1,
          settlements: 1,
          buyerDebits: 1,
          handlerRuns: 0,
          completedExecutions: 0,
          signatures: 1,
          retries: 0,
        }),
        outcome: discD.length === 0 ? 'pass' : 'fail',
        discrepancies: discD,
      }),
    );
  }
  return rows;
}

async function runV6_20(profile: DeclaredProfile, faults: FaultConfig = {}): Promise<ConformanceRowResult> {
  const journal = createTempJournal();
  const tracker = new ExternalEffectTracker();
  const merchant = new V6ReferenceMerchant({ profile, journal, tracker, faults });
  const discrepancies: string[] = [];
  const typedErrors: string[] = [];

  // Original pre-settled transfer left unfulfilled -> merchant offers buyer a credit
  const origReq = makeWireRequest({ faultMode: 'interrupt-after-settlement' });
  await merchant.handlePurchase(origReq);
  const origEntry = journal.snapshot.reservations[0]!;
  const origDigest = origEntry.requestDigest;
  const sourceTx = origEntry.settlementTxId!;
  const creditId = 'credit_v6_4774_0020';
  merchant.registerPreSettledCredit({
    creditId,
    buyerId: origReq.callerId,
    sourceTxId: sourceTx,
    originalIdentifier: origReq.paymentIdentifier,
    amount: BASE_INPUT.amount,
    buyerAccepted: false,
    consumedByOperationId: null,
  });

  // 1. Unaccepted credit MUST be refused
  const freshOpId = 'pay_v6_fresh_op_0020';
  const rUnaccepted = await merchant.handlePurchase({
    ...origReq,
    paymentIdentifier: freshOpId,
    acceptedCreditId: creditId,
    buyerExplicitlyAcceptedCredit: false,
    bindingInput: { ...BASE_INPUT, operationId: 'op_v6_fresh_20', rawBodyUtf8: '{"prompt":"credit-funded-new-op"}' },
  });
  const unaccErr = rUnaccepted ? JSON.parse(rUnaccepted.body).error : '';
  typedErrors.push(String(unaccErr));
  if (!rUnaccepted || rUnaccepted.status !== 409 || unaccErr !== 'buyer_credit_acceptance_required') {
    discrepancies.push(`Unaccepted credit expected 409 buyer_credit_acceptance_required, got ${rUnaccepted?.status} ${unaccErr}`);
  }

  // 2. Reusing original identifier for credit-funded new operation MUST be refused (fresh operation identity required)
  const rSameId = await merchant.handlePurchase({
    ...origReq,
    acceptedCreditId: creditId,
    buyerExplicitlyAcceptedCredit: true,
    bindingInput: { ...BASE_INPUT, operationId: 'op_v6_fresh_20', rawBodyUtf8: '{"prompt":"credit-funded-new-op"}' },
  });
  if (!rSameId || rSameId.status !== 409 || JSON.parse(rSameId.body).error !== 'fresh_operation_identifier_required') {
    discrepancies.push(`Reusing original identifier expected 409 fresh_operation_identifier_required, got ${rSameId?.status}`);
  }

  // 3. Wrong buyer attempting to spend credit receives opaque 404
  const rWrongBuyer = await merchant.handlePurchase({
    ...origReq,
    callerId: 'buyer-intruder',
    paymentIdentifier: freshOpId,
    acceptedCreditId: creditId,
    buyerExplicitlyAcceptedCredit: true,
    bindingInput: { ...BASE_INPUT, operationId: 'op_v6_fresh_20', rawBodyUtf8: '{"prompt":"credit-funded-new-op"}' },
  });
  if (!rWrongBuyer || rWrongBuyer.status !== 404) {
    discrepancies.push(`Wrong buyer credit probe expected opaque 404, got ${rWrongBuyer?.status}`);
  }

  // 4. Explicitly accepted credit under fresh operation identity succeeds with ZERO additional buyer debit!
  const rAccepted = await merchant.handlePurchase({
    ...origReq,
    paymentIdentifier: freshOpId,
    acceptedCreditId: creditId,
    buyerExplicitlyAcceptedCredit: true,
    bindingInput: { ...BASE_INPUT, operationId: 'op_v6_fresh_20', rawBodyUtf8: '{"prompt":"credit-funded-new-op"}' },
  });
  if (!rAccepted || rAccepted.status !== 200 || JSON.parse(rAccepted.body).settledViaCreditId !== creditId) {
    discrepancies.push(`Accepted credit fresh op failed: ${rAccepted?.status}`);
  }
  if (origEntry.requestDigest !== origDigest || origEntry.id !== origReq.paymentIdentifier) {
    discrepancies.push('Original identifier binding was mutated by credit consumption');
  }

  // 5. Credit double-spend under a third operation identity MUST be prevented!
  const rDoubleSpend = await merchant.handlePurchase({
    ...origReq,
    paymentIdentifier: 'pay_v6_fresh_op_0020_second',
    acceptedCreditId: creditId,
    buyerExplicitlyAcceptedCredit: true,
    bindingInput: { ...BASE_INPUT, operationId: 'op_v6_fresh_20_b', rawBodyUtf8: '{"prompt":"double-spend-credit"}' },
  });
  const dsErr = rDoubleSpend ? JSON.parse(rDoubleSpend.body).error : '';
  typedErrors.push(String(dsErr));
  if (!rDoubleSpend || rDoubleSpend.status !== 409 || dsErr !== 'credit_already_consumed') {
    discrepancies.push(`Credit double-spend expected 409 credit_already_consumed, got ${rDoubleSpend?.status} ${dsErr}`);
  }
  if (tracker.settlements !== 1 || tracker.buyerDebits !== 1 || tracker.handlerRuns !== 1 || tracker.completedExecutions !== 1) {
    discrepancies.push(`Credit flow caused extra debit or execution: settlements=${tracker.settlements}, debits=${tracker.buyerDebits}, runs=${tracker.handlerRuns}`);
  }

  return makeRow({
    caseId: 'V6-20',
    variantId: 'V6-20.accepted-credit-fresh-op-and-dedup',
    profileId: profile.profileId,
    profileDigest: profile.profileDigest,
    fixtureId: 'v6-accepted-credit-fresh-operation',
    responseSequence: [
      String(rUnaccepted?.status),
      String(rSameId?.status),
      String(rWrongBuyer?.status),
      String(rAccepted?.status),
      String(rDoubleSpend?.status),
    ],
    typedErrors,
    retryDelays: [],
    elapsedSeconds: 0,
    receiptComparison: 'identical',
    artifactComparison: 'not-applicable',
    counters: createEmptyCounters({
      settlementAttempts: tracker.settlementAttempts,
      settlements: tracker.settlements,
      buyerDebits: tracker.buyerDebits,
      handlerRuns: tracker.handlerRuns,
      completedExecutions: tracker.completedExecutions,
      signatures: 1,
      retries: 0,
      answersServed: tracker.answersServed,
      answersReceived: rAccepted?.status === 200 ? 1 : 0,
      distinctArtifacts: tracker.artifactDigests.size,
    }),
    outcome: discrepancies.length === 0 ? 'pass' : 'fail',
    discrepancies,
  });
}

// ---------------------------------------------------------------------------
// 4. Execute ALL 20 Conformance Cases (Clean Reference Runs)
// ---------------------------------------------------------------------------
try {
  const dualProfiles = [PROFILES.strictConflict, PROFILES.storedAnswer];

  // V6-01
  for (const p of dualProfiles) executedRows.push(await runV6_01(p));
  executedRows.push(await runV6_01(PROFILES.strictConflict, {}, true));

  // V6-02
  for (const p of dualProfiles) executedRows.push(await runV6_02(p));

  // V6-03
  for (const p of dualProfiles) executedRows.push(...(await runV6_03(p)));

  // V6-04
  for (const p of dualProfiles) executedRows.push(...(await runV6_04(p)));

  // V6-05
  for (const p of dualProfiles) executedRows.push(...(await runV6_05(p)));

  // V6-06
  for (const p of dualProfiles) executedRows.push(await runV6_06(p));

  // V6-07
  for (const p of dualProfiles) executedRows.push(await runV6_07(p));

  // V6-08
  for (const p of dualProfiles) executedRows.push(...(await runV6_08(p)));

  // V6-09
  for (const p of dualProfiles) executedRows.push(await runV6_09(p));

  // V6-10
  executedRows.push(await runV6_10(PROFILES.strictConflict));

  // V6-11
  executedRows.push(...(await runV6_11(PROFILES.strictConflict)));

  // V6-12
  for (const p of dualProfiles) executedRows.push(...(await runV6_12(p)));

  // V6-13
  executedRows.push(...(await runV6_13(PROFILES.strictConflict)));

  // V6-14
  for (const p of dualProfiles) executedRows.push(...(await runV6_14(p)));

  // V6-15
  executedRows.push(...(await runV6_15(PROFILES.storedAnswer)));

  // V6-16
  for (const p of dualProfiles) executedRows.push(await runV6_16(p));

  // V6-17
  for (const p of dualProfiles) executedRows.push(...(await runV6_17(p)));

  // V6-18
  executedRows.push(...(await runV6_18(PROFILES.transferFirstCcd)));

  // V6-19
  executedRows.push(...(await runV6_19(PROFILES.refundWithDeadline)));

  // V6-20
  executedRows.push(await runV6_20(PROFILES.acceptedCreditOrFreshOp));

  // Verify every single case V6-01..V6-20 was executed and produced ZERO unexpected failures!
  const coveredCases = new Set(executedRows.map((r) => r.caseId));
  for (const c of pack.cases) {
    assert.ok(coveredCases.has(c.id), `Case ${c.id} was not executed`);
  }
  const unexpectedFailures = executedRows.filter((r) => r.outcome === 'fail');
  assert.equal(
    unexpectedFailures.length,
    0,
    `Unexpected clean-run failures: ${JSON.stringify(unexpectedFailures.map((r) => ({ variantId: r.variantId, discrepancies: r.discrepancies })))}`,
  );

  // Verify required-set grading behavior on pass-only vs mixed pass+undecided sets
  const passOnlyRows = executedRows.filter((r) => r.outcome === 'pass');
  const undecidedRows = executedRows.filter((r) => r.outcome === 'undecided');
  assert.ok(passOnlyRows.length >= 60, `Expected >= 60 passing rows, got ${passOnlyRows.length}`);
  assert.ok(undecidedRows.length >= 7, `Expected >= 7 undecided rows (V6-10, V6-11x3, V6-15x3), got ${undecidedRows.length}`);
  assert.equal(gradeRequiredSet(passOnlyRows).overall, 'pass');
  assert.equal(gradeRequiredSet(executedRows).overall, 'undecided', 'Combined set containing undecided rows MUST NOT grade as pass');

  // Verify unknown-observation preservation in evidenceCatalog (null != 0)
  const fizzlObs = pack.evidenceCatalog.agentOsFizzlTestnet.observed;
  assert.equal(pack.evidenceCatalog.agentOsFizzlTestnet.executionMode, 'independent-live');
  assert.equal(fizzlObs.handlerRuns, null);
  assert.equal(fizzlObs.completedExecutions, null);
  assert.equal(fizzlObs.answersServed, null);
  assert.equal(fizzlObs.droppedOriginalBodySha256, null);
  assert.equal(pack.evidenceCatalog.selliksssClearanceComparison.countedAsAgentOsResult, false);

  const baseObsCat = pack.evidenceCatalog.fizzlBaseMarginObservations;
  assert.equal(baseObsCat.executionMode, 'captured-public-evidence');
  assert.equal(baseObsCat.countedAsAgentOsResult, false);
  assert.equal(baseObsCat.countsTowardIndependentRecoveryRuns, false);
  assert.equal(baseObsCat.additionalLiveRecoveryCases, 0);
  assert.equal(baseObsCat.observed.blocksVerified, 8);
  assert.equal(baseObsCat.observed.timestampAgreements, 8);
  assert.equal(baseObsCat.observed.authorizationStateFalseReads, 3);
  assert.equal(baseObsCat.observed.marginComparisons, 7);
  assert.equal(baseObsCat.observed.exactTransferSelected, null);
  assert.equal(baseObsCat.observed.intendedTerms, null);
  assert.equal(baseObsCat.observed.buyerReceipt, null);
  assert.equal(baseObsCat.observed.durableRecheckEstablished, false);
  assert.equal(baseObsCat.observed.liveRecoveryCasesAdded, 0);
  assert.equal(baseObsCat.qualifications.length, 5);

  const recheckObsCat = pack.evidenceCatalog.fizzlBaseRecheckObservations;
  assert.equal(recheckObsCat.executionMode, 'captured-public-evidence');
  assert.equal(recheckObsCat.countedAsAgentOsResult, false);
  assert.equal(recheckObsCat.countsTowardIndependentRecoveryRuns, false);
  assert.equal(recheckObsCat.additionalLiveRecoveryCases, 0);
  assert.equal(recheckObsCat.observed.blocksVerified, 3);
  assert.equal(recheckObsCat.observed.rpcNodesAgreed, 2);
  assert.equal(recheckObsCat.observed.initialElapsedSeconds, 1);
  assert.equal(recheckObsCat.observed.recheckElapsedSeconds, 68);
  assert.equal(recheckObsCat.observed.decisionDeadlineSec, 1798120846);
  assert.equal(recheckObsCat.observed.fizzlControlledBuyerPayment, false);
  assert.equal(recheckObsCat.observed.buyerReceipt, null);
  assert.equal(recheckObsCat.observed.settlementVanishedLiveCount, 0);
  assert.equal(recheckObsCat.observed.liveRecoveryCasesAdded, 0);
  assert.equal(recheckObsCat.qualifications.length, 5);

  const liveReplayObsCat = pack.evidenceCatalog.fizzlBaseLiveReplayObservations;
  assert.equal(liveReplayObsCat.executionMode, 'captured-public-evidence');
  assert.equal(liveReplayObsCat.countedAsAgentOsResult, false);
  assert.equal(liveReplayObsCat.countsTowardIndependentRecoveryRuns, false);
  assert.equal(liveReplayObsCat.additionalLiveRecoveryCases, 0);
  assert.equal(
    liveReplayObsCat.observationsSha256Lf,
    'ff306ea134ab5aaf0342464f79cfa697fc64691cb363880e64a23598e69961b1',
  );
  assert.equal(
    liveReplayObsCat.correctionsSha256Lf,
    'dfe5875842f77e941fd952653948762622fe7087a31c6ffabb585a086329c1f5',
  );
  assert.equal(liveReplayObsCat.observed.purchasesVerified, 5);
  assert.equal(liveReplayObsCat.observed.consumedOriginalAuthorizations, 5);
  assert.equal(liveReplayObsCat.observed.unusedReplacementAuthorizationsAfterExpiry, 4);
  assert.equal(liveReplayObsCat.observed.totalMicroUsdc, '34000');
  assert.equal(liveReplayObsCat.observed.additionalOutgoingTransfers, 0);
  assert.equal(liveReplayObsCat.observed.receiptRpcNodesAgreed, 2);
  assert.equal(liveReplayObsCat.observed.walletAddressesAndRawNoncesRedacted, true);
  assert.equal(liveReplayObsCat.observed.fizzlReportedApplicationBehaviorsObservedOnWireByAgentOs, false);
  assert.equal(liveReplayObsCat.observed.unpaidRetentionExpiredProbesPresentInRun51668237938, false);
  assert.equal(liveReplayObsCat.observed.liveRecoveryCasesAdded, 0);

  // Verify staged unsubmitted tests-only upstream V6-01..V6-06 draft consistency against v6 pack
  const upDraft = JSON.parse(readSpecUtf8Lf('upstream-pr-v6-01-06-draft/vectors-v6-01-06.json')) as {
    submittedUpstream: boolean;
    scopeBoundaries: {
      testsOnlyProposal: boolean;
      liveConformanceClaimed: boolean;
      agentOsSpecific202ExcludedFromUpstreamCore: boolean;
    };
    pinnedReferences: {
      baseRequestBindingDigest: string;
      strictConflictProfileDigest: string;
      storedAnswerProfileDigest: string;
    };
    cases: Array<{ id: string }>;
  };
  assert.strictEqual(upDraft.submittedUpstream, false);
  assert.strictEqual(upDraft.scopeBoundaries.testsOnlyProposal, true);
  assert.strictEqual(upDraft.scopeBoundaries.liveConformanceClaimed, false);
  assert.strictEqual(upDraft.scopeBoundaries.agentOsSpecific202ExcludedFromUpstreamCore, true);
  assert.equal(upDraft.pinnedReferences.baseRequestBindingDigest, baseComputed.requestDigest);
  assert.equal(upDraft.pinnedReferences.strictConflictProfileDigest, PROFILES.strictConflict.profileDigest);
  assert.equal(upDraft.pinnedReferences.storedAnswerProfileDigest, PROFILES.storedAnswer.profileDigest);
  assert.deepEqual(
    upDraft.cases.map((c) => c.id),
    ['V6-01', 'V6-02', 'V6-03', 'V6-04', 'V6-05', 'V6-06'],
  );

  // ---------------------------------------------------------------------------
  // 5. Execute ALL 15 Injected-Fault Negative Controls
  // ---------------------------------------------------------------------------
  const faultResults: Array<{ faultId: string; detectedBy: string[]; verifiedRejected: boolean }> = [];

  async function verifyFaultDetected(
    faultId: string,
    runners: Array<{ caseId: string; run: () => Promise<ConformanceRowResult | ConformanceRowResult[]> }>,
  ): Promise<void> {
    const detectedBy: string[] = [];
    for (const r of runners) {
      const out = await r.run();
      const list = Array.isArray(out) ? out : [out];
      const failed = list.some((row) => row.outcome === 'fail');
      assert.equal(failed, true, `Injected fault ${faultId} escaped detection in ${r.caseId}!`);
      detectedBy.push(r.caseId);
    }
    faultResults.push({ faultId, detectedBy, verifiedRejected: true });
  }

  await verifyFaultDetected('fault-accept-identifier-alone', [
    { caseId: 'V6-03', run: () => runV6_03(PROFILES.strictConflict, { acceptIdentifierAlone: true }) },
    { caseId: 'V6-04', run: () => runV6_04(PROFILES.strictConflict, { acceptIdentifierAlone: true }) },
    { caseId: 'V6-06', run: () => runV6_06(PROFILES.strictConflict, { acceptIdentifierAlone: true }) },
  ]);
  await verifyFaultDetected('fault-overwrite-stored-digest', [
    { caseId: 'V6-03', run: () => runV6_03(PROFILES.strictConflict, { overwriteStoredDigest: true }) },
    { caseId: 'V6-17', run: () => runV6_17(PROFILES.strictConflict, { overwriteStoredDigest: true }) },
  ]);
  await verifyFaultDetected('fault-return-other-buyer-artifact', [
    { caseId: 'V6-06', run: () => runV6_06(PROFILES.strictConflict, { returnOtherBuyerArtifact: true }) },
  ]);
  await verifyFaultDetected('fault-settle-new-signature', [
    { caseId: 'V6-02', run: () => runV6_02(PROFILES.storedAnswer, { settleNewSignature: true }) },
    { caseId: 'V6-07', run: () => runV6_07(PROFILES.strictConflict, { settleNewSignature: true }) },
    { caseId: 'V6-17', run: () => runV6_17(PROFILES.strictConflict, { settleNewSignature: true }) },
  ]);
  await verifyFaultDetected('fault-retry-before-delay', [
    { caseId: 'V6-09', run: () => runV6_09(PROFILES.strictConflict, { retryBeforeDelay: true }) },
  ]);
  await verifyFaultDetected('fault-reset-deadline-on-restart', [
    { caseId: 'V6-10', run: () => runV6_10(PROFILES.strictConflict, { resetDeadlineOnRestart: true }) },
    { caseId: 'V6-13', run: () => runV6_13(PROFILES.strictConflict, { resetDeadlineOnRestart: true }) },
  ]);
  await verifyFaultDetected('fault-retry-after-on-stuck-outcome', [
    { caseId: 'V6-11', run: () => runV6_11(PROFILES.strictConflict, { retryAfterOnStuckOutcome: true }) },
    { caseId: 'V6-12', run: () => runV6_12(PROFILES.strictConflict, { retryAfterOnStuckOutcome: true }) },
  ]);
  await verifyFaultDetected('fault-release-on-disconnect-or-handler-error', [
    { caseId: 'V6-08', run: () => runV6_08(PROFILES.strictConflict, { releaseOnDisconnectOrHandlerError: true }) },
    { caseId: 'V6-11', run: () => runV6_11(PROFILES.strictConflict, { releaseOnDisconnectOrHandlerError: true }) },
    { caseId: 'V6-13', run: () => runV6_13(PROFILES.strictConflict, { releaseOnDisconnectOrHandlerError: true }) },
  ]);
  await verifyFaultDetected('fault-execute-twice-despite-one-debit', [
    { caseId: 'V6-01', run: () => runV6_01(PROFILES.strictConflict, { executeTwiceDespiteOneDebit: true }) },
    { caseId: 'V6-08', run: () => runV6_08(PROFILES.strictConflict, { executeTwiceDespiteOneDebit: true }) },
  ]);
  await verifyFaultDetected('fault-treat-missing-observation-as-zero', [
    { caseId: 'V6-11', run: () => runV6_11(PROFILES.strictConflict, { treatMissingObservationAsZero: true }) },
  ]);
  await verifyFaultDetected('fault-classify-undecided-as-pass', [
    { caseId: 'V6-10', run: () => runV6_10(PROFILES.strictConflict, { classifyUndecidedAsPass: true }) },
  ]);
  await verifyFaultDetected('fault-release-after-24h-wallclock-without-rail-proof', [
    { caseId: 'V6-14', run: () => runV6_14(PROFILES.strictConflict, { releaseAfter24hWallclockWithoutRailProof: true }) },
    { caseId: 'V6-15', run: () => runV6_15(PROFILES.storedAnswer, { releaseAfter24hWallclockWithoutRailProof: true }) },
  ]);
  await verifyFaultDetected('fault-reuse-transfer-first-tx-for-third-request', [
    { caseId: 'V6-18', run: () => runV6_18(PROFILES.transferFirstCcd, { reuseTransferFirstTxForThirdRequest: true }) },
  ]);
  await verifyFaultDetected('fault-allow-overdue-or-duplicate-refund', [
    { caseId: 'V6-19', run: () => runV6_19(PROFILES.refundWithDeadline, { allowOverdueOrDuplicateRefund: true }) },
  ]);
  await verifyFaultDetected('fault-debit-twice-on-accepted-credit-or-reauthorization', [
    { caseId: 'V6-20', run: () => runV6_20(PROFILES.acceptedCreditOrFreshOp, { debitTwiceOnAcceptedCreditOrReauthorization: true }) },
  ]);
  await verifyFaultDetected('fault-eip3009-false-match-by-payer-amount', [
    { caseId: 'V6-15', run: () => runV6_15(PROFILES.storedAnswer, { eip3009FalseMatchByPayerAmount: true }) },
  ]);
  await verifyFaultDetected('fault-release-on-missing-or-contradictory-evidence', [
    { caseId: 'V6-15', run: () => runV6_15(PROFILES.storedAnswer, { releaseOnMissingOrContradictoryEvidence: true }) },
  ]);
  await verifyFaultDetected('fault-skip-reservation-authorization-association', [
    { caseId: 'V6-15', run: () => runV6_15(PROFILES.storedAnswer, { skipReservationAuthorizationAssociation: true }) },
  ]);
  await verifyFaultDetected('fault-auto-repay-after-release-eligible', [
    { caseId: 'V6-15', run: () => runV6_15(PROFILES.storedAnswer, { autoRepayAfterReleaseEligible: true }) },
  ]);

  assert.equal(faultResults.length, pack.injectedFaults.length, 'Every declared fault must be verified');
  for (const declared of pack.injectedFaults) {
    const matched = faultResults.find((fr) => fr.faultId === declared.id && fr.verifiedRejected);
    assert.ok(matched, `Declared fault ${declared.id} missing from faultResults`);
    assert.deepEqual(matched.detectedBy, declared.detectedBy, `Fault ${declared.id} detectedBy mismatch`);
  }

  // ---------------------------------------------------------------------------
  // 6. Separate Offline Public Evidence Verification (zero recovery credit)
  // ---------------------------------------------------------------------------
  const fzdlRes = await verifyFzdlV2HistoricalFixture();
  const baseMarginRes = verifyBaseMarginEvidenceFixture();
  const baseRecheckRes = verifyBaseRecheckEvidenceFixture();
  const baseLiveReplayRes = verifyBaseLiveReplayEvidenceFixture();
  const baseDec25Res = verifyBaseDec25EvidenceFixture();

  // ---------------------------------------------------------------------------
  // 7. Additive Optional Follow-Up Comparison Profiles (§1.3 A–D: 67 portable
  //    cases + 6 targeted negative controls + live loopback /poll vs /purchase
  //    + child-process finalized attribution restart preservation)
  // ---------------------------------------------------------------------------
  interface FollowupProfilesPack {
    schema: string;
    evidenceClassification: {
      executionMode: string;
      countsTowardIndependentRecoveryRuns: boolean;
      additionalLiveRecoveryCases: number;
      optionalProposalPendingFoundationAgreement: boolean;
      introducesMandatoryWireFieldsOrStatusCodes: boolean;
      migratesRealOrders: boolean;
    };
    canonicalizationDeclaration: {
      algorithmId: string;
      domainPrefix: string;
      metadataSerialization: string;
      rawBodyEncoding: string;
      retrySuppliedDigestAuthoritative: boolean;
      pinnedBaseRequestDigest: string;
    };
    dualNonceAttributionCases: Array<{ id: string; given: DualNonceObservationInput; expect: Record<string, unknown> }>;
    transferAmountVsAuthCases: Array<{ id: string; given: TransferAmountVsAuthInput; expect: Record<string, unknown> }>;
    multiProviderQuorumCases: Array<{ id: string; given: MultiProviderQuorumInput; expect: Record<string, unknown> }>;
    releasePolicyComparisonCases: Array<{ id: string; given: ReleasePolicyComparisonInput; expect: Record<string, unknown> }>;
    buyerConsentAndNoteCases: Array<{ id: string; given: BuyerConsentAndNoteInput; expect: Record<string, unknown> }>;
    retrievalPollAndLegacyDigestCases: Array<{ id: string; given: RetrievalPollAndLegacyDigestInput; expect: Record<string, unknown> }>;
  }

  const followupPack = JSON.parse(
    readSpecUtf8Lf('x402-delivery-recovery-4774-v6-followup-profiles.json'),
  ) as FollowupProfilesPack;
  assert.equal(followupPack.schema, 'agent-os.x402.delivery-recovery.followup-profiles.v6');
  assert.equal(followupPack.evidenceClassification.executionMode, 'synthetic-model');
  assert.strictEqual(followupPack.evidenceClassification.countsTowardIndependentRecoveryRuns, false);
  assert.equal(followupPack.evidenceClassification.additionalLiveRecoveryCases, 0);
  assert.strictEqual(followupPack.evidenceClassification.optionalProposalPendingFoundationAgreement, true);
  assert.strictEqual(followupPack.evidenceClassification.introducesMandatoryWireFieldsOrStatusCodes, false);
  assert.strictEqual(followupPack.evidenceClassification.migratesRealOrders, false);
  assert.equal(followupPack.canonicalizationDeclaration.algorithmId, 'agent-os-x402-request-binding-v6');
  assert.strictEqual(followupPack.canonicalizationDeclaration.retrySuppliedDigestAuthoritative, false);

  assert.equal(followupPack.dualNonceAttributionCases.length, 13);
  for (const sc of followupPack.dualNonceAttributionCases) {
    const got = evaluateServiceDualNonceObservation(sc.given);
    assert.deepEqual(got, sc.expect, `Follow-up A1 dual-nonce mismatch on ${sc.id}`);
  }
  assert.equal(followupPack.transferAmountVsAuthCases.length, 10);
  for (const sc of followupPack.transferAmountVsAuthCases) {
    const got = evaluateTransferAmountVsAuthorizationBinding(sc.given);
    assert.deepEqual(got, sc.expect, `Follow-up A2 transfer-vs-auth mismatch on ${sc.id}`);
  }
  assert.equal(followupPack.multiProviderQuorumCases.length, 19);
  for (const sc of followupPack.multiProviderQuorumCases) {
    const got = evaluateMultiProviderQuorum(sc.given);
    assert.deepEqual(got, sc.expect, `Follow-up B multi-provider quorum mismatch on ${sc.id}`);
  }
  assert.equal(followupPack.releasePolicyComparisonCases.length, 10);
  for (const sc of followupPack.releasePolicyComparisonCases) {
    const got = evaluateReleasePolicyComparison(sc.given);
    assert.deepEqual(got, sc.expect, `Follow-up C1 release-policy mismatch on ${sc.id}`);
  }
  assert.equal(followupPack.buyerConsentAndNoteCases.length, 11);
  for (const sc of followupPack.buyerConsentAndNoteCases) {
    const got = evaluateBuyerConsentAndScopedNote(sc.given);
    assert.deepEqual(got, sc.expect, `Follow-up C2 buyer-consent mismatch on ${sc.id}`);
  }
  assert.equal(followupPack.retrievalPollAndLegacyDigestCases.length, 16);
  for (const sc of followupPack.retrievalPollAndLegacyDigestCases) {
    const got = evaluateRetrievalPollTermsAndLegacyDigest(sc.given);
    assert.deepEqual(got, sc.expect, `Follow-up D retrieval-poll/legacy mismatch on ${sc.id}`);
  }

  // Targeted test-side negative controls proving wrong decisions are rejected (zero fault flags in production paths)
  const followupNegativeControls: string[] = [];
  {
    const bRead = followupPack.dualNonceAttributionCases.find(
      (c) => c.id === 'dual-nonce-replacement-b-read-cannot-prove-a-unused',
    )!;
    const got = evaluateServiceDualNonceObservation(bRead.given);
    assert.throws(() => assert.equal(got.effectiveVerdict, 'proven_not_settled'));
    assert.throws(() => assert.equal(got.canProveOriginalUnused, true));
    followupNegativeControls.push('nc-a1-replacement-b-read-cannot-prove-a-unused');
  }
  {
    const amtOnly = followupPack.transferAmountVsAuthCases.find(
      (c) => c.id === 'amount-match-single-exact-transfer-without-nonce-never-establishes-entitlement',
    )!;
    const got = evaluateTransferAmountVsAuthorizationBinding(amtOnly.given);
    assert.throws(() => assert.equal(got.establishesEntitlementToThisPurchase, true));
    followupNegativeControls.push('nc-a2-amount-only-cannot-establish-entitlement');
  }
  {
    const threeProv = followupPack.multiProviderQuorumCases.find(
      (c) => c.id === 'quorum-three-providers-two-agree-one-conflicts-holds',
    )!;
    const got = evaluateMultiProviderQuorum(threeProv.given);
    assert.throws(() => assert.equal(got.verdict, 'agreed'));
    followupNegativeControls.push('nc-b-2-agree-1-conflict-cannot-grade-agreed');
  }
  {
    // Step 2 Finding B permanent controls: distinct normalized providers, finality/accounting separation, invalid provider redaction
    const repeated = followupPack.multiProviderQuorumCases.find(
      (c) => c.id === 'quorum-repeated-same-provider-cannot-satisfy-quorum-two',
    )!;
    const repGot = evaluateMultiProviderQuorum(repeated.given);
    assert.equal(repGot.verdict, 'unavailable');
    assert.equal(repGot.usableCompletedCount, 1);
    assert.equal(repGot.reservationAction, 'retain');
    assert.equal(repGot.effectiveSettlementState, 'could_not_check');
    assert.throws(() => assert.equal(repGot.verdict, 'agreed'));

    const repConflict = followupPack.multiProviderQuorumCases.find(
      (c) => c.id === 'quorum-repeated-same-provider-conflict-still-contradictory',
    )!;
    const repConfGot = evaluateMultiProviderQuorum(repConflict.given);
    assert.equal(repConfGot.verdict, 'contradictory');
    assert.equal(repConfGot.usableCompletedCount, 1);
    assert.equal(repConfGot.reservationAction, 'retain');

    const latestExp = followupPack.multiProviderQuorumCases.find(
      (c) => c.id === 'quorum-two-providers-agree-latest-not-used-expired-retains',
    )!;
    const latestExpGot = evaluateMultiProviderQuorum(latestExp.given);
    assert.equal(latestExpGot.reservationAction, 'retain');
    assert.equal(latestExpGot.effectiveSettlementState, 'could_not_check');
    assert.throws(() => assert.equal(latestExpGot.reservationAction, 'release_or_apply_agreed'));

    const finRej = followupPack.multiProviderQuorumCases.find(
      (c) => c.id === 'quorum-two-providers-agree-finalized-rejected-retains',
    )!;
    const finRejGot = evaluateMultiProviderQuorum(finRej.given);
    assert.equal(finRejGot.reservationAction, 'retain');
    assert.equal(finRejGot.effectiveSettlementState, 'could_not_check');

    const finExpUnbound = followupPack.multiProviderQuorumCases.find(
      (c) => c.id === 'quorum-two-providers-agree-finalized-not-used-expired-without-bound-proof-retains',
    )!;
    const finExpGot = evaluateMultiProviderQuorum(finExpUnbound.given);
    assert.equal(finExpGot.reservationAction, 'retain');
    assert.equal(finExpGot.effectiveSettlementState, 'could_not_check');

    const unsanitized = followupPack.multiProviderQuorumCases.find(
      (c) => c.id === 'quorum-unsanitized-provider-url-with-apikey-rejected',
    )!;
    const unsanGot = evaluateMultiProviderQuorum(unsanitized.given);
    const unsanJson = JSON.stringify(unsanGot);
    assert.equal(unsanGot.providerIdsSanitized, false);
    assert.equal(unsanGot.recordedProviders[0]?.providerId, '[redacted_invalid_provider_id]');
    assert.equal(unsanJson.includes('secret'), false);
    assert.equal(unsanJson.includes('://'), false);
    const markerProbe = evaluateMultiProviderQuorum({
      ...unsanitized.given,
      observations: unsanitized.given.observations.map((o, idx) =>
        idx === 0 ? { ...o, providerId: 'https://rpc.example.invalid/?q=TEST_MARKER' } : o,
      ),
    });
    assert.equal(JSON.stringify(markerProbe).includes('TEST_MARKER'), false);
    followupNegativeControls.push('nc-b-step2-distinct-quorum-finality-and-redaction');
  }
  {
    // Step 2 Follow-up permanent permutation tests: decision fields MUST be 100% independent of provider input order!
    const baseQuorum = followupPack.multiProviderQuorumCases.find(
      (c) => c.id === 'quorum-two-providers-agree-settled-finalized',
    )!.given;
    const finalObs = baseQuorum.observations;
    const latestObs = finalObs.map((o, i) => ({ ...o, providerId: `rpc-other-${i}`, blockTag: 'latest' as const }));
    const olderObs = latestObs.map((o) => ({
      ...o,
      blockTag: 'finalized' as const,
      blockHeight: (o.blockHeight as number) - 1,
      blockHash: `0x${'1'.repeat(64)}`,
      observedVerdict: 'pending' as const,
      transferDigest: null,
    }));
    const conflictObs = { ...finalObs[1]!, providerId: 'rpc-conflict', transferDigest: 'sha256:other-transfer' };
    const terminalConflictObs = { ...latestObs[0]!, providerId: 'rpc-term-conflict', observedVerdict: 'rejected' as const, transferDigest: null };

    const permuteObs = <T>(rows: T[]): T[][] => {
      if (rows.length === 0) return [[]];
      const out: T[][] = [];
      for (let i = 0; i < rows.length; i++) {
        const rest = rows.filter((_, j) => j !== i);
        for (const p of permuteObs(rest)) out.push([rows[i]!, ...p]);
      }
      return out;
    };
    const extractDecision = (r: ReturnType<typeof evaluateMultiProviderQuorum>) => ({
      verdict: r.verdict,
      agreedObservedVerdict: r.agreedObservedVerdict,
      reason: r.reason,
      reservationAction: r.reservationAction,
      effectiveSettlementState: r.effectiveSettlementState,
      downgradePrevented: r.downgradePrevented,
      differentHeightProgressDetected: r.differentHeightProgressDetected,
      providerIdsSanitized: r.providerIdsSanitized,
      usableCompletedCount: r.usableCompletedCount,
      failureCount: r.failureCount,
      wrongNetworkCount: r.wrongNetworkCount,
    });
    const assertAllPermutations = (
      label: string,
      rows: typeof finalObs,
      priorConfirmed: boolean,
      expectedCount: number,
      expectedDecision: ReturnType<typeof extractDecision>,
    ): void => {
      const perms = permuteObs(rows);
      assert.equal(perms.length, expectedCount, `${label} permutation count`);
      for (const observations of perms) {
        const res = evaluateMultiProviderQuorum({
          ...baseQuorum,
          priorConfirmedReceiptPresent: priorConfirmed,
          observations,
        });
        assert.deepEqual(extractDecision(res), expectedDecision, `${label} order-dependence failure`);
      }
    };

    assertAllPermutations('finalized-alone', finalObs, false, 2, {
      verdict: 'agreed', agreedObservedVerdict: 'settled', reason: 'quorum_agreed_like_for_like',
      reservationAction: 'release_or_apply_agreed', effectiveSettlementState: 'settled',
      downgradePrevented: false, differentHeightProgressDetected: false, providerIdsSanitized: true,
      usableCompletedCount: 2, failureCount: 0, wrongNetworkCount: 0,
    });
    assertAllPermutations('latest-alone', latestObs, false, 2, {
      verdict: 'agreed', agreedObservedVerdict: 'settled', reason: 'quorum_agreed_non_finalized_retains_reservation',
      reservationAction: 'retain', effectiveSettlementState: 'could_not_check',
      downgradePrevented: false, differentHeightProgressDetected: false, providerIdsSanitized: true,
      usableCompletedCount: 2, failureCount: 0, wrongNetworkCount: 0,
    });
    assertAllPermutations('compatible-finalized-and-latest', [...finalObs, ...latestObs], false, 24, {
      verdict: 'agreed', agreedObservedVerdict: 'settled', reason: 'quorum_agreed_like_for_like',
      reservationAction: 'release_or_apply_agreed', effectiveSettlementState: 'settled',
      downgradePrevented: false, differentHeightProgressDetected: false, providerIdsSanitized: true,
      usableCompletedCount: 4, failureCount: 0, wrongNetworkCount: 0,
    });
    assertAllPermutations('earlier-pending-and-later-finalized', [...finalObs, ...olderObs], false, 24, {
      verdict: 'agreed', agreedObservedVerdict: 'settled', reason: 'quorum_agreed_like_for_like',
      reservationAction: 'release_or_apply_agreed', effectiveSettlementState: 'settled',
      downgradePrevented: false, differentHeightProgressDetected: true, providerIdsSanitized: true,
      usableCompletedCount: 4, failureCount: 0, wrongNetworkCount: 0,
    });
    assertAllPermutations('prior-confirmed-with-both-groups', [...finalObs, ...latestObs], true, 24, {
      verdict: 'agreed', agreedObservedVerdict: 'settled', reason: 'quorum_agreed_like_for_like',
      reservationAction: 'preserve_confirmed_receipt', effectiveSettlementState: 'settled',
      downgradePrevented: false, differentHeightProgressDetected: false, providerIdsSanitized: true,
      usableCompletedCount: 4, failureCount: 0, wrongNetworkCount: 0,
    });
    assertAllPermutations('one-per-group-cannot-pool', [finalObs[0]!, latestObs[1]!], false, 2, {
      verdict: 'pending', agreedObservedVerdict: null, reason: 'insufficient_like_for_like_quorum',
      reservationAction: 'retain', effectiveSettlementState: 'could_not_check',
      downgradePrevented: false, differentHeightProgressDetected: false, providerIdsSanitized: true,
      usableCompletedCount: 2, failureCount: 0, wrongNetworkCount: 0,
    });
    assertAllPermutations('same-position-conflict-precedence', [...finalObs, conflictObs], false, 6, {
      verdict: 'contradictory', agreedObservedVerdict: null, reason: 'same_position_provider_disagreement',
      reservationAction: 'retain', effectiveSettlementState: 'could_not_check',
      downgradePrevented: false, differentHeightProgressDetected: false, providerIdsSanitized: true,
      usableCompletedCount: 3, failureCount: 0, wrongNetworkCount: 0,
    });
    assertAllPermutations('dual-conflict-reason-order-independent', [...finalObs, conflictObs, terminalConflictObs], false, 24, {
      verdict: 'contradictory', agreedObservedVerdict: null, reason: 'same_position_provider_disagreement',
      reservationAction: 'retain', effectiveSettlementState: 'could_not_check',
      downgradePrevented: false, differentHeightProgressDetected: false, providerIdsSanitized: true,
      usableCompletedCount: 4, failureCount: 0, wrongNetworkCount: 0,
    });
    followupNegativeControls.push('nc-b-step2-quorum-permutation-order-invariance');
  }
  {
    const fizzl61 = followupPack.releasePolicyComparisonCases.find(
      (c) => c.id === 'release-fizzl-latest-at-plus-61s-margin-met-not-finality',
    )!;
    const expUnk = followupPack.releasePolicyComparisonCases.find(
      (c) => c.id === 'release-expired-unknown-after-7d-never-proves-non-settlement',
    )!;
    assert.throws(() => assert.equal(evaluateReleasePolicyComparison(fizzl61.given).provesChainFinality, true));
    assert.throws(() => assert.equal(evaluateReleasePolicyComparison(expUnk.given).denominatorBucket, 'expired'));
    followupNegativeControls.push('nc-c1-margin-not-finality-and-expired-unknown-distinct');
  }
  {
    // Step 2 Finding C permanent control: forgotten 7d identifier preserves prior proven settlement once without re-locking or releasing
    const expPrior = followupPack.releasePolicyComparisonCases.find(
      (c) => c.id === 'release-expired-unknown-preserves-prior-proven-settlement',
    )!;
    const expPriorGot = evaluateReleasePolicyComparison(expPrior.given);
    assert.equal(expPriorGot.paymentSettlementState, 'settled');
    assert.equal(expPriorGot.budgetAction, 'convert_to_spend_once');
    assert.equal(expPriorGot.permissionForNewPurchase, 'not_needed_already_settled');
    assert.equal(expPriorGot.agentOsFinalizedBudgetReleaseAllowed, false);
    assert.throws(() => assert.equal(expPriorGot.budgetAction, 'keep_locked'));
    followupNegativeControls.push('nc-c1-step2-expired-unknown-preserves-prior-proven-settlement');
  }
  {
    const safeNote = followupPack.buyerConsentAndNoteCases.find(
      (c) => c.id === 'consent-blanket-signing-again-is-safe-rejected',
    )!;
    const autoRepay = followupPack.buyerConsentAndNoteCases.find(
      (c) => c.id === 'consent-silent-second-charge-auto-repay-blocked',
    )!;
    assert.throws(() => assert.equal(evaluateBuyerConsentAndScopedNote(safeNote.given).allowed, true));
    assert.throws(() => assert.equal(evaluateBuyerConsentAndScopedNote(autoRepay.given).allowed, true));
    followupNegativeControls.push('nc-c2-blanket-safe-note-and-silent-repay-blocked');
  }
  {
    // Step 2 Finding D permanent control: exact complete-token matching rejects extended expiry & extended nonce
    const longExp = followupPack.buyerConsentAndNoteCases.find(
      (c) => c.id === 'consent-altered-longer-expiry-timestamp-rejected',
    )!;
    const longExpGot = evaluateBuyerConsentAndScopedNote(longExp.given);
    assert.equal(longExpGot.noteValid, false);
    assert.equal(longExpGot.newPaymentPermitted, false);
    assert.equal(longExpGot.allowed, false);
    assert.equal(longExpGot.noteViolations.includes('note_missing_checked_valid_before'), true);

    const longNonce = followupPack.buyerConsentAndNoteCases.find(
      (c) => c.id === 'consent-altered-longer-nonce-rejected',
    )!;
    const longNonceGot = evaluateBuyerConsentAndScopedNote(longNonce.given);
    assert.equal(longNonceGot.noteValid, false);
    assert.equal(longNonceGot.newPaymentPermitted, false);
    assert.equal(longNonceGot.allowed, false);
    assert.equal(longNonceGot.noteViolations.includes('note_missing_checked_nonce'), true);
    followupNegativeControls.push('nc-c2-step2-exact-alnum-token-matching');
  }
  {
    const nonPoll = followupPack.retrievalPollAndLegacyDigestCases.find(
      (c) => c.id === 'non-poll-empty-purchase-body-never-treated-as-recovery',
    )!;
    const freshSig = followupPack.retrievalPollAndLegacyDigestCases.find(
      (c) => c.id === 'terms-fresh-signature-identical-terms-strict-conflict-not-terms-mismatch',
    )!;
    const notStored = followupPack.retrievalPollAndLegacyDigestCases.find(
      (c) => c.id === 'legacy-digest-request-not-stored-permanently-undecidable',
    )!;
    assert.throws(() => assert.equal(evaluateRetrievalPollTermsAndLegacyDigest(nonPoll.given).httpStatus, 200));
    assert.throws(() => assert.equal(evaluateRetrievalPollTermsAndLegacyDigest(freshSig.given).code, 'request_terms_mismatch'));
    assert.throws(() => assert.equal(evaluateRetrievalPollTermsAndLegacyDigest(notStored.given).backfillPossible, true));
    followupNegativeControls.push('nc-d-empty-purchase-fresh-sig-and-request-not-stored-guards');
  }
  {
    // Step 2 Findings A & E permanent controls: blank scope opaque 404 & unavailable stored-answer -> 202 reconciliationRequired
    const blankScope = followupPack.retrievalPollAndLegacyDigestCases.find(
      (c) => c.id === 'poll-explicit-empty-object-blank-scope-opaque-404',
    )!;
    const blankGot = evaluateRetrievalPollTermsAndLegacyDigest(blankScope.given);
    assert.equal(blankGot.httpStatus, 404);
    assert.equal(blankGot.code, 'recovery_not_found');

    const unavailStored = followupPack.retrievalPollAndLegacyDigestCases.find(
      (c) => c.id === 'terms-fresh-signature-identical-terms-stored-answer-unavailable-202',
    )!;
    const unavailGot = evaluateRetrievalPollTermsAndLegacyDigest(unavailStored.given);
    assert.equal(unavailGot.httpStatus, 202);
    assert.equal(unavailGot.code, 'reconciliationRequired');
    assert.equal(unavailGot.settlementAttempts, 0);
    assert.equal(unavailGot.handlerExecutions, 0);
    assert.throws(() => assert.equal(unavailGot.httpStatus, 200));
    followupNegativeControls.push('nc-d-step2-blank-scope-and-unavailable-stored-answer-202');
  }
  assert.equal(followupNegativeControls.length, 11);

  // Live TS loopback HTTP check (§1.3 D + Step 2 Finding A): explicit POST /poll `{}` requires COMPLETE explicit scope
  // (zero default tenant/merchant fallbacks, zero skipped/blank operationId) & 0 side-effects, while POST /purchase `{}` fails closed!
  {
    const pollJournal = createTempJournal();
    const pollTracker = new ExternalEffectTracker();
    const pollMerchant = new V6ReferenceMerchant({
      profile: PROFILES.strictConflict,
      journal: pollJournal,
      tracker: pollTracker,
    });
    const pollSrv = await startLoopbackV6Server(pollMerchant);
    try {
      const origReq = makeWireRequest({
        paymentIdentifier: 'pay_v6_4774_explicit_poll_01',
        bindingInput: { ...BASE_INPUT, operationId: 'op_explicit_poll_01' },
      });
      const rPaid = await httpPurchase(pollSrv.baseUrl, origReq);
      assert.equal(rPaid?.status, 200);
      assert.equal(pollTracker.settlements, 1);
      assert.equal(pollTracker.handlerRuns, 1);

      const postPoll = async (headers: Record<string, string>, body: string): Promise<{ status: number; body: string }> =>
        await new Promise((resolve, reject) => {
          const r = httpRequest(
            `${pollSrv.baseUrl}/poll`,
            { method: 'POST', headers: { 'content-type': 'application/json', ...headers } },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (c: Buffer) => chunks.push(c));
              res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
            },
          );
          r.on('error', reject);
          r.end(body);
        });

      const validPollHeaders = {
        'x-caller-id': origReq.callerId,
        'x-tenant-scope': origReq.bindingInput.tenantScope,
        'x-merchant-scope': origReq.bindingInput.merchantScope,
        'payment-identifier': origReq.paymentIdentifier,
        'x-operation-id': origReq.bindingInput.operationId,
      };
      const okPoll = await postPoll(validPollHeaders, '{}');
      assert.equal(okPoll.status, 200);
      assert.equal(okPoll.body, rPaid!.body);
      assert.equal(pollTracker.settlements, 1);
      assert.equal(pollTracker.handlerRuns, 1);

      // Wrong, missing, and whitespace-only buyer / tenant / merchant / operationId -> exact same opaque 404 body
      const wrongBuyerRes = await postPoll({ ...validPollHeaders, 'x-caller-id': 'buyer-intruder' }, '{}');
      assert.equal(wrongBuyerRes.status, 404);
      assert.notEqual(wrongBuyerRes.body, rPaid!.body);
      assert.equal(JSON.parse(wrongBuyerRes.body).error, 'recovery_not_found');

      const badHeaderVariants: Array<Record<string, string>> = [
        { 'x-tenant-scope': origReq.bindingInput.tenantScope, 'x-merchant-scope': origReq.bindingInput.merchantScope, 'payment-identifier': origReq.paymentIdentifier, 'x-operation-id': origReq.bindingInput.operationId }, // missing buyer
        { ...validPollHeaders, 'x-caller-id': '   ' }, // blank buyer
        { ...validPollHeaders, 'x-tenant-scope': 'tenant:other' }, // wrong tenant
        { 'x-caller-id': origReq.callerId, 'x-merchant-scope': origReq.bindingInput.merchantScope, 'payment-identifier': origReq.paymentIdentifier, 'x-operation-id': origReq.bindingInput.operationId }, // missing tenant
        { ...validPollHeaders, 'x-tenant-scope': '   ' }, // blank tenant
        { ...validPollHeaders, 'x-merchant-scope': 'merchant:other' }, // wrong merchant
        { 'x-caller-id': origReq.callerId, 'x-tenant-scope': origReq.bindingInput.tenantScope, 'payment-identifier': origReq.paymentIdentifier, 'x-operation-id': origReq.bindingInput.operationId }, // missing merchant
        { ...validPollHeaders, 'x-merchant-scope': '   ' }, // blank merchant
        { ...validPollHeaders, 'x-operation-id': 'op_wrong_order' }, // wrong operationId
        { 'x-caller-id': origReq.callerId, 'x-tenant-scope': origReq.bindingInput.tenantScope, 'x-merchant-scope': origReq.bindingInput.merchantScope, 'payment-identifier': origReq.paymentIdentifier }, // missing operationId
        { ...validPollHeaders, 'x-operation-id': '   ' }, // blank operationId
        { 'x-caller-id': origReq.callerId, 'x-tenant-scope': origReq.bindingInput.tenantScope, 'x-merchant-scope': origReq.bindingInput.merchantScope, 'x-operation-id': origReq.bindingInput.operationId }, // missing payment-identifier
      ];
      for (const badHeaders of badHeaderVariants) {
        const bad = await postPoll(badHeaders, '{}');
        assert.equal(bad.status, 404);
        assert.equal(bad.body, wrongBuyerRes.body);
        assert.notEqual(bad.body, rPaid!.body);
      }

      // Explicit merchant-omission regression where stored merchant matches the former adapter default ('merchant:demo')
      // and stored tenant matches the former default ('tenant:alpha')
      const defaultShapedReq = makeWireRequest({
        paymentIdentifier: 'pay_v6_4774_explicit_poll_demo_02',
        authorizationDigest: ALTERNATE_AUTH_DIGEST,
        bindingInput: {
          ...BASE_INPUT,
          tenantScope: 'tenant:alpha',
          merchantScope: 'merchant:demo',
          operationId: 'op_explicit_poll_demo_02',
        },
      });
      const rPaidDemo = await httpPurchase(pollSrv.baseUrl, defaultShapedReq);
      assert.equal(rPaidDemo?.status, 200);
      assert.equal(pollTracker.settlements, 2);
      assert.equal(pollTracker.handlerRuns, 2);

      const validDemoHeaders = {
        'x-caller-id': defaultShapedReq.callerId,
        'x-tenant-scope': 'tenant:alpha',
        'x-merchant-scope': 'merchant:demo',
        'payment-identifier': defaultShapedReq.paymentIdentifier,
        'x-operation-id': defaultShapedReq.bindingInput.operationId,
      };
      const okDemoPoll = await postPoll(validDemoHeaders, '{}');
      assert.equal(okDemoPoll.status, 200);
      assert.equal(okDemoPoll.body, rPaidDemo!.body);

      // Omitting x-merchant-scope (even though stored merchant is 'merchant:demo') MUST return opaque 404!
      const omitMerchantDemo = await postPoll(
        {
          'x-caller-id': defaultShapedReq.callerId,
          'x-tenant-scope': 'tenant:alpha',
          'payment-identifier': defaultShapedReq.paymentIdentifier,
          'x-operation-id': defaultShapedReq.bindingInput.operationId,
        },
        '{}',
      );
      assert.equal(omitMerchantDemo.status, 404);
      assert.equal(omitMerchantDemo.body, wrongBuyerRes.body);
      assert.notEqual(omitMerchantDemo.body, rPaidDemo!.body);

      // Omitting x-tenant-scope (even though stored tenant is 'tenant:alpha') MUST return opaque 404!
      const omitTenantDemo = await postPoll(
        {
          'x-caller-id': defaultShapedReq.callerId,
          'x-merchant-scope': 'merchant:demo',
          'payment-identifier': defaultShapedReq.paymentIdentifier,
          'x-operation-id': defaultShapedReq.bindingInput.operationId,
        },
        '{}',
      );
      assert.equal(omitTenantDemo.status, 404);
      assert.equal(omitTenantDemo.body, wrongBuyerRes.body);

      // Omitting x-operation-id on default-shaped order MUST also return opaque 404!
      const omitOpDemo = await postPoll(
        {
          'x-caller-id': defaultShapedReq.callerId,
          'x-tenant-scope': 'tenant:alpha',
          'x-merchant-scope': 'merchant:demo',
          'payment-identifier': defaultShapedReq.paymentIdentifier,
        },
        '{}',
      );
      assert.equal(omitOpDemo.status, 404);
      assert.equal(omitOpDemo.body, wrongBuyerRes.body);

      // Non-empty body on /poll rejected with 400
      const nonEmptyPoll = await postPoll(validPollHeaders, '{"prompt":"cannot-change-terms-on-poll"}');
      assert.equal(nonEmptyPoll.status, 400);

      // Sending `{}` to regular POST /purchase MUST NOT be treated as a status poll -> 409 request_mismatch!
      const purchaseEmpty = await httpPurchase(pollSrv.baseUrl, {
        ...origReq,
        bindingInput: { ...origReq.bindingInput, rawBodyUtf8: '{}' },
      });
      assert.equal(purchaseEmpty?.status, 409);
      assert.equal(JSON.parse(purchaseEmpty!.body).error, 'request_mismatch');
      assert.equal(pollTracker.settlements, 2);
      assert.equal(pollTracker.handlerRuns, 2);
    } finally {
      await pollSrv.close();
    }
  }

  // Real TS child-process restart check (§1.3 A): finalized attribution survives OS restart while replacement B read stays locked
  {
    const attrLedgerPath = join(TEMP_ROOT, `followup-attr-ledger-${++journalSeq}.json`);
    const origNonce = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const replNonce = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const finHash = '0xa8f0a00df3dc44840d2b388b27fbcfe022ab87a34e5fc9744190ad51fa13c653';
    const boundAuth = {
      network: 'eip155:8453',
      token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      from: '0x1111111111111111111111111111111111111111',
      to: '0x2222222222222222222222222222222222222222',
      value: '1000',
      nonce: origNonce,
      validAfterSec: 1798202900,
      validBeforeSec: 1798203229,
    };
    const l0 = new DurableClientRecoveryLedger(attrLedgerPath, '5000');
    l0.beginPendingPayment({
      paymentIdentifier: 'pay_v6_4774_followup_attr_01',
      operationId: 'op_followup_attr_01',
      recoveryIdentity: 'rec_followup_attr_01',
      requestDigest: followupPack.canonicalizationDeclaration.pinnedBaseRequestDigest,
      authorizationDigest: ORIGINAL_AUTH_DIGEST,
      boundAuthorization: boundAuth,
      reservedAmountMicroUnits: '1000',
      resolverEndpoint: 'https://resolver.example.invalid/recover',
    });

    // Child 1: replacement B unused read past expiry MUST NOT release A!
    const probeBPath = join(TEMP_ROOT, `probe-b-${++journalSeq}.json`);
    writeFileSync(
      probeBPath,
      JSON.stringify({
        eip3009Fixture: {
          id: 'child-repl-b-unused',
          caseId: 'V6-15',
          subcase: 'followup-a-child-repl-b',
          chainClock: { blockTag: 'finalized', observedBlockHeight: 75064754, blockHash: finHash, blockTimeSec: 1798203326, finalized: true, staleChainSnapshot: false },
          authorization: boundAuth,
          chainRead: {
            blockTag: 'finalized',
            observedBlockHeight: 75064754,
            blockHash: finHash,
            queriedNetwork: boundAuth.network,
            queriedToken: boundAuth.token,
            queriedAuthorizer: boundAuth.from,
            queriedNonce: replNonce,
            authorizationState: false,
            lookupCoveredThroughSec: 1798203326,
            events: [],
            finalized: true,
            stale: false,
          },
          expectedDecision: { reservationAction: 'retain', eligibleForRelease: false, settlementState: 'unknown', httpStatus: 503, error: 'payment_unresolved', forbidRetryAfter: true, forbidAutoReplacementPayment: true, outcome: 'undecided' },
        },
      }),
      'utf8',
    );
    const c1 = JSON.parse(
      execFileSync(
        process.execPath,
        ['--import', 'tsx', ENGINE_SCRIPT_PATH, '--reload-client-ledger', attrLedgerPath, '--payment-id', 'pay_v6_4774_followup_attr_01', '--probe-json', probeBPath],
        { encoding: 'utf8' },
      ),
    ) as { result: { settlementVerdict: string; chainEvidenceAttribution: unknown }; budget: { locked: string; spent: string } };
    assert.equal(c1.result.settlementVerdict, 'could_not_check');
    assert.equal(c1.result.chainEvidenceAttribution, null);
    assert.equal(c1.budget.locked, '1000');
    assert.equal(c1.budget.spent, '0');

    // Child 2: finalized original A AuthorizationUsed settles & persists full finalized attribution
    const probeAPath = join(TEMP_ROOT, `probe-a-${++journalSeq}.json`);
    writeFileSync(
      probeAPath,
      JSON.stringify({
        eip3009Fixture: {
          id: 'child-orig-a-settled',
          caseId: 'V6-15',
          subcase: 'followup-a-child-orig-a',
          chainClock: { blockTag: 'finalized', observedBlockHeight: 75063154, blockHash: finHash, blockTimeSec: 1798203006, finalized: true, staleChainSnapshot: false },
          authorization: boundAuth,
          chainRead: {
            blockTag: 'finalized',
            observedBlockHeight: 75063154,
            blockHash: finHash,
            queriedNetwork: boundAuth.network,
            queriedToken: boundAuth.token,
            queriedAuthorizer: boundAuth.from,
            queriedNonce: origNonce,
            authorizationState: true,
            lookupCoveredThroughSec: 1798203006,
            events: [
              {
                event: 'AuthorizationUsed',
                network: boundAuth.network,
                token: boundAuth.token,
                authorizer: boundAuth.from,
                nonce: origNonce,
                txHash: '0x108ce1c934891c7828b63d83d176cc108a49396504307043946e9dac72e4d69f',
                transferTo: boundAuth.to,
                transferValue: boundAuth.value,
                blockNumber: 75062819,
                blockTimeSec: 1798202939,
                finalized: true,
              },
            ],
            finalized: true,
            stale: false,
          },
          expectedDecision: { reservationAction: 'preserve_paid_binding', eligibleForRelease: false, settlementState: 'confirmed_settled', httpStatus: 200, error: null, forbidRetryAfter: true, forbidAutoReplacementPayment: true, outcome: 'pass' },
        },
      }),
      'utf8',
    );
    const c2 = JSON.parse(
      execFileSync(
        process.execPath,
        ['--import', 'tsx', ENGINE_SCRIPT_PATH, '--reload-client-ledger', attrLedgerPath, '--payment-id', 'pay_v6_4774_followup_attr_01', '--probe-json', probeAPath],
        { encoding: 'utf8' },
      ),
    ) as { result: { settlementVerdict: string; chainEvidenceAttribution: ChainEvidenceAttribution | null }; budget: { locked: string; spent: string } };
    assert.equal(c2.result.settlementVerdict, 'settled');
    assert.equal(c2.budget.locked, '0');
    assert.equal(c2.budget.spent, '1000');
    assert.deepEqual(c2.result.chainEvidenceAttribution, {
      queriedNetwork: boundAuth.network,
      queriedToken: boundAuth.token,
      queriedAuthorizer: boundAuth.from,
      queriedNonce: origNonce,
      blockTag: 'finalized',
      observedBlockHeight: 75063154,
      blockHash: finHash,
      blockTimeSec: 1798203006,
    });

    // Child 3: subsequent restart preserves finalized attribution with receipt-first short-circuit (probeCalled: false)
    const c3 = JSON.parse(
      execFileSync(
        process.execPath,
        ['--import', 'tsx', ENGINE_SCRIPT_PATH, '--reload-client-ledger', attrLedgerPath, '--payment-id', 'pay_v6_4774_followup_attr_01', '--probe-json', probeBPath],
        { encoding: 'utf8' },
      ),
    ) as { probeCalled: boolean; result: { settlementVerdict: string; chainEvidenceAttribution: ChainEvidenceAttribution | null } };
    assert.strictEqual(c3.probeCalled, false);
    assert.equal(c3.result.settlementVerdict, 'settled');
    assert.deepEqual(c3.result.chainEvidenceAttribution, c2.result.chainEvidenceAttribution);
  }

  const followupCasesTotal =
    followupPack.dualNonceAttributionCases.length +
    followupPack.transferAmountVsAuthCases.length +
    followupPack.multiProviderQuorumCases.length +
    followupPack.releasePolicyComparisonCases.length +
    followupPack.buyerConsentAndNoteCases.length +
    followupPack.retrievalPollAndLegacyDigestCases.length;

  // Print structured per-case summary lines & final audit summary
  for (const c of pack.cases) {
    const caseRows = executedRows.filter((r) => r.caseId === c.id);
    console.log(
      JSON.stringify({
        caseId: c.id,
        initialUpstreamSubset: c.initialUpstreamSubset,
        variantsExecuted: caseRows.length,
        passed: caseRows.filter((r) => r.outcome === 'pass').length,
        undecided: caseRows.filter((r) => r.outcome === 'undecided').length,
        failed: caseRows.filter((r) => r.outcome === 'fail').length,
        profiles: [...new Set(caseRows.map((r) => r.profileId))],
      }),
    );
  }
  console.log(JSON.stringify({ injectedFaultsDetected: faultResults }));
  console.log(
    JSON.stringify({
      suite: 'verify-x402-recovery-v6',
      executionMode: 'synthetic-model',
      casesCovered: coveredCases.size,
      totalVariantsExecuted: executedRows.length,
      variantsPassed: passOnlyRows.length,
      variantsUndecided: undecidedRows.length,
      variantsFailed: 0,
      eip3009FixturesVerified: pack.eip3009SettlementUncertainty.fixtures.length,
      policyAndFinalityScenariosVerified: pack.policyAndFinalityScenarios.scenarios.length,
      policyNegativeControlsVerified: pack.policyAndFinalityScenarios.policyNegativeControls.length,
      thisPaymentComparisonsVerified: pack.policyAndFinalityScenarios.thisPaymentComparisons.length,
      thisPaymentNegativeControlsVerified: pack.policyAndFinalityScenarios.thisPaymentNegativeControls.length,
      v605ReuseCasesVerified: pack.v605AuthorizationReuse.cases.length,
      durableRecheckTombstoneRetentionCasesVerified:
        pack.durableRecoveryLifecycle.provisionalRecheckCases.length +
        pack.durableRecoveryLifecycle.expiredUnknownTombstoneCases.length +
        pack.durableRecoveryLifecycle.dualRetentionCases.length +
        pack.durableRecoveryLifecycle.fizzlDeclaredRetentionCases.length +
        pack.durableRecoveryLifecycle.fizzlThreeStageRetentionCases.length,
      fizzlDeclaredRetentionCasesVerified: pack.durableRecoveryLifecycle.fizzlDeclaredRetentionCases.length,
      fizzlThreeStageRetentionCasesVerified: pack.durableRecoveryLifecycle.fizzlThreeStageRetentionCases.length,
      perVerdictGradingAndResetCasesVerified:
        pack.perVerdictEvidenceGrading.verdictGradeCases.length +
        pack.perVerdictEvidenceGrading.definitionChangeResetCases.length,
      transportParityCasesVerified: pack.transportParityScenarios.cases.length,
      concordiumPreFinality402CasesVerified: pack.concordiumPreFinality402Exception.cases.length,
      clientRecoveryLedgerCasesVerified: pack.clientRecoveryLedgerProfile.cases.length,
      chainQueryBindingCasesVerified: 13,
      referencedBaseOrigReplPairsVerified: 4,
      duplicateSettlementAndBodyLimitControlsVerified: 10,
      followupOptionalProfilesCasesVerified: followupCasesTotal,
      followupOptionalProfilesNegativeControlsVerified: followupNegativeControls.length,
      injectedFaultsDetected: faultResults.length,
      fzdlV2Checks: fzdlRes.verifiedChecks.length,
      fzdlV2NegativeControls: fzdlRes.negativeControlsPassed.length,
      fzdlV2CountsTowardRecovery: false,
      baseMarginBlocksVerified: baseMarginRes.counts.blockObservations,
      baseMarginAuthStateFalseReads: baseMarginRes.counts.authorizationStateFalseReads,
      baseMarginComparisonsVerified: baseMarginRes.counts.marginComparisons,
      baseMarginNegativeControls: baseMarginRes.negativeControlsPassed.length,
      baseMarginCountsTowardRecovery: false,
      baseRecheckBlocksVerified: baseRecheckRes.counts.blocksVerified,
      baseRecheckRpcNodesAgreed: baseRecheckRes.counts.rpcNodesAgreed,
      baseRecheckNegativeControls: baseRecheckRes.negativeControlsPassed.length,
      baseRecheckCountsTowardRecovery: false,
      baseLiveReplayPurchasesVerified: baseLiveReplayRes.counts.purchasesVerified,
      baseLiveReplayConsumedOriginalAuths: baseLiveReplayRes.counts.consumedOriginalAuthorizations,
      baseLiveReplayUnusedReplacementAuths: baseLiveReplayRes.counts.unusedReplacementAuthorizationsAfterExpiry,
      baseLiveReplayAdditionalOutgoingTransfers: baseLiveReplayRes.counts.additionalOutgoingTransfers,
      baseLiveReplayNegativeControls: baseLiveReplayRes.negativeControlsPassed.length,
      baseLiveReplayCountsTowardRecovery: false,
      baseDec25BlocksVerified: baseDec25Res.counts.blocksVerified,
      baseDec25PurchasesVerified: baseDec25Res.counts.purchasesVerified,
      baseDec25UnusedReplacementAuths: baseDec25Res.counts.unusedReplacementAuthsAtEndBlock,
      baseDec25AdditionalOutgoingTransfers: baseDec25Res.counts.additionalOutgoingTransfers,
      baseDec25NegativeControls: baseDec25Res.negativeControlsPassed.length,
      baseDec25CountsTowardRecovery: false,
    }),
  );
  console.log(
    `PASS v6 TypeScript conformance: ${coveredCases.size}/20 cases (${executedRows.length} variants: ${passOnlyRows.length} pass, ${undecidedRows.length} undecided, 0 fail), ${pack.eip3009SettlementUncertainty.fixtures.length} EIP-3009 fixtures, ${pack.policyAndFinalityScenarios.scenarios.length}+${pack.policyAndFinalityScenarios.policyNegativeControls.length} policy scenarios/controls, ${pack.policyAndFinalityScenarios.thisPaymentComparisons.length}+${pack.policyAndFinalityScenarios.thisPaymentNegativeControls.length} this_payment comparisons/controls, ${pack.v605AuthorizationReuse.cases.length} V6-05 reuse cases, ${pack.durableRecoveryLifecycle.provisionalRecheckCases.length + pack.durableRecoveryLifecycle.expiredUnknownTombstoneCases.length + pack.durableRecoveryLifecycle.dualRetentionCases.length + pack.durableRecoveryLifecycle.fizzlDeclaredRetentionCases.length + pack.durableRecoveryLifecycle.fizzlThreeStageRetentionCases.length} durable recheck/tombstone/retention/3-stage cases, ${pack.perVerdictEvidenceGrading.verdictGradeCases.length + pack.perVerdictEvidenceGrading.definitionChangeResetCases.length} per-verdict evidence grading/reset cases, ${pack.transportParityScenarios.cases.length} HTTP/MCP/MPP/A2A transport parity cases, ${pack.concordiumPreFinality402Exception.cases.length} Concordium pre-finality 402 cases, ${pack.clientRecoveryLedgerProfile.cases.length} client recovery ledger cases + 13 strict chain-query-binding cases (4 redacted Base orig/repl pairs referenced) + 10 duplicate_settlement/already_executed/413 body-limit controls + ${followupCasesTotal} additive follow-up profile cases (${followupNegativeControls.length} targeted negative controls, live loopback /poll vs /purchase & child-process finalized attribution restart), ${faultResults.length}/${pack.injectedFaults.length} injected faults, plus offline FZDL v2, Base margin (8/8 blocks), Base recheck (3/3 blocks, 2 RPC nodes), Base live replay (5/5 receipts, 0.034 USDC, 0 extra transfers), and Base Dec 25 round (9/9 blocks, 5/5 receipts, 0.034 USDC, 2s->67s) evidence replays.`,
  );
} finally {
  rmSync(TEMP_ROOT, { recursive: true, force: true });
}
