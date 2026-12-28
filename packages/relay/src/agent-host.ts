// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Multiplexed Stateful Agent Host — hosts N agent sessions inside a single Node.js process
 * without spawning one relay OS process and one TCP port per agent.
 *
 * Key properties:
 * - Warm per-agent adapter handles (`AgentRuntimeAdapter.startAgent`) kept resident in memory
 * - Atomic disk persistence (`0o600` temp + rename) of `sessionId` mappings so agents resume
 *   their runtime session seamlessly across panel/relay restarts
 * - Per-agent serialized turn queues so concurrent lobby messages never interleave on one handle
 * - Built-in secret/PII redaction on output and structured token/cost telemetry
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  consumeWorkerHandoff,
  selectTaskScopedToolManifest,
  type SelectToolManifestInput,
  formatSessionNdjsonEvent,
  negotiateSessionResumeMode,
  redactSensitiveText,
  WorkerHandoffError,
  type AgentProcessHandle,
  type AgentRuntimeAdapter,
  type AuthorizedWorkerHandoffRecord,
  type McpServerConfig,
  type RuntimeId,
  type SessionCapabilityDeclaration,
  type SessionResumeMode,
} from '@agent-os-protocol/protocol-core';

export interface AgentHostSessionSpec {
  slug: string;
  name?: string;
  cwd: string;
  runtime?: RuntimeId;
  model?: string;
  systemPrompt?: string;
  identity?: string;
  headless?: boolean;
  permissionMode?: 'supervised' | 'autonomous' | 'read-only';
  allowedWorkspaces?: string[];
  mcpServers?: Record<string, McpServerConfig>;
  env?: Record<string, string>;
  /** Phase 49 (P06): Explicit capability/billing metadata for honest resume & handoff negotiation. */
  supportsContextRebuild?: boolean;
  structuredContextSummary?: string;
  isLocalOnly?: boolean;
  /** Host-owned tool catalog for the turn. No request-supplied governance gates. */
  toolScope?: Pick<SelectToolManifestInput, 'taskKind' | 'categories' | 'catalog' | 'denylistNames' | 'maxNonGovernanceTools'>;
  billingMode?: SessionCapabilityDeclaration['billingMode'];
}

export interface PersistedAgentSessionRecord {
  slug: string;
  runtime: RuntimeId;
  workspace?: string;
  sessionId?: string;
  model?: string;
  updatedAt: string;
}

export interface AgentHostSessionSnapshot {
  slug: string;
  name: string;
  cwd: string;
  runtime: RuntimeId;
  model?: string;
  identity?: string;
  permissionMode?: 'supervised' | 'autonomous' | 'read-only';
  allowedWorkspaces?: string[];
  status: 'running' | 'busy' | 'stopped';
  sessionId?: string;
  resumeMode?: SessionResumeMode;
  nativeVendorContinuityClaimed?: boolean;
  resumeReason?: string;
  ndjsonEventCount?: number;
  activeHandoffId?: string;
  startedAt: string;
  lastTurnAt?: string;
  turns: number;
  tokensUsed: number;
  costUSD: number;
}

export interface AgentTurnResult {
  ok: boolean;
  output: string;
  sessionId?: string;
  tokensUsed: number;
  costUSD: number;
  error?: string;
  redacted: boolean;
}

interface LiveSession {
  spec: AgentHostSessionSpec;
  adapter: AgentRuntimeAdapter;
  handle: AgentProcessHandle;
  status: 'running' | 'busy';
  sessionId?: string;
  resumeMode: SessionResumeMode;
  nativeVendorContinuityClaimed: boolean;
  resumeReason: string;
  pendingRebuildContext?: string;
  ndjsonEventCount: number;
  activeHandoffId?: string;
  startedAt: string;
  lastTurnAt?: string;
  turns: number;
  tokensUsed: number;
  costUSD: number;
  queue: Promise<void>;
}

