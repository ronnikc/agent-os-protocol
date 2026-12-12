// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * AO-31B Verification Gate — AG-UI SSE Protocol, Governed Generative UI XSS Guards,
 * and Expanded BYOA Framework Harnesses (Mastra, LlamaIndex, Microsoft Agent, AWS Strands).
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  AGUI_ENDPOINT_URL_UNSAFE_CODE,
  AGUI_RECEIPT_REQUIRED_CODE,
  AgUiGovernedClient,
  AgentOsGovernanceBridge,
  GENUI_UNSAFE_PAYLOAD_REJECTED_CODE,
  GovernedAgUiServer,
  validateAgUiRemoteUrl,
  validateGovernedGenUiPayload,
  wrapLlamaIndexTool,
  wrapMastraTool,
  wrapMicrosoftAgentTool,
  wrapStrandsTool,
} from '@agent-os-protocol/governance-bridge';
import {
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
} from '@agent-os-protocol/protocol-core';

async function main() {
  console.log('\n=== AO-31B: AG-UI Protocol, Generative UI & Expanded BYOA Harnesses Gate ===');

  // 1. SSRF URL guard & Generative UI XSS rejection
  const badUrl = validateAgUiRemoteUrl('https://169.254.169.254/ag-ui');
  assert.equal(badUrl.ok, false);
  assert.equal(badUrl.code, AGUI_ENDPOINT_URL_UNSAFE_CODE);

  const xssCard = validateGovernedGenUiPayload({
    component: 'ag_ui_metric_strip',
    title: '<script>alert(1)</script>',
    props: { value: 42 },
  });
  assert.equal(xssCard.ok, false);
  assert.equal(xssCard.code, GENUI_UNSAFE_PAYLOAD_REJECTED_CODE);

  // 2. Live AG-UI SSE server: unsigned mutation -> ag_ui_approval_card + AGUI_RECEIPT_REQUIRED, signed -> RUN_FINISHED
  const op = generateKeyPairSync('ed25519');
  const opPubPem = op.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const bridge = new AgentOsGovernanceBridge({
    organizationId: 'org-31b',
    lobbyId: 'lobby-31b',
    agentId: 'agent-31b',
    trustedPublicKeys: [opPubPem],
  });

  const server = new GovernedAgUiServer({
    bridge,
    agentName: 'AG-UI Verification Agent',
    tools: [
      {
        name: 'deploy_service',
        description: 'Deploy microservice',
        mutating: true,
        execute: (args) => ({ deployed: true, args }),
      },
    ],
  });

  const { url } = await server.listen();
  try {
    const client = new AgUiGovernedClient({ allowLoopbackHttp: true });

    const refused = await client.run(url, {
      prompt: 'Deploy billing',
      toolCall: { name: 'deploy_service', args: { service: 'billing', version: '4.2.0' } },
    });
    assert.ok(refused.some((e) => e.type === 'CUSTOM' && e.name === 'governed_gen_ui'));
    const errEv = refused.find((e) => e.type === 'RUN_ERROR');
    assert.equal(errEv?.code, AGUI_RECEIPT_REQUIRED_CODE);

    const termsDigest = computeRequestTermsDigest({
      title: 'AG-UI tool deploy_service',
      category: 'ag_ui_tool',
      terms: { tool: 'deploy_service', args: { service: 'billing', version: '4.2.0' } },
    });
    const receipt = signDecisionReceiptEd25519(
      {
        version: 1,
        request_id: 'req-agui-31b',
        decision: 'approved',
        decided_at: new Date().toISOString(),
        terms_digest: termsDigest,
        actor_id: 'did:ccd:mainnet:operator-31b',
        workspace: 'ws-31b',
      },
      { signerId: 'did:ccd:mainnet:operator-31b', privateKey: op.privateKey, publicKey: op.publicKey },
    );

    const okEvents = await client.run(url, {
      prompt: 'Deploy billing',
      toolCall: { name: 'deploy_service', args: { service: 'billing', version: '4.2.0' } },
      decisionReceipt: receipt,
      genUiCard: { component: 'ag_ui_metric_strip', title: 'Deploy Metrics', props: { p95Ms: 1.2 } },
    });
    assert.equal(okEvents[0]?.type, 'RUN_STARTED');
    assert.equal(okEvents[okEvents.length - 1]?.type, 'RUN_FINISHED');
  } finally {
    await server.close();
  }

  // 3. Expanded BYOA Harnesses (Mastra, LlamaIndex, Microsoft Agent, AWS Strands) fail closed without receipt
  const wrappers = [
    wrapMastraTool(bridge, { id: 'write_doc', description: 'Write doc', execute: (a) => a }),
    wrapLlamaIndexTool(bridge, { id: 'index_write', description: 'Write index', execute: (a) => a }),
    wrapMicrosoftAgentTool(bridge, { id: 'run_action', description: 'Run action', execute: (a) => a }),
    wrapStrandsTool(bridge, { id: 'invoke_lambda', description: 'Invoke Lambda', execute: (a) => a }),
  ];
  for (const w of wrappers) {
    const res = await w.execute({ target: 'prod' });
    assert.equal(res.ok, false, `BYOA wrapper ${w.framework} must fail closed without DecisionReceipt`);
  }

  console.log('  [PASS] AG-UI SSE stream, Governed Generative UI approval card, XSS guard & 4 new BYOA harnesses verified');
}

main().catch((err) => {
  console.error('[verify-ag-ui-and-byoa] FAILED:', err);
  process.exit(1);
});
