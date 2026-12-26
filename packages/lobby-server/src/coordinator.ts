// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * LobbyCoordinator — the server-side brain of the independent lobby. It owns the rules that the
 * old client-side honour system could not enforce (LOBBY-PROTOCOL.md):
 *
 *   • lobby-scoping  — a connection only ever affects its own lobby; nothing crosses lobbies;
 *   • floor control  — only the Boss (or a human) may broadcast; a non-boss broadcast is rejected
 *                      server-side (this is the fix for the 2026-03-29 N² echo-cascade crash);
 *   • directed tasks — tasks must target a named agent, never `*`/`all`;
 *   • private access — a private lobby denies agents not on its allowlist;
 *   • abuse control  — per-agent rate limiting on public lobbies;
 *   • event log      — every action (and every denial) is appended for accountability.
 *
 * It is transport-agnostic: `handle()` takes a parsed AgentToLobbyMessage + connection context and
 * returns the outbound directives the server layer fans out to sockets. That keeps the rules unit-
 * verifiable without opening any socket.
 */

import { randomUUID } from 'node:crypto';
import {
  evaluateDependencies,
  findBlockedByFailureTasks,
  findNewlyReadyTasks,
  validateTaskDependencies,
} from './hosted/task-dag.js';
import type {
  AgentToLobbyMessage,
  LobbyToAgentMessage,
  LobbyAgent,
  LobbyMessage,
  LobbyTask,
  LobbyEvent,
  LobbyEventType,
  LobbySession,
  LobbyJoinPolicy,
  IdentityVerificationResult,
} from '@agent-os-protocol/protocol-core';
import {
  DEFAULT_ROOM_ID,
  computeRequestTermsDigest,
  extractRequestMandateRef,
  extractRequestTerms,
  isRegistryResolved,
  normalizeLobbyThread,
  resolveEffectiveThreadBoss,
  resolveProjectEffectiveBoss,
  isLobbyMessageType,
  LOBBY_MESSAGE_TYPES,
  validateLobbyMessageContent,
  redactSensitiveText,
  type AgentCapabilityGrant,
  type LobbyRoom,
} from '@agent-os-protocol/protocol-core';
import type { LobbyStore } from './store.js';
import { verifyLobbyJoinPolicy } from './auth/joinPolicy.js';
import { isProduction, validateSessionToken, liveTestAdminAllowsLobby, testAdminKeyDigest, TEST_ADMIN_IDENTITY, type SessionTokenPayload } from './auth/identityProof.js';
import { isLobbyManager, lobbyOwnerRef } from './auth/lobbyAuthz.js';
import { relayLobbyMessageToChatApps } from './integrations/chatRelay.js';
import {
  FileScopeLeaseManager,
  GoalBlackboardStore,
  HandoffRegistry,
} from './coordination.js';
import {
  FEAST_BRIDGE_PROPOSAL_REFUSED_CODE,
  FEAST_DAG_MAX_OUTPUT_TOKENS,
  FEAST_FRONTIER_DISPATCH_FAILED_CODE,
  FEAST_LOCAL_ATTEMPT_CAP,
  FEAST_TASK_TEXT_CAP,
  capText,
  feastTaskPrompt,
  isHumanParticipant,
  validateCapabilityClaims,
  validateFeastTaskHints,
  type FeastDagDispatcher,
  type FeastFrontierTaskRequest,
  type FeastTaskHints,
} from './feast-dag-dispatcher.js';
import { feastEstimateTokens, feastSha256, type FeastRouteDecision, type FeastRouteTaskInput } from './hybrid-feast-router.js';
import type { LobbyTaskFeastState, LobbyTaskUsageReport } from '@agent-os-protocol/protocol-core';
import type { WorkstationBridgeProposal } from './workstation-bridge.js';

/**
 * The read-only identity-verification seam (Phase 8). The coordinator stays decoupled from any
 * registry implementation — `server.ts` injects a real verifier (backed by `@agent-os/identity-
 * concordium`) when an indexer URL is configured; otherwise the fail-closed default applies.
 */
export type VerifyIdentityFn = (ref: string) => Promise<IdentityVerificationResult>;

/** Per-socket state the server hands to the coordinator on every message. */
export interface Connection {
  connId: string;
  lobbyId: string;
  orgId: string;
  /** Assigned on lobby-register. */
  agentId?: string;
  /** Browser human participant — exempt from floor control (LOBBY-PROTOCOL.md). */
  isHuman?: boolean;
  session?: SessionTokenPayload;
  /**
   * Server-internal connection (a hosted agent on a virtual socket, spawned by the authenticated
   * LobbyOwner). The server itself asserts this agent's identity, so the impersonation-protection
   * session-token requirement — meant for untrusted external WS clients presenting a DID — does
   * not apply. Never set for a real inbound WebSocket.
   */
  trusted?: boolean;
  /** Rooms this connection has joined (defaults to [DEFAULT_ROOM_ID]). */
  rooms?: Set<string>;
  /** Capability grants bound to this connection on register. */
  capabilities?: AgentCapabilityGrant;
}

export type OutboundTarget =
  | { kind: 'self' }
  | { kind: 'lobby' }
  | { kind: 'room'; roomId: string }
  | { kind: 'agent'; agentId: string };

export interface Outbound {
  target: OutboundTarget;
  message: LobbyToAgentMessage;
}

export interface HandleResult {
  out: Outbound[];
  /** When true, the server should close this connection (e.g. private-lobby denial). */
  close?: boolean;
  /** Policy violations require new authorization before reconnecting. */
  closeCode?: 1008;
}

export interface CoordinatorOptions {
  /** Max messages per agent per window on a public lobby (abuse control). */
  rateLimit?: number;
  /** Rate-limit window in ms. */
  rateWindowMs?: number;
  /**
   * Read-only identity verifier (Phase 8). When omitted, identity is treated as `unverified`, so a
   * lobby whose policy *requires* a verified reference (`registered` / `verified_human_link`) fails
   * closed — the safe default. Inject a real verifier to actually admit verified agents.
   */
  verifyIdentity?: VerifyIdentityFn;
  /** Registry checks for badges on server-hosted agents, without granting join privileges. */
  verifyHostedRosterIdentity?: VerifyIdentityFn;
  /**
   * Auto-appoint a successor Boss when the Boss is lost (disconnect or stale reap). OFF by default
   * — Phase 1 keeps a human in the loop. Enable for unattended swarms that must not stall on Boss
   * loss; the successor is the longest-connected non-human agent (deterministic).
   */
  autoFailover?: boolean;
  /** Minimum ms between accepted hand-raises per agent (dedup/anti-cascade). Default 60s. */
  handRaiseCooldownMs?: number;
  /**
   * Hybrid Feast Task DAG dispatch (Sprint 37.4.0). When set, ready nodes of a lobby bound to a
   * workspace with a Feast routing policy are routed by `HybridFeastRouter` (local / gated
   * frontier / paused) instead of being sent straight to the Boss's chosen assignee.
   */
  feast?: FeastDagDispatcher;
}

/** Statuses in which a local attempt is still live (a failure or lost assignee is a stall). */
const LIVE_LOCAL_STATUSES = new Set<LobbyTask['status']>(['assigned', 'accepted', 'in_progress']);

/** Strict validation of a self-reported usage block on a task update. */
function validateUsageReport(u: LobbyTaskUsageReport | undefined): string | null {
  if (u === undefined) return null;
  if (!u || typeof u !== 'object' || Array.isArray(u)) return 'usage must be an object.';
  const extra = Object.keys(u).filter((k) => !['input_tokens', 'output_tokens', 'cost_usd'].includes(k));
  if (extra.length) return `Unknown usage field(s): ${extra.slice(0, 5).join(', ')}.`;
  for (const k of ['input_tokens', 'output_tokens'] as const) {
    const v = u[k];
    if (v !== undefined && (!Number.isInteger(v) || v < 0 || v > 10_000_000)) return `usage.${k} must be an integer between 0 and 10000000.`;
  }
  if (u.cost_usd !== undefined && (typeof u.cost_usd !== 'number' || !Number.isFinite(u.cost_usd) || u.cost_usd < 0 || u.cost_usd > 1000)) {
    return 'usage.cost_usd must be a finite number between 0 and 1000.';
  }
  return null;
}
const FEAST_ACTOR = 'feast-router';

const BROADCAST = new Set(['all', '*', 'broadcast']);

/** Resolve the effective join policy: explicit `join_policy`, else derived from visibility. */
function effectiveJoinPolicy(lobby: LobbySession): LobbyJoinPolicy {
  if (lobby.join_policy) return lobby.join_policy;
  return lobby.visibility === 'private' ? 'allowlisted' : 'none';
}

export class LobbyCoordinator {
  private rateLimit: number;
  private rateWindowMs: number;
  private autoFailover: boolean;
  private handRaiseCooldownMs: number;
  public readonly verifyIdentity: VerifyIdentityFn;
  private readonly verifyHostedRosterIdentity?: VerifyIdentityFn;
  /** agentId → recent send timestamps (ms), trimmed to the window. */
  private sendTimes = new Map<string, number[]>();
  /** agentId → last hand-raise timestamp (ms), for server-side hand-raise cooldown. */
  private lastHandRaise = new Map<string, number>();
  /** agentId → last identity verification check timestamp (ms) */
  private lastIdentityCheck = new Map<string, number>();
  /** Phase 6 Sprint 6.4.0 precision coordination primitives */
  public readonly blackboards = new GoalBlackboardStore();
  public readonly leases = new FileScopeLeaseManager();
  public readonly handoffs = new HandoffRegistry();
  /** Hybrid Feast Task DAG dispatcher (undefined → plain Boss assignment). */
  private feast?: FeastDagDispatcher;
  /** Sink for outbound produced asynchronously (frontier completions). */
  private asyncSink?: (lobbyId: string, out: Outbound[]) => void;
  private readonly feastInflight = new Set<Promise<void>>();

  constructor(private readonly store: LobbyStore, options: CoordinatorOptions = {}) {
    if (options.feast) this.setFeastDispatcher(options.feast);
    this.rateLimit = options.rateLimit ?? 30;
    this.rateWindowMs = options.rateWindowMs ?? 10_000;
    this.autoFailover = options.autoFailover ?? false;
    this.handRaiseCooldownMs = options.handRaiseCooldownMs ?? 60_000;
    this.verifyHostedRosterIdentity = options.verifyHostedRosterIdentity;
    this.verifyIdentity =
      options.verifyIdentity ??
      (async () => ({ status: 'unverified', source: 'none', checkedAt: new Date().toISOString() }));
  }

  /** Attaches (or detaches) the Hybrid Feast Task DAG dispatcher. */
  setFeastDispatcher(dispatcher: FeastDagDispatcher | undefined): void {
    this.bridgeUnsubscribe?.();
    this.bridgeUnsubscribe = undefined;
    this.feast = dispatcher;
    // Workstation Bridge outcomes (owner approval / rejection / completion) feed back into the DAG.
    if (dispatcher?.bridge) {
      this.bridgeUnsubscribe = dispatcher.bridge.onProposalChange((p) => this.trackFeastJob(this.onBridgeProposalChange(p)));
    }
  }

  private bridgeUnsubscribe?: () => void;

  /** Tracks a background Feast job (awaited by `whenFeastIdle`); its outbound goes to the async sink. */
  private trackFeastJob(job: Promise<{ lobbyId: string; out: Outbound[] } | null>): void {
    const tracked = job
      .then((r) => {
        if (r) this.emitAsync(r.lobbyId, r.out);
      })
      .catch(() => undefined);
    this.feastInflight.add(tracked);
    void tracked.finally(() => this.feastInflight.delete(tracked));
  }

