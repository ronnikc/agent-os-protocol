// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 17.1.0 (`AO-17B`) Verification Gate — Universal External Agent Governance Bridge
 * (5th Public Standalone SDK `@agent-os-protocol/governance-bridge` + Zero-Dependency Python 3.10+ Client).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
  verifyComplianceEvidencePack,
  verifyGovernanceAuditBundle,
  type TaskVerifierContract,
} from '@agent-os-protocol/protocol-core';
import {
  AgentOsGovernanceBridge,
  wrapGovernedTool,
} from '@agent-os-protocol/governance-bridge';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

async function run(): Promise<void> {
  const workDir = mkdtempSync(join(tmpdir(), 'agent-os-17b-'));
  const operatorKey = generateKeyPairSync('ed25519');
  const nowIso = new Date().toISOString();

  try {
    // Check 0 (v3.5.2): Unconfigured bridge MUST fail closed with NO_TRUSTED_SIGNERS_CONFIGURED (no opt-in pinning footgun)
    const unpinnedBridge = new AgentOsGovernanceBridge({
      organizationId: 'org-external-langgraph',
      lobbyId: 'lobby-ext-17b',
      agentId: 'langgraph-billing-agent',
    });
    const selfSignedReq = await unpinnedBridge.requireApproval({
      title: 'Self-signed probe',
      category: 'merge_readiness',
      terms: { env: 'production' },
      decisionReceipt: signDecisionReceiptEd25519(
        buildDecisionReceiptPayload({
          request_id: 'req_self_signed',
          lobby_id: 'lobby-ext-17b',
          decision: 'approved',
          agent_id: 'langgraph-billing-agent',
          terms_digest: computeRequestTermsDigest({
            title: 'Self-signed probe',
            category: 'merge_readiness',
            terms: { env: 'production' },
          }),
          decided_by: 'did:ccd:attacker',
          decided_at: nowIso,
        }),
        { privateKey: operatorKey.privateKey, publicKey: operatorKey.publicKey, signerId: 'did:ccd:attacker' },
      ),
    });
    assert.equal(selfSignedReq.ok, false);
    if (!selfSignedReq.ok) assert.equal(selfSignedReq.code, 'NO_TRUSTED_SIGNERS_CONFIGURED');

    const bridge = new AgentOsGovernanceBridge({
      organizationId: 'org-external-langgraph',
      lobbyId: 'lobby-ext-17b',
      agentId: 'langgraph-billing-agent',
      facilitatorPreset: 'fizzl-mainnet-sponsored',
      maxSpendUsd: 50,
      trustedPublicKeys: [operatorKey.publicKey],
    });

    // Check 1: wrapGovernedTool fails closed without receipt & executes with verified DecisionReceipt
    let executedCount = 0;
    const governedDeploy = wrapGovernedTool({
      bridge,
      toolName: 'deploy_service',
      category: 'merge_readiness',
      execute: async (args: { env: string }) => {
        executedCount += 1;
        return { deployed: true, env: args.env };
      },
    });

    const denied = await governedDeploy({ env: 'production' });
    assert.equal(denied.ok, false);
    if (!denied.ok) assert.equal(denied.code, 'APPROVAL_REQUIRED');
    assert.equal(executedCount, 0, 'Tool must never execute without verified DecisionReceipt');

    const deployReceipt = signDecisionReceiptEd25519(
      buildDecisionReceiptPayload({
        request_id: 'req_deploy_17b',
        lobby_id: 'lobby-ext-17b',
        decision: 'approved',
        agent_id: 'langgraph-billing-agent',
        terms_digest: denied.termsDigest,
        decided_by: 'did:ccd:owner-17b',
        decided_at: nowIso,
      }),
      { privateKey: operatorKey.privateKey, publicKey: operatorKey.publicKey, signerId: 'did:ccd:owner-17b' },
    );

    const allowed = await governedDeploy({ env: 'production' }, { decisionReceipt: deployReceipt });
    assert.equal(allowed.ok, true);
    assert.equal(executedCount, 1);
    console.log('  [PASS] Check 1: wrapGovernedTool blocks unapproved tool calls & executes on verified DecisionReceipt');

    // Check 2: authorizeX402Payment enforces spend cap, resolves Fizzl preset & binds memoHint
    const overCap = await bridge.authorizeX402Payment({
      resource: 'https://api.vendor.example/data',
      amountUsd: 120,
      asset: 'EURR',
      payTo: '4vendorAccount',
      network: 'ccd:mainnet',
    });
    assert.equal(overCap.ok, false);
    if (!overCap.ok) assert.equal(overCap.code, 'SPEND_CAP_EXCEEDED');

    const payTermsDigest = computeRequestTermsDigest({
      title: 'Authorize x402 payment to 4vendorAccount',
      category: 'payment',
      terms: {
        resource: 'https://api.vendor.example/data',
        amountUsd: 12,
        asset: 'EURR',
        payTo: '4vendorAccount',
        network: 'ccd:mainnet',
        facilitator: 'fizzl-mainnet-sponsored',
      },
    });
    const payReceipt = signDecisionReceiptEd25519(
      buildDecisionReceiptPayload({
        request_id: 'req_pay_17b',
        lobby_id: 'lobby-ext-17b',
        decision: 'approved',
        agent_id: 'langgraph-billing-agent',
        terms_digest: payTermsDigest,
        decided_by: 'did:ccd:owner-17b',
        decided_at: nowIso,
      }),
      { privateKey: operatorKey.privateKey, publicKey: operatorKey.publicKey, signerId: 'did:ccd:owner-17b' },
    );

    const payOk = await bridge.authorizeX402Payment({
      resource: 'https://api.vendor.example/data',
      amountUsd: 12,
      asset: 'EURR',
      payTo: '4vendorAccount',
      network: 'ccd:mainnet',
      decisionReceipt: payReceipt,
    });
    assert.equal(payOk.ok, true);
    if (payOk.ok) {
      assert.equal(payOk.facilitator.presetId, 'fizzl-mainnet-sponsored');
      assert.equal(payOk.facilitator.baseUrl, 'https://checkout.fizzl.eu');
      assert.ok(payOk.memoHint.startsWith('agent-os:receipt:'));
    }
    console.log('  [PASS] Check 2: authorizeX402Payment enforces spend cap, resolves Fizzl preset & binds memoHint');

    // Check 3: verifyDeliverable + exportAuditAndCompliance produces verified bundle & Compliance Pack
    writeFileSync(join(workDir, 'deliverable.json'), JSON.stringify({ passed: true }), 'utf8');
    const verifier: TaskVerifierContract = {
      id: 'ext-deliverable-check',
      kind: 'json-schema',
      description: 'Deliverable contains passed key',
      targetPath: 'deliverable.json',
      requiredKeys: ['passed'],
      required: true,
    };
    const verdict = await bridge.verifyDeliverable('task_ext_17b', verifier, workDir);
    assert.equal(verdict.passed, true);

    const { auditBundle, compliancePack } = bridge.exportAuditAndCompliance('all');
    assert.equal(verifyGovernanceAuditBundle(auditBundle).valid, true);
    assert.equal(verifyComplianceEvidencePack(compliancePack).valid, true);
    assert.ok(compliancePack.disclaimer.includes('TECHNICAL EVIDENCE ARTIFACT ONLY'));
    console.log('  [PASS] Check 3: verifyDeliverable & exportAuditAndCompliance produce offline-verifiable artifacts');

    // Check 4: Zero-dependency Python 3.10+ thin client present, zero pip deps, and runs if Python is installed
    const pyDir = resolve(REPO_ROOT, 'sdks', 'python', 'agent_os_bridge');
    const pyClientPath = join(pyDir, 'agent_os_bridge', 'client.py');
    const pyProjectPath = join(pyDir, 'pyproject.toml');
    assert.equal(existsSync(pyClientPath), true);
    assert.equal(existsSync(pyProjectPath), true);
    const pyproject = readFileSync(pyProjectPath, 'utf8');
    assert.ok(pyproject.includes('dependencies = []'), 'Python client must remain zero-dependency stdlib');

    // Build a real Node-signed Ed25519 DecisionReceipt for the Python tool invocation
    const pyTermsDigest = computeRequestTermsDigest({
      title: 'Invoke tool deploy',
      category: 'merge_readiness',
      terms: { tool: 'deploy', args: { env: 'prod' } },
    });
    const pyReceiptPayload = buildDecisionReceiptPayload({
      request_id: 'req-py-ed25519-01',
      lobby_id: 'local',
      decision: 'approved',
      agent_id: 'py-langgraph-local',
      terms_digest: pyTermsDigest,
      decided_by: 'did:ccd:mainnet:cred:py-operator',
      decided_at: new Date().toISOString(),
    });
    const pySignedReceipt = signDecisionReceiptEd25519(pyReceiptPayload, {
      privateKey: operatorKey.privateKey,
      publicKey: operatorKey.publicKey,
      signerId: 'did:ccd:mainnet:cred:py-operator',
    });
    const otherKey = generateKeyPairSync('ed25519');
    const otherPubPem = otherKey.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const operatorPubPem = operatorKey.publicKey.export({ type: 'spki', format: 'pem' }).toString();

    const pythonBin = process.platform === 'win32' ? 'python' : 'python3';
    let pyRan = false;
    try {
      const pyTest = `
import json, sys
sys.path.insert(0, ${JSON.stringify(pyDir)})
from agent_os_bridge import AgentOsGovernanceClient, LocalGovernanceBridge, verify_decision_receipt

signed_receipt = json.loads(${JSON.stringify(JSON.stringify(pySignedReceipt))})
operator_pub = ${JSON.stringify(operatorPubPem)}
other_pub = ${JSON.stringify(otherPubPem)}

# 0. Unconfigured Python LocalGovernanceBridge MUST fail closed with NO_TRUSTED_SIGNERS_CONFIGURED
unpinned_local = LocalGovernanceBridge(agent_id='py-unpinned', max_spend_usd=20.0)
unpinned_wrapped = unpinned_local.wrap_governed_callable('deploy', 'merge_readiness', lambda a: {'ok': True})
r_unpinned = unpinned_wrapped({'env': 'prod'}, decision_receipt=signed_receipt)
assert r_unpinned['ok'] is False and r_unpinned['code'] == 'NO_TRUSTED_SIGNERS_CONFIGURED', r_unpinned

# Zero-server in-process mode with real offline RFC 8032 Ed25519 verification + key pinning
local = LocalGovernanceBridge(
    agent_id='py-langgraph-local',
    max_spend_usd=20.0,
    trusted_public_keys=[operator_pub],
)
wrapped = local.wrap_governed_callable('deploy', 'merge_readiness', lambda a: {'ok': True, 'env': a['env']})

# 1. Missing receipt fails closed
r1 = wrapped({'env': 'prod'})
assert r1['ok'] is False and r1['code'] == 'APPROVAL_REQUIRED'
assert r1['terms_digest'] == ${JSON.stringify(pyTermsDigest)}

# 2. Unsigned dummy dict MUST fail closed (no more trusting terms_digest + approved alone!)
r_unsigned = wrapped({'env': 'prod'}, {'payload': {'version': 1, 'terms_digest': r1['terms_digest'], 'decision': 'approved'}})
assert r_unsigned['ok'] is False and r_unsigned['code'] in ('INVALID_DECISION_RECEIPT', 'PAYLOAD_DIGEST_MISMATCH', 'INVALID_RECEIPT_SIGNATURE')

# 3. Tampered Ed25519 signature MUST fail closed
tampered_sig = dict(signed_receipt, signature='A' * 86)
r_tampered = wrapped({'env': 'prod'}, tampered_sig)
assert r_tampered['ok'] is False and r_tampered['code'] == 'INVALID_RECEIPT_SIGNATURE'

# 4. Authentic Ed25519 receipt with untrusted pinned key MUST fail closed
untrusted_check = verify_decision_receipt(signed_receipt, expected_terms_digest=r1['terms_digest'], trusted_public_keys=[other_pub])
assert untrusted_check['valid'] is False and untrusted_check['code'] == 'UNTRUSTED_RECEIPT_SIGNER'

# 5. Authentic Node-signed Ed25519 receipt verifies offline and executes tool
r2 = wrapped({'env': 'prod'}, signed_receipt)
assert r2['ok'] is True and r2['result']['env'] == 'prod'

# Local spend-cap guard
assert local.enforce_spend_cap(12.5, 'api://vendor')['ok'] is True
over = local.enforce_spend_cap(10.0, 'api://vendor')
assert over['ok'] is False and over['code'] == 'SPEND_CAP_EXCEEDED'

# Tamper-evident offline audit bundle
bundle = local.export_offline_audit_bundle()
assert LocalGovernanceBridge.verify_offline_audit_bundle(bundle) is True
assert len(bundle['receipts']) == 1 and len(bundle['refusals']) == 4
tampered = dict(bundle, spentUsd=0.0)
assert LocalGovernanceBridge.verify_offline_audit_bundle(tampered) is False

# Calling remote HTTP method without base_url fails clearly
raised = False
try:
    local.list_x402_facilitators()
except ValueError:
    raised = True
assert raised is True

# Backwards-compatible HTTP client construction
remote = AgentOsGovernanceClient('http://127.0.0.1:4720', 'local', 'py-langgraph')
assert remote.base_url == 'http://127.0.0.1:4720'
print('PY_OK')
`;
      const out = execFileSync(pythonBin, ['-c', pyTest], { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] });
      assert.ok(out.includes('PY_OK'));
      pyRan = true;
    } catch (err) {
      throw new Error(`Live Python Ed25519 verification failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    console.log(`  [PASS] Check 4: Zero-dependency Python 3.10+ client verified (${pyRan ? 'live Python runtime PASS' : 'static stdlib check PASS'})`);

    console.log('\nPASS: verify-governance-bridge (4/4 checks passed)');
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('FAIL: verify-governance-bridge:', err);
  process.exit(1);
});
