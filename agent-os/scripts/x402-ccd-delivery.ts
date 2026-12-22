// SPDX-License-Identifier: Apache-2.0
// Each case forks the local QA merchant's original delivery. Only the chain observations are live.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { OfflineJournal, observe, purchase, unresolved, type ConcordiumPlan, type SettlementPack } from './x402-recovery-profile.js';
import { networks, type Network, type Mode, type Receipt } from './x402-ccd-chain.js';

export const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const raw = readFileSync(new URL('../../spec/conformance/x402-delivery-recovery-4774-vectors.json', import.meta.url),
  'utf8').replace(/\r\n/g, '\n');
const digest = sha(raw);
assert.equal(digest, 'd487591b3855b1f7be1516ab142a023ca0c52913402afc4556c26e34292ade2e');
const pack = JSON.parse(raw);
const source: ConcordiumPlan = pack.plannedInteroperabilityRuns.concordium;
assert.equal(source.expectedRows.length, 7);
assert.deepEqual(source.actualResults, []);
assert.equal(source.network, 'ccd:' + networks.testnet.genesis.slice(0, 32));
const base: SettlementPack = pack.settlementRecoveryBoundary3848;

export function manifest(net: Network, commit: string, id: string) {
  const rail = networks[net];
  const order = (mode: Mode) => ({
    operationId: 'op_' + id + '_' + mode, paymentIdentifier: 'pi_' + id + '_' + mode,
    scheme: mode === 'direct' ? 'x402-concordium' : 'exact', network: 'ccd:' + rail.genesis.slice(0, 32),
    asset: 'CCD', amountMicroCcd: rail.amount,
  });
  return {
    adapterVersion: 'agent-os-ccd-recovery/1', adapterCommit: commit,
    fixtureCommitSha: 'a9a258f1c92a550963843c040ba34adf6fe7ff6b', fixtureSha256: digest,
    fixtureRevision: source.fixtureRevision, runId: id, network: order('direct').network,
    profile: net === 'testnet' ? 'v4-testnet' : 'reduced-mainnet-1-CCD', genesis: rail.genesis,
    orders: { direct: order('direct'), sponsored: order('sponsored') },
    expectedOutcomes: source.expectedRows,
  };
}

type Plan = ReturnType<typeof manifest>;
export function original(plan: Plan, tx: Receipt) {
  const o = plan.orders[tx.mode];
  // The provider is local. Use synthetic identities in its response, even for the paid runs.
  const request = JSON.stringify({ ...o, service: 'qa-local-echo' });
  const bytes = JSON.stringify({ order: o.paymentIdentifier, result: 'QA delivery', requestSha256: sha(request) });
  const attempt = { ...o, payer: 'qa-buyer', budgetId: 'qa-' + plan.runId,
    merchantScope: 'qa-local-merchant', requestDigest: 'sha256:' + sha(request) };
  const paidId = 'tx:' + o.network + ':' + tx.hash + '#' + tx.eventIndex;
  return purchase(attempt, request, { network: o.network, operationId: o.operationId, asset: o.asset,
    outcome: 'confirmed', paidId }, bytes);
}
export type Original = ReturnType<typeof original>;

type Expected = ConcordiumPlan['expectedRows'][number];
type Reply = ReturnType<typeof unresolved>;
const faults: Record<string, string> = {
  'concordium-direct-lost-response': 'drop first delivery after persistence',
  'concordium-sponsored-lost-response': 'drop first delivery after persistence',
  'concordium-unresolved': 'withhold finality from merchant',
  'concordium-wrong-network': 'substitute foreign network label locally',
  'concordium-missing-artifact': 'remove local artifact',
  'concordium-foreign-caller': 'substitute sponsor caller locally',
  'concordium-restored-entitlement': 'remove then restore local entitlement',
};

