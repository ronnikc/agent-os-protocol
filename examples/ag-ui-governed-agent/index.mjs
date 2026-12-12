#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
// Runnable AG-UI Protocol + Governed Generative UI Starter Kit (Phase 31 / AO-31B)

import { generateKeyPairSync } from 'node:crypto';
import {
  AgUiGovernedClient,
  AgentOsGovernanceBridge,
  GovernedAgUiServer,
} from '@agent-os-protocol/governance-bridge';
import {
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
} from '@agent-os-protocol/protocol-core';

async function main() {
  const op = generateKeyPairSync('ed25519');
  const opPubPem = op.publicKey.export({ type: 'spki', format: 'pem' }).toString();

  const bridge = new AgentOsGovernanceBridge({
    organizationId: 'org-agui-demo',
    lobbyId: 'lobby-agui-demo',
    agentId: 'agui-agent-01',
    trustedPublicKeys: [opPubPem],
  });

  const server = new GovernedAgUiServer({
    bridge,
    agentName: 'Agent OS Governed AG-UI Coworker',
    tools: [
      {
        name: 'send_wire_transfer',
        description: 'Send regulated payment after human receipt approval',
        mutating: true,
        execute: (args, { receiptDigest }) => ({ settled: true, args, receiptDigest }),
      },
    ],
  });

  const { url } = await server.listen();
  try {
    const client = new AgUiGovernedClient({ allowLoopbackHttp: true });

    // 1. Unsigned mutating tool emits an interactive ag_ui_approval_card + RUN_ERROR (AGUI_RECEIPT_REQUIRED)
    const refusedEvents = await client.run(url, {
      prompt: 'Pay invoice #1042',
      toolCall: { name: 'send_wire_transfer', args: { invoiceId: 'INV-1042', amountEur: 250 } },
    });
    const approvalCard = refusedEvents.find((e) => e.type === 'CUSTOM' && e.name === 'governed_gen_ui');
    console.log('1. Unsigned AG-UI call returned approval card:', approvalCard?.value);

    // 2. Operator signs exact termsDigest non-custodially and retries
    const termsDigest = computeRequestTermsDigest({
      title: 'AG-UI tool send_wire_transfer',
      category: 'ag_ui_tool',
      terms: { tool: 'send_wire_transfer', args: { invoiceId: 'INV-1042', amountEur: 250 } },
    });
    const receipt = signDecisionReceiptEd25519(
      {
        version: 1,
        request_id: 'req-agui-01',
        decision: 'approved',
        decided_at: new Date().toISOString(),
        terms_digest: termsDigest,
        actor_id: 'did:ccd:mainnet:operator',
        workspace: 'agui-demo',
      },
      { signerId: 'did:ccd:mainnet:operator', privateKey: op.privateKey, publicKey: op.publicKey },
    );

    const okEvents = await client.run(url, {
      prompt: 'Pay invoice #1042',
      toolCall: { name: 'send_wire_transfer', args: { invoiceId: 'INV-1042', amountEur: 250 } },
      decisionReceipt: receipt,
    });
    console.log('2. Signed AG-UI call completed:', okEvents.map((e) => e.type));
  } finally {
    await server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