export interface MultiplexedAgentHostOptions {
  /** Path to persist sessionId records atomically across restarts. */
  stateFile: string;
  /** Resolver returning a runtime adapter for a given RuntimeId. */
  adapterFor: (id: RuntimeId) => AgentRuntimeAdapter | undefined;
  /** Default runtime when a session spec omits `runtime`. */
  defaultRuntime?: RuntimeId;
  /** Optional hook notified on session lifecycle or turn completion. */
  onEvent?: (event: { type: 'start' | 'stop' | 'turn' | 'error'; slug: string; detail?: Record<string, unknown> }) => void;
  /** Phase 49 (P06): Optional sink receiving versioned `agent-os/session-event/v1` NDJSON lines. */
  /** Locality for a relay adapter comes from host configuration, never from the receipt alone. */
  isLocalRuntime?: (runtime: RuntimeId, model: string | undefined) => boolean;
  lobbyTurnScope?: (prompt: string, runtime: string, localOnly: boolean) => SelectToolManifestInput;
  onNdjsonEvent?: (line: string) => void;
  /**
   * Optional per-turn context provider (e.g. the agent's top-K Watercooler beacons for this turn's
   * task text). Its non-empty result is prepended to the prompt the runtime receives. It runs inside
   * the agent's serialized turn queue; a failure or timeout never blocks the turn.
   */
  turnContext?: (input: { slug: string; prompt: string }) => Promise<string | undefined> | string | undefined;
  /** Upper bound for `turnContext` (default 3 s); slower providers are skipped for that turn. */
  turnContextTimeoutMs?: number;
}

export class MultiplexedAgentHost {
  private readonly live = new Map<string, LiveSession>();
  private readonly persisted = new Map<string, PersistedAgentSessionRecord>();

  constructor(private readonly opts: MultiplexedAgentHostOptions) {
    this.loadPersisted();
  }