// Loopback only. Each wire retry reads the same attempt. The route cannot submit a payment,
// dispatch a new job or authorize a refund. Never return the private body in a report.
async function loopback<T>(run: (send: (read: () => Reply, drop?: boolean) => Promise<Reply>) => Promise<T>) {
  const path = '/' + randomUUID();
  let handler: (() => Reply) | undefined;
  const server = createServer((req, res) => {
    if (req.url !== path || req.method !== 'GET' || !handler) { res.writeHead(404).end(); return; }
    const read = handler;
    handler = undefined;
    try {
      const r = read();
      res.writeHead(r.status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...r.headers });
      res.end(JSON.stringify(r.body));
    } catch { res.writeHead(500).end('{}'); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    return await run(async (read, drop) => {
      handler = read;
      const r = await fetch('http://127.0.0.1:' + addr.port + path, {
        redirect: 'error', signal: AbortSignal.timeout(5000),
      });
      if (drop) {
        await r.body?.cancel();
        return { status: r.status, headers: {}, body: {} };
      }
      const headers: Record<string, string> = {};
      for (const key of ['retry-after', 'x-retrieval-token']) if (r.headers.has(key)) headers[key] = r.headers.get(key)!;
      return { status: r.status, headers, body: await r.json() as Reply['body'] };
    });
  } finally { server.close(); server.closeAllConnections(); }
}

export function differences(expected: Expected['expected'], actual: Record<string, unknown>) {
  return Object.entries(expected).filter(([k, v]) => !isDeepStrictEqual(v, actual[k])).map(([k]) => k);
}

export async function exercise(plan: Plan, saved: Record<Mode, Original>) {
  return loopback(async send => {
    const results = [];
    for (const { id, sourceCase, expected } of plan.expectedOutcomes) {
      const mode = sourceCase.startsWith('ccd-direct/') ? 'direct' : 'sponsored';
      const discrepancies: string[] = [];
      const f = structuredClone(saved[mode]);
      const row = base.vectors.find(r => r.id === sourceCase.split('/')[1]);
      const control = sourceCase === 'ccd-sponsored-pending' || sourceCase === 'ccd-sponsor-as-caller';
      assert.ok((row || control) && faults[id]);
      const paid = f.lookup.paid;
      if (sourceCase === 'ccd-sponsor-as-caller') f.authenticatedCaller.payer = 'qa-sponsor';
      if (row?.id === 'boundary-3848-bound-replay') {
        // Discard the initial body at the client. Re-open the journal from persisted state for recovery.
        const first = new OfflineJournal(structuredClone(f), {});
        const discarded = await send(() => first.reconcile([paid]), true);
        if (discarded.status !== 200) discrepancies.push('initial-delivery');
      }
      const journal = new OfflineJournal(f, row ?? {});
      const other = 'ccd:' + (plan.genesis === networks.testnet.genesis ? networks.mainnet : networks.testnet)
        .genesis.slice(0, 32);
      const records = sourceCase === 'ccd-sponsored-pending' ? [] : row?.lookup.includes('otherPaid')
        ? [{ ...paid, network: other, paidId: paid.paidId!.replace(plan.network, other) }] : [paid];
      const statuses: number[] = [], byteDigests: string[] = [], entitlements: string[] = [];
      const effects = { extraCharges: 0, providerCalls: 0, refunds: 0, tokens: 0 };
      const check = (r: Reply) => {
        if ('retrievalToken' in r.body || 'x-retrieval-token' in r.headers) effects.tokens++;
        if ('charge' in r.body || r.status === 402) effects.extraCharges++;
        if ('refund' in r.body) effects.refunds++;
        if ('providerCall' in r.body) effects.providerCalls++;
        try { observe(f, r); } catch { discrepancies.push('wire-contract'); }
      };
      for (const step of row?.steps ?? ['lookup']) {
        if (step === 'restore') {
          assert.ok(journal.repairRequired && journal.paid.has(f.receipt.paidId));
          journal.entitlement = structuredClone(f.entitlement);
        }
        const read = () => step === 'stuck' || step === 'inFlight' ? unresolved(f.attempt, step === 'stuck')
          : journal.reconcile(records);
        const r = await send(read);
        const repeated = await send(read);
        check(r); check(repeated);
        if (!isDeepStrictEqual(r, repeated)) discrepancies.push('non-idempotent');
        statuses.push(r.status);
        entitlements.push(!journal.paid.size ? 'unresolved' : journal.repairRequired ? 'missing' :
          f.authenticatedCaller.payer !== f.attempt.payer ? 'foreign' : 'bound');
        if (r.status === 200 && typeof r.body.bytesUtf8 === 'string') byteDigests.push('sha256:' + sha(r.body.bytesUtf8));
      }
      const observed = { statuses, paidIdsCount: journal.paid.size, ...effects,
        originalBytesReplayed: byteDigests.length > 0 && byteDigests.every(d => d === f.receipt.responseDigest) };
      results.push({ id, sourceCase, mode, localFault: faults[id], entitlements, originalDigest: f.receipt.responseDigest,
        replayDigests: byteDigests, observed, discrepancies: [...new Set([...discrepancies, ...differences(expected, observed)])] });
    }
    return results;
  });
}
