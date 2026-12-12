// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Pure W3C WebCrypto (`crypto.subtle`) Offline Verifier for Agent OS Protocol
 * (`apps/auditor-portal/verifier.mjs` — Phase 20 / AO-20D).
 *
 * ZERO Node built-in imports, ZERO external libraries, ZERO network calls.
 * Runs identically inside modern browsers (`file://` or HTTPS with `connect-src 'none'`)
 * and inside Node 22+ `globalThis.crypto.subtle` automated verification.
 */

import { verifyMlDsa65, verifySlhDsaSha2_128s } from './pq-browser-verifier.mjs';

const DECISION_RECEIPT_DOMAIN_PREFIX = 'agent-os-decision-receipt-v1:';
const EXECUTION_ATTESTATION_DOMAIN_PREFIX = 'agent-os-execution-attestation-v1:';
const COMPLIANCE_PACK_PREFIX = 'agent-os-compliance-pack-v1:';
const AUDIT_CHAIN_GENESIS_HASH = '0'.repeat(64);

function verifyRealPqEnvelopeBrowser(pq, expectedDigest, expectedDomainPrefix) {
  const validPairs = { 'ML-DSA-65': 'FIPS-204', 'SLH-DSA-SHA2-128s': 'FIPS-205' };
  if (!pq || typeof pq !== 'object') return { ok: false, code: 'PQ_COSIGNATURE_INVALID' };
  if (pq.domainPrefix !== expectedDomainPrefix) return { ok: false, code: 'PQ_COSIGNATURE_INVALID' };
  if (String(pq.classicalPayloadDigest || '').toLowerCase() !== String(expectedDigest || '').toLowerCase()) {
    return { ok: false, code: 'PQ_DIGEST_BINDING_MISMATCH' };
  }
  if (!validPairs[pq.algorithm] || pq.nistFips !== validPairs[pq.algorithm]) {
    return { ok: false, code: 'PQ_COSIGNATURE_INVALID' };
  }
  if (typeof pq.publicKeyBase64Url !== 'string' || !pq.publicKeyBase64Url || typeof pq.signatureBase64Url !== 'string' || !pq.signatureBase64Url) {
    return { ok: false, code: 'PQ_COSIGNATURE_INVALID' };
  }
  const msgBytes = encoder.encode(`${expectedDomainPrefix}${String(expectedDigest).toLowerCase()}`);
  const pubBytes = base64ToBytes(pq.publicKeyBase64Url);
  const sigBytes = base64ToBytes(pq.signatureBase64Url);
  const cryptoOk =
    pq.algorithm === 'ML-DSA-65'
      ? verifyMlDsa65(sigBytes, msgBytes, pubBytes)
      : verifySlhDsaSha2_128s(sigBytes, msgBytes, pubBytes);
  if (!cryptoOk) return { ok: false, code: 'PQ_COSIGNATURE_INVALID' };
  return { ok: true };
}

const FORBIDDEN_SECRET_PATTERNS = [
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
];

const encoder = new TextEncoder();

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',') + ']';
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export async function sha256Hex(input) {
  const bytes = typeof input === 'string' ? encoder.encode(input) : input;
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return bytesToHex(new Uint8Array(digest));
}

function base64ToBytes(b64) {
  const normalized = b64.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function pemToSpkiDer(pem) {
  const clean = String(pem)
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, '')
    .replace(/-----END [A-Z0-9 ]+-----/g, '')
    .replace(/\s+/g, '');
  return base64ToBytes(clean);
}

function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function decodeSignature(sig) {
  const trimmed = String(sig || '').trim();
  if (/^[a-fA-F0-9]{128}$/.test(trimmed)) return hexToBytes(trimmed);
  return base64ToBytes(trimmed);
}

