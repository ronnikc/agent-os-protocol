// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * LobbyStore — the durable-state seam for the lobby. The in-memory implementation backs Local
 * Mode and the portable Node WS server; a Redis/Postgres implementation backs the remote swarm
 * (apps/lobby-web) without changing the coordinator. All methods are async so a network-backed
 * store drops in unchanged.
 */

import { DEFAULT_ROOM_ID, extractMentionTokens, normalizeLobbyThread, type AgentCursorEventRecord, type AgentCursorIdempotencyRecord, type AgentCursorTokenRecord, type AgentHumanOwnershipRecord, type AgentOwnerClaimInviteRecord, type LobbySession, type LobbyAgent, type LobbyMessage, type LobbyTask, type LobbyEvent, type LobbyRequest, type LobbyRoom, type LobbyThread, type LobbyVisibility, type ProjectContextItem, type ProjectOutboxRecord, type ProjectPlanSpec, type ProjectRecord, type CheckObservationRecord, type ThreadAttachmentRecord, type ThreadMentionRecord, type ThreadNotificationMode, type ThreadNotificationPrefRecord, type ThreadReactionRecord, type ThreadSavedPinRecord } from '@agent-os-protocol/protocol-core';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Lobby, LobbyMember, LobbyIntegration, IntegrationSecret, ExternalIdentityLink, KnowledgeBase, KnowledgeSyncJob, MarketplaceTask, ConcordiumIssuerRecord, TaskBid, ProviderKeyConfig, WalletChallenge, PasskeyCredentialRecord, PasskeyChallenge } from './models.js';
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, openSync, fsyncSync, closeSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { emptyHostedState, type HostedState } from './hosted/hosted-state.js';
import { emptyMarketplaceState, type MarketplaceState } from './marketplace-state.js';

// Where the durable lobby state lives. On a hosted deployment this MUST point at a path that
// survives container recycling/redeploys (a mounted volume) — set AGENT_OS_LOBBY_STORE_FILE to an
// absolute path on that volume. The default (cwd) is for local dev only; it is per-container and is
// lost when the container is replaced. The file is runtime state and must never be committed to git
// (a committed copy would be restored over live data on every deploy) — it is gitignored.
const STORE_FILE = process.env.AGENT_OS_LOBBY_STORE_FILE?.trim() || join(process.cwd(), 'lobby-store-db.json');

/**
 * A hosted agent the owner started and wants running — persisted so the swarm is re-launched after
 * a lobby restart/deploy (hosted agents live in-process and otherwise die on restart). Keyed per
 * lobby by role (or name). Includes the model so it comes back on the same model it was running.
 */
export interface HostedAgentSpec {
  lobby_id: string;
  agent_role?: string;
  name: string;
  provider: string;
  model: string;
  base_url?: string;
  agent_ref?: string | null;
}

export function hostedAgentSpecKey(lobbyId: string, roleOrName: string): string {
  return `${lobbyId}::${roleOrName}`;
}

/**
 * The current shared "work session" branch + PR for a lobby. All task writes in a session stack onto
 * this one branch so the swarm produces ONE reviewable Pull Request, not a conflicting PR per task.
 * A new session starts once this PR merges/closes.
 */
export interface LobbyWorkSession {
  branch: string;
  pr_url: string;
  pr_number: number | null;
}

export const CONFLICT_ROOM_PREFIX = '__conflict__:';

export class ProjectStoreError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(`${code}: ${message}`);
    this.name = 'ProjectStoreError';
    this.code = code;
    this.status = status;
  }
}

export interface CanonicalMessageThreadResolution {
  canonicalId: string;
  conflict: boolean;
  originalThreadId?: string;
  originalRoomId?: string;
}

/**
 * Resolves the canonical thread/room scope for a lobby message consistently across JSON snapshots,
 * in-memory reads, and SQLite indexed queries. Flags genuinely conflicting non-empty `thread_id`
 * and `room_id` values so callers can refuse or quarantine them safely instead of cross-leaking.
 */
export function resolveCanonicalMessageThreadId(
  msg: Pick<LobbyMessage, 'thread_id' | 'room_id'>,
): CanonicalMessageThreadResolution {
  const tid = typeof msg.thread_id === 'string' && msg.thread_id.trim() ? msg.thread_id.trim() : undefined;
  const rid = typeof msg.room_id === 'string' && msg.room_id.trim() ? msg.room_id.trim() : undefined;
  if (tid && rid && tid !== rid) {
    return { canonicalId: tid, conflict: true, originalThreadId: tid, originalRoomId: rid };
  }
  return { canonicalId: tid || rid || DEFAULT_ROOM_ID, conflict: false, originalThreadId: tid, originalRoomId: rid };
}

export interface ThreadMessageStats {
  messageCount: number;
  latestPreview?: string;
  latestAt?: string;
}

export interface ThreadMessagePageResult {
  messages: LobbyMessage[];
  total: number;
  hasOlder: boolean;
  hasNewer: boolean;
}

export interface HostedProcessFlowSeenMarker {
  lobby_id: string;
  project_id: string;
  operator_id: string;
  node_id: string;
  revision_digest: string;
  seen_at: string;
}

export interface HostedClarificationReply {
  lobby_id: string;
  project_id: string;
  request_id: string;
  client_request_id: string;
  reply_id: string;
  thread_id: string;
  operation_id: string | null;
  revision_digest: string;
  actor_id: string;
  answer: string;
  answer_hash: string;
  answered_at: string;
}

export interface LobbyStore {
  /** The database-wide session epoch advances on cold restore. */
  readonly sessionEpoch?: number;
  readHostedState(lobbyId: string): HostedState;
  readMarketplaceState(lobbyId: string): MarketplaceState;
  mutateMarketplaceState<T>(lobbyId: string, update: (state: MarketplaceState) => T): T;
  hostedLobbyIds(): string[];
  mutateHostedState<T>(lobbyId: string, update: (state: HostedState) => T): T;
  createLobby(lobby: LobbySession, overwrite?: boolean): Promise<LobbySession>;
  getLobby(lobbyId: string): Promise<LobbySession | undefined>;
  listLobbies(): Promise<LobbySession[]>;
  updateLobby(lobbyId: string, patch: Partial<LobbySession>): Promise<LobbySession | undefined>;
  deleteLobby(lobbyId: string): Promise<boolean>;
  claimLobbyOwner(lobbyId: string, owner: LobbyMember): Promise<boolean>;

  addAgent(lobbyId: string, agent: LobbyAgent): Promise<void>;
  getAgent(lobbyId: string, agentId: string): Promise<LobbyAgent | undefined>;
  updateAgent(lobbyId: string, agentId: string, patch: Partial<LobbyAgent>): Promise<LobbyAgent | undefined>;
  removeAgent(lobbyId: string, agentId: string): Promise<void>;
  roster(lobbyId: string): Promise<LobbyAgent[]>;

  /** Atomically allocate the next monotonic sequence number within a lobby. */
  nextSeq(lobbyId: string): Promise<number>;

  appendMessage(lobbyId: string, message: LobbyMessage): Promise<void>;
  listMessages(lobbyId: string, roomId?: string): Promise<LobbyMessage[]>;
  getThreadMessageStats(lobbyId: string): Promise<Map<string, ThreadMessageStats>>;
  listThreadMessagesPage(
    lobbyId: string,
    threadId: string,
    opts: { limit: number; beforeSeq?: number | null; afterSeq?: number | null },
  ): Promise<ThreadMessagePageResult>;
  clearMessages(lobbyId: string, roomId?: string): Promise<void>;

  upsertRoom(room: LobbyRoom): Promise<LobbyRoom>;
  getRoom(lobbyId: string, roomId: string): Promise<LobbyRoom | undefined>;
  listRooms(lobbyId: string): Promise<LobbyRoom[]>;
  deleteRoom(lobbyId: string, roomId: string): Promise<boolean>;

  upsertTask(task: LobbyTask): Promise<void>;
  getTask(lobbyId: string, taskId: string): Promise<LobbyTask | undefined>;
  listTasks(lobbyId: string): Promise<LobbyTask[]>;
  deleteTask(lobbyId: string, taskId: string): Promise<boolean>;

  appendEvent(event: LobbyEvent): Promise<void>;
  listEvents(lobbyId: string): Promise<LobbyEvent[]>;

  // --- New DB Model operations ---
  addMember(member: LobbyMember): Promise<LobbyMember>;
  getMember(lobbyId: string, identityRef: string): Promise<LobbyMember | undefined>;
  listMembers(lobbyId: string): Promise<LobbyMember[]>;
  updateMember(lobbyId: string, memberId: string, patch: Partial<LobbyMember>): Promise<LobbyMember | undefined>;

  addIntegration(integration: LobbyIntegration): Promise<LobbyIntegration>;
  getIntegration(lobbyId: string, provider: 'slack' | 'github' | 'google_drive' | 'discord' | 'telegram' | 'supabase' | 'dreambase'): Promise<LobbyIntegration | undefined>;
  listIntegrations(lobbyId: string): Promise<LobbyIntegration[]>;
  updateIntegration(lobbyId: string, integrationId: string, patch: Partial<LobbyIntegration>): Promise<LobbyIntegration | undefined>;

  addSecret(secret: IntegrationSecret): Promise<IntegrationSecret>;
  getSecret(integrationId: string, secretType: string): Promise<IntegrationSecret | undefined>;
  updateSecret(secretId: string, patch: Partial<IntegrationSecret>): Promise<IntegrationSecret | undefined>;

  // Hosted-Mode provider-key custody — encrypted at rest; plaintext is never returned by the store.
  // One active config per (lobby, agent_ref, provider) scope; agent_ref null = the lobby default.
  putProviderKey(config: ProviderKeyConfig): Promise<ProviderKeyConfig>;
  /** Resolve the effective config: a per-agent override wins over the lobby default. */
  getProviderKey(lobbyId: string, provider: string, agentRef?: string | null): Promise<ProviderKeyConfig | undefined>;
  listProviderKeys(lobbyId: string): Promise<ProviderKeyConfig[]>;
  revokeProviderKey(lobbyId: string, id: string): Promise<ProviderKeyConfig | undefined>;

  linkExternalIdentity(link: ExternalIdentityLink): Promise<ExternalIdentityLink>;
  getExternalIdentityLink(provider: string, externalUserId: string): Promise<ExternalIdentityLink | undefined>;

  upsertKnowledgeBase(kb: KnowledgeBase): Promise<KnowledgeBase>;
  getKnowledgeBase(lobbyId: string): Promise<KnowledgeBase | undefined>;

  // Per-lobby, per-role agent nicknames (user-chosen display names). Keyed by agent_role slug.
  getAgentNicknames(lobbyId: string): Promise<Record<string, string>>;
  setAgentNickname(lobbyId: string, role: string, nickname: string): Promise<Record<string, string>>;
  putHostedAgentSpec(spec: HostedAgentSpec): Promise<void>;
  listHostedAgentSpecs(lobbyId: string): Promise<HostedAgentSpec[]>;
  listAllHostedAgentSpecs(): Promise<HostedAgentSpec[]>;
  removeHostedAgentSpec(lobbyId: string, roleOrName: string): Promise<void>;
  getLobbySession(lobbyId: string): Promise<LobbyWorkSession | undefined>;
  setLobbySession(lobbyId: string, session: LobbyWorkSession): Promise<void>;

  upsertKnowledgeSyncJob(job: KnowledgeSyncJob): Promise<KnowledgeSyncJob>;
  getKnowledgeSyncJob(jobId: string): Promise<KnowledgeSyncJob | undefined>;
  listKnowledgeSyncJobs(lobbyId: string): Promise<KnowledgeSyncJob[]>;

  // Wallet sign-in challenges (production Concordium proof) — single-use, short-lived.
  saveWalletChallenge(challenge: WalletChallenge): Promise<void>;
  /** Atomically fetch AND remove a challenge (single-use: consumed regardless of verify outcome). */
  consumeWalletChallenge(id: string): Promise<WalletChallenge | undefined>;

  // Server-verified WebAuthn Passkey credentials + single-use challenges
  savePasskeyChallenge(challenge: PasskeyChallenge): Promise<void>;
  consumePasskeyChallenge(id: string): Promise<PasskeyChallenge | undefined>;
  putPasskeyCredential(cred: PasskeyCredentialRecord): Promise<PasskeyCredentialRecord>;
  getPasskeyCredential(credentialId: string): Promise<PasskeyCredentialRecord | undefined>;
  listPasskeyCredentialsByOwner(ownerDid: string): Promise<PasskeyCredentialRecord[]>;
  deletePasskeyCredential(credentialId: string): Promise<boolean>;

  // Nonces storage for proof-of-possession verification
  saveNonce(identityRef: string, lobbyId: string, nonce: string, expiresAt: number): Promise<void>;
  getNonce(identityRef: string): Promise<{ nonce: string; lobbyId: string; expiresAt: number } | undefined>;
  deleteNonce(identityRef: string): Promise<void>;

  // Task Marketplace operations
  createMarketplaceTask(task: MarketplaceTask): Promise<MarketplaceTask>;
  getMarketplaceTask(lobbyId: string, taskId: string): Promise<MarketplaceTask | undefined>;
  listMarketplaceTasks(lobbyId: string): Promise<MarketplaceTask[]>;
  updateMarketplaceTask(lobbyId: string, taskId: string, patch: Partial<MarketplaceTask>): Promise<MarketplaceTask | undefined>;
  deleteMarketplaceTask(lobbyId: string, taskId: string): Promise<void>;

  addTaskBid(bid: TaskBid): Promise<TaskBid>;
  listTaskBids(taskId: string): Promise<TaskBid[]>;

  registerIssuer(issuer: ConcordiumIssuerRecord): Promise<ConcordiumIssuerRecord>;
  getIssuer(issuerDid: string): Promise<ConcordiumIssuerRecord | undefined>;

  // Human approval request operations
  /** Synchronously commit one verified co-sign before reporting success. */
  recordCompanionDecision?(request: LobbyRequest, digest: string): 'recorded' | 'duplicate' | 'stale';
  createLobbyRequest(request: LobbyRequest): Promise<LobbyRequest>;
  getLobbyRequest(lobbyId: string, requestId: string): Promise<LobbyRequest | undefined>;
  listLobbyRequests(lobbyId: string): Promise<LobbyRequest[]>;
  updateLobbyRequest(lobbyId: string, requestId: string, patch: Partial<LobbyRequest>): Promise<LobbyRequest | undefined>;

