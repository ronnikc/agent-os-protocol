// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 23 Integrated End-to-End Verification Gate (`AO-23F`):
 * Proves all Phase 23 layers working together deterministically offline:
 *   1. WAG Issuer -> RFC 8414 discovery -> Keyless MCP Client -> McpGovernanceProxy
 *      (workload attribution + WAG_CANNOT_REPLACE_HUMAN_RECEIPT -> Ed25519 DecisionReceipt).
 *   2. Deterministic 6-stage Multi-Pass Security Code Audit (`agent-os audit code`) +
 *      Falsifier hallucination rejection + Primitive Chaining + Auditor Portal WebCrypto verify.
 *   3. Empirical Security Recall Benchmark (100% recall, 0 FP) + `SECURITY_RECALL_REGRESSION_BLOCKED`
 *      + Governed Invariant Patch Verifier (`PATCH_WEAKENS_SECURITY_GATE` + red->green + receipt).
 *   4. Open Protocol v1.1 Additive Conformance (6/6 vectors) + v1.0 backward compatibility +
 *      SSRF-guarded `fetchDeliveryProofFromFeed` hook.
 *   5. Panel Control Plane `/api/ops/{wag-identities,code-audit/latest,payonce/*}` wiring,
 *      root `THREAT_MODEL.md`, and 97th bundled v1.1.0 skill presence.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  WAG_ERROR_CODES,
  buildDecisionReceiptPayload,
  runSecurityCodeAudit,
  signDecisionReceiptEd25519,
  verifyCodeAuditReport,
} from '@agent-os-protocol/protocol-core';
import {
  AgentOsGovernanceBridge,
  AgentOsWagIssuerService,
  InMemoryMcpUpstream,
  McpGovernanceProxy,
  WagKeylessMcpClient,
  WagTokenEndpointService,
} from '@agent-os-protocol/governance-bridge';
import {
  PATCH_WEAKENS_SECURITY_GATE_CODE,
  SECURITY_RECALL_REGRESSION_BLOCKED_CODE,
  compareSecuritySkillAblation,
  runSecurityRecallBenchmark,
  verifyInvariantPatchProposal,
} from '@agent-os/loop';
import { fetchDeliveryProofFromFeed } from '@agent-os-protocol/concordium-commerce';
import {
  runProtocolConformanceSuite,
  runProtocolV11AdditiveSuite,
} from '../../packages/conformance/src/index.js';
import { verifyAnyAuditArtifactWebCrypto } from '../../apps/auditor-portal/verifier.mjs';

