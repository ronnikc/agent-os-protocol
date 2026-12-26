// SPDX-License-Identifier: Apache-2.0
// Executable reference model. The independent Fizzl run has a separate manifest.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

const read = (file: string) => readFileSync(new URL('../../spec/conformance/' + file, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const pack = JSON.parse(read('x402-delivery-recovery-4774-v5.json'));
const raw = read('x402-delivery-recovery-4774-vectors.json');
assert.equal(createHash('sha256').update(raw).digest('hex'), pack.base.sha256);
const pair = JSON.parse(raw).recoveryBindingAndConflict.vectors.find((v: {id: string}) => v.id === pack.base.credentialPair);
// Consume the two independently verified scheme identities in v4. Only the nonce differs.
const first = pair.stored, other = pair.recoveryRequest;
assert.deepEqual({ ...other.signedAuthorization, authorizationNonce: first.signedAuthorization.authorizationNonce },
  first.signedAuthorization);
assert.notEqual(first.credentialDigest, other.credentialDigest);
assert.equal(first.requestDigest, other.computedRequestDigest);
const id = 'pay_synthetic_4774_01';
const original = { id, terms: first.requestDigest, authorization: first.credentialDigest };
type Request = typeof original;
type Entry = Request & { state: 'busy' | 'unknown' | 'paid'; bytes?: string; until: number };
const conflict = 'payment_identifier_conflict';
const reply = (status: number, error: string, retry?: string) => ({
  status, body: JSON.stringify({ error }), retry,
});
const hidden = () => reply(404, 'recovery_not_found');
const result = (body: string) => ({ status: 200, body, retry: undefined });
type Reply = ReturnType<typeof reply>;

// One merchant and one authenticated buyer per case. The reservation is synchronous,
// before the first await. Keep the binding even if the response itself expires.
class Merchant {
  entries: Entry[] = [];
  clock = 0;
  effects = { attempts: 0, settlements: 0, executions: 0 };
  async purchase(r: Request, fault = '', gate?: Promise<void>): Promise<Reply | null> {
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(r.id)) return reply(400, 'payment_identifier_required');
    const found = this.entries.find(e => e.id === r.id);
    if (found) {
      if (found.terms !== r.terms) return reply(409, 'recovery_binding_mismatch');
      if (found.authorization !== r.authorization) return reply(409, conflict);
      if (found.state === 'busy') return reply(409, 'operation_in_flight', '3');
      if (found.state === 'unknown') return reply(503, 'payment_unresolved');
      if (!found.bytes || this.clock >= found.until) {
        return { status: 202, body: '{"reconciliationRequired":true}', retry: undefined };
      }
      return result(found.bytes);
    }
    if (this.entries.some(e => e.authorization === r.authorization)) return reply(402, 'already_used');
    const entry: Entry = { ...r, state: 'busy', until: this.clock + 10 };
    this.entries.push(entry);
    this.effects.attempts++;
    if (gate) await gate;
    if (fault === 'unknown') {
      entry.state = 'unknown';
      return null;
    }
    this.effects.settlements++;
    entry.state = 'paid';
    if (fault === 'interrupt') return null;
    entry.bytes = JSON.stringify({ answer: ++this.effects.executions, receipt: 'synthetic-paid-1' });
    return fault === 'drop' ? null : result(entry.bytes);
  }
  retrieve(caller: string, key: string) {
    const entry = this.entries.find(e => e.id === key);
    if (!entry || caller !== 'buyer') return hidden();
    if (entry.state !== 'paid' || !entry.bytes || this.clock >= entry.until) return reply(503, 'unavailable');
    return result(entry.bytes);
  }
}

async function checkPrivacy(merchant: Merchant) {
  const server = createServer((req, res) => {
    const r = merchant.retrieve(String(req.headers.caller), String(req.headers.identifier));
    res.sendDate = false;
    res.writeHead(r.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(r.body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const get = async (caller: string, identifier: string) => {
      const r = await fetch('http://127.0.0.1:' + addr.port, {
        headers: { caller, identifier }, redirect: 'error', signal: AbortSignal.timeout(5000),
      });
      return { status: r.status, headers: Object.fromEntries(r.headers), bytes: await r.text() };
    };
    const sponsor = await get('sponsor', id);
    const absent = await get('sponsor', 'pay_synthetic_4774_00');
    assert.deepEqual(sponsor, absent);
    assert.equal(sponsor.bytes, hidden().body);
    assert.equal(sponsor.headers['cache-control'], 'no-store');
    assert.ok(!('x-retrieval-token' in sponsor.headers) && !('retry-after' in sponsor.headers));
    assert.equal((await get('buyer', id)).bytes, merchant.entries[0].bytes);
    return [sponsor, absent].map(r => r.status + ' ' + JSON.parse(r.bytes).error);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

function classify(r: Reply | null) {
  if (!r) return 'lost';
  const body = JSON.parse(r.body);
  const retryable = r.status === 409 && body.error === 'operation_in_flight';
  assert.equal(r.retry, retryable ? '3' : undefined);
  if (r.status === 200) {
    assert.equal(r.body, '{"answer":1,"receipt":"synthetic-paid-1"}');
    return '200';
  }
  if (r.status === 202) {
    assert.deepEqual(body, { reconciliationRequired: true });
    return '202 reconciliationRequired';
  }
  if (r.status === 402) return '402';
  return r.status + ' ' + body.error;
}

assert.equal(pack.schema, 'agent-os-x402-delivery-recovery-4774/v5');
assert.equal(pack.cases.length, 11);
assert.equal(new Set(pack.cases.map((row: {id:string}) => row.id)).size, 11);
for (const row of pack.cases) {
  let m = new Merchant();
  const observed: string[] = [];
  // Counters survive the simulated merchant restart independently of its saved state.
  const effects = m.effects;
  const changed = { ...original, authorization: other.credentialDigest };
  for (const step of row.steps) {
    switch (step) {
      case 'expire': m.clock += 10; break;
      case 'restart': {
        const state = JSON.stringify({ entries: m.entries, clock: m.clock });
        m = Object.assign(new Merchant(), JSON.parse(state), { effects });
        break;
      }
      case 'concurrent': {
        let release!: () => void;
        const pending = m.purchase(original, '', new Promise<void>(resolve => { release = resolve; }));
        observed.push(classify(await m.purchase(original)), classify(await m.purchase(changed)));
        release();
        observed.push(classify(await pending));
        break;
      }
      case 'compareSponsorWithAbsent': observed.push(...await checkPrivacy(m)); break;
      case 'drop': case 'interrupt': case 'unknown': case 'original':
        observed.push(classify(await m.purchase(original, step))); break;
      case 'newAuthorization': observed.push(classify(await m.purchase(changed))); break;
      case 'otherId': observed.push(classify(await m.purchase({ ...original, id: id + '_next' }))); break;
      case 'missingId': case 'shortId':
        observed.push(classify(await m.purchase({ ...original, id: step === 'missingId' ? '' : 'short' }))); break;
      case 'changedTerms': observed.push(classify(await m.purchase({ ...original, terms: 'changed' }))); break;
      default: assert.fail('Unknown step ' + step);
    }
  }
  assert.deepEqual(observed, row.expected, row.id);
  assert.deepEqual(effects, { attempts: row.id === 'required-id' ? 0 : 1, settlements: row.settlements,
    executions: row.executions }, row.id);
  assert.deepEqual(m.entries.map(({ id, terms, authorization }) => ({ id, terms, authorization })),
    effects.attempts ? [original] : []);
  console.log(JSON.stringify({ id: row.id, observed, ...effects }));
}
console.log('PASS v5: 11 synthetic cases including loopback privacy. No independent results.');
