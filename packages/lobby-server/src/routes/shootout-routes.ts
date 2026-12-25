// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 46 Sprint 46.0.2 (T16) — Hosted Lobby HTTP routes for Multi-Model & Agent Shootout Arena.
 *
 * Security & parity invariants:
 * - Active workspace membership required for reads (`401`/`403` for visitors/revoked/expired);
 *   owner/admin manager role required for executing shootouts or adopting patches.
 * - `antigravity-agy` is strictly Desktop-only (refused fail-closed `403 SHOOTOUT_DESKTOP_ONLY_PROVIDER`
 *   on Hosted so local Antigravity credentials are never transferred to cloud servers).
 * - Enforces identical 2–6 contender bounds, explicit `model-only` vs `full-harness` labels,
 *   pre-run paid & private-repo external-code-sharing consent, public-benchmark privacy guard,
 *   Agent SRE + monotonic policy gate, and deliberate Review & Adopt (never auto-merge, refuses
 *   protected branches and failed Security Lab patches, pinned to `expectedPatchDigestSha256`).
 */

import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { LobbySession } from '@agent-os-protocol/protocol-core';
import type { HostedShootoutRunRecord } from '../hosted/hosted-state.js';
import type { LobbyStore } from '../store.js';

export const HOSTED_SHOOTOUT_PROVIDERS = Object.freeze([
  'meta-muse-compatible',
  'xai-compatible',
  'anthropic',
  'openai',
  'google-gemini',
  'local-ollama',
  'local-lmstudio',
  'local-llama-cpp',
  'local-custom',
] as const);

const HOSTED_LOCAL_PROVIDERS = new Set<string>([
  'local-ollama',
  'local-lmstudio',
  'local-llama-cpp',
  'local-custom',
]);

const DESKTOP_ONLY_PROVIDERS = new Set<string>([
  'antigravity-agy',
  'claude-cli',
  'codex-cli',
  'gemini-cli',
]);

const PROTECTED_BRANCH_RE = /^(?:refs\/heads\/)?(?:main|master|production|prod|release\/.+)$/i;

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
  enforceSreGate?: (
    lobbyId: string,
    ctx: {
      action: string;
      actionKind: 'dispatch' | 'mutate' | 'read';
      threadId?: string;
      requestedSpendUsd?: number;
      isExternalNetwork?: boolean;
      executionRef?: string;
    },
  ) => { allowed: boolean; status: number; code?: string; reason: string };
  executeHostedContender?: (ctx: {
    lobbyId: string;
    repoSha: string;
    prompt: string;
    contender: HostedShootoutRunRecord['contenders'][number];
  }) => Promise<{
    passedCount: number;
    totalCount: number;
    exitCode: number;
    elapsedMs: number;
    summary: string;
    securityLabStatus: 'passed' | 'failed' | 'skipped-unconfigured';
    securityLabFailedCases?: number;
    securityLabTotalCases?: number;
    costStatus: 'metered' | 'estimated' | 'unavailable';
    costAmountUsd: number | null;
    linesAdded: number;
    linesRemoved: number;
    filesChanged: number;
    patchDigestSha256: string;
  }>;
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