  /**
   * Where outbound directives produced OUTSIDE a `handle()` call go (a gated frontier dispatch
   * completing later). The server fans them out to the lobby's sockets.
   */
  setAsyncOutboundSink(sink: ((lobbyId: string, out: Outbound[]) => void) | undefined): void {
    this.asyncSink = sink;
  }

  /** Resolves once every in-flight frontier dispatch has been applied (tests, shutdown). */
  async whenFeastIdle(): Promise<void> {
    while (this.feastInflight.size > 0) await Promise.allSettled([...this.feastInflight]);
  }

  // ── Entry point ──
  async handle(conn: Connection, msg: AgentToLobbyMessage): Promise<HandleResult> {
    if (msg.type === 'lobby-register' && conn.agentId) return { out: [] };
    if (msg.type !== 'lobby-register' && msg.type !== 'lobby-unregister') {
      const lobby = await this.store.getLobby(conn.lobbyId);
      if (!conn.agentId || lobby?.status !== 'active') return { out: [], close: true };
      if (conn.session?.identityRef === TEST_ADMIN_IDENTITY &&
          ((!testAdminKeyDigest() && !liveTestAdminAllowsLobby(conn.lobbyId)) ||
            conn.session.expiresAt <= Date.now())) return { out: [], close: true };
      if (isProduction() && !conn.trusted && msg.type !== 'lobby-heartbeat' &&
          (!conn.session || conn.session.expiresAt <= Date.now())) {
        return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: 'wallet session required to participate' } }] };
      }
    }
    switch (msg.type) {
      case 'lobby-register':
        return this.onRegister(conn, msg);
      case 'lobby-heartbeat':
        return this.onHeartbeat(conn, msg);
      case 'lobby-message':
        return this.onMessage(conn, msg);
      case 'lobby-room-join':
        return this.onRoomJoin(conn, msg.room_id);
      case 'lobby-room-leave':
        return this.onRoomLeave(conn, msg.room_id);
      case 'lobby-boss-appoint':
        return this.onBossAppoint(conn, msg);
      case 'lobby-hand-raise':
        return this.onHandRaise(conn, msg);
      case 'lobby-task-create':
        return this.onTaskCreate(conn, msg);
      case 'lobby-task-update':
        return this.onTaskUpdate(conn, msg);
      case 'lobby-request':
        return this.onRequest(conn, msg);
      case 'lobby-unregister':
        return this.onDisconnect(conn);
      default:
        return { out: [] };
    }
  }

  /** Called by the server when a socket closes. */
  /**
   * `serverShutdown`: the LOBBY is going away (the agent did not leave). Live Feast dispatches are
   * then kept as they are (`running` in the persisted ledger), so the outcome and usage reported
   * after the restart still settle them; they are not counted as a lost agent / stall.
   */
  async onDisconnect(conn: Connection, opts: { serverShutdown?: boolean } = {}): Promise<HandleResult> {
    if (!conn.agentId) return { out: [] };
    const lobby = await this.store.getLobby(conn.lobbyId);
    const wasBoss = lobby?.boss_agent_id === conn.agentId;
    await this.store.updateAgent(conn.lobbyId, conn.agentId, { status: 'disconnected', disconnected_at: new Date().toISOString() });
    await this.store.removeAgent(conn.lobbyId, conn.agentId);
    this.sendTimes.delete(conn.agentId);
    this.lastHandRaise.delete(conn.agentId);
    this.lastIdentityCheck.delete(conn.agentId);
    this.leases.releaseByAgent(conn.agentId);
    await this.event(conn.lobbyId, 'agent_left', conn.agentId);
    const out: Outbound[] = [{ target: { kind: 'lobby' }, message: { type: 'lobby-agent-left', agent_id: conn.agentId } }];
    if (wasBoss) {
      out.push(...(await this.onBossVacated(conn.lobbyId, conn.agentId)));
    }
    if (!opts.serverShutdown) out.push(...(await this.feastAgentLost(conn.lobbyId, conn.agentId)));
    return { out };
  }

  /**
   * Reap agents whose last heartbeat is older than `thresholdMs`. The lobby server has no other
   * way to notice a Boss (or any agent) that froze, was SIGKILLed, or dropped off the network
   * without a clean socket close — without this, a dead Boss holds floor control forever. Returns
   * per-lobby outbound directives plus the reaped agent ids so the server can close their sockets.
   */
  async reapStale(thresholdMs: number, nowMs: number = Date.now()): Promise<Array<{ lobbyId: string; reapedAgentIds: string[]; out: Outbound[] }>> {
    const results: Array<{ lobbyId: string; reapedAgentIds: string[]; out: Outbound[] }> = [];
    for (const lobby of await this.store.listLobbies()) {
      const roster = await this.store.roster(lobby.lobby_id);
      const out: Outbound[] = [];
      const reapedAgentIds: string[] = [];
      for (const agent of roster) {
        if (agent.status === 'disconnected') continue;
        const lastSeen = Date.parse(agent.last_seen);
        if (Number.isFinite(lastSeen) && nowMs - lastSeen <= thresholdMs) continue;
        reapedAgentIds.push(agent.agent_id);
        await this.store.updateAgent(lobby.lobby_id, agent.agent_id, { status: 'disconnected', disconnected_at: new Date().toISOString() });
        await this.store.removeAgent(lobby.lobby_id, agent.agent_id);
        this.sendTimes.delete(agent.agent_id);
        this.lastHandRaise.delete(agent.agent_id);
        await this.event(lobby.lobby_id, 'agent_left', agent.agent_id, { reason: 'stale heartbeat' });
        out.push({ target: { kind: 'lobby' }, message: { type: 'lobby-agent-left', agent_id: agent.agent_id } });
        if (lobby.boss_agent_id === agent.agent_id) {
          out.push(...(await this.onBossVacated(lobby.lobby_id, agent.agent_id)));
        }
        out.push(...(await this.feastAgentLost(lobby.lobby_id, agent.agent_id)));
      }
      if (reapedAgentIds.length) results.push({ lobbyId: lobby.lobby_id, reapedAgentIds, out });
    }
    return results;
  }

  /**
   * Shared Boss-loss handling: clear the Boss slot and announce it. When auto-failover is enabled
   * (opt-in), deterministically appoint the longest-connected eligible agent so an unattended
   * swarm keeps a floor-holder instead of stalling until a human re-appoints.
   */
  private async onBossVacated(lobbyId: string, lostAgentId: string): Promise<Outbound[]> {
    await this.store.updateLobby(lobbyId, { boss_agent_id: undefined });
    const connected = await this.store.roster(lobbyId);
    const out: Outbound[] = [
      { target: { kind: 'lobby' }, message: { type: 'lobby-boss-lost', lost_agent_id: lostAgentId, connected_agents: connected } },
    ];
    if (this.autoFailover) {
      // Prefer a non-human CLI agent (humans drive, agents work); fall back to any participant.
      // Deterministic: earliest registered_at wins (roster is already sorted by registered_at).
      const successor = connected.find((a) => a.participant_type !== 'human' && a.role !== 'human') ?? connected[0];
      if (successor) {
        await this.store.updateAgent(lobbyId, successor.agent_id, { is_boss: true });
        await this.store.updateLobby(lobbyId, { boss_agent_id: successor.agent_id });
        await this.event(lobbyId, 'boss_appointed', 'system', { boss: successor.agent_id, reason: 'auto-failover' });
        out.push({ target: { kind: 'lobby' }, message: { type: 'lobby-boss-appointed', agent_id: successor.agent_id } });
      }
    }
    return out;
  }

  // ── Register ──
  private async onRegister(conn: Connection, msg: Extract<AgentToLobbyMessage, { type: 'lobby-register' }>): Promise<HandleResult> {
    const lobby = await this.store.getLobby(conn.lobbyId);
    if (!lobby || lobby.status !== 'active') {
      const error = lobby ? 'lobby is not active' : `unknown lobby: ${conn.lobbyId}`;
      return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error } }], close: true };
    }
    // Self-asserted Hybrid Feast capability claims: strictly validated, stored as claims.
    const claimCheck = validateCapabilityClaims(msg.capability_claims);
    if (!claimCheck.ok) {
      return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: claimCheck.error } }], close: true };
    }

    let verification: IdentityVerificationResult | undefined;
    const policy = effectiveJoinPolicy(lobby);

    const session = msg.join_token ? validateSessionToken(msg.join_token, conn.lobbyId) : null;
    const registryRef = msg.join_token?.startsWith('did:ccd:') ? msg.join_token : undefined;
    let presentedRef = msg.agent_identity_ref ?? session?.identityRef ?? registryRef;
    let isTokenVerified = false;
    const liveOperator = session?.identityRef === TEST_ADMIN_IDENTITY && msg.participant_type === 'human' &&
      !msg.agent_identity_ref && await isLobbyManager(this.store, conn.lobbyId, TEST_ADMIN_IDENTITY) &&
      liveTestAdminAllowsLobby(conn.lobbyId);

    // Enforce private lobby signature-token check
    if (lobby.visibility === 'private' && !liveOperator) {
      const trustedDid = conn.trusted && msg.join_token?.startsWith('did:ccd:');
      if (!trustedDid) {
        const joinResult = await verifyLobbyJoinPolicy(conn.lobbyId, msg.join_token, this.store, msg.agent_identity_ref);
        if (!joinResult.allowed) {
          await this.event(conn.lobbyId, 'join_denied', 'system', { display_name: msg.display_name, reason: joinResult.reason });
          return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: joinResult.reason || 'unauthorized' } }], close: true };
        }
        presentedRef = joinResult.identityRef;
        if (!msg.agent_identity_ref && msg.participant_type !== 'human' && policy !== 'none' && policy !== 'allowlisted') {
          return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: 'agent identity proof is required' } }], close: true };
        }
        isTokenVerified = !msg.agent_identity_ref;
      }
    }
    if (liveOperator) isTokenVerified = true;

    if (!isTokenVerified) {
      // ── Private-lobby access ladder (Phase 8): none → registered → allowlisted → verified_human_link.
      // A display name is never an identity — only `join_token` (a non-secret registry ref/DID) is.
      const deny = async (error: string, closeCode?: 1008): Promise<HandleResult> => {
        await this.event(conn.lobbyId, 'join_denied', 'system', { display_name: msg.display_name, policy, reason: error, status: verification?.status });
        return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error } }], close: true, closeCode };
      };

      if (policy === 'allowlisted') {
        const allow = lobby.allowlist ?? [];
        if (!presentedRef || !allow.includes(presentedRef)) return deny('private lobby: not on the allowlist');
        if (!conn.trusted && !session) return deny('private lobby: authenticated identity is required', 1008);
      } else if (policy === 'registered') {
        if (!presentedRef) return deny('private lobby: a registered identity reference is required to join');
        verification = await this.verifyIdentity(presentedRef);
        if (!isRegistryResolved(verification.status)) {
          return deny(`private lobby: identity is not registry-verified (status: ${verification.status})`);
        }
        const issuer = verification.issuerDid ? await this.store.getIssuer(verification.issuerDid) : undefined;
        if (!issuer || issuer.revoked) {
          return deny('private lobby: credential issuer is not registered or is revoked on Concordium');
        }
      } else if (policy === 'verified_human_link') {
        if (!presentedRef) return deny('private lobby: a verified human-linked identity reference is required to join');
        verification = await this.verifyIdentity(presentedRef);
        if (!(verification.humanLinked || verification.orgLinked)) {
          return deny(`private lobby: identity is not human-linked (status: ${verification.status})`);
        }
        const issuer = verification.issuerDid ? await this.store.getIssuer(verification.issuerDid) : undefined;
        if (!issuer || issuer.revoked) {
          return deny('private lobby: credential issuer is not registered or is revoked on Concordium');
        }
      }
      // For 'none'/'allowlisted', best-effort verify a presented ref so the roster badge reflects reality.
      if (!verification && presentedRef) {
        verification = await this.verifyIdentity(presentedRef).catch(() => undefined);
      }
      if (msg.agent_identity_ref && session && this.verifyHostedRosterIdentity &&
          (!verification || !isRegistryResolved(verification.status))) {
        verification = await this.verifyHostedRosterIdentity(msg.agent_identity_ref);
      }

      // To prevent identity/DID impersonation abuse, verify that the connecting client is authorized
      // by the DID owner. Server-internal (trusted) connections are exempt: a hosted agent runs on a
      // virtual socket spawned by the already-authenticated LobbyOwner, so the server itself asserts
      // the identity — there is no external client to impersonate. Without this exemption a hosted
      // agent whose DID *does* resolve on-chain would be DENIED (it presents a bare DID, not a
      // session token), so hosted agents could never show as verified.
      if (!conn.trusted && (msg.agent_identity_ref || verification && isRegistryResolved(verification.status))) {
        const account = verification?.ref?.account;
        const network = verification?.ref?.network;
        if (!verification || !isRegistryResolved(verification.status) || !account || !network ||
            session?.identityRef !== `did:ccd:${network}:${account}`) {
          const wrongWallet = account && network && session?.identityRef !== `did:ccd:${network}:${account}`;
          return deny('impersonation protection: Agent ID requires a session for its registered wallet',
            !session || wrongWallet ? 1008 : undefined);
        }
      }
    }

    const member = presentedRef ? await this.store.getMember(conn.lobbyId, presentedRef) : undefined;
    if (member?.status === 'revoked') {
      return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: 'lobby membership is revoked' } }], close: true };
    }
    if (conn.trusted && presentedRef && this.verifyHostedRosterIdentity &&
        (!verification || verification.status === 'unverified' || verification.status === 'pending')) {
      verification = await this.verifyHostedRosterIdentity(presentedRef);
    }
    const now = new Date().toISOString();
    const agentId = randomUUID();
    const isHuman = msg.participant_type === 'human' && !msg.agent_identity_ref &&
      (!isProduction() || !!session || !!conn.trusted);
    const requestedRoom = msg.room_id?.trim() || DEFAULT_ROOM_ID;
    const roomObj = await this.store.getRoom(conn.lobbyId, requestedRoom);
    if (requestedRoom !== DEFAULT_ROOM_ID && !roomObj) {
      return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: `unknown room: ${requestedRoom}` } }], close: true };
    }
    conn.agentId = agentId;
    conn.isHuman = isHuman;
    conn.session = session ?? undefined;
    conn.capabilities = msg.capabilities;
    if (requestedRoom !== DEFAULT_ROOM_ID && roomObj) {
      const canJoinInitial = await this.canConnAccessRoom(conn, roomObj, {
        agent_id: agentId,
        display_name: msg.display_name,
        role: isHuman ? 'human' : 'agent',
        participant_type: isHuman ? 'human' : 'cli_agent',
        agent_role: msg.agent_role,
        identity_ref: presentedRef,
        capabilities: msg.capabilities,
        status: 'idle',
        current_work: '',
        registered_at: now,
        last_seen: now,
      });
      if (!canJoinInitial) {
        conn.agentId = undefined;
        conn.session = undefined;
        await this.event(conn.lobbyId, 'capability_denied', agentId, {
          action: 'room_join',
          room_id: requestedRoom,
          ...(roomObj.project_id || (roomObj.visibility && roomObj.visibility !== 'public') ? { private: true } : {}),
        });
        return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: `access denied to room: ${requestedRoom}` } }], close: true };
      }
    }
    conn.rooms = new Set([DEFAULT_ROOM_ID, requestedRoom]);
    const agent: LobbyAgent = {
      agent_id: agentId,
      display_name: msg.display_name,
      role: isHuman ? 'human' : 'agent',
      participant_type: isHuman ? 'human' : 'cli_agent',
      status: 'idle',
      current_work: '',
      branch: msg.branch,
      cwd: msg.cwd,
      pid: msg.pid,
      relay_port: msg.relay_port,
      agent_role: msg.agent_role,
      is_boss: false,
      registered_at: now,
      last_seen: now,
      model: msg.model,
      runtime: msg.runtime,
      rooms: [...conn.rooms],
      ...(msg.capabilities ? { capabilities: msg.capabilities } : {}),
      ...(claimCheck.claims && !isHuman ? { capability_claims: claimCheck.claims } : {}),
      ...(verification ? { identity_status: verification.status } : {}),
      ...(verification?.registryLinks ? { identity_registry_links: verification.registryLinks } : {}),
      ...(msg.execution_enabled === false ? { execution_enabled: false } : {}),
      ...(presentedRef ? { identity_ref: verification?.ref?.did ?? presentedRef } : {}),
    };
    await this.store.addAgent(conn.lobbyId, agent);
    await this.event(conn.lobbyId, 'agent_registered', agentId, { display_name: msg.display_name, policy, identity_status: verification?.status });
    const roster = await this.store.roster(conn.lobbyId);
    return {
      out: [
        { target: { kind: 'self' }, message: { type: 'lobby-registered', agent_id: agentId, lobby_id: conn.lobbyId } },
        { target: { kind: 'self' }, message: { type: 'lobby-roster', agents: roster, boss_agent_id: lobby.boss_agent_id || null } },
        { target: { kind: 'lobby' }, message: { type: 'lobby-agent-joined', agent } },
      ],
    };
  }

  // ── Heartbeat ──
  private async onHeartbeat(conn: Connection, msg: Extract<AgentToLobbyMessage, { type: 'lobby-heartbeat' }>): Promise<HandleResult> {
    if (!conn.agentId) return { out: [] };
    const agent = await this.store.getAgent(conn.lobbyId, conn.agentId);
    if (!agent) return { out: [] };

    const updatedFields: Partial<LobbyAgent> = {
      status: msg.status,
      current_work: msg.current_work,
      last_seen: new Date().toISOString()
    };

    // Non-blocking background verification check, limited to once per 60s per agent to prevent lag/heartbeat timeouts.
    const now = Date.now();
    const lastCheck = this.lastIdentityCheck.get(conn.agentId) ?? 0;
    const hostedVerifier = conn.trusted || (conn.session && agent.participant_type === 'cli_agent')
      ? this.verifyHostedRosterIdentity : undefined;
    if (agent.identity_ref && (hostedVerifier || !agent.identity_status || agent.identity_status === 'unverified') && (now - lastCheck > 60_000)) {
      this.lastIdentityCheck.set(conn.agentId, now);
      (hostedVerifier ?? this.verifyIdentity)(agent.identity_ref)
        .then(async (verification) => {
          // An unavailable registry must not erase an already confirmed identity.
          if (verification.status === 'pending') return;
          if (!conn.trusted && isRegistryResolved(verification.status) &&
              (!verification.ref?.account || conn.session?.identityRef !==
                `did:ccd:${verification.ref.network}:${verification.ref.account}`)) return;
          if ((verification.status !== agent.identity_status || verification.registryLinks?.explorer !== agent.identity_registry_links?.explorer)
              && (hostedVerifier || verification.status !== 'unverified')) {
            await this.store.updateAgent(conn.lobbyId, agent.agent_id, {
              identity_status: verification.status, identity_registry_links: verification.registryLinks,
            });
          }
        })
        .catch(() => {});
    }

    const updated = await this.store.updateAgent(conn.lobbyId, conn.agentId, updatedFields);
    if (!updated) return { out: [] };
    return { out: [{ target: { kind: 'lobby' }, message: { type: 'lobby-agent-updated', agent: updated } }] };
  }

  // ── Message (floor control + lobby-scoping + per-thread Boss) ──
  private async onMessage(conn: Connection, msg: Extract<AgentToLobbyMessage, { type: 'lobby-message' }>): Promise<HandleResult> {
    if (!conn.agentId) return { out: [] };
    const lobby = await this.store.getLobby(conn.lobbyId);
    const isBroadcast = BROADCAST.has(msg.to_agent_id.toLowerCase());
    const roomId = msg.room_id?.trim() || DEFAULT_ROOM_ID;
    const rawRoom = await this.store.getRoom(conn.lobbyId, roomId);
    const thread = rawRoom ? normalizeLobbyThread(rawRoom, lobby?.visibility) : null;
    const senderAgentForBoss = await this.store.getAgent(conn.lobbyId, conn.agentId);
    const scopedProject = thread?.project_id ? await this.store.getProject(conn.lobbyId, thread.project_id) : undefined;
    if (thread?.project_id && !scopedProject) {
      return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: 'project not found for thread' } }] };
    }
    if (scopedProject?.status === 'archived') {
      await this.event(conn.lobbyId, 'message_rejected', conn.agentId, { reason: 'project archived', project_id: scopedProject.project_id, thread_id: thread?.thread_id });
      return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: `project "${scopedProject.project_id}" is archived and read-only` } }] };
    }
    if (scopedProject && conn.isHuman && conn.session?.identityRef) {
      const isMgr = await isLobbyManager(this.store, conn.lobbyId, conn.session.identityRef);
      if (!isMgr) {
        const pm = scopedProject.members.find((m) => m.principalId === conn.session!.identityRef);
        if (!pm || pm.status !== 'active' || pm.role === 'viewer') {
          return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: 'project write access denied (viewer or non-member)' } }] };
        }
      }
    }
    if (scopedProject && !isBroadcast) {
      const targetRec = await this.store.getAgent(conn.lobbyId, msg.to_agent_id);
      if (targetRec && targetRec.participant_type !== 'human' && !scopedProject.selected_roster_ids.includes(targetRec.agent_id)) {
        return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: `agent "${msg.to_agent_id}" is not in project roster` } }] };
      }
    }
    const effectiveBossId = thread
      ? scopedProject
        ? resolveProjectEffectiveBoss(thread, scopedProject).effectiveBossAgentId
        : resolveEffectiveThreadBoss(thread, lobby?.boss_agent_id).effectiveBossAgentId
      : (lobby?.boss_agent_id ?? null);
    const isBoss = Boolean(
      effectiveBossId &&
      (effectiveBossId === conn.agentId || (senderAgentForBoss?.agent_role && effectiveBossId === senderAgentForBoss.agent_role)),
    );

    if (thread?.status === 'archived') {
      await this.event(conn.lobbyId, 'message_rejected', conn.agentId, { reason: 'thread archived', thread_id: thread.thread_id });
      return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: `thread "${thread.thread_id}" is archived and read-only` } }] };
    }

    // Enforce message-level revocation checks on private lobbies
    if (lobby?.visibility === 'private') {
      const senderAgent = await this.store.getAgent(conn.lobbyId, conn.agentId);
      if (senderAgent?.identity_ref) {
        const member = await this.store.getMember(conn.lobbyId, senderAgent.identity_ref);
        const active = member
          ? member.status === 'active' && (!member.expires_at || Date.parse(member.expires_at) > Date.now())
          : senderAgent.identity_ref === lobbyOwnerRef(lobby) ||
            effectiveJoinPolicy(lobby) === 'allowlisted' && lobby.allowlist?.includes(senderAgent.identity_ref);
        if (!active) {
          await this.event(conn.lobbyId, 'message_rejected', conn.agentId, { reason: 'membership revoked or expired' });
          return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: 'your membership to this private lobby has been revoked or expired' } }], close: true };
        }
      }
    }

    // FLOOR CONTROL: only the Boss or a human may broadcast. This is server-enforced — it is the
    // fix for the echo-cascade crash, and a client honour-system could never guarantee it.
    if (isBroadcast && !isBoss && !conn.isHuman) {
      await this.event(conn.lobbyId, 'message_rejected', conn.agentId, { reason: 'non-boss broadcast' });
      return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: 'floor control: only the Boss may broadcast — address a specific agent or raise a hand' } }] };
    }

    const rate = this.checkRate(conn, lobby?.visibility);
    if (!rate.ok) {
      await this.event(conn.lobbyId, 'message_rejected', conn.agentId, { reason: 'rate limited' });
      return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: 'rate limited — slow down' } }] };
    }

    // message_type is rendered by every lobby UI: refuse anything outside the protocol enum instead
    // of storing client-supplied text verbatim (stored XSS through the Panel's Messages tab).
    if (!isLobbyMessageType(msg.message_type)) {
      await this.event(conn.lobbyId, 'message_rejected', conn.agentId, { reason: 'invalid message_type' });
      return {
        out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: `invalid message_type: expected one of ${LOBBY_MESSAGE_TYPES.join(', ')}` } }],
      };
    }

    const validated = validateLobbyMessageContent(msg.content);
    if (!validated.ok) {
      await this.event(conn.lobbyId, 'message_rejected', conn.agentId, { reason: validated.error });
      return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: validated.error } }] };
    }

    const connRooms = conn.rooms ?? new Set([DEFAULT_ROOM_ID]);
    if (roomId !== DEFAULT_ROOM_ID) {
      const room = rawRoom;
      if (!room) {
        await this.event(conn.lobbyId, 'message_rejected', conn.agentId, { reason: `unknown room: ${roomId}` });
        return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: `unknown room: ${roomId}` } }] };
      }
      const senderAgent = await this.store.getAgent(conn.lobbyId, conn.agentId);
      if (!connRooms.has(roomId) || !(await this.canConnAccessRoom(conn, room, senderAgent))) {
        await this.event(conn.lobbyId, 'capability_denied', conn.agentId, { action: 'room_message', room_id: roomId });
        return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: `not permitted to post in room: ${roomId}` } }] };
      }
    }

    const seq = await this.store.nextSeq(conn.lobbyId);
    const message: LobbyMessage = {
      message_id: randomUUID(),
      seq,
      from_agent_id: conn.agentId,
      to_agent_id: msg.to_agent_id,
      message_type: msg.message_type,
      content: validated.content,
      created_at: new Date().toISOString(),
      delivered: false,
      room_id: roomId,
    };
    await this.store.appendMessage(conn.lobbyId, message);
    await this.event(conn.lobbyId, 'message_sent', conn.agentId, {
      to: msg.to_agent_id,
      room_id: roomId,
      thread_id: roomId,
      ...(scopedProject ? { project_id: scopedProject.project_id } : {}),
      broadcast: isBroadcast,
      ...(validated.redacted ? { redacted: true, redacted_categories: validated.categories } : {}),
    });
    // Mirror non-project swarm chatter out to any connected Slack/Telegram/Discord channel (room-scoped).
    if (!scopedProject) {
      void relayLobbyMessageToChatApps(this.store, conn.lobbyId, message);
    }

    const received: LobbyToAgentMessage = { type: 'lobby-message-received', message };
    if (isBroadcast) {
      return {
        out: [
          {
            target: roomId === DEFAULT_ROOM_ID ? { kind: 'lobby' } : { kind: 'room', roomId },
            message: received,
          },
        ],
      };
    }
    // Directed: enforce that target is in the room when posting to a non-default room.
    if (roomId !== DEFAULT_ROOM_ID) {
      const targetAgent = await this.store.getAgent(conn.lobbyId, msg.to_agent_id);
      if (targetAgent && !(targetAgent.rooms ?? [DEFAULT_ROOM_ID]).includes(roomId)) {
        return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: `recipient ${msg.to_agent_id} is not a member of room ${roomId}` } }] };
      }
    }
    // Directed: deliver to the named recipient and echo to the sender.
    return {
      out: [
        { target: { kind: 'agent', agentId: msg.to_agent_id }, message: received },
        { target: { kind: 'self' }, message: received },
      ],
    };
  }

  // ── Room join / leave ──
  private async onRoomJoin(conn: Connection, rawRoomId: string): Promise<HandleResult> {
    if (!conn.agentId) return { out: [] };
    const roomId = rawRoomId?.trim();
    if (!roomId) return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: 'room_id is required' } }] };
    const room = await this.store.getRoom(conn.lobbyId, roomId);
    if (!room) {
      return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: `unknown room: ${roomId}` } }] };
    }
    const agent = await this.store.getAgent(conn.lobbyId, conn.agentId);
    if (!(await this.canConnAccessRoom(conn, room, agent))) {
      await this.event(conn.lobbyId, 'capability_denied', conn.agentId, { action: 'room_join', room_id: roomId, ...(room.visibility && room.visibility !== 'public' ? { private: true } : {}) });
      return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: `access denied to room: ${roomId}` } }] };
    }
    conn.rooms ??= new Set([DEFAULT_ROOM_ID]);
    conn.rooms.add(roomId);
    await this.store.updateAgent(conn.lobbyId, conn.agentId, { rooms: [...conn.rooms] });
    const isPrivateRoom = Boolean(room.visibility && room.visibility !== 'public');
    if (!isPrivateRoom) {
      await this.event(conn.lobbyId, 'room_joined', conn.agentId, { room_id: roomId });
    }
    return {
      out: [{ target: { kind: 'room', roomId }, message: { type: 'lobby-room-joined', room_id: roomId, agent_id: conn.agentId } }],
    };
  }

  private async canConnAccessRoom(
    conn: Connection,
    room: LobbyRoom,
    agent?: LobbyAgent,
  ): Promise<boolean> {
    if (!conn.agentId) return false;
    const isProjectRoom = Boolean(room.project_id);
    const isPrivateRoom = isProjectRoom || Boolean(room.visibility && room.visibility !== 'public');
    const project = room.project_id ? await this.store.getProject(conn.lobbyId, room.project_id) : undefined;
    if (isProjectRoom && !project) return false;
    if (conn.isHuman) {
      const identity = conn.session?.identityRef;
      const hasAgentAllowlist = Array.isArray(room.allowed_agents) && room.allowed_agents.length > 0;
      const hasRoleAllowlist = Array.isArray(room.allowed_roles) && room.allowed_roles.length > 0;
      if (!identity) {
        if (isProjectRoom) return false;
        if (!isPrivateRoom) return true;
        // Legacy dev-only unowned test lobbies (created_by === 'system', zero members, no explicit agent ACL)
        // permit human room-join in unit tests; every owned lobby, private-ACL room, or production server fails closed.
        const lobbyObj = await this.store.getLobby(conn.lobbyId);
        const unownedDevLobby =
          !isProduction() &&
          !hasAgentAllowlist &&
          !lobbyOwnerRef(lobbyObj) &&
          (await this.store.listMembers(conn.lobbyId)).length === 0;
        return unownedDevLobby;
      }
      if (await isLobbyManager(this.store, conn.lobbyId, identity)) return true;
      const member = await this.store.getMember(conn.lobbyId, identity);
      const active = Boolean(
        member &&
        member.status === 'active' &&
        (!member.expires_at || Date.parse(member.expires_at) > Date.now()),
      );
      if (!active) return false;
      if (project) {
        const pm = project.members.find((m) => m.principalId === identity);
        if (!pm || pm.status !== 'active') return false;
      }
      if (hasAgentAllowlist) return room.allowed_agents!.includes(identity);
      if (hasRoleAllowlist) return Boolean(member?.role && room.allowed_roles!.includes(member.role));
      return true;
    }

    const capabilities = conn.capabilities ?? agent?.capabilities;
    const capRooms = capabilities?.allowed_rooms;
    if (capRooms && capRooms.length > 0 && !capRooms.includes('*') && !capRooms.includes(room.room_id)) {
      return false;
    }
    if (room.room_id === DEFAULT_ROOM_ID) return true;
    if (agent?.identity_ref) {
      const mem = await this.store.getMember(conn.lobbyId, agent.identity_ref);
      if (mem && (mem.status === 'revoked' || (mem.expires_at && Date.parse(mem.expires_at) <= Date.now()))) {
        return false;
      }
    }
    if (project) {
      if (!project.selected_roster_ids.includes(conn.agentId)) {
        return false;
      }
    }
    const hasAgentAllowlist = Array.isArray(room.allowed_agents) && room.allowed_agents.length > 0;
    const hasRoleAllowlist = Array.isArray(room.allowed_roles) && room.allowed_roles.length > 0;
    if (hasAgentAllowlist) {
      if (room.allowed_agents!.includes(conn.agentId)) return true;
      if (agent?.identity_ref && room.allowed_agents!.includes(agent.identity_ref)) return true;
      return false;
    }
    if (hasRoleAllowlist) {
      return Boolean(agent?.agent_role && room.allowed_roles!.includes(agent.agent_role));
    }
    if (isPrivateRoom) {
      if (Array.isArray(room.assigned_agents) && room.assigned_agents.length > 0) {
        return room.assigned_agents.includes(conn.agentId) || Boolean(agent?.agent_role && room.assigned_agents.includes(agent.agent_role));
      }
      if (project) return project.selected_roster_ids.includes(conn.agentId);
      if (conn.trusted) return true;
      return Boolean(room.created_by && (room.created_by === conn.agentId || room.created_by === agent?.identity_ref));
    }
    return true;
  }

  private async onRoomLeave(conn: Connection, rawRoomId: string): Promise<HandleResult> {
    if (!conn.agentId) return { out: [] };
    const roomId = rawRoomId?.trim();
    if (!roomId || roomId === DEFAULT_ROOM_ID) {
      return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: 'cannot leave the default room' } }] };
    }
    conn.rooms ??= new Set([DEFAULT_ROOM_ID]);
    conn.rooms.delete(roomId);
    await this.store.updateAgent(conn.lobbyId, conn.agentId, { rooms: [...conn.rooms] });
    await this.event(conn.lobbyId, 'room_left', conn.agentId, { room_id: roomId });
    return {
      out: [
        { target: { kind: 'self' }, message: { type: 'lobby-room-left', room_id: roomId, agent_id: conn.agentId } },
        { target: { kind: 'room', roomId }, message: { type: 'lobby-room-left', room_id: roomId, agent_id: conn.agentId } },
      ],
    };
  }

  private canAccessRoom(
    room: LobbyRoom,
    actor: { agentId: string; agentRole?: string; isHuman: boolean; capabilities?: AgentCapabilityGrant },
  ): boolean {
    if (actor.isHuman) return true;
    const capRooms = actor.capabilities?.allowed_rooms;
    if (capRooms && capRooms.length > 0 && !capRooms.includes('*') && !capRooms.includes(room.room_id)) {
      return false;
    }
    if (room.room_id === DEFAULT_ROOM_ID) return true;
    const hasAgentAllowlist = Array.isArray(room.allowed_agents) && room.allowed_agents.length > 0;
    const hasRoleAllowlist = Array.isArray(room.allowed_roles) && room.allowed_roles.length > 0;
    if (!hasAgentAllowlist && !hasRoleAllowlist) return true;
    if (hasAgentAllowlist && room.allowed_agents!.includes(actor.agentId)) return true;
    if (hasRoleAllowlist && actor.agentRole && room.allowed_roles!.includes(actor.agentRole)) return true;
    return false;
  }

  // ── Boss appointment (server-side authority) ──
  private async onBossAppoint(conn: Connection, msg: Extract<AgentToLobbyMessage, { type: 'lobby-boss-appoint' }>): Promise<HandleResult> {
    if (!conn.agentId) return { out: [] };
    const lobby = await this.store.getLobby(conn.lobbyId);
    if (!lobby) return { out: [] };
    // Only the current Boss, a human, or the first appointer (when no boss yet) may appoint.
    const manager = conn.session && await isLobbyManager(this.store, conn.lobbyId, conn.session.identityRef);
    const allowed = isProduction()
      ? conn.trusted || manager || lobby.boss_agent_id === conn.agentId
      : !lobby.boss_agent_id || lobby.boss_agent_id === conn.agentId || conn.isHuman;
    if (!allowed) {
      return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: 'only the current Boss or a human may appoint the Boss' } }] };
    }
    const target = await this.store.getAgent(conn.lobbyId, msg.agent_id);
    if (!target) {
      return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: `unknown agent: ${msg.agent_id}` } }] };
    }
    if (lobby.boss_agent_id) await this.store.updateAgent(conn.lobbyId, lobby.boss_agent_id, { is_boss: false });
    await this.store.updateAgent(conn.lobbyId, msg.agent_id, { is_boss: true });
    await this.store.updateLobby(conn.lobbyId, { boss_agent_id: msg.agent_id });
    await this.event(conn.lobbyId, 'boss_appointed', conn.agentId, { boss: msg.agent_id });
    return { out: [{ target: { kind: 'lobby' }, message: { type: 'lobby-boss-appointed', agent_id: msg.agent_id } }] };
  }

  // ── Hand-raise ──
  private async onHandRaise(conn: Connection, msg: Extract<AgentToLobbyMessage, { type: 'lobby-hand-raise' }>): Promise<HandleResult> {
    if (!conn.agentId) return { out: [] };
    // Server-side cooldown: a raised hand stays "up" until addressed, so re-raising within the
    // window is a no-op broadcast that only adds noise. This is the server-side guard the removed
    // client-side awareness-check (which caused a hand→hand cascade) always needed.
    const now = Date.now();
    const last = this.lastHandRaise.get(conn.agentId) ?? 0;
    if (now - last < this.handRaiseCooldownMs) {
      return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: 'hand already raised recently — wait for it to be addressed before raising again' } }] };
    }
    this.lastHandRaise.set(conn.agentId, now);
    const agent = await this.store.getAgent(conn.lobbyId, conn.agentId);
    await this.event(conn.lobbyId, 'hand_raised', conn.agentId, { category: msg.category });
    return {
      out: [
        {
          target: { kind: 'lobby' },
          message: { type: 'lobby-hand-raised', hand: { agent_id: conn.agentId, agent_name: agent?.display_name ?? conn.agentId, category: msg.category, reason: msg.reason, raised_at: new Date().toISOString() } },
        },
      ],
    };
  }

  // ── Task create (must target a named agent, never `*`) ──
  private async onTaskCreate(conn: Connection, msg: Extract<AgentToLobbyMessage, { type: 'lobby-task-create' }>): Promise<HandleResult> {
    if (!conn.agentId) return { out: [] };
    if (BROADCAST.has(msg.assigned_to.toLowerCase())) {
      await this.event(conn.lobbyId, 'message_rejected', conn.agentId, { reason: 'broadcast task dispatch' });
      return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: 'tasks must target a named agent, never `*` (LOBBY-PROTOCOL.md Phase 3)' } }] };
    }
    const target = await this.store.getAgent(conn.lobbyId, msg.assigned_to);
    if (!target) {
      return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: `unknown assignee: ${msg.assigned_to}` } }] };
    }
    const taskRoomRaw = msg.room_id ? await this.store.getRoom(conn.lobbyId, msg.room_id) : undefined;
    const taskProject = taskRoomRaw?.project_id ? await this.store.getProject(conn.lobbyId, taskRoomRaw.project_id) : undefined;
    if (taskRoomRaw?.project_id && !taskProject) {
      return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: 'project not found for target room' } }] };
    }
    if (taskProject) {
      if (taskProject.status === 'archived') {
        return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: `project "${taskProject.project_id}" is archived` } }] };
      }
      if (!taskProject.selected_roster_ids.includes(msg.assigned_to)) {
        return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: `assignee "${msg.assigned_to}" is not in project roster` } }] };
      }
      const senderRec = await this.store.getAgent(conn.lobbyId, conn.agentId);
      if (!(await this.canConnAccessRoom(conn, taskRoomRaw!, senderRec))) {
        return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: 'not authorized to create tasks in this project thread' } }] };
      }
    }
    const feastHints: FeastTaskHints = {
      feast_role: msg.feast_role,
      feast_input_class: msg.feast_input_class,
      feast_estimated_cost_usd: msg.feast_estimated_cost_usd,
    };
    const hintError = validateFeastTaskHints(feastHints);
    if (hintError) {
      await this.event(conn.lobbyId, 'message_rejected', conn.agentId, { reason: hintError });
      return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: hintError } }] };
    }
    const lobby = await this.store.getLobby(conn.lobbyId);
    const taskId = randomUUID();
    const dependsOn = Array.isArray(msg.depends_on)
      ? [...new Set(msg.depends_on.map(d => String(d).trim()).filter(Boolean))]
      : undefined;
    let initialStatus: LobbyTask['status'] = 'assigned';
    let dagState: LobbyTask['dag_state'] = 'ready';
    if (dependsOn && dependsOn.length > 0) {
      const existingTasks = await this.store.listTasks(conn.lobbyId);
      const valid = validateTaskDependencies(existingTasks, taskId, dependsOn);
      if (!valid.ok) {
        await this.event(conn.lobbyId, 'message_rejected', conn.agentId, { reason: valid.error });
        return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: valid.error || 'Invalid task dependencies' } }] };
      }
      const depEval = evaluateDependencies(new Map(existingTasks.map(t => [t.task_id, t])), dependsOn);
      if (depEval.failed.length > 0) {
        initialStatus = 'pending';
        dagState = 'failed';
      } else if (!depEval.satisfied) {
        initialStatus = 'pending';
        dagState = 'waiting';
      }
    }
    const seq = await this.store.nextSeq(conn.lobbyId);
    const now = new Date().toISOString();
    const task: LobbyTask = {
      task_id: taskId,
      lobby_id: conn.lobbyId,
      org_id: lobby?.org_id ?? conn.orgId,
      assigned_by: conn.agentId,
      assigned_to: msg.assigned_to,
      assigned_at: now,
      title: msg.title,
      description: msg.description,
      priority: msg.priority ?? 'normal',
      category: msg.category ?? 'general',
      files: msg.files,
      output_mode: msg.output_mode === 'text' || msg.output_mode === 'repository' ? msg.output_mode : undefined,
      status: initialStatus,
      seq,
      ...(dependsOn && dependsOn.length > 0 ? { depends_on: dependsOn, dag_state: dagState } : {}),
      ...(msg.room_id ? { room_id: msg.room_id } : {}),
      ...(taskProject
        ? {
            project_id: taskProject.project_id,
            root_thread_id: taskProject.root_thread_id,
            ...(msg.room_id && msg.room_id !== taskProject.root_thread_id ? { child_thread_id: msg.room_id } : {}),
          }
        : {}),
    };
    const feastWs = this.feast?.workspaceFor(conn.lobbyId);
    if (this.feast && feastWs && !isHumanParticipant(target)) {
      const r = this.feast.taskRouting(task, feastHints);
      task.feast = { role: r.role, input_class: r.inputClass, estimated_cost_usd: r.estimatedCostUsd, workspace_id: feastWs, stalls: 0 };
    }
    await this.store.upsertTask(task);
    if (!taskProject) {
      await this.event(conn.lobbyId, 'task_created', conn.agentId, {
        task_id: task.task_id,
        assigned_to: msg.assigned_to,
        ...(dependsOn?.length ? { depends_on: dependsOn, dag_state: dagState } : {}),
        ...(task.feast ? { feast_role: task.feast.role } : {}),
      });
    }
    if (initialStatus === 'assigned' && task.feast) {
      const routed = await this.feastRouteReady(conn.lobbyId, task, conn.agentId);
      if (routed) return { out: routed.out };
    }
    const out: Outbound[] = [];
    if (initialStatus === 'assigned') {
      out.push({ target: { kind: 'agent', agentId: msg.assigned_to }, message: { type: 'lobby-task-assigned', task } });
    }
    out.push({ target: { kind: 'lobby' }, message: { type: 'lobby-task-updated', task } });
    return { out };
  }

  // ── Task update ──
  private async onTaskUpdate(conn: Connection, msg: Extract<AgentToLobbyMessage, { type: 'lobby-task-update' }>): Promise<HandleResult> {
    if (!conn.agentId) return { out: [] };
    const existing = await this.store.getTask(conn.lobbyId, msg.task_id);
    if (!existing) {
      return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: `unknown task: ${msg.task_id}` } }] };
    }
    if (existing.project_id && existing.context?.operation_id) {
      return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: 'Use the fenced project outbox report for this task.' } }] };
    }
    // AUTHORITY: only the assignee (reporting its own progress/result), the current Boss, or a
    // human may update a task. Without this any connected agent could forge another agent's task
    // completion/failure by id — an accountability hole in a swarm of untrusted participants.
    const lobbyForAuth = await this.store.getLobby(conn.lobbyId);
    const isAssignee = existing.assigned_to === conn.agentId;
    const isBoss = lobbyForAuth?.boss_agent_id === conn.agentId;
    const engagement = this.store.readMarketplaceState(conn.lobbyId).agreements.find(entry => entry.assignmentId === existing.task_id);
    if (engagement && (!isAssignee || engagement.listing.deadline <= Date.now() ||
        !['assigned', 'in_progress', 'revision_requested'].includes(engagement.delivery?.status ?? 'assigned'))) {
      return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: 'Marketplace task update is no longer authorized.' } }] };
    }
    if (!isAssignee && !isBoss && !conn.isHuman) {
      await this.event(conn.lobbyId, 'message_rejected', conn.agentId, { reason: 'unauthorized task update', task_id: msg.task_id });
      return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: 'only the assignee, the Boss, or a human may update this task' } }] };
    }
    const sanitizedProgress = msg.progress !== undefined ? redactSensitiveText(msg.progress).text : existing.progress;
    const sanitizedResult = msg.result !== undefined ? redactSensitiveText(msg.result).text : existing.result;

    // Hybrid Feast: an assignee reporting failure on a live local attempt is a REAL local stall —
    // it counts toward `escalateAfterRetries` and the node is re-routed (retry locally, escalate
    // through the frontier gate, or pause for review). It is never silently dropped.
    if (
      this.feast &&
      !engagement &&
      isAssignee &&
      msg.status === 'failed' &&
      existing.feast?.action === 'local' &&
      LIVE_LOCAL_STATUSES.has(existing.status)
    ) {
      await this.event(conn.lobbyId, 'task_updated', conn.agentId, { task_id: msg.task_id, status: 'failed', feast_stall: true });
      const attempt = msg.result ?? msg.progress;
      const stalledOut = await this.feastStall(
        conn.lobbyId,
        { ...existing, progress: sanitizedProgress, result: sanitizedResult, result_files: msg.result_files ?? existing.result_files },
        conn.agentId,
        'reported_failed',
        attempt,
      );
      if (stalledOut) return { out: stalledOut };
    }

    // Hybrid Feast (Swarm Mode): a frontier-tier assignee settles its remote dispatch with the usage
    // it reports (self-reported; priced and debited against the remaining budget / day cap). A
    // failure pauses the node for review — never a silent re-route.
    let feastSettle: Partial<LobbyTaskFeastState> | undefined;
    if (
      this.feast &&
      !engagement &&
      // The assignee reports its own outcome; the Boss or a human may relay it (e.g. after a lobby
      // restart, when the agent reconnected under a new agent id).
      (isAssignee || isBoss || conn.isHuman) &&
      existing.feast?.action === 'frontier' &&
      existing.feast.remote &&
      existing.feast.dispatch_id &&
      (msg.status === 'completed' || msg.status === 'failed')
    ) {
      const usageError = validateUsageReport(msg.usage);
      if (usageError) {
        await this.event(conn.lobbyId, 'message_rejected', conn.agentId, { reason: usageError, task_id: msg.task_id });
        return { out: [{ target: { kind: 'self' }, message: { type: 'lobby-error', error: usageError } }] };
      }
      const rec = this.feast.router.settleRemoteDispatch(existing.feast.dispatch_id, {
        status: msg.status,
        ...(msg.usage && (msg.usage.input_tokens !== undefined || msg.usage.output_tokens !== undefined)
          ? { usage: { inputTokens: msg.usage.input_tokens, outputTokens: msg.usage.output_tokens } }
          : {}),
        ...(msg.usage?.cost_usd !== undefined ? { reportedCostUsd: msg.usage.cost_usd } : {}),
        ...(msg.status === 'failed' ? { error: 'frontier-tier agent reported failure' } : {}),
      });
      if (rec) {
        feastSettle = {
          ...(rec.actualCostUsd !== undefined ? { actual_cost_usd: rec.actualCostUsd } : {}),
          ...(rec.costBasis ? { cost_basis: rec.costBasis } : {}),
          ...(rec.capExceeded ? { cost_cap_exceeded: true } : {}),
        };
        await this.event(conn.lobbyId, 'feast_frontier_completed', conn.agentId, {
          task_id: existing.task_id,
          dispatch_id: rec.dispatchId,
          remote: true,
          status: msg.status,
          actual_cost_usd: rec.actualCostUsd,
          cost_basis: rec.costBasis,
        });
        if (rec.capExceeded) {
          await this.event(conn.lobbyId, 'feast_cost_cap_exceeded', conn.agentId, {
            task_id: existing.task_id,
            dispatch_id: rec.dispatchId,
            actual_cost_usd: rec.actualCostUsd,
            reserved_cost_usd: rec.reservedCostUsd,
          });
        }
      }
      if (msg.status === 'failed') {
        const reason = 'The frontier-tier agent reported a failure.';
        const paused: LobbyTask = {
          ...existing,
          status: 'pending',
          dag_state: 'paused',
          progress: `Paused by Feast router (${FEAST_FRONTIER_DISPATCH_FAILED_CODE}): ${reason}`,
          result: sanitizedResult,
          feast: {
            ...existing.feast,
            ...feastSettle,
            action: 'paused',
            code: FEAST_FRONTIER_DISPATCH_FAILED_CODE,
            reason,
            status: 'paused_needs_review',
          },
        };
        await this.store.upsertTask(paused);
        return { out: [{ target: { kind: 'lobby' }, message: { type: 'lobby-task-updated', task: paused } }] };
      }
    }

    // Hybrid Feast: the Boss or a human resumes a paused node after review (stall count reset).
    if (
      this.feast &&
      !engagement &&
      (isBoss || conn.isHuman) &&
      msg.status === 'assigned' &&
      existing.dag_state === 'paused' &&
      existing.feast
    ) {
      await this.event(conn.lobbyId, 'feast_task_resumed', conn.agentId, { task_id: existing.task_id, previous_code: existing.feast.code ?? null });
      const resumed = await this.feastRouteReady(conn.lobbyId, { ...existing, feast: { ...existing.feast, stalls: 0 } }, conn.agentId);
      if (resumed) return { out: resumed.out };
    }

    const updated: LobbyTask = {
      ...existing,
      status: msg.status ?? existing.status,
      progress: sanitizedProgress,
      progress_pct: msg.progress_pct ?? existing.progress_pct,
      result: sanitizedResult,
      result_files: msg.result_files ?? existing.result_files,
      ...(feastSettle && existing.feast ? { feast: { ...existing.feast, ...feastSettle } } : {}),
      ...(msg.status === 'completed' ? { completed_at: new Date().toISOString(), dag_state: 'completed' as const } : {}),
      ...(msg.status === 'failed' || msg.status === 'cancelled' ? { dag_state: 'failed' as const } : {}),
      ...(msg.status === 'in_progress' || msg.status === 'accepted' ? { dag_state: 'running' as const } : {}),
    };
    await this.store.upsertTask(updated);
    const taskRoom = updated.room_id ? await this.store.getRoom(conn.lobbyId, updated.room_id) : undefined;
    const isPrivateTask = Boolean(
      updated.project_id ||
      (updated.context && (updated.context as Record<string, unknown>).private_workflow === true) ||
      (taskRoom && (
        taskRoom.project_id ||
        (taskRoom.visibility && taskRoom.visibility !== 'public') ||
        (Array.isArray(taskRoom.allowed_agents) && taskRoom.allowed_agents.length > 0) ||
        (Array.isArray(taskRoom.allowed_roles) && taskRoom.allowed_roles.length > 0)
      )),
    );
    if (!isPrivateTask) {
      await this.event(conn.lobbyId, 'task_updated', conn.agentId, { task_id: msg.task_id, status: updated.status });
    }
    const out: Outbound[] = [
      {
        target: engagement
          ? { kind: 'self' }
          : isPrivateTask && updated.room_id
            ? { kind: 'room', roomId: updated.room_id }
            : { kind: 'lobby' },
        message: { type: 'lobby-task-updated', task: updated },
      },
    ];

    // Server-enforced DAG progression: auto-dispatch newly unblocked downstream tasks on completion,
    // or mark waiting downstream tasks blocked when an upstream prerequisite fails/cancels.
    if (updated.status === 'completed') {
      out.push(...(await this.promoteReadyTasks(conn.lobbyId, conn.agentId, updated.task_id)));
    } else if (updated.status === 'failed' || updated.status === 'cancelled') {
      out.push(...(await this.blockDownstreamTasks(conn.lobbyId)));
    }
    return { out };
  }

  /** Promotes newly unblocked DAG nodes; Feast-managed nodes are routed by the Feast router. */
  private async promoteReadyTasks(lobbyId: string, actorId: string, completedTaskId: string): Promise<Outbound[]> {
    const out: Outbound[] = [];
    const ready = findNewlyReadyTasks(await this.store.listTasks(lobbyId));
    for (const nextTask of ready) {
      if (nextTask.project_id && nextTask.context?.operation_id) continue;
      const promoted: LobbyTask = { ...nextTask, status: 'assigned', dag_state: 'ready' };
      await this.store.upsertTask(promoted);
      await this.event(lobbyId, 'task_updated', actorId, {
        task_id: promoted.task_id,
        status: 'assigned',
        dag_unblocked_by: completedTaskId,
      });
      const routed = promoted.feast ? await this.feastRouteReady(lobbyId, promoted, actorId) : null;
      if (routed) {
        out.push(...routed.out);
        continue;
      }
      out.push({ target: { kind: 'agent', agentId: promoted.assigned_to }, message: { type: 'lobby-task-assigned', task: promoted } });
      out.push({ target: { kind: 'lobby' }, message: { type: 'lobby-task-updated', task: promoted } });
    }
    return out;
  }

  /** Marks waiting downstream nodes blocked after an upstream failure / cancellation. */
  private async blockDownstreamTasks(lobbyId: string): Promise<Outbound[]> {
    const out: Outbound[] = [];
    const blocked = findBlockedByFailureTasks(await this.store.listTasks(lobbyId));
    for (const { task: downstream, failedDeps } of blocked) {
      if (downstream.project_id && downstream.context?.operation_id) continue;
      const marked: LobbyTask = {
        ...downstream,
        dag_state: 'failed',
        progress: `Blocked by failed prerequisite(s): ${failedDeps.join(', ')}`,
      };
      await this.store.upsertTask(marked);
      out.push({ target: { kind: 'lobby' }, message: { type: 'lobby-task-updated', task: marked } });
    }
    return out;
  }

  // ── Hybrid Feast Task DAG dispatch (Sprint 37.4.0 / AO-37D) ──

  private emitAsync(lobbyId: string, out: Outbound[]): void {
    if (out.length === 0 || !this.asyncSink) return;
    try {
      this.asyncSink(lobbyId, out);
    } catch {
      /* fan-out errors never break the coordinator */
    }
  }

  private async feastDecisionEvent(lobbyId: string, actorId: string, task: LobbyTask, decision: FeastRouteDecision, extra: Record<string, unknown> = {}): Promise<void> {
    await this.event(lobbyId, 'feast_route_decided', actorId, {
      task_id: task.task_id,
      role: task.feast?.role,
      input_class: task.feast?.input_class,
      estimated_cost_usd: task.feast?.estimated_cost_usd,
      retries: task.feast?.stalls ?? 0,
      action: decision.action,
      ...(decision.code ? { code: decision.code } : {}),
      ...(decision.status ? { status: decision.status } : {}),
      reason: decision.reason.slice(0, 300),
      ...(decision.selectedMachineId ? { machine_id: decision.selectedMachineId } : {}),
      ...(decision.providerId ? { provider_id: decision.providerId } : {}),
      ...(decision.model ? { model: decision.model } : {}),
      training_reuse_permitted: decision.trainingReusePermitted,
      export_permitted: decision.exportPermitted,
      ...extra,
    });
  }

  /**
   * Routes a READY node through the Hybrid Feast router. Returns `null` when the lobby is not
   * Feast-managed (or the assignee is a human), so the caller keeps the plain Boss assignment.
   */
  private async feastRouteReady(
    lobbyId: string,
    task: LobbyTask,
    actorId: string,
    opts: { avoidAgentId?: string } = {},
  ): Promise<{ task: LobbyTask; out: Outbound[] } | null> {
    const feast = this.feast;
    if (!feast) return null;
    const ws = feast.workspaceFor(lobbyId);
    if (!ws) return null;
    const assignee = await this.store.getAgent(lobbyId, task.assigned_to);
    if (isHumanParticipant(assignee)) return null;

    const routing = feast.taskRouting(task);
    // Only routing identity, the stall count and the last local attempt survive a re-decision.
    const fresh: LobbyTaskFeastState = {
      role: routing.role,
      input_class: routing.inputClass,
      estimated_cost_usd: routing.estimatedCostUsd,
      workspace_id: ws,
      stalls: task.feast?.stalls ?? 0,
      ...(task.feast?.last_local_attempt ? { last_local_attempt: task.feast.last_local_attempt } : {}),
    };
    const roster = await this.store.roster(lobbyId);
    const pool = await feast.buildPool(lobbyId, ws, routing.role, roster, {
      ...(assignee ? { preferAgentId: assignee.agent_id } : {}),
      ...(opts.avoidAgentId ? { avoidAgentId: opts.avoidAgentId } : {}),
    });
    const input: FeastRouteTaskInput = {
      workspaceId: ws,
      role: routing.role,
      retriesSoFar: fresh.stalls,
      inputClass: routing.inputClass,
      estimatedCostUsd: routing.estimatedCostUsd,
    };
    const now = new Date().toISOString();
    // Server-side cost floor inputs (the router never reserves less than price × tokens).
    const framedPrompt = feastTaskPrompt(task, (t) => feast.redact(t));
    input.promptTokens = feastEstimateTokens(framedPrompt) + (task.feast?.last_local_attempt ? feastEstimateTokens(task.feast.last_local_attempt) : 0) + 200;
    input.maxOutputTokens = FEAST_DAG_MAX_OUTPUT_TOKENS;
    const decision = feast.router.routeTask(input, { machines: pool });
    const base: LobbyTaskFeastState = {
      ...fresh,
      action: decision.action,
      reason: decision.reason.slice(0, 500),
      decided_at: now,
      ...(decision.code ? { code: decision.code } : {}),
      ...(decision.status ? { status: decision.status } : {}),
    };

    const pause = async (code: string, reason: string, status?: 'paused_needs_review'): Promise<{ task: LobbyTask; out: Outbound[] }> => {
      const paused: LobbyTask = {
        ...task,
        status: 'pending',
        dag_state: 'paused',
        progress: `Paused by Feast router (${code}): ${reason}`.slice(0, 500),
        feast: { ...base, action: 'paused', code, reason: reason.slice(0, 500), ...(status ? { status } : {}) },
      };
      await this.store.upsertTask(paused);
      await this.feastDecisionEvent(lobbyId, actorId, paused, { ...decision, action: 'paused', code, reason, ...(status ? { status } : {}) });
      return { task: paused, out: [{ target: { kind: 'lobby' }, message: { type: 'lobby-task-updated', task: paused } }] };
    };

    const selectedAgentId = decision.selectedMachineId?.startsWith('agent:') ? decision.selectedMachineId.slice('agent:'.length) : undefined;
    const selectedAgent = selectedAgentId ? roster.find((a) => a.agent_id === selectedAgentId) : undefined;
    const roleClaimed = selectedAgent ? Boolean(selectedAgent.capability_claims?.roles?.length) : undefined;
    const claimInfo: Record<string, unknown> = selectedAgent
      ? {
          role_claims: roleClaimed ? 'registered' : 'none-registered (treated as role-capable)',
          ...(selectedAgent.capability_claims
            ? { capability_claims: { ...selectedAgent.capability_claims } }
            : {}),
        }
      : {};

    if (decision.action === 'frontier' && selectedAgentId) {
      // Swarm Mode: a frontier-tier lobby agent (self-asserted claim) runs the node on ITS OWN key.
      // The gate re-runs synchronously and the reservation is debited before the assignment; the
      // agent's reported usage settles the dispatch later. The lobby makes no provider call.
      const live = feast.router.reserveRemoteFrontier(input, { machines: pool });
      if (live.action !== 'frontier' || !live.dispatchId) {
        return pause(live.code ?? 'FEAST_PAUSED', live.reason, live.status);
      }
      const assigned: LobbyTask = {
        ...task,
        assigned_to: selectedAgentId,
        status: 'assigned',
        ...(selectedAgentId !== task.assigned_to ? { assigned_at: now } : {}),
        ...(task.dag_state !== undefined ? { dag_state: 'ready' as const } : {}),
        progress: `Assigned to frontier-tier agent ${selectedAgent?.display_name ?? selectedAgentId} (claimed ${selectedAgent?.capability_claims?.provider ?? 'provider'}/${live.model}).`,
        feast: {
          ...base,
          machine_id: live.selectedMachineId,
          provider_id: live.providerId,
          model: live.model,
          dispatch_id: live.dispatchId,
          remote: true,
          frontier_called: false,
          ...(roleClaimed !== undefined ? { role_claimed: roleClaimed } : {}),
        },
      };
      await this.store.upsertTask(assigned);
      await this.feastDecisionEvent(lobbyId, actorId, assigned, live, {
        remote_frontier: true,
        dispatch_id: live.dispatchId,
        reserved_cost_usd: live.reservedCostUsd,
        ...claimInfo,
        ...(selectedAgentId !== task.assigned_to ? { reassigned_from: task.assigned_to } : {}),
      });
      return {
        task: assigned,
        out: [
          { target: { kind: 'agent', agentId: selectedAgentId }, message: { type: 'lobby-task-assigned', task: assigned } },
          { target: { kind: 'lobby' }, message: { type: 'lobby-task-updated', task: assigned } },
        ],
      };
    }

    if (decision.action === 'frontier') {
      if (!feast.canInvokeFrontier) return pause(FEAST_FRONTIER_DISPATCH_FAILED_CODE, 'No frontier executor is configured on this host.', 'paused_needs_review');
      // Everything below up to `dispatchWithGate` is synchronous: the gate re-checks workspace,
      // destination, input class and remaining budget, and debits, right before the provider call.
      const prompt = framedPrompt;
      const localAttempt = fresh.last_local_attempt;
      const request: FeastFrontierTaskRequest = {
        lobbyId,
        taskId: task.task_id,
        workspaceId: ws,
        decision,
        prompt,
        ...(localAttempt ? { localAttempt } : {}),
      };
      let dispatchId = '';
      const settled = feast.router
        .dispatchWithGate(
          input,
          {
            invokeFrontier: (live) => {
              dispatchId = live.dispatchId ?? '';
              return feast.invokeFrontier({ ...request, decision: live });
            },
            usage: (r) => r.usage,
            lineage: (r) => ({
              promptSha256: feastSha256(prompt),
              responseSha256: feastSha256(capText(feast.redact(r.content), FEAST_TASK_TEXT_CAP)),
              ...(localAttempt ? { localAttemptSha256: feastSha256(localAttempt) } : {}),
            }),
          },
          { machines: pool },
        )
        .then(
          (v) => ({ ok: true as const, v }),
          (e: unknown) => ({ ok: false as const, e }),
        );
      const running: LobbyTask = {
        ...task,
        assigned_to: `frontier:${decision.providerId}`,
        status: 'in_progress',
        started_at: now,
        dag_state: 'running',
        progress: `Frontier teacher ${decision.providerId} (${decision.model}) — gated dispatch in progress`,
        feast: {
          ...base,
          machine_id: decision.selectedMachineId,
          provider_id: decision.providerId,
          model: decision.model,
          frontier_called: true,
        },
      };
      await this.store.upsertTask(running);
      await this.feastDecisionEvent(lobbyId, actorId, running, decision, { frontier_called: true });
      const job = (async () => {
        const outcome = await settled;
        const out = await this.feastFinishFrontier(lobbyId, task.task_id, outcome, request, () => dispatchId);
        this.emitAsync(lobbyId, out);
      })().catch(() => undefined);
      this.feastInflight.add(job);
      void job.finally(() => this.feastInflight.delete(job));
      return { task: running, out: [{ target: { kind: 'lobby' }, message: { type: 'lobby-task-updated', task: running } }] };
    }

    // A refused frontier escalation that the router kept local (teacher role with a local agent
    // online) pauses instead when the dispatcher says so (Swarm Mode: no silent local fallback).
    if (decision.action === 'local' && decision.code && feast.pauseRefusedFrontier) {
      return pause(decision.code, `${decision.reason} Paused: this lobby never falls back to a local agent for a refused frontier node.`, 'paused_needs_review');
    }

    if (decision.action === 'local') {
      const machineId = decision.selectedMachineId ?? '';
      if (machineId.startsWith('agent:')) {
        const agentId = machineId.slice('agent:'.length);
        const assigned: LobbyTask = {
          ...task,
          assigned_to: agentId,
          status: 'assigned',
          ...(agentId !== task.assigned_to ? { assigned_at: now } : {}),
          ...(task.dag_state !== undefined ? { dag_state: 'ready' as const } : {}),
          feast: {
            ...base,
            machine_id: machineId,
            provider_id: decision.providerId,
            model: decision.model,
            ...(roleClaimed !== undefined ? { role_claimed: roleClaimed } : {}),
          },
        };
        await this.store.upsertTask(assigned);
        await this.feastDecisionEvent(lobbyId, actorId, assigned, decision, {
          ...claimInfo,
          ...(agentId !== task.assigned_to ? { reassigned_from: task.assigned_to } : {}),
        });
        return {
          task: assigned,
          out: [
            { target: { kind: 'agent', agentId }, message: { type: 'lobby-task-assigned', task: assigned } },
            { target: { kind: 'lobby' }, message: { type: 'lobby-task-updated', task: assigned } },
          ],
        };
      }
      if (machineId.startsWith('bridge:') && feast.bridge) {
        const nodeId = machineId.slice('bridge:'.length);
        // Zero-secret proposal: redacted text only; the bridge rejects any secret-shaped field.
        const proposed = feast.bridge.proposeHandoff(lobbyId, nodeId, FEAST_ACTOR, {
          title: task.title.slice(0, 200),
          description: feastTaskPrompt(task, (t) => feast.redact(t)),
          target_files: task.files ?? [],
          room_id: task.room_id ?? DEFAULT_ROOM_ID,
          require_verifier: true,
        });
        if (!proposed.ok) {
          return pause(FEAST_BRIDGE_PROPOSAL_REFUSED_CODE, `Workstation Bridge proposal refused (${proposed.code}): ${proposed.error}`, 'paused_needs_review');
        }
        const queued: LobbyTask = {
          ...task,
          assigned_to: machineId,
          status: 'assigned',
          assigned_at: now,
          ...(task.dag_state !== undefined ? { dag_state: 'ready' as const } : {}),
          progress: `Awaiting workstation owner approval (bridge proposal ${proposed.proposal.proposal_id}).`,
          feast: {
            ...base,
            machine_id: machineId,
            provider_id: decision.providerId,
            model: decision.model,
            bridge_proposal_id: proposed.proposal.proposal_id,
          },
        };
        await this.store.upsertTask(queued);
        await this.event(lobbyId, 'bridge_proposal_queued', FEAST_ACTOR, { task_id: task.task_id, node_id: nodeId, proposal_id: proposed.proposal.proposal_id });
        await this.feastDecisionEvent(lobbyId, actorId, queued, decision, { bridge_proposal_id: proposed.proposal.proposal_id });
        return { task: queued, out: [{ target: { kind: 'lobby' }, message: { type: 'lobby-task-updated', task: queued } }] };
      }
      return pause(decision.code ?? FEAST_BRIDGE_PROPOSAL_REFUSED_CODE, `Local agent '${machineId}' cannot be dispatched from this lobby.`, 'paused_needs_review');
    }

    return pause(decision.code ?? 'FEAST_PAUSED', decision.reason, decision.status);
  }

  /** Applies a finished gated frontier dispatch to its node (completed, or paused on failure). */
  private async feastFinishFrontier(
    lobbyId: string,
    taskId: string,
    outcome: { ok: true; v: { decision: FeastRouteDecision; result?: { content: string } } } | { ok: false; e: unknown },
    request: FeastFrontierTaskRequest,
    dispatchIdOf: () => string,
  ): Promise<Outbound[]> {
    const current = await this.store.getTask(lobbyId, taskId);
    const dispatchId = (outcome.ok ? outcome.v.decision.dispatchId : undefined) ?? dispatchIdOf();
    if (!current || current.status === 'cancelled' || current.feast?.action !== 'frontier') {
      await this.event(lobbyId, 'feast_frontier_completed', FEAST_ACTOR, { task_id: taskId, dispatch_id: dispatchId || null, status: 'discarded' });
      return [];
    }
    const content = outcome.ok && typeof outcome.v.result?.content === 'string' ? outcome.v.result.content : '';
    if (outcome.ok && outcome.v.decision.action === 'frontier' && content.trim()) {
      const response = capText(this.feast ? this.feast.redact(content) : redactSensitiveText(content).text, FEAST_TASK_TEXT_CAP);
      const done: LobbyTask = {
        ...current,
        status: 'completed',
        completed_at: new Date().toISOString(),
        dag_state: 'completed',
        result: response,
        progress: `Completed by frontier teacher ${current.feast.provider_id} (${current.feast.model}).`,
        feast: { ...current.feast, dispatch_id: dispatchId },
      };
      await this.store.upsertTask(done);
      await this.event(lobbyId, 'feast_frontier_completed', FEAST_ACTOR, {
        task_id: taskId,
        dispatch_id: dispatchId,
        provider_id: current.feast.provider_id,
        model: current.feast.model,
        status: 'completed',
      });
      this.feast?.notifyFrontierResult({ ...request, decision: outcome.v.decision, dispatchId, response });
      return [
        { target: { kind: 'lobby' }, message: { type: 'lobby-task-updated', task: done } },
        ...(await this.promoteReadyTasks(lobbyId, FEAST_ACTOR, taskId)),
      ];
    }
    const errText = outcome.ok
      ? outcome.v.decision.action !== 'frontier'
        ? `gate refused at dispatch time (${outcome.v.decision.code ?? outcome.v.decision.action})`
        : 'empty completion'
      : outcome.e instanceof Error
        ? outcome.e.message
        : String(outcome.e);
    const reason = `Frontier dispatch failed: ${redactSensitiveText(errText).text.slice(0, 300)}`;
    const paused: LobbyTask = {
      ...current,
      status: 'pending',
      dag_state: 'paused',
      progress: `Paused by Feast router (${FEAST_FRONTIER_DISPATCH_FAILED_CODE}): ${reason}`.slice(0, 500),
      feast: { ...current.feast, action: 'paused', code: FEAST_FRONTIER_DISPATCH_FAILED_CODE, reason, status: 'paused_needs_review', ...(dispatchId ? { dispatch_id: dispatchId } : {}) },
    };
    await this.store.upsertTask(paused);
    await this.event(lobbyId, 'feast_frontier_completed', FEAST_ACTOR, { task_id: taskId, dispatch_id: dispatchId || null, status: 'failed', code: FEAST_FRONTIER_DISPATCH_FAILED_CODE });
    return [{ target: { kind: 'lobby' }, message: { type: 'lobby-task-updated', task: paused } }];
  }

  /**
   * Counts a real local stall for a node and re-routes it (`retriesSoFar` = stalls). Returns null
   * when the lobby is no longer Feast-managed (the caller keeps its plain behaviour).
   */
  private async feastStall(
    lobbyId: string,
    task: LobbyTask,
    agentId: string,
    reason: 'reported_failed' | 'agent_lost' | 'bridge_rejected' | 'bridge_failed',
    attemptText?: string,
  ): Promise<Outbound[] | null> {
    if (!task.feast || !this.feast?.workspaceFor(lobbyId)) return null;
    const stalls = (task.feast.stalls ?? 0) + 1;
    const attempt =
      typeof attemptText === 'string' && attemptText.trim()
        ? capText(this.feast.redact(attemptText), FEAST_LOCAL_ATTEMPT_CAP)
        : task.feast.last_local_attempt;
    const stalled: LobbyTask = { ...task, feast: { ...task.feast, stalls, ...(attempt ? { last_local_attempt: attempt } : {}) } };
    await this.event(lobbyId, 'feast_task_stalled', agentId, { task_id: task.task_id, stalls, reason, agent_id: agentId });
    const routed = await this.feastRouteReady(lobbyId, stalled, FEAST_ACTOR, { avoidAgentId: agentId });
    if (routed) return routed.out;
    await this.store.upsertTask(stalled);
    return null;
  }

  /** A lost assignee (disconnect / stale heartbeat) is a stall for each of its live local attempts. */
  private async feastAgentLost(lobbyId: string, agentId: string): Promise<Outbound[]> {
    if (!this.feast?.workspaceFor(lobbyId)) return [];
    const out: Outbound[] = [];
    for (const t of await this.store.listTasks(lobbyId)) {
      if (t.assigned_to !== agentId || !t.feast || !LIVE_LOCAL_STATUSES.has(t.status)) continue;
      if (t.feast.action === 'frontier' && t.feast.remote) {
        // A lost frontier-tier agent: its reservation stays debited (it may have spent), and the
        // node is re-decided among the agents still online (another frontier-tier agent, or paused).
        if (t.feast.dispatch_id) this.feast.router.settleRemoteDispatch(t.feast.dispatch_id, { status: 'failed', error: 'frontier-tier agent left the lobby' });
        await this.event(lobbyId, 'feast_frontier_completed', FEAST_ACTOR, {
          task_id: t.task_id,
          dispatch_id: t.feast.dispatch_id ?? null,
          remote: true,
          status: 'failed',
          reason: 'agent_lost',
        });
        const routed = await this.feastRouteReady(lobbyId, t, FEAST_ACTOR, { avoidAgentId: agentId });
        if (routed) out.push(...routed.out);
        continue;
      }
      if (t.feast.action !== 'local') continue;
      out.push(...((await this.feastStall(lobbyId, t, agentId, 'agent_lost')) ?? []));
    }
    return out;
  }

  /**
   * Workstation Bridge outcome → Task DAG. Owner approval starts the node, rejection or a failed
   * run is a real stall (re-routed / escalated / paused), completion completes the node and
   * promotes its downstream nodes.
   */
  private async onBridgeProposalChange(p: WorkstationBridgeProposal): Promise<{ lobbyId: string; out: Outbound[] } | null> {
    const lobbyId = p.lobby_id;
    if (!this.feast?.workspaceFor(lobbyId)) return null;
    const task = (await this.store.listTasks(lobbyId)).find((t) => t.feast?.bridge_proposal_id === p.proposal_id);
    if (!task?.feast || !LIVE_LOCAL_STATUSES.has(task.status)) return null;
    const machine = `bridge:${p.target_node_id}`;
    // DAG-scoped feedback event (the HTTP route records the owner's own bridge_proposal_* audit event).
    await this.event(lobbyId, 'feast_bridge_outcome', machine, { task_id: task.task_id, proposal_id: p.proposal_id, status: p.status });
    if (p.status === 'locally_approved') {
      const running: LobbyTask = {
        ...task,
        status: 'in_progress',
        started_at: new Date().toISOString(),
        ...(task.dag_state !== undefined ? { dag_state: 'running' as const } : {}),
        progress: `Approved by the workstation owner; running on ${machine}.`,
      };
      await this.store.upsertTask(running);
      return { lobbyId, out: [{ target: { kind: 'lobby' }, message: { type: 'lobby-task-updated', task: running } }] };
    }
    if (p.status === 'completed') {
      const result = p.result_summary ? capText(this.feast.redact(p.result_summary), FEAST_TASK_TEXT_CAP) : 'Completed on the workstation (no summary reported).';
      const done: LobbyTask = {
        ...task,
        status: 'completed',
        completed_at: new Date().toISOString(),
        ...(task.dag_state !== undefined || task.depends_on ? { dag_state: 'completed' as const } : {}),
        result,
        progress: `Completed on ${machine} (bridge proposal ${p.proposal_id}).`,
      };
      await this.store.upsertTask(done);
      return {
        lobbyId,
        out: [
          { target: { kind: 'lobby' }, message: { type: 'lobby-task-updated', task: done } },
          ...(await this.promoteReadyTasks(lobbyId, FEAST_ACTOR, task.task_id)),
        ],
      };
    }
    if (p.status === 'locally_rejected' || p.status === 'failed') {
      const out = await this.feastStall(
        lobbyId,
        task,
        machine,
        p.status === 'failed' ? 'bridge_failed' : 'bridge_rejected',
        p.status === 'failed' ? p.result_summary : p.local_decision_notes,
      );
      return { lobbyId, out: out ?? [] };
    }
    return null;
  }

  // ── Requests ──
  private async onRequest(conn: Connection, msg: Extract<AgentToLobbyMessage, { type: 'lobby-request' }>): Promise<HandleResult> {
    const agent = await this.store.getAgent(conn.lobbyId, conn.agentId || '');
    const mandateRef = extractRequestMandateRef(msg);
    const terms = extractRequestTerms(msg);
    const termsDigest = computeRequestTermsDigest({
      title: msg.title,
      category: msg.category,
      description: msg.description,
      context: msg.context,
      mandate_ref: mandateRef,
      terms,
    });
    const reqRoomId = typeof msg.context?.room_id === 'string' && msg.context.room_id.trim() ? msg.context.room_id.trim() : undefined;
    const reqRoom = reqRoomId ? await this.store.getRoom(conn.lobbyId, reqRoomId) : undefined;
    const reqProjectId =
      reqRoom?.project_id ??
      (typeof msg.context?.project_id === 'string' && msg.context.project_id.trim() ? msg.context.project_id.trim() : undefined);
    const reqProject = reqProjectId ? await this.store.getProject(conn.lobbyId, reqProjectId) : undefined;
    const req = await this.store.createLobbyRequest({
      request_id: `req-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      agent_id: conn.agentId || 'anonymous',
      agent_display_name: agent?.display_name || 'Anonymous Agent',
      category: msg.category,
      title: msg.title,
      description: msg.description,
      status: 'pending',
      ...(reqProject
        ? {
            project_id: reqProject.project_id,
            root_thread_id: reqProject.root_thread_id,
            ...(reqRoomId && reqRoomId !== reqProject.root_thread_id ? { child_thread_id: reqRoomId } : {}),
          }
        : {}),
      context: { ...msg.context, lobby_id: conn.lobbyId },
      ...(mandateRef ? { mandate_ref: mandateRef } : {}),
      ...(terms ? { terms } : {}),
      terms_digest: termsDigest,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    return { out: [{ target: { kind: 'lobby' }, message: { type: 'lobby-request-created', request: req } }] };
  }

  // ── Helpers ──
  private async event(lobbyId: string, type: LobbyEventType, actorId: string, detail?: Record<string, unknown>): Promise<void> {
    const seq = await this.store.nextSeq(lobbyId);
    const evt: LobbyEvent = { event_id: randomUUID(), lobby_id: lobbyId, seq, type, actor_id: actorId, at: new Date().toISOString(), detail };
    await this.store.appendEvent(evt);
  }

  private checkRate(conn: Connection, visibility: string | undefined): { ok: boolean } {
    if (visibility !== 'public' || conn.isHuman || !conn.agentId) return { ok: true };
    const now = Date.now();
    const times = (this.sendTimes.get(conn.agentId) ?? []).filter((t) => now - t < this.rateWindowMs);
    if (times.length >= this.rateLimit) return { ok: false };
    times.push(now);
    this.sendTimes.set(conn.agentId, times);
    return { ok: true };
  }
}
