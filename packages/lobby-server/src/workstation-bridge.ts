// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Cross-Machine Workstation Bridge Protocol, Distributed File Leases & Shared Team Blackboards
 * (`@agent-os/lobby-server` — Phase 14 / AO-14B).
 *
 * Security invariants:
 * - Zero-Secret Isolation: `.env`, API keys, private keys, mnemonics, vaults, and raw workspace
 *   files are strictly rejected from bridge node registration and proposal payloads.
 * - Zero Implicit Remote Execution: `AGENT_OS_ALLOW_REMOTE_EXECUTION` defaults to `0`. Remote
 *   collaborators can only PROPOSE a task/handoff to another member's workstation; execution
 *   requires explicit local approval by that workstation's `owner_identity_ref` (+ optional
 *   passing `VerificationVerdict`).
 * - Distributed File Leases prevent collaborating workstations from silently clobbering files.
 */

import { randomUUID } from 'node:crypto';
import type {
  GovernanceBridgeHandoffTrace,
  VerificationVerdict,
} from '@agent-os-protocol/protocol-core';
import {
  FileScopeLeaseManager,
  GoalBlackboardStore,
  type AcquireLeaseResult,
  type BlackboardUpdatePatch,
  type BlackboardUpdateResult,
  type FileScopeLease,
  type GoalBlackboard,
  type GoalContractItem,
} from './coordination.js';

const FORBIDDEN_BRIDGE_KEY_RE =
  /(api[_-]?key|secret|password|passwd|private[_-]?key|access[_-]?token|refresh[_-]?token|mnemonic|seed[_-]?phrase|vault|bearer|dotenv|\.env\b)/i;

const FORBIDDEN_BRIDGE_VALUE_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/i,
];

export interface WorkstationBridgeNode {
  node_id: string;
  lobby_id: string;
  owner_identity_ref: string;
  display_name: string;
  platform: 'windows' | 'macos' | 'linux' | 'unknown';
  local_models: string[];
  room_ids: string[];
  /** Always false unless explicitly opted-in via AGENT_OS_ALLOW_REMOTE_EXECUTION=1. */
  allow_remote_execution: boolean;
  read_only: boolean;
  online: boolean;
  registered_at: string;
  last_heartbeat_at: string;
}

export type BridgeProposalStatus =
  | 'awaiting_local_approval'
  | 'locally_approved'
  | 'locally_rejected'
  | 'completed'
  | 'failed';

export interface WorkstationBridgeProposal {
  proposal_id: string;
  lobby_id: string;
  room_id: string;
  from_identity_ref: string;
  target_node_id: string;
  target_owner_ref: string;
  title: string;
  description: string;
  target_files: string[];
  require_verifier: boolean;
  status: BridgeProposalStatus;
  created_at: string;
  updated_at: string;
  local_approved_by?: string;
  local_approved_at?: string;
  local_decision_notes?: string;
  verifier_verdict?: VerificationVerdict;
  /** Outcome summary the workstation owner reported after running an approved proposal. */
  result_summary?: string;
  completed_at?: string;
}

/** Max bytes of a reported bridge outcome summary. */
export const BRIDGE_RESULT_SUMMARY_MAX = 32 * 1024;

export type BridgeProposalListener = (proposal: WorkstationBridgeProposal) => void;

function scanBridgePayloadForSecrets(value: unknown, path = 'payload'): string | null {
  if (typeof value === 'string') {
    for (const pat of FORBIDDEN_BRIDGE_VALUE_PATTERNS) {
      if (pat.test(value)) return `Secret token pattern detected at ${path}`;
    }
    return null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const found = scanBridgePayloadForSecrets(value[i], `${path}[${i}]`);
      if (found) return found;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_BRIDGE_KEY_RE.test(k)) {
        return `Forbidden secret field "${k}" detected at ${path}.${k}`;
      }
      const found = scanBridgePayloadForSecrets(v, `${path}.${k}`);
      if (found) return found;
    }
  }
  return null;
}

