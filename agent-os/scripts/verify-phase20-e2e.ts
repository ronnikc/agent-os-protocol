// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Integrated Phase 20 End-to-End Verification Gate (`AO-20F`).
 *
 * Proves the complete Phase 20 (`v3.0.0`) Open Protocol & Enterprise Fleet stack
 * end-to-end offline:
 *   1. Sprint 20.0.0 — Open Protocol v1.0 Conformance Suite (all 18 positive & negative
 *      golden vectors pass with deterministic SHA-256 report digest).
 *   2. Sprint 20.1.0 — 3-level Hierarchical `DelegationChain` attenuation inside
 *      `ExecutionGovernancePipeline`, root-human attribution in exported `.agent-os-audit.json`,
 *      and instant cascading revocation (`DELEGATION_CHAIN_REVOKED`).
 *   3. Sprint 20.2.0 — Signed `OrgFleetPolicyEnvelope` distribution over live Lobby HTTP
 *      (`PUT/GET /api/v1/fleet/policy`), `WorkstationFleetPolicyEnforcer`, `FLEET_EMERGENCY_HALT`,
 *      and non-custodial employee receipt invariant (`ORG_ADMIN_CANNOT_SIGN_FOR_EMPLOYEE`).
 *   4. Sprint 20.3.0 — Pure W3C WebCrypto `apps/auditor-portal/verifier.mjs` verification of
 *      exported `GovernanceAuditBundle` + EU AI Act `ComplianceEvidencePack`, plus zero-egress
 *      `agent-os airgap bundle|verify` round-trip & `SECRET_MATERIAL_FORBIDDEN` block.
 *   5. Sprint 20.4.0 — Live Polyglot TypeScript + Python byte-identical Open Protocol v1.0
 *      digest parity against `spec/v1/vectors/conformance-vectors-v1.json` + Go & Rust SDK checks.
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
  DelegationRevocationRegistry,
  ExecutionGovernancePipeline,
  exportComplianceEvidencePack,
  issueChildDelegation,
  issueRootHumanDelegation,
  revokeDelegationNode,
  signDecisionReceiptEd25519,
  verifyGovernanceAuditBundle,
  type GovernanceAuditBundle,
  type RequestTermsDigestInput,
} from '@agent-os-protocol/protocol-core';
import {
  FLEET_EMERGENCY_HALT_CODE,
  InMemoryLobbyStore,
  OrgPolicyDistributor,
  signOrgFleetPolicyEnvelope,
  startLobbyServer,
  verifyNonCustodialEmployeeReceipt,
  WorkstationFleetPolicyEnforcer,
} from '@agent-os/lobby-server';
import {
  CONFORMANCE_REPORT_SCHEMA,
  runProtocolConformanceSuite,
} from '../../packages/conformance/src/index.js';
// @ts-expect-error Pure browser ESM module without ambient .d.ts
import { verifyAnyAuditArtifactWebCrypto } from '../../apps/auditor-portal/verifier.mjs';
import {
  AirgapSecretError,
  createAirgapBundle,
  SECRET_MATERIAL_FORBIDDEN_CODE,
  verifyAirgapBundle,
} from './airgap-cli.js';

