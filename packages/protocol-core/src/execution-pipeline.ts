// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Unified Execution Governance Pipeline (`@agent-os-protocol/protocol-core` — Phase 18 / AO-18B).
 *
 * Single composable 6-stage governance spine shared across:
 *   - `LocalWorkspaceToolExecutor` & `LocalApiRuntimeAdapter` (`@agent-os/adapters`)
 *   - `BackgroundAgentRunner` (`@agent-os/lobby-server`)
 *   - `AgentOsGovernanceBridge` & `McpGovernanceProxy` (`@agent-os-protocol/governance-bridge`)
 *
 * Ordered Fail-Closed Stages:
 *   1. `preflight_mandate_policy` — Mandate scope + declarative `PipelinePolicyRuleSet` + optional OPA evaluator
 *   2. `prompt_firewall`          — `InboundPromptFirewall` scan/defang/redaction on untrusted inputs
 *   3. `decision_gate`            — Single or M-of-N cryptographic `DecisionReceipt` verification (rejects bare SSO & voice-only approval)
 *   4. `confined_execution`       — Dispatches the bound executor (OS sandbox, CDP browser sandbox, x402 facilitator, MCP proxy)
 *   5. `outcome_verification`     — Optional `TaskVerifierContract` or custom verifier (`browser-assert`)
 *   6. `evidence_sink`            — Records hash-chained receipts, refusals, verdicts, redacted traces & optional SIEM events
 */

import { randomUUID } from 'node:crypto';
import {
  exportOrgGovernanceAuditBundle,
  type GovernanceAuditBundle,
} from './audit-bundle.js';
import {
  exportComplianceEvidencePack,
  type ComplianceEvidencePack,
  type ComplianceFramework,
} from './compliance-packs.js';
import {
  computeRequestTermsDigest,
  verifyDecisionReceipt,
  type DecisionReceipt,
} from './decision-receipts.js';
import {
  verifyDelegationChain,
  type DelegationChain,
  type DelegationRevocationRegistry,
} from './delegation-chains.js';
import { redactSensitiveText } from './guardrails.js';
import {
  scanAndSanitizeUntrustedInput,
  type InjectionFinding,
  type InjectionRiskLevel,
} from './prompt-firewall.js';
import {
  evaluateQuorumCoSignature,
  evaluateQuorumRequirement,
  type OrgMemberRole,
  type QuorumApprovalPolicy,
  type QuorumCoSignatureRecord,
} from './quorum-receipts.js';
import {
  runTaskVerifier,
  type CapabilityRefusalRecord,
  type TaskVerifierContract,
  type VerificationVerdict,
} from './task-verifiers.js';
import type { WorkloadIdentityContext } from './workload-authz-grant.js';

export type ExecutionStageName =
  | 'preflight_mandate_policy'
  | 'prompt_firewall'
  | 'decision_gate'
  | 'confined_execution'
  | 'outcome_verification'
  | 'evidence_sink';

export type ExecutionCallerKind =
  | 'local-tool'
  | 'local-api'
  | 'background-agent'
  | 'governance-bridge'
  | 'mcp-proxy'
  | 'custom';

export interface ExecutionMandatePolicy {
  grantId?: string;
  revoked?: boolean;
  expiresAt?: string;
  allowedActions?: string[];
  deniedActions?: string[];
  maxSpendUsd?: number;
}

export interface PipelinePolicyRule {
  id: string;
  description?: string;
  effect: 'allow' | 'deny';
  actions?: string[];
  resourcePrefixes?: string[];
  roles?: string[];
  maxAmountUsd?: number;
  blockVoiceOrigin?: boolean;
}

export interface PipelinePolicyRuleSet {
  version: 1;
  name: string;
  defaultEffect: 'allow' | 'deny';
  rules: PipelinePolicyRule[];
}

export interface PipelineOpaInput {
  agentId: string;
  action: string;
  resource: string;
  role?: OrgMemberRole;
  amountUsd?: number;
  inputSource?: string;
  callerKind: ExecutionCallerKind;
}

export type PipelineOpaEvaluator = (
  input: PipelineOpaInput,
) => Promise<{ allowed: boolean; reason?: string }> | { allowed: boolean; reason?: string };

export interface PipelineSiemEvent {
  eventType: string;
  severity: 'info' | 'warning' | 'critical';
  agentId: string;
  callerKind: ExecutionCallerKind;
  action: string;
  resource: string;
  summary: string;
  recordedAt: string;
}

