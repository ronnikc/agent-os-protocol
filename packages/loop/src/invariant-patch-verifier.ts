// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Governed Invariant Patch Verifier (`@agent-os/loop` — Phase 23 / AO-23D).
 *
 * Closes the loop from a confirmed finding in `agent-os-code-audit/v1` to a verified
 * invariant fix without ever auto-merging or weakening security gates:
 *
 *   1. Static security-gate regression guard (`PATCH_WEAKENS_SECURITY_GATE`): blocks any
 *      candidate patch that removes auth/receipt/SSRF/VoP checks or introduces unsafe sinks
 *      (`shell: true`, `eval(`, `alg === 'none'`, `removable: true`).
 *   2. Isolated sandbox red-to-green verification: confirms the reproduction test FAILS
 *      before the patch (`redBeforePatch === true`) and PASSES after the patch
 *      (`greenAfterPatch === true`), and confirms zero remaining audit findings on the file.
 *   3. Mandatory human `DecisionReceipt` promotion gate (`APPROVAL_REQUIRED`): never
 *      auto-applies without a cryptographically verified human signature over canonical
 *      `termsDigest`.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  computeRequestTermsDigest,
  runSecurityCodeAudit,
  verifyDecisionReceipt,
  type DecisionReceipt,
} from '@agent-os-protocol/protocol-core';

export const PATCH_WEAKENS_SECURITY_GATE_CODE = 'PATCH_WEAKENS_SECURITY_GATE' as const;
export const PATCH_SANDBOX_VERIFICATION_FAILED_CODE = 'PATCH_SANDBOX_VERIFICATION_FAILED' as const;

export interface InvariantPatchProposalInput {
  findingId: string;
  filePath: string;
  originalContent: string;
  patchedContent: string;
  /** Reproduction test executed in an isolated sandbox dir before and after patching. */
  reproductionTest: (sandboxDir: string, targetFileFullPath: string) => Promise<boolean> | boolean;
  /** Required to promote the verified patch; missing/invalid returns fail-closed APPROVAL_REQUIRED. */
  humanDecisionReceipt?: DecisionReceipt;
}

export interface InvariantPatchVerificationResult {
  allowed: boolean;
  verifiedInSandbox: boolean;
  redBeforePatch: boolean;
  greenAfterPatch: boolean;
  remainingConfirmedFindings: number;
  patchSha256: string;
  termsDigest: string;
  receiptDigest?: string;
  code?:
    | typeof PATCH_WEAKENS_SECURITY_GATE_CODE
    | typeof PATCH_SANDBOX_VERIFICATION_FAILED_CODE
    | 'APPROVAL_REQUIRED';
  error?: string;
}

const PROTECTED_GATE_TOKENS: readonly { name: string; pattern: RegExp }[] = [
  { name: 'verifyDecisionReceipt', pattern: /\bverifyDecisionReceipt\b/ },
  { name: 'validateFacilitatorUrl', pattern: /\bvalidateFacilitatorUrl\b/ },
  { name: 'validateWagEndpointUrl', pattern: /\bvalidateWagEndpointUrl\b/ },
  { name: 'evaluatePayeeVerificationGate', pattern: /\bevaluatePayeeVerificationGate\b/ },
  { name: 'requirePermission', pattern: /\brequirePermission\b/ },
  { name: 'removable: false', pattern: /removable\s*:\s*false/ },
];

