// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Time-Travel Execution Trace Debugger & Step-N Fork/Replay Engine
 * (`@agent-os-protocol/protocol-core` — Phase 19 Sprint 19.0.0 / AO-19A).
 *
 * Captures every `ExecutionGovernancePipeline` stage as a secret-scrubbed, ordered
 * `ExecutionStepFrame` and supports deterministic **Fork & Replay from Step N** into
 * either a `LocalSnapshotSandbox` replay descriptor or a `.agent-os-eval.json` golden
 * evaluation fixture.
 */

import { createHash, randomUUID } from 'node:crypto';
import { canonicalDecisionJson } from './decision-receipts.js';
import type {
  ExecutionCallerKind,
  ExecutionEvidenceSink,
  ExecutionStageName,
  ExecutionTraceRecord,
} from './execution-pipeline.js';
import { redactSensitiveText } from './guardrails.js';
import type { InjectionRiskLevel } from './prompt-firewall.js';

export const TRACE_DEBUGGER_SCHEMA = 'agent-os-trace-debugger/v1' as const;

export interface ExecutionStepTokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export type ExecutionTier = 'reactive-zero-token' | 'compiled-skill' | 'llm-decision';

export interface ExecutionStepFrame {
  frameId: string;
  sessionId: string;
  traceId: string;
  stepIndex: number;
  stage: ExecutionStageName;
  callerKind: ExecutionCallerKind;
  executionTier?: ExecutionTier;
  actorId: string;
  action: string;
  resource: string;
  status: 'allowed' | 'denied' | 'verification_failed' | 'execution_error';
  durationMs: number;
  promptFirewallRisk: InjectionRiskLevel;
  receiptDigest?: string;
  verdictId?: string;
  screenshotSha256?: string;
  tokenUsage?: ExecutionStepTokenUsage;
  usdCost?: number;
  ccdAtomicCost?: string;
  pltAtomicCost?: string;
  pltTokenId?: string;
  sanitizedInputSummary?: string;
  sanitizedOutputSummary?: string;
  recordedAt: string;
}

export interface RecordExecutionStepInput {
  sessionId: string;
  organizationId: string;
  lobbyId: string;
  agentId: string;
  taskId?: string;
  traceId?: string;
  stage: ExecutionStageName;
  callerKind: ExecutionCallerKind;
  executionTier?: ExecutionTier;
  actorId?: string;
  action: string;
  resource: string;
  status: ExecutionStepFrame['status'];
  durationMs?: number;
  promptFirewallRisk?: InjectionRiskLevel;
  receiptDigest?: string;
  verdictId?: string;
  screenshotSha256?: string;
  tokenUsage?: ExecutionStepTokenUsage;
  usdCost?: number;
  ccdAtomicCost?: string;
  pltAtomicCost?: string;
  pltTokenId?: string;
  inputSummary?: string;
  outputSummary?: string;
  recordedAt?: string;
}

export interface ExecutionTraceSession {
  schema: typeof TRACE_DEBUGGER_SCHEMA;
  sessionId: string;
  organizationId: string;
  lobbyId: string;
  agentId: string;
  taskId?: string;
  createdAt: string;
  updatedAt: string;
  frames: ExecutionStepFrame[];
  traceSha256: string;
}

export interface ForkedEvalFixture {
  schema: 'agent-os-eval-fixture/v1';
  fixtureId: string;
  sourceSessionId: string;
  forkedAtStep: number;
  organizationId: string;
  agentId: string;
  steps: Array<{
    stepIndex: number;
    stage: ExecutionStageName;
    action: string;
    resource: string;
    expectedStatus: ExecutionStepFrame['status'];
    promptFirewallRisk: InjectionRiskLevel;
    sanitizedInputSummary?: string;
    sanitizedOutputSummary?: string;
  }>;
  fixtureSha256: string;
  generatedAt: string;
}

export interface ForkedExecutionTraceResult {
  forkId: string;
  parentSessionId: string;
  forkedAtStep: number;
  targetMode: 'local-sandbox' | 'eval-fixture';
  preservedFrames: ExecutionStepFrame[];
  droppedFrameCount: number;
  replayDescriptor: {
    sessionId: string;
    resumeFromStepIndex: number;
    workspaceSnapshotRef?: string;
    lastAllowedAction?: string;
    lastTermsReceiptDigest?: string;
  };
  evalFixture: ForkedEvalFixture;
  forkSha256: string;
  createdAt: string;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function scrubSummary(raw?: string, maxLen = 500): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  return redactSensitiveText(raw).text.slice(0, maxLen);
}

function computeSessionHash(session: Omit<ExecutionTraceSession, 'traceSha256'>): string {
  return sha256Hex(`agent-os-trace-v1:${canonicalDecisionJson(session)}`);
}

