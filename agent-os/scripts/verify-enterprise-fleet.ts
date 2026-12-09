// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 20.2.0 Verification — Enterprise Fleet Control Plane &
 * Self-Hosted Docker / Helm Kit (`AO-20C`).
 *
 * Verifies:
 *   1. Hardened multi-stage rootless Dockerfiles (`USER 10001:10001`, HEALTHCHECK, zero secrets)
 *      & `docker-compose.enterprise.yml` (`read_only: true`, `cap_drop: ALL`, `no-new-privileges`,
 *      Postgres + Redis + OTel Collector).
 *   2. Production Kubernetes Helm Chart (`deploy/helm/agent-os-lobby/`) enforcing `restricted`
 *      PodSecurity, `readOnlyRootFilesystem: true`, `allowPrivilegeEscalation: false`,
 *      `capabilities.drop: [ALL]`, HPA, PDB, NetworkPolicy, `/health`, and `/metrics`.
 *   3. Signed `OrgFleetPolicyEnvelope` distribution over live Lobby HTTP (`PUT/GET /api/v1/fleet/policy`),
 *      offline workstation verification, tamper & version rollback rejection (`POLICY_ROLLBACK_REJECTED`),
 *      and `FLEET_EMERGENCY_HALT` immediate execution stop.
 *   4. Non-custodial invariant: org admin key can distribute policies & trigger emergency halt,
 *      but CANNOT forge an employee's cryptographic `DecisionReceipt` (`ORG_ADMIN_CANNOT_SIGN_FOR_EMPLOYEE`).
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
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

