// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Async Human-in-the-Loop Approval Channels (`@agent-os-protocol/governance-bridge` — Phase 27 / AO-27A).
 *
 * Lets paused external agents notify human approvers across Desktop Panel, Mobile Companion PWA,
 * Slack, Discord, or custom HTTPS webhooks and wait asynchronously for a cryptographically verified
 * `DecisionReceipt` (Passkey ES256, Ed25519, Concordium Account, or Open Protocol v1.2 Hybrid PQ).
 *
 * Hard Non-Custodial Invariant (`CHAT_NOTIFICATION_CANNOT_SIGN`):
 *  - Outbound notifications carry ONLY read-only metadata (`requestId`, `termsDigest`, `approvalUrl`).
 *  - Chat buttons, webhook replies, or SSO cookies NEVER substitute for a signed `DecisionReceipt`.
 */

import type { HybridDecisionReceipt } from '@agent-os-protocol/protocol-core';

export const CHAT_NOTIFICATION_CANNOT_SIGN_CODE = 'CHAT_NOTIFICATION_CANNOT_SIGN' as const;
export const APPROVAL_WAIT_TIMEOUT_CODE = 'APPROVAL_WAIT_TIMEOUT' as const;
export const APPROVAL_WEBHOOK_UNSAFE_URL_CODE = 'APPROVAL_WEBHOOK_UNSAFE_URL' as const;

export interface ApprovalNotificationPayload {
  requestId: string;
  organizationId: string;
  lobbyId: string;
  agentId: string;
  title: string;
  category: string;
  termsDigest: string;
  spendUsd?: number;
  vopVerdict?: string;
  approvalUrl: string;
  createdAt: string;
  expiresAt: string;
  /** Always true: reminds downstream integrations that only a signed DecisionReceipt authorizes execution. */
  cryptographicReceiptRequired: true;
}

export interface ApprovalChannelTarget {
  id: string;
  kind: 'slack' | 'discord' | 'webhook' | 'panel' | 'mobile-pwa' | 'custom';
  webhookUrl?: string;
  allowLoopbackHttp?: boolean;
  send?: (payload: ApprovalNotificationPayload) => Promise<void> | void;
}

export interface ApprovalChannelDeliveryResult {
  channelId: string;
  kind: ApprovalChannelTarget['kind'];
  delivered: boolean;
  code?: string;
  error?: string;
}

function isPrivateOrMetadataHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === '169.254.169.254' || h === 'metadata.google.internal' || h.startsWith('169.254.')) {
    return true;
  }
  if (h.startsWith('10.') || h.startsWith('192.168.') || h === '0.0.0.0' || h === '::') {
    return true;
  }
  const m172 = h.match(/^172\.(\d+)\./);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  if (h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:')) {
    return true;
  }
  return false;
}

/**
 * SSRF guardrail for outbound approval notification webhooks (Slack / Discord / custom).
 */
export function validateApprovalNotificationUrl(
  rawUrl: string,
  options: { allowLoopbackHttp?: boolean } = {},
): { ok: true; url: string } | { ok: false; code: typeof APPROVAL_WEBHOOK_UNSAFE_URL_CODE; reason: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, code: APPROVAL_WEBHOOK_UNSAFE_URL_CODE, reason: 'Invalid webhook URL.' };
  }
  if (parsed.username || parsed.password || parsed.hash) {
    return {
      ok: false,
      code: APPROVAL_WEBHOOK_UNSAFE_URL_CODE,
      reason: 'Webhook URL must not include embedded credentials or fragments.',
    };
  }
  const isLoopback =
    parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1';
  if (parsed.protocol !== 'https:' && !(options.allowLoopbackHttp && parsed.protocol === 'http:' && isLoopback)) {
    return {
      ok: false,
      code: APPROVAL_WEBHOOK_UNSAFE_URL_CODE,
      reason: 'Webhook URL must use https:// (or loopback http:// only when allowLoopbackHttp is true).',
    };
  }
  if (!isLoopback && isPrivateOrMetadataHost(parsed.hostname)) {
    return {
      ok: false,
      code: APPROVAL_WEBHOOK_UNSAFE_URL_CODE,
      reason: `Webhook host "${parsed.hostname}" is a blocked private/metadata address (SSRF guard).`,
    };
  }
  return { ok: true, url: parsed.href };
}

/**
 * Builds a deep link to the Desktop Panel or Mobile Companion PWA non-custodial signing screen.
 */
export function buildApprovalHandoffUrl(
  baseUrl: string,
  params: { requestId: string; termsDigest: string; lobbyId?: string },
): string {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const qs = new URLSearchParams({
    requestId: params.requestId,
    termsDigest: params.termsDigest,
    ...(params.lobbyId ? { lobbyId: params.lobbyId } : {}),
  });
  return `${cleanBase}/wallet-handoff?${qs.toString()}`;
}

