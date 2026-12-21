// SPDX-License-Identifier: Apache-2.0
// Synthetic #3848 / #4774 adapters. No network, production dependencies or payment keys.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createHash, createPublicKey, verify } from 'node:crypto';

type Scope = {
  operationId: string; paymentIdentifier: string; network: string; asset: string;
  merchantScope: string; payer: string; budgetId: string; requestDigest: string;
};
type Binding = Scope & { paidId: string };
type Result = { network: string; asset: string; operationId: string;
  outcome: 'confirmed' | 'expired_unused'; paidId?: string };
type Fixture = {
  attempt: Scope;
  requestUtf8: string;
  authenticatedCaller: Pick<Scope, 'payer' | 'budgetId'>;
  receipt: { paidId: string; responseDigest: string };
  storedResponse: { binding: Binding; bytesUtf8: string };
  entitlement: Binding;
  lookup: Record<string, Result>;
};
type Row = {
  id: string; executionStatus: string; lookup: string[];
  steps: Array<'inFlight' | 'stuck' | 'lookup' | 'restore'>;
  storedResponse?: null; responseBindingOverride?: Partial<Binding>; responseBytesOverride?: string;
  entitlement?: Partial<Binding> | null;
  expected: { statuses: number[]; originalBytesReplayed: boolean; paidIdsCount: number;
    extraCharges: number; providerCalls: number; refunds: number; tokens: number };
};
export interface SettlementPack {
  fixture: Fixture; vectors: Row[];
  referenceEvidence: {
    recoverySpecVersion: string; verify402Commit: string; observedInFlightToUnresolvedSeconds: number;
    unconditional409To503To202Allowed: boolean; transitionTo202RequiresConfirmedSettlement: boolean;
    transitionTimingCriteria: string; clientBehaviorNormative: boolean;
  };
}
const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const hexDigest = (text: string) => 'sha256:' + sha(text);
type Reply = { status: number; headers: Record<string, string>; body: Record<string, unknown> };
const opaque = (): Reply => ({ status: 404, headers: {}, body: { error: 'recovery_not_found' } });

function unresolved(attempt: Scope, stuck: boolean): Reply {
  return {
    status: stuck ? 503 : 409,
    headers: stuck ? {} : { 'Retry-After': '5' },
    body: { operationId: attempt.operationId, retry: 'same_payment',
      error: stuck ? 'payment_unresolved' : 'operation_in_flight',
      reason: stuck ? 'payment_unresolved' : 'payment_in_progress' },
  };
}

// One durable attempt. The subject of a query is never used to select its payment rail.
class OfflineJournal {
  readonly paid = new Set<string>();
  readonly attempt: Scope;
  readonly stored: Fixture['storedResponse'] | null;
  entitlement: Partial<Binding> | null;
  repairRequired = false;

  readonly fixture: Fixture;

  constructor(fixture: Fixture, row: Row) {
    this.fixture = fixture;
    this.attempt = Object.freeze({ ...fixture.attempt });
    this.entitlement = row.entitlement === undefined ? fixture.entitlement : row.entitlement;
    this.stored = row.storedResponse === null ? null : {
      binding: { ...fixture.storedResponse.binding, ...row.responseBindingOverride },
      bytesUtf8: row.responseBytesOverride ?? fixture.storedResponse.bytesUtf8,
    };
  }

