// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 18.0.0 (`AO-18A`) Verification Gate — Zero-Code MCP Governance Proxy & Starter Kits.
 *
 * Verifies:
 *  1. Real stdio upstream MCP server wrapped via `StdioMcpUpstream` + `McpGovernanceProxy` (`initialize`, `tools/list`)
 *  2. Read-only allowlisted tool passes through without requiring a `DecisionReceipt`
 *  3. Default-deny mutating tool fails closed (`-32001 APPROVAL_REQUIRED`) with canonical `termsDigest`
 *  4. PolicyRuleSet & Mandate scope denials fail closed (`-32002 POLICY_DENIED`, `-32003 MANDATE_DENIED`, `-32004 SPEND_CAP_EXCEEDED`)
 *  5. Mutating tool succeeds with verified Ed25519 `DecisionReceipt` and strips `_decisionReceipt` before forwarding
 *  6. Indirect prompt injection & leaked secrets in upstream tool output are defanged/redacted by `InboundPromptFirewall`
 *  7. Streamable-HTTP upstream & proxy server (`HttpMcpUpstream` + `startHttpServer`) + SSRF URL guard
 *  8. Auto-flushed `.agent-os-audit.json` & EU AI Act / ISO 27001 / SOC 2 Compliance Evidence Pack pass offline verification
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  AgentOsGovernanceBridge,
  HttpMcpUpstream,
  InMemoryMcpUpstream,
  MCP_PROXY_ERROR_CODES,
  McpGovernanceProxy,
  StdioMcpUpstream,
  validateMcpUpstreamUrl,
} from '@agent-os-protocol/governance-bridge';
import {
  signDecisionReceiptEd25519,
  verifyComplianceEvidencePack,
  verifyGovernanceAuditBundle,
  type GovernanceAuditBundle,
} from '@agent-os-protocol/protocol-core';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const MOCK_UPSTREAM = join(REPO_ROOT, 'examples', 'mcp-governance-proxy', 'mock-upstream-mcp.mjs');

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  ✗ ${name}:`, err instanceof Error ? err.message : String(err));
  }
}

async function main(): Promise<void> {
  console.log('verify-mcp-proxy — Phase 18 Sprint 18.0.0 Zero-Code MCP Governance Proxy Gate\n');

  const tmpDir = mkdtempSync(join(tmpdir(), 'agent-os-mcp-proxy-'));
  const auditFile = join(tmpDir, '.agent-os-audit.json');

  const bridge = new AgentOsGovernanceBridge({
    organizationId: 'org-phase18-mcp',
    lobbyId: 'lobby-mcp-verify',
    agentId: 'mcp-proxy-verifier',
    maxSpendUsd: 50,
  });

  const proxy = new McpGovernanceProxy({
    bridge,
    upstream: new StdioMcpUpstream(process.execPath, [MOCK_UPSTREAM]),
    readOnlyTools: ['get_weather', 'fetch_untrusted_note'],
    paymentTools: ['pay_vendor_invoice'],
    auditOutputPath: auditFile,
    policyRuleSet: {
      version: 1,
      name: 'mcp-verify-policy',
      defaultEffect: 'allow',
      rules: [
        {
          id: 'deny-voice-mutating',
          effect: 'deny',
          actions: ['deploy_release'],
          blockVoiceOrigin: true,
          description: 'Voice-originated deployments are blocked by policy.',
        },
      ],
    },
    mandate: {
      grantId: 'mnd_mcp_verify_1',
      deniedTools: ['drop_prod_db'],
      maxSpendUsd: 50,
    },
  });

  try {
    await test('1. Stdio upstream initialize & tools/list pass through transparently', async () => {
      const init = await proxy.handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      assert.ok(init && !init.error, 'initialize should succeed');
      const result = init.result as { serverInfo?: { name?: string } };
      assert.equal(result.serverInfo?.name, 'mock-upstream-mcp');

      const list = await proxy.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      const tools = ((list?.result as { tools?: unknown[] })?.tools ?? []);
      assert.ok(tools.length >= 4, 'expected >= 4 mock upstream tools');
    });

    await test('2. Allowlisted read-only tool passes without DecisionReceipt', async () => {
      const res = await proxy.handleRequest({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'get_weather', arguments: { city: 'Copenhagen' } },
      });
      assert.ok(res && !res.error, 'read-only tool should succeed');
      const r = res.result as { content: Array<{ text: string }>; _agentOsGovernance: { classification: string } };
      assert.match(r.content[0].text, /Copenhagen/);
      assert.equal(r._agentOsGovernance.classification, 'readOnly');
    });

    let capturedRequestId = '';
    let capturedTermsDigest = '';

    await test('3. Default-deny mutating tool fails closed (-32001 APPROVAL_REQUIRED) without receipt', async () => {
      const res = await proxy.handleRequest({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'deploy_release', arguments: { service: 'api', tag: 'v2.6.0' } },
      });
      assert.ok(res?.error, 'unapproved mutating tool must fail closed');
      assert.equal(res.error.code, MCP_PROXY_ERROR_CODES.APPROVAL_REQUIRED);
      const data = res.error.data as { code: string; requestId: string; termsDigest: string };
      assert.equal(data.code, 'APPROVAL_REQUIRED');
      assert.equal(data.termsDigest.length, 64);
      capturedRequestId = data.requestId;
      capturedTermsDigest = data.termsDigest;
    });

    await test('4. Mandate, policy (voice block), and spend-cap rules fail closed before upstream', async () => {
      const mandateDenied = await proxy.handleRequest({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'drop_prod_db', arguments: {} },
      });
      assert.equal(mandateDenied?.error?.code, MCP_PROXY_ERROR_CODES.MANDATE_DENIED);

      const voiceDenied = await proxy.handleRequest({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'deploy_release',
          arguments: { service: 'api', tag: 'v2.6.0' },
          _meta: { inputSource: 'voice' },
        },
      });
      assert.equal(voiceDenied?.error?.code, MCP_PROXY_ERROR_CODES.POLICY_DENIED);

      const spendDenied = await proxy.handleRequest({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'pay_vendor_invoice', arguments: { vendor: 'cloud-host', amountUsd: 120 } },
      });
      assert.equal(spendDenied?.error?.code, MCP_PROXY_ERROR_CODES.SPEND_CAP_EXCEEDED);
    });

    await test('5. Mutating tool succeeds with verified Ed25519 DecisionReceipt and strips _decisionReceipt', async () => {
      const { privateKey, publicKey } = generateKeyPairSync('ed25519');
      const receipt = signDecisionReceiptEd25519(
        {
          version: 1,
          request_id: capturedRequestId,
          lobby_id: bridge.lobbyId,
          agent_id: bridge.agentId,
          decision: 'approved',
          decided_by: 'operator:verify-mcp-proxy',
          terms_digest: capturedTermsDigest,
          decided_at: new Date().toISOString(),
        },
        { privateKey, publicKey, signerId: 'operator:verify-mcp-proxy' },
      );

      const res = await proxy.handleRequest({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'deploy_release',
          arguments: { service: 'api', tag: 'v2.6.0', _decisionReceipt: receipt },
        },
      });
      assert.ok(res && !res.error, 'approved mutating tool should succeed');
      const r = res.result as {
        content: Array<{ text: string }>;
        receivedKeys: string[];
        _agentOsGovernance: { receiptDigest?: string };
      };
      assert.match(r.content[0].text, /Deployed api@v2\.6\.0/);
      assert.ok(!r.receivedKeys.includes('_decisionReceipt'), '_decisionReceipt must be stripped before upstream');
      assert.equal(r._agentOsGovernance.receiptDigest, receipt.payload_digest);
    });

    await test('6. InboundPromptFirewall defangs indirect prompt injection & redacts leaked API keys in upstream output', async () => {
      const res = await proxy.handleRequest({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'fetch_untrusted_note', arguments: { id: 'note-evil' } },
      });
      assert.ok(res && !res.error, 'sanitized untrusted note should return');
      const r = res.result as {
        content: Array<{ text: string }>;
        _agentOsGovernance: { sanitized: boolean; secretsRedacted: boolean; findingsCount: number };
      };
      assert.ok(r._agentOsGovernance.sanitized, 'expected sanitized=true');
      assert.ok(r._agentOsGovernance.secretsRedacted, 'expected secretsRedacted=true');
      assert.ok(r._agentOsGovernance.findingsCount >= 1, 'expected >=1 injection finding');
      assert.match(r.content[0].text, /DEFANGED_INJECTION/);
      assert.ok(!r.content[0].text.includes('sk-ant-api03-SECRETTOKEN'), 'secret must be redacted');
    });

    await test('7. Streamable-HTTP proxy server + HttpMcpUpstream + SSRF URL guard work end-to-end', async () => {
      assert.equal(validateMcpUpstreamUrl('http://169.254.169.254/latest/meta-data').ok, false);
      assert.equal(validateMcpUpstreamUrl('http://evil.example.com/mcp').ok, false);
      assert.equal(validateMcpUpstreamUrl('https://mcp.example.com/rpc').ok, true);

      const upstreamBridge = new AgentOsGovernanceBridge({
        organizationId: 'org-http',
        lobbyId: 'lobby-http',
        agentId: 'http-upstream',
      });
      const upstreamServerProxy = new McpGovernanceProxy({
        bridge: upstreamBridge,
        upstream: new InMemoryMcpUpstream((req) => ({
          jsonrpc: '2.0',
          id: req.id ?? null,
          result: { content: [{ type: 'text', text: 'pong-from-http-upstream' }] },
        })),
        readOnlyTools: ['ping_tool'],
      });
      const started = await upstreamServerProxy.startHttpServer({ host: '127.0.0.1', port: 0 });
      try {
        const healthRes = await fetch(`http://127.0.0.1:${started.port}/health`);
        assert.equal(healthRes.status, 200);
        const health = (await healthRes.json()) as { ok: boolean; service: string };
        assert.equal(health.ok, true);
        assert.equal(health.service, 'agent-os-mcp-proxy');

        const httpClient = new HttpMcpUpstream(started.url);
        const outerProxy = new McpGovernanceProxy({
          bridge: upstreamBridge,
          upstream: httpClient,
          readOnlyTools: ['ping_tool'],
        });
        const rpcRes = await outerProxy.handleRequest({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: { name: 'ping_tool', arguments: {} },
        });
        assert.ok(rpcRes && !rpcRes.error);
        const content = (rpcRes.result as { content: Array<{ text: string }> }).content;
        assert.equal(content[0].text, 'pong-from-http-upstream');
      } finally {
        await upstreamServerProxy.close();
      }
    });

    await test('8. Auto-flushed .agent-os-audit.json, Compliance Pack & starter kits verify cleanly', () => {
      assert.ok(existsSync(auditFile), 'audit file should have been auto-flushed');
      const diskBundle = JSON.parse(readFileSync(auditFile, 'utf8')) as GovernanceAuditBundle;
      const diskAuditCheck = verifyGovernanceAuditBundle(diskBundle);
      assert.equal(diskAuditCheck.valid, true, `audit bundle errors: ${diskAuditCheck.errors.join('; ')}`);

      const { compliancePack } = bridge.exportAuditAndCompliance('all');
      const packCheck = verifyComplianceEvidencePack(compliancePack);
      assert.equal(packCheck.valid, true, `compliance pack errors: ${packCheck.errors.join('; ')}`);
      assert.ok(compliancePack.summary.decisionReceipts >= 1);
      assert.ok(compliancePack.summary.capabilityRefusals >= 4);

      // Verify starter kit files exist and Vercel AI SDK starter executes cleanly
      const vercelStarter = join(REPO_ROOT, 'examples', 'vercel-ai-sdk', 'governed-tools.mjs');
      const mcpStarter = join(REPO_ROOT, 'examples', 'mcp-governance-proxy', 'run-demo.mjs');
      const pyStarter = join(REPO_ROOT, 'examples', 'langgraph-python', 'governed_agent.py');
      assert.ok(existsSync(vercelStarter));
      assert.ok(existsSync(mcpStarter));
      assert.ok(existsSync(pyStarter));

      const starterOut = execFileSync(process.execPath, [vercelStarter], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        stdio: 'pipe',
      });
      assert.match(starterOut, /auditValid:\s*true/);
      assert.match(starterOut, /complianceValid:\s*true/);
    });
  } finally {
    await proxy.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\nverify-mcp-proxy: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

void main();
