// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * GitHub PR & Issue Governance Connector (`@agent-os/lobby-server` — Phase 19 / AO-19B).
 *
 * Connects GitHub webhook events (`pull_request`, `issue_comment`, `check_suite`)
 * directly into `ExecutionGovernancePipeline`:
 *   - Verifies `X-Hub-Signature-256` with constant-time `timingSafeEqual`.
 *   - Dispatches read-only triage/review runs through `ExecutionGovernancePipeline`
 *     with untrusted GitHub titles/bodies scanned by `InboundPromptFirewall`.
 *   - Strictly rejects unsigned `/agent-os approve` (or `/agent-os execute` / `/agent-os sign`)
 *     comments fail-closed with HTTP `403 CRYPTOGRAPHIC_RECEIPT_REQUIRED` and returns
 *     cryptographic signing deep-links to Desktop Panel & Mobile Companion PWA.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  computeRequestTermsDigest,
  ExecutionGovernancePipeline,
  type ExecutionPipelineResult,
  type PipelinePolicyRuleSet,
} from '@agent-os-protocol/protocol-core';
import {
  createPipelineMetricsSink,
  type AgentOsMetricsRegistry,
} from '../metrics-exporter.js';

export const CRYPTOGRAPHIC_RECEIPT_REQUIRED_CODE = 'CRYPTOGRAPHIC_RECEIPT_REQUIRED' as const;

export interface ConnectorApprovalLinks {
  termsDigest: string;
  requestId: string;
  desktopPanelUrl: string;
  companionPwaUrl: string;
}

export interface BuildApprovalLinksInput {
  requestId: string;
  termsDigest: string;
  source: 'github' | 'slack' | 'discord';
  action: string;
  desktopPanelBaseUrl?: string;
  companionPwaBaseUrl?: string;
}

export function buildConnectorApprovalLinks(input: BuildApprovalLinksInput): ConnectorApprovalLinks {
  const desktopBase = (input.desktopPanelBaseUrl || 'http://127.0.0.1:4173').replace(/\/+$/, '');
  const companionBase = (input.companionPwaBaseUrl || desktopBase).replace(/\/+$/, '');
  const qs = new URLSearchParams({
    requestId: input.requestId,
    termsDigest: input.termsDigest,
    source: input.source,
    action: input.action,
  }).toString();

  return {
    termsDigest: input.termsDigest,
    requestId: input.requestId,
    desktopPanelUrl: `${desktopBase}/?approve=1&${qs}`,
    companionPwaUrl: `${companionBase}/companion.html?${qs}`,
  };
}

/**
 * Constant-time verification of GitHub's `X-Hub-Signature-256` header (`sha256=<64-hex>`).
 */
export function verifyGitHubWebhookSignature(
  webhookSecret: string,
  rawBody: string | Buffer,
  signatureHeader: string | undefined,
): boolean {
  if (!webhookSecret || !signatureHeader) return false;
  const trimmed = signatureHeader.trim();
  if (!/^sha256=[0-9a-f]{64}$/i.test(trimmed)) return false;

  const expectedHex = createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
  const expected = Buffer.from(`sha256=${expectedHex}`, 'utf8');
  const received = Buffer.from(trimmed.toLowerCase(), 'utf8');
  if (expected.length !== received.length) return false;
  return timingSafeEqual(expected, received);
}

export interface GitHubWebhookRequest {
  event: string;
  deliveryId?: string;
  signature256?: string;
  rawBody: string | Buffer;
}

export interface GitHubConnectorOptions {
  webhookSecret: string;
  desktopPanelBaseUrl?: string;
  companionPwaBaseUrl?: string;
  agentId?: string;
  pipeline?: ExecutionGovernancePipeline;
  metrics?: AgentOsMetricsRegistry;
  onTriageRun?: (input: GitHubTriageContext) => Promise<GitHubTriageOutput> | GitHubTriageOutput;
}

