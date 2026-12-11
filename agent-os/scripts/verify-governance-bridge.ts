// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 17.1.0 (`AO-17B`) Verification Gate — Universal External Agent Governance Bridge
 * (5th Public Standalone SDK `@agent-os-protocol/governance-bridge` + Zero-Dependency Python 3.10+ Client).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AccountAddress } from '@concordium/web-sdk';
import {
  buildDecisionReceiptPayload,
  canonicalDecisionReceiptBytes,
  computeDecisionReceiptPayloadDigest,
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
  verifyComplianceEvidencePack,
  verifyGovernanceAuditBundle,
  type DecisionReceipt,
  type TaskVerifierContract,
} from '@agent-os-protocol/protocol-core';
import {
  AgentOsGovernanceBridge,
  CONCORDIUM_PUBLIC_GRPC_ENDPOINTS,
  createConcordiumOnChainAccountResolver,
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

    // Check 3b: TypeScript 1-line Concordium on-chain account resolver + strict concordium-account verification
    assert.equal(CONCORDIUM_PUBLIC_GRPC_ENDPOINTS.mainnet, 'grpc.mainnet.concordium.software:20000');
    assert.equal(CONCORDIUM_PUBLIC_GRPC_ENDPOINTS.testnet, 'grpc.testnet.concordium.com:20000');
    const liveResolver = createConcordiumOnChainAccountResolver({ network: 'mainnet' });
    assert.equal(await liveResolver('not-a-valid-concordium-address'), null, 'Invalid address must fail closed with null');

    const ccdKey0 = generateKeyPairSync('ed25519');
    const ccdKey1 = generateKeyPairSync('ed25519');
    const ccdPub0Hex = ccdKey0.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
    const ccdPub1Hex = ccdKey1.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
    const ccdAddr = AccountAddress.fromBuffer(new Uint8Array(32).fill(7).buffer);
    const ccdAddrB58 = ccdAddr.address;

    const ccdTermsDigest = computeRequestTermsDigest({
      title: 'Authorize Concordium root-of-trust action',
      category: 'payment',
      terms: { asset: 'EURR', amount: '15.00' },
    });
    const ccdPayload = buildDecisionReceiptPayload({
      request_id: 'req-ccd-ts-1',
      lobby_id: 'lobby-ext-17b',
      decision: 'approved',
      agent_id: 'langgraph-billing-agent',
      terms_digest: ccdTermsDigest,
      decided_by: ccdAddrB58,
      decided_at: nowIso,
    });
    const ccdBytes = canonicalDecisionReceiptBytes(ccdPayload);
    const ccdSig0 = cryptoSign(null, ccdBytes, ccdKey0.privateKey).toString('hex');
    const ccdSig1 = cryptoSign(null, ccdBytes, ccdKey1.privateKey).toString('hex');
    const ccdReceipt: DecisionReceipt = {
      payload: ccdPayload,
      payload_digest: computeDecisionReceiptPayloadDigest(ccdPayload),
      signer: { scheme: 'concordium-account', id: ccdAddrB58 },
      signature: JSON.stringify({ '0': { '0': ccdSig0, '1': ccdSig1 } }),
    };
    const mockAccountInfo = {
      accountAddress: ccdAddr,
      accountThreshold: 1,
      accountCredentials: {
        0: {
          v: 0,
          value: {
            contents: {
              credentialPublicKeys: {
                threshold: 2,
                keys: {
                  0: { schemeId: 'Ed25519', verifyKey: ccdPub0Hex },
                  1: { schemeId: 'Ed25519', verifyKey: ccdPub1Hex },
                },
              },
            },
          },
        },
      },
    } as never;

    const ccdBridge = new AgentOsGovernanceBridge({
      organizationId: 'org-external-langgraph',
      lobbyId: 'lobby-ext-17b',
      agentId: 'langgraph-billing-agent',
      trustedConcordiumAccounts: [ccdAddrB58],
      resolveConcordiumAccountInfo: async (addr) => (addr === ccdAddrB58 ? mockAccountInfo : null),
    });
    const ccdOk = await ccdBridge.requireApproval({
      title: 'Authorize Concordium root-of-trust action',
      category: 'payment',
      terms: { asset: 'EURR', amount: '15.00' },
      decisionReceipt: ccdReceipt,
    });
    assert.equal(ccdOk.ok, true, '2-of-2 concordium-account receipt must pass with Concordium trust anchor');

    const ccdUnderThreshold = await ccdBridge.requireApproval({
      title: 'Authorize Concordium root-of-trust action',
      category: 'payment',
      terms: { asset: 'EURR', amount: '15.00' },
      decisionReceipt: { ...ccdReceipt, signature: JSON.stringify({ '0': { '0': ccdSig0 } }) },
    });
    assert.equal(ccdUnderThreshold.ok, false);
    console.log('  [PASS] Check 3b: TypeScript Concordium on-chain resolver & 2-of-2 account threshold verification');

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

# 6. Concordium on-chain verifier module (Base58Check, protobuf wire codec, 2-of-2 threshold Ed25519, fail-closed)
from agent_os_bridge import (
    ConcordiumAccountVerifier,
    decode_account_info_protobuf,
    decode_concordium_account_address,
    encode_concordium_account_address,
    encode_get_account_info_request,
    verify_concordium_account_signature,
)

ccd_addr = ${JSON.stringify(ccdAddrB58)}
ccd_raw = decode_concordium_account_address(ccd_addr)
assert len(ccd_raw) == 32 and encode_concordium_account_address(ccd_raw) == ccd_addr
req_wire = encode_get_account_info_request(ccd_raw)
assert req_wire.startswith(b'\\x0a\\x02\\x12\\x00\\x12\\x24\\x0a\\x22\\x0a\\x20') and req_wire.endswith(ccd_raw)

# Build synthetic Concordium v2 AccountInfo protobuf wire payload for 2-of-2 credential keys
def _pb_varint(n: int) -> bytes:
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)