  // Phase 47 / Sprint 47.0.0 (WP-A) — Transactional Project operations
  createProjectAtomic(
    project: ProjectRecord,
    rootThread: LobbyThread,
    idempotencyKey?: string,
  ): Promise<{ project: ProjectRecord; rootThread: LobbyThread; replayed: boolean }>;
  getProject(lobbyId: string, projectId: string): Promise<ProjectRecord | undefined>;
  listProjects(lobbyId: string): Promise<ProjectRecord[]>;
  updateProjectCas(
    lobbyId: string,
    projectId: string,
    expectedRevision: number,
    updater: (current: ProjectRecord) => ProjectRecord,
  ): Promise<ProjectRecord>;
  createProjectChildThreadAtomic(
    lobbyId: string,
    projectId: string,
    thread: LobbyThread,
    expectedProjectRevision?: number,
  ): Promise<{ project: ProjectRecord; thread: LobbyThread }>;
  attachThreadToProjectAtomic(
    lobbyId: string,
    projectId: string,
    threadId: string,
    expectedProjectRevision: number,
    expectedThreadRevision: number,
    updatedThread: LobbyThread,
  ): Promise<{ project: ProjectRecord; thread: LobbyThread }>;
  // Phase 47 WP-B — Project Plans, Durable Dispatch Outbox & Single-Use Scoped Receipts
  saveProjectPlan(plan: ProjectPlanSpec): Promise<ProjectPlanSpec>;
  getProjectPlan(lobbyId: string, projectId: string): Promise<ProjectPlanSpec | undefined>;
  createProjectOutboxAtomic(rec: ProjectOutboxRecord): Promise<{ record: ProjectOutboxRecord; replayed: boolean }>;
  getProjectOutbox(lobbyId: string, projectId: string, operationId: string): Promise<ProjectOutboxRecord | undefined>;
  listProjectOutbox(lobbyId: string, projectId: string): Promise<ProjectOutboxRecord[]>;
  updateProjectOutboxCas(
    lobbyId: string,
    projectId: string,
    operationId: string,
    expectedAssignmentRevision: number,
    updater: (current: ProjectOutboxRecord) => ProjectOutboxRecord,
  ): Promise<ProjectOutboxRecord>;
  consumeProjectReceiptDigest(lobbyId: string, digest: string): Promise<boolean>;
  hasConsumedProjectReceiptDigest(lobbyId: string, digest: string): Promise<boolean>;
  // Phase 47 WP-C — Canonical `project:<id>` Scoped Context Items
  upsertProjectContextItem(item: ProjectContextItem, supersedeItemId?: string | null): Promise<ProjectContextItem>;
  getProjectContextItem(lobbyId: string, projectId: string, itemId: string): Promise<ProjectContextItem | undefined>;
  listProjectContextItems(lobbyId: string, projectId: string): Promise<ProjectContextItem[]>;
  listAllProjectContextItems(): ProjectContextItem[];
  withdrawProjectContextItem(
    lobbyId: string,
    projectId: string,
    itemId: string,
    actorId: string,
    reason: string,
  ): Promise<ProjectContextItem | undefined>;
  getProjectForgeSnapshot(): Record<string, unknown> | null;
  saveProjectForgeSnapshot(snapshot: Record<string, unknown>): void;
  // Phase 48 / Sprint 48.0.1 — Revision-Pinned Reconciled Event Observations
  upsertEventObservation(lobbyId: string, observation: CheckObservationRecord): Promise<CheckObservationRecord>;
  listEventObservations(lobbyId: string, subjectId?: string): Promise<CheckObservationRecord[]>;
  // Phase 56 / Sprint 56.0.1 — Private Per-Operator Process Flow `Mark seen` Markers
  upsertProcessFlowSeenMarker(marker: HostedProcessFlowSeenMarker): Promise<HostedProcessFlowSeenMarker>;
  listProcessFlowSeenMarkers(lobbyId: string, operatorId: string, projectId?: string): Promise<HostedProcessFlowSeenMarker[]>;
  deleteProcessFlowSeenMarkers(
    lobbyId: string,
    filter?: { projectId?: string; operatorId?: string; nodeId?: string },
  ): Promise<number>;
  // Phase 56 / Sprint 56.0.3 — Immutable Scoped Clarification Replies with Atomic Idempotency
  commitProjectClarificationReplyAtomic(
    reply: HostedClarificationReply,
    updatedRequest: LobbyRequest,
  ): Promise<{ reply: HostedClarificationReply; replayed: boolean }>;
  getProjectClarificationReply(
    lobbyId: string,
    projectId: string,
    requestId: string,
    clientRequestId: string,
  ): Promise<HostedClarificationReply | undefined>;
  listProjectClarificationReplies(lobbyId: string, projectId?: string): Promise<HostedClarificationReply[]>;
  // Phase 57 / Sprint 57.0.1 — Human-Owner Accountability, Single-Use Claim Links & /agents Cursor API
  upsertAgentHumanOwnership(record: AgentHumanOwnershipRecord): Promise<AgentHumanOwnershipRecord>;
  getAgentHumanOwnership(lobbyId: string, agentId: string): Promise<AgentHumanOwnershipRecord | undefined>;
  listAgentHumanOwnerships(lobbyId: string): Promise<AgentHumanOwnershipRecord[]>;
  migrateLegacyAgentOwnerships(lobbyId: string, nowIso?: string): Promise<AgentHumanOwnershipRecord[]>;
  createAgentOwnerClaimInvite(invite: AgentOwnerClaimInviteRecord): Promise<AgentOwnerClaimInviteRecord>;
  getAgentOwnerClaimInvite(lobbyId: string, inviteId: string): Promise<AgentOwnerClaimInviteRecord | undefined>;
  getAgentOwnerClaimInviteByTokenHash(tokenSha256: string): Promise<AgentOwnerClaimInviteRecord | undefined>;
  listAgentOwnerClaimInvites(lobbyId: string, agentId?: string): Promise<AgentOwnerClaimInviteRecord[]>;
  revokeAgentOwnerClaimInvite(
    lobbyId: string,
    inviteId: string,
    revokedBy: string,
    nowIso?: string,
  ): Promise<AgentOwnerClaimInviteRecord | undefined>;
  consumeAgentOwnerClaimInviteAtomic(input: {
    lobbyId: string;
    inviteTokenSha256: string;
    claimantHumanId: string;
    nowIso: string;
  }): Promise<{
    ownership: AgentHumanOwnershipRecord;
    invite: AgentOwnerClaimInviteRecord;
    revokedTokenIds: string[];
  }>;
  transferOrRemoveAgentOwnerAtomic(input: {
    lobbyId: string;
    agentId: string;
    mode: 'transfer' | 'remove';
    newOwnerHumanId?: string | null;
    actorId: string;
    nowIso: string;
  }): Promise<{
    ownership: AgentHumanOwnershipRecord;
    revokedTokenIds: string[];
  }>;
  createAgentCursorToken(token: AgentCursorTokenRecord): Promise<AgentCursorTokenRecord>;
  getAgentCursorToken(lobbyId: string, tokenId: string): Promise<AgentCursorTokenRecord | undefined>;
  getAgentCursorTokenByHash(tokenSha256: string): Promise<AgentCursorTokenRecord | undefined>;
  listAgentCursorTokens(lobbyId: string, agentId?: string): Promise<AgentCursorTokenRecord[]>;
  revokeAgentCursorToken(
    lobbyId: string,
    tokenId: string,
    revokedBy: string,
    reason: string,
    nowIso?: string,
  ): Promise<AgentCursorTokenRecord | undefined>;
  revokeAgentCursorTokensForOwner(
    lobbyId: string,
    ownerHumanId: string,
    revokedBy: string,
    reason: string,
    nowIso?: string,
  ): Promise<string[]>;
  appendAgentCursorEvent(
    event: Omit<AgentCursorEventRecord, 'event_seq'>,
    opts?: { maxEventsPerLobby?: number },
  ): Promise<AgentCursorEventRecord>;
  listAgentCursorEventsAfter(
    lobbyId: string,
    afterSeq: number,
    limit: number,
  ): Promise<AgentCursorEventRecord[]>;
  getAgentCursorEventBounds(lobbyId: string): Promise<{ minAvailableSeq: number; latestSeq: number; count: number }>;
  commitAgentCursorMessageAtomic(input: {
    lobbyId: string;
    agentId: string;
    targetId: string;
    operation: string;
    requestId: string;
    payloadSha256: string;
    messageWithoutSeq: Omit<LobbyMessage, 'seq'>;
    createdAt: string;
    maxEventsPerLobby?: number;
  }): Promise<{ message: LobbyMessage; eventSeq: number; replayed: boolean }>;
  getOrCreateCursorMacKey(): string;
  rotateCursorMacKey(): string;

  // Phase 57 (`V9-09`, `V9-11`): Async collaboration & scoped rich artifact attachments
  toggleMessageReaction(input: {
    lobbyId: string;
    threadId: string;
    messageId: string;
    emoji: string;
    actorId: string;
    action: 'add' | 'remove';
    createdAt?: string;
  }): Promise<ThreadReactionRecord[]>;
  listThreadReactions(lobbyId: string, threadId: string): Promise<ThreadReactionRecord[]>;
  listMentionsForLobby(lobbyId: string, limit?: number): Promise<ThreadMentionRecord[]>;
  setThreadSaved(lobbyId: string, threadId: string, actorId: string, saved: boolean, nowIso?: string): Promise<boolean>;
  listSavedThreadsForActor(lobbyId: string, actorId: string): Promise<ThreadSavedPinRecord[]>;
  setThreadNotificationPref(
    lobbyId: string,
    threadId: string,
    actorId: string,
    mode: ThreadNotificationMode,
    nowIso?: string,
  ): Promise<ThreadNotificationPrefRecord>;
  getThreadNotificationPref(lobbyId: string, threadId: string, actorId: string): Promise<ThreadNotificationPrefRecord | undefined>;
  listThreadNotificationPrefsForActor(lobbyId: string, actorId: string): Promise<ThreadNotificationPrefRecord[]>;
  searchLobbyMessages(lobbyId: string, query: string, limit?: number): Promise<LobbyMessage[]>;
  upsertThreadAttachment(attachment: ThreadAttachmentRecord): Promise<ThreadAttachmentRecord>;
  getThreadAttachment(lobbyId: string, threadId: string, attachmentId: string): Promise<ThreadAttachmentRecord | undefined>;
  listThreadAttachments(lobbyId: string, threadId: string): Promise<ThreadAttachmentRecord[]>;
  rebuildMessageSearchIndex(): number;
  getRestoreReconciliationState(lobbyId: string): import('./bucket-snapshot.js').RestoreReconciliationState | null;
  setRestoreReconciliationState(lobbyId: string, state: import('./bucket-snapshot.js').RestoreReconciliationState): void;
}

interface LobbyBucket {
  lobby: LobbySession;
  agents: Map<string, LobbyAgent>;
  messages: LobbyMessage[];
  tasks: Map<string, LobbyTask>;
  events: LobbyEvent[];
  rooms: Map<string, LobbyRoom>;
  seq: number;
}

function defaultGeneralRoom(lobbyId: string, createdAt: string, visibility?: LobbyVisibility): LobbyThread {
  return normalizeLobbyThread(
    {
      room_id: DEFAULT_ROOM_ID,
      thread_id: DEFAULT_ROOM_ID,
      lobby_id: lobbyId,
      name: 'General',
      title: 'General',
      description: 'Default workspace thread',
      visibility: visibility === 'public' ? 'public' : 'workspace',
      assigned_agents: [],
      boss_mode: 'inherit',
      boss_agent_id: null,
      status: 'active',
      revision: 1,
      created_at: createdAt,
      updated_at: createdAt,
      created_by: 'system',
    },
    visibility,
  );
}

/** Process-local store — the default for Local Mode and the standalone Node WS server. */
export class InMemoryLobbyStore implements LobbyStore {
  /** A replay can require a durable snapshot even after a failed background save cleared the timer. */
  flushPendingWrites({ force = false }: { force?: boolean } = {}): void {
    if (!this.saveTimer && !force) return;
    this.saveSync(true);
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
  }
  protected lobbies = new Map<string, LobbyBucket>();

  // New relation storage maps
  private members = new Map<string, LobbyMember>(); // memberId -> LobbyMember
  private integrations = new Map<string, LobbyIntegration>(); // integrationId -> LobbyIntegration
  private secrets = new Map<string, IntegrationSecret>(); // secretId -> IntegrationSecret
  private providerKeys = new Map<string, ProviderKeyConfig>(); // id -> ProviderKeyConfig
  private externalLinks = new Map<string, ExternalIdentityLink>(); // linkId -> ExternalIdentityLink
  private knowledgeBases = new Map<string, KnowledgeBase>(); // lobbyId -> KnowledgeBase
  private agentNicknames = new Map<string, Record<string, string>>(); // lobbyId -> { role: nickname }
  private hostedAgentSpecs = new Map<string, HostedAgentSpec>(); // `${lobbyId}::${role|name}` -> desired hosted agent
  private lobbySessions = new Map<string, LobbyWorkSession>(); // lobbyId -> current shared session branch/PR
  private syncJobs = new Map<string, KnowledgeSyncJob>(); // jobId -> KnowledgeSyncJob
  private nonces = new Map<string, { nonce: string; lobbyId: string; expiresAt: number }>(); // identityRef -> nonce details
  
  // Task Marketplace map storage
  private marketplaceTasks = new Map<string, MarketplaceTask>(); // taskId -> MarketplaceTask
  private bids = new Map<string, TaskBid[]>(); // taskId -> TaskBid[]
  private issuers = new Map<string, ConcordiumIssuerRecord>(); // issuerDid -> ConcordiumIssuerRecord
  protected companionDecisions = new Set<string>();
  protected requests = new Map<string, LobbyRequest>(); // requestId -> LobbyRequest
  private passkeyCredentials = new Map<string, PasskeyCredentialRecord>(); // credentialId -> PasskeyCredentialRecord
  protected projects = new Map<string, ProjectRecord>(); // projectId -> ProjectRecord
  protected projectIdempotency = new Map<string, { projectId: string; createdAt: string }>(); // `${lobbyId}::${scope}::${key}` -> entry
  protected projectPlans = new Map<string, ProjectPlanSpec>(); // `${lobbyId}::${projectId}` -> latest plan
  protected projectOutbox = new Map<string, ProjectOutboxRecord>(); // operationId -> ProjectOutboxRecord
  protected projectConsumedReceipts = new Set<string>(); // `${lobbyId}::${digest}`
  protected projectContextItems = new Map<string, ProjectContextItem>(); // itemId -> ProjectContextItem
  protected projectForgeState: Record<string, unknown> | null = null;
  protected eventObservations = new Map<string, { lobbyId: string; observation: CheckObservationRecord }>(); // `${lobbyId}::${observationId}` -> entry
  protected processFlowSeenMarkers = new Map<string, HostedProcessFlowSeenMarker>(); // JSON([lobby_id, project_id, operator_id, node_id]) -> marker
  protected projectClarificationReplies = new Map<string, HostedClarificationReply>(); // JSON([lobby_id, project_id, request_id, client_request_id]) -> reply
  protected agentHumanOwnerships = new Map<string, AgentHumanOwnershipRecord>(); // JSON([lobby_id, agent_id]) -> record
  protected agentOwnerClaimInvites = new Map<string, AgentOwnerClaimInviteRecord>(); // invite_id -> record
  protected agentCursorTokens = new Map<string, AgentCursorTokenRecord>(); // token_id -> record
  protected agentCursorEvents = new Map<string, AgentCursorEventRecord[]>(); // lobby_id -> ordered events
  protected agentCursorEventNextSeq = new Map<string, number>(); // lobby_id -> latest seq
  protected agentCursorIdempotency = new Map<string, AgentCursorIdempotencyRecord>(); // JSON([lobby_id, agent_id, target_id, operation, request_id]) -> record
  protected cursorMacKey: string | null = null;
  protected threadReactions = new Map<string, ThreadReactionRecord>(); // JSON([lobby_id, message_id, emoji, actor_id]) -> record
  protected threadMentions = new Map<string, ThreadMentionRecord>(); // mention_id -> record
  protected threadSavedPins = new Map<string, ThreadSavedPinRecord>(); // JSON([lobby_id, thread_id, actor_id]) -> record
  protected threadNotificationPrefs = new Map<string, ThreadNotificationPrefRecord>(); // JSON([lobby_id, thread_id, actor_id]) -> record
  protected threadAttachments = new Map<string, ThreadAttachmentRecord>(); // attachment_id -> record
  protected restoreReconciliationStates = new Map<string, import('./bucket-snapshot.js').RestoreReconciliationState>(); // lobby_id -> state

  private saveTimer: NodeJS.Timeout | null = null;

  private hosted = new Map<string, HostedState>();
  private marketplace = new Map<string, MarketplaceState>();

  constructor(protected readonly storeFile = STORE_FILE, skipLoad = false) {
    if (!skipLoad) this.loadSync();
  }

  readHostedState(lobbyId: string): HostedState {
    return structuredClone(this.hosted.get(lobbyId) ?? emptyHostedState());
  }

  hostedLobbyIds(): string[] {
    return [...this.hosted.keys()];
  }