export function isRemoteExecutionGloballyEnabled(): boolean {
  const raw = (process.env.AGENT_OS_ALLOW_REMOTE_EXECUTION ?? '0').trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

export class WorkstationBridgeManager {
  private readonly nodesByLobby = new Map<string, Map<string, WorkstationBridgeNode>>();
  private readonly proposalsByLobby = new Map<string, Map<string, WorkstationBridgeProposal>>();
  private readonly leasesByLobby = new Map<string, FileScopeLeaseManager>();
  private readonly blackboardsByLobby = new Map<string, GoalBlackboardStore>();
  private readonly proposalListeners = new Set<BridgeProposalListener>();

  /**
   * Subscribes to proposal state changes (local approval / rejection / reported outcome). The
   * lobby coordinator uses it to feed Workstation Bridge outcomes back into the Task DAG.
   */
  onProposalChange(listener: BridgeProposalListener): () => void {
    this.proposalListeners.add(listener);
    return () => this.proposalListeners.delete(listener);
  }

  private notifyProposal(proposal: WorkstationBridgeProposal): void {
    for (const l of this.proposalListeners) {
      try {
        l(structuredClone(proposal));
      } catch {
        /* listeners never break the bridge */
      }
    }
  }

  private getNodeMap(lobbyId: string): Map<string, WorkstationBridgeNode> {
    let map = this.nodesByLobby.get(lobbyId);
    if (!map) {
      map = new Map();
      this.nodesByLobby.set(lobbyId, map);
    }
    return map;
  }

  private getProposalMap(lobbyId: string): Map<string, WorkstationBridgeProposal> {
    let map = this.proposalsByLobby.get(lobbyId);
    if (!map) {
      map = new Map();
      this.proposalsByLobby.set(lobbyId, map);
    }
    return map;
  }

  private getLeaseManager(lobbyId: string): FileScopeLeaseManager {
    let mgr = this.leasesByLobby.get(lobbyId);
    if (!mgr) {
      mgr = new FileScopeLeaseManager();
      this.leasesByLobby.set(lobbyId, mgr);
    }
    return mgr;
  }

  private getBlackboardStore(lobbyId: string): GoalBlackboardStore {
    let store = this.blackboardsByLobby.get(lobbyId);
    if (!store) {
      store = new GoalBlackboardStore();
      this.blackboardsByLobby.set(lobbyId, store);
    }
    return store;
  }

  registerNode(
    lobbyId: string,
    ownerIdentityRef: string,
    rawPayload: Record<string, unknown>,
  ):
    | { ok: true; node: WorkstationBridgeNode }
    | { ok: false; status: number; code: string; error: string } {
    const secretHit = scanBridgePayloadForSecrets(rawPayload, 'bridge_registration');
    if (secretHit) {
      return {
        ok: false,
        status: 400,
        code: 'SECRET_MATERIAL_FORBIDDEN',
        error: `Zero-secret isolation violation: ${secretHit}`,
      };
    }

    const displayName =
      typeof rawPayload.display_name === 'string' && rawPayload.display_name.trim()
        ? rawPayload.display_name.trim()
        : `Workstation (${ownerIdentityRef.slice(0, 16)})`;
    const nodeId =
      typeof rawPayload.node_id === 'string' && rawPayload.node_id.trim()
        ? rawPayload.node_id.trim()
        : `bridge_${randomUUID().slice(0, 12)}`;

    const existing = this.getNodeMap(lobbyId).get(nodeId);
    if (existing && existing.owner_identity_ref !== ownerIdentityRef) {
      return {
        ok: false,
        status: 403,
        code: 'BRIDGE_NODE_OWNERSHIP_CONFLICT',
        error: `Bridge node "${nodeId}" is owned by another collaborator.`,
      };
    }

    const rawPlatform = typeof rawPayload.platform === 'string' ? rawPayload.platform.toLowerCase() : 'unknown';
    const platform: WorkstationBridgeNode['platform'] =
      rawPlatform === 'windows' || rawPlatform === 'macos' || rawPlatform === 'linux' ? rawPlatform : 'unknown';

    const localModels = Array.isArray(rawPayload.local_models)
      ? rawPayload.local_models.map((m) => String(m).trim()).filter(Boolean).slice(0, 32)
      : [];
    const roomIds = Array.isArray(rawPayload.room_ids) && rawPayload.room_ids.length > 0
      ? rawPayload.room_ids.map((r) => String(r).trim()).filter(Boolean).slice(0, 32)
      : ['general'];

    // Strictly honor AGENT_OS_ALLOW_REMOTE_EXECUTION=0 fail-closed default
    const allowRemoteExecution =
      isRemoteExecutionGloballyEnabled() && rawPayload.allow_remote_execution === true;

    const nowIso = new Date().toISOString();
    const node: WorkstationBridgeNode = {
      node_id: nodeId,
      lobby_id: lobbyId,
      owner_identity_ref: ownerIdentityRef,
      display_name: displayName,
      platform,
      local_models: localModels,
      room_ids: roomIds,
      allow_remote_execution: allowRemoteExecution,
      read_only: rawPayload.read_only !== false && !allowRemoteExecution,
      online: true,
      registered_at: existing?.registered_at ?? nowIso,
      last_heartbeat_at: nowIso,
    };

    this.getNodeMap(lobbyId).set(nodeId, node);
    return { ok: true, node: structuredClone(node) };
  }

  listNodes(lobbyId: string): WorkstationBridgeNode[] {
    return [...this.getNodeMap(lobbyId).values()].map((n) => structuredClone(n));
  }

  getNode(lobbyId: string, nodeId: string): WorkstationBridgeNode | undefined {
    const n = this.getNodeMap(lobbyId).get(nodeId);
    return n ? structuredClone(n) : undefined;
  }

  proposeHandoff(
    lobbyId: string,
    targetNodeId: string,
    fromIdentityRef: string,
    rawPayload: Record<string, unknown>,
  ):
    | { ok: true; proposal: WorkstationBridgeProposal }
    | { ok: false; status: number; code: string; error: string } {
    const secretHit = scanBridgePayloadForSecrets(rawPayload, 'bridge_proposal');
    if (secretHit) {
      return {
        ok: false,
        status: 400,
        code: 'SECRET_MATERIAL_FORBIDDEN',
        error: `Zero-secret isolation violation: ${secretHit}`,
      };
    }

    const node = this.getNodeMap(lobbyId).get(targetNodeId);
    if (!node) {
      return { ok: false, status: 404, code: 'BRIDGE_NODE_NOT_FOUND', error: `Bridge node "${targetNodeId}" not found.` };
    }

    // Fail-closed: remote callers cannot bypass local approval when remote execution is disabled
    if (rawPayload.execute_immediately === true && !node.allow_remote_execution) {
      return {
        ok: false,
        status: 403,
        code: 'REMOTE_EXECUTION_DISABLED',
        error:
          'Direct remote execution is disabled (AGENT_OS_ALLOW_REMOTE_EXECUTION=0). ' +
          'Submit a proposal without execute_immediately so the workstation owner can approve locally.',
      };
    }

    const title = typeof rawPayload.title === 'string' ? rawPayload.title.trim() : '';
    if (!title) {
      return { ok: false, status: 400, code: 'MISSING_TITLE', error: 'Proposal title is required.' };
    }

    const nowIso = new Date().toISOString();
    const proposal: WorkstationBridgeProposal = {
      proposal_id: `bprop_${randomUUID().slice(0, 12)}`,
      lobby_id: lobbyId,
      room_id:
        typeof rawPayload.room_id === 'string' && rawPayload.room_id.trim()
          ? rawPayload.room_id.trim()
          : 'general',
      from_identity_ref: fromIdentityRef,
      target_node_id: targetNodeId,
      target_owner_ref: node.owner_identity_ref,
      title,
      description: typeof rawPayload.description === 'string' ? rawPayload.description.trim() : '',
      target_files: Array.isArray(rawPayload.target_files)
        ? rawPayload.target_files.map((f) => String(f).trim()).filter(Boolean)
        : [],
      require_verifier: rawPayload.require_verifier !== false,
      status: 'awaiting_local_approval',
      created_at: nowIso,
      updated_at: nowIso,
    };

    this.getProposalMap(lobbyId).set(proposal.proposal_id, proposal);
    return { ok: true, proposal: structuredClone(proposal) };
  }

  listProposals(lobbyId: string, targetNodeId?: string): WorkstationBridgeProposal[] {
    const all = [...this.getProposalMap(lobbyId).values()];
    const filtered = targetNodeId ? all.filter((p) => p.target_node_id === targetNodeId) : all;
    return filtered
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map((p) => structuredClone(p));
  }

  /**
   * Local owner approval gate for a queued cross-machine handoff proposal.
   * ONLY the target workstation's `owner_identity_ref` can approve or reject.
   */
  decideProposalLocally(
    lobbyId: string,
    targetNodeId: string,
    proposalId: string,
    actorIdentityRef: string,
    input: {
      decision: 'approve' | 'reject';
      notes?: string;
      verifierVerdict?: VerificationVerdict;
    },
  ):
    | { ok: true; proposal: WorkstationBridgeProposal }
    | { ok: false; status: number; code: string; error: string } {
    const proposal = this.getProposalMap(lobbyId).get(proposalId);
    if (!proposal || proposal.target_node_id !== targetNodeId) {
      return { ok: false, status: 404, code: 'PROPOSAL_NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
    }

    if (proposal.target_owner_ref !== actorIdentityRef) {
      return {
        ok: false,
        status: 403,
        code: 'NOT_WORKSTATION_OWNER',
        error: 'Only the target workstation owner may locally approve or reject remote proposals.',
      };
    }

    if (input.decision === 'approve' && proposal.require_verifier) {
      if (!input.verifierVerdict || !input.verifierVerdict.passed) {
        return {
          ok: false,
          status: 409,
          code: 'VERIFICATION_REQUIRED',
          error: 'A passing TaskVerifierContract VerificationVerdict is required before committing this handoff.',
        };
      }
    }

    const nowIso = new Date().toISOString();
    proposal.status = input.decision === 'approve' ? 'locally_approved' : 'locally_rejected';
    proposal.local_approved_by = actorIdentityRef;
    proposal.local_approved_at = nowIso;
    proposal.updated_at = nowIso;
    if (input.notes?.trim()) proposal.local_decision_notes = input.notes.trim();
    if (input.verifierVerdict) proposal.verifier_verdict = structuredClone(input.verifierVerdict);

    this.notifyProposal(proposal);
    return { ok: true, proposal: structuredClone(proposal) };
  }

  /**
   * The target workstation owner reports the outcome of an APPROVED proposal after running it
   * locally (`completed` or `failed`, with a secret-free summary). Only the owner may report, only
   * once, and only for a locally approved proposal.
   */
  completeProposalLocally(
    lobbyId: string,
    targetNodeId: string,
    proposalId: string,
    actorIdentityRef: string,
    input: { outcome: 'completed' | 'failed'; result?: string; notes?: string },
  ):
    | { ok: true; proposal: WorkstationBridgeProposal }
    | { ok: false; status: number; code: string; error: string } {
    const proposal = this.getProposalMap(lobbyId).get(proposalId);
    if (!proposal || proposal.target_node_id !== targetNodeId) {
      return { ok: false, status: 404, code: 'PROPOSAL_NOT_FOUND', error: `Proposal "${proposalId}" not found.` };
    }
    if (proposal.target_owner_ref !== actorIdentityRef) {
      return { ok: false, status: 403, code: 'NOT_WORKSTATION_OWNER', error: 'Only the target workstation owner may report a proposal outcome.' };
    }
    if (input.outcome !== 'completed' && input.outcome !== 'failed') {
      return { ok: false, status: 400, code: 'INVALID_OUTCOME', error: "outcome must be 'completed' or 'failed'." };
    }
    if (proposal.status !== 'locally_approved') {
      return {
        ok: false,
        status: 409,
        code: 'PROPOSAL_NOT_APPROVED',
        error: `Only a locally approved proposal can report an outcome (status: ${proposal.status}).`,
      };
    }
    const secretHit = scanBridgePayloadForSecrets({ result: input.result ?? '', notes: input.notes ?? '' }, 'bridge_outcome');
    if (secretHit) {
      return { ok: false, status: 400, code: 'SECRET_MATERIAL_FORBIDDEN', error: `Zero-secret isolation violation: ${secretHit}` };
    }
    const result = typeof input.result === 'string' ? input.result.trim() : '';
    if (Buffer.byteLength(result, 'utf8') > BRIDGE_RESULT_SUMMARY_MAX) {
      return { ok: false, status: 413, code: 'RESULT_TOO_LARGE', error: `result must be at most ${BRIDGE_RESULT_SUMMARY_MAX} bytes.` };
    }
    const nowIso = new Date().toISOString();
    proposal.status = input.outcome;
    proposal.completed_at = nowIso;
    proposal.updated_at = nowIso;
    if (result) proposal.result_summary = result;
    if (input.notes?.trim()) proposal.local_decision_notes = input.notes.trim().slice(0, 2000);
    this.notifyProposal(proposal);
    return { ok: true, proposal: structuredClone(proposal) };
  }

  /** Convert bridge proposals into secret-free audit traces for `.agent-os-audit.json`. */
  exportBridgeHandoffTraces(lobbyId: string): GovernanceBridgeHandoffTrace[] {
    return this.listProposals(lobbyId).map((p) => ({
      proposalId: p.proposal_id,
      lobbyId: p.lobby_id,
      fromIdentityRef: p.from_identity_ref,
      targetNodeId: p.target_node_id,
      targetOwnerRef: p.target_owner_ref,
      roomId: p.room_id,
      title: p.title,
      status: p.status,
      ...(p.local_approved_by ? { localApprovedBy: p.local_approved_by } : {}),
      ...(p.local_approved_at ? { localApprovedAt: p.local_approved_at } : {}),
      ...(p.verifier_verdict ? { verifierPassed: p.verifier_verdict.passed } : {}),
      createdAt: p.created_at,
    }));
  }

  // ── Distributed Team File Leases ──

  acquireFileLease(
    lobbyId: string,
    agentOrOwnerId: string,
    taskId: string,
    scopes: string[],
    ttlMs?: number,
  ): AcquireLeaseResult {
    return this.getLeaseManager(lobbyId).acquire(agentOrOwnerId, taskId, scopes, ttlMs);
  }

  releaseFileLease(lobbyId: string, leaseId: string): boolean {
    return this.getLeaseManager(lobbyId).release(leaseId);
  }

  listFileLeases(lobbyId: string): FileScopeLease[] {
    return this.getLeaseManager(lobbyId).listActive();
  }

  // ── Shared Team Goal Blackboards ──

  createBlackboard(
    lobbyId: string,
    input: {
      goalId?: string;
      title: string;
      actor: string;
      planSteps?: string[];
      contracts?: GoalContractItem[];
      constraints?: string[];
      openQuestions?: string[];
      decisions?: string[];
    },
  ): GoalBlackboard {
    return this.getBlackboardStore(lobbyId).create(input);
  }

  listBlackboards(lobbyId: string): GoalBlackboard[] {
    return this.getBlackboardStore(lobbyId).list();
  }

  updateBlackboard(
    lobbyId: string,
    goalId: string,
    opts: { expectedRevision: number; actor: string; patch: BlackboardUpdatePatch },
  ): BlackboardUpdateResult {
    return this.getBlackboardStore(lobbyId).update(goalId, opts);
  }
}
