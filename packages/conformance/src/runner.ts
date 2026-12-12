// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Agent OS Open Protocol v1.0 Conformance Runner (`@agent-os-protocol/conformance`).
 *
 * Independently validates wire artifacts, Draft 2020-12 JSON Schemas, canonical JSON
 * & SHA-256 digests, Ed25519/ES256 DecisionReceipts, GovernanceAuditBundles,
 * ComplianceEvidencePacks, signed `agent-os-package/v1` artifacts, TaskVerifierContracts,
 * and FederatedAgentCards against canonical positive & negative conformance vectors.
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import {
  canonicalDecisionJson,
  computeRequestTermsDigest,
  verifyComplianceEvidencePack,
  verifyDecisionReceipt,
  verifyFederatedAgentCard,
  verifyGovernanceAuditBundle,
  verifyHybridDecisionReceipt,
  verifyMarketplacePackage,
  verifyPqArtifactCosignature,
  type ComplianceEvidencePack,
  type DecisionReceipt,
  type GovernanceAuditBundle,
  type HybridDecisionReceipt,
  type PqAlgorithm,
  type PqArtifactCosignatureEnvelope,
  type PqDomainPrefix,
  type PqSignatureProvider,
  type RequestTermsDigestInput,
  type SignedFederatedAgentCard,
  type SignedMarketplaceManifest,
} from '@agent-os-protocol/protocol-core';
import { validateJsonSchema, type JsonSchemaNode } from './schema-validator.js';

export const CONFORMANCE_REPORT_SCHEMA = 'agent-os-conformance-report/v1' as const;

export const REQUIRED_SPEC_V1_SCHEMAS = [
  'decision-receipt-v1',
  'governance-audit-bundle-v1',
  'compliance-evidence-pack-v1',
  'task-verifier-contract-v1',
  'marketplace-package-v1',
  'federated-agent-card-v1',
] as const;

export type SpecV1SchemaName = (typeof REQUIRED_SPEC_V1_SCHEMAS)[number];

export type ConformanceVectorKind =
  | 'canonical-json'
  | 'terms-digest'
  | 'decision-receipt'
  | 'governance-audit-bundle'
  | 'compliance-evidence-pack'
  | 'task-verifier-contract'
  | 'marketplace-package'
  | 'federated-agent-card';

export interface ConformanceVector {
  id: string;
  kind: ConformanceVectorKind;
  description: string;
  expectValid: boolean;
  expectedErrorSubstring?: string;
  input: Record<string, unknown>;
}

export interface ConformanceVectorFile {
  schema: 'agent-os-conformance-vectors/v1';
  specVersion: '1.0.0';
  vectors: ConformanceVector[];
}

export interface ConformanceVectorOutcome {
  id: string;
  kind: ConformanceVectorKind;
  expectValid: boolean;
  actualValid: boolean;
  passed: boolean;
  errors: string[];
}

export interface ProtocolConformanceReport {
  schema: typeof CONFORMANCE_REPORT_SCHEMA;
  specVersion: '1.0.0';
  ok: boolean;
  schemasValidated: string[];
  totalVectors: number;
  passed: number;
  failed: number;
  results: ConformanceVectorOutcome[];
  reportSha256: string;
}

export function loadSpecSchemas(specDir: string): Map<string, JsonSchemaNode> {
  const schemasDir = join(resolve(specDir), 'schemas');
  const map = new Map<string, JsonSchemaNode>();
  if (!existsSync(schemasDir)) {
    throw new Error(`Spec schemas directory not found: ${schemasDir}`);
  }
  for (const file of readdirSync(schemasDir).filter((f) => f.endsWith('.schema.json'))) {
    const raw = JSON.parse(readFileSync(join(schemasDir, file), 'utf8')) as JsonSchemaNode;
    if (raw.$schema !== 'https://json-schema.org/draft/2020-12/schema') {
      throw new Error(`Schema ${file} must declare Draft 2020-12 $schema.`);
    }
    const name = basename(file, '.schema.json');
    map.set(name, raw);
  }
  return map;
}

export function validateArtifactAgainstSchema(
  schemas: Map<string, JsonSchemaNode>,
  schemaName: string,
  artifact: unknown,
): { valid: boolean; errors: string[] } {
  const schema = schemas.get(schemaName);
  if (!schema) {
    return { valid: false, errors: [`Unknown schema: ${schemaName}`] };
  }
  return validateJsonSchema(schema, artifact);
}