export interface GitHubTriageContext {
  event: 'pull_request' | 'check_suite' | 'issue_comment';
  repository: string;
  targetNumber?: number;
  title: string;
  body: string;
  authorLogin: string;
  commitSha?: string;
}

export interface GitHubTriageOutput {
  summary: string;
  findings: string[];
  recommendedAction: 'approve_via_panel' | 'request_changes' | 'observe';
}

export interface GitHubWebhookResult {
  status: number;
  ok: boolean;
  code: string;
  event: string;
  deliveryId?: string;
  triage?: GitHubTriageOutput;
  pipelineResult?: ExecutionPipelineResult<GitHubTriageOutput>;
  signingLinks?: ConnectorApprovalLinks;
  commentMarkdown?: string;
  error?: string;
}

const DEFAULT_READ_ONLY_GITHUB_POLICY: PipelinePolicyRuleSet = {
  version: 1,
  name: 'github-connector-read-only-triage',
  defaultEffect: 'deny',
  rules: [
    {
      id: 'allow-read-only-github-triage',
      effect: 'allow',
      actions: ['github.pr.triage', 'github.check_suite.triage', 'github.issue.triage'],
      resourcePrefixes: ['github:'],
    },
  ],
};

function parseAgentOsCommand(commentBody: string): { command: string; args: string } | null {
  const lines = commentBody.split(/\r?\n/);
  for (const line of lines) {
    const match = line.trim().match(/^\/agent-os\s+([a-z0-9_-]+)(?:\s+(.*))?$/i);
    if (match) {
      return {
        command: match[1].toLowerCase(),
        args: (match[2] ?? '').trim(),
      };
    }
  }
  return null;
}

export class GitHubGovernanceConnector {
  private readonly webhookSecret: string;
  private readonly desktopPanelBaseUrl: string;
  private readonly companionPwaBaseUrl: string;
  private readonly agentId: string;
  private readonly pipeline: ExecutionGovernancePipeline;
  private readonly metrics?: AgentOsMetricsRegistry;
  private readonly onTriageRun?: GitHubConnectorOptions['onTriageRun'];
  private readonly seenDeliveries = new Set<string>();

  constructor(options: GitHubConnectorOptions) {
    this.webhookSecret = options.webhookSecret;
    this.desktopPanelBaseUrl = options.desktopPanelBaseUrl || 'http://127.0.0.1:4173';
    this.companionPwaBaseUrl = options.companionPwaBaseUrl || this.desktopPanelBaseUrl;
    this.agentId = options.agentId || 'github-triage-agent';
    this.metrics = options.metrics;
    this.onTriageRun = options.onTriageRun;
    this.pipeline =
      options.pipeline ??
      new ExecutionGovernancePipeline({
        organizationId: 'github-connector',
        lobbyId: 'github-connector',
        agentId: this.agentId,
        policyRuleSet: DEFAULT_READ_ONLY_GITHUB_POLICY,
        sink: this.metrics ? createPipelineMetricsSink(this.metrics) : undefined,
      });
  }