/**
 * Deterministic standalone helper slicing an `ExecutionTraceSession` at `stepIndex` (inclusive)
 * and producing both a `LocalSnapshotSandbox` replay descriptor and a secret-scrubbed
 * `.agent-os-eval.json` evaluation fixture.
 */
export function forkExecutionTraceAtStep(
  session: ExecutionTraceSession,
  stepIndex: number,
  options?: {
    targetMode?: 'local-sandbox' | 'eval-fixture';
    workspaceSnapshotRef?: string;
  },
): ForkedExecutionTraceResult {
  if (!Number.isInteger(stepIndex) || stepIndex < 0 || stepIndex >= session.frames.length) {
    throw new RangeError(
      `Cannot fork trace "${session.sessionId}" at step ${stepIndex}: valid range is 0..${Math.max(0, session.frames.length - 1)}.`,
    );
  }

  const targetMode = options?.targetMode ?? 'local-sandbox';
  const preservedFrames = session.frames.slice(0, stepIndex + 1).map((f) => structuredClone(f));
  const droppedFrameCount = session.frames.length - preservedFrames.length;
  const forkId = `fork_${randomUUID().slice(0, 12)}`;
  const createdAt = new Date().toISOString();

  const lastAllowed = [...preservedFrames].reverse().find((f) => f.status === 'allowed');
  const lastReceipt = [...preservedFrames].reverse().find((f) => Boolean(f.receiptDigest));

  const evalBody = {
    schema: 'agent-os-eval-fixture/v1' as const,
    fixtureId: `fix_${randomUUID().slice(0, 10)}`,
    sourceSessionId: session.sessionId,
    forkedAtStep: stepIndex,
    organizationId: session.organizationId,
    agentId: session.agentId,
    steps: preservedFrames.map((f) => ({
      stepIndex: f.stepIndex,
      stage: f.stage,
      action: f.action,
      resource: f.resource,
      expectedStatus: f.status,
      promptFirewallRisk: f.promptFirewallRisk,
      ...(f.sanitizedInputSummary ? { sanitizedInputSummary: f.sanitizedInputSummary } : {}),
      ...(f.sanitizedOutputSummary ? { sanitizedOutputSummary: f.sanitizedOutputSummary } : {}),
    })),
    generatedAt: createdAt,
  };
  const evalFixture: ForkedEvalFixture = {
    ...evalBody,
    fixtureSha256: sha256Hex(`agent-os-eval-fixture-v1:${canonicalDecisionJson(evalBody)}`),
  };

  const replayDescriptor = {
    sessionId: `${session.sessionId}:fork:${stepIndex}`,
    resumeFromStepIndex: stepIndex + 1,
    ...(options?.workspaceSnapshotRef ? { workspaceSnapshotRef: options.workspaceSnapshotRef } : {}),
    ...(lastAllowed ? { lastAllowedAction: lastAllowed.action } : {}),
    ...(lastReceipt?.receiptDigest ? { lastTermsReceiptDigest: lastReceipt.receiptDigest } : {}),
  };

  const forkSha256 = sha256Hex(
    `agent-os-trace-fork-v1:${canonicalDecisionJson({
      forkId,
      parentSessionId: session.sessionId,
      forkedAtStep: stepIndex,
      targetMode,
      preservedFrames,
      evalFixtureSha256: evalFixture.fixtureSha256,
    })}`,
  );

  return {
    forkId,
    parentSessionId: session.sessionId,
    forkedAtStep: stepIndex,
    targetMode,
    preservedFrames,
    droppedFrameCount,
    replayDescriptor,
    evalFixture,
    forkSha256,
    createdAt,
  };
}

/**
 * In-memory bounded Time-Travel Trace Debugger storing secret-scrubbed step frames
 * per session and attaching cleanly to `ExecutionGovernancePipeline` sinks.
 */
export class ExecutionTraceDebugger {
  private readonly sessions = new Map<string, ExecutionTraceSession>();
  private readonly maxSessions: number;
  private readonly maxFramesPerSession: number;

  constructor(options?: { maxSessions?: number; maxFramesPerSession?: number }) {
    this.maxSessions = Math.max(5, options?.maxSessions ?? 100);
    this.maxFramesPerSession = Math.max(10, options?.maxFramesPerSession ?? 500);
  }