export async function evaluateConformanceVector(
  vector: ConformanceVector,
  schemas: Map<string, JsonSchemaNode>,
): Promise<ConformanceVectorOutcome> {
  const errors: string[] = [];
  let actualValid = false;

  try {
    switch (vector.kind) {
      case 'canonical-json': {
        const canonical = canonicalDecisionJson(vector.input.value);
        const expected = String(vector.input.expectedCanonicalJson ?? '');
        actualValid = canonical === expected;
        if (!actualValid) {
          errors.push(`Canonical JSON mismatch: got ${canonical}, expected ${expected}`);
        }
        break;
      }
      case 'terms-digest': {
        const digest = computeRequestTermsDigest(vector.input.request as RequestTermsDigestInput);
        const expected = String(vector.input.expectedTermsDigest ?? '');
        actualValid = digest === expected;
        if (!actualValid) {
          errors.push(`terms_digest mismatch: got ${digest}, expected ${expected}`);
        }
        break;
      }
      case 'decision-receipt': {
        const receipt = vector.input.receipt as DecisionReceipt;
        const schemaRes = validateArtifactAgainstSchema(schemas, 'decision-receipt-v1', receipt);
        if (!schemaRes.valid) {
          errors.push(...schemaRes.errors);
          actualValid = false;
          break;
        }
        const expectedTermsDigest =
          typeof vector.input.expectedTermsDigest === 'string'
            ? vector.input.expectedTermsDigest
            : undefined;
        const cryptoRes = verifyDecisionReceipt(receipt, { expectedTermsDigest });
        actualValid = cryptoRes.valid;
        if (!cryptoRes.valid) errors.push(cryptoRes.reason || 'INVALID_DECISION_RECEIPT');
        break;
      }
      case 'governance-audit-bundle': {
        const bundle = vector.input.bundle as GovernanceAuditBundle;
        const schemaRes = validateArtifactAgainstSchema(schemas, 'governance-audit-bundle-v1', bundle);
        if (!schemaRes.valid) {
          errors.push(...schemaRes.errors);
          actualValid = false;
          break;
        }
        const verifyRes = verifyGovernanceAuditBundle(bundle);
        actualValid = verifyRes.valid;
        if (!verifyRes.valid) errors.push(...verifyRes.errors);
        break;
      }
      case 'compliance-evidence-pack': {
        const pack = vector.input.pack as ComplianceEvidencePack;
        const schemaRes = validateArtifactAgainstSchema(schemas, 'compliance-evidence-pack-v1', pack);
        if (!schemaRes.valid) {
          errors.push(...schemaRes.errors);
          actualValid = false;
          break;
        }
        const verifyRes = verifyComplianceEvidencePack(pack);
        actualValid = verifyRes.valid;
        if (!verifyRes.valid) errors.push(...verifyRes.errors);
        break;
      }
      case 'task-verifier-contract': {
        const schemaRes = validateArtifactAgainstSchema(
          schemas,
          'task-verifier-contract-v1',
          vector.input.contract,
        );
        actualValid = schemaRes.valid;
        if (!schemaRes.valid) errors.push(...schemaRes.errors);
        break;
      }
      case 'marketplace-package': {
        const manifest = vector.input.manifest as SignedMarketplaceManifest;
        const artifactContent = String(vector.input.artifactContent ?? '');
        const schemaRes = validateArtifactAgainstSchema(schemas, 'marketplace-package-v1', manifest);
        if (!schemaRes.valid) {
          errors.push(...schemaRes.errors);
          actualValid = false;
          break;
        }
        const verifyRes = verifyMarketplacePackage(manifest, artifactContent);
        actualValid = verifyRes.valid;
        if (!verifyRes.valid) errors.push(verifyRes.code || 'MARKETPLACE_VERIFICATION_FAILED', ...verifyRes.errors);
        break;
      }
      case 'federated-agent-card': {
        const card = vector.input.card as SignedFederatedAgentCard;
        const schemaRes = validateArtifactAgainstSchema(schemas, 'federated-agent-card-v1', card);
        if (!schemaRes.valid) {
          errors.push(...schemaRes.errors);
          actualValid = false;
          break;
        }
        const verifyRes = await verifyFederatedAgentCard(card, {
          nowMs: typeof vector.input.nowMs === 'number' ? vector.input.nowMs : undefined,
        });
        actualValid = verifyRes.valid;
        if (!verifyRes.valid) errors.push(verifyRes.code || verifyRes.reason || 'INVALID_FEDERATED_CARD');
        break;
      }
    }
  } catch (err) {
    actualValid = false;
    errors.push(err instanceof Error ? err.message : String(err));
  }

  let passed = actualValid === vector.expectValid;
  if (passed && !vector.expectValid && vector.expectedErrorSubstring) {
    const joined = errors.join(' | ').toLowerCase();
    if (!joined.includes(vector.expectedErrorSubstring.toLowerCase())) {
      passed = false;
      errors.push(
        `Expected negative error containing "${vector.expectedErrorSubstring}", got "${errors.join(' | ')}"`,
      );
    }
  }

  return {
    id: vector.id,
    kind: vector.kind,
    expectValid: vector.expectValid,
    actualValid,
    passed,
    errors,
  };
}

