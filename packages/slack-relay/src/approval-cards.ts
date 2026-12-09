// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Slack & Discord Interactive Approval Cards (`@agent-os/slack-relay` — Phase 19 / AO-19B).
 *
 * Renders canonical `terms_digest`, risk tier, and spend summary into interactive
 * Slack Block Kit & Discord Embed cards with deep-links to Desktop Panel and
 * Mobile Companion PWA.
 *
 * Security invariant (fail-closed):
 *   - Chat button callbacks NEVER count as cryptographic approvals on their own.
 *   - Any interactive callback attempting to approve an action without a valid
 *     cryptographic `DecisionReceipt` bound to the canonical `terms_digest` is
 *     rejected fail-closed with HTTP `403 CRYPTOGRAPHIC_RECEIPT_REQUIRED`.
 */

import {
  verifyDecisionReceipt,
  type DecisionReceipt,
} from '@agent-os-protocol/protocol-core';
import {
  buildConnectorApprovalLinks,
  CRYPTOGRAPHIC_RECEIPT_REQUIRED_CODE,
  type ConnectorApprovalLinks,
} from '../../lobby-server/src/connectors/github-connector.js';

export type ApprovalRiskTier = 'low' | 'medium' | 'high' | 'critical';

export interface ApprovalCardRequest {
  requestId: string;
  action: string;
  resource: string;
  termsDigest: string;
  riskTier: ApprovalRiskTier;
  spendSummary?: string;
  agentId: string;
  lobbyName?: string;
  desktopPanelBaseUrl?: string;
  companionPwaBaseUrl?: string;
  expiresAt?: string;
}

export interface SlackApprovalCardPayload {
  text: string;
  blocks: Array<Record<string, unknown>>;
  signingLinks: ConnectorApprovalLinks;
}

export interface DiscordApprovalCardPayload {
  content: string;
  embeds: Array<Record<string, unknown>>;
  components: Array<Record<string, unknown>>;
  signingLinks: ConnectorApprovalLinks;
}

const RISK_EMOJI: Record<ApprovalRiskTier, string> = {
  low: '🟢 LOW',
  medium: '🟡 MEDIUM',
  high: '🟠 HIGH',
  critical: '🔴 CRITICAL',
};

const DISCORD_RISK_COLOR: Record<ApprovalRiskTier, number> = {
  low: 0x22c55e,
  medium: 0xeab308,
  high: 0xf97316,
  critical: 0xef4444,
};

/**
 * Renders a Slack Block Kit Interactive Approval Card linking directly to
 * Desktop Panel & Mobile Companion PWA for cryptographic signing.
 */
export function renderSlackApprovalCard(req: ApprovalCardRequest): SlackApprovalCardPayload {
  const signingLinks = buildConnectorApprovalLinks({
    requestId: req.requestId,
    termsDigest: req.termsDigest,
    source: 'slack',
    action: req.action,
    desktopPanelBaseUrl: req.desktopPanelBaseUrl,
    companionPwaBaseUrl: req.companionPwaBaseUrl,
  });

  const blocks: Array<Record<string, unknown>> = [
    {
      type: 'header',
      text: {
        type: 'plain_text',
        text: `Agent OS Cryptographic Approval — ${RISK_EMOJI[req.riskTier]}`,
        emoji: true,
      },
    },
    {
      type: 'section',
      fields: [
        { type: 'mrkdwn', text: `*Request ID:*\n\`${req.requestId}\`` },
        { type: 'mrkdwn', text: `*Agent:*\n\`${req.agentId}\`` },
        { type: 'mrkdwn', text: `*Action:*\n\`${req.action}\`` },
        { type: 'mrkdwn', text: `*Resource:*\n\`${req.resource}\`` },
        { type: 'mrkdwn', text: `*Risk Tier:*\n${RISK_EMOJI[req.riskTier]}` },
        { type: 'mrkdwn', text: `*Spend Summary:*\n${req.spendSummary || '$0.00 (no spend)'}` },
      ],
    },
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `*Canonical \`terms_digest\` (SHA-256):*\n\`${req.termsDigest}\``,
      },
    },
    {
      type: 'actions',
      elements: [
        {
          type: 'button',
          text: { type: 'plain_text', text: 'Sign on Desktop Panel', emoji: true },
          style: 'primary',
          url: signingLinks.desktopPanelUrl,
          action_id: 'agent_os_open_desktop_panel',
        },
        {
          type: 'button',
          text: { type: 'plain_text', text: 'Sign on Mobile Companion', emoji: true },
          url: signingLinks.companionPwaUrl,
          action_id: 'agent_os_open_companion_pwa',
        },
      ],
    },
    {
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text: `Fail-closed governance: unsigned Slack button clicks cannot approve execution.${req.expiresAt ? ` Expires: ${req.expiresAt}` : ''}`,
        },
      ],
    },
  ];

  return {
    text: `Agent OS approval required (${req.riskTier}) for ${req.action} — terms_digest ${req.termsDigest}`,
    blocks,
    signingLinks,
  };
}

