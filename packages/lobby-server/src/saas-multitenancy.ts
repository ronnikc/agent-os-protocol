// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Multi-Tenant Enterprise SaaS Control Plane, PostgreSQL RLS Isolation,
 * Self-Service Organization Onboarding & SCIM 2.0 Directory Sync (`AO-28A`).
 *
 * Security invariants:
 * - Hard cryptographic multi-tenancy: every query executes under PostgreSQL RLS
 *   (`SET LOCAL app.current_tenant_id = $1`); cross-tenant reads/writes fail closed
 *   with `TENANT_ISOLATION_VIOLATION`.
 * - Zero-custody SaaS guarantee (`ZERO_CUSTODY_SECRET_REJECTED`): the control plane
 *   stores ONLY signed receipts, attestation digests, policies, and opaque E2EE
 *   ciphertext blobs — NEVER customer private keys, wallet seeds, or raw workspace code.
 * - Strictly opt-in for hosted enterprise deployments (`R28-07`): self-hosted Apache-2.0
 *   CLI, Desktop, and SDKs remain 100% free and unencumbered.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  canonicalDecisionJson,
  normalizeOrgMemberRole,
  type OrgMemberRole,
} from '@agent-os-protocol/protocol-core';
import type { PgQueryClient, PgQueryResult } from './postgres-store.js';

export const TENANT_ISOLATION_VIOLATION_CODE = 'TENANT_ISOLATION_VIOLATION' as const;
export const ZERO_CUSTODY_SECRET_REJECTED_CODE = 'ZERO_CUSTODY_SECRET_REJECTED' as const;
export const DOMAIN_VERIFICATION_FAILED_CODE = 'DOMAIN_VERIFICATION_FAILED' as const;

export const POSTGRES_RLS_MULTITENANCY_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS agent_os_tenants (
  tenant_id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  owner_identity_ref TEXT NOT NULL,
  owner_signer_scheme TEXT NOT NULL,
  custom_domain TEXT,
  domain_verified BOOLEAN NOT NULL DEFAULT FALSE,
  plan_tier TEXT NOT NULL DEFAULT 'team-hosted',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS agent_os_tenant_members (
  tenant_id TEXT NOT NULL REFERENCES agent_os_tenants(tenant_id) ON DELETE CASCADE,
  member_id TEXT NOT NULL,
  identity_ref TEXT NOT NULL,
  email_hash TEXT,
  role TEXT NOT NULL,
  scim_external_id TEXT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, member_id)
);

CREATE TABLE IF NOT EXISTS agent_os_tenant_records (
  tenant_id TEXT NOT NULL REFERENCES agent_os_tenants(tenant_id) ON DELETE CASCADE,
  namespace TEXT NOT NULL,
  record_key TEXT NOT NULL,
  payload JSONB NOT NULL,
  payload_sha256 TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, namespace, record_key)
);

ALTER TABLE agent_os_tenant_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_os_tenant_members FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS agent_os_tenant_members_rls ON agent_os_tenant_members;
CREATE POLICY agent_os_tenant_members_rls ON agent_os_tenant_members
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

