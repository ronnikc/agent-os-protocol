// SPDX-License-Identifier: Apache-2.0
// Local-only interoperability checks for #4767 (19e9bde). Build the checkout first.
// node agent-os/scripts/verify-x402-4767-upstream.mjs
import { strict as assert } from 'node:assert';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import {
  buildConcordiumBuyerProofStatements as build,
  verifyConcordiumBuyerProofStatementsCoverFacts as covers,
  fetchBuyerProofRequestChallenge, CONCORDIUM_MAINNET_GENESIS_CAIP2 as network,
  isValidRfc3339DateTime,
} from '../../packages/concordium-commerce/dist/x402-buyer-requirements.js';
import { inspectX402Endpoint } from '../../packages/concordium-commerce/dist/x402-preflight.js';

const failures = [];
let passed = 0;
async function check(label, test) {
  try { await test(); passed++; }
  catch (e) { failures.push(label + ' | ' + e.message); }
}

const dates = [
  // UTC payment date, first permitted upper, last permitted upper, one day too old.
  ['2026-12-18', '20081118', '20081219', '20081117'],
  ['2028-02-28', '20100129', '20100229', '20100128'],
  ['2028-02-29', '20100130', '20100301', '20100129'],
  ['2028-03-01', '20100131', '20100302', '20100130'],
  ['2026-02-28', '20080129', '20080301', '20080128'],
  ['2026-03-01', '20080130', '20080302', '20080129'],
  ['2028-03-30', '20100229', '20100331', '20100228'],
];
for (const [day, min, max, stale] of dates) {
  const ref = new Date(day + 'T23:59:59Z');
  const checkBound = upper => covers([
    {type: 'AttributeInRange', attributeTag: 'dob', lower: '18000101', upper},
  ], ['adult'], ref).ok;
  await check(day + ' builder', () => {
    const stmt = build(['adult'], ref)[0];
    assert.equal(stmt.lower, '18000101');
    assert.equal(stmt.upper, max);
  });
  await check(day + ' minimum', () => assert.equal(checkBound(min), true));
  await check(day + ' maximum', () => assert.equal(checkBound(max), true));
  await check(day + ' stale', () => assert.equal(checkBound(stale), false));
}
await check('UTC day before adding a day', () => {
  const ref = new Date('2026-12-19T01:00:00+07:00');
  assert.equal(build(['adult'], ref)[0].upper, '20081219');
});
await check('real calendar still required on expiry', () => {
  assert.equal(isValidRfc3339DateTime('2010-02-29T00:00:00Z'), false);
});
await check('upper is exclusive on leap day', () => {
  const b = build(['adult'], new Date('2028-02-29T00:00:00Z'))[0];
  assert.ok('20100228' < b.upper && '20100301' >= b.upper);
});
for (const fact of ['outside-embargo','eu-nationality','eu-residence']) {
  for (const style of ['canonical','lowercase','space']) {
    const ref = new Date('2026-12-18T00:00:00Z');
    const stmts = build([fact],ref).map(s => ({...s,set:[...s.set].reverse()}));
    for (const stmt of stmts) {
      if (style === 'lowercase') stmt.set[0] = stmt.set[0].toLowerCase();
      if (style === 'space') stmt.set[0] += ' ';
    }
    await check(fact+' '+style, () => assert.equal(covers(stmts,[fact],ref).ok,style === 'canonical'));
  }
}

// Quotes, addresses and response bodies are synthetic. No verifier, wallet or settlement is involved.
const base = {
  network, scheme:'exact', asset:'CCD', amount:'1000000', maxTimeoutSeconds:120,
  payTo:'31iyK22Ee9YLhPcXZ5WybGXooRhPfC2QNKakzScQXUhM6ssMsX',
  extra:{feePayer:'32cFzhaKaUVwZM9Z6xXCmCFnQ3uzywAmCNoKQAYiihD6Jk6Mtf'},
};
const accepts = [base, {...base,amount:'2000000'}];
const ext = {'buyer-requirements':{info:{facts:['outside-embargo'],
  accepted:[{proof:'concordium-buyer-proof',version:1,binding:'payer-account',verifier:'seller'}]}}};
let origin;
const seen = [];
const server = createServer(async (req, res) => {
  if (req.url === '/challenge') {
    let raw = '';
    for await (const chunk of req) raw += chunk.toString();
    const method = req.method;
    const contentType = req.headers['content-type'] || '';
    let body;
    try { body = JSON.parse(raw); } catch { /* asserted below */ }
    seen.push({method,contentType,body});
    if (method !== 'POST') return res.writeHead(405).end();
    if (!/^application\/json(?:;|$)/i.test(contentType)) return res.writeHead(415).end();
    if (!isDeepStrictEqual(body,accepts[1])) return res.writeHead(422).end();
    res.writeHead(200, {'content-type':'application/json'});
    return res.end(JSON.stringify({value:'2a'.repeat(32), expiresAt:new Date(Date.now()+45000).toISOString()}));
  }
  const q = {x402Version:2,resource:{url:origin+req.url},accepts};
  if (req.url !== '/ordinary') {
    q.error = req.url === '/invalid' ? 'buyer_proof_invalid' : 'buyer_proof_required';
    if (req.url !== '/missing-extension') q.extensions = ext;
  }
  res.writeHead(402, {'payment-required':Buffer.from(JSON.stringify(q)).toString('base64')});
  res.end();
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
origin = 'http://127.0.0.1:'+server.address().port;
try {
  // selectedPaymentRequirements is the proposed API spelling. Adapt here if a different name is chosen.
  for (const verifier of ['seller','facilitator']) {
    await check('multi-entry request '+verifier,async () => {
      const previous = seen.length;
      const result = await fetchBuyerProofRequestChallenge(origin+'/challenge',{
        verifier,resourceUrl:origin+'/resource',allowLoopbackHttp:true,
        selectedPaymentRequirements:accepts[1],
      });
      assert.equal(seen.length,previous+1);
      assert.equal(seen.at(-1).method,'POST','expected POST, got '+seen.at(-1).method+' (HTTP '+result.httpStatus+')');
      assert.deepEqual(seen.at(-1).body,accepts[1]);
      assert.equal(result.ok,true);
    });
  }
  for (const route of ['ordinary','required','invalid','missing-extension']) {
    await check('preflight '+route,async () => {
      const p = await inspectX402Endpoint(origin+'/'+route,{allowLoopbackHttp:true});
      assert.equal(p.httpStatus,402);
      assert.ok(p.quotes.some(q=>q.valid),'positive quote precondition');
      assert.equal(p.safeToPay,route==='ordinary','unexpected safeToPay='+p.safeToPay);
      if (route==='required') assert.equal(p.buyerProofAction,'attach_proof');
      if (route==='invalid') assert.equal(p.buyerProofAction,'do_not_resubmit_invalid_proof');
      if (route==='missing-extension') assert.ok(p.issues.length>0);
    });
  }
} finally {
  server.close();
  server.closeAllConnections();
}
for(const failure of failures) console.error('FAIL',failure);
console.log('Upstream review checks:',passed,'passed,',failures.length,'failed');
if(failures.length) process.exitCode=1;