  recordFrame(input: RecordExecutionStepInput): ExecutionStepFrame {
    const nowIso = input.recordedAt ?? new Date().toISOString();
    let session = this.sessions.get(input.sessionId);
    if (!session) {
      if (this.sessions.size >= this.maxSessions) {
        const oldestKey = this.sessions.keys().next().value;
        if (oldestKey) this.sessions.delete(oldestKey);
      }
      const base: Omit<ExecutionTraceSession, 'traceSha256'> = {
        schema: TRACE_DEBUGGER_SCHEMA,
        sessionId: input.sessionId,
        organizationId: input.organizationId,
        lobbyId: input.lobbyId,
        agentId: input.agentId,
        ...(input.taskId ? { taskId: input.taskId } : {}),
        createdAt: nowIso,
        updatedAt: nowIso,
        frames: [],
      };
      session = { ...base, traceSha256: computeSessionHash(base) };
      this.sessions.set(input.sessionId, session);
    }

    const stepIndex = session.frames.length;
    const frame: ExecutionStepFrame = {
      frameId: `frm_${randomUUID().slice(0, 10)}`,
      sessionId: input.sessionId,
      traceId: input.traceId ?? `trc_${randomUUID().slice(0, 10)}`,
      stepIndex,
      stage: input.stage,
      callerKind: input.callerKind,
      ...(input.executionTier ? { executionTier: input.executionTier } : {}),
      actorId: redactSensitiveText(input.actorId ?? input.agentId).text,
      action: redactSensitiveText(input.action).text,
      resource: redactSensitiveText(input.resource).text,
      status: input.status,
      durationMs: Math.max(0, Math.round(input.durationMs ?? 0)),
      promptFirewallRisk: input.promptFirewallRisk ?? 'none',
      ...(input.receiptDigest ? { receiptDigest: input.receiptDigest } : {}),
      ...(input.verdictId ? { verdictId: input.verdictId } : {}),
      ...(input.screenshotSha256 ? { screenshotSha256: input.screenshotSha256 } : {}),
      ...(input.tokenUsage
        ? {
            tokenUsage: {
              inputTokens: Math.max(0, Math.floor(input.tokenUsage.inputTokens)),
              outputTokens: Math.max(0, Math.floor(input.tokenUsage.outputTokens)),
            },
          }
        : {}),
      ...(typeof input.usdCost === 'number' && Number.isFinite(input.usdCost)
        ? { usdCost: Math.max(0, Number(input.usdCost.toFixed(6))) }
        : {}),
      ...(input.ccdAtomicCost ? { ccdAtomicCost: String(input.ccdAtomicCost) } : {}),
      ...(input.pltAtomicCost ? { pltAtomicCost: String(input.pltAtomicCost) } : {}),
      ...(input.pltTokenId ? { pltTokenId: input.pltTokenId } : {}),
      ...(scrubSummary(input.inputSummary) ? { sanitizedInputSummary: scrubSummary(input.inputSummary) } : {}),
      ...(scrubSummary(input.outputSummary) ? { sanitizedOutputSummary: scrubSummary(input.outputSummary) } : {}),
      recordedAt: nowIso,
    };

    session.frames.push(frame);
    if (session.frames.length > this.maxFramesPerSession) {
      session.frames.splice(0, session.frames.length - this.maxFramesPerSession);
    }
    session.updatedAt = nowIso;
    const { traceSha256: _old, ...rest } = session;
    session.traceSha256 = computeSessionHash(rest);
    return structuredClone(frame);
  }

  /**
   * Returns an `ExecutionEvidenceSink` adapter that records every `ExecutionGovernancePipeline`
   * invocation automatically into the given trace session.
   */
  createPipelineSink(params: {
    sessionId: string;
    organizationId: string;
    lobbyId: string;
    agentId: string;
    taskId?: string;
  }): ExecutionEvidenceSink {
    let lastVerdictId: string | undefined;
    return {
      onVerdict: (verdict) => {
        lastVerdictId = verdict.verdictId;
      },
      onTrace: (trace: ExecutionTraceRecord) => {
        this.recordFrame({
          sessionId: params.sessionId,
          organizationId: params.organizationId,
          lobbyId: params.lobbyId,
          agentId: trace.agentId || params.agentId,
          taskId: params.taskId,
          traceId: trace.traceId,
          stage: trace.stageFailed ?? 'evidence_sink',
          callerKind: trace.callerKind,
          actorId: trace.agentId,
          action: trace.action,
          resource: trace.resource,
          status: trace.status,
          durationMs: trace.durationMs,
          promptFirewallRisk: trace.firewallRisk,
          receiptDigest: trace.receiptDigest,
          verdictId: lastVerdictId,
          outputSummary: trace.errorCode ? `failed:${trace.errorCode}` : `ok:${trace.termsDigest.slice(0, 12)}`,
          recordedAt: trace.recordedAt,
        });
        lastVerdictId = undefined;
      },
    };
  }

  getSession(sessionId: string): ExecutionTraceSession | undefined {
    const s = this.sessions.get(sessionId);
    return s ? structuredClone(s) : undefined;
  }

  listSessions(): ExecutionTraceSession[] {
    return [...this.sessions.values()].map((s) => structuredClone(s));
  }

  forkSessionAtStep(
    sessionId: string,
    stepIndex: number,
    options?: { targetMode?: 'local-sandbox' | 'eval-fixture'; workspaceSnapshotRef?: string },
  ): ForkedExecutionTraceResult {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Execution trace session "${sessionId}" not found.`);
    }
    return forkExecutionTraceAtStep(session, stepIndex, options);
  }
}