export interface RunConformanceSuiteOptions {
  specDir: string;
  vectorsPath?: string;
}

export async function runProtocolConformanceSuite(
  options: RunConformanceSuiteOptions,
): Promise<ProtocolConformanceReport> {
  const absSpecDir = resolve(options.specDir);
  const schemas = loadSpecSchemas(absSpecDir);

  for (const requiredName of REQUIRED_SPEC_V1_SCHEMAS) {
    if (!schemas.has(requiredName)) {
      throw new Error(`Missing required Open Protocol v1.0 schema: ${requiredName}.schema.json`);
    }
  }

  const vectorsFile = options.vectorsPath
    ? resolve(options.vectorsPath)
    : join(absSpecDir, 'vectors', 'conformance-vectors-v1.json');
  const parsed = JSON.parse(readFileSync(vectorsFile, 'utf8')) as ConformanceVectorFile;
  if (parsed.schema !== 'agent-os-conformance-vectors/v1') {
    throw new Error(`Invalid conformance vectors schema: ${String(parsed.schema)}`);
  }

  const results: ConformanceVectorOutcome[] = [];
  for (const v of parsed.vectors) {
    results.push(await evaluateConformanceVector(v, schemas));
  }
  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  const schemasValidated = [...schemas.keys()].sort();

  const reportBody = {
    schema: CONFORMANCE_REPORT_SCHEMA,
    specVersion: '1.0.0' as const,
    ok: failed === 0,
    schemasValidated,
    totalVectors: results.length,
    passed,
    failed,
    results,
  };
  const reportSha256 = createHash('sha256')
    .update(canonicalDecisionJson(reportBody), 'utf8')
    .digest('hex');

  return {
    ...reportBody,
    reportSha256,
  };
}

export const REQUIRED_SPEC_V11_SCHEMAS = [
  'workload-identity-v1.1',
  'pq-cosignature-v1.1',
  'vop-close-match-v1.1',
] as const;

export interface ProtocolV11Vector {
  id: string;
  kind: 'vop-close-match' | 'workload-identity' | 'pq-cosignature';
  description: string;
  expectValid: boolean;
  expectedErrorSubstring?: string;
  input: Record<string, unknown>;
}

export interface ProtocolV11ConformanceReport {
  schema: 'agent-os-conformance-report/v1.1';
  specVersion: '1.1.0';
  backwardCompatibleWith: '1.0.0';
  ok: boolean;
  schemasValidated: string[];
  totalVectors: number;
  passed: number;
  failed: number;
  results: Array<{
    id: string;
    kind: string;
    expectValid: boolean;
    actualValid: boolean;
    passed: boolean;
    errors: string[];
  }>;
  reportSha256: string;
}

/**
 * Evaluates additive Open Protocol v1.1 conformance vectors (`spec/v1.1/`) covering
 * WAG `workload-identity`, Hybrid PQ `pq-cosignature`, and EU VoP `vop-close-match`.
 */