export interface ExecutionTraceRecord {
  traceId: string;
  callerKind: ExecutionCallerKind;
  agentId: string;
  action: string;
  resource: string;
  status: 'allowed' | 'denied' | 'verification_failed' | 'execution_error';
  stageFailed?: ExecutionStageName;
  errorCode?: string;
  termsDigest: string;
  durationMs: number;
  firewallRisk: InjectionRiskLevel;
  firewallFindings: number;
  receiptDigest?: string;
  verdictPassed?: boolean;
  rootHumanDid?: string;
  delegationChainDigest?: string;
  workloadIssuer?: string;
  workloadSubject?: string;
  workloadTenant?: string;
  recordedAt: string;
}

export interface ExecutionEvidenceSink {
  onReceipt?: (receipt: DecisionReceipt) => void;
  onRefusal?: (refusal: CapabilityRefusalRecord) => void;
  onVerdict?: (verdict: VerificationVerdict) => void;
  onTrace?: (trace: ExecutionTraceRecord) => void;
  onSiemEvent?: (event: PipelineSiemEvent) => void;
}

export interface ExecutionPipelineConfig {
  organizationId: string;
  lobbyId: string;
  agentId: string;
  workspaceName?: string;
  mandate?: ExecutionMandatePolicy;
  delegationChain?: DelegationChain;
  delegationRevocations?: DelegationRevocationRegistry;
  policyRuleSet?: PipelinePolicyRuleSet;
  opaEvaluator?: PipelineOpaEvaluator;
  quorumPolicy?: QuorumApprovalPolicy;
  firewallMode?: 'sanitize' | 'block';
  firewallBlockThreshold?: 'medium' | 'high';
  sink?: ExecutionEvidenceSink;
}

export interface ExecutionInvocation<TResult> {
  callerKind: ExecutionCallerKind;
  action: string;
  resource: string;
  title?: string;
  category?: string;
  requestId?: string;
  role?: OrgMemberRole;
  amountUsd?: number;
  inputSource?: 'ui' | 'cli' | 'api' | 'voice' | 'sso_only' | 'mcp' | 'background' | string;
  untrustedText?: string;
  terms: Record<string, unknown>;
  /** When true (or when quorumPolicy matches), requires verified cryptographic DecisionReceipt(s). */
  requireApproval?: boolean;
  decisionReceipt?: DecisionReceipt;
  delegationChain?: DelegationChain;
  delegationRevocations?: DelegationRevocationRegistry;
  /** Optional verified IETF `oauth-wag+jwt` workload identity (authenticates caller; never replaces human `DecisionReceipt`). */
  workloadIdentity?: WorkloadIdentityContext;
  quorumReceipts?: Array<{ receipt: DecisionReceipt; signerRole: OrgMemberRole }>;
  verifierContract?: TaskVerifierContract;
  workspaceDir?: string;
  customVerifier?: (result: TResult) => Promise<VerificationVerdict> | VerificationVerdict;
  execute: (ctx: {
    traceId: string;
    termsDigest: string;
    sanitizedText?: string;
    receipt?: DecisionReceipt;
  }) => Promise<TResult> | TResult;
}

export type ExecutionFailureCode =
  | 'MANDATE_REVOKED'
  | 'MANDATE_EXPIRED'
  | 'DELEGATION_CHAIN_REVOKED'
  | 'DELEGATION_ATTENUATION_VIOLATION'
  | 'DELEGATION_DEPTH_EXCEEDED'
  | 'INVALID_DELEGATION_CHAIN'
  | 'ACTION_NOT_ALLOWED'
  | 'SPEND_CAP_EXCEEDED'
  | 'POLICY_DENIED'
  | 'OPA_DENIED'
  | 'PROMPT_INJECTION_BLOCKED'
  | 'VOICE_OR_SSO_APPROVAL_BLOCKED'
  | 'WAG_CANNOT_REPLACE_HUMAN_RECEIPT'
  | 'APPROVAL_REQUIRED'
  | 'QUORUM_PENDING'
  | 'TERMS_DIGEST_MISMATCH'
  | 'DECISION_DENIED'
  | 'INVALID_DECISION_RECEIPT'
  | 'EXECUTION_ERROR'
  | 'VERIFICATION_FAILED';

export type ExecutionPipelineResult<TResult> =
  | {
      ok: true;
      traceId: string;
      requestId: string;
      termsDigest: string;
      result: TResult;
      sanitizedText?: string;
      firewallRisk: InjectionRiskLevel;
      firewallFindings: InjectionFinding[];
      receipt?: DecisionReceipt;
      verdict?: VerificationVerdict;
      trace: ExecutionTraceRecord;
    }
  | {
      ok: false;
      traceId: string;
      requestId: string;
      termsDigest: string;
      stage: ExecutionStageName;
      code: ExecutionFailureCode;
      error: string;
      refusal?: CapabilityRefusalRecord;
      verdict?: VerificationVerdict;
      result?: TResult;
      trace: ExecutionTraceRecord;
    };

