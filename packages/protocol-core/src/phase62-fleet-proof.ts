// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 62 / Sprint 62.0.1 (`V9-22`) — Clean-Machine Non-Code Fleet Proof
 * (Three Printed Shipping Box Offers via Peer-to-Peer Mesh + Adversarial Debate,
 * Claim-Level Freight Partial Invalidation & Complete / Recipient-Redacted
 * Delivery Record v1.1 Export).
 *
 * Roadmap §4.2 invariants enforced:
 * - Zero repository, zero wallet, zero paid service, zero training consent, zero live ordering.
 * - Exact quantity, freight, landed total, delivery deadline, and warranty verified against
 *   approved supplier text digests before ranking.
 * - Real `SwarmProtocolEngine` Peer-to-Peer Mesh AND Adversarial Debate rounds over approved
 *   source revisions using distinct Ed25519 voter keys and an independent judge.
 * - Changing ONE supplier freight charge preserves unrelated verified claims (`preserved_verified`),
 *   invalidates strictly the affected quote and dependent rankings (`re_review_required`), blocks
 *   incomplete re-review (`INCOMPLETE_PARTIAL_REVIEW`) and self-review (`SELF_REVIEW_FORBIDDEN`)
 *   until independently re-reviewed.
 * - Emits a complete signed `Delivery Record v1.1` FIRST before deriving an operator-authorized
 *   recipient-redacted copy that omits one required supplier check and strips raw filenames so
 *   offline readers verify the signature (`integrity: verified`) while explicitly reporting
 *   `coverage: incomplete_omissions` (`DELIVERY_EVIDENCE_WITHHELD`).
 */

import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildDeliveryRecordV11,
  type DeliveryActorIdentity,
  type DeliveryCheckEntry,
  type DeliverySwarmVoteEntry,
} from './delivery-record.js';
import {
  createRedactedDeliveryExport,
  signDeliveryConsensusVoteV11,
  signDeliveryRecordV11Envelope,
  type DeliveryEnvelopeSigningIdentity,
  type SignedDeliveryRecordV11Envelope,
} from './delivery-record-verifier.js';
import {
  applySupplierSourceUpdate,
  evaluateThreeSupplierComparison,
  reviewSupplierComparison,
  SupplierComparisonError,
  type ApprovedSupplierSourceInput,
  type ThreeSupplierComparisonState,
} from './supplier-comparison-proof.js';
import {
  buildCanonicalProtocolYaml,
  parseSwarmProtocolYaml,
  signProtocolVote,
  SwarmProtocolEngine,
} from './swarm-protocols.js';

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export interface Phase62NonCodeOfferSummary {
  supplierId: string;
  supplierName: string;
  quantity: number;
  unitPriceUsd: number;
  freightUsd: number;
  landedTotalUsd: number;
  deadlineDays: number;
  warrantyMonths: number;
  sourceSha256: string;
}

export interface Phase62NonCodeFleetProofOptions {
  now?: string;
  /** Optional checkout directories rejected by out-of-checkout journal storage guards. */
  forbiddenCheckoutDirs?: readonly string[];
}

export interface Phase62NonCodeFleetProofResult {
  schemaVersion: 'agent-os/phase62-noncode-fleet-proof/v1';
  evidenceClass: 'deterministic_ci_fixture';
  requirements: {
    repositoryRequired: false;
    walletRequired: false;
    paidServiceRequired: false;
    trainingConsentRequired: false;
    liveOrderingExecuted: false;
  };
  initialOffers: Phase62NonCodeOfferSummary[];
  revisedOffers: Phase62NonCodeOfferSummary[];
  freightChangeRefusals: {
    exportBeforeReReviewCode: string;
    selfReviewCode: string;
    invalidatedClaimIds: string[];
    preservedClaimIds: string[];
  };
  protocolRuns: {
    peerToPeer: {
      runId: string;
      winnerOptionId: string | null;
      messageCount: number;
      roundTupleDigest: string;
    };
    adversarialDebate: {
      runId: string;
      winnerOptionId: string | null;
      messageCount: number;
      roundTupleDigest: string;
      forgedVoteRefusedCode: string;
      selfVoteRefusedCode: string;
    };
  };
  finalComparisonState: ThreeSupplierComparisonState;
  completeEnvelope: SignedDeliveryRecordV11Envelope;
  redactedEnvelope: SignedDeliveryRecordV11Envelope;
  inputHashes: {
    initialInputDigest: string;
    revisedInputDigest: string;
    deliverableSha256: string;
  };
}

