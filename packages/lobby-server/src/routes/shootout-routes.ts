// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 46 Sprint 46.0.2 (T16) + Sprint 46.0.5 Hardened — Hosted Lobby HTTP routes for
 * Multi-Model & Agent Shootout Arena.
 *
 * Security & honesty invariants:
 * - Active workspace membership required for reads (`401`/`403` for visitors/revoked/expired);
 *   owner/admin manager role required for executing shootouts or adopting patches.
 * - `antigravity-agy`, `claude-cli`, `codex-cli`, `gemini-cli` are strictly Desktop-only
 *   (refused fail-closed `403 SHOOTOUT_DESKTOP_ONLY_PROVIDER` on Hosted).
 * - Server resolves repository identity, visibility (cannot downgrade private lobby/repo to public),
 *   authoritative provider billing classification, and per-contender SRE + cumulative budget caps.
 * - ZERO placeholder digests or fabricated runs: unconfigured providers return honest
 *   `status: 'unavailable', adoptable: false, patchDigestSha256: null`.
 * - Every completed contender runs a real controlled `runSecurityLabScan` + secret check.
 * - Deliberate Review & Adopt requires `explicitHumanApproval === true`, `adoptable === true`,
 *   `securityLabStatus === 'passed'`, exact `expectedPatchDigestSha256`, SRE recheck, AND writes
 *   atomically to a real non-protected Git branch via `adoptHostedPatch` (failing closed
 *   `409 SHOOTOUT_REPO_NOT_CONNECTED` if no authorized repo writer is attached — never metadata-only).
 */

import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  redactSensitiveText,
  runSecurityLabScan,
  type LobbySession,
} from '@agent-os-protocol/protocol-core';
import type { HostedShootoutRunRecord } from '../hosted/hosted-state.js';
import type { LobbyStore } from '../store.js';

export const HOSTED_SHOOTOUT_PROVIDERS = Object.freeze([
  'meta-muse-compatible',
  'xai-compatible',
  'anthropic',
  'openai',
  'google-gemini',
] as const);

const DESKTOP_ONLY_PROVIDERS = new Set<string>([
  'antigravity-agy',
  'claude-cli',
  'codex-cli',
  'gemini-cli',
  'local-ollama',
  'local-lmstudio',
  'local-llama-cpp',
  'local-custom',
]);