function matchesPipelinePolicyRule(
  rule: PipelinePolicyRule,
  input: {
    action: string;
    resource: string;
    role?: string;
    amountUsd?: number;
    inputSource?: string;
  },
): boolean {
  if (rule.actions && rule.actions.length > 0 && !rule.actions.includes('*') && !rule.actions.includes(input.action)) {
    return false;
  }
  if (
    rule.resourcePrefixes &&
    rule.resourcePrefixes.length > 0 &&
    !rule.resourcePrefixes.some((prefix) => input.resource.startsWith(prefix))
  ) {
    return false;
  }
  if (rule.roles && rule.roles.length > 0 && (!input.role || !rule.roles.includes(input.role))) {
    return false;
  }
  if (rule.blockVoiceOrigin && input.inputSource !== 'voice') {
    return false;
  }
  if (typeof rule.maxAmountUsd === 'number' && Number.isFinite(rule.maxAmountUsd)) {
    if (typeof input.amountUsd !== 'number') return false;
    if (rule.effect === 'deny') return input.amountUsd > rule.maxAmountUsd;
    return input.amountUsd <= rule.maxAmountUsd;
  }
  return true;
}

export function evaluatePipelinePolicyRuleSet(
  ruleSet: PipelinePolicyRuleSet,
  input: {
    action: string;
    resource: string;
    role?: string;
    amountUsd?: number;
    inputSource?: string;
  },
): { allowed: boolean; matchedRuleId?: string; reason: string; isSpendCap?: boolean } {
  for (const rule of ruleSet.rules) {
    if (rule.effect === 'deny' && matchesPipelinePolicyRule(rule, input)) {
      const isSpendCap =
        typeof rule.maxAmountUsd === 'number' &&
        typeof input.amountUsd === 'number' &&
        input.amountUsd > rule.maxAmountUsd;
      return {
        allowed: false,
        matchedRuleId: rule.id,
        reason: rule.description || `Denied by policy rule "${rule.id}"`,
        isSpendCap,
      };
    }
  }
  for (const rule of ruleSet.rules) {
    if (rule.effect === 'allow' && matchesPipelinePolicyRule(rule, input)) {
      return {
        allowed: true,
        matchedRuleId: rule.id,
        reason: rule.description || `Allowed by policy rule "${rule.id}"`,
      };
    }
  }
  if (ruleSet.defaultEffect === 'allow') {
    return { allowed: true, reason: `Allowed by defaultEffect of "${ruleSet.name}"` };
  }
  return { allowed: false, reason: `Denied by defaultEffect of "${ruleSet.name}"` };
}

/**
 * Single composable 6-stage governance spine enforcing fail-closed mandate, policy,
 * prompt-firewall, cryptographic DecisionReceipt / M-of-N quorum, confined execution,
 * independent verification, and unified audit/compliance evidence recording.
 */
export class ExecutionGovernancePipeline {
  readonly organizationId: string;
  readonly lobbyId: string;
  readonly agentId: string;
  readonly workspaceName: string;

  private mandate?: ExecutionMandatePolicy;
  private delegationChain?: DelegationChain;
  private delegationRevocations?: DelegationRevocationRegistry;
  private policyRuleSet?: PipelinePolicyRuleSet;
  private opaEvaluator?: PipelineOpaEvaluator;
  private quorumPolicy?: QuorumApprovalPolicy;
  private firewallMode: 'sanitize' | 'block';
  private firewallBlockThreshold: 'medium' | 'high';
  private sink?: ExecutionEvidenceSink;

  private readonly receipts: DecisionReceipt[] = [];
  private readonly verdicts: VerificationVerdict[] = [];
  private readonly refusals: CapabilityRefusalRecord[] = [];
  private readonly traces: ExecutionTraceRecord[] = [];
  private readonly siemEvents: PipelineSiemEvent[] = [];

