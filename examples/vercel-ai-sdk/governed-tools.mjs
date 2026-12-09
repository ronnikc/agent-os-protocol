#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Drop-in tool governance starter for Vercel AI SDK / LangGraph.js / OpenAI Agents SDK
 * using `@agent-os-protocol/governance-bridge` (zero server required).
 */

import { generateKeyPairSync } from 'node:crypto';
import { AgentOsGovernanceBridge, wrapGovernedTool } from '@agent-os-protocol/governance-bridge';
import {
  signDecisionReceiptEd25519,
  verifyComplianceEvidencePack,
  verifyGovernanceAuditBundle,
} from '@agent-os-protocol/protocol-core';

const bridge = new AgentOsGovernanceBridge({
  organizationId: 'acme-ai',
  lobbyId: 'vercel-ai-sdk-starter',
  agentId: 'billing-assistant',
  maxSpendUsd: 25,
});

// Wrap any tool execute() function with fail-closed DecisionReceipt gating
const issueRefundTool = wrapGovernedTool({
  bridge,
  toolName: 'issue_customer_refund',
  category: 'billing',
  execute: async ({ orderId, amountUsd }) => ({
    refunded: true,
    orderId,
    amountUsd,
  }),
});

// 1. Unapproved tool call fails closed with canonical termsDigest
const denied = await issueRefundTool({ orderId: 'ORD-42', amountUsd: 19.5 });
console.log('1. Unapproved call:', { ok: denied.ok, code: denied.code, termsDigest: denied.termsDigest });

// 2. Human operator signs an Ed25519 DecisionReceipt bound to exact termsDigest
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const receipt = signDecisionReceiptEd25519(
  {
    version: 1,
    request_id: 'req_refund_42',
    lobby_id: bridge.lobbyId,
    agent_id: bridge.agentId,
    decision: 'approved',
    decided_by: 'finance:approver-1',
    terms_digest: denied.termsDigest,
    decided_at: new Date().toISOString(),
  },
  { privateKey, publicKey, signerId: 'finance:approver-1' },
);

// 3. Retry with verified DecisionReceipt succeeds
const allowed = await issueRefundTool({ orderId: 'ORD-42', amountUsd: 19.5 }, { decisionReceipt: receipt });
console.log('2. Approved call:', allowed);

// 4. Export tamper-evident audit bundle & Compliance Evidence Pack offline
const { auditBundle, compliancePack } = bridge.exportAuditAndCompliance('all');
console.log('3. Verification:', {
  auditValid: verifyGovernanceAuditBundle(auditBundle).valid,
  complianceValid: verifyComplianceEvidencePack(compliancePack).valid,
  evidencedControls: compliancePack.summary.evidencedControls,
});
