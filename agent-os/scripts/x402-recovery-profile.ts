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
  steps: Array<'inFlight' | 'stuck' | 'lookup' | 'restore' | 'confirm'>;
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

export function unresolved(attempt: Scope, stuck: boolean): Reply {
  return {
    status: stuck ? 503 : 409,
    headers: stuck ? {} : { 'Retry-After': '5' },
    body: { operationId: attempt.operationId, retry: 'same_payment',
      error: stuck ? 'payment_unresolved' : 'operation_in_flight',
      reason: stuck ? 'payment_unresolved' : 'payment_in_progress' },
  };
}

// One durable attempt. The subject of a query is never used to select its payment rail.
export class OfflineJournal {
  readonly paid = new Set<string>();
  readonly attempt: Scope;
  readonly stored: Fixture['storedResponse'] | null;
  entitlement: Partial<Binding> | null;
  repairRequired = false;

  readonly fixture: Fixture;

  constructor(fixture: Fixture, row: Partial<Row>) {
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
export function observe(f: Fixture, r: Reply) {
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
    assert.ok(['inFlight', 'stuck', 'lookup', 'restore', 'confirm'].includes(step));
    if (step === 'restore') {
      assert.ok(journal.repairRequired);
      assert.deepEqual([...journal.paid], [f.receipt.paidId]);
      journal.entitlement = structuredClone(f.entitlement);
    }
    const retry = () => step === 'inFlight' || step === 'stuck' ?
      unresolved(journal.attempt, step === 'stuck') : journal.reconcile(step === 'confirm' ? [f.lookup.paid] : records);
    const r = retry();
    assert.deepEqual(retry(), r, 'repeated lookup must be idempotent');
    statuses.push(r.status);
    if (r.status === 404) assert.ok(journal.repairRequired || f.authenticatedCaller.payer !== f.attempt.payer);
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

// CCD evidence is deliberately separate from the purchase binding. Only the
// sender owns the purchase. A sponsor pays the transaction fee.
type Mode = 'direct' | 'sponsored';
type Profile = {
  mode: Mode; operationId: string; paymentIdentifier: string; feePayer: string;
  txHash: string; paidId: string; bytesUtf8: string; responseDigest: string;
};
type Transfer = {
  kind: 'simple_transfer'; status: string; outcome: string; network: string; asset: string; sender: string;
  recipient: string; amountMicroCcd: string; feePayer: string; feeMicroCcd: string;
  txHash: string; eventIndex: number;
};
export type ConcordiumPack = {
  source: string; executionStatus: string; network: string; asset: string;
  payer: string; recipient: string; amountMicroCcd: string; budgetId: string;
  merchantScope: string; requestUtf8: string; requestDigest: string; profiles: Profile[];
  controls: Array<{ id: string; executionStatus: string; mode: Mode;
    change: Partial<Transfer> & { caller?: string }; expected: Row['expected'] }>;
};
export type ConcordiumPlan = {
  executionStatus: string; rail: string; network: string; fixtureRevision: string;
  adapterVersion: string | null; actualResults: unknown[];
  runRecordRequirements: { requiredPreExecutionFields: string[]; publishPerPaymentResultsIncludingDiscrepancies: boolean;
    useTestIdentifiersOnly: boolean; excludeCredentials: boolean };
  expectedRows: Array<{ id: string; sourceCase: string; expected: Row['expected'] }>;
};
export function transferFor(c: ConcordiumPack, p: Profile): Transfer {
  return { kind: 'simple_transfer', status: 'finalized', outcome: 'success', network: c.network, asset: c.asset,
    sender: c.payer, recipient: c.recipient, amountMicroCcd: c.amountMicroCcd, feePayer: p.feePayer,
    feeMicroCcd: '5000', txHash: p.txHash, eventIndex: 0 };
}

function transferLookup(c: ConcordiumPack, p: Profile,
  t: Transfer | { kind: 'register_data'; txHash: string }): Result | undefined {
  if (t.kind !== 'simple_transfer' || t.status !== 'finalized' || t.outcome !== 'success' || t.network !== c.network ||
      t.asset !== c.asset || t.sender !== c.payer || t.recipient !== c.recipient ||
      t.amountMicroCcd !== c.amountMicroCcd || t.txHash !== p.txHash || t.eventIndex !== 0 ||
      t.feePayer !== p.feePayer || !/^[1-9][0-9]*$/.test(t.feeMicroCcd)) return;
  return { network: t.network, asset: t.asset, operationId: p.operationId, outcome: 'confirmed',
    paidId: 'tx:' + t.network + ':' + t.txHash + '#' + t.eventIndex };
}

export function purchase(attempt: Scope, requestUtf8: string, paid: Result, bytesUtf8: string): Fixture {
  const { payer, budgetId } = attempt;
  const paidId = paid.paidId!;
  const binding = { ...attempt, paidId };
  return { attempt, requestUtf8, authenticatedCaller: { payer, budgetId },
    receipt: { paidId, responseDigest: hexDigest(bytesUtf8) },
    storedResponse: { binding, bytesUtf8 }, entitlement: { ...binding }, lookup: { paid } };
}

function ccdFixture(c: ConcordiumPack, p: Profile): Fixture {
  const { network, asset, payer, budgetId, merchantScope, requestDigest, requestUtf8 } = c;
  const { operationId, paymentIdentifier } = p;
  const paid = transferLookup(c, p, transferFor(c, p))!;
  assert.equal(paid.paidId, p.paidId);
  const f = purchase({ operationId, paymentIdentifier, network, asset, payer, budgetId, merchantScope, requestDigest },
    requestUtf8, paid, p.bytesUtf8);
  assert.equal(f.receipt.responseDigest, p.responseDigest);
  const other = JSON.parse(requestUtf8).subjectNetwork;
  // "unused" represents explicit authoritative evidence, never an empty lookup or a rejected transaction.
  const unused: Result = { operationId, network, asset, outcome: 'expired_unused' };
  f.lookup = { paid, unused, otherUnused: { ...unused, network: other },
    otherPaid: { ...paid, network: other, paidId: 'tx:' + other + ':' + p.txHash + '#0' },
    wrongAsset: { ...paid, asset: 'USDC' } };
  return f;
}

// Drop the reply after the server persists the bytes. Reopen from serialized
// state for each retry. Count simulated financial and provider actions at source.
function checkInterruptedDelivery(f: Fixture) {
  let charges = 0, calls = 0;
  const settle = () => { charges++; return f.lookup.paid; };
  const provide = () => { calls++; return f.storedResponse; };
  const payment = settle();
  const result = provide();
  const saved = JSON.stringify({ payment, result, entitlement: f.entitlement });
  for (let retry = 0; retry < 2; retry++) {
    const state = JSON.parse(saved);
    const journal = new OfflineJournal({ ...f, storedResponse: state.result, entitlement: state.entitlement }, {});
    const reply = journal.reconcile([state.payment]);
    observe(f, reply);
    assert.equal(reply.status, 200);
    assert.equal(reply.body.bytesUtf8, result.bytesUtf8);
    assert.deepEqual([...journal.paid], [payment.paidId]);
  }
  assert.deepEqual({ charges, calls }, { charges: 1, calls: 1 });
}

export function verifyConcordium(c: ConcordiumPack, base: SettlementPack, plan: ConcordiumPlan,
  schema: string, report?: (line: {id: string}) => void) {
  assert.equal(c.source, 'settlementRecoveryBoundary3848.vectors');
  assert.equal(c.executionStatus, 'proposed-adapter');
  assert.equal(c.network, 'ccd:4221332d34e1694168c2a0c0b3fd0f27');
  assert.equal(JSON.parse(c.requestUtf8).subjectNetwork, 'ccd:9dd9ca4d19e9393877d2c44b70f89acb');
  assert.equal(c.requestDigest, hexDigest(c.requestUtf8));
  assert.equal(c.asset, 'CCD');
  assert.equal(c.amountMicroCcd, '5000000');
  assert.ok(c.budgetId && c.merchantScope);
  assert.deepEqual(c.profiles.map(p => p.mode), ['direct', 'sponsored']);
  assert.equal(c.profiles[0].feePayer, c.payer);
  assert.equal(new Set([c.payer, c.recipient, c.profiles[1].feePayer]).size, 3);
  for (const key of ['operationId', 'paymentIdentifier', 'txHash'] as const) {
    assert.ok(c.profiles.every(p => p[key]));
    assert.notEqual(c.profiles[0][key], c.profiles[1][key]);
  }
  const observations = new Map<string, Row['expected']>();
  const record = (id: string, result: Row['expected']) => {
    assert.ok(!observations.has(id), id);
    observations.set(id, result);
    report?.({ id, ...result });
  };
  assert.equal(base.vectors.length, 22);
  for (const profile of c.profiles) {
    assert.match(profile.txHash, /^[a-f0-9]{64}$/);
    assert.equal(JSON.parse(profile.bytesUtf8).order, profile.paymentIdentifier);
    const f = ccdFixture(c, profile);
    checkInterruptedDelivery(f);
    for (const source of base.vectors) {
      const row = { ...source, id: 'ccd-' + profile.mode + '/' + source.id };
      // Preserve omissions and differing values in partial journal rows, rebasing
      // only fields that matched the original fixture. Never copy its USDC identity.
      if (source.entitlement) {
        row.entitlement = {};
        for (const field of Object.keys(source.entitlement) as Array<keyof Binding>) {
          const value = source.entitlement[field];
          row.entitlement[field] = value === base.fixture.entitlement[field] ? f.entitlement[field] : value;
        }
        if (source.id === 'journal-entitlement-incomplete')
          assert.deepEqual(Object.keys(f.entitlement).filter(k => !(k in row.entitlement!)), ['budgetId']);
        if (source.id === 'journal-entitlement-foreign-budget')
          assert.deepEqual(row.entitlement, { ...f.entitlement, budgetId: 'budget-B' });
      }
      record(row.id, runRow(f, row));
    }
  }
  const controls = new Set(['pending-then-finalized', 'finalized-reject', 'wrong-transaction', 'wrong-event',
    'wrong-recipient', 'wrong-amount', 'wrong-sender', 'sponsored-pending', 'sponsored-wrong-fee-payer',
    'sponsored-zero-fee', 'sponsor-as-buyer', 'sponsor-as-caller'].map(s => 'ccd-' + s));
  for (const row of c.controls) {
    assert.ok(controls.delete(row.id), row.id);
    assert.equal(row.executionStatus, 'proposed-adapter');
    assert.equal(row.mode, row.id.startsWith('ccd-sponsor') ? 'sponsored' : 'direct');
    const profile = c.profiles.find(p => p.mode === row.mode)!;
    const f = ccdFixture(c, profile);
    const { caller, ...change } = row.change;
    if (row.id === 'ccd-pending-then-finalized') assert.equal(change.status, 'committed');
    if (row.id === 'ccd-sponsored-pending') assert.equal(change.status, 'received');
    if (row.id === 'ccd-finalized-reject') assert.equal(change.outcome, 'reject');
    if (row.id === 'ccd-sponsor-as-buyer') assert.equal(change.sender, profile.feePayer);
    if (row.id === 'ccd-sponsor-as-caller') assert.equal(caller, profile.feePayer);
    assert.equal(Object.keys(row.change).length, 1);
    if (caller) {
      assert.equal(caller, profile.feePayer);
      f.authenticatedCaller.payer = caller;
    }
    const evidence = transferLookup(c, profile, { ...transferFor(c, profile), ...change });
    if (evidence) f.lookup.observed = evidence;
    const later = row.id === 'ccd-pending-then-finalized';
    const sequence: Row = { ...row, lookup: evidence ? ['observed'] : [], steps: later ? ['lookup','confirm'] : ['lookup'] };
    record(row.id, runRow(f, sequence));
  }
  assert.equal(controls.size, 0);
  assert.equal(observations.size, 56);
  assert.equal(plan.executionStatus, 'planned');
  assert.equal(plan.rail, 'concordium');
  assert.equal(plan.network, c.network);
  assert.equal(plan.fixtureRevision, schema);
  assert.equal(plan.adapterVersion, null);
  assert.deepEqual(plan.actualResults, []);
  assert.deepEqual(plan.runRecordRequirements, {
    requiredPreExecutionFields: ['fixtureCommitSha','adapterVersion','scheme','network','expectedOutcomes'],
    publishPerPaymentResultsIncludingDiscrepancies: true, useTestIdentifiersOnly: true, excludeCredentials: true,
  });
  const expectedSources = new Set(['direct/boundary-3848-bound-replay', 'sponsored/boundary-3848-bound-replay',
    'sponsored-pending', 'direct/other-network-cannot-confirm',
    'sponsored/boundary-3848-reconciled-confirmed-settlement-enters-4774-reconciliation',
    'sponsor-as-caller', 'direct/journal-entitlement-restored'].map(s => 'ccd-' + s));
  assert.equal(new Set(plan.expectedRows.map(r => r.id)).size, 7);
  for (const row of plan.expectedRows) {
    assert.ok(row.id.startsWith('concordium-'));
    assert.ok(expectedSources.delete(row.sourceCase));
    assert.deepEqual(row.expected, observations.get(row.sourceCase), row.id);
  }
  assert.equal(expectedSources.size, 0);
}

export type RecoveryObservation = Row['expected'];

export function trustAnchorOnly(c: ConcordiumPack, txHash: string) {
  const p = c.profiles[0];
  const f = ccdFixture(c, p);
  const journal = new OfflineJournal(f, {});
  const record = transferLookup(c, p, { kind: 'register_data', txHash });
  assert.equal(transferLookup(c, p, { kind: 'register_data', txHash: p.txHash }), undefined);
  const reply = journal.reconcile(record ? [record] : []);
  assert.deepEqual(reply, unresolved(f.attempt, true));
  return { settlementConfirmed: journal.paid.size > 0, recoveryGranted: reply.status === 200 };
}

// A valid delivery proof can identify bytes. It cannot mint a payment or
// establish the caller's entitlement. "tx3" belongs only to the FZDL simulation.
export function replayDeliveryEvidence(network: string, tx: string, bytes: string,
  cases: Record<string, Row['expected']>) {
  const requestUtf8 = '{"service":"offline-delivery"}';
  const attempt = { network, operationId: 'op_fzdl', paymentIdentifier: 'pi_fzdl',
    merchantScope: 'https://merchant.invalid/fzdl', requestDigest: hexDigest(requestUtf8),
    asset: 'CCD', payer: 'fixture-buyer', budgetId: 'fixture-budget' };
  const paid: Result = { network, operationId: attempt.operationId, asset: 'CCD', outcome: 'confirmed',
    paidId: 'tx:' + network + ':' + tx + '#0' };
  const f = purchase(attempt, requestUtf8, paid, bytes);
  const run = (name: string, change: Partial<Row>) => runRow(f, { id: name, executionStatus: 'executable-ts',
    steps: ['lookup'], lookup: ['paid'], expected: cases[name], ...change });
  run('proofOnly', { lookup: [] });
  run('missingEntitlement', { entitlement: null });
  run('missingBytes', { storedResponse: null });
  run('corruptBytes', { responseBytesOverride: bytes + '!' });
  run('boundReplay', { steps: ['lookup', 'lookup'] });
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
  assert.equal(pack.schema, 'agent-os-x402-delivery-recovery-4774-vectors/v4');
  assert.equal(pack.portableDeliveryEvidence.witnessPublicKeyHex, witnessKey);
  const report = (row: object) => console.log(JSON.stringify(row));
  verifySettlement(pack.settlementRecoveryBoundary3848, report);
  verifyConcordium(pack.concordiumRecovery, pack.settlementRecoveryBoundary3848,
    pack.plannedInteroperabilityRuns.concordium, pack.schema, report);
  verifyAgentKoin(pack.agentkoinEvidence, report);
  checkEmptyLookups(pack.plannedInteroperabilityRuns.hedera.expectedRows.find((r: WindowControls) => r.lookupControls));
  report({ schema: pack.schema, node: process.version, mode: 'synthetic-offline', independentRuns: 0 });
}