export async function runProtocolV11AdditiveSuite(options: {
  specV11Dir: string;
  vectorsPath?: string;
}): Promise<ProtocolV11ConformanceReport> {
  const absDir = resolve(options.specV11Dir);
  const schemas = loadSpecSchemas(absDir);
  for (const name of REQUIRED_SPEC_V11_SCHEMAS) {
    if (!schemas.has(name)) {
      throw new Error(`Missing required Open Protocol v1.1 schema: ${name}.schema.json`);
    }
  }
  const vectorsFile = options.vectorsPath
    ? resolve(options.vectorsPath)
    : join(absDir, 'vectors', 'conformance-vectors-v1.1.json');
  const parsed = JSON.parse(readFileSync(vectorsFile, 'utf8')) as {
    schema: string;
    vectors: ProtocolV11Vector[];
  };
  if (parsed.schema !== 'agent-os-conformance-vectors/v1.1') {
    throw new Error(`Invalid v1.1 vectors schema: ${String(parsed.schema)}`);
  }

  const results: ProtocolV11ConformanceReport['results'] = [];
  for (const v of parsed.vectors) {
    const errors: string[] = [];
    let actualValid = false;
    if (v.kind === 'vop-close-match') {
      const req = v.input.request as RequestTermsDigestInput;
      const schemaRes = validateArtifactAgainstSchema(schemas, 'vop-close-match-v1.1', req);
      errors.push(...schemaRes.errors);
      if (schemaRes.valid) {
        const digest = computeRequestTermsDigest(req);
        if (digest !== v.input.expectedTermsDigest) {
          errors.push(`TERMS_DIGEST_MISMATCH: expected=${String(v.input.expectedTermsDigest)} got=${digest}`);
        } else {
          actualValid = true;
        }
      }
    } else if (v.kind === 'workload-identity') {
      const schemaRes = validateArtifactAgainstSchema(schemas, 'workload-identity-v1.1', v.input.artifact);
      errors.push(...schemaRes.errors);
      actualValid = schemaRes.valid;
    } else if (v.kind === 'pq-cosignature') {
      const art = v.input.artifact as Record<string, unknown>;
      const schemaRes = validateArtifactAgainstSchema(schemas, 'pq-cosignature-v1.1', art);
      errors.push(...schemaRes.errors);
      if (schemaRes.valid) {
        if (art.bound_payload_digest !== v.input.payloadDigest) {
          errors.push('PQ_DIGEST_BINDING_MISMATCH');
        } else {
          actualValid = true;
        }
      }
    }

    let passed = actualValid === v.expectValid;
    if (!v.expectValid && v.expectedErrorSubstring) {
      if (!errors.some((e) => e.includes(v.expectedErrorSubstring!))) {
        passed = false;
        errors.push(`Expected error substring "${v.expectedErrorSubstring}", got "${errors.join(' | ')}"`);
      }
    }
    results.push({ id: v.id, kind: v.kind, expectValid: v.expectValid, actualValid, passed, errors });
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  const body = {
    schema: 'agent-os-conformance-report/v1.1' as const,
    specVersion: '1.1.0' as const,
    backwardCompatibleWith: '1.0.0' as const,
    ok: failed === 0,
    schemasValidated: [...schemas.keys()].sort(),
    totalVectors: results.length,
    passed,
    failed,
    results,
  };
  const reportSha256 = createHash('sha256')
    .update(canonicalDecisionJson(body), 'utf8')
    .digest('hex');
  return { ...body, reportSha256 };
}

export const REQUIRED_SPEC_V12_SCHEMAS = [
  'hybrid-pq-cosignature',
  'hybrid-kem-envelope',
  'concordium-pq-commitment',
] as const;

export interface ProtocolV12Vector {
  id: string;
  kind:
    | 'hybrid-decision-receipt'
    | 'pq-artifact-cosignature'
    | 'hybrid-kem-envelope'
    | 'concordium-pq-commitment';
  description: string;
  expectValid: boolean;
  expectedErrorCode?: string;
  input: Record<string, unknown>;
}

export interface ProtocolV12ConformanceReport {
  schema: 'agent-os-conformance-report/v1.2';
  specVersion: '1.2.0';
  backwardCompatibleWith: readonly ['1.0.0', '1.1.0'];
  ok: boolean;
  schemasValidated: string[];
  totalVectors: number;
  passed: number;
  failed: number;
  results: Array<{
    id: string;
    kind: string;
    expectValid: boolean;
    actualValid: boolean;
    passed: boolean;
    errors: string[];
  }>;
  reportSha256: string;
}

/**
 * Evaluates Open Protocol v1.2 Hybrid Post-Quantum conformance vectors (`spec/v1.2/`)
 * against Draft 2020-12 JSON Schemas and real NIST FIPS-204 (`ML-DSA-65`) / FIPS-205
 * (`SLH-DSA-SHA2-128s`) signature providers.
 */
export async function runProtocolV12AdditiveSuite(options: {
  specV12Dir: string;
  vectorsPath?: string;
  pqProviders?: Partial<Record<PqAlgorithm, PqSignatureProvider>>;
  productionMode?: boolean;
}): Promise<ProtocolV12ConformanceReport> {
  const absDir = resolve(options.specV12Dir);
  const schemas = loadSpecSchemas(absDir);
  for (const name of REQUIRED_SPEC_V12_SCHEMAS) {
    if (!schemas.has(name)) {
      throw new Error(`Missing required Open Protocol v1.2 schema: ${name}.schema.json`);
    }
  }
  const vectorsFile = options.vectorsPath
    ? resolve(options.vectorsPath)
    : join(absDir, 'vectors', 'conformance-vectors-v1.2.json');
  const parsed = JSON.parse(readFileSync(vectorsFile, 'utf8')) as {
    schema: string;
    vectors: ProtocolV12Vector[];
  };
  if (parsed.schema !== 'agent-os-conformance-vectors/v1.2') {
    throw new Error(`Invalid v1.2 vectors schema: ${String(parsed.schema)}`);
  }

  const results: ProtocolV12ConformanceReport['results'] = [];
  for (const v of parsed.vectors) {
    const errors: string[] = [];
    let actualValid = false;
    try {
      if (v.kind === 'hybrid-decision-receipt') {
        const receipt = v.input.receipt as HybridDecisionReceipt;
        if (receipt.pq_cosignature) {
          const schemaRes = validateArtifactAgainstSchema(
            schemas,
            'hybrid-pq-cosignature',
            receipt.pq_cosignature,
          );
          if (!schemaRes.valid) {
            errors.push(...schemaRes.errors);
          }
        }
        const res = await verifyHybridDecisionReceipt(receipt, {
          expectedTermsDigest:
            typeof v.input.expectedTermsDigest === 'string'
              ? v.input.expectedTermsDigest
              : undefined,
          requirePq: Boolean(v.input.requirePq),
          trustedPqPublicKeys: Array.isArray(v.input.trustedPqPublicKeys)
            ? (v.input.trustedPqPublicKeys as string[])
            : undefined,
          trustedPqKeyHashes: Array.isArray(v.input.trustedPqKeyHashes)
            ? (v.input.trustedPqKeyHashes as string[])
            : undefined,
          pqProviders: options.pqProviders,
          productionMode: options.productionMode ?? true,
        });
        actualValid = res.valid && errors.length === 0;
        if (!res.valid) {
          errors.push(res.code || res.reason || 'PQ_COSIGNATURE_INVALID');
        }
      } else if (v.kind === 'pq-artifact-cosignature') {
        const envelope = v.input.envelope as PqArtifactCosignatureEnvelope | undefined;
        if (envelope) {
          const schemaRes = validateArtifactAgainstSchema(schemas, 'hybrid-pq-cosignature', envelope);
          if (!schemaRes.valid) errors.push(...schemaRes.errors);
        }
        const res = await verifyPqArtifactCosignature(
          String(v.input.artifactDigest ?? ''),
          String(v.input.domainPrefix ?? '') as PqDomainPrefix,
          envelope,
          {
            requirePq: Boolean(v.input.requirePq),
            trustedPqPublicKeys: Array.isArray(v.input.trustedPqPublicKeys)
              ? (v.input.trustedPqPublicKeys as string[])
              : undefined,
            trustedPqKeyHashes: Array.isArray(v.input.trustedPqKeyHashes)
              ? (v.input.trustedPqKeyHashes as string[])
              : undefined,
            pqProviders: options.pqProviders,
            productionMode: options.productionMode ?? true,
          },
        );
        actualValid = res.valid && errors.length === 0;
        if (!res.valid) {
          errors.push(res.code || res.reason || 'PQ_COSIGNATURE_INVALID');
        }
      } else if (v.kind === 'hybrid-kem-envelope') {
        const schemaRes = validateArtifactAgainstSchema(
          schemas,
          'hybrid-kem-envelope',
          v.input.envelope,
        );
        actualValid = schemaRes.valid;
        if (!schemaRes.valid) {
          errors.push('KEM_DOWNGRADE_REJECTED', ...schemaRes.errors);
        }
      } else if (v.kind === 'concordium-pq-commitment') {
        const schemaRes = validateArtifactAgainstSchema(
          schemas,
          'concordium-pq-commitment',
          v.input.commitment,
        );
        actualValid = schemaRes.valid;
        if (!schemaRes.valid) {
          errors.push(...schemaRes.errors);
        }
      }
    } catch (err) {
      actualValid = false;
      errors.push(err instanceof Error ? err.message : String(err));
    }

    let passed = actualValid === v.expectValid;
    if (passed && !v.expectValid && v.expectedErrorCode) {
      if (!errors.some((e) => e.includes(v.expectedErrorCode!))) {
        passed = false;
        errors.push(`Expected error code "${v.expectedErrorCode}", got "${errors.join(' | ')}"`);
      }
    }
    results.push({ id: v.id, kind: v.kind, expectValid: v.expectValid, actualValid, passed, errors });
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  const body = {
    schema: 'agent-os-conformance-report/v1.2' as const,
    specVersion: '1.2.0' as const,
    backwardCompatibleWith: ['1.0.0', '1.1.0'] as const,
    ok: failed === 0,
    schemasValidated: [...schemas.keys()].sort(),
    totalVectors: results.length,
    passed,
    failed,
    results,
  };
  const reportSha256 = createHash('sha256')
    .update(canonicalDecisionJson(body), 'utf8')
    .digest('hex');
  return { ...body, reportSha256 };
}
