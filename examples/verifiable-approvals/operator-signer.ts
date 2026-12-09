#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Reference Loopback Operator Signer Daemon (`examples/verifiable-approvals/operator-signer.ts`).
 *
 * Receives pre-commit `request.decide` payloads from Agent OS Panel / Lobby Server,
 * checks operator policy (optional `REQUIRE_REFUNDABLE=1`), signs `receipt_payload`
 * with an operator-owned Ed25519 key, and returns `{ allow: true, decision_receipt }`.
 */

import { createServer } from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { signDecisionReceiptEd25519, type DecisionReceiptPayload } from '@agent-os-protocol/protocol-core';

const port = Number(process.env.SIGNER_PORT) || 4999;
const token = (process.env.AGENT_OS_DECISION_HOOK_TOKEN ?? '').trim();
const requireRefundable = process.env.REQUIRE_REFUNDABLE === '1';
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

const server = createServer((req, res) => {
  if (req.method !== 'POST' || req.url !== '/sign-decision') {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
    return;
  }
  if (token && req.headers.authorization !== `Bearer ${token}`) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unauthorized' }));
    return;
  }

  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      decision?: string;
      terms?: Record<string, unknown>;
      receipt_payload: DecisionReceiptPayload;
    };

    if (requireRefundable && body.decision === 'approved' && body.terms?.refundable === false) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        allow: false,
        status: 403,
        reason: 'Operator policy rejects non-refundable terms.',
      }));
      return;
    }

    const receipt = signDecisionReceiptEd25519(body.receipt_payload, {
      privateKey,
      publicKey,
      signerId: 'operator:local-reference-signer',
    });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ allow: true, decision_receipt: receipt }));
  });
});

server.listen(port, '127.0.0.1', () => {
  console.log(`Operator Decision Signer listening on http://127.0.0.1:${port}/sign-decision`);
  console.log(`Public key (SPKI PEM):\n${publicKeyPem}`);
});