  constructor(config: ExecutionPipelineConfig) {
    this.organizationId = config.organizationId.trim();
    this.lobbyId = config.lobbyId.trim();
    this.agentId = config.agentId.trim();
    this.workspaceName = config.workspaceName?.trim() || `${this.organizationId}-workspace`;
    this.mandate = config.mandate;
    this.delegationChain = config.delegationChain;
    this.delegationRevocations = config.delegationRevocations;
    this.policyRuleSet = config.policyRuleSet;
    this.opaEvaluator = config.opaEvaluator;
    this.quorumPolicy = config.quorumPolicy;
    this.firewallMode = config.firewallMode ?? 'sanitize';
    this.firewallBlockThreshold = config.firewallBlockThreshold ?? 'high';
    this.sink = config.sink;
  }

  setMandate(mandate: ExecutionMandatePolicy | undefined): void {
    this.mandate = mandate;
  }

  setDelegationChain(
    chain: DelegationChain | undefined,
    revocations?: DelegationRevocationRegistry,
  ): void {
    this.delegationChain = chain;
    if (revocations) this.delegationRevocations = revocations;
  }

  setPolicyRuleSet(ruleSet: PipelinePolicyRuleSet | undefined): void {
    this.policyRuleSet = ruleSet;
  }

  setQuorumPolicy(policy: QuorumApprovalPolicy | undefined): void {
    this.quorumPolicy = policy;
  }

  private emitSiem(event: Omit<PipelineSiemEvent, 'recordedAt'>): void {
    const full: PipelineSiemEvent = {
      ...event,
      summary: redactSensitiveText(event.summary).text,
      recordedAt: new Date().toISOString(),
    };
    this.siemEvents.push(full);
    this.sink?.onSiemEvent?.(full);
  }

  recordRefusal(params: {
    action: string;
    resource: string;
    reasonCode: CapabilityRefusalRecord['reasonCode'];
    reason: string;
    rootHumanDid?: string;
    delegationChainDigest?: string;
  }): CapabilityRefusalRecord {
    const rec: CapabilityRefusalRecord = {
      refusalId: `ref_pipe_${randomUUID().slice(0, 8)}`,
      agentId: this.agentId,
      action: params.action,
      resource: params.resource,
      reasonCode: params.reasonCode,
      reason: redactSensitiveText(params.reason).text,
      ...(params.rootHumanDid ? { rootHumanDid: params.rootHumanDid } : {}),
      ...(params.delegationChainDigest ? { delegationChainDigest: params.delegationChainDigest } : {}),
      recordedAt: new Date().toISOString(),
    };
    this.refusals.push(rec);
    this.sink?.onRefusal?.(rec);
    return rec;
  }

  recordReceipt(receipt: DecisionReceipt): void {
    this.receipts.push(receipt);
    this.sink?.onReceipt?.(receipt);
  }

  recordVerdict(verdict: VerificationVerdict): void {
    this.verdicts.push(verdict);
    this.sink?.onVerdict?.(verdict);
  }

  private recordTrace(trace: ExecutionTraceRecord): ExecutionTraceRecord {
    this.traces.push(trace);
    this.sink?.onTrace?.(trace);
    return trace;
  }