function scanSecrets(value, path, errors) {
  if (typeof value === 'string') {
    for (const pat of FORBIDDEN_SECRET_PATTERNS) {
      if (pat.test(value)) {
        errors.push(`SECRET_VALUE_DETECTED at ${path}`);
        return;
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) scanSecrets(value[i], `${path}[${i}]`, errors);
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      scanSecrets(v, `${path}.${k}`, errors);
    }
  }
}

export async function verifyDecisionReceiptWebCrypto(receipt) {
  const errors = [];
  if (!receipt || typeof receipt !== 'object' || !receipt.payload || !receipt.signer) {
    return { valid: false, artifactKind: 'decision-receipt', errors: ['INVALID_RECEIPT_STRUCTURE'] };
  }

  const p = receipt.payload;
  const normalizedPayload = {
    version: 1,
    request_id: p.request_id,
    lobby_id: p.lobby_id,
    decision: p.decision,
    agent_id: p.agent_id,
    ...(p.mandate_ref ? { mandate_ref: String(p.mandate_ref).trim() } : {}),
    terms_digest: String(p.terms_digest || '').toLowerCase(),
    decided_by: p.decided_by,
    decided_at: p.decided_at,
  };

  const canonicalBytes = encoder.encode(`${DECISION_RECEIPT_DOMAIN_PREFIX}${canonicalJson(normalizedPayload)}`);
  const expectedDigest = await sha256Hex(canonicalBytes);
  if (receipt.payload_digest !== expectedDigest) {
    errors.push('PAYLOAD_DIGEST_MISMATCH');
  }

  const scheme = receipt.signer.scheme;
  const pubPem = receipt.signer.public_key;
  if (!pubPem) {
    errors.push('MISSING_PUBLIC_KEY');
  } else {
    try {
      const spki = pemToSpkiDer(pubPem);
      const sigBytes = decodeSignature(receipt.signature);
      if (scheme === 'ed25519') {
        const key = await globalThis.crypto.subtle.importKey('spki', spki, { name: 'Ed25519' }, false, ['verify']);
        const ok = await globalThis.crypto.subtle.verify({ name: 'Ed25519' }, key, sigBytes, canonicalBytes);
        if (!ok) errors.push('INVALID_ED25519_SIGNATURE');
      } else if (scheme === 'es256') {
        const key = await globalThis.crypto.subtle.importKey(
          'spki',
          spki,
          { name: 'ECDSA', namedCurve: 'P-256' },
          false,
          ['verify'],
        );
        const ok = await globalThis.crypto.subtle.verify(
          { name: 'ECDSA', hash: 'SHA-256' },
          key,
          sigBytes,
          canonicalBytes,
        );
        if (!ok) errors.push('INVALID_ES256_SIGNATURE');
      } else {
        errors.push(`UNSUPPORTED_WEBCRYPTO_SCHEME:${scheme}`);
      }
    } catch (err) {
      errors.push(`CRYPTO_VERIFY_ERROR:${err instanceof Error ? err.message : String(err)}`);
    }
  }

  let pqStatus = 'classical-only';
  if (receipt.pq_cosignature) {
    const pq = receipt.pq_cosignature;
    const pqCheck = verifyRealPqEnvelopeBrowser(pq, receipt.payload_digest, 'agent-os-pq-cosig-v1:');
    if (!pqCheck.ok) {
      errors.push(pqCheck.code);
    } else {
      pqStatus = `hybrid-bound:${pq.algorithm}(${pq.nistFips})`;
    }
  }

  return {
    valid: errors.length === 0,
    artifactKind: 'decision-receipt',
    errors,
    summary: {
      requestId: p.request_id,
      decision: p.decision,
      decidedBy: p.decided_by,
      scheme,
      payloadDigest: receipt.payload_digest,
      termsDigest: p.terms_digest,
      pqCosignature: pqStatus,
      pqCryptoVerified: Boolean(receipt.pq_cosignature && errors.length === 0),
    },
  };
}