function detectPythonCommand(): string | null {
  const candidates = process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python'];
  for (const cmd of candidates) {
    try {
      const out = execFileSync(cmd, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      if (/Python 3\./i.test(out)) return cmd;
    } catch {
      // try next
    }
  }
  return null;
}

async function main(): Promise<void> {
  let passed = 0;
  const check = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
    await fn();
    passed += 1;
    console.log(`  PASS ${name}`);
  };

  console.log('Phase 20 Integrated E2E Gate (Sprint 20.5.0 / AO-20F)\n');

  const root = resolve(process.cwd());
  const specDir = join(root, 'spec', 'v1');

  // 1. Sprint 20.0.0 — Open Protocol v1.0 Conformance Suite
  await check('1. Sprint 20.0.0 — Open Protocol v1.0 Conformance Suite (all 18 vectors deterministic)', async () => {
    const r1 = await runProtocolConformanceSuite({ specDir });
    const r2 = await runProtocolConformanceSuite({ specDir });
    assert.equal(r1.schema, CONFORMANCE_REPORT_SCHEMA);
    assert.equal(r1.ok, true, `Conformance failed: ${JSON.stringify(r1.results.filter((x) => !x.passed))}`);
    assert.equal(r1.failed, 0);
    assert.ok(r1.totalVectors >= 18, `Expected >= 18 vectors, got ${r1.totalVectors}`);
    assert.equal(r1.reportSha256, r2.reportSha256);
  });

  // Shared artifacts flowing across Sprint 20.1.0 -> 20.3.0
  const humanKey = generateKeyPairSync('ed25519');
  const bossKey = generateKeyPairSync('ed25519');
  const specialistKey = generateKeyPairSync('ed25519');
  const rootHumanDid = 'did:ccd:mainnet:cred:phase20-e2e-root';
  const bossDid = 'did:ccd:mainnet:agent:phase20-e2e-boss';
  const specialistDid = 'did:ccd:mainnet:agent:phase20-e2e-specialist';
  const externalDid = 'did:ccd:mainnet:agent:phase20-e2e-external';

  let exportedAuditBundle: GovernanceAuditBundle | null = null;

  // 2. Sprint 20.1.0 — 3-level Hierarchical DelegationChain + Pipeline + Cascading Revocation
  await check('2. Sprint 20.1.0 — 3-level DelegationChain attenuation, audit attribution & cascading revocation', async () => {
    const now = Date.now();
    const rootChain = issueRootHumanDelegation({
      rootHumanDid,
      delegateDid: bossDid,
      maxDelegationDepth: 2,
      capabilities: {
        allowedActions: ['repo.read', 'browser.inspect', 'x402.pay'],
        allowedOrigins: ['https://checkout.fizzl.eu'],
        maxSpendUsd: 50,
        expiresAt: new Date(now + 4 * 3600_000).toISOString(),
      },
      privateKey: humanKey.privateKey,
      publicKey: humanKey.publicKey,
    });

    const specialistChain = issueChildDelegation({
      parentChain: rootChain,
      delegateDid: specialistDid,
      parentSpentUsd: 5,
      capabilities: {
        allowedActions: ['browser.inspect', 'x402.pay'],
        allowedOrigins: ['https://checkout.fizzl.eu'],
        maxSpendUsd: 30,
        expiresAt: new Date(now + 2 * 3600_000).toISOString(),
      },
      parentPrivateKey: bossKey.privateKey,
      parentPublicKey: bossKey.publicKey,
    });

    const externalChain = issueChildDelegation({
      parentChain: specialistChain,
      delegateDid: externalDid,
      parentSpentUsd: 5,
      capabilities: {
        allowedActions: ['x402.pay'],
        allowedOrigins: ['https://checkout.fizzl.eu'],
        maxSpendUsd: 15,
        expiresAt: new Date(now + 1 * 3600_000).toISOString(),
      },
      parentPrivateKey: specialistKey.privateKey,
      parentPublicKey: specialistKey.publicKey,
    });

    const revocations = new DelegationRevocationRegistry();
    const pipeline = new ExecutionGovernancePipeline({
      organizationId: 'org-p20-e2e',
      lobbyId: 'lobby-p20-e2e',
      agentId: externalDid,
      delegationChain: externalChain,
      delegationRevocations: revocations,
    });

    // Authorized delegated call succeeds with rootHumanDid & chainDigest attribution
    const allowed = await pipeline.execute({
      callerKind: 'custom',
      action: 'x402.pay',
      resource: 'https://checkout.fizzl.eu/pay',
      amountUsd: 10,
      terms: { amountUsd: 10 },
      execute: () => ({ settled: true }),
    });
    assert.equal(allowed.ok, true);
    assert.equal(allowed.trace.rootHumanDid, rootHumanDid);
    assert.equal(allowed.trace.delegationChainDigest, externalChain.chainDigest);

    // Revoking mid-chain node immediately invalidates depth-2 external child
    revokeDelegationNode(revocations, specialistChain.links[1].linkId, 'phase20-e2e-cascade-test');

    const revoked = await pipeline.execute({
      callerKind: 'custom',
      action: 'x402.pay',
      resource: 'https://checkout.fizzl.eu/pay',
      amountUsd: 10,
      terms: { amountUsd: 10 },
      execute: () => ({ settled: true }),
    });
    assert.equal(revoked.ok, false);
    if (!revoked.ok) {
      assert.equal(revoked.code, 'DELEGATION_CHAIN_REVOKED');
      assert.equal(revoked.refusal?.rootHumanDid, rootHumanDid);
    }

    const { auditBundle } = pipeline.exportEvidence('eu-ai-act');
    const bundleVerify = verifyGovernanceAuditBundle(auditBundle);
    assert.equal(bundleVerify.valid, true);
    assert.equal(
      auditBundle.capabilityRefusals?.some(
        (r) => r.rootHumanDid === rootHumanDid && r.delegationChainDigest === externalChain.chainDigest,
      ),
      true,
    );
    exportedAuditBundle = auditBundle;
  });

  // 3. Sprint 20.2.0 — Signed OrgFleetPolicyEnvelope + FLEET_EMERGENCY_HALT + Non-Custodial Invariant
  await check('3. Sprint 20.2.0 — Signed OrgFleetPolicyEnvelope, FLEET_EMERGENCY_HALT & non-custodial check', async () => {
    const orgAdminKey = generateKeyPairSync('ed25519');
    const orgAdminPubPem = orgAdminKey.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const orgId = 'org-p20-fleet';
    const orgAdminDid = 'did:ccd:mainnet:cred:p20-org-admin';
    const distributor = new OrgPolicyDistributor();
    distributor.registerTrustedOrgKey(orgId, orgAdminPubPem);

    const lobby = await startLobbyServer({
      port: 0,
      store: new InMemoryLobbyStore(),
      orgPolicyDistributor: distributor,
    });
    const baseUrl = `http://127.0.0.1:${lobby.port}`;

    try {
      const now = Date.now();
      const expiresAt = new Date(now + 24 * 3600_000).toISOString();

      const policyV1 = signOrgFleetPolicyEnvelope({
        body: {
          orgId,
          version: 1,
          issuerDid: orgAdminDid,
          issuedAt: new Date(now).toISOString(),
          expiresAt,
          allowedProviders: ['anthropic', 'ollama'],
          minimumSandboxTier: 'os-native-strict',
          maxDelegationDepth: 2,
          emergencyHalt: { active: false },
        },
        privateKey: orgAdminKey.privateKey,
        publicKey: orgAdminKey.publicKey,
      });

      const putV1 = await fetch(`${baseUrl}/api/v1/fleet/policy`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ policy: policyV1 }),
      });
      assert.equal(putV1.status, 200);

      const getV1 = await fetch(`${baseUrl}/api/v1/fleet/policy?orgId=${encodeURIComponent(orgId)}`);
      assert.equal(getV1.status, 200);
      const { policy: fetchedV1 } = (await getV1.json()) as { policy: typeof policyV1 };

      const enforcer = new WorkstationFleetPolicyEnforcer({
        orgId,
        trustedIssuerPublicKeyPem: orgAdminPubPem,
      });
      assert.equal(enforcer.applySignedPolicy(fetchedV1).valid, true);
      assert.equal(
        enforcer.evaluateExecution({ provider: 'anthropic', sandboxTier: 'os-native-strict', delegationDepth: 2 }).allowed,
        true,
      );

      // Push FLEET_EMERGENCY_HALT v2
      const policyV2 = signOrgFleetPolicyEnvelope({
        body: {
          orgId,
          version: 2,
          issuerDid: orgAdminDid,
          issuedAt: new Date(now + 1000).toISOString(),
          expiresAt,
          allowedProviders: ['anthropic', 'ollama'],
          minimumSandboxTier: 'os-native-strict',
          maxDelegationDepth: 2,
          emergencyHalt: {
            active: true,
            reason: 'phase20-e2e-drill',
            triggeredAt: new Date(now + 1000).toISOString(),
          },
        },
        privateKey: orgAdminKey.privateKey,
        publicKey: orgAdminKey.publicKey,
      });
      const putV2 = await fetch(`${baseUrl}/api/v1/fleet/policy`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ policy: policyV2 }),
      });
      assert.equal(putV2.status, 200);
      assert.equal(enforcer.applySignedPolicy(policyV2).valid, true);

      const haltCheck = enforcer.evaluateExecution({ provider: 'anthropic', sandboxTier: 'os-native-strict' });
      assert.equal(haltCheck.allowed, false);
      if (!haltCheck.allowed) assert.equal(haltCheck.code, FLEET_EMERGENCY_HALT_CODE);

      // Non-custodial invariant: org admin key cannot sign an employee receipt
      const employeeDid = 'did:ccd:mainnet:cred:employee-alice';
      const employeeTermsDigest = computeRequestTermsDigest({
        title: 'Employee Prod Deploy',
        category: 'approval',
        terms: { env: 'prod' },
      });
      const forgedByAdmin = signDecisionReceiptEd25519(
        buildDecisionReceiptPayload({
          request_id: 'req-forged-p20',
          lobby_id: 'lobby-p20-fleet',
          decision: 'approved',
          agent_id: 'deploy-agent',
          terms_digest: employeeTermsDigest,
          decided_by: employeeDid,
          decided_at: new Date().toISOString(),
        }),
        {
          privateKey: orgAdminKey.privateKey,
          publicKey: orgAdminKey.publicKey,
          signerId: employeeDid,
        },
      );
      const nonCustodial = verifyNonCustodialEmployeeReceipt({
        receipt: forgedByAdmin,
        expectedEmployeeDid: employeeDid,
        expectedEmployeePublicKeyPem: humanKey.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        expectedTermsDigest: employeeTermsDigest,
      });
      assert.equal(nonCustodial.valid, false);
      assert.equal(nonCustodial.code, 'ORG_ADMIN_CANNOT_SIGN_FOR_EMPLOYEE');
    } finally {
      lobby.httpServer.closeAllConnections?.();
      await lobby.close();
    }
  });

  // 4. Sprint 20.3.0 — Browser Auditor Portal pure WebCrypto + Air-Gapped Bundle round-trip
  await check('4. Sprint 20.3.0 — Browser Auditor Portal WebCrypto & Air-Gap Bundle zero-egress round-trip', async () => {
    assert.ok(exportedAuditBundle);
    const auditRes = await verifyAnyAuditArtifactWebCrypto(exportedAuditBundle);
    assert.equal(auditRes.valid, true, `Auditor Portal rejected authentic audit bundle: ${auditRes.errors?.join('; ')}`);

    const compliancePack = exportComplianceEvidencePack({
      framework: 'eu-ai-act',
      organizationId: 'org-p20-e2e',
      auditBundle: exportedAuditBundle,
    });
    const packRes = await verifyAnyAuditArtifactWebCrypto(compliancePack);
    assert.equal(packRes.valid, true, `Auditor Portal rejected compliance pack: ${packRes.errors?.join('; ')}`);

    // Air-gap bundle create + verify + SECRET_MATERIAL_FORBIDDEN block
    const tmp = mkdtempSync(join(tmpdir(), 'agent-os-p20-e2e-'));
    try {
      const outDir = join(tmp, 'bundle');
      const auditPath = join(tmp, 'audit.json');
      writeFileSync(auditPath, JSON.stringify(exportedAuditBundle, null, 2), 'utf8');
      const created = createAirgapBundle({
        outDir,
        includeFiles: [{ srcPath: auditPath }],
      });
      assert.ok(created.manifest.files.length >= 8);
      const verified = verifyAirgapBundle(outDir);
      assert.equal(verified.valid, true, `Airgap verify failed: ${verified.errors.join('; ')}`);

      // Secret file must be blocked fail-closed
      const secretPath = join(tmp, '.env');
      writeFileSync(secretPath, 'OPENAI_API_KEY=sk-proj-secret1234567890abcdefghijklmnop\n', 'utf8');
      assert.throws(
        () => createAirgapBundle({ outDir: join(tmp, 'bad-bundle'), includeFiles: [{ srcPath: secretPath }] }),
        (err: unknown) => err instanceof AirgapSecretError && err.code === SECRET_MATERIAL_FORBIDDEN_CODE,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // 5. Sprint 20.4.0 — Polyglot TS + Python digest parity & Go + Rust SDK conformance artifacts
  await check('5. Sprint 20.4.0 — Polyglot TS + Python live digest parity & Go + Rust SDK manifests', () => {
    const vectorsPath = join(specDir, 'vectors', 'conformance-vectors-v1.json');
    const vectorsDoc = JSON.parse(readFileSync(vectorsPath, 'utf8')) as {
      vectors: Array<{
        id: string;
        kind: string;
        expectValid: boolean;
        input: { request?: RequestTermsDigestInput; expectedTermsDigest?: string };
      }>;
    };
    const termsVec = vectorsDoc.vectors.find((v) => v.kind === 'terms-digest' && v.expectValid);
    assert.ok(termsVec?.input.request && termsVec.input.expectedTermsDigest);

    const tsDigest = computeRequestTermsDigest(termsVec.input.request);
    assert.equal(tsDigest, termsVec.input.expectedTermsDigest);

    const pythonCmd = detectPythonCommand();
    assert.ok(pythonCmd, 'Python 3.10+ required to verify live polyglot parity');
    const pySdkPath = join(root, 'sdks', 'python', 'agent_os_bridge');
    const pyScript = `
import json, sys
sys.path.insert(0, ${JSON.stringify(pySdkPath)})
from agent_os_bridge.client import AgentOsGovernanceClient
inp = json.loads(${JSON.stringify(JSON.stringify(termsVec.input.request))})
print(AgentOsGovernanceClient.compute_protocol_terms_digest(inp))
`;
    const pyDigest = execFileSync(pythonCmd, ['-c', pyScript], { encoding: 'utf8' }).trim();
    assert.equal(pyDigest, tsDigest, 'Python and TypeScript terms_digest diverged');

    // Go & Rust SDK manifests and golden-vector test suites exist
    assert.equal(existsSync(join(root, 'sdks', 'go', 'agentosbridge', 'bridge.go')), true);
    assert.equal(existsSync(join(root, 'sdks', 'go', 'agentosbridge', 'bridge_test.go')), true);
    assert.equal(existsSync(join(root, 'sdks', 'rust', 'agent-os-bridge', 'Cargo.toml')), true);
    assert.equal(existsSync(join(root, 'sdks', 'rust', 'agent-os-bridge', 'src', 'lib.rs')), true);
  });

  console.log(`\nALL ${passed}/5 PHASE 20 INTEGRATED E2E CHECKS PASSED.`);
}

main().catch((err) => {
  console.error('\nFAIL:', err instanceof Error ? err.stack ?? err.message : err);
  process.exit(1);
});
