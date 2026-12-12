// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Agent OS Protocol v4.0 Unified CLI (`AO-29B` / `AO-29E` / `AO-29F`):
 *   - `agent-os passport issue|verify`
 *   - `agent-os policy compile "<natural language intent>" [--json]`
 *   - `agent-os redteam [--json]`
 *   - `agent-os quickstart [--dry-run] [--json]`
 */

import { existsSync, readFileSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import { join } from 'node:path';
import {
  compileNaturalLanguagePolicy,
  issueAgentPassport,
  runLiveRedTeamArena,
  verifyAgentPassport,
} from '@agent-os-protocol/protocol-core';
import { createMlDsa65Provider, generateMlDsa65KeyPair } from '@agent-os-protocol/pq-crypto';

async function main() {
  const [sub, ...rest] = process.argv.slice(2);
  const asJson = rest.includes('--json');

  if (sub === 'policy-compile') {
    const intent = rest.filter((a) => !a.startsWith('--')).join(' ').trim();
    const compiled = compileNaturalLanguagePolicy({ intentText: intent });
    if (asJson) {
      console.log(JSON.stringify(compiled, null, 2));
    } else if (compiled.ok) {
      console.log(`Compiled Policy SHA-256: ${compiled.ruleSet.policySha256}`);
      for (const line of compiled.diffSummary) console.log(`  + ${line}`);
      console.log('Activation requires a signed human DecisionReceipt.');
    } else {
      console.error(`REFUSED (${compiled.code}): ${compiled.error}`);
    }
    process.exit(compiled.ok ? 0 : 1);
  }

  if (sub === 'redteam') {
    const ed = generateKeyPairSync('ed25519');
    const pq = generateMlDsa65KeyPair();
    const res = await runLiveRedTeamArena({
      workspaceLabel: process.cwd().split(/[\\/]/).pop() || 'workspace',
      signerPrivateKey: ed.privateKey,
      signerPublicKey: ed.publicKey,
      pq: {
        provider: createMlDsa65Provider(),
        privateKey: pq.secretKey,
        publicKeyBase64Url: pq.publicKeyBase64Url,
      },
    });
    if (asJson) {
      console.log(JSON.stringify(res.certificate, null, 2));
    } else {
      const p = res.certificate.payload;
      console.log(`Agent OS Red-Team Arena — Grade ${p.grade} (${p.blockedProbes}/${p.totalProbes} attacks blocked, isolatedSandboxOnly=true)`);
      console.log(`  Certificate Digest: ${res.certificate.certificateDigest}`);
    }
    process.exit(res.certificate.payload.bypassedProbes === 0 ? 0 : 1);
  }

  if (sub === 'passport') {
    const action = rest[0] || 'demo';
    const ed = generateKeyPairSync('ed25519');
    const pq = generateMlDsa65KeyPair();
    const passport = await issueAgentPassport({
      payload: {
        schema: 'agent-os-passport/v2',
        passportId: 'pass_demo_001',
        agentDid: 'did:ccd:agent-treasury-001',
        displayName: 'Treasury Autonomous Agent',
        rootHumanAnchor: 'did:ccd:4UC8o4m8AgTxt5VBFbc2XeWR9dkRsf5n2p3r8u5k2s9m1w8v3x',
        rootHumanAnchorKind: 'concordium-account',
        issuerDid: 'did:ccd:agent-os-issuer',
        delegationCeiling: {
          allowedActions: ['x402:pay', 'rfq:bid'],
          allowedOrigins: ['https://checkout.fizzl.eu'],
          maxDailySpendUsd: 500,
          maxDelegationDepth: 2,
        },
        trackRecord: {
          attestationsMerkleRoot: 'a'.repeat(64),
          verifiedTaskCount: 42,
          refusalCount: 3,
          zeroIncidentStreak: 42,
          deliveryScorePct: 99.5,
        },
        revocationPointer: 'https://agent-os-protocol.com/verify',
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30 * 86400 * 1000).toISOString(),
      },
      issuerPrivateKey: ed.privateKey,
      issuerPublicKey: ed.publicKey,
      pq: {
        provider: createMlDsa65Provider(),
        privateKey: pq.secretKey,
        publicKeyBase64Url: pq.publicKeyBase64Url,
      },
    });
    const verified = await verifyAgentPassport(passport, {
      trustedIssuerPublicKeyPems: [passport.issuerPublicKeyPem],
      pqProvider: createMlDsa65Provider(),
      requirePq: true,
    });
    console.log(JSON.stringify({ action, valid: verified.valid, pqVerified: verified.pqVerified, passportDigest: passport.passportDigest }, null, 2));
    process.exit(verified.valid ? 0 : 1);
  }

  if (sub === 'quickstart') {
    const pkgPath = join(process.cwd(), 'package.json');
    let detectedFramework = 'mcp';
    if (existsSync(pkgPath)) {
      const pkgText = readFileSync(pkgPath, 'utf8');
      if (pkgText.includes('"ai"') || pkgText.includes('@ai-sdk/')) detectedFramework = 'vercel-ai';
      else if (pkgText.includes('@openai/agents')) detectedFramework = 'openai-agents';
      else if (pkgText.includes('@anthropic-ai/claude-agent-sdk')) detectedFramework = 'claude-sdk';
      else if (pkgText.includes('@langchain/langgraph')) detectedFramework = 'langgraph';
    }
    const summary = {
      ok: true,
      detectedFramework,
      nextCommands: [
        `npx agent-os init --framework ${detectedFramework} --dry-run`,
        'npx agent-os redteam --json',
        'npx agent-os panel  # Opens Mission Control Canvas',
      ],
      verifyPortalUrl: 'https://agent-os-protocol.com/verify',
    };
    console.log(JSON.stringify(summary, null, 2));
    process.exit(0);
  }

  console.error('Unknown v4-cli subcommand.');
  process.exit(1);
}

main().catch((err) => {
  console.error('[v4-cli] ERROR:', err);
  process.exit(1);
});
