#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
// Runnable Swarm Mission Control Runtime Demo (Phase 30 / AO-30B)

import { generateKeyPairSync } from 'node:crypto';
import { SwarmSessionRuntime, verifySwarmRunBundle } from '@agent-os-protocol/protocol-core';

async function main() {
  const signer = generateKeyPairSync('ed25519');
  const rt = new SwarmSessionRuntime({
    sessionId: 'demo-mission-control-01',
    goal: 'Design, implement, and security-audit a governed payment endpoint',
    rootHumanDid: 'did:ccd:mainnet:operator-demo',
    rootAllowedActions: ['repo.read', 'repo.write', 'audit.verify'],
    totalBudgetUsd: 4.0,
    signer: { id: 'demo-operator', privateKey: signer.privateKey, publicKey: signer.publicKey },
    nodes: [
      { nodeId: 'architect', agentSlug: 'planning', taskPrompt: 'Design schema', dependsOn: [], allowedActions: ['repo.read'], maxSpendUsd: 0.5 },
      { nodeId: 'backend', agentSlug: 'backend', taskPrompt: 'Implement API', dependsOn: ['architect'], allowedActions: ['repo.read', 'repo.write'], maxSpendUsd: 1.5 },
      { nodeId: 'security', agentSlug: 'security', taskPrompt: 'Audit endpoint', dependsOn: ['backend'], allowedActions: ['repo.read', 'audit.verify'], maxSpendUsd: 1.0 },
    ],
  });

  rt.onEvent((ev) => console.log(`[SSE #${ev.seq}] ${ev.type} ${ev.nodeId ?? ''}`));

  await rt.run(async ({ node }) => ({
    summary: `Executed ${node.agentSlug}: ${node.taskPrompt}`,
    actualSpendUsd: 0.15,
    toolCalls: [`${node.agentSlug}.run`],
    fileDiffDigests: [`sha256:${node.nodeId}`],
    passed: true,
  }));

  const bundle = rt.exportRunBundle();
  const verified = verifySwarmRunBundle(bundle);
  console.log('\nSigned SwarmRunBundle Verification:', verified);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