/**
 * Formats a read-only Slack Block Kit notification whose button opens `approvalUrl` for signing.
 * Explicitly NEVER includes an interactive Slack approve callback (`CHAT_NOTIFICATION_CANNOT_SIGN`).
 */
export function buildSlackApprovalNotification(payload: ApprovalNotificationPayload): Record<string, unknown> {
  return {
    text: `[Agent OS Approval Required] ${payload.title} (terms_digest=${payload.termsDigest.slice(0, 16)}...)`,
    blocks: [
      {
        type: 'header',
        text: { type: 'plain_text', text: `Approval Required: ${payload.title}` },
      },
      {
        type: 'section',
        fields: [
          { type: 'mrkdwn', text: `*Agent:*\n\`${payload.agentId}\`` },
          { type: 'mrkdwn', text: `*Category:*\n\`${payload.category}\`` },
          { type: 'mrkdwn', text: `*Terms Digest:*\n\`${payload.termsDigest.slice(0, 24)}...\`` },
          {
            type: 'mrkdwn',
            text: `*Spend / VoP:*\n${typeof payload.spendUsd === 'number' ? `$${payload.spendUsd.toFixed(2)}` : 'n/a'} · ${payload.vopVerdict ?? 'n/a'}`,
          },
        ],
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            text: { type: 'plain_text', text: 'Review & Sign DecisionReceipt' },
            url: payload.approvalUrl,
            style: 'primary',
          },
        ],
      },
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text: 'Non-custodial: Slack notifications never authorize execution. Sign with Passkey, Concordium Wallet, or Hybrid ML-DSA-65.',
          },
        ],
      },
    ],
  };
}

/**
 * Formats a read-only Discord webhook embed pointing to the non-custodial signing URL.
 */
export function buildDiscordApprovalNotification(payload: ApprovalNotificationPayload): Record<string, unknown> {
  return {
    content: `**Agent OS Approval Required** — \`${payload.title}\``,
    embeds: [
      {
        title: payload.title,
        url: payload.approvalUrl,
        description:
          'Open the signed handoff link to review exact terms and sign a cryptographic `DecisionReceipt`. Discord messages never authorize mutations.',
        fields: [
          { name: 'Request ID', value: `\`${payload.requestId}\``, inline: true },
          { name: 'Agent', value: `\`${payload.agentId}\``, inline: true },
          { name: 'Terms Digest', value: `\`${payload.termsDigest}\``, inline: false },
        ],
        timestamp: payload.createdAt,
      },
    ],
  };
}

/**
 * Guardrail rejecting unsigned chat-button / Slack / Discord callback objects submitted in place
 * of a cryptographic `DecisionReceipt` (`CHAT_NOTIFICATION_CANNOT_SIGN`).
 */
export function assertNotUnsignedChatApproval(
  candidate: unknown,
): { ok: true } | { ok: false; code: typeof CHAT_NOTIFICATION_CANNOT_SIGN_CODE; reason: string } {
  if (!candidate || typeof candidate !== 'object') {
    return {
      ok: false,
      code: CHAT_NOTIFICATION_CANNOT_SIGN_CODE,
      reason: 'Missing cryptographic DecisionReceipt; unsigned chat approvals cannot authorize actions.',
    };
  }
  const obj = candidate as Record<string, unknown>;
  const src = String(obj.source ?? obj.channel ?? obj.signer_scheme ?? '').toLowerCase();
  if (
    src === 'slack' ||
    src === 'discord' ||
    src === 'chat_button' ||
    src === 'webhook_click' ||
    obj.chatApproved === true
  ) {
    return {
      ok: false,
      code: CHAT_NOTIFICATION_CANNOT_SIGN_CODE,
      reason: 'CHAT_NOTIFICATION_CANNOT_SIGN: Slack/Discord/chat button callbacks cannot substitute for a signed DecisionReceipt.',
    };
  }
  if (!obj.payload || !obj.signature || !obj.signer) {
    return {
      ok: false,
      code: CHAT_NOTIFICATION_CANNOT_SIGN_CODE,
      reason: 'CHAT_NOTIFICATION_CANNOT_SIGN: Approval payload lacks cryptographic payload/signer/signature fields.',
    };
  }
  return { ok: true };
}

/**
 * Dispatches read-only approval notifications across configured channels with SSRF guards.
 */
export class ApprovalChannelDispatcher {
  private readonly channels: ApprovalChannelTarget[];
  private readonly fetchImpl: typeof fetch;

  constructor(channels: ApprovalChannelTarget[] = [], fetchImpl: typeof fetch = fetch) {
    this.channels = [...channels];
    this.fetchImpl = fetchImpl;
  }