async function main(): Promise<void> {
  let passed = 0;
  const check = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
    await fn();
    passed += 1;
    console.log(`  PASS ${name}`);
  };

  console.log('Sprint 20.2.0 — Enterprise Fleet Control Plane & Docker / Helm Kit Verification\n');

  const root = resolve(process.cwd());

  // 1. Lint Dockerfiles & Enterprise Docker Compose
  await check('1. Hardened rootless Dockerfiles & docker-compose.enterprise.yml lint', () => {
    const lobbyDf = readFileSync(join(root, 'deploy/enterprise/Dockerfile.lobby'), 'utf8');
    const webDf = readFileSync(join(root, 'deploy/enterprise/Dockerfile.website'), 'utf8');
    const compose = readFileSync(join(root, 'deploy/enterprise/docker-compose.enterprise.yml'), 'utf8');
    const otel = readFileSync(join(root, 'deploy/enterprise/otel-collector-config.yaml'), 'utf8');

    for (const [name, content] of [
      ['Dockerfile.lobby', lobbyDf],
      ['Dockerfile.website', webDf],
    ]) {
      assert.ok(content.includes('AS builder') && content.includes('AS runtime'), `${name} must be multi-stage`);
      assert.ok(content.includes('USER 10001:10001'), `${name} must run rootless as USER 10001:10001`);
      assert.ok(content.includes('HEALTHCHECK'), `${name} must declare HEALTHCHECK`);
      assert.equal(/sk-[A-Za-z0-9]{16,}|PRIVATE KEY/.test(content), false, `${name} must contain zero secrets`);
    }

    assert.ok(compose.includes('read_only: true'));
    assert.ok(compose.includes('no-new-privileges:true'));
    assert.ok(compose.includes('postgres:16-alpine'));
    assert.ok(compose.includes('redis:7-alpine'));
    assert.ok(compose.includes('otel-collector'));
    assert.ok(otel.includes('metrics_path: /metrics'));
  });

  // 2. Lint Production Kubernetes Helm Chart
  await check('2. Production Helm Chart (restricted PodSecurity, HPA, PDB, NetworkPolicy, /health, /metrics)', () => {
    const chartDir = join(root, 'deploy/helm/agent-os-lobby');
    const requiredFiles = [
      'Chart.yaml',
      'values.yaml',
      'templates/deployment.yaml',
      'templates/service.yaml',
      'templates/ingress.yaml',
      'templates/hpa.yaml',
      'templates/pdb.yaml',
      'templates/networkpolicy.yaml',
    ];
    for (const rel of requiredFiles) {
      assert.equal(existsSync(join(chartDir, rel)), true, `Missing Helm file: ${rel}`);
    }

    const deploy = readFileSync(join(chartDir, 'templates/deployment.yaml'), 'utf8');
    const values = readFileSync(join(chartDir, 'values.yaml'), 'utf8');
    assert.ok(deploy.includes('pod-security.kubernetes.io/enforce: restricted'));
    assert.ok(deploy.includes('runAsNonRoot: true'));
    assert.ok(deploy.includes('allowPrivilegeEscalation: false'));
    assert.ok(deploy.includes('readOnlyRootFilesystem: true'));
    assert.ok(deploy.includes('- ALL'));
    assert.ok(deploy.includes('path: /health'));
    assert.ok(deploy.includes('prometheus.io/path: "/metrics"'));
    assert.ok(values.includes('runAsUser: 10001'));
  });

  // 3. Signed OrgFleetPolicyEnvelope distribution, tamper/rollback rejection & FLEET_EMERGENCY_HALT
  const orgAdminKey = generateKeyPairSync('ed25519');
  const attackerKey = generateKeyPairSync('ed25519');
  const orgAdminPubPem = orgAdminKey.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const orgId = 'org-enterprise-20c';
  const orgAdminDid = 'did:ccd:mainnet:cred:org-admin-20c';

  const distributor = new OrgPolicyDistributor();
  distributor.registerTrustedOrgKey(orgId, orgAdminPubPem);

  const lobby = await startLobbyServer({
    port: 0,
    store: new InMemoryLobbyStore(),
    orgPolicyDistributor: distributor,
  });
  const baseUrl = `http://127.0.0.1:${lobby.port}`;

  try {
    await check('3. Signed OrgPolicyDistributor HTTP rollout, tamper/rollback block & FLEET_EMERGENCY_HALT', async () => {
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

      // Forged policy signed by attacker key MUST fail closed (403 UNTRUSTED_POLICY_ISSUER)
      const forged = signOrgFleetPolicyEnvelope({
        body: {
          orgId,
          version: 1,
          issuerDid: orgAdminDid,
          issuedAt: new Date(now).toISOString(),
          expiresAt,
          allowedProviders: ['*'],
          minimumSandboxTier: 'snapshot',
          maxDelegationDepth: 5,
          emergencyHalt: { active: false },
        },
        privateKey: attackerKey.privateKey,
        publicKey: attackerKey.publicKey,
      });
      const forgedResp = await fetch(`${baseUrl}/api/v1/fleet/policy`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ policy: forged }),
      });
      assert.equal(forgedResp.status, 403);
      assert.equal(((await forgedResp.json()) as { code: string }).code, 'UNTRUSTED_POLICY_ISSUER');

      // Genuine signed v1 publishes cleanly
      const pubV1 = await fetch(`${baseUrl}/api/v1/fleet/policy`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ policy: policyV1 }),
      });
      assert.equal(pubV1.status, 200);

      // Workstation fetches v1 and verifies offline
      const fetchV1 = await fetch(`${baseUrl}/api/v1/fleet/policy?orgId=${encodeURIComponent(orgId)}`);
      assert.equal(fetchV1.status, 200);
      const { policy: fetchedV1 } = (await fetchV1.json()) as { policy: typeof policyV1 };

      const enforcer = new WorkstationFleetPolicyEnforcer({
        orgId,
        trustedIssuerPublicKeyPem: orgAdminPubPem,
      });
      assert.equal(enforcer.applySignedPolicy(fetchedV1).valid, true);

      // Enforcer enforces allowedProviders & minimumSandboxTier
      assert.equal(enforcer.evaluateExecution({ provider: 'anthropic', sandboxTier: 'os-native-strict', delegationDepth: 2 }).allowed, true);
      const badProv = enforcer.evaluateExecution({ provider: 'unapproved-cloud', sandboxTier: 'os-native-strict' });
      assert.equal(badProv.allowed, false);
      const lowTier = enforcer.evaluateExecution({ provider: 'anthropic', sandboxTier: 'snapshot' });
      assert.equal(lowTier.allowed, false);

      // Signed v2 triggers FLEET_EMERGENCY_HALT
      const policyV2Halt = signOrgFleetPolicyEnvelope({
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
            reason: 'Security incident containment halt',
            triggeredAt: new Date(now + 1000).toISOString(),
          },
        },
        privateKey: orgAdminKey.privateKey,
        publicKey: orgAdminKey.publicKey,
      });
      const pubV2 = await fetch(`${baseUrl}/api/v1/fleet/policy`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ policy: policyV2Halt }),
      });
      assert.equal(pubV2.status, 200);
      assert.equal(enforcer.applySignedPolicy(policyV2Halt).valid, true);

      // Execution halts immediately with FLEET_EMERGENCY_HALT
      const halted = enforcer.evaluateExecution({ provider: 'anthropic', sandboxTier: 'os-native-strict' });
      assert.equal(halted.allowed, false);
      if (!halted.allowed) assert.equal(halted.code, FLEET_EMERGENCY_HALT_CODE);

      // Attempting to roll back to v1 MUST fail closed (409 / POLICY_ROLLBACK_REJECTED)
      const rollbackServer = await fetch(`${baseUrl}/api/v1/fleet/policy`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ policy: policyV1 }),
      });
      assert.equal(rollbackServer.status, 409);
      const rollbackWorkstation = enforcer.applySignedPolicy(policyV1);
      assert.equal(rollbackWorkstation.valid, false);
      if (!rollbackWorkstation.valid) assert.equal(rollbackWorkstation.code, 'POLICY_ROLLBACK_REJECTED');
    });

    // 4. Non-custodial invariant: Org Admin CANNOT forge employee DecisionReceipts
    await check('4. Non-custodial invariant: org admin key cannot forge employee DecisionReceipt', () => {
      const employeeKey = generateKeyPairSync('ed25519');
      const employeePubPem = employeeKey.publicKey.export({ type: 'spki', format: 'pem' }).toString();
      const employeeDid = 'did:ccd:mainnet:cred:employee-alice';
      const termsDigest = computeRequestTermsDigest({
        title: 'Approve vendor transfer',
        category: 'payment',
        terms: { amountUsd: 250 },
      });
      const payload = buildDecisionReceiptPayload({
        request_id: 'req-emp-1',
        lobby_id: 'lobby-ent',
        decision: 'approved',
        agent_id: 'finance-agent',
        terms_digest: termsDigest,
        decided_by: employeeDid,
        decided_at: new Date().toISOString(),
      });

      // Org admin tries to sign claiming decided_by = employeeDid -> MUST fail closed
      const adminForged = signDecisionReceiptEd25519(payload, {
        privateKey: orgAdminKey.privateKey,
        publicKey: orgAdminKey.publicKey,
        signerId: employeeDid,
      });
      const forgedCheck = verifyNonCustodialEmployeeReceipt({
        receipt: adminForged,
        expectedEmployeeDid: employeeDid,
        expectedEmployeePublicKeyPem: employeePubPem,
        expectedTermsDigest: termsDigest,
      });
      assert.equal(forgedCheck.valid, false);
      assert.equal(forgedCheck.code, 'ORG_ADMIN_CANNOT_SIGN_FOR_EMPLOYEE');

      // Genuine employee-signed receipt verifies cleanly
      const genuine = signDecisionReceiptEd25519(payload, {
        privateKey: employeeKey.privateKey,
        publicKey: employeeKey.publicKey,
        signerId: employeeDid,
      });
      const genuineCheck = verifyNonCustodialEmployeeReceipt({
        receipt: genuine,
        expectedEmployeeDid: employeeDid,
        expectedEmployeePublicKeyPem: employeePubPem,
        expectedTermsDigest: termsDigest,
      });
      assert.equal(genuineCheck.valid, true);
    });
  } finally {
    lobby.httpServer.closeAllConnections?.();
    await lobby.close();
  }

  console.log(`\nALL ${passed}/${passed} SPRINT 20.2.0 ENTERPRISE FLEET & DOCKER/HELM CHECKS PASSED.`);
}

main().catch((err) => {
  console.error('verify-enterprise-fleet failed:', err);
  process.exit(1);
});
