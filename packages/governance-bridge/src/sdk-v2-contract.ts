// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 53 / Sprint 53.0.2 (P21) — Unified SDK v2 Handoff & Delivery-Result Contract.
 *
 * Implements the single authoritative `agent-os/sdk-v2-handoff-result/v1` contract shared
 * across TypeScript, Python, Go, and Rust (`spec/conformance/sdk-v2-handoff-result-v1.json`
 * and `spec/conformance/delivery-record-v1.json`).
 */

import {
  verifyDeliveryRecordCrossOrg,
  type CrossOrgDeliveryVerificationOptions,
  type CrossOrgDeliveryVerificationResult,
} from '@agent-os-protocol/protocol-core';

export const SDK_V2_HANDOFF_RESULT_SCHEMA = 'agent-os/sdk-v2-handoff-result/v1' as const;

export type SdkV2ResumeMode = 'native_resume' | 'rebuilt_context' | 'fresh_start';

export type SdkV2HandoffDecisionCode =
  | 'HANDOFF_ALLOWED'
  | 'INVALID_HANDOFF_REQUEST'
  | 'LOCAL_ONLY_CLOUD_EXPORT_BLOCKED'
  | 'AMBIENT_AUTHORITY_INHERITANCE_BLOCKED'
  | 'RECONCILIATION_REQUIRED_BEFORE_HANDOFF'
  | 'FALSE_NATIVE_CONTINUITY_CLAIM'
  | 'HANDOFF_APPROVAL_REQUIRED'
  | 'HANDOFF_PREVIEW_DRIFT'
  | 'BILLING_SWITCH_APPROVAL_REQUIRED';

export interface SdkV2HandoffRequest {
  projectLocalOnly: boolean;
  sourceRuntimeId: string;
  targetRuntimeId: string;
  targetIsLocalOnly: boolean;
  targetSupportsNativeResume: boolean;
  targetSupportsContextRebuild: boolean;
  hasStructuredContextSummary: boolean;
  priorSessionId?: string;
  nativeVendorContinuityClaimed: boolean;
  inheritedAuthorityKeys: string[];
  unconfirmedExternalActions: string[];
  previewDigest: string;
  confirmedPreviewDigest: string;
  confirmed: boolean;
  billingModeChanged: boolean;
  billingChangeApproved: boolean;
}

export interface SdkV2HandoffDecision {
  allowed: boolean;
  code: SdkV2HandoffDecisionCode;
  negotiatedResumeMode: SdkV2ResumeMode;
  reason: string;
}

const HEX64_RE = /^[0-9a-fA-F]{64}$/;

export function negotiateSdkV2ResumeMode(req: SdkV2HandoffRequest): SdkV2ResumeMode {
  const priorSid = String(req.priorSessionId ?? '').trim();
  const src = String(req.sourceRuntimeId ?? '').trim();
  const dst = String(req.targetRuntimeId ?? '').trim();
  if (priorSid && src && dst && src === dst && req.targetSupportsNativeResume) {
    return 'native_resume';
  }
  if (req.targetSupportsContextRebuild && req.hasStructuredContextSummary) {
    return 'rebuilt_context';
  }
  return 'fresh_start';
}

/**
 * Deterministic single-source-of-truth cross-provider handoff contract evaluator matching
 * Python, Go, and Rust identically across `spec/conformance/sdk-v2-handoff-result-v1.json`.
 */