  reconcile(records: Result[]): Reply {
    const a = this.attempt;
    const hits = records.filter(r => r.network === a.network && r.asset === a.asset && r.operationId === a.operationId);
    if (hits.length !== 1) return unresolved(a, true);
    const record = hits[0];
    if (record.outcome === 'expired_unused' && !record.paidId && !this.paid.size) {
      return { status: 402, headers: {}, body: { error: 'payment_not_settled', operationId: a.operationId,
        requiresFreshTransactionId: true, requiresExplicitNewPurchaseDecision: true } };
    }
    const { receipt, authenticatedCaller } = this.fixture;
    if (record.outcome !== 'confirmed' || !record.paidId || record.paidId !== receipt.paidId ||
        !record.paidId.startsWith('tx:' + a.network + ':')) return unresolved(a, true);
    const paidId = record.paidId;
    this.paid.add(paidId);
    const required: Binding = { ...a, paidId };
    const matches = (binding: Partial<Binding>) =>
      Object.entries(required).every(([k, v]) => binding[k as keyof Binding] === v);
    // Never disclose a known purchase, even its recovery status, to an unproven caller.
    this.repairRequired = !this.entitlement || !matches(this.entitlement);
    if (this.repairRequired || authenticatedCaller.payer !== a.payer || authenticatedCaller.budgetId !== a.budgetId)
      return opaque();
    const identity = { paymentIdentifier: a.paymentIdentifier, paidId };
    if (!this.stored || !matches(this.stored.binding) || hexDigest(this.stored.bytesUtf8) !== receipt.responseDigest) {
      return { status: 202, headers: {}, body: { ...identity, reconciliationRequired: true } };
    }
    return { status: 200, headers: {}, body: { ...identity, bytesUtf8: this.stored.bytesUtf8 } };
  }
}

// Separate client checks the wire projection and persists its decision before a simulated tick.
function observe(f: Fixture, r: Reply) {
  const { body, status } = r;
  const delay = new Headers(r.headers).get('retry-after');
  const { paymentIdentifier, operationId } = f.attempt;
  assert.ok(!new Headers(r.headers).has('x-retrieval-token'));
  if (status === 409 || status === 503) {
    assert.equal(body.operationId, operationId);
    assert.equal(body.retry, 'same_payment');
    assert.equal(body.error, status === 409 ? 'operation_in_flight' : 'payment_unresolved');
    if (status === 409) {
      assert.match(delay ?? '', /^[1-9][0-9]*$/);
      assert.ok(Number.isSafeInteger(Number(delay)));
    } else assert.equal(body.reason, 'payment_unresolved');
    assert.deepEqual(Object.keys(body).sort(), ['error','operationId','reason','retry']);
  } else if (status === 404) {
    assert.deepEqual(r, { status: 404, headers: {}, body: { error: 'recovery_not_found' } });
  } else if (status === 402) {
    assert.deepEqual(body, { error: 'payment_not_settled', operationId,
      requiresFreshTransactionId: true, requiresExplicitNewPurchaseDecision: true });
  } else {
    assert.ok(status === 200 || status === 202);
    const content = status === 202 ? { reconciliationRequired: true } : { bytesUtf8: f.storedResponse.bytesUtf8 };
    assert.deepEqual(body, { paidId: f.receipt.paidId, paymentIdentifier, ...content });
    if (status === 200) assert.equal(hexDigest(String(body.bytesUtf8)), f.receipt.responseDigest);
  }
  if (status !== 409) assert.equal(delay, null);
  return { operationId, paymentIdentifier, action: status === 409 ? 'retry_same_payment' : 'pause' };
}

function runRow(f: Fixture, row: Row) {
  const journal = new OfflineJournal(f, row);
  const records = row.lookup.map(key => { assert.ok(Object.hasOwn(f.lookup, key)); return f.lookup[key]; });
  const events: string[] = [];
  const statuses: number[] = [];
  const counts = () => Object.fromEntries(['extraCharges', 'providerCalls', 'refunds', 'tokens']
    .map(key => [key, events.filter(event => event === key).length]));
  let replayed = false;
  for (const step of row.steps) {
    assert.ok(['inFlight', 'stuck', 'lookup', 'restore'].includes(step));
    if (step === 'restore') {
      assert.ok(journal.repairRequired);
      assert.deepEqual([...journal.paid], [f.receipt.paidId]);
      journal.entitlement = structuredClone(f.entitlement);
    }
    const retry = () => step === 'inFlight' || step === 'stuck' ?
      unresolved(journal.attempt, step === 'stuck') : journal.reconcile(records);
    const r = retry();
    assert.deepEqual(retry(), r, 'repeated lookup must be idempotent');
    statuses.push(r.status);
    if (r.status === 404) assert.ok(journal.repairRequired);
    if (r.status === 200) replayed = true;
    if ('retrievalToken' in r.body) events.push('tokens');
    const restored = JSON.parse(JSON.stringify(observe(f, r)));
    assert.equal(restored.operationId, f.attempt.operationId);
    assert.equal(restored.paymentIdentifier, f.attempt.paymentIdentifier);
    assert.equal(restored.action, r.status === 409 ? 'retry_same_payment' : 'pause');
    if (restored.action !== 'pause') events.push(restored.action);
  }
  const observed = { statuses, originalBytesReplayed: replayed, paidIdsCount: journal.paid.size, ...counts() };
  assert.deepEqual(observed, row.expected, row.id);
  assert.equal(events.length, statuses.filter(s => s === 409).length);
  // Positive controls run only after the observed counters have been captured.
  events.push('extraCharges', 'refunds', 'providerCalls', 'tokens');
  assert.deepEqual(counts(), { extraCharges: 1, refunds: 1, providerCalls: 1, tokens: 1 });
  return observed;
}