export async function handleHostedShootoutRoutes(deps: HostedShootoutRouteDeps): Promise<boolean> {
  const { path, req, store, scopedLobby, readBody, json } = deps;
  const match = path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/shootout\/runs(?:\/([^/]+)(?:\/(adopt))?)?$/);
  if (!match) return false;

  const lobbyId = decodeURIComponent(match[1]);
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

  if (req.method === 'GET' && !subAction) {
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
          'Antigravity (agy/ACP), Claude CLI, Codex CLI, and Gemini CLI execute strictly on Desktop with local session entitlements and never transfer credentials to Hosted servers.',
        runs: runs.slice(0, 50),
      },
      200,
    );
    return true;
  }

  if (req.method !== 'POST') {
    json({ ok: false, error: 'method not allowed' }, 405);
    return true;
  }

  if (!actor.isManager || !actor.identity) {
    json({ ok: false, error: 'owner or admin role required for Shootout Arena mutations' }, 403);
    return true;
  }

  const body = await readBody(req);

  // POST .../shootout/runs/:runId/adopt — deliberate Review & Adopt
  if (runId && subAction === 'adopt') {
    const contenderId = String(body.contenderId ?? '').trim();
    const expectedPatchDigestSha256 = String(body.expectedPatchDigestSha256 ?? '').trim();
    const targetBranch = String(body.targetBranch ?? '').trim();
    if (!contenderId || !expectedPatchDigestSha256 || !targetBranch) {
      json({ ok: false, code: 'SHOOTOUT_INVALID_INPUT', error: 'contenderId, expectedPatchDigestSha256, and targetBranch are required.' }, 400);
      return true;
    }
    if (PROTECTED_BRANCH_RE.test(targetBranch)) {
      json(
        {
          ok: false,
          code: 'SHOOTOUT_PROTECTED_BRANCH_FORBIDDEN',
          error: `Direct adoption onto protected branch "${targetBranch}" is forbidden; adopt into a reviewable feature branch.`,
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

    type AdoptOutcome =
      | { ok: true; adoption: NonNullable<HostedShootoutRunRecord['adopted']> }
      | { ok: false; status: number; code: string; error: string };
    const outcomeBox: { value: AdoptOutcome } = {
      value: {
        ok: false,
        status: 404,
        code: 'SHOOTOUT_RUN_NOT_FOUND',
        error: `Shootout run "${runId}" not found.`,
      },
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
      const contender = target.contenders.find((c) => c.contenderId === contenderId);
      if (!contender) {
        outcomeBox.value = {
          ok: false,
          status: 404,
          code: 'SHOOTOUT_CONTENDER_NOT_FOUND',
          error: `Contender "${contenderId}" not found in shootout run "${runId}".`,
        };
        return;
      }
      if (contender.securityLabStatus === 'failed') {
        outcomeBox.value = {
          ok: false,
          status: 409,
          code: 'SHOOTOUT_SECURITY_GATE_FAILED',
          error: `Contender "${contenderId}" failed Security Lab checks and cannot be adopted.`,
        };
        return;
      }
      if (contender.patchDigestSha256 !== expectedPatchDigestSha256) {
        outcomeBox.value = {
          ok: false,
          status: 409,
          code: 'SHOOTOUT_PATCH_DIGEST_MISMATCH',
          error: 'Expected patch digest does not match reviewed contender patch digest.',
        };
        return;
      }
      const adoption = {
        contenderId,
        patchDigestSha256: contender.patchDigestSha256,
        targetBranch,
        reviewerId: actor.identity!,
        adoptedAt: new Date(nowMs).toISOString(),
      };
      target.adopted = adoption;
      st.audit.push({
        at: nowMs,
        actor: actor.identity!,
        action: 'shootout.patch_adopted',
        subject: `${runId}:${contenderId}->${targetBranch}`,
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
  }

  // POST .../shootout/runs — create & execute Hosted Shootout Arena run
  if (!runId && !subAction) {
    const title = String(body.title ?? '').trim();
    const prompt = String(body.prompt ?? '').trim();
    const repoSha = String(body.repoSha ?? '').trim().toLowerCase();
    const repositoryVisibility = (body.repositoryVisibility ?? (lobby.visibility === 'public' ? 'public' : 'private')) as
      | 'public'
      | 'private'
      | 'synthetic';
    const contendersRaw = Array.isArray(body.contenders) ? (body.contenders as Array<Record<string, any>>) : [];

    if (!title || !prompt || !/^[0-9a-f]{7,64}$/i.test(repoSha)) {
      json({ ok: false, code: 'SHOOTOUT_INVALID_INPUT', error: 'title, prompt, and pinned repoSha (7-64 hex chars) are required.' }, 400);
      return true;
    }
    if (contendersRaw.length < 2 || contendersRaw.length > 6) {
      json({ ok: false, code: 'SHOOTOUT_INVALID_CONTENDER_COUNT', error: 'Hosted Shootout Arena requires 2 to 6 contenders.' }, 400);
      return true;
    }

    const consent = {
      paidUsageApproved: body.consent?.paidUsageApproved === true,
      maxTotalBudgetUsd: typeof body.consent?.maxTotalBudgetUsd === 'number' ? body.consent.maxTotalBudgetUsd : 0,
      externalCodeSharingApproved: body.consent?.externalCodeSharingApproved === true,
      localOnly: body.consent?.localOnly === true,
      publishAsPublicBenchmark: body.consent?.publishAsPublicBenchmark === true,
    };
    if (!Number.isFinite(consent.maxTotalBudgetUsd) || consent.maxTotalBudgetUsd < 0) {
      json({ ok: false, code: 'SHOOTOUT_INVALID_INPUT', error: 'consent.maxTotalBudgetUsd must be finite >= 0.' }, 400);
      return true;
    }
    if (consent.publishAsPublicBenchmark && repositoryVisibility === 'private') {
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
    let totalEst = 0;
    let hasExternal = false;
    const normalizedContenders: HostedShootoutRunRecord['contenders'] = [];

    for (const raw of contendersRaw) {
      const contenderId = String(raw.contenderId ?? '').trim();
      const provider = String(raw.provider ?? '').trim();
      const model = String(raw.model ?? '').trim();
      const executionMode = raw.executionMode === 'full-harness' ? 'full-harness' : raw.executionMode === 'model-only' ? 'model-only' : null;
      const billingMode = (raw.billingMode ?? 'metered-api') as 'local-free' | 'subscription-entitled' | 'metered-api';
      const estCost = typeof raw.estimatedMaxCostUsd === 'number' ? raw.estimatedMaxCostUsd : 0;

      if (!contenderId || seenIds.has(contenderId) || !model || !executionMode) {
        json({ ok: false, code: 'SHOOTOUT_INVALID_INPUT', error: `Invalid contender entry "${contenderId}".` }, 400);
        return true;
      }
      seenIds.add(contenderId);

      if (DESKTOP_ONLY_PROVIDERS.has(provider)) {
        json(
          {
            ok: false,
            code: 'SHOOTOUT_DESKTOP_ONLY_PROVIDER',
            error: `Provider "${provider}" uses local Desktop CLI/ACP entitlements and cannot run on Hosted servers.`,
          },
          403,
        );
        return true;
      }
      if (!(HOSTED_SHOOTOUT_PROVIDERS as readonly string[]).includes(provider)) {
        json({ ok: false, code: 'SHOOTOUT_UNSUPPORTED_PROVIDER', error: `Unsupported Hosted shootout provider "${provider}".` }, 400);
        return true;
      }

      const isLocal = HOSTED_LOCAL_PROVIDERS.has(provider);
      if (!isLocal) hasExternal = true;
      if (consent.localOnly && !isLocal) {
        json({ ok: false, code: 'SHOOTOUT_LOCAL_ONLY_VIOLATION', error: `External provider "${provider}" forbidden under localOnly policy.` }, 403);
        return true;
      }
      if (repositoryVisibility === 'private' && !isLocal && !consent.externalCodeSharingApproved) {
        json(
          {
            ok: false,
            code: 'SHOOTOUT_EXTERNAL_CODE_CONSENT_REQUIRED',
            error: `Sending private repository code to external provider "${provider}" requires explicit externalCodeSharingApproved consent.`,
          },
          403,
        );
        return true;
      }
      if (billingMode === 'metered-api' || estCost > 0) {
        if (!consent.paidUsageApproved) {
          json(
            {
              ok: false,
              code: 'SHOOTOUT_PAID_CONSENT_REQUIRED',
              error: `Metered contender "${contenderId}" requires explicit paidUsageApproved consent.`,
            },
            403,
          );
          return true;
        }
        totalEst += estCost;
      }

      normalizedContenders.push({
        contenderId,
        label: String(raw.label ?? contenderId).slice(0, 120),
        provider,
        model,
        executionMode,
        billingMode,
        passedCount: 0,
        totalCount: 0,
        passRate: 0,
        elapsedMs: 0,
        securityLabStatus: 'skipped-unconfigured',
        costStatus: billingMode === 'local-free' ? 'metered' : 'unavailable',
        costAmountUsd: billingMode === 'local-free' ? 0 : null,
        linesAdded: 0,
        linesRemoved: 0,
        filesChanged: 0,
        patchDigestSha256: createHash('sha256').update(`${repoSha}:${contenderId}`).digest('hex'),
        summary: 'Pending Hosted executor evaluation.',
      });
    }

    if (totalEst > consent.maxTotalBudgetUsd) {
      json(
        {
          ok: false,
          code: 'SHOOTOUT_BUDGET_CAP_EXCEEDED',
          error: `Estimated spend $${totalEst.toFixed(4)} exceeds maxTotalBudgetUsd $${consent.maxTotalBudgetUsd.toFixed(4)}.`,
        },
        403,
      );
      return true;
    }

    if (deps.enforceSreGate) {
      const gate = deps.enforceSreGate(lobbyId, {
        action: 'hosted.shootout.execute',
        actionKind: 'dispatch',
        threadId: typeof body.threadId === 'string' ? body.threadId : undefined,
        requestedSpendUsd: consent.maxTotalBudgetUsd,
        isExternalNetwork: hasExternal,
        executionRef: `hosted-shootout:${repoSha.slice(0, 12)}`,
      });
      if (!gate.allowed) {
        json({ ok: false, code: gate.code ?? 'SRE_CAPABILITY_BLOCKED', error: gate.reason }, gate.status);
        return true;
      }
    }

    // Execute contenders via injected Hosted runner (or fail-closed unconfigured summary)
    for (const c of normalizedContenders) {
      if (deps.executeHostedContender) {
        const res = await deps.executeHostedContender({ lobbyId, repoSha, prompt, contender: c });
        c.passedCount = res.passedCount;
        c.totalCount = res.totalCount;
        c.passRate = res.totalCount > 0 ? Number(((res.passedCount / res.totalCount) * 100).toFixed(1)) : 0;
        c.elapsedMs = res.elapsedMs;
        c.summary = res.summary;
        c.securityLabStatus = res.securityLabStatus;
        c.costStatus = res.costStatus;
        c.costAmountUsd = res.costAmountUsd;
        c.linesAdded = res.linesAdded;
        c.linesRemoved = res.linesRemoved;
        c.filesChanged = res.filesChanged;
        c.patchDigestSha256 = res.patchDigestSha256;
      } else {
        c.summary = 'Hosted contender runner not attached; connect a configured Hosted provider key and repository to run live diffs.';
      }
    }

    const executionModesPresent = [...new Set(normalizedContenders.map((c) => c.executionMode))].sort() as Array<'model-only' | 'full-harness'>;
    const eligible = normalizedContenders.filter((c) => c.securityLabStatus !== 'failed' && c.totalCount > 0);
    eligible.sort((a, b) => b.passRate - a.passRate || a.elapsedMs - b.elapsedMs || a.contenderId.localeCompare(b.contenderId));

    const newRun: HostedShootoutRunRecord = {
      runId: `hshoot_${randomBytes(6).toString('hex')}`,
      lobbyId,
      title: title.slice(0, 200),
      prompt: prompt.slice(0, 4000),
      repoSha,
      repositoryVisibility,
      publishAsPublicBenchmark: consent.publishAsPublicBenchmark,
      executionModesPresent,
      mixedExecutionModesWarning: executionModesPresent.length > 1,
      contenders: normalizedContenders,
      recommendedContenderId: eligible[0]?.contenderId ?? null,
      autoMerged: false,
      adopted: null,
      createdBy: actor.identity,
      createdAt: new Date(nowMs).toISOString(),
    };

    store.mutateHostedState(lobbyId, (st) => {
      st.shootoutRuns = [...(st.shootoutRuns ?? []).slice(-49), newRun];
      st.audit.push({
        at: nowMs,
        actor: actor.identity!,
        action: 'shootout.executed',
        subject: `${newRun.runId} (${normalizedContenders.length} contenders @ ${repoSha.slice(0, 12)})`,
      });
    });

    json({ ok: true, run: newRun }, 201);
    return true;
  }

  json({ ok: false, error: 'unknown shootout route' }, 404);
  return true;
}
