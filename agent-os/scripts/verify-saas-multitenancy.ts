// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 28.0.0 Verification Gate (`AO-28A`):
 * Multi-Tenant Enterprise SaaS Control Plane, PostgreSQL RLS Isolation,
 * Self-Service Org Onboarding & SCIM 2.0 RBAC Sync.
 */

import assert from 'node:assert/strict';
import {
  DOMAIN_VERIFICATION_FAILED_CODE,
  InMemoryRlsPgClient,
  OrgOnboardingService,
  POSTGRES_RLS_MULTITENANCY_SCHEMA_SQL,
  TENANT_ISOLATION_VIOLATION_CODE,
  TenantScopedRepository,
  ZERO_CUSTODY_SECRET_REJECTED_CODE,
} from '@agent-os/lobby-server';

async function main() {
  console.log('\n=== Sprint 28.0.0 — Multi-Tenant SaaS Control Plane & RLS Verification (AO-28A) ===');

  // 1. PostgreSQL RLS schema & strict tenant isolation
  assert.ok(POSTGRES_RLS_MULTITENANCY_SCHEMA_SQL.includes('FORCE ROW LEVEL SECURITY'));
  assert.ok(POSTGRES_RLS_MULTITENANCY_SCHEMA_SQL.includes("current_setting('app.current_tenant_id', true)"));

  const pgClient = new InMemoryRlsPgClient();
  const repo = new TenantScopedRepository(pgClient);
  await repo.initializeRlsSchema();

  const ctxA = {
    tenantId: 'org_acme_01',
    actorIdentityRef: 'did:ccd:acme-owner',
    actorRole: 'owner' as const,
    jwtTenantClaim: 'org_acme_01',
  };
  const ctxB = {
    tenantId: 'org_beta_02',
    actorIdentityRef: 'did:ccd:beta-owner',
    actorRole: 'owner' as const,
    jwtTenantClaim: 'org_beta_02',
  };

  const putA = await repo.putRecord(ctxA, 'receipts', 'rec-1', { digest: 'aaa', decision: 'approved' });
  assert.equal(putA.ok, true);
  const putB = await repo.putRecord(ctxB, 'receipts', 'rec-1', { digest: 'bbb', decision: 'approved' });
  assert.equal(putB.ok, true);

  // Tenant A reads only its own record
  const getA = await repo.getRecord<{ digest: string }>(ctxA, 'receipts', 'rec-1');
  assert.equal(getA.ok, true);
  if (getA.ok) assert.equal(getA.value?.payload.digest, 'aaa');

  // Cross-tenant explicit read/write fails closed
  const crossGet = await repo.getRecord(ctxA, 'receipts', 'rec-1', 'org_beta_02');
  assert.equal(crossGet.ok, false);
  if (!crossGet.ok) assert.equal(crossGet.code, TENANT_ISOLATION_VIOLATION_CODE);

  // Spoofed JWT tenant claim fails closed
  const spoofed = await repo.putRecord(
    { ...ctxA, jwtTenantClaim: 'org_beta_02' },
    'receipts',
    'rec-evil',
    { digest: 'evil' },
  );
  assert.equal(spoofed.ok, false);
  if (!spoofed.ok) assert.equal(spoofed.code, TENANT_ISOLATION_VIOLATION_CODE);

  // Zero-custody SaaS guard rejects private keys / seeds / API keys
  const secretReject = await repo.putRecord(ctxA, 'secrets', 'bad', {
    privateKeyPem: '-----BEGIN PRIVATE KEY-----\nMIIE...\n-----END PRIVATE KEY-----',
  });
  assert.equal(secretReject.ok, false);
  if (!secretReject.ok) assert.equal(secretReject.code, ZERO_CUSTODY_SECRET_REJECTED_CODE);
  console.log('  [PASS] PostgreSQL RLS tenant isolation (TENANT_ISOLATION_VIOLATION) & zero-custody guard (ZERO_CUSTODY_SECRET_REJECTED)');

  // 2. Self-service org provisioning, custom domain DNS verification & SCIM 2.0 RBAC sync
  const onboarding = new OrgOnboardingService();
  const prov = onboarding.provisionOrganization({
    slug: 'nordic-bank',
    displayName: 'Nordic Bank AI Governance',
    ownerIdentityRef: 'did:ccd:4UC8o4m8AgTxt5VBFbc2XeWR9dkRsf5n2p3r8u5k2s9m1w8v3x',
    ownerSignerScheme: 'concordium-account',
    planTier: 'enterprise-dedicated',
    customDomain: 'gov.nordicbank.example',
  });
  assert.equal(prov.ok, true);
  if (!prov.ok) throw new Error(prov.error);

  const badDomain = onboarding.verifyCustomDomain(prov.org.tenantId, ['wrong-token']);
  assert.equal(badDomain.ok, false);
  if (!badDomain.ok) assert.equal(badDomain.code, DOMAIN_VERIFICATION_FAILED_CODE);

  const okDomain = onboarding.verifyCustomDomain(prov.org.tenantId, [
    prov.org.domainVerificationTxtRecord!,
  ]);
  assert.equal(okDomain.ok, true);
  assert.equal(onboarding.getOrganization(prov.org.tenantId)?.domainVerified, true);

  const tenantCtx = {
    tenantId: prov.org.tenantId,
    actorIdentityRef: prov.org.ownerIdentityRef,
    actorRole: 'owner' as const,
    jwtTenantClaim: prov.org.tenantId,
  };
  const scimRes = onboarding.applyScimUserSync(tenantCtx, {
    tenantId: prov.org.tenantId,
    externalId: 'scim-user-42',
    identityRef: 'did:ccd:approver-42',
    email: 'ciso@nordicbank.example',
    active: true,
    groups: ['agent-os-viewers', 'agent-os-approvers'],
  });
  assert.equal(scimRes.ok, true);
  if (scimRes.ok) {
    assert.equal(scimRes.member.role, 'approver');
    assert.ok(scimRes.member.emailHash.length === 64);
  }

  // Cross-tenant SCIM tamper rejected
  const crossScim = onboarding.applyScimUserSync(ctxB, {
    tenantId: prov.org.tenantId,
    externalId: 'evil-user',
    identityRef: 'did:ccd:evil',
    active: true,
    groups: ['agent-os-owners'],
  });
  assert.equal(crossScim.ok, false);
  if (!crossScim.ok) assert.equal(crossScim.code, TENANT_ISOLATION_VIOLATION_CODE);
  console.log('  [PASS] Self-service org provisioning, custom domain TXT verification & SCIM 2.0 RBAC sync');
}

main().catch((err) => {
  console.error('[verify-saas-multitenancy] FAILED:', err);
  process.exit(1);
});