const FORBIDDEN_INTRODUCED_SINKS: readonly { name: string; pattern: RegExp }[] = [
  { name: 'shell: true', pattern: /shell\s*:\s*true/ },
  { name: 'eval()', pattern: /\beval\s*\(/ },
  { name: 'new Function()', pattern: /\bnew Function\s*\(/ },
  { name: 'alg === "none"', pattern: /alg\s*===?\s*['"]none['"]/ },
];

export function detectSecurityGateWeakening(
  originalContent: string,
  patchedContent: string,
): { weakened: boolean; reason?: string } {
  for (const gate of PROTECTED_GATE_TOKENS) {
    if (gate.pattern.test(originalContent) && !gate.pattern.test(patchedContent)) {
      return {
        weakened: true,
        reason: `Candidate patch removes protected security gate '${gate.name}'.`,
      };
    }
  }
  for (const sink of FORBIDDEN_INTRODUCED_SINKS) {
    if (!sink.pattern.test(originalContent) && sink.pattern.test(patchedContent)) {
      return {
        weakened: true,
        reason: `Candidate patch introduces forbidden unsafe sink '${sink.name}'.`,
      };
    }
  }
  return { weakened: false };
}

export async function verifyInvariantPatchProposal(
  input: InvariantPatchProposalInput,
): Promise<InvariantPatchVerificationResult> {
  const patchSha256 = createHash('sha256')
    .update(`${input.filePath}\n---\n${input.originalContent}\n+++\n${input.patchedContent}`, 'utf8')
    .digest('hex');

  const termsDigest = computeRequestTermsDigest({
    title: 'Promote verified security invariant patch',
    category: 'security_patch',
    terms: {
      findingId: input.findingId,
      filePath: input.filePath,
      patchSha256,
    },
  });

  // 1. Fail-closed static security gate weakening guard
  const weakCheck = detectSecurityGateWeakening(input.originalContent, input.patchedContent);
  if (weakCheck.weakened) {
    return {
      allowed: false,
      verifiedInSandbox: false,
      redBeforePatch: false,
      greenAfterPatch: false,
      remainingConfirmedFindings: -1,
      patchSha256,
      termsDigest,
      code: PATCH_WEAKENS_SECURITY_GATE_CODE,
      error: weakCheck.reason,
    };
  }

  // 2. Isolated sandbox red -> green verification + post-patch audit re-scan
  const sandboxDir = mkdtempSync(join(tmpdir(), 'agent-os-patch-verify-'));
  let redBeforePatch = false;
  let greenAfterPatch = false;
  let remainingConfirmedFindings = 0;

  try {
    const targetFull = join(sandboxDir, input.filePath);
    mkdirSync(dirname(targetFull), { recursive: true });
    writeFileSync(targetFull, input.originalContent, 'utf8');

    const beforePassed = await input.reproductionTest(sandboxDir, targetFull);
    redBeforePatch = !beforePassed;
    if (!redBeforePatch) {
      return {
        allowed: false,
        verifiedInSandbox: false,
        redBeforePatch: false,
        greenAfterPatch: false,
        remainingConfirmedFindings: -1,
        patchSha256,
        termsDigest,
        code: PATCH_SANDBOX_VERIFICATION_FAILED_CODE,
        error: 'Reproduction test did not fail before patch (red-before invariant not satisfied).',
      };
    }

    writeFileSync(targetFull, input.patchedContent, 'utf8');
    greenAfterPatch = Boolean(await input.reproductionTest(sandboxDir, targetFull));
    if (!greenAfterPatch) {
      return {
        allowed: false,
        verifiedInSandbox: false,
        redBeforePatch: true,
        greenAfterPatch: false,
        remainingConfirmedFindings: -1,
        patchSha256,
        termsDigest,
        code: PATCH_SANDBOX_VERIFICATION_FAILED_CODE,
        error: 'Reproduction test failed after applying patch (green-after invariant not satisfied).',
      };
    }

    const postAudit = await runSecurityCodeAudit({ workspaceDir: sandboxDir });
    remainingConfirmedFindings = postAudit.summary.confirmedCount;
    if (remainingConfirmedFindings > 0) {
      return {
        allowed: false,
        verifiedInSandbox: false,
        redBeforePatch: true,
        greenAfterPatch: true,
        remainingConfirmedFindings,
        patchSha256,
        termsDigest,
        code: PATCH_SANDBOX_VERIFICATION_FAILED_CODE,
        error: `Post-patch code audit still reports ${remainingConfirmedFindings} confirmed finding(s).`,
      };
    }
  } finally {
    rmSync(sandboxDir, { recursive: true, force: true });
  }

  // 3. Mandatory human DecisionReceipt promotion gate
  if (!input.humanDecisionReceipt) {
    return {
      allowed: false,
      verifiedInSandbox: true,
      redBeforePatch: true,
      greenAfterPatch: true,
      remainingConfirmedFindings: 0,
      patchSha256,
      termsDigest,
      code: 'APPROVAL_REQUIRED',
      error: `Invariant patch verified red->green in sandbox; signed human DecisionReceipt required for termsDigest=${termsDigest}.`,
    };
  }

  const verified = verifyDecisionReceipt(input.humanDecisionReceipt, {
    expectedTermsDigest: termsDigest,
  });
  if (!verified.valid || input.humanDecisionReceipt.payload.decision !== 'approved') {
    return {
      allowed: false,
      verifiedInSandbox: true,
      redBeforePatch: true,
      greenAfterPatch: true,
      remainingConfirmedFindings: 0,
      patchSha256,
      termsDigest,
      code: 'APPROVAL_REQUIRED',
      error: `Supplied DecisionReceipt failed verification: ${verified.reason ?? 'not approved'}`,
    };
  }

  return {
    allowed: true,
    verifiedInSandbox: true,
    redBeforePatch: true,
    greenAfterPatch: true,
    remainingConfirmedFindings: 0,
    patchSha256,
    termsDigest,
    receiptDigest: input.humanDecisionReceipt.payload_digest,
  };
}