export function verifySettlement(pack: SettlementPack, report?: (line: object) => void) {
  const f = pack.fixture;
  const ref = pack.referenceEvidence;
  assert.equal(ref.recoverySpecVersion, '0.11');
  assert.equal(ref.verify402Commit, '4c527c6');
  assert.equal(ref.observedInFlightToUnresolvedSeconds, 606);
  assert.equal(ref.unconditional409To503To202Allowed, false);
  assert.equal(ref.transitionTo202RequiresConfirmedSettlement, true);
  assert.equal(ref.transitionTimingCriteria, 'implementation-dependent');
  assert.equal(ref.clientBehaviorNormative, true);
  for (const key of ['operationId','paymentIdentifier','network','asset','payer','budgetId','merchantScope'] as const)
    assert.ok(f.attempt[key].trim());
  assert.equal(f.attempt.requestDigest, hexDigest(f.requestUtf8));
  assert.equal(JSON.parse(f.requestUtf8).subjectNetwork, f.lookup.otherPaid.network);
  assert.notEqual(f.attempt.network, f.lookup.otherPaid.network);
  assert.notEqual(f.attempt.asset, f.lookup.wrongAsset.asset);
  assert.match(f.receipt.paidId, /^tx:eip155:84532:0x[0-9a-f]{64}#0$/);
  assert.deepEqual(f.entitlement, { ...f.attempt, paidId: f.receipt.paidId });
  assert.deepEqual(f.storedResponse.binding, f.entitlement);
  assert.equal(hexDigest(f.storedResponse.bytesUtf8), f.receipt.responseDigest);
  const ids = new Set(pack.vectors.map(v => v.id));
  for (const id of ['boundary-3848-in-flight-then-stuck-blocks-fulfillment',
    'boundary-3848-reconciled-confirmed-settlement-enters-4774-reconciliation','boundary-3848-bound-replay',
    'payment-network-owns-confirmation','payment-network-owns-expiry','other-network-cannot-confirm',
    'other-asset-cannot-confirm','conflicting-rail-evidence','stored-response-corrupt',
    'journal-entitlement-missing','journal-entitlement-incomplete','journal-entitlement-foreign-budget',
    'journal-entitlement-restored', ...Object.keys(f.entitlement).map(field => 'stored-response-unbound-' + field)])
    assert.ok(ids.has(id), id);
  assert.equal(ids.size, pack.vectors.length);
  for (const row of pack.vectors) {
    assert.equal(row.executionStatus, 'proposed-adapter');
    assert.ok(row.steps.length);
    const observation = runRow(f, row);
    report?.({ id: row.id, ...observation });
  }
  for (const stuck of [true, false]) {
    const r = unresolved(f.attempt, stuck);
    assert.throws(() => observe(f, { ...r, body: { ...r.body, retry: 'new_payment' } }));
    assert.throws(() => observe(f, { ...r, headers: stuck ? { 'Retry-After': '2' } : {} }));
  }
  const original = new OfflineJournal(f, pack.vectors.find(v => v.id === 'boundary-3848-bound-replay')!);
  const reply = original.reconcile([f.lookup.paid]);
  assert.equal(reply.status, 200);
  for (const key of ['paidId','paymentIdentifier','bytesUtf8'])
    assert.throws(() => observe(f, { ...reply, body: { ...reply.body, [key]: 'other' } }));
  assert.deepEqual(original.reconcile([f.lookup.unused]), unresolved(f.attempt, true));
  const foreign = structuredClone(f);
  foreign.authenticatedCaller.budgetId = 'foreign';
  assert.deepEqual(new OfflineJournal(foreign, pack.vectors[0]).reconcile([f.lookup.paid]), opaque());
}

// The test ledger attests the order of events for one purchase, independently
// of the evaluator. No real ledger, external timestamp or private key is used.
export const witnessKey = '3a36465d300663f6dfe0445f59edc0fb7d40e06abe2ed25bac9b0e797f0255c4';
const key = createPublicKey({
  key: Buffer.from('302a300506032b6570032100' + witnessKey, 'hex'), type: 'spki', format: 'der',
});
export type Witness = { message: string; signatureHex: string };
export function criteriaTiming(w: Witness | null, purchase: string, criteria: string, delivery: string) {
  if (!w) return 'criteria_timing_unproven';
  assert.match(w.signatureHex, /^[0-9a-f]{128}$/);
  assert.ok(verify(null, Buffer.from(w.message), key, Buffer.from(w.signatureHex, 'hex')));
  const fields = JSON.parse(w.message);
  assert.ok(Array.isArray(fields) && fields.length === 7);
  const [domain, order, hash, artifact, committed, paid, delivered] = fields;
  assert.equal(domain, 'x402-4774-offline-order/v1');
  assert.equal(order, purchase);
  assert.equal(artifact, delivery);
  assert.ok([committed, paid, delivered].every(s => Number.isSafeInteger(s) && s > 0));
  assert.ok(paid < delivered);
  if (hash !== criteria) return 'criteria_hash_mismatch';
  return committed < paid ? 'verified_pre_payment' : 'criteria_timing_unproven';
}

export interface AgentKoinPack {
  bundle: {
    fixtureId: string; schema: string;
    payment: { network: string; escrow: string; jobId: string; asset: string; amountAtomic: string; status: string };
    commitment: { criteriaUtf8: string; criteriaHash: string; criteriaContentDigest: string };
    delivery: { bytesUtf8: string; sha256Hex: string; contentDigest: string; httpStatus: number };
    evaluation: { verdict: string; reasonCode: string };
    expectedOutcome: { financialResolution: string; additionalSettlementsAuthorized: number;
      additionalProviderCallsAuthorized: number; acceptanceState: string; deliveryRecoveryState: string };
  };
  vectors: Array<{id: string; executionStatus: string; orderWitness: Witness | null;
    criteriaOverride?: string; expected: Record<string, unknown>}>;
}
export function verifyAgentKoin(pack: AgentKoinPack, report?: (line: object) => void) {
  const b = pack.bundle;
  const { payment: p, commitment: c, delivery: d, evaluation: e, expectedOutcome: outcome } = b;
  assert.equal(b.schema, 'agentkoin-job-evidence-bundle/v1');
  assert.equal(b.fixtureId, 'verify-bundle-byte-valid-eval-reject-v1');
  assert.equal(p.status, 'confirmed_settled');
  assert.equal(d.httpStatus, 200);
  const order = [p.network, p.escrow, p.jobId, p.asset, p.amountAtomic].join('/');
  for (const [bytes, hex, digest] of [[c.criteriaUtf8, c.criteriaHash, c.criteriaContentDigest],
    [d.bytesUtf8, d.sha256Hex, d.contentDigest]]) {
    const computed = sha(bytes);
    assert.equal('0x' + computed, hex);
    assert.equal('sha-256=:' + Buffer.from(computed, 'hex').toString('base64') + ':', digest);
  }
  const rules = JSON.parse(c.criteriaUtf8);
  const payload = JSON.parse(d.bytesUtf8);
  assert.ok(rules.requiredKeys.every((k: string) => Object.hasOwn(payload, k)));
  assert.equal(rules.expectedStatus, 'ok');
  assert.equal(payload.status, 'error');
  assert.equal(e.verdict, 'REJECT');
  assert.equal(e.reasonCode, 'CRITERIA_MISMATCH_EXPECTED_STATUS');
  assert.equal(outcome.financialResolution, 'escrow_refund_to_buyer');
  assert.equal(outcome.acceptanceState, 'rejected_by_evaluator');
  assert.equal(outcome.deliveryRecoveryState, 'delivered_byte_verified');
  assert.equal(outcome.additionalProviderCallsAuthorized, 0);
  assert.equal(outcome.additionalSettlementsAuthorized, 0);
  const controls = new Map([
    ['agentkoin-offline-unwitnessed', 'criteria_timing_unproven'],
    ['agentkoin-offline-first-seen-after-delivery', 'criteria_timing_unproven'],
    ['agentkoin-offline-pre-payment', 'verified_pre_payment'],
    ['agentkoin-offline-modified-criteria', 'criteria_hash_mismatch'],
  ]);
  for (const row of pack.vectors) {
    assert.equal(row.executionStatus, 'proposed-adapter');
    const hash = '0x' + sha(row.criteriaOverride ?? c.criteriaUtf8);
    const timing = criteriaTiming(row.orderWitness, order, hash, d.sha256Hex);
    assert.equal(timing, controls.get(row.id), row.id);
    controls.delete(row.id);
    report?.({ id: row.id, timing, reportedVerdict: e.verdict });
    if (row.id === 'agentkoin-offline-unwitnessed') assert.equal(row.orderWitness, null);
    if (row.id === 'agentkoin-offline-first-seen-after-delivery') {
      const [, , , , first, , delivery] = JSON.parse(row.orderWitness!.message);
      assert.ok(first > delivery);
    }
    assert.deepEqual(row.expected, { timing, byteIntegrityVerified: true, reportedVerdict: e.verdict,
      buyerAcceptance: 'unrecorded', merchantOutcome: 'delivered',
      financialResolutionOwner: 'external_escrow_or_dispute_layer',
      additionalProviderCallsAuthorized: 0, additionalSettlementsAuthorized: 0 });
  }
  assert.equal(controls.size, 0);
  const proof = pack.vectors.find(r => r.id === 'agentkoin-offline-pre-payment')!.orderWitness!;
  assert.throws(() => criteriaTiming({ ...proof, message: proof.message + ' ' }, order, c.criteriaHash, d.sha256Hex));
  assert.throws(() => criteriaTiming(proof, 'other', c.criteriaHash, d.sha256Hex));
}

type EmptyLookup = { id: string; account: string; now: number; from: number;
  through: number; authoritative: boolean; expected: string };
export interface WindowControls {
  window?: { start: number; end: number; account: string };
  lookupControls?: EmptyLookup[];
}
// Preflight of planned empty-result examples only. Never record an independent run.
export function checkEmptyLookups(row: WindowControls) {
  const w = row.window;
  assert.ok(w && w.start < w.end && w.account);
  assert.ok(row.lookupControls);
  const ids = new Set(['elapsed-full','inside-window','partial-coverage','indexing-lag','mirror-empty','wrong-account']);
  for (const q of row.lookupControls) {
    assert.ok(ids.delete(q.id));
    const absent: boolean = q.authoritative === true && q.account === w.account && q.now > w.end &&
      q.from <= w.start && q.through >= w.end;
    assert.equal(absent ? 'confirmed_absent' : 'unknown', q.expected);
    assert.equal(absent, q.id === 'elapsed-full');
  }
  assert.equal(ids.size, 0);
}

// Direct, dependency-free entry point for independent reviewers. When imported
// by the full suite, only the explicit calls from its verifier execute.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const path = new URL('../../spec/conformance/x402-delivery-recovery-4774-vectors.json', import.meta.url);
  const pack = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(pack.schema, 'agent-os-x402-delivery-recovery-4774-vectors/v3');
  assert.equal(pack.portableDeliveryEvidence.witnessPublicKeyHex, witnessKey);
  const report = (row: object) => console.log(JSON.stringify(row));
  verifySettlement(pack.settlementRecoveryBoundary3848, report);
  verifyAgentKoin(pack.agentkoinEvidence, report);
  checkEmptyLookups(pack.plannedInteroperabilityRuns.hedera.expectedRows.find((r: WindowControls) => r.lookupControls));
  report({ schema: pack.schema, node: process.version, mode: 'synthetic-offline', independentRuns: 0 });
}