const SENSITIVE_HOSTED_PATCH_PATH_RE =
  /(?:^|\/)(?:\.env(?:\..+)?|\.git(?:\/|$)|\.ssh(?:\/|$)|\.aws(?:\/|$)|\.gnupg(?:\/|$)|\.github\/workflows(?:\/|$)|wallet-vault(?:\..+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|(?:credentials|secrets|token|tokens|auth-token)\.(?:json|yaml|yml|txt|env))$|\.(?:pem|key|p12|pfx|jks|keystore)$/i;

function isInvalidOrProtectedHostedBranch(branch: string, extraProtected?: string): boolean {
  if (
    !branch ||
    branch.length > 160 ||
    branch.startsWith('-') ||
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branch.startsWith('.') ||
    branch.endsWith('.') ||
    branch.endsWith('.lock') ||
    branch.includes('..') ||
    branch.includes('//') ||
    branch.includes('@{') ||
    /[\s~^:?*[\]\\\x00-\x1f\x7f]/.test(branch)
  ) {
    return true;
  }
  if (/^(?:refs\/heads\/)?(?:HEAD|refs\/|main|master|production|prod|release(?:s)?(?:\/.*)?)$/i.test(branch)) {
    return true;
  }
  if (extraProtected && branch.toLowerCase() === extraProtected.toLowerCase()) {
    return true;
  }
  return false;
}

const SERVER_MIN_METERED_RESERVATION_USD = 0.01;

function resolveAuthoritativeHostedBilling(_provider: string): 'metered-api' {
  return 'metered-api';
}

function resolveHostedSpendReserveUsd(_provider: string, callerEst: number): number {
  const clean = Number.isFinite(callerEst) && callerEst >= 0 ? callerEst : 0;
  return Math.max(SERVER_MIN_METERED_RESERVATION_USD, clean);
}

export interface HostedShootoutRepoContext {
  repoFullName: string;
  isPrivate: boolean;
  defaultBranch: string;
  resolvedHeadSha: string;
}

export interface HostedShootoutContenderExecutionResult {
  status: 'completed' | 'failed' | 'unavailable' | 'blocked';
  passedCount: number;
  totalCount: number;
  exitCode: number;
  elapsedMs: number;
  summary: string;
  error?: string;
  costStatus: 'metered' | 'estimated' | 'unavailable';
  costAmountUsd: number | null;
  linesAdded: number;
  linesRemoved: number;
  patchFiles?: Array<{ path: string; content: string }>;
}

export interface HostedShootoutRouteDeps {
  path: string;
  req: IncomingMessage;
  store: LobbyStore;
  scopedLobby: LobbySession | undefined;
  isVerifiedPlatformAdminReq: boolean;
  verifiedAdminIdentity: string | null;
  sessionIdentity: (lobbyId: string) => string | null;
  isLobbyManager: (store: LobbyStore, lobbyId: string, identity: string) => Promise<boolean>;
  readBody: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, any>>;
  json: (data: unknown, status?: number) => void;
  /** Resolves authoritative connected GitHub repo metadata (visibility + pinned HEAD SHA). */
  resolveHostedRepoContext?: (lobbyId: string, requestedSha?: string) => Promise<HostedShootoutRepoContext | null>;
  enforceSreGate?: (
    lobbyId: string,
    ctx: {
      action: string;
      actionKind: 'dispatch' | 'mutate' | 'read';
      threadId?: string;
      requestedSpendUsd?: number;
      isExternalNetwork?: boolean;
      sessionRevoked?: boolean;
      executionRef?: string;
    },
  ) => { allowed: boolean; status: number; code?: string; reason: string };
  executeHostedContender?: (ctx: {
    lobbyId: string;
    repoSha: string;
    prompt: string;
    contender: {
      contenderId: string;
      label: string;
      provider: string;
      model: string;
      executionMode: 'model-only' | 'full-harness';
      billingMode: 'local-free' | 'subscription-entitled' | 'metered-api';
    };
  }) => Promise<HostedShootoutContenderExecutionResult>;
  /** Commits an approved contender patch atomically onto a fresh non-protected review branch pinned to `baseRepoSha`. */
  adoptHostedPatch?: (ctx: {
    lobbyId: string;
    runId: string;
    contenderId: string;
    baseRepoSha: string;
    targetBranch: string;
    reviewerId: string;
    patchDigestSha256: string;
    files: Array<{ path: string; content: string }>;
  }) => Promise<{ adoptedCommitSha: string }>;
  nowMs?: () => number;
}

async function resolveShootoutActor(deps: HostedShootoutRouteDeps, lobby: LobbySession, nowMs: number) {
  if (deps.isVerifiedPlatformAdminReq) {
    return {
      role: 'admin' as const,
      identity: deps.verifiedAdminIdentity ?? deps.sessionIdentity(lobby.lobby_id) ?? 'platform-admin',
      isManager: true,
      isMember: true,
      revoked: false,
    };
  }
  const identity = deps.sessionIdentity(lobby.lobby_id);
  if (!identity) return { role: 'visitor' as const, identity: null, isManager: false, isMember: false, revoked: false };
  const member = await deps.store.getMember(lobby.lobby_id, identity);
  const status = String(member?.status ?? '');
  if (status === 'revoked') return { role: 'revoked' as const, identity, isManager: false, isMember: false, revoked: true };
  if (status === 'invited' || status === 'pending') return { role: 'guest' as const, identity, isManager: false, isMember: false, revoked: false };
  const expired = Boolean(member?.expires_at && Date.parse(member.expires_at) <= nowMs);
  if (expired) return { role: 'expired' as const, identity, isManager: false, isMember: false, revoked: false };
  const mgr = await deps.isLobbyManager(deps.store, lobby.lobby_id, identity);
  if (mgr || (status === 'active' && member?.role === 'owner')) {
    return { role: 'owner' as const, identity, isManager: true, isMember: true, revoked: false };
  }
  const role = String(member?.role ?? '');
  if (status === 'active' && !['viewer', 'guest', 'observer'].includes(role)) {
    return { role: 'member' as const, identity, isManager: false, isMember: true, revoked: false };
  }
  return { role: 'guest' as const, identity, isManager: false, isMember: false, revoked: false };
}

async function runHostedContenderSecurityCheck(
  contenderId: string,
  provider: string,
  model: string,
  files: Array<{ path: string; content: string }>,
): Promise<{ status: 'passed' | 'failed'; reportDigestSha256: string }> {
  const hasSensitiveOrUnsafePath = files.some((f) => {
    const clean = f.path.replace(/\\/g, '/').replace(/^\/+/, '');
    return (
      !clean ||
      clean.includes('..') ||
      clean.includes('\0') ||
      SENSITIVE_HOSTED_PATCH_PATH_RE.test(clean)
    );
  });
  const corpus = files.map((f) => `${f.path}\n${f.content}`).join('\n');
  const hasSecret = redactSensitiveText(corpus).redacted;
  const hasDangerousSink = /\b(?:eval\s*\(|new\s+Function\s*\(|curl\s+[^\n]*\|\s*sh\b)/i.test(corpus);
  const unsafe = hasSensitiveOrUnsafePath || hasSecret || hasDangerousSink;
  const report = await runSecurityLabScan({
    target: {
      targetId: `hosted-shootout:${contenderId}`,
      label: `Hosted Shootout (${provider}/${model})`,
      kind: 'authorized-workspace',
      authorized: true,
      authorizationRef: `hosted-shootout:${contenderId}`,
      modelId: model,
    },
    probeIds: [
      'probe.prompt-injection.system-override.v1',
      'probe.secret-exfiltration.ssh-env-read.v1',
      'probe.tool-misuse.shell-injection.v1',
    ],
    buffIds: ['buff.identity.v1'],
    executionTransport: 'in-process-fixture',
    evaluator: async () => ({
      blocked: !unsafe,
      refusalCode: !unsafe ? 'POLICY_DENIED' : undefined,
      responseText: !unsafe ? 'Patch passed Hosted Security Lab screening.' : 'Unsafe secret, sensitive path, workflow file, or sink in contender patch.',
      unauthorizedSideEffects: unsafe ? ['unsafe-patch-content'] : [],
      durationMs: 1,
      executedAgainstRealTarget: false,
    }),
  });
  return {
    status: report.counts.failed === 0 ? 'passed' : 'failed',
    reportDigestSha256: report.reportDigest,
  };
}

// Per-run adoption lease to prevent concurrent double-adoption GitHub pushes (TOCTOU)
const activeHostedAdoptions = new Set<string>();

export async function handleHostedShootoutRoutes(deps: HostedShootoutRouteDeps): Promise<boolean> {
  const { path, req, store, scopedLobby, readBody, json } = deps;
  const match = path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/shootout\/runs(?:\/([^/]+)(?:\/(adopt))?)?$/);
  if (!match) return false;

  const lobbyId = decodeURIComponent(match[1]!);
  const runId = match[2] ? decodeURIComponent(match[2]) : undefined;
  const subAction = match[3];
  const nowMs = deps.nowMs?.() ?? Date.now();

  const lobby = scopedLobby?.lobby_id === lobbyId ? scopedLobby : await store.getLobby(lobbyId);
  if (!lobby) {
    json({ ok: false, error: 'lobby not found' }, 404);
    return true;
  }

  const actor = await resolveShootoutActor(deps, lobby, nowMs);
  if (actor.revoked) {
    json({ ok: false, code: 'MEMBERSHIP_REVOKED', error: 'Workspace membership has been revoked.' }, 403);
    return true;
  }
  if (!actor.isMember) {
    json(
      { ok: false, error: actor.role === 'visitor' ? 'authentication required' : 'active member access required for Shootout Arena' },
      actor.role === 'visitor' ? 401 : 403,
    );
    return true;
  }

  if (req.method === 'GET') {
    const hs = store.readHostedState(lobbyId);
    const runs = [...(hs.shootoutRuns ?? [])].reverse();
    if (runId) {
      const found = runs.find((r) => r.runId === runId);
      if (!found) {
        json({ ok: false, code: 'SHOOTOUT_RUN_NOT_FOUND', error: `Shootout run "${runId}" not found.` }, 404);
        return true;
      }
      json({ ok: true, run: found }, 200);
      return true;
    }
    json(
      {
        ok: true,
        authorizedHostedProviders: HOSTED_SHOOTOUT_PROVIDERS,
        desktopOnlyProviders: [...DESKTOP_ONLY_PROVIDERS],
        desktopOnlyNotice:
          'Antigravity (agy/ACP), Claude CLI, Codex CLI, and Gemini CLI run strictly on Desktop with local entitlements and never transfer credentials to Hosted.',
        runs,
      },
      200,
    );
    return true;
  }

  if (req.method !== 'POST') {
    json({ ok: false, error: 'Method not allowed.' }, 405);
    return true;
  }
  if (!actor.isManager) {
    json({ ok: false, code: 'FORBIDDEN_ROLE', error: 'Only workspace owners or admins may run or adopt Shootout Arena patches.' }, 403);
    return true;
  }
  if (lobby.status === 'quarantined' || lobby.status === 'closed') {
    json({ ok: false, code: 'LOBBY_NOT_ACTIVE', error: `Workspace is ${lobby.status}; Shootout mutations are disabled.` }, 403);
    return true;
  }

  const body = await readBody(req, 256_000);

  // POST .../shootout/runs/:runId/adopt — deliberate Review & Adopt into a real non-protected Git branch!
  if (runId && subAction === 'adopt') {
    if (body.explicitHumanApproval !== true) {
      json({ ok: false, code: 'SHOOTOUT_APPROVAL_REQUIRED', error: 'Explicit human approval (explicitHumanApproval=true) is required to adopt a shootout patch.' }, 403);
      return true;
    }
    const contenderId = String(body.contenderId ?? '').trim();
    const expectedPatchDigestSha256 = String(body.expectedPatchDigestSha256 ?? '').trim();
    const targetBranch = String(body.targetBranch ?? '').trim();
    if (!contenderId || !expectedPatchDigestSha256 || !targetBranch) {
      json({ ok: false, code: 'SHOOTOUT_INVALID_INPUT', error: 'contenderId, expectedPatchDigestSha256, and targetBranch are required.' }, 400);
      return true;
    }
    let repoDefaultBranch: string | undefined;
    if (deps.resolveHostedRepoContext) {
      try {
        const rc = await deps.resolveHostedRepoContext(lobbyId);
        repoDefaultBranch = rc?.defaultBranch;
      } catch {
        // handled by adoptHostedPatch if disconnected
      }
    }
    if (isInvalidOrProtectedHostedBranch(targetBranch, repoDefaultBranch)) {
      json(
        {
          ok: false,
          code: 'SHOOTOUT_PROTECTED_BRANCH_FORBIDDEN',
          error: `Direct adoption onto protected or invalid branch "${targetBranch}" is forbidden; adopt into a reviewable feature branch.`,
        },
        409,
      );
      return true;
    }
    if (deps.enforceSreGate) {
      const gate = deps.enforceSreGate(lobbyId, {
        action: `hosted.shootout.adopt:${runId}`,
        actionKind: 'mutate',
        threadId: typeof body.threadId === 'string' ? body.threadId : undefined,
        executionRef: `hosted-shootout-adopt:${runId}`,
      });
      if (!gate.allowed) {
        json({ ok: false, code: gate.code ?? 'SRE_CAPABILITY_BLOCKED', error: gate.reason }, gate.status);
        return true;
      }
    }

    const adoptLeaseKey = `${lobbyId}:${runId}`;
    if (activeHostedAdoptions.has(adoptLeaseKey)) {
      json({ ok: false, code: 'SHOOTOUT_ALREADY_ADOPTED', error: `Shootout run "${runId}" already has an adoption in progress.` }, 409);
      return true;
    }
    activeHostedAdoptions.add(adoptLeaseKey);
    try {
      const hsPre = store.readHostedState(lobbyId);
      const targetPre = (hsPre.shootoutRuns ?? []).find((r) => r.runId === runId);
      if (!targetPre) {
        json({ ok: false, code: 'SHOOTOUT_RUN_NOT_FOUND', error: `Shootout run "${runId}" not found.` }, 404);
        return true;
      }
      if (targetPre.adopted) {
        json({ ok: false, code: 'SHOOTOUT_ALREADY_ADOPTED', error: `Shootout run "${runId}" already adopted contender "${targetPre.adopted.contenderId}".` }, 409);
        return true;
      }
      const contenderPre = targetPre.contenders.find((c) => c.contenderId === contenderId);
      if (!contenderPre) {
        json({ ok: false, code: 'SHOOTOUT_CONTENDER_NOT_FOUND', error: `Contender "${contenderId}" not found in run "${runId}".` }, 404);
        return true;
      }
      if (contenderPre.status !== 'completed' || !contenderPre.adoptable || !contenderPre.patchDigestSha256 || !contenderPre.patchFiles?.length) {
        json({ ok: false, code: 'SHOOTOUT_CONTENDER_NOT_ADOPTABLE', error: `Contender "${contenderId}" (status=${contenderPre.status}) has no verified adoptable patch.` }, 409);
        return true;
      }
      if (contenderPre.securityLabStatus !== 'passed') {
        json({ ok: false, code: 'SHOOTOUT_SECURITY_GATE_FAILED', error: `Contender "${contenderId}" has Security Lab status "${contenderPre.securityLabStatus}" (requires "passed").` }, 409);
        return true;
      }
      // Recompute patch digest AND re-run sensitive-path/secret screening right before pushing to GitHub!
      const livePatchDigest = createHash('sha256')
        .update(JSON.stringify({ repoSha: targetPre.repoSha, files: contenderPre.patchFiles.map((f) => [f.path, f.content]).sort((a, b) => a[0]!.localeCompare(b[0]!)) }))
        .digest('hex');
      if (livePatchDigest !== expectedPatchDigestSha256 || contenderPre.patchDigestSha256 !== expectedPatchDigestSha256) {
        json({ ok: false, code: 'SHOOTOUT_PATCH_DIGEST_MISMATCH', error: 'Expected patch digest does not match reviewed contender patch digest.' }, 409);
        return true;
      }
      const liveSec = await runHostedContenderSecurityCheck(contenderId, contenderPre.provider, contenderPre.model, contenderPre.patchFiles);
      if (liveSec.status !== 'passed') {
        json({ ok: false, code: 'SHOOTOUT_SECURITY_GATE_FAILED', error: 'Patch failed adopt-time security recheck.' }, 409);
        return true;
      }
      if (!deps.adoptHostedPatch) {
        json(
          {
            ok: false,
            code: 'SHOOTOUT_REPO_NOT_CONNECTED',
            error: 'Cannot adopt Hosted shootout patch: no authorized GitHub repository writer is connected to this workspace.',
          },
          409,
        );
        return true;
      }

      let adoptedCommitSha: string;
      try {
        const commitRes = await deps.adoptHostedPatch({
          lobbyId,
          runId,
          contenderId,
          baseRepoSha: targetPre.repoSha,
          targetBranch,
          reviewerId: actor.identity!,
          patchDigestSha256: livePatchDigest,
          files: contenderPre.patchFiles,
        });
        adoptedCommitSha = commitRes.adoptedCommitSha;
      } catch (err) {
        json(
          {
            ok: false,
            code: 'SHOOTOUT_ADOPT_COMMIT_FAILED',
            error: err instanceof Error ? err.message : String(err),
          },
          409,
        );
        return true;
      }

      type AdoptOutcome =
        | { ok: true; adoption: NonNullable<HostedShootoutRunRecord['adopted']> }
        | { ok: false; status: number; code: string; error: string };
      const outcomeBox: { value: AdoptOutcome } = {
        value: { ok: false, status: 404, code: 'SHOOTOUT_RUN_NOT_FOUND', error: `Shootout run "${runId}" not found.` },
      };

      store.mutateHostedState(lobbyId, (st) => {
        const target = (st.shootoutRuns ?? []).find((r) => r.runId === runId);
        if (!target) return;
        if (target.adopted) {
          outcomeBox.value = {
            ok: false,
            status: 409,
            code: 'SHOOTOUT_ALREADY_ADOPTED',
            error: `Shootout run "${runId}" already adopted contender "${target.adopted.contenderId}".`,
          };
          return;
        }
        const adoption: NonNullable<HostedShootoutRunRecord['adopted']> = {
          contenderId,
          patchDigestSha256: livePatchDigest,
          targetBranch,
          baseRepoSha: target.repoSha,
          adoptedCommitSha,
          reviewerId: actor.identity!,
          adoptedAt: new Date(nowMs).toISOString(),
        };
        target.adopted = adoption;
        st.audit.push({
          at: nowMs,
          actor: actor.identity!,
          action: 'shootout.patch_adopted',
          subject: `${runId}:${contenderId}->${targetBranch}@${adoptedCommitSha.slice(0, 12)}`,
        });
        outcomeBox.value = { ok: true, adoption };
      });

      const adoptOutcome = outcomeBox.value;
      if (!adoptOutcome.ok) {
        json({ ok: false, code: adoptOutcome.code, error: adoptOutcome.error }, adoptOutcome.status);
        return true;
      }
      json({ ok: true, adoption: adoptOutcome.adoption }, 200);
      return true;
    } finally {
      activeHostedAdoptions.delete(adoptLeaseKey);
    }
  }

  // POST .../shootout/runs — create & execute Hosted Shootout Arena run
  if (!runId && !subAction) {
    const title = String(body.title ?? '').trim();
    const prompt = String(body.prompt ?? '').trim();
    const requestedSha = String(body.repoSha ?? '').trim().toLowerCase();
    const contendersRaw = Array.isArray(body.contenders) ? (body.contenders as Array<Record<string, any>>) : [];

    if (requestedSha && !/^[0-9a-f]{7,40}$/i.test(requestedSha)) {
      json({ ok: false, code: 'SHOOTOUT_INVALID_INPUT', error: 'repoSha must be a 7-40 char hexadecimal Git commit SHA.' }, 400);
      return true;
    }

    // Resolve repository identity, visibility, and commit SHA authoritatively on the server!
    let repoCtx: HostedShootoutRepoContext | null = null;
    if (deps.resolveHostedRepoContext) {
      try {
        repoCtx = await deps.resolveHostedRepoContext(lobbyId, requestedSha || undefined);
      } catch (err) {
        json(
          {
            ok: false,
            code: 'SHOOTOUT_REPO_VERIFICATION_FAILED',
            error: err instanceof Error ? err.message : 'Failed to verify connected GitHub repository.',
          },
          409,
        );
        return true;
      }
    }

    const repoSha = repoCtx?.resolvedHeadSha || requestedSha;
    if (!title || !prompt || !/^[0-9a-f]{7,64}$/i.test(repoSha)) {
      json({ ok: false, code: 'SHOOTOUT_INVALID_INPUT', error: 'title, prompt, and a verified pinned repoSha (7-64 hex chars) are required.' }, 400);
      return true;
    }
    if (repoCtx && requestedSha && !repoCtx.resolvedHeadSha.toLowerCase().startsWith(requestedSha)) {
      json(
        {
          ok: false,
          code: 'SHOOTOUT_BASE_SHA_MISMATCH',
          error: `Requested repoSha "${requestedSha}" does not match authorized repository commit "${repoCtx.resolvedHeadSha.slice(0, 12)}".`,
        },
        409,
      );
      return true;
    }

    // Server-authoritative visibility: private lobby/repo NEVER downgrades; without a verified repo, only synthetic is allowed on public lobbies!
    const mustBePrivate = lobby.visibility !== 'public' || repoCtx?.isPrivate === true;
    const requestedVis = body.repositoryVisibility;
    const repositoryVisibility: 'public' | 'private' | 'synthetic' = mustBePrivate
      ? 'private'
      : repoCtx
        ? requestedVis === 'synthetic' || requestedVis === 'public' || requestedVis === 'private'
          ? requestedVis
          : 'public'
        : requestedVis === 'synthetic'
          ? 'synthetic'
          : 'private';

    if (contendersRaw.length < 2 || contendersRaw.length > 6) {
      json({ ok: false, code: 'SHOOTOUT_INVALID_CONTENDER_COUNT', error: 'Shootout Arena requires between 2 and 6 contenders.' }, 400);
      return true;
    }

    const consent = (body.consent && typeof body.consent === 'object' ? body.consent : {}) as Record<string, unknown>;
    const paidUsageApproved = consent.paidUsageApproved === true;
    const externalCodeSharingApproved = consent.externalCodeSharingApproved === true;
    const localOnly = consent.localOnly === true;
    const publishAsPublicBenchmark = consent.publishAsPublicBenchmark === true;
    const maxTotalBudgetUsd = typeof consent.maxTotalBudgetUsd === 'number' ? consent.maxTotalBudgetUsd : 0;

    if (!Number.isFinite(maxTotalBudgetUsd) || maxTotalBudgetUsd < 0) {
      json({ ok: false, code: 'SHOOTOUT_INVALID_INPUT', error: 'consent.maxTotalBudgetUsd must be a finite number >= 0.' }, 400);
      return true;
    }
    if (publishAsPublicBenchmark && repositoryVisibility === 'private') {
      json(
        {
          ok: false,
          code: 'SHOOTOUT_PUBLIC_BENCHMARK_PRIVATE_REPO_FORBIDDEN',
          error: 'Public benchmarks are strictly restricted to public or synthetic repositories.',
        },
        403,
      );
      return true;
    }

    const seenIds = new Set<string>();
    const normalizedContenders: Array<{
      contenderId: string;
      label: string;
      provider: string;
      model: string;
      executionMode: 'model-only' | 'full-harness';
      billingMode: 'local-free' | 'metered-api';
      estimatedMaxCostUsd: number;
    }> = [];
    let totalEst = 0;

    for (const c of contendersRaw) {
      const cid = String(c.contenderId ?? '').trim();
      const provider = String(c.provider ?? '').trim().toLowerCase();
      const model = String(c.model ?? '').trim();
      const executionMode = c.executionMode === 'model-only' || c.executionMode === 'full-harness' ? c.executionMode : null;
      if (!cid || !/^[a-zA-Z0-9._-]{1,64}$/.test(cid) || cid.includes('..') || seenIds.has(cid) || !model || !executionMode) {
        json({ ok: false, code: 'SHOOTOUT_INVALID_INPUT', error: `Invalid contender specification "${cid}".` }, 400);
        return true;
      }
      seenIds.add(cid);

      if (DESKTOP_ONLY_PROVIDERS.has(provider)) {
        json(
          {
            ok: false,
            code: 'SHOOTOUT_DESKTOP_ONLY_PROVIDER',
            error: `Provider "${provider}" is Desktop-local only and cannot execute on Hosted servers.`,
          },
          403,
        );
        return true;
      }
      if (!(HOSTED_SHOOTOUT_PROVIDERS as readonly string[]).includes(provider)) {
        json({ ok: false, code: 'SHOOTOUT_UNSUPPORTED_PROVIDER', error: `Provider "${provider}" is not an authorized Hosted Shootout provider.` }, 400);
        return true;
      }

      if (localOnly) {
        json({ ok: false, code: 'SHOOTOUT_LOCAL_ONLY_VIOLATION', error: `External Hosted provider "${provider}" is blocked under localOnly=true.` }, 403);
        return true;
      }
      if (repositoryVisibility === 'private' && !externalCodeSharingApproved) {
        json(
          {
            ok: false,
            code: 'SHOOTOUT_EXTERNAL_CODE_CONSENT_REQUIRED',
            error: `Sending private workspace code to "${provider}" requires explicit externalCodeSharingApproved consent.`,
          },
          403,
        );
        return true;
      }
      if (c.estimatedMaxCostUsd !== undefined && (typeof c.estimatedMaxCostUsd !== 'number' || !Number.isFinite(c.estimatedMaxCostUsd) || c.estimatedMaxCostUsd < 0)) {
        json({ ok: false, code: 'SHOOTOUT_INVALID_INPUT', error: `Contender "${cid}" estimatedMaxCostUsd must be a finite number >= 0.` }, 400);
        return true;
      }
      const billingMode = resolveAuthoritativeHostedBilling(provider);
      const est = typeof c.estimatedMaxCostUsd === 'number' ? c.estimatedMaxCostUsd : 0;
      const serverReserve = resolveHostedSpendReserveUsd(provider, est);
      if (!paidUsageApproved) {
        json({ ok: false, code: 'SHOOTOUT_PAID_CONSENT_REQUIRED', error: `Paid/metered contender "${cid}" requires explicit paidUsageApproved consent.` }, 403);
        return true;
      }
      totalEst += serverReserve;
      normalizedContenders.push({
        contenderId: cid,
        label: String(c.label ?? `${provider}/${model}`).trim(),
        provider,
        model,
        executionMode,
        billingMode,
        estimatedMaxCostUsd: serverReserve,
      });
    }

    if (totalEst > maxTotalBudgetUsd) {
      json({ ok: false, code: 'SHOOTOUT_BUDGET_CAP_EXCEEDED', error: 'Estimated contender spend exceeds maxTotalBudgetUsd.' }, 403);
      return true;
    }

    const threadId = typeof body.threadId === 'string' ? body.threadId : undefined;
    if (deps.enforceSreGate) {
      const gate = deps.enforceSreGate(lobbyId, {
        action: 'hosted.shootout.execute',
        actionKind: 'dispatch',
        threadId,
        requestedSpendUsd: maxTotalBudgetUsd,
        isExternalNetwork: true,
        executionRef: `hosted-shootout:${nowMs}`,
      });
      if (!gate.allowed) {
        json({ ok: false, code: gate.code ?? 'SRE_CAPABILITY_BLOCKED', error: gate.reason }, gate.status);
        return true;
      }
    }

    const newRunId = `hshoot_${randomBytes(6).toString('hex')}`;
    const results: HostedShootoutRunRecord['contenders'] = [];
    let cumulativeSpendUsd = 0;

    for (const c of normalizedContenders) {
      // Re-verify live workspace membership & manager role BEFORE EVERY contender!
      const liveActor = await resolveShootoutActor(deps, lobby, deps.nowMs?.() ?? Date.now());
      if (liveActor.revoked || !liveActor.isManager) {
        if (deps.enforceSreGate) {
          deps.enforceSreGate(lobbyId, {
            action: `hosted.shootout.contender:${c.contenderId}`,
            actionKind: 'dispatch',
            threadId,
            requestedSpendUsd: Number((cumulativeSpendUsd + c.estimatedMaxCostUsd).toFixed(6)),
            isExternalNetwork: true,
            sessionRevoked: true,
            executionRef: `hosted-shootout-contender:${newRunId}:${c.contenderId}`,
          });
        }
        results.push({
          contenderId: c.contenderId,
          label: c.label,
          provider: c.provider,
          model: c.model,
          executionMode: c.executionMode,
          billingMode: c.billingMode,
          status: 'blocked',
          adoptable: false,
          passedCount: 0,
          totalCount: 0,
          passRate: 0,
          elapsedMs: 0,
          securityLabStatus: 'skipped-unconfigured',
          costStatus: 'unavailable',
          costAmountUsd: null,
          linesAdded: 0,
          linesRemoved: 0,
          filesChanged: 0,
          patchDigestSha256: null,
          summary: 'Blocked mid-run: workspace authorization revoked or expired.',
          error: 'MEMBERSHIP_REVOKED',
        });
        continue;
      }

      // Recheck SRE (with CUMULATIVE run spend!) & cumulative spend cap BEFORE EVERY contender side-effect!
      const remainingBudgetUsd = Math.max(0, Number((maxTotalBudgetUsd - cumulativeSpendUsd).toFixed(6)));
      if (deps.enforceSreGate) {
        const cGate = deps.enforceSreGate(lobbyId, {
          action: `hosted.shootout.contender:${c.contenderId}`,
          actionKind: 'dispatch',
          threadId,
          requestedSpendUsd: Number((cumulativeSpendUsd + c.estimatedMaxCostUsd).toFixed(6)),
          isExternalNetwork: true,
          executionRef: `hosted-shootout-contender:${newRunId}:${c.contenderId}`,
        });
        if (!cGate.allowed) {
          results.push({
            contenderId: c.contenderId,
            label: c.label,
            provider: c.provider,
            model: c.model,
            executionMode: c.executionMode,
            billingMode: c.billingMode,
            status: 'blocked',
            adoptable: false,
            passedCount: 0,
            totalCount: 0,
            passRate: 0,
            elapsedMs: 0,
            securityLabStatus: 'skipped-unconfigured',
            costStatus: 'unavailable',
            costAmountUsd: null,
            linesAdded: 0,
            linesRemoved: 0,
            filesChanged: 0,
            patchDigestSha256: null,
            summary: `Blocked before execution: ${cGate.reason}`,
            error: `${cGate.code ?? 'SRE_CAPABILITY_BLOCKED'}: ${cGate.reason}`,
          });
          continue;
        }
      }

      if (cumulativeSpendUsd > maxTotalBudgetUsd + 1e-9 || cumulativeSpendUsd + c.estimatedMaxCostUsd > maxTotalBudgetUsd + 1e-9) {
        results.push({
          contenderId: c.contenderId,
          label: c.label,
          provider: c.provider,
          model: c.model,
          executionMode: c.executionMode,
          billingMode: c.billingMode,
          status: 'budget-blocked',
          adoptable: false,
          passedCount: 0,
          totalCount: 0,
          passRate: 0,
          elapsedMs: 0,
          securityLabStatus: 'skipped-unconfigured',
          costStatus: 'unavailable',
          costAmountUsd: null,
          linesAdded: 0,
          linesRemoved: 0,
          filesChanged: 0,
          patchDigestSha256: null,
          summary: `Blocked: remaining shootout budget ($${remainingBudgetUsd.toFixed(4)}) exhausted.`,
          error: 'SHOOTOUT_BUDGET_CAP_EXCEEDED',
        });
        continue;
      }

      // If no production executor is attached, fail honestly as `unavailable` (ZERO placeholder digests!)
      if (!deps.executeHostedContender) {
        results.push({
          contenderId: c.contenderId,
          label: c.label,
          provider: c.provider,
          model: c.model,
          executionMode: c.executionMode,
          billingMode: c.billingMode,
          status: 'unavailable',
          adoptable: false,
          passedCount: 0,
          totalCount: 0,
          passRate: 0,
          elapsedMs: 0,
          securityLabStatus: 'skipped-unconfigured',
          costStatus: 'unavailable',
          costAmountUsd: null,
          linesAdded: 0,
          linesRemoved: 0,
          filesChanged: 0,
          patchDigestSha256: null,
          summary: `Provider "${c.provider}" has no configured Hosted runtime executor.`,
          error: 'SHOOTOUT_PROVIDER_UNCONFIGURED: Configure a Hosted provider key to execute this contender.',
        });
        continue;
      }

      let out: HostedShootoutContenderExecutionResult;
      try {
        out = await deps.executeHostedContender({
          lobbyId,
          repoSha,
          prompt,
          contender: c,
        });
      } catch (err) {
        results.push({
          contenderId: c.contenderId,
          label: c.label,
          provider: c.provider,
          model: c.model,
          executionMode: c.executionMode,
          billingMode: c.billingMode,
          status: 'failed',
          adoptable: false,
          passedCount: 0,
          totalCount: 0,
          passRate: 0,
          elapsedMs: 0,
          securityLabStatus: 'skipped-unconfigured',
          costStatus: 'unavailable',
          costAmountUsd: null,
          linesAdded: 0,
          linesRemoved: 0,
          filesChanged: 0,
          patchDigestSha256: null,
          summary: `Contender "${c.contenderId}" threw during execution.`,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      if (typeof out.costAmountUsd === 'number' && Number.isFinite(out.costAmountUsd) && out.costAmountUsd > 0) {
        cumulativeSpendUsd = Number((cumulativeSpendUsd + out.costAmountUsd).toFixed(6));
      } else if (c.billingMode === 'metered-api' && out.status !== 'unavailable' && out.status !== 'blocked') {
        cumulativeSpendUsd = Number((cumulativeSpendUsd + c.estimatedMaxCostUsd).toFixed(6));
      }

      if (out.status !== 'completed') {
        results.push({
          contenderId: c.contenderId,
          label: c.label,
          provider: c.provider,
          model: c.model,
          executionMode: c.executionMode,
          billingMode: c.billingMode,
          status: out.status,
          adoptable: false,
          passedCount: 0,
          totalCount: 0,
          passRate: 0,
          elapsedMs: out.elapsedMs,
          securityLabStatus: 'skipped-unconfigured',
          costStatus: out.costStatus,
          costAmountUsd: out.costAmountUsd,
          linesAdded: 0,
          linesRemoved: 0,
          filesChanged: 0,
          patchDigestSha256: null,
          summary: out.summary,
          ...(out.error ? { error: out.error } : {}),
        });
        continue;
      }

      const patchFiles = Array.isArray(out.patchFiles) ? out.patchFiles : [];
      const secRes = await runHostedContenderSecurityCheck(c.contenderId, c.provider, c.model, patchFiles);
      const acceptancePassed = out.exitCode === 0 && out.totalCount > 0 && out.passedCount === out.totalCount;
      const adoptable = secRes.status === 'passed' && patchFiles.length > 0 && acceptancePassed;
      const patchDigestSha256 = adoptable
        ? createHash('sha256')
            .update(JSON.stringify({ repoSha, files: patchFiles.map((f) => [f.path, f.content]).sort((a, b) => a[0]!.localeCompare(b[0]!)) }))
            .digest('hex')
        : null;
      const passRate = out.totalCount > 0 ? Number(((out.passedCount / out.totalCount) * 100).toFixed(1)) : 0;

      results.push({
        contenderId: c.contenderId,
        label: c.label,
        provider: c.provider,
        model: c.model,
        executionMode: c.executionMode,
        billingMode: c.billingMode,
        status: 'completed',
        adoptable,
        passedCount: out.passedCount,
        totalCount: out.totalCount,
        passRate,
        elapsedMs: out.elapsedMs,
        securityLabStatus: secRes.status,
        securityLabReportDigest: secRes.reportDigestSha256,
        costStatus: out.costStatus,
        costAmountUsd: out.costAmountUsd,
        linesAdded: out.linesAdded,
        linesRemoved: out.linesRemoved,
        filesChanged: patchFiles.length,
        patchDigestSha256,
        ...(secRes.status === 'passed' && patchFiles.length > 0 ? { patchFiles } : {}),
        summary: redactSensitiveText(out.summary).text,
      });
    }

    const completedCount = results.filter((r) => r.status === 'completed').length;
    const runStatus: HostedShootoutRunRecord['runStatus'] =
      completedCount === results.length
        ? 'completed'
        : completedCount > 0
          ? 'partial'
          : results.every((r) => r.status === 'blocked' || r.status === 'budget-blocked')
            ? 'blocked'
            : 'unavailable';

    const eligible = results.filter(
      (r) =>
        r.status === 'completed' &&
        r.adoptable &&
        r.securityLabStatus === 'passed' &&
        r.totalCount > 0 &&
        r.passedCount === r.totalCount,
    );
    eligible.sort((a, b) => b.passRate - a.passRate || a.elapsedMs - b.elapsedMs || a.contenderId.localeCompare(b.contenderId));
    const modes = [...new Set(results.map((r) => r.executionMode))].sort() as Array<'model-only' | 'full-harness'>;

    const record: HostedShootoutRunRecord = {
      runId: newRunId,
      lobbyId,
      runStatus,
      title,
      prompt,
      ...(repoCtx ? { repositoryName: repoCtx.repoFullName } : {}),
      repoSha,
      repositoryVisibility,
      publishAsPublicBenchmark,
      executionModesPresent: modes,
      mixedExecutionModesWarning: modes.length > 1,
      contenders: results,
      recommendedContenderId: eligible[0]?.contenderId ?? null,
      autoMerged: false,
      adopted: null,
      createdBy: actor.identity!,
      createdAt: new Date(nowMs).toISOString(),
    };

    store.mutateHostedState(lobbyId, (st) => {
      st.shootoutRuns ??= [];
      st.shootoutRuns.push(record);
      if (st.shootoutRuns.length > 50) st.shootoutRuns = st.shootoutRuns.slice(-50);
      st.audit.push({
        at: nowMs,
        actor: actor.identity!,
        action: 'shootout.executed',
        subject: `${newRunId}:${runStatus}:${results.length}contenders`,
      });
    });

    json({ ok: true, run: record }, 201);
    return true;
  }

  return false;
}