  async handleWebhook(req: GitHubWebhookRequest): Promise<GitHubWebhookResult> {
    const event = (req.event || '').trim().toLowerCase();
    const deliveryId = req.deliveryId?.trim();

    if (!verifyGitHubWebhookSignature(this.webhookSecret, req.rawBody, req.signature256)) {
      this.metrics?.recordCapabilityRefusal('invalid_github_signature');
      return {
        status: 401,
        ok: false,
        code: 'INVALID_GITHUB_SIGNATURE',
        event,
        deliveryId,
        error: 'Invalid or missing X-Hub-Signature-256 header.',
      };
    }

    if (deliveryId && this.seenDeliveries.has(deliveryId)) {
      return {
        status: 200,
        ok: true,
        code: 'DUPLICATE_DELIVERY_IGNORED',
        event,
        deliveryId,
      };
    }
    if (deliveryId) {
      this.seenDeliveries.add(deliveryId);
      if (this.seenDeliveries.size > 2000) {
        const first = this.seenDeliveries.values().next().value;
        if (first) this.seenDeliveries.delete(first);
      }
    }

    let payload: Record<string, any>;
    try {
      const text = Buffer.isBuffer(req.rawBody) ? req.rawBody.toString('utf8') : req.rawBody;
      payload = JSON.parse(text) as Record<string, any>;
    } catch {
      return {
        status: 400,
        ok: false,
        code: 'INVALID_JSON_PAYLOAD',
        event,
        deliveryId,
        error: 'Webhook body is not valid JSON.',
      };
    }

    const repository = String(payload?.repository?.full_name || 'unknown/repo');

    if (event === 'issue_comment') {
      const action = String(payload?.action || '');
      if (action !== 'created') {
        return { status: 200, ok: true, code: 'EVENT_ACTION_IGNORED', event, deliveryId };
      }
      const commentBody = String(payload?.comment?.body || '');
      const parsedCmd = parseAgentOsCommand(commentBody);
      if (!parsedCmd) {
        return { status: 200, ok: true, code: 'NO_AGENT_OS_COMMAND', event, deliveryId };
      }

      const issueNumber = Number(payload?.issue?.number || 0);
      const authorLogin = String(payload?.comment?.user?.login || 'unknown');

      if (parsedCmd.command === 'approve' || parsedCmd.command === 'sign' || parsedCmd.command === 'execute') {
        // Fail-closed invariant: unsigned GitHub comments can NEVER approve privileged actions.
        const requestId = parsedCmd.args || `gh-${repository.replace(/[^a-z0-9_-]/gi, '-')}-issue-${issueNumber}`;
        const termsDigest = computeRequestTermsDigest({
          title: `GitHub ${repository}#${issueNumber} ${parsedCmd.command}`,
          category: 'approval',
          description: `Cryptographic approval requested via GitHub comment by @${authorLogin}`,
          terms: {
            requestId,
            source: 'github',
            repository,
            issueNumber,
            command: parsedCmd.command,
            args: parsedCmd.args,
          },
        });
        const signingLinks = buildConnectorApprovalLinks({
          requestId,
          termsDigest,
          source: 'github',
          action: `github.${parsedCmd.command}`,
          desktopPanelBaseUrl: this.desktopPanelBaseUrl,
          companionPwaBaseUrl: this.companionPwaBaseUrl,
        });

        this.metrics?.recordCapabilityRefusal('cryptographic_receipt_required');
        this.metrics?.recordDecisionReceipt('missing');

        const commentMarkdown = [
          '### Agent OS Protocol — Cryptographic Approval Required',
          '',
          'Unsigned GitHub comments cannot approve or execute privileged actions (`403 CRYPTOGRAPHIC_RECEIPT_REQUIRED`).',
          '',
          `- **Request ID:** \`${requestId}\``,
          `- **Canonical \`terms_digest\`:** \`${termsDigest}\``,
          `- **Sign on Desktop Panel:** ${signingLinks.desktopPanelUrl}`,
          `- **Sign on Mobile Companion PWA:** ${signingLinks.companionPwaUrl}`,
        ].join('\n');

        return {
          status: 403,
          ok: false,
          code: CRYPTOGRAPHIC_RECEIPT_REQUIRED_CODE,
          event,
          deliveryId,
          signingLinks,
          commentMarkdown,
          error:
            'Unsigned GitHub comments are rejected fail-closed. Sign a cryptographic DecisionReceipt via Desktop Panel or Mobile Companion PWA.',
        };
      }

      if (parsedCmd.command === 'triage' || parsedCmd.command === 'review') {
        return this.dispatchReadOnlyTriage({
          event: 'issue_comment',
          deliveryId,
          actionName: 'github.issue.triage',
          repository,
          targetNumber: issueNumber,
          title: String(payload?.issue?.title || `Issue #${issueNumber}`),
          body: commentBody,
          authorLogin,
        });
      }

      return { status: 200, ok: true, code: 'UNRECOGNIZED_AGENT_OS_COMMAND', event, deliveryId };
    }

    if (event === 'pull_request') {
      const prAction = String(payload?.action || '');
      if (!['opened', 'synchronize', 'reopened'].includes(prAction)) {
        return { status: 200, ok: true, code: 'EVENT_ACTION_IGNORED', event, deliveryId };
      }
      const pr = payload?.pull_request ?? {};
      return this.dispatchReadOnlyTriage({
        event: 'pull_request',
        deliveryId,
        actionName: 'github.pr.triage',
        repository,
        targetNumber: Number(pr?.number || payload?.number || 0),
        title: String(pr?.title || ''),
        body: String(pr?.body || ''),
        authorLogin: String(pr?.user?.login || 'unknown'),
        commitSha: typeof pr?.head?.sha === 'string' ? pr.head.sha : undefined,
      });
    }

    if (event === 'check_suite') {
      const csAction = String(payload?.action || '');
      if (!['requested', 'rerequested', 'completed'].includes(csAction)) {
        return { status: 200, ok: true, code: 'EVENT_ACTION_IGNORED', event, deliveryId };
      }
      const suite = payload?.check_suite ?? {};
      return this.dispatchReadOnlyTriage({
        event: 'check_suite',
        deliveryId,
        actionName: 'github.check_suite.triage',
        repository,
        title: `Check suite ${String(suite?.conclusion || suite?.status || csAction)}`,
        body: `Branch: ${String(suite?.head_branch || 'unknown')} | Conclusion: ${String(suite?.conclusion || 'pending')}`,
        authorLogin: String(payload?.sender?.login || 'github-actions'),
        commitSha: typeof suite?.head_sha === 'string' ? suite.head_sha : undefined,
      });
    }

    return {
      status: 200,
      ok: true,
      code: 'UNSUPPORTED_EVENT_IGNORED',
      event,
      deliveryId,
    };
  }