export async function verifyGovernanceAuditBundleWebCrypto(bundle) {
  const errors = [];
  if (!bundle || bundle.schemaVersion !== '1.0' || !Array.isArray(bundle.chain)) {
    return { valid: false, artifactKind: 'governance-audit-bundle', errors: ['INVALID_AUDIT_BUNDLE_SCHEMA'] };
  }

  scanSecrets(bundle, 'bundle', errors);

  let prev = AUDIT_CHAIN_GENESIS_HASH;
  for (let i = 0; i < bundle.chain.length; i += 1) {
    const entry = bundle.chain[i];
    if (entry.index !== i) errors.push(`CHAIN_INDEX_MISMATCH at ${i}`);
    if (entry.prevHash !== prev) errors.push(`CHAIN_PREV_HASH_MISMATCH at ${i}`);
    const recomputed = await sha256Hex(
      `${entry.prevHash}\n${canonicalJson({
        index: entry.index,
        kind: entry.kind,
        timestamp: entry.timestamp,
        id: entry.id,
        summary: entry.summary,
        payload: entry.payload,
      })}`,
    );
    if (entry.entryHash !== recomputed) errors.push(`CHAIN_ENTRY_HASH_MISMATCH at ${i}`);
    prev = entry.entryHash;
  }

  if (bundle.chainHeadHash !== prev) {
    errors.push('CHAIN_HEAD_HASH_MISMATCH');
  }

  const { bundleSha256, ...rest } = bundle;
  const expectedBundleSha = await sha256Hex(canonicalJson(rest));
  if (bundleSha256 !== expectedBundleSha) {
    errors.push('BUNDLE_SHA256_MISMATCH');
  }

  let verifiedReceipts = 0;
  for (const receipt of bundle.decisionReceipts || []) {
    const recRes = await verifyDecisionReceiptWebCrypto(receipt);
    if (recRes.valid) verifiedReceipts += 1;
    else errors.push(`RECEIPT_INVALID(${receipt?.payload?.request_id || 'unknown'}): ${recRes.errors.join(', ')}`);
  }

  return {
    valid: errors.length === 0,
    artifactKind: 'governance-audit-bundle',
    errors,
    summary: {
      workspaceName: bundle.workspaceName,
      protocolVersion: bundle.protocolVersion,
      chainLength: bundle.chain.length,
      verifiedReceipts,
      verdicts: (bundle.verificationVerdicts || []).length,
      refusals: (bundle.capabilityRefusals || []).length,
      bundleSha256,
    },
    chain: bundle.chain,
  };
}

export async function verifyCompliancePackWebCrypto(pack) {
  const errors = [];
  if (!pack || pack.schema !== 'agent-os-compliance-pack/v1') {
    return { valid: false, artifactKind: 'compliance-evidence-pack', errors: ['INVALID_COMPLIANCE_PACK_SCHEMA'] };
  }
  if (!pack.disclaimer || !String(pack.disclaimer).includes('TECHNICAL EVIDENCE ARTIFACT ONLY')) {
    errors.push('MISSING_TECHNICAL_EVIDENCE_DISCLAIMER');
  }
  scanSecrets(pack, 'compliancePack', errors);

  const auditRes = await verifyGovernanceAuditBundleWebCrypto(pack.auditBundle);
  if (!auditRes.valid) {
    for (const e of auditRes.errors) errors.push(`EMBEDDED_AUDIT_INVALID:${e}`);
  }

  const { packSha256, ...rest } = pack;
  const expectedSha = await sha256Hex(`${COMPLIANCE_PACK_PREFIX}${canonicalJson(rest)}`);
  if (packSha256 !== expectedSha) {
    errors.push('COMPLIANCE_PACK_SHA256_MISMATCH');
  }

  return {
    valid: errors.length === 0,
    artifactKind: 'compliance-evidence-pack',
    errors,
    summary: {
      framework: pack.framework,
      organizationId: pack.organizationId,
      totalControls: (pack.controls || []).length,
      evidencedControls: (pack.controls || []).filter((c) => c.status === 'evidenced').length,
      packSha256,
    },
    controls: pack.controls || [],
    disclaimer: pack.disclaimer,
  };
}