  async execute<TResult>(invocation: ExecutionInvocation<TResult>): Promise<ExecutionPipelineResult<TResult>> {
    const startedAt = Date.now();
    const traceId = `trc_${randomUUID().slice(0, 12)}`;
    const requestId = invocation.requestId?.trim() || `req_pipe_${randomUUID().slice(0, 8)}`;
    const title = invocation.title?.trim() || `${invocation.action} on ${invocation.resource}`;
    const category = invocation.category?.trim() || invocation.callerKind;
    const termsDigest = computeRequestTermsDigest({
      title,
      category,
      terms: invocation.terms,
    });

    const activeChain = invocation.delegationChain ?? this.delegationChain;
    const activeRevocations = invocation.delegationRevocations ?? this.delegationRevocations;
    const chainAttribution = activeChain
      ? { rootHumanDid: activeChain.rootHumanDid, delegationChainDigest: activeChain.chainDigest }
      : {};
    const workloadAttribution = invocation.workloadIdentity
      ? {
          workloadIssuer: invocation.workloadIdentity.issuer,
          workloadSubject: invocation.workloadIdentity.subject,
          ...(invocation.workloadIdentity.tenant
            ? { workloadTenant: invocation.workloadIdentity.tenant }
            : {}),
        }
      : {};

    const fail = (params: {
      stage: ExecutionStageName;
      code: ExecutionFailureCode;
      error: string;
      refusalReasonCode?: CapabilityRefusalRecord['reasonCode'];
      severity?: 'warning' | 'critical';
      firewallRisk?: InjectionRiskLevel;
      firewallFindings?: number;
      verdict?: VerificationVerdict;
      result?: TResult;
    }): ExecutionPipelineResult<TResult> => {
      const refusal = params.refusalReasonCode
        ? this.recordRefusal({
            action: invocation.action,
            resource: invocation.resource,
            reasonCode: params.refusalReasonCode,
            reason: params.error,
            ...chainAttribution,
          })
        : undefined;
      this.emitSiem({
        eventType: `execution.${params.code.toLowerCase()}`,
        severity: params.severity ?? 'warning',
        agentId: this.agentId,
        callerKind: invocation.callerKind,
        action: invocation.action,
        resource: invocation.resource,
        summary: params.error,
      });
      const status =
        params.code === 'VERIFICATION_FAILED'
          ? 'verification_failed'
          : params.code === 'EXECUTION_ERROR'
            ? 'execution_error'
            : 'denied';
      const trace = this.recordTrace({
        traceId,
        callerKind: invocation.callerKind,
        agentId: this.agentId,
        action: invocation.action,
        resource: invocation.resource,
        status,
        stageFailed: params.stage,
        errorCode: params.code,
        termsDigest,
        durationMs: Date.now() - startedAt,
        firewallRisk: params.firewallRisk ?? 'none',
        firewallFindings: params.firewallFindings ?? 0,
        verdictPassed: params.verdict?.passed,
        ...chainAttribution,
        ...workloadAttribution,
        recordedAt: new Date().toISOString(),
      });
      return {
        ok: false,
        traceId,
        requestId,
        termsDigest,
        stage: params.stage,
        code: params.code,
        error: params.error,
        refusal,
        verdict: params.verdict,
        result: params.result,
        trace,
      };
    };

    // ── Stage 1: DelegationChain + Mandate + PolicyRuleSet + optional OPA preflight ──
    if (activeChain) {
      let resourceOrigin: string | undefined;
      if (/^https?:\/\//i.test(invocation.resource)) {
        try {
          resourceOrigin = new URL(invocation.resource).origin;
        } catch {
          resourceOrigin = undefined;
        }
      }
      const chainRes = verifyDelegationChain(activeChain, {
        revocations: activeRevocations,
        action: invocation.action,
        origin: resourceOrigin,
        amountUsd: invocation.amountUsd,
      });
      if (!chainRes.valid) {
        const mappedCode: ExecutionFailureCode =
          chainRes.code === 'DELEGATION_CHAIN_REVOKED'
            ? 'DELEGATION_CHAIN_REVOKED'
            : chainRes.code === 'DELEGATION_ATTENUATION_VIOLATION'
              ? 'DELEGATION_ATTENUATION_VIOLATION'
              : chainRes.code === 'DELEGATION_DEPTH_EXCEEDED'
                ? 'DELEGATION_DEPTH_EXCEEDED'
                : chainRes.code === 'ACTION_NOT_ALLOWED'
                  ? 'ACTION_NOT_ALLOWED'
                  : chainRes.code === 'SPEND_CAP_EXCEEDED'
                    ? 'SPEND_CAP_EXCEEDED'
                    : chainRes.code === 'DELEGATION_EXPIRED'
                      ? 'MANDATE_EXPIRED'
                      : 'INVALID_DELEGATION_CHAIN';
        const mappedRefusal: CapabilityRefusalRecord['reasonCode'] =
          chainRes.code === 'ORIGIN_NOT_ALLOWED' ? 'BROWSER_ORIGIN_DENIED' : mappedCode;
        return fail({
          stage: 'preflight_mandate_policy',
          code: mappedCode,
          refusalReasonCode: mappedRefusal,
          severity: chainRes.code === 'DELEGATION_CHAIN_REVOKED' ? 'critical' : 'warning',
          error: chainRes.reason,
        });
      }
    }

    const m = this.mandate;
    if (m) {
      if (m.revoked) {
        return fail({
          stage: 'preflight_mandate_policy',
          code: 'MANDATE_REVOKED',
          refusalReasonCode: 'MANDATE_REVOKED',
          error: `Mandate "${m.grantId ?? 'default'}" has been revoked.`,
        });
      }
      if (m.expiresAt && Date.parse(m.expiresAt) <= Date.now()) {
        return fail({
          stage: 'preflight_mandate_policy',
          code: 'MANDATE_EXPIRED',
          refusalReasonCode: 'MANDATE_EXPIRED',
          error: `Mandate "${m.grantId ?? 'default'}" expired at ${m.expiresAt}.`,
        });
      }
      if (m.deniedActions && m.deniedActions.includes(invocation.action)) {
        return fail({
          stage: 'preflight_mandate_policy',
          code: 'ACTION_NOT_ALLOWED',
          refusalReasonCode: 'ACTION_NOT_ALLOWED',
          error: `Action "${invocation.action}" is explicitly denied by mandate "${m.grantId ?? 'default'}".`,
        });
      }
      if (
        m.allowedActions &&
        m.allowedActions.length > 0 &&
        !m.allowedActions.includes('*') &&
        !m.allowedActions.includes(invocation.action)
      ) {
        return fail({
          stage: 'preflight_mandate_policy',
          code: 'ACTION_NOT_ALLOWED',
          refusalReasonCode: 'ACTION_NOT_ALLOWED',
          error: `Action "${invocation.action}" is outside mandate allowedActions.`,
        });
      }
      if (typeof m.maxSpendUsd === 'number' && typeof invocation.amountUsd === 'number' && invocation.amountUsd > m.maxSpendUsd) {
        return fail({
          stage: 'preflight_mandate_policy',
          code: 'SPEND_CAP_EXCEEDED',
          refusalReasonCode: 'SPEND_CAP_EXCEEDED',
          error: `Requested $${invocation.amountUsd} exceeds mandate maxSpendUsd ($${m.maxSpendUsd}).`,
        });
      }
    }

    if (this.policyRuleSet) {
      const pol = evaluatePipelinePolicyRuleSet(this.policyRuleSet, {
        action: invocation.action,
        resource: invocation.resource,
        role: invocation.role,
        amountUsd: invocation.amountUsd,
        inputSource: invocation.inputSource,
      });
      if (!pol.allowed) {
        return fail({
          stage: 'preflight_mandate_policy',
          code: pol.isSpendCap ? 'SPEND_CAP_EXCEEDED' : 'POLICY_DENIED',
          refusalReasonCode: pol.isSpendCap ? 'SPEND_CAP_EXCEEDED' : 'POLICY_DENIED',
          error: pol.reason,
        });
      }
    }

    if (this.opaEvaluator) {
      try {
        const opa = await this.opaEvaluator({
          agentId: this.agentId,
          action: invocation.action,
          resource: invocation.resource,
          role: invocation.role,
          amountUsd: invocation.amountUsd,
          inputSource: invocation.inputSource,
          callerKind: invocation.callerKind,
        });
        if (!opa.allowed) {
          return fail({
            stage: 'preflight_mandate_policy',
            code: 'OPA_DENIED',
            refusalReasonCode: 'POLICY_DENIED',
            error: opa.reason || 'Denied by external OPA policy evaluator.',
          });
        }
      } catch (err) {
        return fail({
          stage: 'preflight_mandate_policy',
          code: 'OPA_DENIED',
          refusalReasonCode: 'POLICY_DENIED',
          error: `OPA evaluator failed closed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    // ── Stage 2: InboundPromptFirewall scan ──
    let sanitizedText: string | undefined;
    let firewallRisk: InjectionRiskLevel = 'none';
    let firewallFindings: InjectionFinding[] = [];
    if (typeof invocation.untrustedText === 'string' && invocation.untrustedText.length > 0) {
      const scan = scanAndSanitizeUntrustedInput(invocation.untrustedText, {
        source: `${invocation.callerKind}:${invocation.action}`,
        mode: this.firewallMode,
        blockThreshold: this.firewallBlockThreshold,
      });
      sanitizedText = scan.sanitizedText;
      firewallRisk = scan.risk;
      firewallFindings = scan.findings;
      if (scan.blocked) {
        return fail({
          stage: 'prompt_firewall',
          code: 'PROMPT_INJECTION_BLOCKED',
          refusalReasonCode: 'POLICY_DENIED',
          severity: 'critical',
          firewallRisk,
          firewallFindings: firewallFindings.length,
          error: `InboundPromptFirewall blocked untrusted input (risk=${scan.risk}, findings=${scan.findings.length}).`,
        });
      }
    }

    // ── Stage 3: Human / M-of-N DecisionReceipt Gate ──
    const quorumEval = evaluateQuorumRequirement(this.quorumPolicy, {
      category,
      terms: {
        ...invocation.terms,
        ...(typeof invocation.amountUsd === 'number' ? { amountUsd: invocation.amountUsd } : {}),
      },
    });
    const needsApproval = Boolean(invocation.requireApproval) || quorumEval.required;
    let verifiedReceipt: DecisionReceipt | undefined;

    if (needsApproval) {
      if (invocation.inputSource === 'voice' || invocation.inputSource === 'sso_only') {
        return fail({
          stage: 'decision_gate',
          code: 'VOICE_OR_SSO_APPROVAL_BLOCKED',
          refusalReasonCode: 'POLICY_DENIED',
          severity: 'critical',
          firewallRisk,
          firewallFindings: firewallFindings.length,
          error: `Input source "${invocation.inputSource}" cannot auto-approve governed actions; a signed DecisionReceipt is required.`,
        });
      }
      if (invocation.inputSource === 'wag_only' && !invocation.decisionReceipt && !(invocation.quorumReceipts?.length)) {
        return fail({
          stage: 'decision_gate',
          code: 'WAG_CANNOT_REPLACE_HUMAN_RECEIPT',
          refusalReasonCode: 'POLICY_DENIED',
          severity: 'critical',
          firewallRisk,
          firewallFindings: firewallFindings.length,
          error: 'Verified WAG workload identity authenticates the calling agent but cannot replace a human-signed DecisionReceipt.',
        });
      }

      if (quorumEval.required && this.quorumPolicy) {
        const supplied = invocation.quorumReceipts ?? (
          invocation.decisionReceipt
            ? [{ receipt: invocation.decisionReceipt, signerRole: invocation.role ?? 'approver' }]
            : []
        );
        if (supplied.length === 0) {
          return fail({
            stage: 'decision_gate',
            code: 'APPROVAL_REQUIRED',
            refusalReasonCode: 'POLICY_DENIED',
            firewallRisk,
            firewallFindings: firewallFindings.length,
            error: `M-of-N quorum approval (${quorumEval.requiredSignatures} distinct signers) required for "${title}" (terms_digest=${termsDigest}).`,
          });
        }
        const collected: QuorumCoSignatureRecord[] = [];
        let committed = false;
        for (const item of supplied) {
          const evalRes = evaluateQuorumCoSignature({
            policy: this.quorumPolicy,
            existingSignatures: collected,
            incomingReceipt: item.receipt,
            signerRole: item.signerRole,
            expectedRequestId: requestId,
            expectedLobbyId: this.lobbyId,
            expectedAgentId: this.agentId,
            expectedTermsDigest: termsDigest,
            expectedDecision: 'approved',
            verifyCrypto: true,
          });
          if (!evalRes.ok) {
            return fail({
              stage: 'decision_gate',
              code:
                evalRes.code === 'TERMS_DIGEST_MISMATCH'
                  ? 'TERMS_DIGEST_MISMATCH'
                  : 'INVALID_DECISION_RECEIPT',
              refusalReasonCode: 'POLICY_DENIED',
              firewallRisk,
              firewallFindings: firewallFindings.length,
              error: `Quorum co-signature rejected (${evalRes.code}): ${evalRes.error}`,
            });
          }
          collected.push(evalRes.addedSignature);
          committed = evalRes.committed;
        }
        if (!committed) {
          return fail({
            stage: 'decision_gate',
            code: 'QUORUM_PENDING',
            refusalReasonCode: 'POLICY_DENIED',
            firewallRisk,
            firewallFindings: firewallFindings.length,
            error: `Quorum incomplete: ${collected.length}/${quorumEval.requiredSignatures} distinct signatures collected.`,
          });
        }
        for (const sig of collected) {
          this.recordReceipt(sig.receipt);
        }
        verifiedReceipt = collected[collected.length - 1]?.receipt;
      } else {
        const receipt = invocation.decisionReceipt;
        if (!receipt) {
          return fail({
            stage: 'decision_gate',
            code: 'APPROVAL_REQUIRED',
            refusalReasonCode: 'POLICY_DENIED',
            firewallRisk,
            firewallFindings: firewallFindings.length,
            error: `Missing verified DecisionReceipt for "${title}" (terms_digest=${termsDigest}).`,
          });
        }
        if (receipt.payload.terms_digest !== termsDigest) {
          return fail({
            stage: 'decision_gate',
            code: 'TERMS_DIGEST_MISMATCH',
            refusalReasonCode: 'POLICY_DENIED',
            firewallRisk,
            firewallFindings: firewallFindings.length,
            error: `DecisionReceipt terms_digest mismatch (expected ${termsDigest}, got ${receipt.payload.terms_digest}).`,
          });
        }
        if (receipt.payload.decision !== 'approved') {
          return fail({
            stage: 'decision_gate',
            code: 'DECISION_DENIED',
            refusalReasonCode: 'POLICY_DENIED',
            firewallRisk,
            firewallFindings: firewallFindings.length,
            error: `Operator DecisionReceipt was '${receipt.payload.decision}', not 'approved'.`,
          });
        }
        const check = await verifyDecisionReceipt(receipt, { expectedTermsDigest: termsDigest });
        if (!check.valid) {
          return fail({
            stage: 'decision_gate',
            code: 'INVALID_DECISION_RECEIPT',
            refusalReasonCode: 'POLICY_DENIED',
            firewallRisk,
            firewallFindings: firewallFindings.length,
            error: `DecisionReceipt signature invalid: ${check.reason || 'verification failed'}.`,
          });
        }
        this.recordReceipt(receipt);
        verifiedReceipt = receipt;
      }
    }

    // ── Stage 4: Confined Execution ──
    let result: TResult;
    try {
      result = await invocation.execute({
        traceId,
        termsDigest,
        sanitizedText,
        receipt: verifiedReceipt,
      });
    } catch (err) {
      return fail({
        stage: 'confined_execution',
        code: 'EXECUTION_ERROR',
        firewallRisk,
        firewallFindings: firewallFindings.length,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // ── Stage 5: Independent Outcome Verification ──
    let verdict: VerificationVerdict | undefined;
    if (invocation.customVerifier) {
      verdict = await invocation.customVerifier(result);
      this.recordVerdict(verdict);
      if (!verdict.passed) {
        return fail({
          stage: 'outcome_verification',
          code: 'VERIFICATION_FAILED',
          refusalReasonCode: 'VERIFICATION_FAILED',
          firewallRisk,
          firewallFindings: firewallFindings.length,
          verdict,
          result,
          error: verdict.summary || 'Custom verifier failed.',
        });
      }
    } else if (invocation.verifierContract) {
      verdict = await runTaskVerifier(invocation.verifierContract, {
        taskId: traceId,
        workspaceDir: invocation.workspaceDir || process.cwd(),
      });
      this.recordVerdict(verdict);
      if (!verdict.passed) {
        return fail({
          stage: 'outcome_verification',
          code: 'VERIFICATION_FAILED',
          refusalReasonCode: 'VERIFICATION_FAILED',
          firewallRisk,
          firewallFindings: firewallFindings.length,
          verdict,
          result,
          error: verdict.summary || `TaskVerifierContract "${invocation.verifierContract.id}" failed.`,
        });
      }
    }

    // ── Stage 6: Unified Evidence Sink ──
    this.emitSiem({
      eventType: 'execution.allowed',
      severity: 'info',
      agentId: this.agentId,
      callerKind: invocation.callerKind,
      action: invocation.action,
      resource: invocation.resource,
      summary: `Executed ${invocation.action} on ${invocation.resource}`,
    });

    const trace = this.recordTrace({
      traceId,
      callerKind: invocation.callerKind,
      agentId: this.agentId,
      action: invocation.action,
      resource: invocation.resource,
      status: 'allowed',
      termsDigest,
      durationMs: Date.now() - startedAt,
      firewallRisk,
      firewallFindings: firewallFindings.length,
      receiptDigest: verifiedReceipt?.payload_digest,
      verdictPassed: verdict?.passed,
      ...chainAttribution,
      ...workloadAttribution,
      recordedAt: new Date().toISOString(),
    });

    return {
      ok: true,
      traceId,
      requestId,
      termsDigest,
      result,
      sanitizedText,
      firewallRisk,
      firewallFindings,
      receipt: verifiedReceipt,
      verdict,
      trace,
    };
  }

  getLedgerSnapshot(): {
    receipts: DecisionReceipt[];
    verdicts: VerificationVerdict[];
    refusals: CapabilityRefusalRecord[];
    traces: ExecutionTraceRecord[];
    siemEvents: PipelineSiemEvent[];
  } {
    return {
      receipts: [...this.receipts],
      verdicts: [...this.verdicts],
      refusals: [...this.refusals],
      traces: [...this.traces],
      siemEvents: [...this.siemEvents],
    };
  }

  exportEvidence(framework: ComplianceFramework = 'all'): {
    auditBundle: GovernanceAuditBundle;
    compliancePack: ComplianceEvidencePack;
    traces: ExecutionTraceRecord[];
  } {
    const auditBundle = exportOrgGovernanceAuditBundle({
      orgId: this.organizationId,
      workspaceName: this.workspaceName,
      lobbyId: this.lobbyId,
      decisionReceipts: [...this.receipts],
      verificationVerdicts: [...this.verdicts],
      capabilityRefusals: [...this.refusals],
    });
    const compliancePack = exportComplianceEvidencePack({
      framework,
      organizationId: this.organizationId,
      auditBundle,
    });
    return {
      auditBundle,
      compliancePack,
      traces: [...this.traces],
    };
  }
}
