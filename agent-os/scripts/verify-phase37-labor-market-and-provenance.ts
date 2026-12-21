#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 37 / Sprint `37.5.0` (`v5.7.0`) — PR 2 Real-Server & Provenance Gate
 * (`verify-phase37-labor-market-and-provenance`).
 *
 * Tests against REAL `startLobbyServer` AND REAL local Panel HTTP server (no fake routers!):
 *   1. Hosted surface denies `/api/v1/labor-market/*` and `/api/forge/provenance/*`
 *      with 403 strictly BEFORE `parseBody()`.
 *   2. Real Panel enforces paired-operator consent (`403 CONTROLLER_OPERATOR_TOKEN_REQUIRED`)
 *      on owner mutations when unpaired, and succeeds when paired.
 *   3. Simulated agreements over real Lobby HTTP: register specialist ->
 *      register commitment -> propose hire (paginated list + 409 on changed-terms replay) ->
 *      approve -> fund -> verify-and-settle -> dispute -> M-of-N resolve.
 *   4. Hybrid `Ed25519 + ML-DSA-65` `LocalModelProvenanceCard` over real Panel HTTP:
 *      preview public fields -> private-field leak rejected (`PROVENANCE_PRIVATE_DATA_LEAK`) ->
 *      sign with real `createMlDsa65Provider()` (`draft`, NOT published) -> reusing signing
 *      receipt for publish rejected -> separate publication receipt publishes card ->
 *      `GET /api/forge/provenance/cards` returns paginated card -> `verify` passes ->
 *      stripping `pqCosignature` fails closed (`PQ_DOWNGRADE_REJECTED`).
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  computeVerifierContractSha256,
  signDecisionReceiptEd25519,
  type TaskVerifierContract,
} from '@agent-os-protocol/protocol-core';
import {
  AgentLaborMarketCoordinator,
  computeLaborDisputeResolutionDigest,
  computeLaborTermsDigest,
  computeSpendControlPolicyDigest,
  type SignedSpendControlPolicy,
  type SpendControlPolicyPayload,
} from '@agent-os-protocol/concordium-commerce';
import {
  ModelProvenanceStore,
  PROVENANCE_ERROR_CODES,
  computeProvenancePublishTermsDigest,
  computeProvenanceSignTermsDigest,
  computeProvenanceWithdrawTermsDigest,
  deriveWorkspaceModelProvenanceSummary,
  previewModelProvenanceSummary,
} from '@agent-os/forge';
import { InMemoryLobbyStore, PublisherModerationStore, startLobbyServer } from '@agent-os/lobby-server';
import { FIXED_PLATFORM_ADMIN_MAINNET_DID } from '../../packages/lobby-server/src/auth/platform-admin.js';
import { AccountAddress } from '@concordium/web-sdk';
import {
  FORGE_PROVENANCE_HOSTED_DENIED_CODE,
  LABOR_MARKET_HOSTED_DENIED_CODE,
  handleLocalLaborMarketRoutes,
} from './panel-routes/labor-market-routes.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const PANEL_SCRIPT = join(REPO_ROOT, 'agent-os', 'scripts', 'agent-os-panel-server.ts');

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

function sha256(s: string | Buffer): string {
  return createHash('sha256').update(s).digest('hex');
}

function makeEd25519() {
  return generateKeyPairSync('ed25519');
}

function signReceipt(
  kp: ReturnType<typeof makeEd25519>,
  signerId: string,
  requestId: string,
  termsDigest: string,
) {
  const payload = buildDecisionReceiptPayload({
    request_id: requestId,
    lobby_id: 'labor-market-http',
    decision: 'approved',
    agent_id: 'buyer-agent',
    terms_digest: termsDigest,
    decided_by: signerId,
    decided_at: new Date().toISOString(),
  });
  return signDecisionReceiptEd25519(payload, {
    privateKey: kp.privateKey,
    publicKey: kp.publicKey,
    signerId,
  });
}

function makeSignedPolicy(ownerDid: string): SignedSpendControlPolicy {
  const now = Date.now();
  const base: SpendControlPolicyPayload = {
    schema: 'agent-os-spend-control-policy/v1',
    policyId: `pol_${randomUUID().slice(0, 8)}`,
    budgetId: `bud_${randomUUID().slice(0, 8)}`,
    version: 1,
    ownerDid,
    ownerAccountAddress: '4OwnerTestAccount111111111111111111111111111111111',
    agentDid: 'did:ccd:testnet:4BuyerAgentDid1111111111111111111111111111111111',
    network: 'ccd:testnet',
    payerAddress: '4PayerDedicatedAcct1111111111111111111111111111111',
    bindingNonce: '0',
    asset: { assetId: 'CCD', symbol: 'CCD', decimals: 6 },
    feeAsset: { assetId: 'CCD', symbol: 'CCD', decimals: 6 },
    approvalMode: 'auto_within_limits',
    limits: {
      maxPerOrderAtomic: '1000',
      maxDailyAtomic: '5000',
      dailyResetTz: 'UTC',
      maxTotalPolicy: { mode: 'capped', atomic: '10000' },
      maxOrderCountPolicy: { mode: 'capped', count: 20 },
      maxBuyerFeeAtomic: '100',
      autoApproveMaxAtomic: '400',
      usdLimits: { enabled: false },
    },
    sellerScope: { mode: 'explicit_any_verified' },
    serviceScope: { mode: 'explicit_any_for_seller' },
    allowedOperations: ['x402-pay'],
    issuedAt: new Date(now - 60_000).toISOString(),
    expiresAt: new Date(now + 3_600_000).toISOString(),
  };
  return {
    ...base,
    policyDigest: computeSpendControlPolicyDigest(base),
    ownerSignature: {
      scheme: 'ed25519',
      signerRef: base.ownerDid,
      signature: 'test-sig',
      signedAt: base.issuedAt,
    },
  };
}

async function httpJson(
  url: string,
  method: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; json: Record<string, any> }> {
  const res = await fetch(url, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : {} };
}