  private loadPersisted(): void {
    try {
      const raw = readFileSync(this.opts.stateFile, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, PersistedAgentSessionRecord>;
      if (parsed && typeof parsed === 'object') {
        for (const [slug, rec] of Object.entries(parsed)) {
          if (rec && typeof rec.slug === 'string' && typeof rec.runtime === 'string') {
            this.persisted.set(slug, rec);
          }
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Corrupt state file — start fresh rather than crashing host startup.
      }
    }
  }

  private savePersisted(): void {
    const obj: Record<string, PersistedAgentSessionRecord> = Object.create(null);
    for (const [slug, rec] of this.persisted) obj[slug] = rec;
    mkdirSync(dirname(this.opts.stateFile), { recursive: true });
    const temp = `${this.opts.stateFile}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify(obj, null, 2), { encoding: 'utf8', mode: 0o600 });
      renameSync(temp, this.opts.stateFile);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  private updatePersistedSession(slug: string, runtime: RuntimeId, sessionId?: string, model?: string): void {
    this.persisted.set(slug, {
      slug,
      runtime,
      workspace: this.live.get(slug)?.spec.cwd,
      ...(sessionId ? { sessionId } : {}),
      ...(model ? { model } : {}),
      updatedAt: new Date().toISOString(),
    });
    this.savePersisted();
  }

  isRunning(slug: string): boolean {
    return this.live.has(slug);
  }

  getPersistedSessionId(slug: string): string | undefined {
    return this.persisted.get(slug)?.sessionId;
  }

  getSession(slug: string): AgentHostSessionSnapshot | undefined {
    const s = this.live.get(slug);
    if (!s) return undefined;
    return this.snapshot(s);
  }

  listSessions(): AgentHostSessionSnapshot[] {
    return [...this.live.values()].map((s) => this.snapshot(s));
  }

  private snapshot(s: LiveSession): AgentHostSessionSnapshot {
    return {
      slug: s.spec.slug,
      name: s.spec.name || s.spec.slug,
      cwd: s.spec.cwd,
      runtime: s.adapter.id,
      model: s.spec.model,
      identity: s.spec.identity,
      permissionMode: s.spec.permissionMode,
      allowedWorkspaces: s.spec.allowedWorkspaces ? [...s.spec.allowedWorkspaces] : undefined,
      status: s.status,
      sessionId: s.sessionId,
      resumeMode: s.resumeMode,
      nativeVendorContinuityClaimed: s.nativeVendorContinuityClaimed,
      resumeReason: s.resumeReason,
      ndjsonEventCount: s.ndjsonEventCount,
      ...(s.activeHandoffId ? { activeHandoffId: s.activeHandoffId } : {}),
      startedAt: s.startedAt,
      lastTurnAt: s.lastTurnAt,
      turns: s.turns,
      tokensUsed: s.tokensUsed,
      costUSD: Number(s.costUSD.toFixed(6)),
    };
  }

  private emitNdjson(
    session: LiveSession,
    type: 'session_started' | 'turn_completed' | 'turn_failed' | 'handoff_committed' | 'session_stopped',
    detail?: Record<string, unknown>,
  ): void {
    const line = formatSessionNdjsonEvent({
      sessionSlug: session.spec.slug,
      runtimeId: session.adapter.id,
      resumeMode: session.resumeMode,
      type,
      detail,
    });
    session.ndjsonEventCount += 1;
    this.opts.onNdjsonEvent?.(line);
  }

  async startSession(spec: AgentHostSessionSpec): Promise<AgentHostSessionSnapshot> {
    if (this.live.has(spec.slug)) {
      throw new Error(`Agent session '${spec.slug}' is already running`);
    }
    const requestedRuntime = spec.runtime ?? this.opts.defaultRuntime ?? 'claude-cli';
    const adapter = this.opts.adapterFor(requestedRuntime);
    if (!adapter) {
      throw new Error(`Runtime adapter '${requestedRuntime}' is not registered`);
    }

    const saved = this.persisted.get(spec.slug);
    const prior = saved?.workspace === spec.cwd && saved.model === spec.model ? saved : undefined;
    const structuredSummary = spec.structuredContextSummary?.trim() || '';
    const negotiated = negotiateSessionResumeMode({
      priorSessionId: prior?.sessionId,
      priorRuntimeId: prior?.runtime,
      target: {
        runtimeId: adapter.id,
        model: spec.model,
        supportsNativeResume: Boolean(adapter.supportsSessionResume),
        supportsContextRebuild: spec.supportsContextRebuild !== false,
        supportsToolCalling: true,
        supportsIsolatedWorktree: true,
        isLocalOnly: spec.isLocalOnly === true,
        billingMode: spec.billingMode ?? 'included_plan',
      },
      hasStructuredContextSummary: structuredSummary.length > 0,
    });
    const resumeSessionId = negotiated.mode === 'native_resume' ? negotiated.resumeSessionId : undefined;

    const handle = await adapter.startAgent({
      cwd: spec.cwd,
      systemPrompt: spec.systemPrompt,
      model: spec.model,
      headless: spec.headless ?? true,
      resumeSessionId,
      mcpServers: spec.mcpServers,
      env: spec.env,
    });

    const liveSession: LiveSession = {
      spec,
      adapter,
      handle,
      status: 'running',
      sessionId: resumeSessionId,
      resumeMode: negotiated.mode,
      nativeVendorContinuityClaimed: negotiated.nativeVendorContinuityClaimed,
      resumeReason: negotiated.reason,
      pendingRebuildContext: negotiated.mode === 'rebuilt_context' ? structuredSummary : undefined,
      ndjsonEventCount: 0,
      startedAt: new Date().toISOString(),
      turns: 0,
      tokensUsed: 0,
      costUSD: 0,
      queue: Promise.resolve(),
    };
    this.live.set(spec.slug, liveSession);
    this.updatePersistedSession(spec.slug, adapter.id, resumeSessionId, spec.model);
    this.emitNdjson(liveSession, 'session_started', {
      resumed: negotiated.mode === 'native_resume',
      resumeMode: negotiated.mode,
      nativeVendorContinuityClaimed: negotiated.nativeVendorContinuityClaimed,
      sessionId: resumeSessionId ?? null,
    });
    this.opts.onEvent?.({
      type: 'start',
      slug: spec.slug,
      detail: {
        runtime: adapter.id,
        resumed: negotiated.mode === 'native_resume',
        resumeMode: negotiated.mode,
        sessionId: resumeSessionId,
      },
    });
    return this.snapshot(liveSession);
  }

  /**
   * Phase 49 (P06): Execute an operator-authorized, revocable in-thread handoff onto a
   * target runtime session without inheriting prior worker env tokens or ambient permissions.
   */
  async handoffSession(
    slug: string,
    handoff: AuthorizedWorkerHandoffRecord,
    nextSpec: Omit<AgentHostSessionSpec, 'slug' | 'runtime'> & { structuredContextSummary: string },
  ): Promise<AgentHostSessionSnapshot> {
    if (handoff.revokedAt) {
      throw new WorkerHandoffError('HANDOFF_REVOKED', `Handoff "${handoff.handoffId}" has been revoked.`, 409);
    }
    if (handoff.zeroAmbientAuthorityVerified !== true || !handoff.previewDigest) {
      throw new WorkerHandoffError(
        'AMBIENT_AUTHORITY_INHERITANCE_BLOCKED',
        'Handoff record must carry verified zero-ambient-authority boundary and preview digest.',
        400,
      );
    }
    const source = this.live.get(slug);
    const preview = handoff.approvedPreview;
    const sidHash = source?.sessionId ? createHash('sha256').update(source.sessionId).digest('hex') : null;
    const target = this.opts.adapterFor(handoff.targetRuntimeId as RuntimeId);
    if (!source || source.status !== 'running' || source.adapter.id !== handoff.sourceRuntimeId ||
        source.spec.cwd !== nextSpec.cwd || !preview || preview.sourceSessionDigest !== sidHash ||
        target?.id !== handoff.targetRuntimeId || preview.structuredBrief !== nextSpec.structuredContextSummary ||
        (nextSpec.model !== undefined && nextSpec.model !== handoff.targetModel) ||
        Object.keys(nextSpec).some(key => !['cwd', 'model', 'structuredContextSummary'].includes(key))) {
      throw new WorkerHandoffError('HANDOFF_PREVIEW_DRIFT', 'Source session, runtime or approved context changed.', 409);
    }
    if ((source.spec.isLocalOnly || preview.localOnly || preview.targetLocalOnly) &&
        (!preview.targetLocalOnly || !this.opts.isLocalRuntime?.(target.id, handoff.targetModel ?? undefined))) {
      throw new WorkerHandoffError('LOCAL_ONLY_CLOUD_EXPORT_BLOCKED', 'A verified local adapter is required.', 403);
    }
    consumeWorkerHandoff(handoff);
    const context = [preview.structuredBrief, ...preview.redactedExcerpts.map(
      e => JSON.stringify({ path: e.relativePath, excerpt: e.excerpt }),
    )].filter(Boolean).join('\n');
    // Capture only the approved data before yielding. Do not accept ambient
    // env, MCP servers, system prompts, workspace grants or permission modes.
    const cleanSpec: AgentHostSessionSpec = {
      cwd: source.spec.cwd, slug, runtime: target.id,
      model: handoff.targetModel ?? undefined,
      structuredContextSummary: context,
      supportsContextRebuild: true,
      billingMode: handoff.billingDelta.toBillingMode,
      isLocalOnly: preview.targetLocalOnly,
    };
    await this.stopSession(slug);
    if (handoff.resumeMode !== 'native_resume') this.persisted.delete(slug);
    const snapshot = await this.startSession(cleanSpec);
    const live = this.live.get(slug);
    if (live) {
      live.activeHandoffId = handoff.handoffId;
      this.emitNdjson(live, 'handoff_committed', {
        handoffId: handoff.handoffId,
        previewDigest: handoff.previewDigest,
        fromRuntime: handoff.sourceRuntimeId,
        toRuntime: handoff.targetRuntimeId,
        purpose: handoff.purpose,
        resumeMode: live.resumeMode,
        zeroAmbientAuthorityVerified: true,
      });
      return this.snapshot(live);
    }
    return snapshot;
  }

  async sendTurn(slug: string, prompt: string): Promise<AgentTurnResult> {
    const session = this.live.get(slug);
    if (!session) {
      return { ok: false, output: '', tokensUsed: 0, costUSD: 0, error: `Agent session '${slug}' is not running`, redacted: false };
    }

    let result!: AgentTurnResult;
    const run = session.queue.then(async () => {
      if (this.live.get(slug) !== session) {
        result = { ok: false, output: '', tokensUsed: 0, costUSD: 0, error: `Agent session '${slug}' stopped`, redacted: false };
        return;
      }
      let rawOutput = '';
      let turnTokens = 0;
      let turnCost = 0;
      let errorMsg: string | undefined;

      let content = prompt;
      const scope = session.spec.toolScope ?? (session.spec.mcpServers?.['agent-os-lobby']
        ? this.opts.lobbyTurnScope?.(prompt, session.adapter.id, session.spec.isLocalOnly === true) : undefined);
      if (scope) {
        const scoped = selectTaskScopedToolManifest({
          ...scope, runtimeProfile: session.adapter.id, localOnly: session.spec.isLocalOnly,
        });
        content = '[Task-scoped tools] ' + JSON.stringify(scoped.activeTools.map(tool => ({
          name: tool.name, description: tool.description, required: tool.requiredParams,
        }))) + '\n' + content;
      }
      if (session.pendingRebuildContext) {
        content = `[Rebuilt Handoff Context — ${session.resumeMode}]\n${session.pendingRebuildContext}\n\n${content}`;
      }
      session.status = 'busy';
      let contextChars = 0;
      if (this.opts.turnContext && !session.activeHandoffId) {
        let timer: NodeJS.Timeout | undefined;
        try {
          const ctx = await Promise.race([
            Promise.resolve().then(() => this.opts.turnContext!({ slug, prompt })),
            new Promise<undefined>((resolveTimeout) => {
              timer = setTimeout(() => resolveTimeout(undefined), this.opts.turnContextTimeoutMs ?? 3_000);
            }),
          ]);
          if (typeof ctx === 'string' && ctx.trim()) {
            content = `${ctx.trim()}\n\n${content}`;
            contextChars = ctx.trim().length;
          }
        } catch {
          // Context is best-effort; the turn itself always runs.
        } finally {
          if (timer) clearTimeout(timer);
        }
      }

      try {
        if (this.live.get(slug) !== session) throw new Error('Session stopped before dispatch.');
        await session.adapter.sendInput(session.handle, { type: 'user', content });
        session.pendingRebuildContext = undefined;
        for await (const evt of session.adapter.readOutput(session.handle)) {
          if (this.live.get(slug) !== session) break;
          if (evt.type === 'output' && evt.content) {
            rawOutput += evt.content;
          } else if (evt.type === 'status' && evt.data && typeof evt.data === 'object') {
            const d = evt.data as {
              session_id?: unknown;
              thread_id?: unknown;
              usage?: { inputTokens?: number; outputTokens?: number; input_tokens?: number; output_tokens?: number; costUSD?: number };
            };
            const sid = typeof d.session_id === 'string' && d.session_id
              ? d.session_id
              : (typeof d.thread_id === 'string' && d.thread_id ? d.thread_id : undefined);
            if (sid && sid !== session.sessionId) {
              session.sessionId = sid;
              this.updatePersistedSession(slug, session.adapter.id, sid, session.spec.model);
            }
            if (d.usage) {
              const inp = d.usage.inputTokens ?? d.usage.input_tokens ?? 0;
              const out = d.usage.outputTokens ?? d.usage.output_tokens ?? 0;
              if (Number.isFinite(inp) && inp > 0) turnTokens += inp;
              if (Number.isFinite(out) && out > 0) turnTokens += out;
              if (typeof d.usage.costUSD === 'number' && Number.isFinite(d.usage.costUSD) && d.usage.costUSD > 0) {
                turnCost += d.usage.costUSD;
              }
            }
          } else if (evt.type === 'error' && evt.content) {
            errorMsg = evt.content;
          }
        }
      } catch (err) {
        errorMsg = err instanceof Error ? err.message : String(err);
      } finally {
        if (this.live.has(slug)) session.status = 'running';
      }

      session.turns += 1;
      session.tokensUsed += turnTokens;
      session.costUSD += turnCost;
      session.lastTurnAt = new Date().toISOString();

      const scanned = redactSensitiveText(rawOutput);
      const safeError = errorMsg ? redactSensitiveText(errorMsg).text : undefined;
      result = {
        ok: !safeError,
        output: scanned.text,
        sessionId: session.sessionId,
        tokensUsed: turnTokens,
        costUSD: Number(turnCost.toFixed(6)),
        ...(safeError ? { error: safeError } : {}),
        redacted: scanned.redacted,
      };
      this.emitNdjson(session, safeError ? 'turn_failed' : 'turn_completed', {
        turns: session.turns,
        tokensUsed: turnTokens,
        costUSD: result.costUSD,
        error: safeError ?? null,
        contextChars,
      });
      this.opts.onEvent?.({
        type: safeError ? 'error' : 'turn',
        slug,
        detail: { turns: session.turns, tokensUsed: turnTokens, costUSD: result.costUSD, error: safeError, contextChars },
      });
    });

    session.queue = run.catch(() => {});
    await run;
    return result;
  }

  async stopSession(slug: string): Promise<boolean> {
    const session = this.live.get(slug);
    if (!session) return false;
    this.live.delete(slug);
    try {
      await session.adapter.stopAgent(session.handle);
    } catch { /* best-effort shutdown */ }
    this.emitNdjson(session, 'session_stopped', { turns: session.turns });
    this.opts.onEvent?.({ type: 'stop', slug });
    return true;
  }

  async stopAll(): Promise<void> {
    const slugs = [...this.live.keys()];
    await Promise.allSettled(slugs.map((slug) => this.stopSession(slug)));
  }
}
