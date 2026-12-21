// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Hardware Qualification Matrix, Independent Completion Reward Gate & Applied-Tuning Verification
 * (`@agent-os/forge`, Phase 37 — Sprint 37.6.9 / AO-37F / 8G).
 *
 * - Keeps separate qualification records per `(device, os, driver, backend, recipe)` tuple.
 *   Never extrapolates support from one device/OS/driver combination to another.
 * - Scores each completion independently: timeouts, skipped tools, or malformed certificates
 *   always return `{ passed: false, reward: 0, status: 'blocked' }` (never a passing reward).
 * - Verifies requested vs observed runtime tuning parameters and reports exact mismatches.
 */

import { ForgeError } from './forge-errors.js';

export const FORGE_CROSS_DEVICE_EXTRAPOLATION_CODE = 'FORGE_CROSS_DEVICE_EXTRAPOLATION' as const;

export type HardwareQualificationStatus = 'measured' | 'estimated' | 'unsupported' | 'unverified';

export interface HardwareMatrixRow {
  device: string;
  os: string;
  driver: string;
  backend: string;
  recipe: string;
  status: HardwareQualificationStatus;
  measuredSteps: number;
  checkpointReloadOk: boolean;
  oomRecoveryOk: boolean;
  dependencyLockDigest: string | null;
  reason?: string;
}

export function matrixRowKey(row: Pick<HardwareMatrixRow, 'device' | 'os' | 'driver' | 'backend' | 'recipe'>): string {
  return JSON.stringify([row.device, row.os, row.driver, row.backend, row.recipe].map(s => s.trim().toLowerCase()));
}

/**
 * Refuses claiming qualification for a target `(device, os, driver, backend, recipe)` using a
 * measurement recorded on a different tuple.
 */
export function assertNoCrossDeviceExtrapolation(
  measuredRow: HardwareMatrixRow,
  target: Pick<HardwareMatrixRow, 'device' | 'os' | 'driver' | 'backend' | 'recipe'>,
): void {
  if (measuredRow.status !== 'measured') {
    throw new ForgeError(
      FORGE_CROSS_DEVICE_EXTRAPOLATION_CODE,
      `Source row '${matrixRowKey(measuredRow)}' is '${measuredRow.status}', not 'measured'.`,
      409,
    );
  }
  if (![measuredRow.device, measuredRow.os, measuredRow.driver, measuredRow.backend, measuredRow.recipe].every(s => s?.trim()) ||
      !Number.isSafeInteger(measuredRow.measuredSteps) || measuredRow.measuredSteps < 1 ||
      measuredRow.checkpointReloadOk !== true || measuredRow.oomRecoveryOk !== true ||
      !/^(?!0+$)[a-f0-9]{64}$/i.test(measuredRow.dependencyLockDigest ?? '')) {
    throw new ForgeError(FORGE_CROSS_DEVICE_EXTRAPOLATION_CODE, 'Incomplete hardware qualification evidence.', 409);
  }
  const sourceKey = matrixRowKey(measuredRow);
  const targetKey = matrixRowKey(target);
  if (sourceKey !== targetKey) {
    throw new ForgeError(
      FORGE_CROSS_DEVICE_EXTRAPOLATION_CODE,
      `Cannot extrapolate hardware qualification from '${sourceKey}' to '${targetKey}'.`,
      409,
    );
  }
}

export interface IndependentCompletionCheckInput {
  completionId: string;
  checkerId: string;
  checkerVersion: string;
  timedOut?: boolean;
  toolSkipped?: boolean;
  certificateMalformed?: boolean;
  checksPassed: boolean;
  proofRef?: string;
}

export interface IndependentCompletionScore {
  completionId: string;
  checkerId: string;
  checkerVersion: string;
  status: 'passed' | 'failed' | 'blocked';
  passed: boolean;
  reward: number;
  proofRef: string | null;
  reason: string;
}

/**
 * Independently scores a single completion. A timeout, skipped tool, or malformed certificate
 * yields `status: 'blocked'`, `passed: false`, and `reward: 0`.
 */
export function evaluateIndependentCompletionReward(
  input: IndependentCompletionCheckInput,
): IndependentCompletionScore {
  if (input.timedOut === true) {
    return {
      completionId: input.completionId,
      checkerId: input.checkerId,
      checkerVersion: input.checkerVersion,
      status: 'blocked',
      passed: false,
      reward: 0,
      proofRef: null,
      reason: 'checker_timeout',
    };
  }
  if (input.toolSkipped === true) {
    return {
      completionId: input.completionId,
      checkerId: input.checkerId,
      checkerVersion: input.checkerVersion,
      status: 'blocked',
      passed: false,
      reward: 0,
      proofRef: null,
      reason: 'required_tool_skipped',
    };
  }
  if (input.certificateMalformed === true) {
    return {
      completionId: input.completionId,
      checkerId: input.checkerId,
      checkerVersion: input.checkerVersion,
      status: 'blocked',
      passed: false,
      reward: 0,
      proofRef: null,
      reason: 'malformed_certificate',
    };
  }
  if (input.checksPassed === true && ![input.proofRef, input.completionId, input.checkerId, input.checkerVersion]
      .every(s => typeof s === 'string' && s.trim())) {
    return { completionId: input.completionId, checkerId: input.checkerId, checkerVersion: input.checkerVersion,
      status: 'blocked', passed: false, reward: 0, proofRef: null, reason: 'missing_verification_evidence' };
  }
  if (input.checksPassed !== true) {
    return {
      completionId: input.completionId,
      checkerId: input.checkerId,
      checkerVersion: input.checkerVersion,
      status: 'failed',
      passed: false,
      reward: 0,
      proofRef: input.proofRef ?? null,
      reason: 'checks_failed',
    };
  }
  return {
    completionId: input.completionId,
    checkerId: input.checkerId,
    checkerVersion: input.checkerVersion,
    status: 'passed',
    passed: true,
    reward: 1,
    proofRef: input.proofRef ?? null,
    reason: 'verified_pass',
  };
}

export interface AppliedTuningVerification {
  ok: boolean;
  mismatches: Array<{ parameter: string; requested: unknown; observed: unknown }>;
}

/**
 * Compares requested tuning parameters against the effective settings reported by the runtime.
 */
export function verifyAppliedTuningParameters(
  requested: Record<string, unknown>,
  observed: Record<string, unknown>,
): AppliedTuningVerification {
  const mismatches: AppliedTuningVerification['mismatches'] = [];
  for (const [parameter, reqVal] of Object.entries(requested)) {
    const obsVal = observed[parameter];
    if (obsVal !== reqVal) {
      mismatches.push({ parameter, requested: reqVal, observed: obsVal });
    }
  }
  return { ok: mismatches.length === 0, mismatches };
}