  private async dispatchReadOnlyTriage(params: {
    event: 'pull_request' | 'check_suite' | 'issue_comment';
    deliveryId?: string;
    actionName: 'github.pr.triage' | 'github.check_suite.triage' | 'github.issue.triage';
    repository: string;
    targetNumber?: number;
    title: string;
    body: string;
    authorLogin: string;
    commitSha?: string;
  }): Promise<GitHubWebhookResult> {
    const resource = `github:${params.repository}${params.targetNumber ? `#${params.targetNumber}` : ''}`;
    const triageCtx: GitHubTriageContext = {
      event: params.event,
      repository: params.repository,
      targetNumber: params.targetNumber,
      title: params.title,
      body: params.body,
      authorLogin: params.authorLogin,
      commitSha: params.commitSha,
    };

    const pipelineResult = await this.pipeline.execute<GitHubTriageOutput>({
      callerKind: 'custom',
      action: params.actionName,
      resource,
      untrustedText: `${params.title}\n\n${params.body}`,
      terms: {
        event: params.event,
        repository: params.repository,
        targetNumber: params.targetNumber,
        authorLogin: params.authorLogin,
        commitSha: params.commitSha,
      },
      execute: async () => {
        if (this.onTriageRun) {
          return await this.onTriageRun(triageCtx);
        }
        return {
          summary: `Read-only governance triage completed for ${resource} (${params.event}).`,
          findings: [
            'Executed inside ExecutionGovernancePipeline read-only policy.',
            'Untrusted PR/Issue text scanned by InboundPromptFirewall.',
          ],
          recommendedAction: 'observe',
        };
      },
    });

    if (!pipelineResult.ok) {
      return {
        status: 403,
        ok: false,
        code: 'PIPELINE_TRIAGE_BLOCKED',
        event: params.event,
        deliveryId: params.deliveryId,
        pipelineResult,
        error: pipelineResult.error || 'Triage run blocked by ExecutionGovernancePipeline.',
      };
    }

    return {
      status: 200,
      ok: true,
      code: 'TRIAGE_DISPATCHED',
      event: params.event,
      deliveryId: params.deliveryId,
      triage: pipelineResult.result,
      pipelineResult,
    };
  }
}