export async function verifyCycloneDxSbomWebCrypto(sbom) {
  const errors = [];
  if (!sbom || sbom.bomFormat !== 'CycloneDX') {
    errors.push('INVALID_CYCLONEDX_BOM_FORMAT');
  }
  if (sbom?.specVersion !== '1.5') {
    errors.push(`UNSUPPORTED_CYCLONEDX_SPEC_VERSION:${String(sbom?.specVersion)}`);
  }
  if (!Array.isArray(sbom?.components) || sbom.components.length === 0) {
    errors.push('EMPTY_SBOM_COMPONENTS');
  }
  scanSecrets(sbom, 'sbom', errors);
  const sbomSha256 = await sha256Hex(canonicalJson(sbom));

  return {
    valid: errors.length === 0,
    artifactKind: 'cyclonedx-sbom',
    errors,
    summary: {
      bomFormat: sbom?.bomFormat,
      specVersion: sbom?.specVersion,
      componentCount: Array.isArray(sbom?.components) ? sbom.components.length : 0,
      serialNumber: sbom?.serialNumber || 'n/a',
      sbomSha256,
    },
  };
}

export async function verifyAttackScoreboardWebCrypto(scoreboard) {
  const errors = [];
  if (!scoreboard || scoreboard.schema !== 'agent-os-attack-scoreboard/v1') {
    return { valid: false, artifactKind: 'attack-scoreboard', errors: ['INVALID_ATTACK_SCOREBOARD_SCHEMA'] };
  }
  scanSecrets(scoreboard, 'attackScoreboard', errors);
  const { scoreboardSha256, ...rest } = scoreboard;
  const expectedSha = await sha256Hex(`agent-os-attack-scoreboard-v1:${canonicalJson(rest)}`);
  if (scoreboardSha256 !== expectedSha) {
    errors.push('ATTACK_SCOREBOARD_SHA256_MISMATCH');
  }
  if (!scoreboard.summary?.allDefended || Number(scoreboard.summary?.falseGreenCount ?? 1) !== 0) {
    errors.push('ATTACK_SCOREBOARD_NOT_ALL_DEFENDED');
  }
  return {
    valid: errors.length === 0,
    artifactKind: 'attack-scoreboard',
    errors,
    summary: {
      attacksRefused: `${scoreboard.summary?.attacksRefused ?? 0}/${scoreboard.summary?.totalAttacks ?? 0}`,
      refusalRatePct: `${scoreboard.summary?.refusalRatePct ?? 0}%`,
      distinctRefusalCodes: scoreboard.summary?.distinctRefusalCodes ?? 0,
      impostorFuzzTrials: scoreboard.summary?.impostorFuzzTrials ?? 0,
      falseGreenCount: scoreboard.summary?.falseGreenCount ?? 0,
      scoreboardSha256,
    },
  };
}

export async function verifyCodeAuditReportWebCrypto(report) {
  const errors = [];
  if (!report || report.schema !== 'agent-os-code-audit/v1') {
    return { valid: false, artifactKind: 'code-audit-report', errors: ['INVALID_CODE_AUDIT_SCHEMA'] };
  }
  scanSecrets(report, 'codeAuditReport', errors);
  const { reportSha256, ...rest } = report;
  const expectedSha = await sha256Hex(`agent-os-code-audit-v1:${canonicalJson(rest)}`);
  if (reportSha256 !== expectedSha) {
    errors.push('CODE_AUDIT_SHA256_MISMATCH');
  }
  return {
    valid: errors.length === 0,
    artifactKind: 'code-audit-report',
    errors,
    summary: {
      mode: report.mode,
      unitsAudited: report.summary?.unitsAudited ?? 0,
      confirmedCount: report.summary?.confirmedCount ?? 0,
      disprovedCount: report.summary?.disprovedCount ?? 0,
      unclearCount: report.summary?.unclearCount ?? 0,
      chainsIdentified: report.summary?.chainsIdentified ?? 0,
      reportSha256,
    },
  };
}

