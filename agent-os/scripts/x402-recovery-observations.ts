// SPDX-License-Identifier: Apache-2.0
// Test adapters for x402#4774. All inputs are synthetic, local and non-broadcast.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { DatabaseSync } from 'node:sqlite';

const buckets = ['delivered', 'refunded', 'pending', 'unknown'] as const;
export type Bucket = typeof buckets[number];
export type Outcomes = Record<Bucket, string[]>;
export type WireVector = {
  id: string;
  executionStatus?: 'executable-all' | 'executable-ts' | 'proposed-normative';
  framing: 'content-length' | 'chunked';
  bodyBytes: number;
  expected: { status: number; code: string; disposition: 'refused'; chargeDelta: number; rowDelta: number };
};

export type PartitionVector = {
  id: string;
  executionStatus?: 'executable-all' | 'executable-ts' | 'proposed-normative';
  paid: string[];
  outcomes: Outcomes;
  expected: string;
};

export type ObservationPack = {
  paidId: string;
  cutoff: string;
  wireRefusal: WireVector[];
  partitions: PartitionVector[];
};

// The paid list must come from an independent settlement source. Check multiplicity
// BEFORE converting outcome rows to sets. Never backfill missing rows as unknown.
export function partitionError(paid: string[], outcomes: Outcomes): string {
  assert.deepEqual(Object.keys(outcomes).sort(), [...buckets].sort());
  assert.ok(paid.every((id) => typeof id === 'string' && id.trim() !== ''), 'Invalid paid ID');
  const payments = new Set(paid);
  if (payments.size !== paid.length) return 'duplicate-paid';
  for (const id of paid) {
    if (/#\d+$/.test(id) && payments.has(id.replace(/#\d+$/, '#tx'))) return 'mixed-evidence';
  }
  const seen = new Map<string, Bucket>();
  for (const bucket of buckets) {
    assert.ok(Array.isArray(outcomes[bucket]));
    for (const id of outcomes[bucket]) {
      if (!payments.has(id)) return 'unpaid';
      if (seen.has(id)) return seen.get(id) === bucket ? 'duplicate-row' : 'overlap';
      seen.set(id, bucket);
    }
  }
  return seen.size === payments.size ? 'ok' : 'missing';
}

export function reportPartition(id: string, paid: string[], outcomes: Outcomes): void {
  const result = partitionError(paid, outcomes);
  assert.equal(result, 'ok', JSON.stringify({ id, result, paid, outcomes }));
  console.log(JSON.stringify({ id, paid, outcomes, partition: result }));
}

export function verifyPartitionVectors(pack: ObservationPack): void {
  const expected = new Set(['ok', 'overlap', 'duplicate-row', 'duplicate-paid', 'missing', 'unpaid', 'mixed-evidence']);
  const ids = new Set<string>();
  for (const v of pack.partitions) {
    assert.ok(!ids.has(v.id), v.id);
    ids.add(v.id);
    const observed = partitionError(v.paid, v.outcomes);
    assert.equal(observed, v.expected, v.id);
    expected.delete(observed);
    console.log(JSON.stringify({ id: v.id, observed, expected: v.expected }));
  }
  assert.equal(expected.size, 0, 'Missing partition controls: ' + [...expected].join(', '));
}

interface MarketRows {
  usedPaymentKeys: string[];
  receipts: unknown[];
  fulfilledOrders: Record<string, { txHash: string; txEventIndex?: number; receipt: { network: string } }>;
  pendingDeliveries: Record<string, { txHash: string; txEventIndex?: number; network: string }>;
}

function marketRows(path: string): MarketRows {
  return JSON.parse(readFileSync(path, 'utf8')) as MarketRows;
}

// Adapter for this fixture's single-transfer evidence. Do not count pid: or id:
// replay aliases as additional payments. Aggregate evidence needs its own #tx adapter.
export function checkMarket(id: string, path: string, settled: string[]): void {
  const rows = marketRows(path);
  const paid = rows.usedPaymentKeys.filter((key) => key.startsWith('tx:'));
  assert.deepEqual([...paid].sort(), [...settled].sort(), id + ': settlement inventory changed');
  reportPartition(id, paid, {
    delivered: Object.values(rows.fulfilledOrders).map((r) => `tx:${r.receipt.network}:${r.txHash}#${r.txEventIndex ?? 0}`),
    pending: Object.values(rows.pendingDeliveries).map((r) => `tx:${r.network}:${r.txHash}#${r.txEventIndex ?? 0}`),
    refunded: [],
    unknown: [],
  });
}

// Decode only the local server's HTTP/1.1 response formats. A truncated chunk,
// invalid JSON, timeout or reset fails the test even if the server logged 413.
export function decodeReply(wire: Buffer): { status: number; body: Record<string, unknown> } {
  const end = wire.indexOf('\r\n\r\n');
  assert.ok(end > 0, 'incomplete HTTP headers');
  const header = wire.subarray(0, end).toString('latin1');
  const status = /^HTTP\/1\.1 (\d{3}) /.exec(header);
  assert.ok(status, 'missing HTTP status');
  assert.match(header, /^content-type:\s*application\/json\b/im);
  let data = wire.subarray(end + 4);
  if (/^transfer-encoding:[ \t]*chunked[ \t]*$/im.test(header)) {
    const parts: Buffer[] = [];
    for (;;) {
      const pos = data.indexOf('\r\n');
      assert.ok(pos > 0, 'missing chunk length');
      const hex = data.subarray(0, pos).toString('latin1');
      assert.match(hex, /^[a-f0-9]+$/i);
      const size = parseInt(hex, 16);
      data = data.subarray(pos + 2);
      assert.ok(data.length >= size + 2 && data[size] === 13 && data[size + 1] === 10, 'truncated chunk');
      if (size === 0) {
        assert.equal(data.length, 2, 'unexpected trailing response bytes');
        break;
      }
      parts.push(data.subarray(0, size));
      data = data.subarray(size + 2);
    }
    data = Buffer.concat(parts);
  } else {
    const length = /^content-length:[ \t]*(\d+)[ \t]*$/im.exec(header);
    assert.ok(length, 'missing response framing');
    assert.equal(data.length, Number(length[1]), 'incomplete response body');
  }
  const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
  assert.ok(body && typeof body === 'object' && !Array.isArray(body));
  return { status: Number(status[1]), body };
}

function wirePost(port: number, v: WireVector, paymentHeader: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const reply: Buffer[] = [];
    socket.setTimeout(8000, () => socket.destroy(new Error('wire timeout')));
    socket.once('error', reject);
    socket.on('data', (b: Buffer) => reply.push(b));
    socket.once('end', () => resolve(Buffer.concat(reply)));
    socket.once('close', () => reject(new Error('socket closed without complete response')));
    socket.once('connect', () => {
      const data = Buffer.from('{}'.padEnd(v.bodyBytes));
      const chunked = v.framing === 'chunked';
      socket.write([
        'POST /x402/services/vec-4774-service/invoke HTTP/1.1',
        'Host: 127.0.0.1:' + port,
        'Content-Type: application/json',
        'Payment-Signature: ' + paymentHeader,
        'Connection: close',
        chunked ? 'Transfer-Encoding: chunked' : 'Content-Length: ' + data.length,
        '', '',
      ].join('\r\n'));
      if (!chunked) {
        socket.write(data);
        return;
      }
      for (let pos = 0; pos < data.length; pos += 16384) {
        const chunk = data.subarray(pos, pos + 16384);
        socket.write(chunk.length.toString(16) + '\r\n');
        socket.write(chunk);
        socket.write('\r\n');
      }
      socket.write('0\r\n\r\n');
    });
  });
}