function summarizeOffers(state: ThreeSupplierComparisonState): Phase62NonCodeOfferSummary[] {
  return state.sources.map((s) => ({
    supplierId: s.supplierId,
    supplierName: s.supplierName,
    quantity: s.quantity,
    unitPriceUsd: s.unitPriceUsd,
    freightUsd: s.shippingUsd,
    landedTotalUsd: s.landedTotalUsd,
    deadlineDays: s.leadTimeDays,
    warrantyMonths: s.warrantyMonths,
    sourceSha256: s.sourceSha256,
  }));
}

function runSwarmRound(
  storeRoot: string,
  forbiddenCheckoutDirs: readonly string[],
  runId: string,
  protocol: 'peer_to_peer' | 'adversarial_debate',
  question: string,
  evidenceRevision: string,
  winningOption: string,
  options: [string, string, string],
): {
  runId: string;
  roundTupleDigest: string;
  winnerOptionId: string | null;
  messageCount: number;
  maxRunMessages: number;
  quorumRequired: number;
  messageLogRootDigest: string;
  judgePrincipalId: string | null;
  votes: DeliverySwarmVoteEntry[];
  forgedVoteRefusedCode: string;
  selfVoteRefusedCode: string;
} {
  const engine = new SwarmProtocolEngine({
    storeDir: join(storeRoot, runId),
    forbiddenCheckoutDirs: [...forbiddenCheckoutDirs],
    journalHmacKey: randomBytes(32),
  });
  const yaml = buildCanonicalProtocolYaml(protocol, {
    question,
    evidenceRevision,
    options,
  });
  const spec = parseSwarmProtocolYaml(yaml);
  const members = spec.roster.map((member) => ({
    ...member,
    pair: generateKeyPairSync('ed25519'),
  }));
  const trustedPublicKeysByPrincipal = Object.fromEntries(
    members.map((m) => [
      m.principalId,
      m.pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    ]),
  );
  const firstVoter = members.find((m) => m.role !== 'judge') ?? members[0]!;
  const selfAuthoredOption = options[2];
  const created = engine.createRun({
    runId,
    specOrYaml: yaml,
    trustedPublicKeysByPrincipal,
    optionAuthorsByOption: {
      [selfAuthoredOption]: [firstVoter.principalId],
    },
  });
  const roundTupleDigest = created.currentRoundTupleDigest;
  const channel = spec.channels[0]!;
  for (const [idx, senderAgentId] of channel.writers.entries()) {
    engine.sendBusMessage(runId, {
      messageId: `${runId}-msg-${idx + 1}`,
      senderAgentId,
      channelId: channel.channelId,
      roundNumber: 1,
      content: `${question} · rev=${evidenceRevision} · candidate=${winningOption}`,
    });
  }

  // Negative check 1: forged signature must fail closed
  const intruderKey = generateKeyPairSync('ed25519');
  let forgedVoteRefusedCode = '';
  try {
    const forged = signProtocolVote(
      {
        runId,
        roundNumber: 1,
        roundTupleDigest,
        voterAgentId: firstVoter.agentId,
        voterPrincipalId: firstVoter.principalId,
        optionId: winningOption,
        evidenceRevision,
        nonce: `forged-${runId}`,
        rationale: 'Forged vote signed with untrusted key',
      },
      intruderKey.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    );
    engine.submitAuthenticatedVote(runId, forged);
  } catch (err: any) {
    forgedVoteRefusedCode = String(err?.code ?? err?.message ?? 'ERROR');
  }

  // Negative check 2: self-vote on an option authored by the same principal must fail closed
  let selfVoteRefusedCode = '';
  try {
    const selfVote = signProtocolVote(
      {
        runId,
        roundNumber: 1,
        roundTupleDigest,
        voterAgentId: firstVoter.agentId,
        voterPrincipalId: firstVoter.principalId,
        optionId: selfAuthoredOption,
        evidenceRevision,
        nonce: `self-${runId}`,
        rationale: 'Attempted self-authored option vote',
      },
      firstVoter.pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    );
    engine.submitAuthenticatedVote(runId, selfVote);
  } catch (err: any) {
    selfVoteRefusedCode = String(err?.code ?? err?.message ?? 'ERROR');
  }

  const votes: DeliverySwarmVoteEntry[] = [];
  let judgePrincipalId: string | null = null;
  for (const member of members) {
    const privPem = member.pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const vote = signProtocolVote(
      {
        runId,
        roundNumber: 1,
        roundTupleDigest,
        voterAgentId: member.agentId,
        voterPrincipalId: member.principalId,
        optionId: winningOption,
        evidenceRevision,
        nonce: `nonce-${runId}-${member.agentId}`,
        rationale: 'Verified against approved supplier quote SHA-256 digests',
      },
      privPem,
    );
    engine.submitAuthenticatedVote(runId, vote);
    if (member.role === 'judge') {
      judgePrincipalId = member.principalId;
    } else {
      votes.push(
        signDeliveryConsensusVoteV11(
          {
            vote_id: `vote-${runId}-${member.agentId}`,
            voter_principal_id: member.principalId,
            option: winningOption,
            round_tuple_digest: roundTupleDigest,
          },
          privPem,
        ),
      );
    }
  }
  const finalized = engine.finalizeRound(runId);
  const summary = engine.getRunSummary(runId);
  return {
    runId,
    roundTupleDigest,
    winnerOptionId: finalized.winnerOptionId,
    messageCount: summary.busSnapshot.messageCount,
    maxRunMessages: summary.busSnapshot.budgets.maxRunMessages,
    quorumRequired: finalized.quorumRequired,
    messageLogRootDigest: sha256Hex(JSON.stringify(summary.busSnapshot.recentFlow)),
    judgePrincipalId,
    votes,
    forgedVoteRefusedCode,
    selfVoteRefusedCode,
  };
}