async function bootPanel(userData: string, ws: string, trustedPem: string): Promise<{ child: ChildProcess; baseUrl: string; operatorSession: string }> {
  const child = spawn(process.execPath, ['--import', 'tsx', PANEL_SCRIPT, '--no-relay', '--port', '0'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      AGENT_OS_WORKBENCH_TRUSTED_SIGNERS: trustedPem,
      AGENT_OS_WORKBENCH_TRUSTED_SIGNERS_FILE: '',
      AGENT_OS_APPROVER_PUBKEY_PEM: '',
      AGENT_OS_DATA_DIR: userData,
      AGENT_OS_USER_DATA_DIR: userData,
      AGENT_OS_ACTIVE_WORKSPACE_DIR: ws,
      AGENT_OS_PANEL_NO_OPEN: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stdout = '';
  const baseUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
    const timer = setTimeout(() => rejectUrl(new Error(`Panel boot timeout:\n${stdout}`)), 45_000);
    const scan = (buf: Buffer) => {
      stdout += buf.toString('utf8');
      const m = /http:\/\/(?:127\.0\.0\.1|localhost):(\d+)/.exec(stdout);
      if (m) {
        clearTimeout(timer);
        resolveUrl(`http://127.0.0.1:${m[1]}`);
      }
    };
    child.stdout?.on('data', scan);
    child.stderr?.on('data', scan);
    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectUrl(new Error(`Panel exited early (${code}):\n${stdout}`));
    });
  });

  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    const code = /\/workbench\/pair#code=([A-Za-z0-9_~.-]+)/.exec(stdout)?.[1];
    if (code) {
      const r = await fetch(`${baseUrl}/api/workbench/operator/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl },
        body: JSON.stringify({ code }),
      });
      if (r.ok) {
        const json = (await r.json()) as { operatorSession?: string };
        if (json.operatorSession) return { child, baseUrl, operatorSession: json.operatorSession };
      }
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  child.kill('SIGTERM');
  throw new Error(`Operator pairing code not found:\n${stdout}`);
}

async function main(): Promise<void> {
  console.log('\nverify-phase37-labor-market-and-provenance — Sprint 37.5.0 PR 2 real-server gate\n');

  const tmp = mkdtempSync(join(tmpdir(), 'aos-lm-http-'));
  const userData = join(tmp, 'user-data');
  const wsDir = join(tmp, 'workspace');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(userData, { recursive: true });
  mkdirSync(wsDir, { recursive: true });

  const ownerKp = makeEd25519();
  const arb1Kp = makeEd25519();
  const arb2Kp = makeEd25519();
  const ownerDid = 'did:ccd:testnet:4OwnerTestAccount111111111111111111111111111111111';
  const specialistDid = 'did:ccd:testnet:4SpecialistHttp11111111111111111111111111111111';
  const arb1Did = 'did:ccd:testnet:4ArbOne11111111111111111111111111111111111111';
  const arb2Did = 'did:ccd:testnet:4ArbTwo11111111111111111111111111111111111111';

  const earlierIso = new Date(Date.now() - 120_000).toISOString();
  const futureIso = new Date(Date.now() + 1_800_000).toISOString();

  const verifier: TaskVerifierContract = {
    id: 'deliverable-report-exists',
    kind: 'file-exists',
    description: 'Report exists',
    targetPath: 'deliverable.json',
    required: true,
    timeoutMs: 5_000,
  };
  const vSha = computeVerifierContractSha256(verifier);
  const cHash = sha256('criteria-http-v1');

  const coordinator = new AgentLaborMarketCoordinator({ dbPath: join(tmp, 'lobby-lm.sqlite') });
  const lobby = await startLobbyServer({
    port: 0,
    store: new InMemoryLobbyStore(),
    laborMarketCoordinator: coordinator,
    resolveLaborMarketSimulationWorkspace: (did) => did === ownerDid ? wsDir : null,
    resolveLaborMarketOwner: (req) => {
      if (req.headers['x-test-owner'] === 'specialist') return specialistDid;
      return req.headers['x-test-owner'] === 'owner-did' ? ownerDid : null;
    },
  });
  let panel: { child: ChildProcess; baseUrl: string; operatorSession: string } | null = null;

  try {
    await check('1. Hosted surface denies /api/v1/labor-market/* and /api/forge/provenance/* BEFORE parseBody()', async () => {
      const dummyCoord = new AgentLaborMarketCoordinator();
      const dummyStore = new ModelProvenanceStore();
      try {
        for (const [route, expectedCode] of [
          ['/api/v1/labor-market/hire', LABOR_MARKET_HOSTED_DENIED_CODE],
          ['/api/forge/provenance/sign', FORGE_PROVENANCE_HOSTED_DENIED_CODE],
        ] as const) {
          let parseCalled = false;
          let status = 0;
          let payload: Record<string, unknown> = {};
          const handled = await handleLocalLaborMarketRoutes(
            {
              req: { headers: {}, method: 'POST' } as IncomingMessage,
              res: {} as ServerResponse,
              url: new URL(`http://127.0.0.1${route}`),
              path: route,
              method: 'POST',
              parseBody: async () => {
                parseCalled = true;
                return {};
              },
              sendJson: (_r: ServerResponse, data: unknown, s?: number) => {
                status = s ?? 200;
                payload = data as Record<string, unknown>;
              },
              isAllowedLocalMutation: () => true,
              matchRoute: () => null,
            } as unknown as Parameters<typeof handleLocalLaborMarketRoutes>[0],
            {
              getSurface: () => 'hosted',
              coordinator: dummyCoord,
              provenanceStore: dummyStore,
            },
          );
          assert.equal(handled, true);
          assert.equal(parseCalled, false, `parseBody must NOT run on hosted ${route}`);
          assert.equal(status, 403);
          assert.equal(payload.code, expectedCode);
        }
      } finally {
        dummyCoord.close();
      }
    });

    await check('2. Real Lobby HTTP: unauthenticated 401, register, hire, 409 replay mismatch, approve, fund, settle & dispute', async () => {
      const base = `http://127.0.0.1:${lobby.port}`;
      const auth = { 'x-test-owner': 'owner-did' };

      // Unauthenticated mutation -> 401
      const unauth = await httpJson(`${base}/api/v1/labor-market/specialists`, 'POST', {}, { specialistDid });
      assert.equal(unauth.status, 401);

      const specialistAuth = { 'x-test-owner': 'specialist' };
      const sp = await httpJson(`${base}/api/v1/labor-market/specialists`, 'POST', specialistAuth, {
        specialistDid,
        displayName: 'HTTP Specialist',
        payeeAddress: '4SpecPayee111111111111111111111111111111111111111',
        sellerOrigin: 'https://spec.example',
        supportedNetworks: ['ccd:testnet'],
        supportedAssetIds: ['CCD'],
        capabilities: ['eval'],
      });
      assert.equal(sp.status, 201, JSON.stringify(sp.json));

      const spList = await httpJson(`${base}/api/v1/labor-market/specialists`, 'GET', {});
      assert.equal(spList.status, 200);
      assert.equal(spList.json.total, 1);
      assert.equal(spList.json.data[0].specialistDid, specialistDid);

      const cmt = await httpJson(`${base}/api/v1/labor-market/commitments`, 'POST', auth, {
        commitmentEvidenceId: 'cmt_http_1',
        criteriaHash: cHash,
        verifierContractSha256: vSha,
        committedBy: ownerDid,
        committedAt: earlierIso,
        evidenceRef: 'git:commit:http',
      });
      assert.equal(cmt.status, 201);

      const policy = makeSignedPolicy(ownerDid);
      const hireBody = {
        purchaseId: 'pur_http_1',
        principalDid: ownerDid,
        specialistDid,
        taskSpec: 'Deliver report',
        network: 'ccd:testnet',
        assetId: 'CCD',
        maxBudgetAtomic: '600', // > autoApproveMax (400) -> 202 approval_pending
        feeTerms: { maxFeeAtomic: '10' },
        expiresAt: futureIso,
        spendPolicy: policy,
        payerAvailableAssetAtomic: '10000',
        verifierContract: verifier,
        criteriaHash: cHash,
        commitmentEvidenceId: 'cmt_http_1',
        settlementPath: 'escrow_funding',
        settlementMode: 'simulated',
        arbitrators: [arb1Did, arb2Did],
        requiredArbitratorQuorum: 2,
      };
      const hired = await httpJson(`${base}/api/v1/labor-market/hire`, 'POST', auth, hireBody);
      assert.equal(hired.status, 202, JSON.stringify(hired.json));
      const contractId = hired.json.contract.contractId;
      const termsDigest = hired.json.contract.termsDigest;

      // The second authenticated principal has no rights over this agreement.
      const contracts = base + '/api/v1/labor-market/contracts';
      const detail = contracts + '/' + contractId;
      const hidden = await httpJson(contracts + '?page=1&page_size=1', 'GET', specialistAuth);
      assert.equal(hidden.status, 200);
      assert.deepEqual(hidden.json.data, []);
      assert.equal(hidden.json.total, 0);
      assert.equal((await httpJson(detail, 'GET', specialistAuth)).status, 404);
      for (const action of ['approve', 'fund', 'verify-and-settle', 'dispute', 'resolve-dispute', 'recovery-signal']) {
        const denied = await httpJson(detail + '/' + action, 'POST', specialistAuth, { operationId: 'wrong-owner' });
        assert.equal(denied.status, 404, action);
      }
      const hire = base + '/api/v1/labor-market/hire';
      assert.equal((await httpJson(hire, 'POST', specialistAuth, hireBody)).status, 403);
      assert.equal((await httpJson(hire, 'POST', specialistAuth, {
        ...hireBody, purchaseId: 'foreign-parent', principalDid: specialistDid, parentContractId: contractId,
      })).status, 404);
      assert.equal((await httpJson(hire, 'POST', auth, { ...hireBody, settlementMode: 'verified_live' })).status, 409);
      assert.equal((await httpJson(base + '/api/v1/labor-market/specialists', 'POST', auth, { specialistDid })).status, 403);
      assert.equal((await httpJson(base + '/api/v1/labor-market/commitments', 'POST', specialistAuth, { committedBy: ownerDid })).status, 403);
      assert.equal((await httpJson(base + '/api/v1/labor-market/commitments', 'POST', specialistAuth,
        { commitmentEvidenceId: 'cmt_http_1', criteriaHash: cHash, verifierContractSha256: vSha })).status, 403);
      assert.equal((await httpJson(detail, 'GET', auth)).json.contract.status, 'approval_pending');
      const page = await httpJson(contracts + '?page=bad&page_size=Infinity', 'GET', auth);
      assert.equal(page.json.total, 1);
      assert.equal(page.json.page, 1);
      assert.equal(page.json.page_size, 20);
      assert.equal(page.json.data[0].contractId, contractId);

      // Changed-terms replay -> 409
      const replayMismatch = await httpJson(`${base}/api/v1/labor-market/hire`, 'POST', auth, {
        ...hireBody,
        maxBudgetAtomic: '700',
      });
      assert.equal(replayMismatch.status, 409);

      // Approve -> fund -> verify-and-settle (happy path)
      const approved = await httpJson(`${base}/api/v1/labor-market/contracts/${contractId}/approve`, 'POST', auth, {
        operationId: 'op_h_app',
        decisionReceipt: signReceipt(ownerKp, ownerDid, contractId, termsDigest),
      });
      assert.equal(approved.status, 200);
      assert.equal(approved.json.contract.status, 'reserved');

      const funded = await httpJson(`${base}/api/v1/labor-market/contracts/${contractId}/fund`, 'POST', auth, {
        operationId: 'op_h_fund',
        outcome: 'confirmed',
        lockRef: 'sim_lock_http',
      });
      assert.equal(funded.status, 200);
      assert.equal(funded.json.contract.escrowDispositionObservation, 'funded_locked');

      const delBytes = Buffer.from('{"status":"ok"}');
      writeFileSync(join(wsDir, 'deliverable.json'), delBytes);
      const differentWorkspace = await httpJson(detail + '/verify-and-settle', 'POST', auth, {
        operationId: 'op_h_settle', deliverableWorkspaceDir: join(tmp, 'other'),
      });
      assert.equal(differentWorkspace.status, 403);
      const settled = await httpJson(`${base}/api/v1/labor-market/contracts/${contractId}/verify-and-settle`, 'POST', auth, {
        operationId: 'op_h_settle',
        deliverableBase64: delBytes.toString('base64'),
        deliverableSha256: sha256(delBytes),
        deliverableWorkspaceDir: wsDir,
      });
      assert.equal(settled.status, 200);
      assert.equal(settled.json.contract.status, 'released');

      // Second contract for dispute + M-of-N resolution over real HTTP
      const hired2 = await httpJson(`${base}/api/v1/labor-market/hire`, 'POST', auth, {
        ...hireBody,
        purchaseId: 'pur_http_2',
        maxBudgetAtomic: '300',
      });
      assert.equal(hired2.status, 201);
      const c2Id = hired2.json.contract.contractId;
      await httpJson(`${base}/api/v1/labor-market/contracts/${c2Id}/fund`, 'POST', auth, {
        operationId: 'op_h2_fund',
        outcome: 'confirmed',
        lockRef: 'sim_lock_http2',
      });
      const evSha = sha256('evidence-bundle-2');
      const dispDigest = computeRequestTermsDigest({
        title: `Labor Market Dispute: ${c2Id}`,
        category: 'general',
        terms: {
          contract_id: c2Id,
          purchase_id: 'pur_http_2',
          reason: 'Late delivery',
          evidence_bundle_sha256: evSha,
        },
      });
      const disp = await httpJson(`${base}/api/v1/labor-market/contracts/${c2Id}/dispute`, 'POST', auth, {
        operationId: 'op_h2_disp',
        reason: 'Late delivery',
        evidenceBundleSha256: evSha,
        decisionReceipt: signReceipt(ownerKp, ownerDid, c2Id, dispDigest),
      });
      assert.equal(disp.status, 200);
      assert.equal(disp.json.contract.status, 'disputed');

      const resDigest = computeLaborDisputeResolutionDigest({
        contractId: c2Id,
        purchaseId: 'pur_http_2',
        decision: 'refund_buyer',
        sellerSharePct: 0,
        evidenceBundleSha256: evSha,
      });
      const resolved = await httpJson(`${base}/api/v1/labor-market/contracts/${c2Id}/resolve-dispute`, 'POST', auth, {
        operationId: 'op_h2_res',
        decision: 'refund_buyer',
        sellerSharePct: 0,
        evidenceBundleSha256: evSha,
        resolutionDigest: resDigest,
        authorityReceipts: [
          signReceipt(arb1Kp, arb1Did, c2Id, resDigest),
          signReceipt(arb2Kp, arb2Did, c2Id, resDigest),
        ],
      });
      assert.equal(resolved.status, 200);
      assert.equal(resolved.json.contract.status, 'returned');

      // The ordinary Lobby can show existing records, but has no simulation writer.
      const browse = await startLobbyServer({
        port: 0, store: new InMemoryLobbyStore(), laborMarketCoordinator: coordinator,
        resolveLaborMarketOwner: () => ownerDid,
      });
      try {
        const root = 'http://127.0.0.1:' + browse.port + '/api/v1/labor-market';
        assert.equal((await httpJson(root + '/contracts', 'GET', auth)).json.total, 2);
        const denied = await httpJson(root + '/hire', 'POST', auth, { ...hireBody, purchaseId: 'browse-only' });
        assert.equal(denied.status, 403);
        assert.equal(denied.json.code, 'LABOR_BROWSE_ONLY');
        assert.equal((await httpJson(root + '/contracts', 'GET', auth)).json.total, 2);
      } finally { await browse.close(); }

      // Ensure computeLaborTermsDigest export stays valid for callers
      assert.equal(computeLaborTermsDigest(hired.json.contract.terms), termsDigest);
    });

    const trustedPem = ownerKp.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    panel = await bootPanel(userData, wsDir, trustedPem);

    await check('3. Real Panel HTTP: enforces paired operator consent on mutations & serves paginated Labor Market reads', async () => {
      const unpaired = await httpJson(`${panel!.baseUrl}/api/v1/labor-market/specialists`, 'POST', { Origin: panel!.baseUrl }, { specialistDid });
      assert.equal(unpaired.status, 403);
      assert.equal(unpaired.json.code, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED');

      const operator = { Origin: panel!.baseUrl, 'X-Agent-OS-Operator-Session': panel!.operatorSession };
      const reg = await httpJson(`${panel!.baseUrl}/api/v1/labor-market/specialists`, 'POST', operator, {
        specialistDid,
        displayName: 'Panel Specialist',
        payeeAddress: '4SpecPayee111111111111111111111111111111111111111',
        sellerOrigin: 'https://spec.example',
        supportedNetworks: ['ccd:testnet'],
        supportedAssetIds: ['CCD'],
        capabilities: ['eval'],
      });
      assert.equal(reg.status, 201, JSON.stringify(reg.json));

      const listed = await httpJson(`${panel!.baseUrl}/api/v1/labor-market/specialists`, 'GET', operator);
      assert.equal(listed.status, 200);
      assert.equal(listed.json.total, 1);

      // Sprint 37.7.4: placeholder all-zero commitment digest refused via real Panel HTTP
      const zeroCmt = await httpJson(`${panel!.baseUrl}/api/v1/labor-market/commitments`, 'POST', operator, {
        commitmentEvidenceId: 'cmt_panel_zero',
        criteriaHash: '0'.repeat(64),
        verifierContractSha256: vSha,
        evidenceRef: 'git:zero',
      });
      assert.equal(zeroCmt.status, 400);

      // Exercise the full Workbench path. An implicit author would strand an
      // otherwise valid delivery on criteria_timing_unproven after funding.
      const local = panel!.baseUrl + '/api/v1/labor-market';
      const cmt = { commitmentEvidenceId: 'cmt_desktop', criteriaHash: cHash, verifierContractSha256: vSha, evidenceRef: 'git:desktop' };
      assert.equal((await httpJson(local + '/commitments', 'POST', operator, cmt)).status, 400);
      const registered = await httpJson(local + '/commitments', 'POST', operator, { ...cmt, committedBy: ownerDid, committedAt: earlierIso });
      assert.equal(registered.status, 201);
      assert.equal(registered.json.commitment.committedBy, ownerDid);
      assert.notEqual(registered.json.commitment.committedAt, earlierIso);
      const proposal = {
        purchaseId: 'pur_desktop', principalDid: ownerDid, specialistDid, taskSpec: 'Deliver report',
        network: 'ccd:testnet', assetId: 'CCD', maxBudgetAtomic: '300', feeTerms: { maxFeeAtomic: '10' },
        expiresAt: futureIso, spendPolicy: makeSignedPolicy(ownerDid), payerAvailableAssetAtomic: '10000',
        verifierContract: verifier, criteriaHash: cHash, commitmentEvidenceId: cmt.commitmentEvidenceId,
        settlementPath: 'escrow_funding', settlementMode: 'simulated', arbitrators: [arb1Did], requiredArbitratorQuorum: 1,
      };
      for (const mismatch of [{ principalDid: arb1Did }, { criteriaHash: sha256('changed') }, { verifierContract: { ...verifier, id: 'changed' } }]) {
        assert.equal((await httpJson(local + '/hire', 'POST', operator, { ...proposal, ...mismatch })).status, 400);
      }
      const reserved = await httpJson(local + '/hire', 'POST', operator, proposal);
      assert.equal(reserved.status, 201, JSON.stringify(reserved.json));
      const target = local + '/contracts/' + reserved.json.contract.contractId;
      // Some Windows clocks can tick more slowly than the local requests.
      await new Promise(r => setTimeout(r, 30));
      assert.equal((await httpJson(target + '/fund', 'POST', operator, {
        operationId: 'op_desktop_fund', outcome: 'confirmed', lockRef: 'sim_desktop',
      })).status, 200);
      const artifact = Buffer.from('{"status":"verified"}');
      writeFileSync(join(wsDir, 'deliverable.json'), artifact);
      const settled = await httpJson(target + '/verify-and-settle', 'POST', operator, {
        operationId: 'op_desktop_verify', deliverableSha256: sha256(artifact), verifyActiveWorkspace: true,
      });
      assert.equal(settled.json.contract?.status, 'released', JSON.stringify(settled.json));

      // Page-2 pagination metadata check
      const page2 = await httpJson(`${panel!.baseUrl}/api/v1/labor-market/specialists?page=2&page_size=1`, 'GET', operator);
      assert.equal(page2.status, 200);
      assert.equal(page2.json.page, 2);
      assert.equal(page2.json.total, 1);
      assert.deepEqual(page2.json.data, []);

      // Caller cannot pass empty trustedArbitratorKeys array to bypass panel trust anchors
      const dispAttempt = await httpJson(`${panel!.baseUrl}/api/v1/labor-market/contracts/missing/resolve-dispute`, 'POST', operator, {
        operationId: 'op_bypass',
        decision: 'refund_buyer',
        sellerSharePct: 0,
        evidenceBundleSha256: 'a'.repeat(64),
        resolutionDigest: 'b'.repeat(64),
        authorityReceipts: [],
        trustedArbitratorKeys: [],
      });
      assert.equal(dispAttempt.status, 404);
    });

    await check('4. Real Panel HTTP: Hybrid Ed25519 + ML-DSA-65 Provenance Card preview, leak guard, separate sign/publish & PQ downgrade block', async () => {
      const operator = { Origin: panel!.baseUrl, 'X-Agent-OS-Operator-Session': panel!.operatorSession };

      // Unpaired sign refused
      const unpairedSign = await httpJson(`${panel!.baseUrl}/api/forge/provenance/sign`, 'POST', { Origin: panel!.baseUrl }, {});
      assert.equal(unpairedSign.status, 403);
      assert.equal(unpairedSign.json.code, 'CONTROLLER_OPERATOR_TOKEN_REQUIRED');

      // Private leak rejected fail-closed
      const leaked = await httpJson(`${panel!.baseUrl}/api/forge/provenance/preview`, 'POST', operator, {
        generationId: 'gen_1',
        modelFamily: 'qwen',
        baseModelRef: 'C:\\secret\\local\\model.gguf',
        recipeKind: 'sft-lora',
        hardwareTarget: 'rocm-8060s',
        gpuRunVerified: true,
        evalSummary: { passRatePct: 95, criticalRegressions: 0, qualificationTasksPassed: 19, qualificationTasksTotal: 20 },
        licenseSummary: 'Apache-2.0',
      });
      assert.equal(leaked.status, 400);
      assert.equal(leaked.json.code, PROVENANCE_ERROR_CODES.PRIVATE_DATA_LEAK);

      // Safe preview succeeds
      const preview = await httpJson(`${panel!.baseUrl}/api/forge/provenance/preview`, 'POST', operator, {
        generationId: 'gen_rocm_v1',
        modelFamily: 'qwen-coder',
        baseModelRef: 'pinned-base-model',
        recipeKind: 'sft-lora',
        hardwareTarget: 'rocm-8060s',
        gpuRunVerified: false,
        evalSummary: { passRatePct: 95, criticalRegressions: 0, qualificationTasksPassed: 19, qualificationTasksTotal: 20 },
        licenseSummary: 'Apache-2.0',
      });
      assert.equal(preview.status, 200, JSON.stringify(preview.json));

      assert.equal(preview.json.summary.evidenceLevel, 'local_simulation');
      const signTerms = computeProvenanceSignTermsDigest({
        generationId: preview.json.summary.generationId,
        summaryDigest: preview.json.summaryDigest,
      });
      const signingReceipt = signReceipt(ownerKp, ownerDid, 'req_sign_mpc', signTerms);

      const signUrl = panel!.baseUrl + '/api/forge/provenance/sign';
      const submit = (summary: unknown, decisionReceipt: unknown) =>
        httpJson(signUrl, 'POST', operator, { summary, decisionReceipt });
      const summary = preview.json.summary;
      // A paired client cannot turn a synthetic observation into measured evidence.
      for (const invalid of [
        { ...summary, evidenceLevel: undefined },
        { ...summary, evidenceLevel: 'measured' },
        { ...summary, workspaceId: 'private-marker' },
        { ...summary, evalSummary: { ...summary.evalSummary, sourceNote: 'private-marker' } },
      ]) {
        const rejected = await submit(invalid, signingReceipt);
        assert.equal(rejected.status, 400);
        assert.equal(rejected.json.code, PROVENANCE_ERROR_CODES.INVALID_SUMMARY);
      }
      const otherSigner = signReceipt(arb1Kp, arb1Did, 'other', signTerms);
      assert.equal((await submit(summary, otherSigner)).status, 403);
      assert.equal((await submit(summary, undefined)).status, 403);
      assert.equal((await submit({ ...summary, evalSummary: { ...summary.evalSummary, passRatePct: 95.125 } }, signingReceipt)).status, 403);
      assert.equal((await httpJson(panel!.baseUrl + '/api/forge/provenance/cards', 'GET', operator)).json.total, 0);

      // Sign creates DRAFT card (real ML-DSA-65 cosignature)
      const signed = await httpJson(`${panel!.baseUrl}/api/forge/provenance/sign`, 'POST', operator, {
        summary: preview.json.summary,
        decisionReceipt: signingReceipt,
      });
      assert.equal(signed.status, 201, JSON.stringify(signed.json));
      assert.equal(signed.json.card.publicationStatus, 'draft');
      assert.equal(signed.json.card.pqCosignature.algorithm, 'ML-DSA-65');

      const cardId = signed.json.card.summary.cardId;

      // Reusing signing receipt for publish MUST fail
      const reused = await httpJson(`${panel!.baseUrl}/api/forge/provenance/${cardId}/publish`, 'POST', operator, {
        publicationReceipt: signingReceipt,
      });
      assert.equal(reused.status, 403);
      assert.equal(reused.json.code, PROVENANCE_ERROR_CODES.PUBLISH_RECEIPT_INVALID);

      const publishUrl = panel!.baseUrl + '/api/forge/provenance/' + cardId + '/publish';
      assert.equal((await httpJson(publishUrl, 'POST', operator, {})).status, 403);

      // Separate publication receipt changes only local simulator state
      const pubTerms = computeProvenancePublishTermsDigest({
        cardId,
        generationId: preview.json.summary.generationId,
        summaryDigest: preview.json.summaryDigest,
      });
      const pubReceipt = signReceipt(ownerKp, ownerDid, 'req_pub_mpc', pubTerms);
      const wrongPublisher = signReceipt(arb1Kp, arb1Did, 'other-publish', pubTerms);
      assert.equal((await httpJson(publishUrl, 'POST', operator, { publicationReceipt: wrongPublisher })).status, 403);
      const published = await httpJson(`${panel!.baseUrl}/api/forge/provenance/${cardId}/publish`, 'POST', operator, {
        publicationReceipt: pubReceipt,
      });
      assert.equal(published.status, 200, JSON.stringify(published.json));
      assert.equal(published.json.card.publicationStatus, 'published');

      assert.equal((await submit(summary, signingReceipt)).status, 409, 'retry cannot replace published evidence');
      assert.equal((await httpJson(publishUrl, 'POST', operator, { publicationReceipt: pubReceipt })).status, 409);

      // Paginated cards list
      const listRes = await httpJson(`${panel!.baseUrl}/api/forge/provenance/cards?publicationStatus=published`, 'GET', operator);
      assert.equal(listRes.status, 200);
      assert.equal(listRes.json.total, 1);
      assert.equal(listRes.json.data[0].summary.cardId, cardId);

      // Full hybrid verification passes
      const verified = await httpJson(`${panel!.baseUrl}/api/forge/provenance/verify`, 'POST', operator, {
        card: published.json.card,
      });
      assert.equal(verified.status, 200, JSON.stringify(verified.json));
      assert.equal(verified.json.pqVerified, true);

      assert.equal(verified.json.evidenceLevel, 'local_simulation');
      const card = published.json.card;
      const concurrentPath = join(tmp, 'concurrent.json');
      const first = new ModelProvenanceStore(concurrentPath);
      const stale = new ModelProvenanceStore(concurrentPath);
      first.save(signed.json.card);
      const draftBytes = readFileSync(concurrentPath, 'utf8');
      assert.throws(() => stale.save(card), new RegExp(PROVENANCE_ERROR_CODES.STORE_UNAVAILABLE));
      assert.equal(readFileSync(concurrentPath, 'utf8'), draftBytes);
      writeFileSync(concurrentPath, '{"cards":');
      assert.throws(() => first.save(card), new RegExp(PROVENANCE_ERROR_CODES.STORE_UNAVAILABLE));
      assert.equal(readFileSync(concurrentPath, 'utf8'), '{"cards":');
      writeFileSync(concurrentPath, draftBytes);
      first.save(card);
      assert.deepEqual(new ModelProvenanceStore(concurrentPath).get(cardId), card);

      const verifyUrl = panel!.baseUrl + '/api/forge/provenance/verify';
      for (const changed of [
        { ...card, summary: { ...card.summary, evidenceLevel: undefined } },
        { ...card, summary: { ...card.summary, gpuRunVerified: true } },
        { ...card, signatureBase64Url: 'invalid' },
        { ...card, pqCosignature: { ...card.pqCosignature, signatureBase64Url: 'invalid' } },
        { ...card, pqCosignature: { ...card.pqCosignature, algorithm: 'unsupported' } },
      ]) {
        const result = await httpJson(verifyUrl, 'POST', operator, { card: changed });
        assert.equal(result.status, 400);
        assert.equal(result.json.valid, false);
      }

      // Stripping pqCosignature MUST fail closed with PQ_DOWNGRADE_REJECTED
      const downgraded = structuredClone(published.json.card);
      delete downgraded.pqCosignature;
      const downgradeCheck = await httpJson(`${panel!.baseUrl}/api/forge/provenance/verify`, 'POST', operator, {
        card: downgraded,
      });
      assert.equal(downgradeCheck.status, 400);
      assert.equal(downgradeCheck.json.code, PROVENANCE_ERROR_CODES.PQ_DOWNGRADE_REJECTED);

      // Exercise the real HTTP store across restart, including damaged evidence.
      const stored = join(userData, 'labor-market', 'provenance-cards.json');
      const restart = async (pem: string) => {
        const child = panel!.child;
        const stopped = new Promise<void>((resolve) => child.once('exit', () => resolve()));
        child.kill('SIGTERM');
        await stopped;
        panel = await bootPanel(userData, wsDir, pem);
        return { Origin: panel.baseUrl, 'X-Agent-OS-Operator-Session': panel.operatorSession };
      };
      const noTrust = await restart('');
      const recovered = await httpJson(noTrust.Origin + '/api/forge/provenance/cards?page=bad&page_size=NaN', 'GET', noTrust);
      assert.equal(recovered.json.page, 1);
      assert.equal(recovered.json.page_size, 20);
      assert.deepEqual(recovered.json.data, [card]);
      assert.equal((await httpJson(noTrust.Origin + '/api/forge/provenance/sign', 'POST', noTrust,
        { summary, decisionReceipt: signingReceipt })).status, 403);
      const original = readFileSync(stored, 'utf8');
      const invalidDraft = structuredClone(signed.json.card);
      invalidDraft.pqCosignature.signatureBase64Url = 'invalid';
      const invalidBytes = JSON.stringify({ cards: [invalidDraft] });
      writeFileSync(stored, invalidBytes);
      const corrupt = await restart(trustedPem);
      const refused = await httpJson(corrupt.Origin + '/api/forge/provenance/' + cardId + '/publish',
        'POST', corrupt, { publicationReceipt: pubReceipt });
      assert.equal(refused.status, 409);
      assert.equal(readFileSync(stored, 'utf8'), invalidBytes);
      writeFileSync(stored, '{"cards":');
      const damaged = await restart(trustedPem);
      assert.equal((await httpJson(damaged.Origin + '/api/forge/provenance/cards', 'GET', damaged)).status, 503);
      assert.equal((await httpJson(damaged.Origin + '/api/forge/provenance/sign', 'POST', damaged,
        { summary, decisionReceipt: signingReceipt })).status, 503);
      assert.equal(readFileSync(stored, 'utf8'), '{"cards":');
      writeFileSync(stored, original);
      const restored = await restart(trustedPem);
      assert.deepEqual((await httpJson(restored.Origin + '/api/forge/provenance/cards', 'GET', restored)).json.data, [card]);
    });

    await check('5. Provenance summaries preserve exact evaluation evidence and reject invalid measurements', async () => {
      const operator = { Origin: panel!.baseUrl, 'X-Agent-OS-Operator-Session': panel!.operatorSession };
      const normal = {
        generationId: 'gen_validation',
        modelFamily: 'qwen-coder',
        baseModelRef: 'pinned-base-model',
        recipeKind: 'sft-lora',
        hardwareTarget: 'rocm-8060s',
        gpuRunVerified: false,
        evalSummary: { passRatePct: 92.5, criticalRegressions: 0, qualificationTasksPassed: 19, qualificationTasksTotal: 20 },
        licenseSummary: 'Apache-2.0',
      };
      const preview = previewModelProvenanceSummary(normal);
      assert.deepEqual(preview.summary.evalSummary, normal.evalSummary);
      assert.equal(preview.summary.gpuRunVerified, false);
      const zero = previewModelProvenanceSummary({ ...normal, evalSummary: {
        passRatePct: 0, criticalRegressions: 0, qualificationTasksPassed: 0, qualificationTasksTotal: 0,
      } });
      assert.equal(zero.summary.evalSummary.qualificationTasksTotal, 0);
      for (const invalid of [
        { ...normal, evalSummary: { ...normal.evalSummary, passRatePct: 101 } },
        { ...normal, evalSummary: { ...normal.evalSummary, criticalRegressions: -1 } },
        { ...normal, evalSummary: { ...normal.evalSummary, qualificationTasksPassed: 20.5 } },
        { ...normal, evalSummary: { ...normal.evalSummary, qualificationTasksTotal: 18 } },
        { ...normal, gpuRunVerified: 'false' },
        { ...normal, licenseSummary: '' },
        { ...normal, issuedAt: 'not-a-date' },
        { ...normal, issuedAt: '2026-01-02T00:00:00.000Z', expiresAt: '2026-01-01T00:00:00.000Z' },
      ]) {
        const result = await httpJson(`${panel!.baseUrl}/api/forge/provenance/preview`, 'POST', operator, invalid);
        assert.equal(result.status, 400, JSON.stringify(result.json));
        assert.equal(result.json.code, PROVENANCE_ERROR_CODES.INVALID_SUMMARY);
      }

      const valid = await httpJson(`${panel!.baseUrl}/api/forge/provenance/preview`, 'POST', operator, normal);
      assert.equal(valid.status, 200, JSON.stringify(valid.json));
      assert.deepEqual(valid.json.summary.evalSummary, normal.evalSummary);
    });

    await check('6. Existing provenance store remains untouched if unreadable; pagination is finite', () => {
      const file = join(tmp, 'provenance-damaged.json');
      const original = '{"cards":';
      writeFileSync(file, original);
      const damaged = new ModelProvenanceStore(file);
      assert.throws(() => damaged.list(), new RegExp(PROVENANCE_ERROR_CODES.STORE_UNAVAILABLE));
      assert.equal(readFileSync(file, 'utf8'), original);

      const empty = new ModelProvenanceStore(join(tmp, 'provenance-empty.json'));
      assert.deepEqual(empty.list({ page: NaN, pageSize: NaN }), { data: [], total: 0, page: 1, page_size: 20 });
    });

    await check('7. Sprint 37.7.6: workspace-derived provenance, destination-bound publish, withdrawal history & publisher suspension cache invalidation', async () => {
      const operator = { Origin: panel!.baseUrl, 'X-Agent-OS-Operator-Session': panel!.operatorSession };
      const injected = await httpJson(`${panel!.baseUrl}/api/forge/provenance/preview`, 'POST', operator, {
        workspaceRecord: {
          generationId: 'gen_ws_verified_1',
          generationCompleted: true,
          servingArtifactSha256: sha256('serving-artifact-bytes'),
          modelFamily: 'qwen-coder',
          baseModelRef: 'pinned-base-model',
          recipeKind: 'sft-lora',
          hardwareTarget: 'rocm-8060s',
          gpuEvidenceVerified: false,
          qualificationPassed: 19,
          qualificationTotal: 20,
          criticalRegressions: 0,
          licenseSummary: 'Apache-2.0',
        },
      });
      assert.equal(injected.status, 400);
      const unknown = await httpJson(panel!.baseUrl + '/api/forge/provenance/preview', 'POST', operator,
        { workspaceAgentId: 'missing-agent' });
      assert.equal(unknown.status, 400);
      // Exercise the serializer independently. Its inputs are never accepted by the Panel.
      const projected = deriveWorkspaceModelProvenanceSummary({
        generationId: 'gen_private_marker', generationCompleted: true, servingArtifactSha256: sha256('artifact'),
        modelFamily: 'fixture', baseModelRef: 'fixture', recipeKind: 'sft-lora', hardwareTarget: 'cpu',
        gpuEvidenceVerified: false, qualificationPassed: 19, qualificationTotal: 20, criticalRegressions: 0,
        licenseSummary: 'test fixture',
      });
      assert.equal(projected.summary.evalSummary.passRatePct, 95);
      assert.equal(JSON.stringify(projected).includes('gen_private_marker'), false);
      const fakeReceipt = signReceipt(ownerKp, ownerDid, 'fake_ws', computeProvenanceSignTermsDigest({
        generationId: projected.summary.generationId, summaryDigest: projected.summaryDigest,
      }));
      assert.equal((await httpJson(panel!.baseUrl + '/api/forge/provenance/sign', 'POST', operator,
        { summary: projected.summary, decisionReceipt: fakeReceipt, workspaceAgentId: 'missing-agent' })).status, 400);
      const wsPreview = await httpJson(panel!.baseUrl + '/api/forge/provenance/preview', 'POST', operator, {
        generationId: 'fixture', modelFamily: 'fixture', baseModelRef: 'local', recipeKind: 'sft', hardwareTarget: 'cpu',
        gpuRunVerified: false, evalSummary: projected.summary.evalSummary, licenseSummary: 'test fixture',
      });
      assert.equal(wsPreview.json.summary.evidenceLevel, 'local_simulation');

      // Zero denominator & incomplete generation rejected
      assert.throws(() => deriveWorkspaceModelProvenanceSummary({
        generationId: 'gen_incomplete',
        generationCompleted: false,
        servingArtifactSha256: sha256('a'),
        modelFamily: 'qwen',
        baseModelRef: 'base',
        recipeKind: 'sft',
        hardwareTarget: 'cpu',
        gpuEvidenceVerified: false,
        qualificationPassed: 0,
        qualificationTotal: 1,
        criticalRegressions: 0,
        licenseSummary: 'Apache-2.0',
      }), new RegExp(PROVENANCE_ERROR_CODES.INVALID_SUMMARY));

      // Sign draft
      const signTerms = computeProvenanceSignTermsDigest({
        generationId: wsPreview.json.summary.generationId,
        summaryDigest: wsPreview.json.summaryDigest,
      });
      const signed = await httpJson(`${panel!.baseUrl}/api/forge/provenance/sign`, 'POST', operator, {
        summary: wsPreview.json.summary,
        decisionReceipt: signReceipt(ownerKp, ownerDid, 'req_ws_sign', signTerms),
      });
      assert.equal(signed.status, 201, JSON.stringify(signed.json));
      const cid = signed.json.card.summary.cardId;

      // Destination-bound publish: receipt for destination A MUST fail for destination B
      const destATerms = computeProvenancePublishTermsDigest({
        cardId: cid,
        generationId: wsPreview.json.summary.generationId,
        summaryDigest: wsPreview.json.summaryDigest,
        destination: 'https://registry-a.example',
      });
      const destAReceipt = signReceipt(ownerKp, ownerDid, 'req_pub_a', destATerms);
      const wrongDest = await httpJson(`${panel!.baseUrl}/api/forge/provenance/${cid}/publish`, 'POST', operator, {
        destination: 'https://registry-b.example',
        publicationReceipt: destAReceipt,
      });
      assert.equal(wrongDest.status, 403);
      assert.equal(wrongDest.json.code, PROVENANCE_ERROR_CODES.PUBLISH_RECEIPT_INVALID);

      const pubOk = await httpJson(`${panel!.baseUrl}/api/forge/provenance/${cid}/publish`, 'POST', operator, {
        destination: 'https://registry-a.example',
        publicationReceipt: destAReceipt,
      });
      assert.equal(pubOk.status, 200, JSON.stringify(pubOk.json));
      const cacheBefore = pubOk.json.storeCacheVersion;
      assert.equal(pubOk.json.card.publishedDestination, 'https://registry-a.example');

      // Withdraw card with separate receipt; verify signed history preserved & cache version bumped
      const wTerms = computeProvenanceWithdrawTermsDigest({
        cardId: cid,
        generationId: wsPreview.json.summary.generationId,
        summaryDigest: wsPreview.json.summaryDigest,
        reason: 'Superseded by newer qualification run',
      });
      const withdrawn = await httpJson(`${panel!.baseUrl}/api/forge/provenance/${cid}/withdraw`, 'POST', operator, {
        reason: 'Superseded by newer qualification run',
        withdrawalReceipt: signReceipt(ownerKp, ownerDid, 'req_withdraw_1', wTerms),
      });
      assert.equal(withdrawn.status, 200, JSON.stringify(withdrawn.json));
      assert.equal(withdrawn.json.card.publicationStatus, 'withdrawn');
      assert.equal(withdrawn.json.card.signatureBase64Url, signed.json.card.signatureBase64Url);
      assert.ok(withdrawn.json.storeCacheVersion > cacheBefore);

      const stale = await httpJson(panel!.baseUrl + '/api/forge/provenance/verify', 'POST', operator, {
        card: pubOk.json.card,
      });
      assert.equal(stale.status, 400);
      assert.equal(stale.json.code, PROVENANCE_ERROR_CODES.ALREADY_WITHDRAWN);

      // Verify with rejectWithdrawn: true fails closed
      const verWithdrawn = await httpJson(`${panel!.baseUrl}/api/forge/provenance/verify`, 'POST', operator, {
        card: withdrawn.json.card,
        rejectWithdrawn: true,
      });
      assert.equal(verWithdrawn.status, 400);
      assert.equal(verWithdrawn.json.code, PROVENANCE_ERROR_CODES.ALREADY_WITHDRAWN);

      // Publisher moderation: suspended publisher invalidates cached claims
      const modStore = new PublisherModerationStore({ dbPath: join(tmp, 'mod-3776.sqlite') });
      try {
        const pubAddr = AccountAddress.fromBuffer(Uint8Array.from({ length: 32 }, (_, i) => (i + 77) & 0xff).buffer).address;
        const pubDid = `did:ccd:mainnet:${pubAddr}`;
        const initial = modStore.assertPublisherClaimFresh(pubDid, 0);
        assert.equal(initial.allowed, true);
        const suspended = modStore.suspendPublisher({
          actorDid: FIXED_PLATFORM_ADMIN_MAINNET_DID,
          targetDid: pubDid,
          confirmTargetDid: pubDid,
          expectedRevision: 0,
          idempotencyKey: 'mod_susp_3776',
          reasonCode: 'policy_review',
          caseRef: 'CASE-3776',
        });
        assert.equal(suspended.ok, true);
        const after = modStore.assertPublisherClaimFresh(pubDid, 0);
        assert.equal(after.allowed, false);
        assert.equal(after.code, 'PUBLISHER_SUSPENDED');
      } finally {
        modStore.close();
      }
    });

    console.log(`\nverify-phase37-labor-market-and-provenance: ${passed} passed, 0 failed\n`);
  } finally {
    if (panel) panel.child.kill('SIGTERM');
    await lobby.close();
    coordinator.close();
    rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