def _pb_ld(field: int, payload: bytes) -> bytes:
    return _pb_varint((field << 3) | 2) + _pb_varint(len(payload)) + payload

def _pb_u32_msg(val: int) -> bytes:
    return _pb_varint((1 << 3) | 0) + _pb_varint(val)

key0_entry = _pb_varint((1 << 3) | 0) + _pb_varint(0) + _pb_ld(2, _pb_ld(1, bytes.fromhex(${JSON.stringify(ccdPub0Hex)})))
key1_entry = _pb_varint((1 << 3) | 0) + _pb_varint(1) + _pb_ld(2, _pb_ld(1, bytes.fromhex(${JSON.stringify(ccdPub1Hex)})))
cred_pub_keys = _pb_ld(1, key0_entry) + _pb_ld(1, key1_entry) + _pb_ld(2, _pb_u32_msg(2))
normal_cred = _pb_ld(1, cred_pub_keys)
acct_cred = _pb_ld(2, normal_cred)
cred_map_entry = _pb_varint((1 << 3) | 0) + _pb_varint(0) + _pb_ld(2, acct_cred)
acct_info_pb = _pb_ld(4, cred_map_entry) + _pb_ld(5, _pb_u32_msg(1)) + _pb_ld(10, _pb_ld(1, ccd_raw))

decoded_info = decode_account_info_protobuf(acct_info_pb)
assert decoded_info['accountAddress'] == ccd_addr
assert decoded_info['accountThreshold'] == 1

ccd_receipt = json.loads(${JSON.stringify(JSON.stringify(ccdReceipt))})
ccd_terms = ${JSON.stringify(ccdTermsDigest)}
res_ccd_ok = verify_concordium_account_signature(ccd_receipt, decoded_info, expected_terms_digest=ccd_terms)
assert res_ccd_ok['valid'] is True, res_ccd_ok

# Under-threshold (1 of 2 signatures) fails closed
ccd_under = dict(ccd_receipt, signature=json.dumps({'0': {'0': ${JSON.stringify(ccdSig0)}}}))
res_ccd_under = verify_concordium_account_signature(ccd_under, decoded_info, expected_terms_digest=ccd_terms)
assert res_ccd_under['valid'] is False and res_ccd_under['code'] == 'INVALID_CONCORDIUM_SIGNATURE', res_ccd_under

# End-to-end LocalGovernanceBridge with ConcordiumAccountVerifier callable
ccd_verifier = ConcordiumAccountVerifier.from_account_info_fetcher(lambda a: decoded_info if a == ccd_addr else None)
ccd_py_bridge = LocalGovernanceBridge(
    agent_id='py-ccd-agent',
    trusted_concordium_accounts=[ccd_addr],
    concordium_verifier=ccd_verifier,
)
# Build a concordium-account receipt for wrapped Python tool
py_ccd_terms = ccd_py_bridge.compute_terms_digest('Invoke tool pay', 'payment', {'tool': 'pay', 'args': {'eurr': 5}})
assert verify_concordium_account_signature(ccd_receipt, decoded_info, expected_terms_digest=py_ccd_terms)['code'] == 'TERMS_DIGEST_MISMATCH'

# Direct verifier call succeeds on matching receipt
direct_ok = ccd_verifier(ccd_receipt, ccd_terms)
assert direct_ok['valid'] is True, direct_ok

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