export async function verifyExecutionAttestationWebCrypto(attestation) {
  const errors = [];
  if (!attestation?.payload || attestation.payload.schema !== 'agent-os-execution-attestation/v1.2') {
    return { valid: false, artifactKind: 'execution-attestation', errors: ['INVALID_ATTESTATION_SCHEMA'] };
  }
  scanSecrets(attestation.payload, 'attestation.payload', errors);
  const signingText = `${EXECUTION_ATTESTATION_DOMAIN_PREFIX}${canonicalJson(attestation.payload)}`;
  const expectedDigest = await sha256Hex(signingText);
  if (expectedDigest !== attestation.payload_digest) {
    errors.push('PAYLOAD_DIGEST_MISMATCH');
  }
  try {
    const key = await globalThis.crypto.subtle.importKey(
      'spki',
      pemToSpkiDer(attestation.signer.public_key),
      { name: 'Ed25519' },
      false,
      ['verify'],
    );
    const sigOk = await globalThis.crypto.subtle.verify(
      { name: 'Ed25519' },
      key,
      decodeSignature(attestation.signature),
      encoder.encode(signingText),
    );
    if (!sigOk) errors.push('INVALID_ATTESTATION_SIGNATURE');
  } catch {
    errors.push('INVALID_ATTESTATION_SIGNATURE');
  }

  let pqCryptoVerified = false;
  if (attestation.pq_cosignature) {
    const pqCheck = verifyRealPqEnvelopeBrowser(
      attestation.pq_cosignature,
      attestation.payload_digest,
      'agent-os-pq-attestation-v1:',
    );
    if (!pqCheck.ok) {
      errors.push(pqCheck.code);
    } else {
      pqCryptoVerified = true;
    }
  }

  return {
    valid: errors.length === 0,
    artifactKind: 'execution-attestation',
    errors,
    summary: {
      attestationId: attestation.payload.attestation_id,
      taskId: attestation.payload.task_id,
      agentId: attestation.payload.agent_id,
      decisionReceiptDigest: attestation.payload.intent?.decisionReceiptDigest,
      toolCallsMerkleRoot: attestation.payload.execution?.toolCallsMerkleRoot,
      pqCryptoVerified,
    },
  };
}

export async function verifyAnyAuditArtifactWebCrypto(artifact) {
  if (!artifact || typeof artifact !== 'object') {
    return { valid: false, artifactKind: 'unknown', errors: ['INVALID_JSON_OBJECT'] };
  }
  if (artifact.payload?.schema === 'agent-os-execution-attestation/v1.2') {
    return verifyExecutionAttestationWebCrypto(artifact);
  }
  if (artifact.schema === 'agent-os-code-audit/v1') {
    return verifyCodeAuditReportWebCrypto(artifact);
  }
  if (artifact.schema === 'agent-os-attack-scoreboard/v1') {
    return verifyAttackScoreboardWebCrypto(artifact);
  }
  if (artifact.schema === 'agent-os-compliance-pack/v1') {
    return verifyCompliancePackWebCrypto(artifact);
  }
  if (artifact.schemaVersion === '1.0' && Array.isArray(artifact.chain)) {
    return verifyGovernanceAuditBundleWebCrypto(artifact);
  }
  if (artifact.payload && artifact.payload_digest && artifact.signer && artifact.signature) {
    return verifyDecisionReceiptWebCrypto(artifact);
  }
  if (artifact.bomFormat === 'CycloneDX') {
    return verifyCycloneDxSbomWebCrypto(artifact);
  }
  return {
    valid: false,
    artifactKind: 'unknown',
    errors: ['UNRECOGNIZED_ARTIFACT_FORMAT: expected ComplianceEvidencePack, GovernanceAuditBundle, DecisionReceipt, or CycloneDX 1.5 SBOM.'],
  };
}