export async function verifyWireRefusal(
  pack: ObservationPack,
  port: number,
  paymentHeader: string,
  marketPath: string,
  orderPath: string,
  settled: string[],
  calls: () => { verifier: number; provider: number; admissions: number },
): Promise<Record<string, { status: number; code: string; disposition: 'refused'; chargeDelta: number; rowDelta: number }>> {
  assert.deepEqual(pack.wireRefusal.map((v) => v.framing).sort(), ['chunked', 'content-length']);
  const db = new DatabaseSync(orderPath, { readOnly: true });
  const snapshot = () => ({
    market: marketRows(marketPath),
    orders: db.prepare('SELECT * FROM orders ORDER BY order_id').all(),
    idempotency: db.prepare('SELECT * FROM idempotency_index ORDER BY idem_key').all(),
    calls: calls(),
  });
  const paidCount = (state: ReturnType<typeof snapshot>) =>
    state.market.usedPaymentKeys.filter((key) => key.startsWith('tx:')).length;
  const rowCount = (state: ReturnType<typeof snapshot>) =>
    state.orders.length + state.idempotency.length + state.market.receipts.length +
    Object.keys(state.market.fulfilledOrders).length + Object.keys(state.market.pendingDeliveries).length;
  const results: Record<string, { status: number; code: string; disposition: 'refused'; chargeDelta: number; rowDelta: number }> = {};
  try {
    for (const v of pack.wireRefusal) {
      assert.equal(v.bodyBytes, 1048577, 'one byte above the existing invocation limit');
      const before = snapshot();
      let response: ReturnType<typeof decodeReply>;
      let after: ReturnType<typeof snapshot>;
      try {
        response = decodeReply(await wirePost(port, v, paymentHeader));
      } catch (cause) {
        throw new Error(v.id + ': client disposition unknown, no complete JSON refusal', { cause });
      } finally {
        after = snapshot();
        assert.deepEqual(after, before, v.id + ': refusal mutated durable state or called a downstream dependency');
        checkMarket(v.id, marketPath, settled);
      }
      assert.equal(response.body.ok, false);
      const observed = {
        status: response.status,
        code: String(response.body.code ?? ''),
        disposition: 'refused' as const,
        chargeDelta: paidCount(after) - paidCount(before),
        rowDelta: rowCount(after) - rowCount(before),
      };
      assert.deepEqual(observed, v.expected, v.id);
      results[v.id] = observed;
      console.log(JSON.stringify({ id: v.id, ...observed }));
    }
  } finally {
    db.close();
  }
  return results;
}