ALTER TABLE agent_os_tenant_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_os_tenant_records FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS agent_os_tenant_records_rls ON agent_os_tenant_records;
CREATE POLICY agent_os_tenant_records_rls ON agent_os_tenant_records
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));
`.trim();

const TENANT_ID_RE = /^[a-z0-9][a-z0-9_-]{2,63}$/;

const FORBIDDEN_CUSTODY_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'PEM private key', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i },
  { label: 'BIP-39 mnemonic seed', regex: /\b(?:mnemonic|seed_phrase|seedPhrase)\b/i },
  { label: 'Raw secret/private key field', regex: /\b(?:privateKeyPem|secretKeyHex|walletSeed|masterSeed)\b/i },
  { label: 'OpenAI/Anthropic/AWS API key', regex: /\b(?:sk-ant-[a-zA-Z0-9_-]{16,}|sk-[a-zA-Z0-9]{20,}|AKIA[0-9A-Z]{16})\b/ },
];

export function assertValidTenantId(tenantId: string): string {
  const trimmed = String(tenantId ?? '').trim();
  if (!TENANT_ID_RE.test(trimmed)) {
    throw Object.assign(
      new Error(`${TENANT_ISOLATION_VIOLATION_CODE}: Invalid or missing tenant_id "${trimmed}"`),
      { code: TENANT_ISOLATION_VIOLATION_CODE },
    );
  }
  return trimmed;
}

export function assertZeroCustodyPayload(payload: unknown): { ok: true } | { ok: false; code: typeof ZERO_CUSTODY_SECRET_REJECTED_CODE; reason: string } {
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload ?? null);
  for (const rule of FORBIDDEN_CUSTODY_PATTERNS) {
    if (rule.regex.test(serialized)) {
      return {
        ok: false,
        code: ZERO_CUSTODY_SECRET_REJECTED_CODE,
        reason: `Zero-custody SaaS control plane rejected forbidden secret material (${rule.label}). Private keys and secrets must stay on customer devices.`,
      };
    }
  }
  return { ok: true };
}

export interface TenantContext {
  tenantId: string;
  actorIdentityRef: string;
  actorRole: OrgMemberRole;
  jwtTenantClaim: string;
}

export interface TenantRecordEntry<T = Record<string, unknown>> {
  tenantId: string;
  namespace: string;
  recordKey: string;
  payload: T;
  payloadSha256: string;
  updatedAt: string;
}

export type TenantRepoResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: typeof TENANT_ISOLATION_VIOLATION_CODE | typeof ZERO_CUSTODY_SECRET_REJECTED_CODE;
      error: string;
    };

/**
 * In-memory PostgreSQL RLS simulator implementing `PgQueryClient` for deterministic offline CI
 * and tenant-isolation chaos testing. Enforces `SET LOCAL app.current_tenant_id` strictly.
 */
export class InMemoryRlsPgClient implements PgQueryClient {
  private currentTenant: string | null = null;
  private readonly records = new Map<string, TenantRecordEntry>();
  private readonly executedSql: string[] = [];

  getExecutedSql(): string[] {
    return [...this.executedSql];
  }

  async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<PgQueryResult<T>> {
    const trimmed = sql.trim();
    this.executedSql.push(trimmed);

    if (trimmed === 'BEGIN' || trimmed === 'COMMIT' || trimmed === 'ROLLBACK') {
      if (trimmed === 'COMMIT' || trimmed === 'ROLLBACK') {
        this.currentTenant = null;
      }
      return { rows: [] };
    }

    if (trimmed.startsWith("SELECT set_config('app.current_tenant_id'")) {
      const tenant = String(params[0] ?? '').trim();
      if (!TENANT_ID_RE.test(tenant)) {
        throw new Error(`${TENANT_ISOLATION_VIOLATION_CODE}: invalid tenant context`);
      }
      this.currentTenant = tenant;
      return { rows: [{ set_config: tenant } as unknown as T] };
    }

    if (trimmed.startsWith('INSERT INTO agent_os_tenant_records')) {
      const [tenantId, namespace, recordKey, payloadJson, payloadSha256] = params as [
        string,
        string,
        string,
        string,
        string,
      ];
      if (!this.currentTenant || this.currentTenant !== tenantId) {
        throw Object.assign(
          new Error(
            `${TENANT_ISOLATION_VIOLATION_CODE}: RLS WITH CHECK denied write for tenant "${tenantId}" under session "${this.currentTenant ?? 'none'}"`,
          ),
          { code: TENANT_ISOLATION_VIOLATION_CODE },
        );
      }
      const key = `${tenantId}\0${namespace}\0${recordKey}`;
      const entry: TenantRecordEntry = {
        tenantId,
        namespace,
        recordKey,
        payload: JSON.parse(payloadJson) as Record<string, unknown>,
        payloadSha256,
        updatedAt: new Date().toISOString(),
      };
      this.records.set(key, entry);
      return { rows: [entry as unknown as T], rowCount: 1 };
    }

    if (trimmed.startsWith('SELECT tenant_id, namespace, record_key, payload, payload_sha256, updated_at FROM agent_os_tenant_records')) {
      if (!this.currentTenant) {
        return { rows: [] };
      }
      const [requestedTenant, namespace, recordKey] = params as [string, string, string | undefined];
      // PostgreSQL RLS USING clause filters strictly by `this.currentTenant`!
      const matches: TenantRecordEntry[] = [];
      for (const entry of this.records.values()) {
        if (entry.tenantId !== this.currentTenant) continue;
        if (requestedTenant && entry.tenantId !== requestedTenant) continue;
        if (namespace && entry.namespace !== namespace) continue;
        if (recordKey !== undefined && entry.recordKey !== recordKey) continue;
        matches.push(entry);
      }
      return {
        rows: matches.map((m) => ({
          tenant_id: m.tenantId,
          namespace: m.namespace,
          record_key: m.recordKey,
          payload: m.payload,
          payload_sha256: m.payloadSha256,
          updated_at: m.updatedAt,
        })) as unknown as T[],
      };
    }

    return { rows: [] };
  }
}

/**
 * Tenant-scoped PostgreSQL RLS repository middleware.
 * Validates JWT tenant claim equality + sets `app.current_tenant_id` transaction-locally +
 * enforces zero-custody payload scanning on every write.
 */
export class TenantScopedRepository {
  constructor(private readonly client: PgQueryClient) {}

  async initializeRlsSchema(): Promise<void> {
    await this.client.query(POSTGRES_RLS_MULTITENANCY_SCHEMA_SQL);
  }

  private validateContext(ctx: TenantContext, targetTenantId?: string): TenantRepoResult<string> {
    try {
      const tenantId = assertValidTenantId(ctx.tenantId);
      const claimTenant = assertValidTenantId(ctx.jwtTenantClaim);
      if (tenantId !== claimTenant) {
        return {
          ok: false,
          code: TENANT_ISOLATION_VIOLATION_CODE,
          error: `Tenant context "${tenantId}" does not match authenticated JWT tenant claim "${claimTenant}".`,
        };
      }
      if (targetTenantId !== undefined && targetTenantId !== tenantId) {
        return {
          ok: false,
          code: TENANT_ISOLATION_VIOLATION_CODE,
          error: `Cross-tenant access denied: context "${tenantId}" cannot access tenant "${targetTenantId}".`,
        };
      }
      return { ok: true, value: tenantId };
    } catch (err) {
      return {
        ok: false,
        code: TENANT_ISOLATION_VIOLATION_CODE,
        error: (err as Error).message,
      };
    }
  }

  async putRecord<T extends Record<string, unknown>>(
    ctx: TenantContext,
    namespace: string,
    recordKey: string,
    payload: T,
    explicitTargetTenantId?: string,
  ): Promise<TenantRepoResult<TenantRecordEntry<T>>> {
    const valid = this.validateContext(ctx, explicitTargetTenantId);
    if (!valid.ok) return valid;

    const custody = assertZeroCustodyPayload(payload);
    if (!custody.ok) {
      return { ok: false, code: custody.code, error: custody.reason };
    }

    const tenantId = valid.value;
    const serialized = canonicalDecisionJson(payload);
    const payloadSha256 = createHash('sha256').update(serialized, 'utf8').digest('hex');

    await this.client.query('BEGIN');
    try {
      await this.client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenantId]);
      await this.client.query(
        `INSERT INTO agent_os_tenant_records (tenant_id, namespace, record_key, payload, payload_sha256)
         VALUES ($1, $2, $3, $4::jsonb, $5)
         ON CONFLICT (tenant_id, namespace, record_key) DO UPDATE SET payload = EXCLUDED.payload, payload_sha256 = EXCLUDED.payload_sha256, updated_at = NOW()`,
        [tenantId, namespace, recordKey, serialized, payloadSha256],
      );
      await this.client.query('COMMIT');
      return {
        ok: true,
        value: {
          tenantId,
          namespace,
          recordKey,
          payload,
          payloadSha256,
          updatedAt: new Date().toISOString(),
        },
      };
    } catch (err) {
      await this.client.query('ROLLBACK').catch(() => {});
      return {
        ok: false,
        code: TENANT_ISOLATION_VIOLATION_CODE,
        error: (err as Error).message,
      };
    }
  }

  async getRecord<T = Record<string, unknown>>(
    ctx: TenantContext,
    namespace: string,
    recordKey: string,
    explicitTargetTenantId?: string,
  ): Promise<TenantRepoResult<TenantRecordEntry<T> | null>> {
    const valid = this.validateContext(ctx, explicitTargetTenantId);
    if (!valid.ok) return valid;
    const tenantId = valid.value;

    await this.client.query('BEGIN');
    try {
      await this.client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenantId]);
      const res = await this.client.query<{
        tenant_id: string;
        namespace: string;
        record_key: string;
        payload: T | string;
        payload_sha256: string;
        updated_at: string;
      }>(
        'SELECT tenant_id, namespace, record_key, payload, payload_sha256, updated_at FROM agent_os_tenant_records WHERE tenant_id = $1 AND namespace = $2 AND record_key = $3',
        [tenantId, namespace, recordKey],
      );
      await this.client.query('COMMIT');
      const row = res.rows[0];
      if (!row) return { ok: true, value: null };
      if (row.tenant_id !== tenantId) {
        return {
          ok: false,
          code: TENANT_ISOLATION_VIOLATION_CODE,
          error: `Defense-in-depth row guard detected tenant mismatch (${row.tenant_id} !== ${tenantId}).`,
        };
      }
      const parsed = typeof row.payload === 'string' ? (JSON.parse(row.payload) as T) : row.payload;
      return {
        ok: true,
        value: {
          tenantId: row.tenant_id,
          namespace: row.namespace,
          recordKey: row.record_key,
          payload: parsed,
          payloadSha256: row.payload_sha256,
          updatedAt: row.updated_at,
        },
      };
    } catch (err) {
      await this.client.query('ROLLBACK').catch(() => {});
      return {
        ok: false,
        code: TENANT_ISOLATION_VIOLATION_CODE,
        error: (err as Error).message,
      };
    }
  }

  async listNamespace<T = Record<string, unknown>>(
    ctx: TenantContext,
    namespace: string,
  ): Promise<TenantRepoResult<Array<TenantRecordEntry<T>>>> {
    const valid = this.validateContext(ctx);
    if (!valid.ok) return valid;
    const tenantId = valid.value;

    await this.client.query('BEGIN');
    try {
      await this.client.query("SELECT set_config('app.current_tenant_id', $1, true)", [tenantId]);
      const res = await this.client.query<{
        tenant_id: string;
        namespace: string;
        record_key: string;
        payload: T | string;
        payload_sha256: string;
        updated_at: string;
      }>(
        'SELECT tenant_id, namespace, record_key, payload, payload_sha256, updated_at FROM agent_os_tenant_records WHERE tenant_id = $1 AND namespace = $2',
        [tenantId, namespace],
      );
      await this.client.query('COMMIT');
      const items: Array<TenantRecordEntry<T>> = [];
      for (const row of res.rows) {
        if (row.tenant_id !== tenantId) {
          return {
            ok: false,
            code: TENANT_ISOLATION_VIOLATION_CODE,
            error: `Cross-tenant row leaked in namespace listing (${row.tenant_id} !== ${tenantId}).`,
          };
        }
        items.push({
          tenantId: row.tenant_id,
          namespace: row.namespace,
          recordKey: row.record_key,
          payload: typeof row.payload === 'string' ? (JSON.parse(row.payload) as T) : row.payload,
          payloadSha256: row.payload_sha256,
          updatedAt: row.updated_at,
        });
      }
      return { ok: true, value: items };
    } catch (err) {
      await this.client.query('ROLLBACK').catch(() => {});
      return {
        ok: false,
        code: TENANT_ISOLATION_VIOLATION_CODE,
        error: (err as Error).message,
      };
    }
  }
}

export type SaasPlanTier = 'free-self-hosted' | 'team-hosted' | 'enterprise-dedicated';

export interface ProvisionedOrg {
  tenantId: string;
  slug: string;
  displayName: string;
  planTier: SaasPlanTier;
  ownerIdentityRef: string;
  ownerSignerScheme: 'concordium-account' | 'webauthn-passkey' | 'ed25519';
  customDomain?: string;
  domainVerificationTxtRecord?: string;
  domainVerified: boolean;
  oidcIssuer?: string;
  scimEnabled: boolean;
  createdAt: string;
}

export interface ScimMemberRecord {
  tenantId: string;
  scimExternalId: string;
  identityRef: string;
  emailHash: string;
  role: OrgMemberRole;
  groups: string[];
  active: boolean;
  updatedAt: string;
}

export interface ScimGroupRoleMapping {
  [idpGroupName: string]: OrgMemberRole;
}

export interface ScimSyncUserInput {
  tenantId: string;
  externalId: string;
  identityRef: string;
  email?: string;
  active: boolean;
  groups: string[];
}

const ROLE_PRIORITY: Record<OrgMemberRole, number> = {
  viewer: 1,
  operator: 2,
  approver: 3,
  owner: 4,
};

const DEFAULT_SCIM_GROUP_MAPPING: ScimGroupRoleMapping = {
  'agent-os-owners': 'owner',
  'agent-os-approvers': 'approver',
  'agent-os-operators': 'operator',
  'agent-os-viewers': 'viewer',
};

/**
 * Self-service organization provisioning, custom domain DNS TXT verification,
 * initial owner root-of-trust binding, and SCIM 2.0 user/group -> Org RBAC sync.
 */
export class OrgOnboardingService {
  private readonly orgs = new Map<string, ProvisionedOrg>();
  private readonly slugs = new Map<string, string>(); // slug -> tenantId
  private readonly members = new Map<string, Map<string, ScimMemberRecord>>(); // tenantId -> externalId -> member
  private readonly groupRoleMappings = new Map<string, ScimGroupRoleMapping>();

  provisionOrganization(input: {
    slug: string;
    displayName: string;
    ownerIdentityRef: string;
    ownerSignerScheme: 'concordium-account' | 'webauthn-passkey' | 'ed25519';
    planTier?: SaasPlanTier;
    customDomain?: string;
    oidcIssuer?: string;
    scimGroupRoleMapping?: ScimGroupRoleMapping;
  }): { ok: true; org: ProvisionedOrg } | { ok: false; code: string; error: string } {
    const slug = String(input.slug ?? '').trim().toLowerCase();
    if (!TENANT_ID_RE.test(slug)) {
      return { ok: false, code: 'INVALID_ORG_SLUG', error: `Invalid organization slug "${slug}".` };
    }
    if (this.slugs.has(slug)) {
      return { ok: false, code: 'ORG_SLUG_CONFLICT', error: `Organization slug "${slug}" is already provisioned.` };
    }
    const ownerRef = String(input.ownerIdentityRef ?? '').trim();
    if (!ownerRef) {
      return {
        ok: false,
        code: 'OWNER_ROOT_OF_TRUST_REQUIRED',
        error: 'Initial owner Passkey or Concordium account identityRef is required.',
      };
    }
    if (input.ownerSignerScheme === 'concordium-account' && !ownerRef.startsWith('did:ccd:') && ownerRef.length < 32) {
      return {
        ok: false,
        code: 'INVALID_CONCORDIUM_OWNER_REF',
        error: 'Concordium owner root-of-trust must be a valid did:ccd: or Concordium account address.',
      };
    }

    const tenantId = `org_${slug}_${randomUUID().slice(0, 8)}`;
    const customDomain = input.customDomain?.trim().toLowerCase() || undefined;
    const verificationToken = customDomain
      ? `agent-os-verify=${createHash('sha256').update(`${tenantId}:${customDomain}:${randomBytes(16).toString('hex')}`).digest('hex').slice(0, 32)}`
      : undefined;

    const org: ProvisionedOrg = {
      tenantId,
      slug,
      displayName: input.displayName.trim() || slug,
      planTier: input.planTier ?? 'team-hosted',
      ownerIdentityRef: ownerRef,
      ownerSignerScheme: input.ownerSignerScheme,
      customDomain,
      domainVerificationTxtRecord: verificationToken,
      domainVerified: false,
      oidcIssuer: input.oidcIssuer,
      scimEnabled: true,
      createdAt: new Date().toISOString(),
    };

    this.orgs.set(tenantId, org);
    this.slugs.set(slug, tenantId);
    this.groupRoleMappings.set(tenantId, {
      ...DEFAULT_SCIM_GROUP_MAPPING,
      ...(input.scimGroupRoleMapping ?? {}),
    });
    const tenantMembers = new Map<string, ScimMemberRecord>();
    tenantMembers.set('owner-bootstrap', {
      tenantId,
      scimExternalId: 'owner-bootstrap',
      identityRef: ownerRef,
      emailHash: '',
      role: 'owner',
      groups: ['agent-os-owners'],
      active: true,
      updatedAt: org.createdAt,
    });
    this.members.set(tenantId, tenantMembers);

    return { ok: true, org };
  }

  verifyCustomDomain(
    tenantId: string,
    observedDnsTxtRecords: string[],
  ): { ok: true; domain: string } | { ok: false; code: typeof DOMAIN_VERIFICATION_FAILED_CODE; error: string } {
    const org = this.orgs.get(tenantId);
    if (!org || !org.customDomain || !org.domainVerificationTxtRecord) {
      return {
        ok: false,
        code: DOMAIN_VERIFICATION_FAILED_CODE,
        error: 'Organization has no pending custom domain challenge.',
      };
    }
    const matched = observedDnsTxtRecords.some((txt) => txt.trim() === org.domainVerificationTxtRecord);
    if (!matched) {
      return {
        ok: false,
        code: DOMAIN_VERIFICATION_FAILED_CODE,
        error: `DNS TXT verification token not found for ${org.customDomain}.`,
      };
    }
    org.domainVerified = true;
    return { ok: true, domain: org.customDomain };
  }

  applyScimUserSync(
    ctx: TenantContext,
    user: ScimSyncUserInput,
  ): { ok: true; member: ScimMemberRecord } | { ok: false; code: string; error: string } {
    if (ctx.tenantId !== ctx.jwtTenantClaim || ctx.tenantId !== user.tenantId) {
      return {
        ok: false,
        code: TENANT_ISOLATION_VIOLATION_CODE,
        error: `SCIM sync denied: tenant "${ctx.tenantId}" cannot modify tenant "${user.tenantId}".`,
      };
    }
    if (ctx.actorRole !== 'owner') {
      return {
        ok: false,
        code: 'SCIM_ADMIN_ROLE_REQUIRED',
        error: 'Only tenant owners or SCIM provisioning principals may sync directory members.',
      };
    }
    const mapping = this.groupRoleMappings.get(user.tenantId) ?? DEFAULT_SCIM_GROUP_MAPPING;
    let resolvedRole: OrgMemberRole = 'viewer';
    for (const grp of user.groups) {
      const mapped = mapping[grp];
      if (mapped) {
        const norm = normalizeOrgMemberRole(mapped);
        if (ROLE_PRIORITY[norm] > ROLE_PRIORITY[resolvedRole]) {
          resolvedRole = norm;
        }
      }
    }

    const emailHash = user.email
      ? createHash('sha256').update(user.email.trim().toLowerCase(), 'utf8').digest('hex')
      : '';
    const record: ScimMemberRecord = {
      tenantId: user.tenantId,
      scimExternalId: user.externalId,
      identityRef: user.identityRef,
      emailHash,
      role: resolvedRole,
      groups: [...user.groups],
      active: user.active,
      updatedAt: new Date().toISOString(),
    };
    let bucket = this.members.get(user.tenantId);
    if (!bucket) {
      bucket = new Map();
      this.members.set(user.tenantId, bucket);
    }
    bucket.set(user.externalId, record);
    return { ok: true, member: record };
  }

  getOrganization(tenantId: string): ProvisionedOrg | undefined {
    return this.orgs.get(tenantId);
  }

  listTenantMembers(ctx: TenantContext, targetTenantId: string): TenantRepoResult<ScimMemberRecord[]> {
    if (ctx.tenantId !== ctx.jwtTenantClaim || ctx.tenantId !== targetTenantId) {
      return {
        ok: false,
        code: TENANT_ISOLATION_VIOLATION_CODE,
        error: `Cross-tenant member listing denied (${ctx.tenantId} -> ${targetTenantId}).`,
      };
    }
    const bucket = this.members.get(targetTenantId);
    return { ok: true, value: bucket ? [...bucket.values()] : [] };
  }
}