async function main(): Promise<void> {
  console.log('\n=== Phase 23 Integrated End-to-End Verification Gate (v3.3.0) ===');
  let passed = 0;

  const step = async (label: string, fn: () => Promise<string>): Promise<void> => {
    const detail = await fn();
    passed += 1;
    console.log(`  [PASS] ${passed}. ${label} — ${detail}`);
  };

  // 1. WAG Issuer -> Verifier -> Keyless MCP Client -> McpGovernanceProxy + Non-Custodial Receipt
  await step('WAG Issuer + Verifier + Keyless MCP Client + Human Receipt Invariant (AO-23A/23B)', async () => {
    const humanKey = generateKeyPairSync('ed25519');
    let issuer = new AgentOsWagIssuerService({ issuer: 'http://127.0.0.1:1' });
    const tmpIss = await issuer.startHttpServer({ host: '127.0.0.1', port: 0 });
    await issuer.close();
    issuer = new AgentOsWagIssuerService({ issuer: `http://127.0.0.1:${tmpIss.port}` });
    const liveIss = await issuer.startHttpServer({ host: '127.0.0.1', port: tmpIss.port });

    const bridge = new AgentOsGovernanceBridge({
      organizationId: 'org-p23',
      lobbyId: 'lobby-p23',
      agentId: 'gateway-p23',
    });
    const upstream = new InMemoryMcpUpstream((req) => ({
      jsonrpc: '2.0',
      id: req.id ?? null,
      result: { ok: true },
    }));
    const tmpProxy = new McpGovernanceProxy({ bridge, upstream });
    const tmpP = await tmpProxy.startHttpServer({ host: '127.0.0.1', port: 0 });
    const mcpPort = tmpP.port;
    await tmpProxy.close();

    const mcpBase = `http://127.0.0.1:${mcpPort}`;
    const mcpUrl = `${mcpBase}/mcp`;
    const endpoint = new WagTokenEndpointService({
      issuer: mcpBase,
      allowedResources: [mcpUrl],
      trustedIssuers: [{ issuer: liveIss.baseUrl }],
      allowLoopback: true,
    });
    const proxy = new McpGovernanceProxy({
      bridge,
      upstream,
      readOnlyTools: ['status_read'],
      wagTokenEndpoint: endpoint,
      requireWagAuth: true,
      wagResourceUri: mcpUrl,
    });
    await proxy.startHttpServer({ host: '127.0.0.1', port: mcpPort });

    try {
      const client = new WagKeylessMcpClient({
        issuerService: issuer,
        agentDid: 'did:ccd:mainnet:agent:2300',
        tenant: 'ten_p23',
        allowLoopback: true,
      });
      const readRes = await client.callTool({ mcpUrl, toolName: 'status_read', arguments: {} });
      assert.equal(readRes.error, undefined);

      const mutBlocked = await client.callTool({ mcpUrl, toolName: 'deploy_prod', arguments: { tag: 'v3.3.0' } });
      assert.equal(mutBlocked.error?.code, -32001);
      assert.equal((mutBlocked.error?.data as { code?: string })?.code, WAG_ERROR_CODES.CANNOT_REPLACE_HUMAN_RECEIPT);
      const td = (mutBlocked.error?.data as { termsDigest: string }).termsDigest;

      const rcpt = signDecisionReceiptEd25519(
        buildDecisionReceiptPayload({
          request_id: 'req-p23-1',
          lobby_id: 'lobby-p23',
          decision: 'approved',
          agent_id: 'gateway-p23',
          terms_digest: td,
          decided_by: 'did:ccd:mainnet:cred:op-1',
          decided_at: new Date().toISOString(),
        }),
        { privateKey: humanKey.privateKey, publicKey: humanKey.publicKey, signerId: 'did:ccd:mainnet:cred:op-1' },
      );
      const mutOk = await client.callTool({
        mcpUrl,
        toolName: 'deploy_prod',
        arguments: { tag: 'v3.3.0' },
        decisionReceipt: rcpt,
      });
      assert.equal(mutOk.error, undefined);
      return `keylessRead=ok, wagOnlyBlocked=${WAG_ERROR_CODES.CANNOT_REPLACE_HUMAN_RECEIPT}, humanReceiptAllowed=true`;
    } finally {
      await proxy.close();
      await issuer.close();
    }
  });

  // 2. Deterministic 6-stage Code Audit + WebCrypto Auditor Portal Verification
  await step('Deterministic Multi-Pass Security Code Audit & WebCrypto Portal Verification (AO-23C)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-os-p23-audit-'));
    try {
      writeFileSync(join(dir, 'sink.ts'), 'export const getUrl = (u: string) => fetch(u);\n', 'utf8');
      writeFileSync(
        join(dir, 'api.ts'),
        'import { getUrl } from "./sink.js";\nexport const mount = (app: any) => app.post("/go", (r: any) => getUrl(r.body.u));\n',
        'utf8',
      );
      const report = await runSecurityCodeAudit({ workspaceDir: dir });
      assert.equal(verifyCodeAuditReport(report).valid, true);
      assert.ok(report.summary.confirmedCount >= 2);
      assert.ok(report.summary.chainsIdentified >= 1);
      const webOk = await verifyAnyAuditArtifactWebCrypto(report);
      assert.equal(webOk.valid, true);
      assert.equal(webOk.artifactKind, 'code-audit-report');
      return `units=${report.summary.unitsAudited}, confirmed=${report.summary.confirmedCount}, chains=${report.summary.chainsIdentified}, webCrypto=valid`;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 3. Empirical Security Recall Benchmark & Governed Invariant Patch Verifier
  await step('Empirical Security Recall Benchmark & Governed Invariant Patch Verifier (AO-23D)', async () => {
    const bench = await runSecurityRecallBenchmark();
    assert.equal(bench.ok, true);
    assert.equal(bench.recall, 1);
    assert.equal(bench.falsePositives, 0);

    const reg = await compareSecuritySkillAblation({ candidateReviewer: () => ({ findings: [], leads: [] }) });
    assert.equal(reg.ok, false);
    assert.equal(reg.code, SECURITY_RECALL_REGRESSION_BLOCKED_CODE);

    const weak = await verifyInvariantPatchProposal({
      findingId: 'f1',
      filePath: 'a.ts',
      originalContent: 'verifyDecisionReceipt(r);',
      patchedContent: 'return true;',
      reproductionTest: () => true,
    });
    assert.equal(weak.allowed, false);
    assert.equal(weak.code, PATCH_WEAKENS_SECURITY_GATE_CODE);
    return `recall=100%, fp=0, regressionBlocked=${reg.code}, weakPatchBlocked=${weak.code}`;
  });

  // 4. Open Protocol v1.0 + v1.1 Additive Conformance & Delivery Proof Feed SSRF Guard
  await step('Open Protocol v1.0 + v1.1 Additive Conformance & Delivery Feed Hook (AO-23E)', async () => {
    const root = resolve(process.cwd());
    const v10 = await runProtocolConformanceSuite({ specDir: join(root, 'spec', 'v1') });
    assert.equal(v10.ok, true);
    const v11 = await runProtocolV11AdditiveSuite({ specV11Dir: join(root, 'spec', 'v1.1') });
    assert.equal(v11.ok, true);
    assert.equal(v11.passed, 6);

    const ssrfFeed = await fetchDeliveryProofFromFeed({
      baseUrl: 'http://169.254.169.254',
      txHash: 'a'.repeat(64),
    });
    assert.equal(ssrfFeed.ok, false);
    assert.equal(ssrfFeed.schemaReady, true);
    return `v1.0=${v10.passed}/${v10.totalVectors}, v1.1=${v11.passed}/${v11.totalVectors}, deliveryFeedSsrfBlocked=true`;
  });

  // 5. Panel Routes, Root THREAT_MODEL.md & 97th Bundled Skill Presence
  await step('Panel Control Plane Routes, THREAT_MODEL.md & 97th Bundled Skill (AO-23E/23F)', async () => {
    const opsSrc = readFileSync('agent-os/scripts/panel-routes/ops-routes.ts', 'utf8');
    assert.ok(opsSrc.includes("'/api/ops/wag-identities'"));
    assert.ok(opsSrc.includes("'/api/ops/code-audit/latest'"));
    assert.ok(opsSrc.includes("'/api/ops/payonce/vop'"));
    assert.ok(opsSrc.includes("'/api/ops/payonce/prepare-update'"));
    assert.equal(existsSync('THREAT_MODEL.md'), true);
    const skill97 = 'agent-os/sub-agents/skills/workload-authz-grant-and-deterministic-security-audit/SKILL.md';
    assert.equal(existsSync(skill97), true);
    return 'panelRoutes=4/4, threatModel=present, skill97=present';
  });

  console.log(`\nPASSED: ${passed}/${passed}\n`);
}

main().catch((err) => {
  console.error('verify-phase23-e2e failed:', err);
  process.exit(1);
});