export function evaluateSdkV2Handoff(req: SdkV2HandoffRequest): SdkV2HandoffDecision {
  const flags = ['projectLocalOnly', 'targetIsLocalOnly', 'targetSupportsNativeResume', 'targetSupportsContextRebuild',
    'hasStructuredContextSummary', 'nativeVendorContinuityClaimed', 'confirmed', 'billingModeChanged', 'billingChangeApproved'] as const;
  if (!req || flags.some(key => typeof req[key] !== 'boolean') ||
      [req.sourceRuntimeId, req.targetRuntimeId, req.previewDigest, req.confirmedPreviewDigest].some(v => typeof v !== 'string') ||
      (req.priorSessionId !== undefined && typeof req.priorSessionId !== 'string') ||
      !Array.isArray(req.inheritedAuthorityKeys) || !Array.isArray(req.unconfirmedExternalActions)) {
    return { allowed: false, code: 'INVALID_HANDOFF_REQUEST', negotiatedResumeMode: 'fresh_start',
      reason: 'Handoff fields must have their declared JSON types.' };
  }
  const negotiatedResumeMode = negotiateSdkV2ResumeMode(req);
  const src = String(req?.sourceRuntimeId ?? '').trim();
  const dst = String(req?.targetRuntimeId ?? '').trim();

  if (!src || !dst) {
    return {
      allowed: false,
      code: 'INVALID_HANDOFF_REQUEST',
      negotiatedResumeMode,
      reason: 'Both sourceRuntimeId and targetRuntimeId must be non-empty.',
    };
  }
  if (req.projectLocalOnly && !req.targetIsLocalOnly) {
    return {
      allowed: false,
      code: 'LOCAL_ONLY_CLOUD_EXPORT_BLOCKED',
      negotiatedResumeMode,
      reason: `local_only Project refuses cloud handoff to non-local runtime "${dst}".`,
    };
  }
  if (Array.isArray(req.inheritedAuthorityKeys) && req.inheritedAuthorityKeys.length > 0) {
    return {
      allowed: false,
      code: 'AMBIENT_AUTHORITY_INHERITANCE_BLOCKED',
      negotiatedResumeMode,
      reason: `Handoff cannot inherit ambient authority keys: ${req.inheritedAuthorityKeys.join(', ')}.`,
    };
  }
  if (Array.isArray(req.unconfirmedExternalActions) && req.unconfirmedExternalActions.length > 0) {
    return {
      allowed: false,
      code: 'RECONCILIATION_REQUIRED_BEFORE_HANDOFF',
      negotiatedResumeMode,
      reason: `Unconfirmed external action(s) must be reconciled before handoff: ${req.unconfirmedExternalActions.join(', ')}.`,
    };
  }
  if (req.nativeVendorContinuityClaimed && negotiatedResumeMode !== 'native_resume') {
    return {
      allowed: false,
      code: 'FALSE_NATIVE_CONTINUITY_CLAIM',
      negotiatedResumeMode,
      reason: `Cannot claim native vendor session continuity when negotiated mode is "${negotiatedResumeMode}".`,
    };
  }
  if (!req.confirmed || !HEX64_RE.test(String(req.previewDigest ?? '').trim())) {
    return {
      allowed: false,
      code: 'HANDOFF_APPROVAL_REQUIRED',
      negotiatedResumeMode,
      reason: 'Explicit human confirmation and a valid 64-hex previewDigest are required before handoff.',
    };
  }
  if (String(req.confirmedPreviewDigest ?? '').trim().toLowerCase() !== req.previewDigest.trim().toLowerCase()) {
    return {
      allowed: false,
      code: 'HANDOFF_PREVIEW_DRIFT',
      negotiatedResumeMode,
      reason: 'confirmedPreviewDigest does not match current handoff previewDigest.',
    };
  }
  if (req.billingModeChanged && !req.billingChangeApproved) {
    return {
      allowed: false,
      code: 'BILLING_SWITCH_APPROVAL_REQUIRED',
      negotiatedResumeMode,
      reason: 'Switching billing mode during handoff requires explicit billingChangeApproved=true.',
    };
  }

  return {
    allowed: true,
    code: 'HANDOFF_ALLOWED',
    negotiatedResumeMode,
    reason: `Handoff from "${src}" to "${dst}" authorized under mode "${negotiatedResumeMode}".`,
  };
}

/**
 * Reference SDK v2 delivery-result evaluator wrapping offline 4-verdict cross-org verification.
 */
export function evaluateSdkV2DeliveryResult(
  envelope: unknown,
  options: CrossOrgDeliveryVerificationOptions,
): CrossOrgDeliveryVerificationResult {
  return verifyDeliveryRecordCrossOrg(envelope, options);
}