/**
 * Executes the complete Phase 62 Track B Non-Code Fleet proof end-to-end:
 * 3 printed shipping box offers (quantity, freight, total, deadline, warranty) ->
 * Peer-to-Peer + Adversarial Debate -> single freight update partial invalidation ->
 * independent re-review -> complete Delivery Record v1.1 + recipient-redacted copy.
 */
export function runPhase62NonCodeFleetProof(
  signer: DeliveryEnvelopeSigningIdentity,
  options: Phase62NonCodeFleetProofOptions = {},
): Phase62NonCodeFleetProofResult {
  const now = options.now ?? '2027-01-02T12:00:00Z';
  const ownerId = 'owner-ops-lead';
  const worker: DeliveryActorIdentity = {
    account_id: 'acct-analyst-worker',
    agent_id: 'procurement-analyst',
    model_id: 'fixture/qwen2.5-32b-local',
    display_name: 'Procurement Analyst (Fixture)',
  };
  const reviewer: DeliveryActorIdentity = {
    account_id: 'acct-independent-reviewer',
    agent_id: 'procurement-checker',
    model_id: 'human-operator',
    display_name: 'Independent Reviewer (Fixture)',
  };

  // Three approved offers for 100 printed shipping boxes (quantity, freight, total, deadline, warranty)
  const alpineInitial: ApprovedSupplierSourceInput = {
    supplierId: 'alpine',
    supplierName: 'Alpine Boxworks',
    documentFilename: 'alpine-boxes-rev1.txt',
    documentRevision: 'rev1',
    approved: true,
    approvedBy: ownerId,
    unitPriceUsd: 43.0,
    quantity: 100,
    shippingUsd: 210,
    leadTimeDays: 11,
    warrantyMonths: 12,
    rawDocumentText: 'Alpine Boxworks Quote rev1: 100 units @ $43 + $210 freight = $4510, 11 days, 12m warranty.',
  };
  const balticInitial: ApprovedSupplierSourceInput = {
    supplierId: 'baltic',
    supplierName: 'Baltic Corrugated',
    documentFilename: 'baltic-boxes-rev1.txt',
    documentRevision: 'rev1',
    approved: true,
    approvedBy: ownerId,
    unitPriceUsd: 41.0,
    quantity: 100,
    shippingUsd: 260,
    leadTimeDays: 14,
    warrantyMonths: 18,
    rawDocumentText: 'Baltic Corrugated Quote rev1: 100 units @ $41 + $260 freight = $4360, 14 days, 18m warranty.',
  };
  const nordicInitial: ApprovedSupplierSourceInput = {
    supplierId: 'nordic',
    supplierName: 'Nordic Pack',
    documentFilename: 'nordic-boxes-rev1.txt',
    documentRevision: 'rev1',
    approved: true,
    approvedBy: ownerId,
    unitPriceUsd: 42.5,
    quantity: 100,
    shippingUsd: 180,
    leadTimeDays: 12,
    warrantyMonths: 24,
    rawDocumentText: 'Nordic Pack Quote rev1: 100 units @ $42.5 + $180 freight = $4430, 12 days, 24m warranty.',
  };

  // Step 1: Initial comparison + independent human review (Baltic cheapest at $4,360; Alpine fastest at 11 days)
  const initialState = evaluateThreeSupplierComparison({
    comparisonId: 'p62-boxes-cmp-001',
    projectId: 'proj-p62-shipping-boxes',
    taskId: 'task-p62-boxes-compare',
    operationId: 'op-p62-boxes-v1',
    ownerId,
    worker,
    sources: [alpineInitial, balticInitial, nordicInitial],
    now,
  });
  const initialReviewed = reviewSupplierComparison(initialState, {
    reviewer,
    expectedRevision: initialState.revision,
    expectedDeliverableSha256: initialState.deliverableSha256,
    acknowledgedClaimIds: initialState.claims.map((c) => c.claimId),
    now,
  });

  // Step 2: Change ONE supplier freight charge (Baltic freight $260 -> $860; total $4,360 -> $4,960; deadline 14 -> 21 days)
  const balticFreightRevised: ApprovedSupplierSourceInput = {
    ...balticInitial,
    documentFilename: 'baltic-boxes-rev2.txt',
    documentRevision: 'rev2',
    shippingUsd: 860,
    leadTimeDays: 21,
    rawDocumentText: 'Baltic Corrugated Quote rev2: 100 units @ $41 + $860 freight = $4960, 21 days, 18m warranty.',
  };
  const updated = applySupplierSourceUpdate(initialReviewed, balticFreightRevised, now);

  // Refusal check A: self-review must fail closed (403 SELF_REVIEW_FORBIDDEN)
  let selfReviewCode = '';
  try {
    reviewSupplierComparison(updated.state, {
      reviewer: worker,
      expectedRevision: updated.state.revision,
      expectedDeliverableSha256: updated.state.deliverableSha256,
      acknowledgedClaimIds: updated.invalidatedClaimIds,
      now,
    });
  } catch (err) {
    if (err instanceof SupplierComparisonError) selfReviewCode = err.code;
  }

  // Refusal check B: incomplete acknowledgement of invalidated claims fails closed
  let exportBeforeReReviewCode = '';
  try {
    reviewSupplierComparison(updated.state, {
      reviewer,
      expectedRevision: updated.state.revision,
      expectedDeliverableSha256: updated.state.deliverableSha256,
      acknowledgedClaimIds: [],
      now,
    });
  } catch (err) {
    if (err instanceof SupplierComparisonError) exportBeforeReReviewCode = err.code;
  }

  // Independent reviewer approves ONLY the newly invalidated claims (unrelated verified facts stay preserved!)
  const finalState = reviewSupplierComparison(updated.state, {
    reviewer,
    expectedRevision: updated.state.revision,
    expectedDeliverableSha256: updated.state.deliverableSha256,
    acknowledgedClaimIds: updated.invalidatedClaimIds,
    now,
  });

  // Step 3: Run real Peer-to-Peer Mesh + Adversarial Debate over the revised supplier comparison
  const swarmRoot = mkdtempSync(join(tmpdir(), 'aos-p62-noncode-swarm-'));
  const forbidden = options.forbiddenCheckoutDirs ?? [];
  let p2pResult: ReturnType<typeof runSwarmRound>;
  let debateResult: ReturnType<typeof runSwarmRound>;
  try {
    p2pResult = runSwarmRound(
      swarmRoot,
      forbidden,
      'p62-noncode-p2p',
      'peer_to_peer',
      'Confirm lowest landed cost & fastest delivery for 100 printed shipping boxes after Baltic freight hike',
      finalState.deliverableSha256.slice(0, 16),
      'recommend_nordic_4430_alpine_11d',
      ['recommend_nordic_4430_alpine_11d', 'hold_for_rebid', 'reject_all'],
    );
    debateResult = runSwarmRound(
      swarmRoot,
      forbidden,
      'p62-noncode-debate',
      'adversarial_debate',
      'Debate budget-optimal Nordic Pack ($4,430 / 12d / 24m warranty) vs fastest Alpine Boxworks ($4,510 / 11d / 12m warranty)',
      finalState.deliverableSha256.slice(0, 16),
      'recommend_nordic_4430_alpine_11d',
      ['recommend_nordic_4430_alpine_11d', 'recommend_alpine_4510', 'hold_for_rebid'],
    );
  } finally {
    rmSync(swarmRoot, { recursive: true, force: true });
  }

  // Step 4: Build complete Delivery Record v1.1 BEFORE deriving any redacted recipient copy
  const attemptId = 'attempt-p62-noncode-rev2';
  const checks: DeliveryCheckEntry[] = [
    {
      check_id: 'supplier-quote-alpine-verified',
      name: 'Alpine Boxworks SHA-256 & exact cents/freight/deadline/warranty check (preserved_verified)',
      provenance: 'aos_verified',
      runner_id: 'aos-supplier-comparison-verifier',
      attempt_id: attemptId,
      observed_at: now,
      verdict: 'passed',
      evidence_digest: sha256Hex(`alpine:${finalState.sources.find((s) => s.supplierId === 'alpine')!.sourceSha256}`),
    },
    {
      check_id: 'supplier-quote-nordic-verified',
      name: 'Nordic Pack SHA-256 & exact cents/freight/deadline/warranty check (preserved_verified)',
      provenance: 'aos_verified',
      runner_id: 'aos-supplier-comparison-verifier',
      attempt_id: attemptId,
      observed_at: now,
      verdict: 'passed',
      evidence_digest: sha256Hex(`nordic:${finalState.sources.find((s) => s.supplierId === 'nordic')!.sourceSha256}`),
    },
    {
      check_id: 'supplier-quote-baltic-freight-rereviewed',
      name: 'Baltic Corrugated freight partial invalidation & independent re-review ($260 -> $860)',
      provenance: 'aos_verified',
      runner_id: 'aos-supplier-comparison-verifier',
      attempt_id: attemptId,
      observed_at: now,
      verdict: 'passed',
      evidence_digest: sha256Hex(`baltic:${finalState.sources.find((s) => s.supplierId === 'baltic')!.sourceSha256}`),
    },
    {
      check_id: 'swarm-p2p-and-debate-consensus',
      name: 'Peer-to-Peer Mesh & Adversarial Debate Ed25519 verified consensus',
      provenance: 'aos_verified',
      runner_id: 'aos-swarm-protocol-engine',
      attempt_id: attemptId,
      observed_at: now,
      verdict: 'passed',
      evidence_digest: sha256Hex(`${p2pResult.roundTupleDigest}:${debateResult.roundTupleDigest}`),
    },
  ];

  const selectionDigest = sha256Hex(finalState.claims.map((c) => `${c.claimId}:${c.status}`).join('|'));
  const v11Record = buildDeliveryRecordV11({
    delivery_record_id: `deliv-${finalState.comparisonId}-rev${finalState.revision}`,
    created_at: now,
    agreement: {
      project_id: finalState.projectId,
      task_id: finalState.taskId,
      operation_id: finalState.operationId,
      assignment_revision: finalState.revision,
      input_digest: finalState.inputDigest,
      acceptance_checks: checks.map((c) => c.check_id),
      allowed_scope: ['three_supplier_comparison_zero_wallet', 'peer_to_peer_and_adversarial_debate', 'no_live_ordering'],
      owner_id: ownerId,
      budget_ceiling_usd: 0,
      expires_at: null,
      required_v1_1_extensions: ['swarm_protocol_consensus'],
    },
    actors: {
      attempt_id: attemptId,
      worker,
      reviewer,
      execution_location: 'desktop_local',
      decision_receipt_digests: [sha256Hex(`review:${finalState.comparisonId}:${finalState.deliverableSha256}`)],
    },
    changes: {
      base_sha: initialReviewed.deliverableSha256,
      pr_head_sha: null,
      tested_tree_sha256: finalState.deliverableSha256,
      reviewed_selection_digest: finalState.deliverableSha256,
      selected_files: [
        'alpine-boxes-rev1.txt',
        'baltic-boxes-rev2.txt',
        'nordic-boxes-rev1.txt',
        'comparison/printed-shipping-boxes-rev2.md',
      ],
      pr_number: null,
      pr_url: null,
      pr_draft: false,
      merged_sha: null,
    },
    checks,
    cost_breakdown: {
      confirmed_usd: 0,
      reserved_usd: 0,
      estimated_usd: 0,
      unresolved_usd: 0,
      units: [{ category: 'compute', amount_usd: 0, freshness: 'reported', unit_label: 'Browse only · $0 local fixture' }],
    },
    open_items: [
      {
        kind: 'merge_authority',
        summary: 'Human operator decides whether to place an external order (zero live ordering performed by Agent OS).',
        required_authority: 'human_procurement_owner',
      },
    ],
    swarm_protocol_consensus: {
      protocol_kind: 'adversarial_debate',
      round_id: debateResult.runId,
      round_tuple_digest: debateResult.roundTupleDigest,
      message_log_root_digest: debateResult.messageLogRootDigest,
      send_budget_used: debateResult.messageCount,
      send_budget_cap: debateResult.maxRunMessages,
      quorum_required: debateResult.quorumRequired,
      vote_count: debateResult.votes.length,
      outcome: 'decided',
      winning_option: debateResult.winnerOptionId,
      judge_principal_id: debateResult.judgePrincipalId,
      votes: debateResult.votes,
    },
    local_compositor_provenance: {
      gateway_mode: 'loopback_only',
      local_only_enforced: true,
      engines: [
        {
          engine_id: 'eng_local_boxes_fixture',
          family: 'ollama',
          model_id: 'qwen2.5-coder:32b',
          verified_enrollment: true,
        },
      ],
      tiered_routing_used: false,
      draft_attempts: 0,
      target_verifier_rollbacks: 0,
      first_verified_token_ms: null,
      draft_generation_ms: null,
      hardware_tuple: {
        host_os: process.platform,
        arch: process.arch,
        device_label: 'Deterministic Clean-Machine Fixture',
        unified_memory_counted_once: true,
        no_universal_chip_claim: true,
        gpu_vram_telemetry: 'unavailable',
      },
    },
  });

  const completeEnvelope = signDeliveryRecordV11Envelope(v11Record, signer, {
    reproductionSpec: {
      input_digest: finalState.inputDigest,
      artifact_digests: {
        tested_tree_sha256: finalState.deliverableSha256,
        reviewed_selection_digest: finalState.deliverableSha256,
      },
      reproducible_checks: checks.map((c) => c.check_id),
      instructions:
        'Run npm run verify-phase62-dual-domain-proof from a clean checkout (zero wallet, zero repo, zero paid service).',
    },
  });

  // Derive operator-authorized recipient-redacted v1.1 copy withholding 1 required supplier check & internal filenames
  const redactedEnvelope = createRedactedDeliveryExport(completeEnvelope, {
    recipientScope: 'external-procurement-auditor',
    exportedBy: ownerId,
    exportedAt: now,
    redactions: [
      {
        target: 'check:supplier-quote-baltic-freight-rereviewed',
        reason: 'Commercial supplier freight addendum withheld from external recipient summary',
        isRequiredEvidence: true,
      },
      {
        target: 'selected_files',
        reason: 'Internal supplier document filenames withheld from external recipient',
        isRequiredEvidence: false,
      },
    ],
    signer,
  });

  return {
    schemaVersion: 'agent-os/phase62-noncode-fleet-proof/v1',
    evidenceClass: 'deterministic_ci_fixture',
    requirements: {
      repositoryRequired: false,
      walletRequired: false,
      paidServiceRequired: false,
      trainingConsentRequired: false,
      liveOrderingExecuted: false,
    },
    initialOffers: summarizeOffers(initialReviewed),
    revisedOffers: summarizeOffers(finalState),
    freightChangeRefusals: {
      exportBeforeReReviewCode,
      selfReviewCode,
      invalidatedClaimIds: updated.invalidatedClaimIds,
      preservedClaimIds: updated.preservedClaimIds,
    },
    protocolRuns: {
      peerToPeer: {
        runId: p2pResult.runId,
        winnerOptionId: p2pResult.winnerOptionId,
        messageCount: p2pResult.messageCount,
        roundTupleDigest: p2pResult.roundTupleDigest,
      },
      adversarialDebate: {
        runId: debateResult.runId,
        winnerOptionId: debateResult.winnerOptionId,
        messageCount: debateResult.messageCount,
        roundTupleDigest: debateResult.roundTupleDigest,
        forgedVoteRefusedCode: debateResult.forgedVoteRefusedCode,
        selfVoteRefusedCode: debateResult.selfVoteRefusedCode,
      },
    },
    finalComparisonState: finalState,
    completeEnvelope,
    redactedEnvelope,
    inputHashes: {
      initialInputDigest: initialReviewed.inputDigest,
      revisedInputDigest: finalState.inputDigest,
      deliverableSha256: finalState.deliverableSha256,
    },
  };
}