  readMarketplaceState(lobbyId: string): MarketplaceState {
    return structuredClone(this.marketplace.get(lobbyId) ?? emptyMarketplaceState());
  }

  mutateMarketplaceState<T>(lobbyId: string, update: (state: MarketplaceState) => T): T {
    const previous = this.marketplace.get(lobbyId);
    const next = this.readMarketplaceState(lobbyId);
    const result = update(next);
    this.marketplace.set(lobbyId, next);
    try {
      this.saveSync(true);
    } catch (error) {
      if (previous) this.marketplace.set(lobbyId, previous);
      else this.marketplace.delete(lobbyId);
      throw error;
    }
    return structuredClone(result);
  }

  // Synchronous transaction for the single-writer lobby process. Persist before
  // returning so no external operation can race ahead of its reservation.
  mutateHostedState<T>(lobbyId: string, update: (state: HostedState) => T): T {
    const previous = this.hosted.get(lobbyId);
    const next = this.readHostedState(lobbyId);
    const result = update(next);
    this.hosted.set(lobbyId, next);
    try {
      this.saveSync(true);
    } catch (error) {
      if (previous) this.hosted.set(lobbyId, previous);
      else this.hosted.delete(lobbyId);
      throw error;
    }
    return structuredClone(result);
  }

  protected queueSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveSync();
    }, 500);
  }

  protected serializeSnapshot(): Record<string, unknown> {
    const lobbiesSerialized = Array.from(this.lobbies.entries()).map(([id, bucket]) => ({
      id,
      lobby: bucket.lobby,
      agents: Array.from(bucket.agents.entries()),
      messages: bucket.messages,
      tasks: Array.from(bucket.tasks.entries()),
      events: bucket.events,
      rooms: Array.from(bucket.rooms.entries()),
      seq: bucket.seq,
    }));

    return {
      lobbies: lobbiesSerialized,
      hosted: [...this.hosted.entries()],
      marketplace: [...this.marketplace.entries()],
      members: Array.from(this.members.entries()),
      integrations: Array.from(this.integrations.entries()),
      secrets: Array.from(this.secrets.entries()),
      providerKeys: Array.from(this.providerKeys.entries()),
      externalLinks: Array.from(this.externalLinks.entries()),
      knowledgeBases: Array.from(this.knowledgeBases.entries()),
      agentNicknames: Array.from(this.agentNicknames.entries()),
      hostedAgentSpecs: Array.from(this.hostedAgentSpecs.entries()),
      lobbySessions: Array.from(this.lobbySessions.entries()),
      syncJobs: Array.from(this.syncJobs.entries()),
      marketplaceTasks: Array.from(this.marketplaceTasks.entries()),
      bids: Array.from(this.bids.entries()),
      issuers: Array.from(this.issuers.entries()),
      requests: Array.from(this.requests.entries()),
      companionDecisions: [...this.companionDecisions],
      passkeyCredentials: Array.from(this.passkeyCredentials.entries()),
      projects: Array.from(this.projects.entries()),
      projectIdempotency: Array.from(this.projectIdempotency.entries()),
      projectPlans: Array.from(this.projectPlans.entries()),
      projectOutbox: Array.from(this.projectOutbox.entries()),
      projectConsumedReceipts: [...this.projectConsumedReceipts],
      projectContextItems: Array.from(this.projectContextItems.entries()),
      projectForgeState: this.projectForgeState,
      eventObservations: Array.from(this.eventObservations.entries()),
      processFlowSeenMarkers: Array.from(this.processFlowSeenMarkers.entries()),
      projectClarificationReplies: Array.from(this.projectClarificationReplies.entries()),
      agentHumanOwnerships: Array.from(this.agentHumanOwnerships.entries()),
      agentOwnerClaimInvites: Array.from(this.agentOwnerClaimInvites.entries()),
      agentCursorTokens: Array.from(this.agentCursorTokens.entries()),
      agentCursorEvents: Array.from(this.agentCursorEvents.entries()),
      agentCursorEventNextSeq: Array.from(this.agentCursorEventNextSeq.entries()),
      agentCursorIdempotency: Array.from(this.agentCursorIdempotency.entries()),
      threadReactions: Array.from(this.threadReactions.entries()),
      threadMentions: Array.from(this.threadMentions.entries()),
      threadSavedPins: Array.from(this.threadSavedPins.entries()),
      threadNotificationPrefs: Array.from(this.threadNotificationPrefs.entries()),
      threadAttachments: Array.from(this.threadAttachments.entries()),
    };
  }

  protected hydrateSnapshot(data: any): boolean {
    if (!data || typeof data !== 'object') return false;
    let migratedLegacyThreads = false;
    if (Array.isArray(data.hosted)) this.hosted = new Map(data.hosted);
    if (Array.isArray(data.marketplace)) this.marketplace = new Map(data.marketplace);
    if (Array.isArray(data.lobbies)) {
      for (const item of data.lobbies) {
        const lobbyVis = item.lobby?.visibility as LobbyVisibility | undefined;
        const rooms = new Map<string, LobbyRoom>();
        for (const [key, rawRoom] of (item.rooms || []) as Array<[string, LobbyRoom]>) {
          if (!rawRoom?.thread_id || !rawRoom?.boss_mode || !rawRoom?.status) {
            migratedLegacyThreads = true;
          }
          const normalized = normalizeLobbyThread(rawRoom, lobbyVis);
          rooms.set(key || normalized.thread_id, normalized);
        }
        if (!rooms.has(DEFAULT_ROOM_ID)) {
          rooms.set(DEFAULT_ROOM_ID, defaultGeneralRoom(item.id, item.lobby?.created_at || new Date().toISOString(), lobbyVis));
        }
        const messages: LobbyMessage[] = [];
        if (Array.isArray(item.messages)) {
          for (const m of item.messages as LobbyMessage[]) {
            const res = resolveCanonicalMessageThreadId(m);
            if (res.conflict) {
              migratedLegacyThreads = true;
              continue;
            }
            if (m.thread_id !== res.canonicalId || m.room_id !== res.canonicalId) migratedLegacyThreads = true;
            messages.push({ ...m, room_id: res.canonicalId, thread_id: res.canonicalId });
          }
        }
        this.lobbies.set(item.id, {
          lobby: item.lobby,
          agents: new Map(item.agents || []),
          messages,
          tasks: new Map(item.tasks || []),
          events: item.events || [],
          rooms,
          seq: item.seq || 0,
        });
      }
    }
    if (Array.isArray(data.members)) this.members = new Map(data.members);
    if (Array.isArray(data.integrations)) this.integrations = new Map(data.integrations);
    if (Array.isArray(data.secrets)) this.secrets = new Map(data.secrets);
    if (Array.isArray(data.providerKeys)) this.providerKeys = new Map(data.providerKeys);
    if (Array.isArray(data.externalLinks)) this.externalLinks = new Map(data.externalLinks);
    if (Array.isArray(data.knowledgeBases)) this.knowledgeBases = new Map(data.knowledgeBases);
    if (Array.isArray(data.agentNicknames)) this.agentNicknames = new Map(data.agentNicknames);
    if (Array.isArray(data.hostedAgentSpecs)) this.hostedAgentSpecs = new Map(data.hostedAgentSpecs);
    if (Array.isArray(data.lobbySessions)) this.lobbySessions = new Map(data.lobbySessions);
    if (Array.isArray(data.syncJobs)) this.syncJobs = new Map(data.syncJobs);
    if (Array.isArray(data.marketplaceTasks)) this.marketplaceTasks = new Map(data.marketplaceTasks);
    if (Array.isArray(data.bids)) this.bids = new Map(data.bids);
    if (Array.isArray(data.issuers)) this.issuers = new Map(data.issuers);
    if (data.companionDecisions !== undefined) {
      if (!Array.isArray(data.companionDecisions) ||
          !data.companionDecisions.every((d: unknown) => typeof d === 'string' && /^[a-f0-9]{64}$/.test(d))) {
        throw new Error('Invalid companion decision history');
      }
      this.companionDecisions = new Set(data.companionDecisions);
    }
    if (Array.isArray(data.requests)) this.requests = new Map(data.requests);
    if (Array.isArray(data.passkeyCredentials)) this.passkeyCredentials = new Map(data.passkeyCredentials);
    if (Array.isArray(data.projects)) this.projects = new Map(data.projects);
    if (Array.isArray(data.projectIdempotency)) this.projectIdempotency = new Map(data.projectIdempotency);
    if (Array.isArray(data.projectPlans)) this.projectPlans = new Map(data.projectPlans);
    if (Array.isArray(data.projectOutbox)) this.projectOutbox = new Map(data.projectOutbox);
    if (Array.isArray(data.projectConsumedReceipts)) this.projectConsumedReceipts = new Set(data.projectConsumedReceipts);
    if (Array.isArray(data.projectContextItems)) this.projectContextItems = new Map(data.projectContextItems);
    if (data.projectForgeState && typeof data.projectForgeState === 'object') {
      this.projectForgeState = structuredClone(data.projectForgeState);
    }
    if (Array.isArray(data.eventObservations)) {
      this.eventObservations = new Map(data.eventObservations);
    }
    if (Array.isArray(data.processFlowSeenMarkers)) {
      this.processFlowSeenMarkers = new Map(data.processFlowSeenMarkers);
    }
    if (Array.isArray(data.projectClarificationReplies)) {
      this.projectClarificationReplies = new Map(data.projectClarificationReplies);
    }
    if (Array.isArray(data.agentHumanOwnerships)) {
      this.agentHumanOwnerships = new Map(data.agentHumanOwnerships);
    }
    if (Array.isArray(data.agentOwnerClaimInvites)) {
      this.agentOwnerClaimInvites = new Map(data.agentOwnerClaimInvites);
    }
    if (Array.isArray(data.agentCursorTokens)) {
      this.agentCursorTokens = new Map(data.agentCursorTokens);
    }
    if (Array.isArray(data.agentCursorEvents)) {
      this.agentCursorEvents = new Map(data.agentCursorEvents);
    }
    if (Array.isArray(data.agentCursorEventNextSeq)) {
      this.agentCursorEventNextSeq = new Map(data.agentCursorEventNextSeq);
    }
    if (Array.isArray(data.agentCursorIdempotency)) {
      this.agentCursorIdempotency = new Map(data.agentCursorIdempotency);
    }
    if (Array.isArray(data.threadReactions)) {
      this.threadReactions = new Map(data.threadReactions);
    }
    if (Array.isArray(data.threadMentions)) {
      this.threadMentions = new Map(data.threadMentions);
    }
    if (Array.isArray(data.threadSavedPins)) {
      this.threadSavedPins = new Map(data.threadSavedPins);
    }
    if (Array.isArray(data.threadNotificationPrefs)) {
      this.threadNotificationPrefs = new Map(data.threadNotificationPrefs);
    }
    if (Array.isArray(data.threadAttachments)) {
      this.threadAttachments = new Map(data.threadAttachments);
    }
    return migratedLegacyThreads;
  }

  /** Restore the pre-thread-migration backup snapshot if one exists (atomic rollback). */
  restorePreMigrationBackup(): boolean {
    const backup = `${this.storeFile}.pre-thread-migration.bak.json`;
    if (!existsSync(backup)) return false;
    const raw = readFileSync(backup, 'utf-8');
    const temp = `${this.storeFile}.rollback.tmp`;
    const fd = openSync(temp, 'w', 0o600);
    try {
      writeFileSync(fd, raw, 'utf-8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, this.storeFile);
    this.lobbies.clear();
    this.hydrateSnapshot(JSON.parse(raw));
    return true;
  }

  protected saveSync(required = false) {
    try {
      const data = this.serializeSnapshot();
      // Ensure the store directory exists — AGENT_OS_LOBBY_STORE_FILE points at a persistent path
      // outside the git checkout (e.g. the user's home), which may not exist on first write.
      mkdirSync(dirname(this.storeFile), { recursive: true });
      const temp = this.storeFile + '.tmp';
      const fd = openSync(temp, 'w', 0o600);
      try {
        writeFileSync(fd, JSON.stringify(data, null, 2), 'utf-8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, this.storeFile);
    } catch (err) {
      if (required) throw err;
      console.error('[Lobby Store] Failed to save store state to disk:', err);
    }
  }

  protected loadSync() {
    // Seamless migration: when the durable path (e.g. $HOME/.agent-os-lobby) has no store yet but a
    // legacy in-checkout ./lobby-store-db.json exists, load from it once. The next save writes to the
    // durable path, so state carries over the move without a manual copy or another wipe.
    let source = this.storeFile;
    if (!existsSync(source)) {
      const legacy = join(process.cwd(), 'lobby-store-db.json');
      if (this.storeFile === STORE_FILE && legacy !== STORE_FILE && existsSync(legacy)) {
        source = legacy;
        console.log(`[Lobby Store] Migrating state from legacy ${legacy} → ${STORE_FILE}`);
      } else {
        return;
      }
    }
    try {
      const content = readFileSync(source, 'utf-8');
      const data = JSON.parse(content);
      const migrated = this.hydrateSnapshot(data);
      if (migrated) {
        const backup = `${this.storeFile}.pre-thread-migration.bak.json`;
        if (!existsSync(backup)) {
          try {
            mkdirSync(dirname(backup), { recursive: true });
            const fd = openSync(backup, 'w', 0o600);
            try {
              writeFileSync(fd, content, 'utf-8');
              fsyncSync(fd);
            } finally {
              closeSync(fd);
            }
          } catch (bakErr) {
            console.warn('[Lobby Store] Pre-migration backup write failed:', bakErr);
          }
        }
      }
      console.log(`[Lobby Store] Successfully loaded ${this.lobbies.size} lobbies from ${source}`);
    } catch (err) {
      throw new Error('Failed to load lobby store', { cause: err });
    }
  }

  private bucket(lobbyId: string): LobbyBucket | undefined {
    return this.lobbies.get(lobbyId);
  }

  async createLobby(lobby: LobbySession, overwrite = true): Promise<LobbySession> {
    const existing = this.bucket(lobby.lobby_id);
    if (existing && !overwrite) return existing.lobby;
    const rooms = new Map<string, LobbyRoom>();
    rooms.set(DEFAULT_ROOM_ID, defaultGeneralRoom(lobby.lobby_id, lobby.created_at || new Date().toISOString(), lobby.visibility));
    this.lobbies.set(lobby.lobby_id, {
      lobby,
      agents: new Map(),
      messages: [],
      tasks: new Map(),
      events: [],
      rooms,
      seq: lobby.message_seq ?? 0,
    });
    this.queueSave();
    return lobby;
  }

  async getLobby(lobbyId: string): Promise<LobbySession | undefined> {
    return this.bucket(lobbyId)?.lobby;
  }

  async listLobbies(): Promise<LobbySession[]> {
    return [...this.lobbies.values()].map((b) => b.lobby);
  }

  async updateLobby(lobbyId: string, patch: Partial<LobbySession>): Promise<LobbySession | undefined> {
    const b = this.bucket(lobbyId);
    if (!b) return undefined;
    b.lobby = { ...b.lobby, ...patch, updated_at: new Date().toISOString() };
    if (patch.status === 'quarantined' || b.lobby.status === 'quarantined') {
      this.saveSync(true);
    } else {
      this.queueSave();
    }
    return b.lobby;
  }

  async deleteLobby(lobbyId: string): Promise<boolean> {
    if (!this.lobbies.has(lobbyId)) return false;
    this.lobbies.delete(lobbyId);
    for (const [id, m] of this.members) {
      if (m.lobby_id === lobbyId) this.members.delete(id);
    }
    for (const [k, m] of this.processFlowSeenMarkers) {
      if (m.lobby_id === lobbyId) this.processFlowSeenMarkers.delete(k);
    }
    for (const [k, rep] of this.projectClarificationReplies) {
      if (rep.lobby_id === lobbyId) this.projectClarificationReplies.delete(k);
    }
    for (const [k, own] of this.agentHumanOwnerships) {
      if (own.lobby_id === lobbyId) this.agentHumanOwnerships.delete(k);
    }
    for (const [k, inv] of this.agentOwnerClaimInvites) {
      if (inv.lobby_id === lobbyId) this.agentOwnerClaimInvites.delete(k);
    }
    for (const [k, tok] of this.agentCursorTokens) {
      if (tok.lobby_id === lobbyId) this.agentCursorTokens.delete(k);
    }
    this.agentCursorEvents.delete(lobbyId);
    this.agentCursorEventNextSeq.delete(lobbyId);
    for (const [k, idem] of this.agentCursorIdempotency) {
      if (idem.lobby_id === lobbyId) this.agentCursorIdempotency.delete(k);
    }
    for (const [k, r] of this.threadReactions) {
      if (r.lobby_id === lobbyId) this.threadReactions.delete(k);
    }
    for (const [k, m] of this.threadMentions) {
      if (m.lobby_id === lobbyId) this.threadMentions.delete(k);
    }
    for (const [k, p] of this.threadSavedPins) {
      if (p.lobby_id === lobbyId) this.threadSavedPins.delete(k);
    }
    for (const [k, n] of this.threadNotificationPrefs) {
      if (n.lobby_id === lobbyId) this.threadNotificationPrefs.delete(k);
    }
    for (const [k, a] of this.threadAttachments) {
      if (a.lobby_id === lobbyId) this.threadAttachments.delete(k);
    }
    const removedIntegrationIds = new Set<string>();
    for (const [id, i] of this.integrations) {
      if (i.lobby_id === lobbyId) {
        removedIntegrationIds.add(id);
        this.integrations.delete(id);
      }
    }
    if (removedIntegrationIds.size > 0) {
      for (const [id, s] of this.secrets) {
        if (removedIntegrationIds.has(s.integration_id)) this.secrets.delete(id);
      }
    }
    for (const [id, k] of this.providerKeys) {
      if (k.lobby_id === lobbyId) this.providerKeys.delete(id);
    }
    this.knowledgeBases.delete(lobbyId);
    this.agentNicknames.delete(lobbyId);
    for (const [key, spec] of this.hostedAgentSpecs) {
      if (spec.lobby_id === lobbyId || key.startsWith(`${lobbyId}::`)) {
        this.hostedAgentSpecs.delete(key);
      }
    }
    this.lobbySessions.delete(lobbyId);
    for (const [id, job] of this.syncJobs) {
      if (job.lobby_id === lobbyId) this.syncJobs.delete(id);
    }
    for (const [ref, n] of this.nonces) {
      if (n.lobbyId === lobbyId) this.nonces.delete(ref);
    }
    for (const [key, proj] of this.projects) {
      if (proj.lobby_id === lobbyId || key.startsWith(`${lobbyId}::`)) this.projects.delete(key);
    }
    for (const key of [...this.projectIdempotency.keys()]) {
      if (key.startsWith(`${lobbyId}::`)) this.projectIdempotency.delete(key);
    }
    for (const [key, plan] of this.projectPlans) {
      if (plan.lobby_id === lobbyId || key.startsWith(`${lobbyId}::`)) this.projectPlans.delete(key);
    }
    for (const [key, op] of this.projectOutbox) {
      if (op.lobby_id === lobbyId) this.projectOutbox.delete(key);
    }
    for (const key of [...this.projectConsumedReceipts]) {
      if (key.startsWith(`${lobbyId}::`)) this.projectConsumedReceipts.delete(key);
    }
    for (const [key, ci] of this.projectContextItems) {
      if (ci.lobby_id === lobbyId) this.projectContextItems.delete(key);
    }
    for (const [taskId, task] of this.marketplaceTasks) {
      if (task.lobby_id === lobbyId) {
        this.marketplaceTasks.delete(taskId);
        this.bids.delete(taskId);
      }
    }
    for (const [reqId, reqItem] of this.requests) {
      if (reqItem.context?.lobby_id === lobbyId) this.requests.delete(reqId);
    }
    for (const [pid, proj] of this.projects) {
      if (proj.lobby_id === lobbyId) this.projects.delete(pid);
    }
    for (const key of this.projectIdempotency.keys()) {
      if (key.startsWith(`${lobbyId}::`)) this.projectIdempotency.delete(key);
    }
    this.hosted.delete(lobbyId);
    this.marketplace.delete(lobbyId);
    this.saveSync(true);
    return true;
  }

  async claimLobbyOwner(lobbyId: string, owner: LobbyMember): Promise<boolean> {
    const bucket = this.bucket(lobbyId);
    if (!bucket) return false;
    const current = bucket.lobby.created_by;
    if (current && current !== 'system' && current !== 'web-user') return false;
    bucket.lobby = { ...bucket.lobby, created_by: owner.identity_ref, updated_at: new Date().toISOString() };
    this.members.set(owner.id, owner);
    this.queueSave();
    return true;
  }

  async addAgent(lobbyId: string, agent: LobbyAgent): Promise<void> {
    this.bucket(lobbyId)?.agents.set(agent.agent_id, agent);
    this.queueSave();
  }

  async getAgent(lobbyId: string, agentId: string): Promise<LobbyAgent | undefined> {
    return this.bucket(lobbyId)?.agents.get(agentId);
  }

  async updateAgent(lobbyId: string, agentId: string, patch: Partial<LobbyAgent>): Promise<LobbyAgent | undefined> {
    const a = this.bucket(lobbyId)?.agents.get(agentId);
    if (!a) return undefined;
    const updated = { ...a, ...patch, last_seen: patch.last_seen ?? new Date().toISOString() };
    this.bucket(lobbyId)!.agents.set(agentId, updated);
    this.queueSave();
    return updated;
  }

  async removeAgent(lobbyId: string, agentId: string): Promise<void> {
    this.bucket(lobbyId)?.agents.delete(agentId);
    this.queueSave();
  }

  async roster(lobbyId: string): Promise<LobbyAgent[]> {
    return [...(this.bucket(lobbyId)?.agents.values() ?? [])].sort((a, b) =>
      a.registered_at.localeCompare(b.registered_at),
    );
  }

  async nextSeq(lobbyId: string): Promise<number> {
    const b = this.bucket(lobbyId);
    if (!b) return 0;
    b.seq += 1;
    b.lobby.message_seq = b.seq;
    this.queueSave();
    return b.seq;
  }

  protected recordAppendedMessageCursorEvent(lobbyId: string, normalized: LobbyMessage): void {
    const maxEvents = 2000;
    const nextSeq = (this.agentCursorEventNextSeq.get(lobbyId) ?? 0) + 1;
    this.agentCursorEventNextSeq.set(lobbyId, nextSeq);
    const full: AgentCursorEventRecord = {
      lobby_id: lobbyId,
      event_seq: nextSeq,
      room_id: normalized.room_id ?? DEFAULT_ROOM_ID,
      thread_id: normalized.thread_id ?? normalized.room_id ?? DEFAULT_ROOM_ID,
      event_type: 'message',
      resource_id: normalized.message_id,
      actor_id: normalized.from_agent_id,
      created_at: normalized.created_at,
      payload: { message: normalized },
    };
    const list = this.agentCursorEvents.get(lobbyId) ?? [];
    list.push(full);
    if (list.length > maxEvents) list.splice(0, list.length - maxEvents);
    this.agentCursorEvents.set(lobbyId, list);
  }

  protected recordExtractedMentionsInMemory(lobbyId: string, normalized: LobbyMessage): ThreadMentionRecord[] {
    const tokens = extractMentionTokens(normalized.content);
    if (tokens.length === 0) return [];
    const created: ThreadMentionRecord[] = [];
    const threadId = normalized.thread_id ?? normalized.room_id ?? DEFAULT_ROOM_ID;
    const snippet = String(normalized.content ?? '').slice(0, 200);
    for (const tok of tokens) {
      const rec: ThreadMentionRecord = {
        mention_id: `mnt_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        lobby_id: lobbyId,
        thread_id: threadId,
        message_id: normalized.message_id,
        mentioned_principal: tok,
        author_id: normalized.from_agent_id,
        snippet,
        created_at: normalized.created_at,
      };
      this.threadMentions.set(rec.mention_id, rec);
      created.push(rec);
    }
    return created;
  }

  async appendMessage(lobbyId: string, message: LobbyMessage): Promise<void> {
    const res = resolveCanonicalMessageThreadId(message);
    if (res.conflict) {
      throw new Error(
        `THREAD_ROOM_MISMATCH: Conflicting message thread_id ("${res.originalThreadId}") and room_id ("${res.originalRoomId}").`,
      );
    }
    const scope = res.canonicalId;
    const normalized: LobbyMessage = { ...message, room_id: scope, thread_id: scope };
    this.bucket(lobbyId)?.messages.push(normalized);
    this.recordAppendedMessageCursorEvent(lobbyId, normalized);
    this.recordExtractedMentionsInMemory(lobbyId, normalized);
    this.queueSave();
  }

  async listMessages(lobbyId: string, roomId?: string): Promise<LobbyMessage[]> {
    const all = this.bucket(lobbyId)?.messages ?? [];
    const out: LobbyMessage[] = [];
    for (const m of all) {
      const res = resolveCanonicalMessageThreadId(m);
      if (res.conflict || res.canonicalId.startsWith(CONFLICT_ROOM_PREFIX)) continue;
      if (roomId && res.canonicalId !== roomId) continue;
      out.push({ ...m, room_id: res.canonicalId, thread_id: res.canonicalId });
    }
    return out;
  }

  async getThreadMessageStats(lobbyId: string): Promise<Map<string, ThreadMessageStats>> {
    const all = this.bucket(lobbyId)?.messages ?? [];
    const stats = new Map<string, ThreadMessageStats & { latestSeq: number }>();
    for (const m of all) {
      const res = resolveCanonicalMessageThreadId(m);
      if (res.conflict || res.canonicalId.startsWith(CONFLICT_ROOM_PREFIX)) continue;
      const tid = res.canonicalId;
      const cur = stats.get(tid);
      if (!cur) {
        stats.set(tid, {
          messageCount: 1,
          latestSeq: m.seq,
          latestPreview: String(m.content || '').slice(0, 140),
          latestAt: m.created_at,
        });
      } else {
        cur.messageCount += 1;
        if (m.seq >= cur.latestSeq) {
          cur.latestSeq = m.seq;
          cur.latestPreview = String(m.content || '').slice(0, 140);
          cur.latestAt = m.created_at;
        }
      }
    }
    const out = new Map<string, ThreadMessageStats>();
    for (const [tid, s] of stats) {
      out.set(tid, { messageCount: s.messageCount, latestPreview: s.latestPreview, latestAt: s.latestAt });
    }
    return out;
  }

  async listThreadMessagesPage(
    lobbyId: string,
    threadId: string,
    opts: { limit: number; beforeSeq?: number | null; afterSeq?: number | null },
  ): Promise<ThreadMessagePageResult> {
    if (!threadId || threadId.startsWith(CONFLICT_ROOM_PREFIX)) {
      return { messages: [], total: 0, hasOlder: false, hasNewer: false };
    }
    const limit = Math.max(1, Math.floor(opts.limit));
    const beforeSeq = opts.beforeSeq ?? null;
    const afterSeq = opts.afterSeq ?? null;
    const raw = this.bucket(lobbyId)?.messages ?? [];
    const threadMsgs: LobbyMessage[] = [];
    let isSorted = true;
    let prevSeq = -Infinity;
    for (const m of raw) {
      const res = resolveCanonicalMessageThreadId(m);
      if (res.conflict || res.canonicalId !== threadId) continue;
      if (m.seq < prevSeq) isSorted = false;
      prevSeq = m.seq;
      threadMsgs.push({ ...m, room_id: res.canonicalId, thread_id: res.canonicalId });
    }
    if (!isSorted) threadMsgs.sort((a, b) => a.seq - b.seq);
    const total = threadMsgs.length;
    let slice = threadMsgs;
    if (beforeSeq !== null) slice = slice.filter((m) => m.seq < beforeSeq);
    if (afterSeq !== null) slice = slice.filter((m) => m.seq > afterSeq);

    if (afterSeq !== null && beforeSeq === null) {
      const page = slice.slice(0, limit);
      const hasNewer = slice.length > page.length;
      const hasOlder = total > 0 && page.length > 0 && page[0]!.seq > threadMsgs[0]!.seq;
      return { messages: page, total, hasOlder, hasNewer };
    }
    const page = slice.length > limit ? slice.slice(-limit) : slice;
    const hasOlder = slice.length > page.length;
    const hasNewer = beforeSeq !== null && total > 0 && threadMsgs[total - 1]!.seq >= beforeSeq;
    return { messages: page, total, hasOlder, hasNewer };
  }

  async clearMessages(lobbyId: string, roomId?: string): Promise<void> {
    const b = this.bucket(lobbyId);
    if (b) {
      b.messages = roomId ? b.messages.filter((m) => (m.thread_id ?? m.room_id ?? DEFAULT_ROOM_ID) !== roomId) : [];
      this.queueSave();
    }
  }

  async upsertRoom(room: LobbyRoom): Promise<LobbyRoom> {
    const b = this.bucket(room.lobby_id);
    if (!b) throw new Error(`unknown lobby: ${room.lobby_id}`);
    const normalized = normalizeLobbyThread(room, b.lobby.visibility);
    b.rooms.set(normalized.thread_id, normalized);
    this.queueSave();
    return normalized;
  }

  async getRoom(lobbyId: string, roomId: string): Promise<LobbyRoom | undefined> {
    const b = this.bucket(lobbyId);
    if (!b) return undefined;
    const raw = b.rooms.get(roomId);
    if (!raw) return undefined;
    return normalizeLobbyThread(raw, b.lobby.visibility);
  }

  async listRooms(lobbyId: string): Promise<LobbyRoom[]> {
    const b = this.bucket(lobbyId);
    if (!b) return [];
    if (!b.rooms.has(DEFAULT_ROOM_ID)) {
      b.rooms.set(DEFAULT_ROOM_ID, defaultGeneralRoom(lobbyId, b.lobby.created_at || new Date().toISOString(), b.lobby.visibility));
    }
    return [...b.rooms.values()].map((r) => normalizeLobbyThread(r, b.lobby.visibility));
  }

  async deleteRoom(lobbyId: string, roomId: string): Promise<boolean> {
    if (roomId === DEFAULT_ROOM_ID) return false;
    const deleted = this.bucket(lobbyId)?.rooms.delete(roomId) ?? false;
    if (deleted) this.queueSave();
    return deleted;
  }

  async upsertTask(task: LobbyTask): Promise<void> {
    this.bucket(task.lobby_id)?.tasks.set(task.task_id, task);
    this.queueSave();
  }

  async getTask(lobbyId: string, taskId: string): Promise<LobbyTask | undefined> {
    return this.bucket(lobbyId)?.tasks.get(taskId);
  }

  async listTasks(lobbyId: string): Promise<LobbyTask[]> {
    return [...(this.bucket(lobbyId)?.tasks.values() ?? [])].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  }

  async deleteTask(lobbyId: string, taskId: string): Promise<boolean> {
    const deleted = this.bucket(lobbyId)?.tasks.delete(taskId) ?? false;
    if (deleted) this.queueSave();
    return deleted;
  }

  async appendEvent(event: LobbyEvent): Promise<void> {
    this.bucket(event.lobby_id)?.events.push(event);
    this.queueSave();
  }

  async listEvents(lobbyId: string): Promise<LobbyEvent[]> {
    return this.bucket(lobbyId)?.events ?? [];
  }

  // --- New DB Model implementations ---
  async addMember(member: LobbyMember): Promise<LobbyMember> {
    this.members.set(member.id, member);
    this.queueSave();
    return member;
  }

  async getMember(lobbyId: string, identityRef: string): Promise<LobbyMember | undefined> {
    return [...this.members.values()].find((m) => m.lobby_id === lobbyId && m.identity_ref === identityRef);
  }

  async listMembers(lobbyId: string): Promise<LobbyMember[]> {
    return [...this.members.values()].filter((m) => m.lobby_id === lobbyId);
  }

  async updateMember(lobbyId: string, memberId: string, patch: Partial<LobbyMember>): Promise<LobbyMember | undefined> {
    const m = this.members.get(memberId);
    if (!m || m.lobby_id !== lobbyId) return undefined;
    const updated = { ...m, ...patch };
    this.members.set(memberId, updated);
    this.queueSave();
    return updated;
  }

  async addIntegration(integration: LobbyIntegration): Promise<LobbyIntegration> {
    this.integrations.set(integration.id, integration);
    this.queueSave();
    return integration;
  }

  async getIntegration(lobbyId: string, provider: 'slack' | 'github' | 'google_drive' | 'discord' | 'telegram' | 'supabase' | 'dreambase'): Promise<LobbyIntegration | undefined> {
    return [...this.integrations.values()].find((i) => i.lobby_id === lobbyId && i.provider === provider && i.status === 'active');
  }

  async listIntegrations(lobbyId: string): Promise<LobbyIntegration[]> {
    return [...this.integrations.values()].filter((i) => i.lobby_id === lobbyId);
  }

  async updateIntegration(lobbyId: string, integrationId: string, patch: Partial<LobbyIntegration>): Promise<LobbyIntegration | undefined> {
    const i = this.integrations.get(integrationId);
    if (!i || i.lobby_id !== lobbyId) return undefined;
    const updated = { ...i, ...patch, updated_at: new Date().toISOString() };
    this.integrations.set(integrationId, updated);
    this.queueSave();
    return updated;
  }

  async addSecret(secret: IntegrationSecret): Promise<IntegrationSecret> {
    this.secrets.set(secret.id, secret);
    this.queueSave();
    return secret;
  }

  async getSecret(integrationId: string, secretType: string): Promise<IntegrationSecret | undefined> {
    return [...this.secrets.values()].find((s) => s.integration_id === integrationId && s.secret_type === secretType && !s.revoked_at);
  }

  async updateSecret(secretId: string, patch: Partial<IntegrationSecret>): Promise<IntegrationSecret | undefined> {
    const s = this.secrets.get(secretId);
    if (!s) return undefined;
    const updated = { ...s, ...patch };
    this.secrets.set(secretId, updated);
    this.queueSave();
    return updated;
  }

  async putProviderKey(config: ProviderKeyConfig): Promise<ProviderKeyConfig> {
    // Upsert: one active config per (lobby, agent_ref, provider). Revoke any existing match first.
    const scope = config.agent_ref ?? null;
    for (const [id, k] of this.providerKeys) {
      if (k.lobby_id === config.lobby_id && (k.agent_ref ?? null) === scope && k.provider === config.provider && !k.revoked_at) {
        this.providerKeys.delete(id);
      }
    }
    this.providerKeys.set(config.id, config);
    this.queueSave();
    return config;
  }

  async getProviderKey(lobbyId: string, provider: string, agentRef?: string | null): Promise<ProviderKeyConfig | undefined> {
    const active = (k: ProviderKeyConfig) => k.lobby_id === lobbyId && k.provider === provider && !k.revoked_at;
    if (agentRef) {
      const override = [...this.providerKeys.values()].find((k) => active(k) && k.agent_ref === agentRef);
      if (override) return override;
    }
    return [...this.providerKeys.values()].find((k) => active(k) && (k.agent_ref === null || k.agent_ref === undefined));
  }

  async listProviderKeys(lobbyId: string): Promise<ProviderKeyConfig[]> {
    return [...this.providerKeys.values()].filter((k) => k.lobby_id === lobbyId && !k.revoked_at);
  }

  async revokeProviderKey(lobbyId: string, id: string): Promise<ProviderKeyConfig | undefined> {
    const k = this.providerKeys.get(id);
    if (!k || k.lobby_id !== lobbyId) return undefined;
    const updated = { ...k, revoked_at: new Date().toISOString() };
    this.providerKeys.set(id, updated);
    this.queueSave();
    return updated;
  }

  async linkExternalIdentity(link: ExternalIdentityLink): Promise<ExternalIdentityLink> {
    this.externalLinks.set(link.id, link);
    this.queueSave();
    return link;
  }

  async getExternalIdentityLink(provider: string, externalUserId: string): Promise<ExternalIdentityLink | undefined> {
    return [...this.externalLinks.values()].find((l) => l.provider === provider && l.external_user_id === externalUserId && !l.revoked_at);
  }

  async upsertKnowledgeBase(kb: KnowledgeBase): Promise<KnowledgeBase> {
    this.knowledgeBases.set(kb.lobby_id, kb);
    this.queueSave();
    return kb;
  }

  async getAgentNicknames(lobbyId: string): Promise<Record<string, string>> {
    return this.agentNicknames.get(lobbyId) ?? {};
  }

  async setAgentNickname(lobbyId: string, role: string, nickname: string): Promise<Record<string, string>> {
    const map = { ...(this.agentNicknames.get(lobbyId) ?? {}) };
    const clean = nickname.trim();
    if (clean) map[role] = clean.slice(0, 60); else delete map[role];
    this.agentNicknames.set(lobbyId, map);
    this.queueSave();
    return map;
  }

  async putHostedAgentSpec(spec: HostedAgentSpec): Promise<void> {
    this.hostedAgentSpecs.set(hostedAgentSpecKey(spec.lobby_id, spec.agent_role || spec.name), spec);
    this.queueSave();
  }

  async listHostedAgentSpecs(lobbyId: string): Promise<HostedAgentSpec[]> {
    return [...this.hostedAgentSpecs.values()].filter((s) => s.lobby_id === lobbyId);
  }

  async listAllHostedAgentSpecs(): Promise<HostedAgentSpec[]> {
    return [...this.hostedAgentSpecs.values()];
  }

  async removeHostedAgentSpec(lobbyId: string, roleOrName: string): Promise<void> {
    if (this.hostedAgentSpecs.delete(hostedAgentSpecKey(lobbyId, roleOrName))) this.queueSave();
  }

  async getLobbySession(lobbyId: string): Promise<LobbyWorkSession | undefined> {
    return this.lobbySessions.get(lobbyId);
  }

  async setLobbySession(lobbyId: string, session: LobbyWorkSession): Promise<void> {
    this.lobbySessions.set(lobbyId, session);
    this.queueSave();
  }

  async getKnowledgeBase(lobbyId: string): Promise<KnowledgeBase | undefined> {
    return this.knowledgeBases.get(lobbyId);
  }

  async upsertKnowledgeSyncJob(job: KnowledgeSyncJob): Promise<KnowledgeSyncJob> {
    this.syncJobs.set(job.id, job);
    this.queueSave();
    return job;
  }

  async getKnowledgeSyncJob(jobId: string): Promise<KnowledgeSyncJob | undefined> {
    return this.syncJobs.get(jobId);
  }

  async listKnowledgeSyncJobs(lobbyId: string): Promise<KnowledgeSyncJob[]> {
    return [...this.syncJobs.values()].filter((j) => j.lobby_id === lobbyId);
  }

  private walletChallenges = new Map<string, WalletChallenge>(); // challengeId -> challenge
  private passkeyChallenges = new Map<string, PasskeyChallenge>(); // challengeId -> PasskeyChallenge

  async saveWalletChallenge(challenge: WalletChallenge): Promise<void> {
    this.walletChallenges.set(challenge.id, challenge);
  }

  async consumeWalletChallenge(id: string): Promise<WalletChallenge | undefined> {
    const c = this.walletChallenges.get(id);
    this.walletChallenges.delete(id); // single-use: gone whether or not it verifies
    return c;
  }

  async savePasskeyChallenge(challenge: PasskeyChallenge): Promise<void> {
    if (this.passkeyChallenges.size > 2000) {
      const now = Date.now();
      for (const [key, value] of this.passkeyChallenges) {
        if (value.expires_at <= now) this.passkeyChallenges.delete(key);
      }
    }
    this.passkeyChallenges.set(challenge.id, challenge);
  }

  async consumePasskeyChallenge(id: string): Promise<PasskeyChallenge | undefined> {
    const c = this.passkeyChallenges.get(id);
    this.passkeyChallenges.delete(id);
    return c;
  }

  async putPasskeyCredential(cred: PasskeyCredentialRecord): Promise<PasskeyCredentialRecord> {
    this.passkeyCredentials.set(cred.credential_id, { ...cred });
    this.saveSync(true);
    return cred;
  }

  async getPasskeyCredential(credentialId: string): Promise<PasskeyCredentialRecord | undefined> {
    const cred = this.passkeyCredentials.get(credentialId);
    if (!cred || cred.revoked_at) return undefined;
    return { ...cred };
  }

  async listPasskeyCredentialsByOwner(ownerDid: string): Promise<PasskeyCredentialRecord[]> {
    return [...this.passkeyCredentials.values()]
      .filter((c) => !c.revoked_at && c.owner_did === ownerDid)
      .map((c) => ({ ...c }));
  }

  async deletePasskeyCredential(credentialId: string): Promise<boolean> {
    const existed = this.passkeyCredentials.delete(credentialId);
    if (existed) this.saveSync(true);
    return existed;
  }

  async saveNonce(identityRef: string, lobbyId: string, nonce: string, expiresAt: number): Promise<void> {
    this.nonces.set(identityRef, { nonce, lobbyId, expiresAt });
  }

  async getNonce(identityRef: string): Promise<{ nonce: string; lobbyId: string; expiresAt: number } | undefined> {
    return this.nonces.get(identityRef);
  }

  async deleteNonce(identityRef: string): Promise<void> {
    this.nonces.delete(identityRef);
  }

  // Task Marketplace implementation
  async createMarketplaceTask(task: MarketplaceTask): Promise<MarketplaceTask> {
    this.marketplaceTasks.set(task.id, task);
    this.queueSave();
    return task;
  }

  async getMarketplaceTask(lobbyId: string, taskId: string): Promise<MarketplaceTask | undefined> {
    const t = this.marketplaceTasks.get(taskId);
    if (!t || t.lobby_id !== lobbyId) return undefined;
    return t;
  }

  async listMarketplaceTasks(lobbyId: string): Promise<MarketplaceTask[]> {
    return [...this.marketplaceTasks.values()].filter((t) => t.lobby_id === lobbyId);
  }

  async updateMarketplaceTask(lobbyId: string, taskId: string, patch: Partial<MarketplaceTask>): Promise<MarketplaceTask | undefined> {
    const t = this.marketplaceTasks.get(taskId);
    if (!t || t.lobby_id !== lobbyId) return undefined;
    const updated = { ...t, ...patch, updated_at: new Date().toISOString() };
    this.marketplaceTasks.set(taskId, updated);
    this.queueSave();
    return updated;
  }

  async deleteMarketplaceTask(lobbyId: string, taskId: string): Promise<void> {
    this.marketplaceTasks.delete(taskId);
    this.queueSave();
  }

  async addTaskBid(bid: TaskBid): Promise<TaskBid> {
    const list = this.bids.get(bid.task_id) ?? [];
    list.push(bid);
    this.bids.set(bid.task_id, list);
    this.queueSave();
    return bid;
  }

  async listTaskBids(taskId: string): Promise<TaskBid[]> {
    return this.bids.get(taskId) ?? [];
  }

  async registerIssuer(issuer: ConcordiumIssuerRecord): Promise<ConcordiumIssuerRecord> {
    this.issuers.set(issuer.issuer_did, issuer);
    this.queueSave();
    return issuer;
  }

  async getIssuer(issuerDid: string): Promise<ConcordiumIssuerRecord | undefined> {
    return this.issuers.get(issuerDid);
  }

  protected isCurrentCompanionRequest(request: LobbyRequest): boolean {
    // A status or terms update replaces the request object. Recheck after the asynchronous signature check.
    return this.requests.get(request.request_id) === request &&
      (request.status === 'pending' || request.status === 'quorum_pending');
  }

  recordCompanionDecision(request: LobbyRequest, digest: string): 'recorded' | 'duplicate' | 'stale' {
    if (!this.isCurrentCompanionRequest(request)) return 'stale';
    if (this.companionDecisions.has(digest)) return 'duplicate';
    this.companionDecisions.add(digest);
    try {
      this.saveSync(true);
      return 'recorded';
    } catch (error) {
      this.companionDecisions.delete(digest);
      throw error;
    }
  }

  async createLobbyRequest(request: LobbyRequest): Promise<LobbyRequest> {
    // Map requests to include lobby_id context when it is set by connection
    this.requests.set(request.request_id, request);
    this.queueSave();
    return request;
  }

  async getLobbyRequest(lobbyId: string, requestId: string): Promise<LobbyRequest | undefined> {
    const r = this.requests.get(requestId);
    if (!r) return undefined;
    const reqLobbyId = typeof r.context?.lobby_id === 'string' && r.context.lobby_id.trim() ? r.context.lobby_id.trim() : null;
    if (reqLobbyId && reqLobbyId !== lobbyId) return undefined;
    if (r.project_id && reqLobbyId !== lobbyId) return undefined;
    return r;
  }

  async listLobbyRequests(lobbyId: string): Promise<LobbyRequest[]> {
    // In in-process memory, return requests corresponding to this lobby. If request has no lobby context, default it.
    return [...this.requests.values()].filter(r => !r.context?.lobby_id || r.context.lobby_id === lobbyId);
  }

  async updateLobbyRequest(lobbyId: string, requestId: string, patch: Partial<LobbyRequest>): Promise<LobbyRequest | undefined> {
    const r = this.requests.get(requestId);
    if (!r) return undefined;
    const updated = { ...r, ...patch, updated_at: new Date().toISOString() };
    this.requests.set(requestId, updated);
    this.queueSave();
    return updated;
  }

  // ── Phase 47 / Sprint 47.0.0 (WP-A) — Transactional Project Persistence ──

  async createProjectAtomic(
    project: ProjectRecord,
    rootThread: LobbyThread,
    idempotencyKey?: string,
  ): Promise<{ project: ProjectRecord; rootThread: LobbyThread; replayed: boolean }> {
    const b = this.bucket(project.lobby_id);
    if (!b) throw new ProjectStoreError('LOBBY_NOT_FOUND', `Lobby "${project.lobby_id}" not found.`, 404);
    const trimmedKey = idempotencyKey?.trim();
    const scopedKey = trimmedKey ? `${project.lobby_id}::create::${trimmedKey}` : null;
    if (scopedKey) {
      const hit = this.projectIdempotency.get(scopedKey);
      if (hit) {
        const existing = this.projects.get(hit.projectId);
        const existingRoot = existing ? b.rooms.get(existing.root_thread_id) : undefined;
        if (existing && existingRoot) {
          return {
            project: structuredClone(existing),
            rootThread: normalizeLobbyThread(structuredClone(existingRoot), b.lobby.visibility),
            replayed: true,
          };
        }
      }
    }
    if (this.projects.has(project.project_id)) {
      throw new ProjectStoreError('PROJECT_ALREADY_EXISTS', `Project "${project.project_id}" already exists.`, 409);
    }
    if (b.rooms.has(rootThread.thread_id)) {
      throw new ProjectStoreError('ROOT_THREAD_CONFLICT', `Root thread "${rootThread.thread_id}" already exists.`, 409);
    }
    const normalizedRoot = normalizeLobbyThread(
      { ...rootThread, lobby_id: project.lobby_id, project_id: project.project_id, thread_role: 'project_root', thread_depth: 0, parent_thread_id: null },
      b.lobby.visibility,
    );
    const storedProject = structuredClone(project);
    this.projects.set(storedProject.project_id, storedProject);
    b.rooms.set(normalizedRoot.thread_id, normalizedRoot);
    if (scopedKey) {
      this.projectIdempotency.set(scopedKey, { projectId: storedProject.project_id, createdAt: storedProject.created_at });
    }
    try {
      this.saveSync(true);
    } catch (err) {
      this.projects.delete(storedProject.project_id);
      b.rooms.delete(normalizedRoot.thread_id);
      if (scopedKey) this.projectIdempotency.delete(scopedKey);
      throw err;
    }
    return { project: structuredClone(storedProject), rootThread: structuredClone(normalizedRoot), replayed: false };
  }

  async getProject(lobbyId: string, projectId: string): Promise<ProjectRecord | undefined> {
    const p = this.projects.get(projectId);
    if (!p || p.lobby_id !== lobbyId) return undefined;
    return structuredClone(p);
  }

  async listProjects(lobbyId: string): Promise<ProjectRecord[]> {
    return [...this.projects.values()]
      .filter((p) => p.lobby_id === lobbyId)
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .map((p) => structuredClone(p));
  }

  async updateProjectCas(
    lobbyId: string,
    projectId: string,
    expectedRevision: number,
    updater: (current: ProjectRecord) => ProjectRecord,
  ): Promise<ProjectRecord> {
    const existing = this.projects.get(projectId);
    if (!existing || existing.lobby_id !== lobbyId) {
      throw new ProjectStoreError('PROJECT_NOT_FOUND', `Project "${projectId}" not found.`, 404);
    }
    if (existing.revision !== expectedRevision) {
      throw new ProjectStoreError(
        'PROJECT_CONFLICT_CAS',
        `Stale project revision ${expectedRevision}; current revision is ${existing.revision}.`,
        409,
      );
    }
    const next = structuredClone(updater(structuredClone(existing)));
    next.project_id = existing.project_id;
    next.lobby_id = existing.lobby_id;
    next.root_thread_id = existing.root_thread_id;
    next.revision = existing.revision + 1;
    next.updated_at = new Date().toISOString();
    this.projects.set(projectId, next);
    try {
      this.saveSync(true);
    } catch (err) {
      this.projects.set(projectId, existing);
      throw err;
    }
    return structuredClone(next);
  }

  async createProjectChildThreadAtomic(
    lobbyId: string,
    projectId: string,
    thread: LobbyThread,
    expectedProjectRevision?: number,
  ): Promise<{ project: ProjectRecord; thread: LobbyThread }> {
    const b = this.bucket(lobbyId);
    if (!b) throw new ProjectStoreError('LOBBY_NOT_FOUND', `Lobby "${lobbyId}" not found.`, 404);
    const existing = this.projects.get(projectId);
    if (!existing || existing.lobby_id !== lobbyId) {
      throw new ProjectStoreError('PROJECT_NOT_FOUND', `Project "${projectId}" not found.`, 404);
    }
    if (existing.status === 'archived') {
      throw new ProjectStoreError('PROJECT_ARCHIVED', `Project "${projectId}" is archived.`, 409);
    }
    if (expectedProjectRevision !== undefined && existing.revision !== expectedProjectRevision) {
      throw new ProjectStoreError('PROJECT_CONFLICT_CAS', `Stale project revision ${expectedProjectRevision}.`, 409);
    }
    if (b.rooms.has(thread.thread_id)) {
      throw new ProjectStoreError('THREAD_ALREADY_EXISTS', `Thread "${thread.thread_id}" already exists.`, 409);
    }
    const normalized = normalizeLobbyThread(
      { ...thread, lobby_id: lobbyId, project_id: projectId, thread_role: 'project_child' },
      b.lobby.visibility,
    );
    const nextProject: ProjectRecord = {
      ...existing,
      revision: existing.revision + 1,
      updated_at: new Date().toISOString(),
    };
    b.rooms.set(normalized.thread_id, normalized);
    this.projects.set(projectId, nextProject);
    try {
      this.saveSync(true);
    } catch (err) {
      b.rooms.delete(normalized.thread_id);
      this.projects.set(projectId, existing);
      throw err;
    }
    return { project: structuredClone(nextProject), thread: structuredClone(normalized) };
  }

  async attachThreadToProjectAtomic(
    lobbyId: string,
    projectId: string,
    threadId: string,
    expectedProjectRevision: number,
    expectedThreadRevision: number,
    updatedThread: LobbyThread,
  ): Promise<{ project: ProjectRecord; thread: LobbyThread }> {
    const b = this.bucket(lobbyId);
    if (!b) throw new ProjectStoreError('LOBBY_NOT_FOUND', `Lobby "${lobbyId}" not found.`, 404);
    const existingProject = this.projects.get(projectId);
    if (!existingProject || existingProject.lobby_id !== lobbyId) {
      throw new ProjectStoreError('PROJECT_NOT_FOUND', `Project "${projectId}" not found.`, 404);
    }
    if (existingProject.status === 'archived') {
      throw new ProjectStoreError('PROJECT_ARCHIVED', `Project "${projectId}" is archived.`, 409);
    }
    if (existingProject.revision !== expectedProjectRevision) {
      throw new ProjectStoreError('PROJECT_CONFLICT_CAS', `Stale project revision ${expectedProjectRevision}.`, 409);
    }
    const existingRoom = b.rooms.get(threadId);
    if (!existingRoom) {
      throw new ProjectStoreError('THREAD_NOT_FOUND', `Thread "${threadId}" not found.`, 404);
    }
    const existingThread = normalizeLobbyThread(existingRoom, b.lobby.visibility);
    if (existingThread.revision !== expectedThreadRevision) {
      throw new ProjectStoreError('THREAD_REVISION_CONFLICT', `Stale thread revision ${expectedThreadRevision}.`, 409);
    }
    const nextThread = normalizeLobbyThread(
      { ...updatedThread, lobby_id: lobbyId, room_id: threadId, thread_id: threadId, revision: existingThread.revision + 1, updated_at: new Date().toISOString() },
      b.lobby.visibility,
    );
    const nextProject: ProjectRecord = {
      ...existingProject,
      revision: existingProject.revision + 1,
      updated_at: new Date().toISOString(),
    };
    b.rooms.set(threadId, nextThread);
    this.projects.set(projectId, nextProject);
    try {
      this.saveSync(true);
    } catch (err) {
      b.rooms.set(threadId, existingRoom);
      this.projects.set(projectId, existingProject);
      throw err;
    }
    return { project: structuredClone(nextProject), thread: structuredClone(nextThread) };
  }

  async saveProjectPlan(plan: ProjectPlanSpec): Promise<ProjectPlanSpec> {
    const key = `${plan.lobby_id}::${plan.project_id}`;
    const clone = structuredClone(plan);
    this.projectPlans.set(key, clone);
    this.saveSync(true);
    return structuredClone(clone);
  }

  async getProjectPlan(lobbyId: string, projectId: string): Promise<ProjectPlanSpec | undefined> {
    const p = this.projectPlans.get(`${lobbyId}::${projectId}`);
    return p ? structuredClone(p) : undefined;
  }

  async createProjectOutboxAtomic(rec: ProjectOutboxRecord): Promise<{ record: ProjectOutboxRecord; replayed: boolean }> {
    for (const existing of this.projectOutbox.values()) {
      if (
        existing.lobby_id === rec.lobby_id &&
        existing.project_id === rec.project_id &&
        existing.idempotency_key === rec.idempotency_key
      ) {
        return { record: structuredClone(existing), replayed: true };
      }
    }
    const clone = structuredClone(rec);
    this.projectOutbox.set(clone.operation_id, clone);
    try {
      this.saveSync(true);
    } catch (err) {
      this.projectOutbox.delete(clone.operation_id);
      throw err;
    }
    return { record: structuredClone(clone), replayed: false };
  }

  async getProjectOutbox(lobbyId: string, projectId: string, operationId: string): Promise<ProjectOutboxRecord | undefined> {
    const rec = this.projectOutbox.get(operationId);
    if (!rec || rec.lobby_id !== lobbyId || rec.project_id !== projectId) return undefined;
    return structuredClone(rec);
  }

  async listProjectOutbox(lobbyId: string, projectId: string): Promise<ProjectOutboxRecord[]> {
    return [...this.projectOutbox.values()]
      .filter((r) => r.lobby_id === lobbyId && r.project_id === projectId)
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
      .map((r) => structuredClone(r));
  }

  async updateProjectOutboxCas(
    lobbyId: string,
    projectId: string,
    operationId: string,
    expectedAssignmentRevision: number,
    updater: (current: ProjectOutboxRecord) => ProjectOutboxRecord,
  ): Promise<ProjectOutboxRecord> {
    const cur = this.projectOutbox.get(operationId);
    if (!cur || cur.lobby_id !== lobbyId || cur.project_id !== projectId) {
      throw new ProjectStoreError('OUTBOX_NOT_FOUND', `Outbox operation "${operationId}" not found.`, 404);
    }
    if (cur.assignment_revision !== expectedAssignmentRevision) {
      throw new ProjectStoreError(
        'WORK_UNIT_FENCED',
        `Stale assignment_revision ${expectedAssignmentRevision}; current revision is ${cur.assignment_revision}.`,
        409,
      );
    }
    const next = structuredClone(updater(structuredClone(cur)));
    next.operation_id = cur.operation_id;
    next.project_id = cur.project_id;
    next.lobby_id = cur.lobby_id;
    next.updated_at = new Date().toISOString();
    this.projectOutbox.set(operationId, next);
    try {
      this.saveSync(true);
    } catch (err) {
      this.projectOutbox.set(operationId, cur);
      throw err;
    }
    return structuredClone(next);
  }

  async consumeProjectReceiptDigest(lobbyId: string, digest: string): Promise<boolean> {
    const key = `${lobbyId}::${digest}`;
    if (this.projectConsumedReceipts.has(key)) return false;
    this.projectConsumedReceipts.add(key);
    try {
      this.saveSync(true);
      return true;
    } catch (err) {
      this.projectConsumedReceipts.delete(key);
      throw err;
    }
  }

  async hasConsumedProjectReceiptDigest(lobbyId: string, digest: string): Promise<boolean> {
    return this.projectConsumedReceipts.has(`${lobbyId}::${digest}`);
  }

  async upsertProjectContextItem(
    item: ProjectContextItem,
    supersedeItemId?: string | null,
  ): Promise<ProjectContextItem> {
    const clone = structuredClone(item);
    let prevSuperseded: ProjectContextItem | undefined;
    if (supersedeItemId) {
      const target = this.projectContextItems.get(supersedeItemId);
      if (target && target.lobby_id === item.lobby_id && target.project_id === item.project_id) {
        if (target.conflict_status === 'superseded' || target.withdrawn_at) {
          throw new ProjectStoreError('CONTEXT_SUPERSEDED', `Context item "${supersedeItemId}" was already superseded or withdrawn.`, 409);
        }
        prevSuperseded = structuredClone(target);
        this.projectContextItems.set(supersedeItemId, {
          ...target,
          conflict_status: 'superseded',
          updated_at: new Date().toISOString(),
        });
      }
    }
    this.projectContextItems.set(clone.item_id, clone);
    try {
      this.saveSync(true);
    } catch (err) {
      this.projectContextItems.delete(clone.item_id);
      if (supersedeItemId && prevSuperseded) this.projectContextItems.set(supersedeItemId, prevSuperseded);
      throw err;
    }
    return structuredClone(clone);
  }

  async getProjectContextItem(
    lobbyId: string,
    projectId: string,
    itemId: string,
  ): Promise<ProjectContextItem | undefined> {
    const it = this.projectContextItems.get(itemId);
    if (!it || it.lobby_id !== lobbyId || it.project_id !== projectId) return undefined;
    return structuredClone(it);
  }

  async listProjectContextItems(lobbyId: string, projectId: string): Promise<ProjectContextItem[]> {
    return [...this.projectContextItems.values()]
      .filter((i) => i.lobby_id === lobbyId && i.project_id === projectId)
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .map((i) => structuredClone(i));
  }

  listAllProjectContextItems(): ProjectContextItem[] {
    return [...this.projectContextItems.values()].map((i) => structuredClone(i));
  }

  getProjectForgeSnapshot(): Record<string, unknown> | null {
    return this.projectForgeState ? structuredClone(this.projectForgeState) : null;
  }

  saveProjectForgeSnapshot(snapshot: Record<string, unknown>): void {
    const prev = this.projectForgeState;
    this.projectForgeState = structuredClone(snapshot);
    try {
      this.saveSync(true);
    } catch (err) {
      this.projectForgeState = prev;
      throw err;
    }
  }

  async withdrawProjectContextItem(
    lobbyId: string,
    projectId: string,
    itemId: string,
    actorId: string,
    reason: string,
  ): Promise<ProjectContextItem | undefined> {
    const cur = this.projectContextItems.get(itemId);
    if (!cur || cur.lobby_id !== lobbyId || cur.project_id !== projectId) return undefined;
    const now = new Date().toISOString();
    const next: ProjectContextItem = {
      ...cur,
      approval_state: 'withdrawn',
      rights_classification: 'withdrawn',
      title: '[WITHDRAWN]',
      content: '[WITHDRAWN]',
      source_ref: '[WITHDRAWN]',
      tags: [],
      firewall_findings: [],
      withdrawn_at: now,
      withdrawn_by: actorId,
      withdrawal_reason: reason.slice(0, 300),
      updated_at: now,
    };
    this.projectContextItems.set(itemId, next);
    try {
      this.saveSync(true);
    } catch (err) {
      this.projectContextItems.set(itemId, cur);
      throw err;
    }
    return structuredClone(next);
  }

  async upsertEventObservation(lobbyId: string, observation: CheckObservationRecord): Promise<CheckObservationRecord> {
    const key = `${lobbyId}::${observation.observation_id}`;
    const prev = this.eventObservations.get(key);
    const clone = structuredClone(observation);
    this.eventObservations.set(key, { lobbyId, observation: clone });
    try {
      this.saveSync(true);
    } catch (err) {
      if (prev) this.eventObservations.set(key, prev);
      else this.eventObservations.delete(key);
      throw err;
    }
    return structuredClone(clone);
  }

  async listEventObservations(lobbyId: string, subjectId?: string): Promise<CheckObservationRecord[]> {
    const items: CheckObservationRecord[] = [];
    for (const entry of this.eventObservations.values()) {
      if (entry.lobbyId !== lobbyId) continue;
      if (subjectId && entry.observation.subject_id !== subjectId) continue;
      items.push(structuredClone(entry.observation));
    }
    return items.sort((a, b) => a.observed_at.localeCompare(b.observed_at));
  }

  protected seenMarkerKey(m: Pick<HostedProcessFlowSeenMarker, 'lobby_id' | 'project_id' | 'operator_id' | 'node_id'>): string {
    return JSON.stringify([m.lobby_id, m.project_id, m.operator_id, m.node_id]);
  }

  async upsertProcessFlowSeenMarker(marker: HostedProcessFlowSeenMarker): Promise<HostedProcessFlowSeenMarker> {
    const key = this.seenMarkerKey(marker);
    const existing = this.processFlowSeenMarkers.get(key);
    if (existing && existing.revision_digest === marker.revision_digest) {
      return structuredClone(existing);
    }
    const clone = structuredClone(marker);
    this.processFlowSeenMarkers.set(key, clone);
    // Bounded retention per lobby (max 5000 markers).
    const lobbyEntries = [...this.processFlowSeenMarkers.entries()].filter(([, v]) => v.lobby_id === marker.lobby_id);
    if (lobbyEntries.length > 5000) {
      lobbyEntries.sort((a, b) => a[1].seen_at.localeCompare(b[1].seen_at));
      for (const [evictKey] of lobbyEntries.slice(0, lobbyEntries.length - 5000)) {
        this.processFlowSeenMarkers.delete(evictKey);
      }
    }
    try {
      this.saveSync(true);
    } catch (err) {
      if (existing) this.processFlowSeenMarkers.set(key, existing);
      else this.processFlowSeenMarkers.delete(key);
      throw err;
    }
    return structuredClone(clone);
  }

  async listProcessFlowSeenMarkers(
    lobbyId: string,
    operatorId: string,
    projectId?: string,
  ): Promise<HostedProcessFlowSeenMarker[]> {
    const out: HostedProcessFlowSeenMarker[] = [];
    for (const m of this.processFlowSeenMarkers.values()) {
      if (m.lobby_id !== lobbyId || m.operator_id !== operatorId) continue;
      if (projectId && m.project_id !== projectId) continue;
      out.push(structuredClone(m));
    }
    return out.sort((a, b) => a.seen_at.localeCompare(b.seen_at));
  }

  async deleteProcessFlowSeenMarkers(
    lobbyId: string,
    filter?: { projectId?: string; operatorId?: string; nodeId?: string },
  ): Promise<number> {
    const removedEntries: Array<[string, HostedProcessFlowSeenMarker]> = [];
    for (const [k, m] of [...this.processFlowSeenMarkers.entries()]) {
      if (m.lobby_id !== lobbyId) continue;
      if (filter?.projectId && m.project_id !== filter.projectId) continue;
      if (filter?.operatorId && m.operator_id !== filter.operatorId) continue;
      if (filter?.nodeId && m.node_id !== filter.nodeId) continue;
      removedEntries.push([k, m]);
      this.processFlowSeenMarkers.delete(k);
    }
    if (removedEntries.length > 0) {
      try {
        this.saveSync(true);
      } catch (err) {
        for (const [k, m] of removedEntries) this.processFlowSeenMarkers.set(k, m);
        throw err;
      }
    }
    return removedEntries.length;
  }

  protected clarificationReplyKey(
    r: Pick<HostedClarificationReply, 'lobby_id' | 'project_id' | 'request_id' | 'client_request_id'>,
  ): string {
    return JSON.stringify([r.lobby_id, r.project_id, r.request_id, r.client_request_id]);
  }

  async getProjectClarificationReply(
    lobbyId: string,
    projectId: string,
    requestId: string,
    clientRequestId: string,
  ): Promise<HostedClarificationReply | undefined> {
    const key = this.clarificationReplyKey({
      lobby_id: lobbyId,
      project_id: projectId,
      request_id: requestId,
      client_request_id: clientRequestId,
    });
    const rec = this.projectClarificationReplies.get(key);
    return rec ? structuredClone(rec) : undefined;
  }

  async listProjectClarificationReplies(lobbyId: string, projectId?: string): Promise<HostedClarificationReply[]> {
    const out: HostedClarificationReply[] = [];
    for (const rep of this.projectClarificationReplies.values()) {
      if (rep.lobby_id !== lobbyId) continue;
      if (projectId && rep.project_id !== projectId) continue;
      out.push(structuredClone(rep));
    }
    return out.sort((a, b) => a.answered_at.localeCompare(b.answered_at));
  }

  async commitProjectClarificationReplyAtomic(
    reply: HostedClarificationReply,
    updatedRequest: LobbyRequest,
  ): Promise<{ reply: HostedClarificationReply; replayed: boolean }> {
    const key = this.clarificationReplyKey(reply);
    const existing = this.projectClarificationReplies.get(key);
    if (existing) {
      return { reply: structuredClone(existing), replayed: true };
    }
    const prevReq = this.requests.get(updatedRequest.request_id);
    const cloneReply = structuredClone(reply);
    const cloneReq = structuredClone(updatedRequest);
    this.projectClarificationReplies.set(key, cloneReply);
    this.requests.set(cloneReq.request_id, cloneReq);
    try {
      this.saveSync(true);
    } catch (err) {
      this.projectClarificationReplies.delete(key);
      if (prevReq) this.requests.set(cloneReq.request_id, prevReq);
      else this.requests.delete(cloneReq.request_id);
      throw err;
    }
    return { reply: structuredClone(cloneReply), replayed: false };
  }

  protected agentOwnershipKey(lobbyId: string, agentId: string): string {
    return JSON.stringify([lobbyId, agentId]);
  }

  protected agentCursorIdempotencyKey(
    lobbyId: string,
    agentId: string,
    targetId: string,
    operation: string,
    requestId: string,
  ): string {
    return JSON.stringify([lobbyId, agentId, targetId, operation, requestId]);
  }

  protected syncAgentOwnershipProjection(rec: AgentHumanOwnershipRecord): void {
    const a = this.bucket(rec.lobby_id)?.agents.get(rec.agent_id);
    if (!a) return;
    this.bucket(rec.lobby_id)!.agents.set(rec.agent_id, {
      ...a,
      owned_by_human_id: rec.owned_by_human_id,
      ownership_status: rec.ownership_status,
      ownership_verified_at: rec.verified_at,
      ownership_epoch: rec.ownership_epoch,
    });
  }

  async upsertAgentHumanOwnership(record: AgentHumanOwnershipRecord): Promise<AgentHumanOwnershipRecord> {
    const key = this.agentOwnershipKey(record.lobby_id, record.agent_id);
    const clone = structuredClone(record);
    this.agentHumanOwnerships.set(key, clone);
    this.syncAgentOwnershipProjection(clone);
    this.saveSync(true);
    return structuredClone(clone);
  }

  async getAgentHumanOwnership(lobbyId: string, agentId: string): Promise<AgentHumanOwnershipRecord | undefined> {
    const rec = this.agentHumanOwnerships.get(this.agentOwnershipKey(lobbyId, agentId));
    return rec ? structuredClone(rec) : undefined;
  }

  async listAgentHumanOwnerships(lobbyId: string): Promise<AgentHumanOwnershipRecord[]> {
    const out: AgentHumanOwnershipRecord[] = [];
    for (const rec of this.agentHumanOwnerships.values()) {
      if (rec.lobby_id === lobbyId) out.push(structuredClone(rec));
    }
    return out.sort((a, b) => a.agent_id.localeCompare(b.agent_id));
  }

  async migrateLegacyAgentOwnerships(lobbyId: string, nowIso = new Date().toISOString()): Promise<AgentHumanOwnershipRecord[]> {
    const bucket = this.bucket(lobbyId);
    if (!bucket) return [];
    const nowMs = Date.parse(nowIso);
    const activeHumans = new Set<string>();
    for (const m of this.members.values()) {
      if (m.lobby_id !== lobbyId || m.status !== 'active') continue;
      if (m.expires_at && Date.parse(m.expires_at) <= nowMs) continue;
      activeHumans.add(m.identity_ref);
    }
    const results: AgentHumanOwnershipRecord[] = [];
    for (const agent of bucket.agents.values()) {
      if (agent.participant_type === 'human') continue;
      const existing = await this.getAgentHumanOwnership(lobbyId, agent.agent_id);
      if (existing) {
        this.syncAgentOwnershipProjection(existing);
        results.push(existing);
        continue;
      }
      const rawCandidates = new Set<string>();
      if (typeof agent.owned_by_human_id === 'string' && agent.owned_by_human_id.trim()) {
        const cid = agent.owned_by_human_id.trim();
        if (activeHumans.has(cid)) rawCandidates.add(cid);
      }
      const legacyExtra = (agent as unknown as { legacy_owner_candidates?: unknown }).legacy_owner_candidates;
      if (Array.isArray(legacyExtra)) {
        for (const c of legacyExtra) {
          const cid = String(c ?? '').trim();
          if (cid && activeHumans.has(cid)) rawCandidates.add(cid);
        }
      }
      const candidates = [...rawCandidates].sort();
      const record: AgentHumanOwnershipRecord =
        candidates.length === 1
          ? {
              lobby_id: lobbyId,
              agent_id: agent.agent_id,
              owned_by_human_id: candidates[0]!,
              ownership_status: 'verified',
              verified_at: nowIso,
              verified_by: 'legacy_verified_migration',
              ownership_epoch: 1,
              updated_at: nowIso,
            }
          : candidates.length > 1
            ? {
                lobby_id: lobbyId,
                agent_id: agent.agent_id,
                owned_by_human_id: null,
                ownership_status: 'ambiguous',
                verified_at: null,
                verified_by: null,
                ownership_epoch: 1,
                updated_at: nowIso,
                ambiguity_candidates: candidates,
              }
            : {
                lobby_id: lobbyId,
                agent_id: agent.agent_id,
                owned_by_human_id: null,
                ownership_status: 'unclaimed',
                verified_at: null,
                verified_by: null,
                ownership_epoch: 1,
                updated_at: nowIso,
              };
      results.push(await this.upsertAgentHumanOwnership(record));
    }
    return results.sort((a, b) => a.agent_id.localeCompare(b.agent_id));
  }

  async createAgentOwnerClaimInvite(invite: AgentOwnerClaimInviteRecord): Promise<AgentOwnerClaimInviteRecord> {
    const clone = structuredClone(invite);
    this.agentOwnerClaimInvites.set(clone.invite_id, clone);
    this.saveSync(true);
    return structuredClone(clone);
  }

  async getAgentOwnerClaimInvite(lobbyId: string, inviteId: string): Promise<AgentOwnerClaimInviteRecord | undefined> {
    const rec = this.agentOwnerClaimInvites.get(inviteId);
    if (!rec || rec.lobby_id !== lobbyId) return undefined;
    return structuredClone(rec);
  }

  async getAgentOwnerClaimInviteByTokenHash(tokenSha256: string): Promise<AgentOwnerClaimInviteRecord | undefined> {
    for (const inv of this.agentOwnerClaimInvites.values()) {
      if (inv.invite_token_sha256 === tokenSha256) return structuredClone(inv);
    }
    return undefined;
  }

  async listAgentOwnerClaimInvites(lobbyId: string, agentId?: string): Promise<AgentOwnerClaimInviteRecord[]> {
    const out: AgentOwnerClaimInviteRecord[] = [];
    for (const inv of this.agentOwnerClaimInvites.values()) {
      if (inv.lobby_id !== lobbyId) continue;
      if (agentId && inv.agent_id !== agentId) continue;
      out.push(structuredClone(inv));
    }
    return out.sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  async revokeAgentOwnerClaimInvite(
    lobbyId: string,
    inviteId: string,
    revokedBy: string,
    nowIso = new Date().toISOString(),
  ): Promise<AgentOwnerClaimInviteRecord | undefined> {
    const inv = this.agentOwnerClaimInvites.get(inviteId);
    if (!inv || inv.lobby_id !== lobbyId) return undefined;
    if (inv.consumed_at) {
      throw new ProjectStoreError('CLAIM_ALREADY_CONSUMED', 'Cannot revoke a claim invitation that has already been consumed.', 409);
    }
    const updated: AgentOwnerClaimInviteRecord = {
      ...inv,
      revoked_at: inv.revoked_at ?? nowIso,
      revoked_by: inv.revoked_by ?? revokedBy,
    };
    this.agentOwnerClaimInvites.set(inviteId, updated);
    this.saveSync(true);
    return structuredClone(updated);
  }

  async consumeAgentOwnerClaimInviteAtomic(input: {
    lobbyId: string;
    inviteTokenSha256: string;
    claimantHumanId: string;
    nowIso: string;
  }): Promise<{
    ownership: AgentHumanOwnershipRecord;
    invite: AgentOwnerClaimInviteRecord;
    revokedTokenIds: string[];
  }> {
    let found: AgentOwnerClaimInviteRecord | undefined;
    for (const inv of this.agentOwnerClaimInvites.values()) {
      if (inv.invite_token_sha256 === input.inviteTokenSha256) {
        found = inv;
        break;
      }
    }
    if (!found || found.lobby_id !== input.lobbyId) {
      throw new ProjectStoreError('CLAIM_NOT_FOUND', 'Owner-claim invitation not found.', 404);
    }
    if (found.revoked_at) {
      throw new ProjectStoreError('CLAIM_REVOKED', 'Owner-claim invitation has been revoked.', 409);
    }
    if (found.consumed_at) {
      throw new ProjectStoreError('CLAIM_ALREADY_CONSUMED', 'Owner-claim invitation has already been consumed.', 409);
    }
    if (Date.parse(found.expires_at) <= Date.parse(input.nowIso)) {
      throw new ProjectStoreError('CLAIM_EXPIRED', 'Owner-claim invitation has expired.', 410);
    }
    if (found.intended_human_id !== input.claimantHumanId) {
      throw new ProjectStoreError(
        'CLAIM_INTENDED_HUMAN_MISMATCH',
        'This owner-claim invitation is bound to a different human principal.',
        403,
      );
    }
    const consumed: AgentOwnerClaimInviteRecord = {
      ...found,
      consumed_at: input.nowIso,
      consumed_by: input.claimantHumanId,
    };
    this.agentOwnerClaimInvites.set(consumed.invite_id, consumed);
    for (const [id, other] of this.agentOwnerClaimInvites.entries()) {
      if (
        id !== consumed.invite_id &&
        other.lobby_id === input.lobbyId &&
        other.agent_id === consumed.agent_id &&
        !other.consumed_at &&
        !other.revoked_at
      ) {
        this.agentOwnerClaimInvites.set(id, {
          ...other,
          revoked_at: input.nowIso,
          revoked_by: input.claimantHumanId,
        });
      }
    }
    const prev = this.agentHumanOwnerships.get(this.agentOwnershipKey(input.lobbyId, consumed.agent_id));
    const nextEpoch = (prev?.ownership_epoch ?? 0) + 1;
    const ownership: AgentHumanOwnershipRecord = {
      lobby_id: input.lobbyId,
      agent_id: consumed.agent_id,
      owned_by_human_id: input.claimantHumanId,
      ownership_status: 'verified',
      verified_at: input.nowIso,
      verified_by: input.claimantHumanId,
      ownership_epoch: nextEpoch,
      updated_at: input.nowIso,
    };
    this.agentHumanOwnerships.set(this.agentOwnershipKey(input.lobbyId, consumed.agent_id), ownership);
    this.syncAgentOwnershipProjection(ownership);
    const revokedTokenIds: string[] = [];
    for (const [tid, tok] of this.agentCursorTokens.entries()) {
      if (tok.lobby_id === input.lobbyId && tok.agent_id === consumed.agent_id && !tok.revoked_at) {
        this.agentCursorTokens.set(tid, {
          ...tok,
          revoked_at: input.nowIso,
          revoked_by: input.claimantHumanId,
          revoked_reason: 'ownership_claimed',
        });
        revokedTokenIds.push(tid);
      }
    }
    this.saveSync(true);
    return {
      ownership: structuredClone(ownership),
      invite: structuredClone(consumed),
      revokedTokenIds,
    };
  }

  async transferOrRemoveAgentOwnerAtomic(input: {
    lobbyId: string;
    agentId: string;
    mode: 'transfer' | 'remove';
    newOwnerHumanId?: string | null;
    actorId: string;
    nowIso: string;
  }): Promise<{
    ownership: AgentHumanOwnershipRecord;
    revokedTokenIds: string[];
  }> {
    if (input.mode === 'transfer' && (!input.newOwnerHumanId || !input.newOwnerHumanId.trim())) {
      throw new ProjectStoreError('NEW_OWNER_REQUIRED', 'new_owner_human_id is required when transferring ownership.', 400);
    }
    const prev = this.agentHumanOwnerships.get(this.agentOwnershipKey(input.lobbyId, input.agentId));
    const nextEpoch = (prev?.ownership_epoch ?? 0) + 1;
    const ownership: AgentHumanOwnershipRecord =
      input.mode === 'transfer'
        ? {
            lobby_id: input.lobbyId,
            agent_id: input.agentId,
            owned_by_human_id: input.newOwnerHumanId!.trim(),
            ownership_status: 'verified',
            verified_at: input.nowIso,
            verified_by: input.actorId,
            ownership_epoch: nextEpoch,
            updated_at: input.nowIso,
          }
        : {
            lobby_id: input.lobbyId,
            agent_id: input.agentId,
            owned_by_human_id: null,
            ownership_status: 'unclaimed',
            verified_at: null,
            verified_by: null,
            ownership_epoch: nextEpoch,
            updated_at: input.nowIso,
          };
    this.agentHumanOwnerships.set(this.agentOwnershipKey(input.lobbyId, input.agentId), ownership);
    this.syncAgentOwnershipProjection(ownership);
    const revokedTokenIds: string[] = [];
    const reason = input.mode === 'transfer' ? 'owner_transferred' : 'owner_removed';
    for (const [tid, tok] of this.agentCursorTokens.entries()) {
      if (tok.lobby_id === input.lobbyId && tok.agent_id === input.agentId && !tok.revoked_at) {
        this.agentCursorTokens.set(tid, {
          ...tok,
          revoked_at: input.nowIso,
          revoked_by: input.actorId,
          revoked_reason: reason,
        });
        revokedTokenIds.push(tid);
      }
    }
    for (const [iid, inv] of this.agentOwnerClaimInvites.entries()) {
      if (inv.lobby_id === input.lobbyId && inv.agent_id === input.agentId && !inv.consumed_at && !inv.revoked_at) {
        this.agentOwnerClaimInvites.set(iid, {
          ...inv,
          revoked_at: input.nowIso,
          revoked_by: input.actorId,
        });
      }
    }
    this.saveSync(true);
    return { ownership: structuredClone(ownership), revokedTokenIds };
  }

  async createAgentCursorToken(token: AgentCursorTokenRecord): Promise<AgentCursorTokenRecord> {
    const clone = structuredClone(token);
    this.agentCursorTokens.set(clone.token_id, clone);
    this.saveSync(true);
    return structuredClone(clone);
  }

  async getAgentCursorToken(lobbyId: string, tokenId: string): Promise<AgentCursorTokenRecord | undefined> {
    const rec = this.agentCursorTokens.get(tokenId);
    if (!rec || rec.lobby_id !== lobbyId) return undefined;
    return structuredClone(rec);
  }

  async getAgentCursorTokenByHash(tokenSha256: string): Promise<AgentCursorTokenRecord | undefined> {
    for (const tok of this.agentCursorTokens.values()) {
      if (tok.token_sha256 === tokenSha256) return structuredClone(tok);
    }
    return undefined;
  }

  async listAgentCursorTokens(lobbyId: string, agentId?: string): Promise<AgentCursorTokenRecord[]> {
    const out: AgentCursorTokenRecord[] = [];
    for (const tok of this.agentCursorTokens.values()) {
      if (tok.lobby_id !== lobbyId) continue;
      if (agentId && tok.agent_id !== agentId) continue;
      out.push(structuredClone(tok));
    }
    return out.sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  async revokeAgentCursorToken(
    lobbyId: string,
    tokenId: string,
    revokedBy: string,
    reason: string,
    nowIso = new Date().toISOString(),
  ): Promise<AgentCursorTokenRecord | undefined> {
    const tok = this.agentCursorTokens.get(tokenId);
    if (!tok || tok.lobby_id !== lobbyId) return undefined;
    const updated: AgentCursorTokenRecord = {
      ...tok,
      revoked_at: tok.revoked_at ?? nowIso,
      revoked_by: tok.revoked_by ?? revokedBy,
      revoked_reason: tok.revoked_reason ?? reason,
    };
    this.agentCursorTokens.set(tokenId, updated);
    this.saveSync(true);
    return structuredClone(updated);
  }

  async revokeAgentCursorTokensForOwner(
    lobbyId: string,
    ownerHumanId: string,
    revokedBy: string,
    reason: string,
    nowIso = new Date().toISOString(),
  ): Promise<string[]> {
    const revoked: string[] = [];
    for (const [tid, tok] of this.agentCursorTokens.entries()) {
      if (tok.lobby_id === lobbyId && tok.owned_by_human_id === ownerHumanId && !tok.revoked_at) {
        this.agentCursorTokens.set(tid, {
          ...tok,
          revoked_at: nowIso,
          revoked_by: revokedBy,
          revoked_reason: reason,
        });
        revoked.push(tid);
      }
    }
    if (revoked.length > 0) this.saveSync(true);
    return revoked;
  }

  async appendAgentCursorEvent(
    event: Omit<AgentCursorEventRecord, 'event_seq'>,
    opts: { maxEventsPerLobby?: number } = {},
  ): Promise<AgentCursorEventRecord> {
    const maxEvents = Math.max(10, Math.min(50_000, Math.floor(opts.maxEventsPerLobby ?? 2000)));
    const nextSeq = (this.agentCursorEventNextSeq.get(event.lobby_id) ?? 0) + 1;
    this.agentCursorEventNextSeq.set(event.lobby_id, nextSeq);
    const full: AgentCursorEventRecord = { ...structuredClone(event), event_seq: nextSeq };
    const list = this.agentCursorEvents.get(event.lobby_id) ?? [];
    list.push(full);
    if (list.length > maxEvents) {
      list.splice(0, list.length - maxEvents);
    }
    this.agentCursorEvents.set(event.lobby_id, list);
    this.queueSave();
    return structuredClone(full);
  }

  async listAgentCursorEventsAfter(
    lobbyId: string,
    afterSeq: number,
    limit: number,
  ): Promise<AgentCursorEventRecord[]> {
    const list = this.agentCursorEvents.get(lobbyId) ?? [];
    const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const out: AgentCursorEventRecord[] = [];
    for (const ev of list) {
      if (ev.event_seq > afterSeq) {
        out.push(structuredClone(ev));
        if (out.length >= boundedLimit) break;
      }
    }
    return out;
  }

  async getAgentCursorEventBounds(
    lobbyId: string,
  ): Promise<{ minAvailableSeq: number; latestSeq: number; count: number }> {
    const list = this.agentCursorEvents.get(lobbyId) ?? [];
    const latestSeq = this.agentCursorEventNextSeq.get(lobbyId) ?? 0;
    const minAvailableSeq = list.length > 0 ? list[0]!.event_seq : latestSeq + 1;
    return { minAvailableSeq, latestSeq, count: list.length };
  }

  async commitAgentCursorMessageAtomic(input: {
    lobbyId: string;
    agentId: string;
    targetId: string;
    operation: string;
    requestId: string;
    payloadSha256: string;
    messageWithoutSeq: Omit<LobbyMessage, 'seq'>;
    createdAt: string;
    maxEventsPerLobby?: number;
  }): Promise<{ message: LobbyMessage; eventSeq: number; replayed: boolean }> {
    const key = this.agentCursorIdempotencyKey(
      input.lobbyId,
      input.agentId,
      input.targetId,
      input.operation,
      input.requestId,
    );
    const existing = this.agentCursorIdempotency.get(key);
    if (existing) {
      if (existing.payload_sha256 !== input.payloadSha256) {
        throw new ProjectStoreError(
          'REQUEST_ID_CONFLICT',
          'request_id was already committed with a different payload digest.',
          409,
        );
      }
      const parsed = JSON.parse(existing.response_json) as { message: LobbyMessage };
      return { message: parsed.message, eventSeq: existing.event_seq, replayed: true };
    }
    const b = this.bucket(input.lobbyId);
    if (!b) throw new ProjectStoreError('LOBBY_NOT_FOUND', `Unknown lobby ${input.lobbyId}.`, 404);
    const res = resolveCanonicalMessageThreadId(input.messageWithoutSeq);
    if (res.conflict) {
      throw new ProjectStoreError('THREAD_ROOM_MISMATCH', 'Conflicting thread_id and room_id.', 400);
    }
    b.seq += 1;
    b.lobby.message_seq = b.seq;
    const message: LobbyMessage = {
      ...structuredClone(input.messageWithoutSeq),
      seq: b.seq,
      room_id: res.canonicalId,
      thread_id: res.canonicalId,
    };
    b.messages.push(message);
    const ev = await this.appendAgentCursorEvent(
      {
        lobby_id: input.lobbyId,
        room_id: res.canonicalId,
        thread_id: res.canonicalId,
        event_type: 'message',
        resource_id: message.message_id,
        actor_id: message.from_agent_id,
        created_at: input.createdAt,
        payload: { message },
      },
      { maxEventsPerLobby: input.maxEventsPerLobby },
    );
    const idemRec: AgentCursorIdempotencyRecord = {
      lobby_id: input.lobbyId,
      agent_id: input.agentId,
      target_id: input.targetId,
      operation: input.operation,
      request_id: input.requestId,
      payload_sha256: input.payloadSha256,
      message_id: message.message_id,
      event_seq: ev.event_seq,
      response_json: JSON.stringify({ message }),
      created_at: input.createdAt,
    };
    this.agentCursorIdempotency.set(key, idemRec);
    this.saveSync(true);
    return { message: structuredClone(message), eventSeq: ev.event_seq, replayed: false };
  }

  getOrCreateCursorMacKey(): string {
    if (!this.cursorMacKey) {
      this.cursorMacKey = randomBytes(32).toString('hex');
    }
    return this.cursorMacKey;
  }

  rotateCursorMacKey(): string {
    this.cursorMacKey = randomBytes(32).toString('hex');
    return this.cursorMacKey;
  }

  protected threadReactionKey(lobbyId: string, messageId: string, emoji: string, actorId: string): string {
    return JSON.stringify([lobbyId, messageId, emoji, actorId]);
  }

  protected threadActorKey(lobbyId: string, threadId: string, actorId: string): string {
    return JSON.stringify([lobbyId, threadId, actorId]);
  }

  async toggleMessageReaction(input: {
    lobbyId: string;
    threadId: string;
    messageId: string;
    emoji: string;
    actorId: string;
    action: 'add' | 'remove';
    createdAt?: string;
  }): Promise<ThreadReactionRecord[]> {
    const key = this.threadReactionKey(input.lobbyId, input.messageId, input.emoji, input.actorId);
    if (input.action === 'remove') {
      this.threadReactions.delete(key);
    } else {
      this.threadReactions.set(key, {
        lobby_id: input.lobbyId,
        thread_id: input.threadId,
        message_id: input.messageId,
        emoji: input.emoji,
        actor_id: input.actorId,
        created_at: input.createdAt ?? new Date().toISOString(),
      });
    }
    this.queueSave();
    return this.listThreadReactions(input.lobbyId, input.threadId);
  }

  async listThreadReactions(lobbyId: string, threadId: string): Promise<ThreadReactionRecord[]> {
    const out: ThreadReactionRecord[] = [];
    for (const r of this.threadReactions.values()) {
      if (r.lobby_id === lobbyId && r.thread_id === threadId) out.push(structuredClone(r));
    }
    return out;
  }

  async listMentionsForLobby(lobbyId: string, limit = 100): Promise<ThreadMentionRecord[]> {
    const bounded = Math.max(1, Math.min(500, Math.floor(limit)));
    const out: ThreadMentionRecord[] = [];
    for (const m of this.threadMentions.values()) {
      if (m.lobby_id === lobbyId) out.push(structuredClone(m));
    }
    out.sort((a, b) => b.created_at.localeCompare(a.created_at));
    return out.slice(0, bounded);
  }

  async setThreadSaved(
    lobbyId: string,
    threadId: string,
    actorId: string,
    saved: boolean,
    nowIso = new Date().toISOString(),
  ): Promise<boolean> {
    const key = this.threadActorKey(lobbyId, threadId, actorId);
    if (saved) {
      this.threadSavedPins.set(key, { lobby_id: lobbyId, thread_id: threadId, actor_id: actorId, saved_at: nowIso });
    } else {
      this.threadSavedPins.delete(key);
    }
    this.saveSync(true);
    return saved;
  }

  async listSavedThreadsForActor(lobbyId: string, actorId: string): Promise<ThreadSavedPinRecord[]> {
    const out: ThreadSavedPinRecord[] = [];
    for (const pin of this.threadSavedPins.values()) {
      if (pin.lobby_id === lobbyId && pin.actor_id === actorId) out.push(structuredClone(pin));
    }
    return out.sort((a, b) => b.saved_at.localeCompare(a.saved_at));
  }

  async setThreadNotificationPref(
    lobbyId: string,
    threadId: string,
    actorId: string,
    mode: ThreadNotificationMode,
    nowIso = new Date().toISOString(),
  ): Promise<ThreadNotificationPrefRecord> {
    const rec: ThreadNotificationPrefRecord = {
      lobby_id: lobbyId,
      thread_id: threadId,
      actor_id: actorId,
      mode,
      updated_at: nowIso,
    };
    this.threadNotificationPrefs.set(this.threadActorKey(lobbyId, threadId, actorId), rec);
    this.saveSync(true);
    return structuredClone(rec);
  }

  async getThreadNotificationPref(
    lobbyId: string,
    threadId: string,
    actorId: string,
  ): Promise<ThreadNotificationPrefRecord | undefined> {
    const rec = this.threadNotificationPrefs.get(this.threadActorKey(lobbyId, threadId, actorId));
    return rec ? structuredClone(rec) : undefined;
  }

  async listThreadNotificationPrefsForActor(lobbyId: string, actorId: string): Promise<ThreadNotificationPrefRecord[]> {
    const out: ThreadNotificationPrefRecord[] = [];
    for (const rec of this.threadNotificationPrefs.values()) {
      if (rec.lobby_id === lobbyId && rec.actor_id === actorId) out.push(structuredClone(rec));
    }
    return out.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }

  async searchLobbyMessages(lobbyId: string, query: string, limit = 100): Promise<LobbyMessage[]> {
    const terms = String(query ?? '')
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (terms.length === 0) return [];
    const bounded = Math.max(1, Math.min(500, Math.floor(limit)));
    const all = await this.listMessages(lobbyId);
    const matched: LobbyMessage[] = [];
    for (let i = all.length - 1; i >= 0; i--) {
      const msg = all[i]!;
      const hay = `${msg.content} ${msg.from_agent_id}`.toLowerCase();
      if (terms.every((t) => hay.includes(t))) {
        matched.push(msg);
        if (matched.length >= bounded) break;
      }
    }
    return matched;
  }

  async upsertThreadAttachment(attachment: ThreadAttachmentRecord): Promise<ThreadAttachmentRecord> {
    const clone = structuredClone(attachment);
    this.threadAttachments.set(clone.attachment_id, clone);
    this.saveSync(true);
    return structuredClone(clone);
  }

  async getThreadAttachment(
    lobbyId: string,
    threadId: string,
    attachmentId: string,
  ): Promise<ThreadAttachmentRecord | undefined> {
    const rec = this.threadAttachments.get(attachmentId);
    if (!rec || rec.lobby_id !== lobbyId || rec.thread_id !== threadId) return undefined;
    return structuredClone(rec);
  }

  async listThreadAttachments(lobbyId: string, threadId: string): Promise<ThreadAttachmentRecord[]> {
    const out: ThreadAttachmentRecord[] = [];
    for (const rec of this.threadAttachments.values()) {
      if (rec.lobby_id === lobbyId && rec.thread_id === threadId) out.push(structuredClone(rec));
    }
    return out.sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  rebuildMessageSearchIndex(): number {
    let total = 0;
    for (const bucket of this.lobbies.values()) total += bucket.messages.length;
    return total;
  }

  getRestoreReconciliationState(lobbyId: string): import('./bucket-snapshot.js').RestoreReconciliationState | null {
    const cur = this.restoreReconciliationStates.get(lobbyId);
    return cur ? structuredClone(cur) : null;
  }

  setRestoreReconciliationState(lobbyId: string, state: import('./bucket-snapshot.js').RestoreReconciliationState): void {
    this.restoreReconciliationStates.set(lobbyId, structuredClone(state));
    this.saveSync(true);
  }
}