/**
 * Renders a Discord Embed + Action Row Link Buttons card pointing to
 * Desktop Panel & Mobile Companion PWA for cryptographic signing.
 */
export function renderDiscordApprovalCard(req: ApprovalCardRequest): DiscordApprovalCardPayload {
  const signingLinks = buildConnectorApprovalLinks({
    requestId: req.requestId,
    termsDigest: req.termsDigest,
    source: 'discord',
    action: req.action,
    desktopPanelBaseUrl: req.desktopPanelBaseUrl,
    companionPwaBaseUrl: req.companionPwaBaseUrl,
  });

  return {
    content: `Agent OS cryptographic approval required (\`${req.riskTier}\`) for \`${req.action}\``,
    embeds: [
      {
        title: `Agent OS Approval Required — ${RISK_EMOJI[req.riskTier]}`,
        color: DISCORD_RISK_COLOR[req.riskTier],
        fields: [
          { name: 'Request ID', value: `\`${req.requestId}\``, inline: true },
          { name: 'Agent', value: `\`${req.agentId}\``, inline: true },
          { name: 'Risk Tier', value: RISK_EMOJI[req.riskTier], inline: true },
          { name: 'Action', value: `\`${req.action}\``, inline: true },
          { name: 'Resource', value: `\`${req.resource}\``, inline: true },
          { name: 'Spend Summary', value: req.spendSummary || '$0.00 (no spend)', inline: true },
          { name: 'Canonical terms_digest', value: `\`${req.termsDigest}\``, inline: false },
        ],
        footer: {
          text: 'Agent OS Protocol — Unsigned Discord button clicks are rejected fail-closed (403 CRYPTOGRAPHIC_RECEIPT_REQUIRED).',
        },
      },
    ],
    components: [
      {
        type: 1, // ACTION_ROW
        components: [
          {
            type: 2, // BUTTON
            style: 5, // LINK
            label: 'Sign on Desktop Panel',
            url: signingLinks.desktopPanelUrl,
          },
          {
            type: 2, // BUTTON
            style: 5, // LINK
            label: 'Sign on Mobile Companion',
            url: signingLinks.companionPwaUrl,
          },
        ],
      },
    ],
    signingLinks,
  };
}

export interface InteractiveApprovalCallbackInput {
  platform: 'slack' | 'discord';
  actionId: string;
  requestId: string;
  expectedTermsDigest: string;
  action?: string;
  actorId?: string;
  decisionReceipt?: DecisionReceipt | null;
  desktopPanelBaseUrl?: string;
  companionPwaBaseUrl?: string;
}

export interface InteractiveApprovalCallbackResult {
  status: number;
  ok: boolean;
  code: string;
  platform: 'slack' | 'discord';
  requestId: string;
  signingLinks?: ConnectorApprovalLinks;
  verifiedReceiptId?: string;
  error?: string;
}

/**
 * Evaluates a Slack or Discord interactive webhook callback.
 * Always rejects unsigned button approvals fail-closed (`403 CRYPTOGRAPHIC_RECEIPT_REQUIRED`).
 */
export function handleInteractiveApprovalCallback(
  input: InteractiveApprovalCallbackInput,
): InteractiveApprovalCallbackResult {
  const signingLinks = buildConnectorApprovalLinks({
    requestId: input.requestId,
    termsDigest: input.expectedTermsDigest,
    source: input.platform,
    action: input.action || input.actionId,
    desktopPanelBaseUrl: input.desktopPanelBaseUrl,
    companionPwaBaseUrl: input.companionPwaBaseUrl,
  });

  if (!input.decisionReceipt) {
    return {
      status: 403,
      ok: false,
      code: CRYPTOGRAPHIC_RECEIPT_REQUIRED_CODE,
      platform: input.platform,
      requestId: input.requestId,
      signingLinks,
      error: `Unsigned ${input.platform} interactive button approval rejected fail-closed. Sign a DecisionReceipt in Desktop Panel or Mobile Companion PWA.`,
    };
  }

  if (input.decisionReceipt.payload?.request_id !== input.requestId) {
    return {
      status: 403,
      ok: false,
      code: CRYPTOGRAPHIC_RECEIPT_REQUIRED_CODE,
      platform: input.platform,
      requestId: input.requestId,
      signingLinks,
      error: 'Cryptographic DecisionReceipt verification failed: REQUEST_ID_MISMATCH',
    };
  }

  const verification = verifyDecisionReceipt(input.decisionReceipt, {
    expectedTermsDigest: input.expectedTermsDigest,
  });

  if (!verification.valid) {
    return {
      status: 403,
      ok: false,
      code: CRYPTOGRAPHIC_RECEIPT_REQUIRED_CODE,
      platform: input.platform,
      requestId: input.requestId,
      signingLinks,
      error: `Cryptographic DecisionReceipt verification failed: ${verification.reason || 'INVALID_RECEIPT'}`,
    };
  }

  return {
    status: 200,
    ok: true,
    code: 'CRYPTOGRAPHIC_RECEIPT_VERIFIED',
    platform: input.platform,
    requestId: input.requestId,
    verifiedReceiptId: input.decisionReceipt.payload_digest,
  };
}