  async notifyAll(payload: ApprovalNotificationPayload): Promise<ApprovalChannelDeliveryResult[]> {
    const results: ApprovalChannelDeliveryResult[] = [];
    for (const ch of this.channels) {
      if (ch.send) {
        try {
          await ch.send(payload);
          results.push({ channelId: ch.id, kind: ch.kind, delivered: true });
        } catch (err) {
          results.push({
            channelId: ch.id,
            kind: ch.kind,
            delivered: false,
            code: 'CHANNEL_SEND_ERROR',
            error: err instanceof Error ? err.message : String(err),
          });
        }
        continue;
      }

      if (!ch.webhookUrl) {
        results.push({
          channelId: ch.id,
          kind: ch.kind,
          delivered: false,
          code: 'MISSING_CHANNEL_TARGET',
          error: 'Channel requires either send() callback or webhookUrl.',
        });
        continue;
      }

      const urlCheck = validateApprovalNotificationUrl(ch.webhookUrl, {
        allowLoopbackHttp: ch.allowLoopbackHttp,
      });
      if (!urlCheck.ok) {
        results.push({
          channelId: ch.id,
          kind: ch.kind,
          delivered: false,
          code: urlCheck.code,
          error: urlCheck.reason,
        });
        continue;
      }

      const wireBody =
        ch.kind === 'slack'
          ? buildSlackApprovalNotification(payload)
          : ch.kind === 'discord'
            ? buildDiscordApprovalNotification(payload)
            : payload;

      try {
        const resp = await this.fetchImpl(urlCheck.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(wireBody),
          redirect: 'error',
        });
        results.push(
          resp.ok
            ? { channelId: ch.id, kind: ch.kind, delivered: true }
            : {
                channelId: ch.id,
                kind: ch.kind,
                delivered: false,
                code: `WEBHOOK_HTTP_${resp.status}`,
                error: `Webhook returned HTTP ${resp.status}.`,
              },
        );
      } catch (err) {
        results.push({
          channelId: ch.id,
          kind: ch.kind,
          delivered: false,
          code: 'WEBHOOK_NETWORK_ERROR',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return results;
  }
}

interface PendingApprovalSlot {
  requestId: string;
  termsDigest: string;
  resolve: (receipt: HybridDecisionReceipt) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  resolvedReceipt?: HybridDecisionReceipt;
}

/**
 * In-process async waiter allowing an agent to pause at `requestAndWaitForApproval()` and resume
 * immediately when a human operator submits a signed `DecisionReceipt` (idempotently).
 */
export class ApprovalWaitBroker {
  private readonly pending = new Map<string, PendingApprovalSlot>();
  private readonly completed = new Map<string, HybridDecisionReceipt>();

  registerPending(
    requestId: string,
    termsDigest: string,
    timeoutMs: number,
  ): Promise<HybridDecisionReceipt> {
    const already = this.completed.get(requestId);
    if (already) return Promise.resolve(already);

    return new Promise<HybridDecisionReceipt>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(
          new Error(
            `${APPROVAL_WAIT_TIMEOUT_CODE}: Timed out after ${timeoutMs}ms waiting for signed DecisionReceipt for "${requestId}".`,
          ),
        );
      }, Math.max(10, timeoutMs));
      this.pending.set(requestId, { requestId, termsDigest, resolve, reject, timer });
    });
  }

  /**
   * Submits a candidate approval artifact for a waiting request.
   * Rejects unsigned chat/webhook approvals immediately with `CHAT_NOTIFICATION_CANNOT_SIGN`.
   */
  submitDecisionReceipt(
    requestId: string,
    candidateReceipt: unknown,
  ):
    | { ok: true; idempotent: boolean }
    | { ok: false; code: string; reason: string } {
    const chatGuard = assertNotUnsignedChatApproval(candidateReceipt);
    if (!chatGuard.ok) {
      return chatGuard;
    }
    const receipt = candidateReceipt as HybridDecisionReceipt;
    const prev = this.completed.get(requestId);
    if (prev) {
      if (prev.payload_digest === receipt.payload_digest) {
        return { ok: true, idempotent: true };
      }
      return {
        ok: false,
        code: 'APPROVAL_CONFLICT',
        reason: `Request "${requestId}" was already resolved with a different DecisionReceipt.`,
      };
    }

    const slot = this.pending.get(requestId);
    this.completed.set(requestId, receipt);
    if (slot) {
      clearTimeout(slot.timer);
      this.pending.delete(requestId);
      slot.resolve(receipt);
    }
    return { ok: true, idempotent: false };
  }

  listPendingRequestIds(): string[] {
    return [...this.pending.keys()];
  }
}
