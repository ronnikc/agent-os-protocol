// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Sprints 40.0.6–40.0.8 — Desktop Private Services, Single-Authority Wallet/Approvals Bridge,
 * Privacy-Safe Presenter Projection, and Safe Old-Bookmark Resolver (Checkpoint C).
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { PanelRouteContext } from './types.js';

import {
  binding, executeDesktop, isRunning, paused, readState as readJson, stopRuns, writeState as writeJson,
  type DesktopExecution,
} from './desktop-execution.js';

export interface DesktopServicesWalletDeps extends DesktopExecution {
  userDataDir: string;
  getSurface?: () => 'local' | 'desktop' | 'hosted';
  onEvent?: (type: string, payload: Record<string, unknown>) => void;
}

export interface DesktopServiceDraft {
  id: string;
  fromBlankDraft: boolean;
  name: string;
  agentId: string;
  agentRevisionHash: string;
  inputsSchema: string;
  deliverableSpec: string;
  acceptanceRule: string;
  permittedTools: string[];
  audience: 'private_local' | 'shared_device';
  visibilityLabel: string;
  publicListed: boolean;
  priceUsd: number;
  serviceRevisionHash: string;
  status: 'Draft' | 'Awaiting review' | 'Trial reviewed' | 'Trial stale' | 'Private active' | 'Revoked';
  lastTrial: {
    trialId: string;
    serviceRevisionHash: string;
    agentRevisionHash: string;
    passed: boolean;
    inputSummary: string;
    output?: string;
    source?: string;
    ranAt: string;
  } | null;
  deviceGrants: Array<{
    grantId: string;
    revision?: string;
    deviceLabel: string;
    tokenSha256: string;
    revoked: boolean;
    createdAt: string;
    revokedAt: string | null;
  }>;
  updatedAt: string;
}

function hashText(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function computeServiceRevisionHash(svc: {
  name: string;
  agentId: string;
  agentRevisionHash: string;
  inputsSchema: string;
  deliverableSpec: string;
  acceptanceRule: string;
  permittedTools: string[];
}): string {
  return hashText(
    JSON.stringify([
      svc.name,
      svc.agentId,
      svc.agentRevisionHash,
      svc.inputsSchema,
      svc.deliverableSpec,
      svc.acceptanceRule,
      [...svc.permittedTools].sort(),
    ]),
  );
}

function ensureDir(userDataDir: string): string {
  const dir = join(userDataDir, 'desktop-workspaces');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Pure allowlist Presenter projection (D11): strips private filenames, drafts, wallet balances,
 * internal IDs, notifications, command history, and operator controls.
 */
export function buildSafeDesktopPresenterChapters(input: {
  mode: 'sample_replay' | 'approved_live_result';
  approvedResult?: {
    title?: string;
    goal?: string;
    agentRole?: string;
    deliverableSummary?: string;
    verificationNote?: string;
    // Any extra private fields supplied by caller are strictly dropped by allowlist
    [key: string]: unknown;
  } | null;
}) {
  const isLive = input.mode === 'approved_live_result' && input.approvedResult && typeof input.approvedResult.title === 'string' && input.approvedResult.title.trim().length > 0;
  const sanitize = (val: unknown, fallback: string): string => {
    const raw = typeof val === 'string' && val.trim() ? val.trim() : fallback;
    return raw
      .replace(/([A-Za-z]:\\[^\s]+|\/(?:Users|home|etc|var)\/[^\s]+)/g, '[redacted-path]')
      .replace(/\b(aosop_|aos_|sk-|ghp_|Bearer\s+)[A-Za-z0-9._~+/-]{4,}/gi, '[redacted]')
      .slice(0, 220);
  };

  const title = isLive ? sanitize(input.approvedResult!.title, 'Approved Result') : 'Private Supplier Quote Verification';
  const goal = isLive ? sanitize(input.approvedResult!.goal, 'Review structured deliverables locally.') : 'Compare two vendor quotes locally against delivery and budget criteria at $0 spend.';
  const role = isLive ? sanitize(input.approvedResult!.agentRole, 'Local Specialist') : 'Local Quote Reviewer (scoped read-only)';
  const deliverable = isLive ? sanitize(input.approvedResult!.deliverableSummary, 'Deliverable reviewed and approved.') : 'Structured comparison table highlighting a 6-day freight risk before any commitment.';
  const verification = isLive ? sanitize(input.approvedResult!.verificationNote, 'Owner-approved local outcome.') : 'Zero external data egress · Browse only · $0 spend.';

  return {
    mode: isLive ? 'approved_live_result' : 'sample_replay',
    provenancePill: isLive ? 'APPROVED LIVE RESULT' : '• SAMPLE REPLAY',
    totalDurationSeconds: 45,
    safeExitPrompt: 'Finished presenting? Stop sharing your screen before returning to the private workspace.',
    autoReturnForbidden: true,
    chapters: [
      { index: 1, code: '01', label: 'Brief', startSec: 0, endSec: 9, headline: title, body: goal },
      { index: 2, code: '02', label: 'Scope', startSec: 9, endSec: 18, headline: role, body: 'Minimum scoped permissions · Private on this device.' },
      { index: 3, code: '03', label: 'Execution', startSec: 18, endSec: 27, headline: 'Local verification step', body: 'Structured local run completed without silent cloud fallback.' },
      { index: 4, code: '04', label: 'Review', startSec: 27, endSec: 36, headline: 'Human approval boundary', body: verification },
      { index: 5, code: '05', label: 'Delivery', startSec: 36, endSec: 45, headline: 'Delivered outcome', body: deliverable },
    ],
  };
}

const BOOKMARK_MAP: Record<string, string> = {
  home: 'home',
  agents: 'agents',
  skills: 'learning',
  lobby: 'teams',
  messages: 'teams',
  tasks: 'work',
  sprint: 'work',
  gantt: 'work',
  requests: 'approvals',
  approvals: 'approvals',
  identity: 'wallet',
  wallet: 'wallet',
  memory: 'learning',
  kb: 'learning',
  apps: 'marketplace',
  marketplace: 'marketplace',
  files: 'work',
  ops: 'advanced',
  settings: 'settings',
  threads: 'work',
  worktree: 'work',
  services: 'services',
  learning: 'learning',
  teams: 'teams',
  work: 'work',
  advanced: 'advanced',
};

/**
 * Safely resolve legacy bookmarks without forwarding sensitive parameters or replaying writes (D14).
 */
export function resolveSafeDesktopBookmark(rawUrl: string): {
  destinationWorkspace: string;
  strippedParams: string[];
  writeReplayBlocked: true;
  message: string;
} {
  let tab = 'home';
  const strippedParams: string[] = [];
  try {
    const parsed = new URL(rawUrl, 'http://127.0.0.1');
    const sensitive = new Set(['token', 'secret', 'passphrase', 'password', 'key', 'operatorpair', 'signature', 'auth']);
    for (const k of parsed.searchParams.keys()) {
      if (sensitive.has(k.toLowerCase())) strippedParams.push(k);
    }
    const tabParam = (parsed.searchParams.get('tab') ?? parsed.hash.replace(/^#/, '')).trim().toLowerCase();
    if (tabParam && BOOKMARK_MAP[tabParam]) {
      tab = BOOKMARK_MAP[tabParam];
    } else if (parsed.pathname.startsWith('/tab/')) {
      const seg = parsed.pathname.slice('/tab/'.length).split('/')[0].toLowerCase();
      if (BOOKMARK_MAP[seg]) tab = BOOKMARK_MAP[seg];
    }
  } catch {
    tab = 'home';
  }
  return {
    destinationWorkspace: tab,
    strippedParams,
    writeReplayBlocked: true,
    message: `Opened modern '${tab}' workspace safely (sensitive URL parameters stripped; zero write replay).`,
  };
}

export async function handleDesktopServicesWalletRoutes(
  ctx: PanelRouteContext,
  deps: DesktopServicesWalletDeps,
): Promise<boolean> {
  const { req, res, path, method, url, sendJson, parseBody } = ctx;
  const isTarget =
    path.startsWith('/api/desktop/services')
    || path.startsWith('/api/desktop/wallet/')
    || path.startsWith('/api/desktop/approvals')
    || path.startsWith('/api/desktop/orders/')
    || path.startsWith('/api/desktop/presenter/')
    || path === '/api/desktop/resolve-bookmark';
  if (!isTarget) return false;

  if (deps.getSurface?.() === 'hosted') {
    sendJson(res, { ok: false, code: 'DESKTOP_HOSTED_DENIED', error: 'Desktop routes are local-only.' }, 403, req);
    return true;
  }

  const dir = ensureDir(deps.userDataDir);
  const servicesFile = join(dir, 'desktop-services.json');
  const reject = (code: string, error: string, status = 409) => {
    sendJson(res, { ok: false, code, error }, status, req);
    return true;
  };
  function retire(svc: DesktopServiceDraft) {
    stopRuns(dir, svc.id);
    for (const grant of svc.deviceGrants) {
      if (!grant.revoked) grant.revokedAt = new Date().toISOString();
      grant.revoked = true;
    }
    svc.audience = 'private_local';
    svc.visibilityLabel = 'Only you · This device · $0';
    if (svc.lastTrial) {
      svc.lastTrial = null;
      svc.status = 'Trial stale';
    }
  }
  function readServices() {
    const items = readJson<DesktopServiceDraft[]>(servicesFile, []);
    let changed = false;
    for (const svc of items) {
      if (!svc.lastTrial && svc.status !== 'Private active') continue;
      const revision = binding(dir, svc.agentId, deps)?.revision;
      if (!svc.lastTrial?.output || !revision || revision !== svc.agentRevisionHash || svc.serviceRevisionHash !== computeServiceRevisionHash(svc)) {
        retire(svc);
        svc.status = 'Trial stale';
        changed = true;
      }
    }
    if (changed) writeJson(servicesFile, items);
    return items;
  }

  // ── Sprint 40.0.6: My Services & Revision-Bound Trials (D07 & D08) ──
  if (path === '/api/desktop/services' && method === 'GET') {
    const items = readServices();
    sendJson(res, { ok: true, items, data: items, total: items.length }, 200, req);
    return true;
  }

  if (path === '/api/desktop/services' && method === 'POST') {
    const body = (await parseBody(req)) as Record<string, unknown>;
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const inputsSchema = typeof body.inputsSchema === 'string' ? body.inputsSchema.trim() : '';
    const deliverableSpec = typeof body.deliverableSpec === 'string' ? body.deliverableSpec.trim() : '';
    const acceptanceRule = typeof body.acceptanceRule === 'string' ? body.acceptanceRule.trim() : '';
    if (!name || !inputsSchema || !deliverableSpec || !acceptanceRule) {
      sendJson(res, { ok: false, code: 'SERVICE_FIELDS_REQUIRED', error: 'Name, inputs, deliverable, and acceptance rule are required.' }, 400, req);
      return true;
    }
    const agentId = typeof body.agentId === 'string' ? body.agentId.trim() : '';
    const agentRevisionHash = binding(dir, agentId, deps)?.revision ?? '';
    const permittedTools: string[] = [];
    const serviceRevisionHash = computeServiceRevisionHash({
      name, agentId, agentRevisionHash, inputsSchema, deliverableSpec, acceptanceRule, permittedTools,
    });
    const svc: DesktopServiceDraft = {
      id: `dsvc-${randomUUID().slice(0, 8)}`,
      fromBlankDraft: body.fromBlankDraft !== false,
      name,
      agentId,
      agentRevisionHash,
      inputsSchema,
      deliverableSpec,
      acceptanceRule,
      permittedTools,
      // Private-by-default ($0, unlisted)
      audience: 'private_local',
      visibilityLabel: 'Only you · This device · $0',
      publicListed: false,
      priceUsd: 0,
      serviceRevisionHash,
      status: 'Draft',
      lastTrial: null,
      deviceGrants: [],
      updatedAt: new Date().toISOString(),
    };
    const items = readServices();
    items.unshift(svc);
    writeJson(servicesFile, items);
    sendJson(res, { ok: true, service: svc }, 201, req);
    return true;
  }

  const svcEditMatch = path.match(/^\/api\/desktop\/services\/([^/]+)$/);
  if (svcEditMatch && method === 'PUT') {
    const id = decodeURIComponent(svcEditMatch[1]);
    const body = (await parseBody(req)) as Record<string, unknown>;
    const items = readServices();
    const svc = items.find((s) => s.id === id);
    if (!svc) {
      sendJson(res, { ok: false, code: 'SERVICE_NOT_FOUND', error: 'Service not found.' }, 404, req);
      return true;
    }
    if (typeof body.name === 'string' && body.name.trim()) svc.name = body.name.trim();
    if (typeof body.inputsSchema === 'string' && body.inputsSchema.trim()) svc.inputsSchema = body.inputsSchema.trim();
    if (typeof body.deliverableSpec === 'string' && body.deliverableSpec.trim()) svc.deliverableSpec = body.deliverableSpec.trim();
    if (typeof body.acceptanceRule === 'string' && body.acceptanceRule.trim()) svc.acceptanceRule = body.acceptanceRule.trim();
    if (typeof body.agentId === 'string') svc.agentId = body.agentId.trim();
    svc.agentRevisionHash = binding(dir, svc.agentId, deps)?.revision ?? '';
    const hadTrial = Boolean(svc.lastTrial);
    const nextRev = computeServiceRevisionHash(svc);
    const changed = nextRev !== svc.serviceRevisionHash;
    svc.serviceRevisionHash = nextRev;
    if (changed) retire(svc);
    svc.updatedAt = new Date().toISOString();
    writeJson(servicesFile, items);
    sendJson(res, {
      ok: true,
      service: svc,
      trialInvalidated: changed && hadTrial,
      notice: changed && hadTrial ? 'Edit detected — trial invalidated, re-run required before activation.' : null,
    }, 200, req);
    return true;
  }

  const svcActionMatch = path.match(/^\/api\/desktop\/services\/([^/]+)\/(trials|activate-private|share-device|invoke-private|revoke-access)$/);
  if (svcActionMatch && method === 'POST') {
    const id = decodeURIComponent(svcActionMatch[1]);
    const action = svcActionMatch[2];
    const body = (await parseBody(req)) as Record<string, unknown>;
    const items = readServices();
    const svc = items.find((s) => s.id === id);
    if (!svc) {
      sendJson(res, { ok: false, code: 'SERVICE_NOT_FOUND', error: 'Service not found.' }, 404, req);
      return true;
    }

    if (action === 'trials' || action === 'invoke-private') {
      const trial = action === 'trials';
      const token = String(req.headers.authorization ?? '').match(/^Bearer (.+)$/)?.[1];
      const authorized = (item: DesktopServiceDraft) => item.status === 'Private active' && item.lastTrial?.passed
        && item.deviceGrants.some(g => !g.revoked && g.revision === item.serviceRevisionHash && g.tokenSha256 === hashText(token ?? ''));
      if (!trial && !token) return reject('DEVICE_AUTH_REQUIRED', 'Device grant required.', 401);
      if (!trial && !authorized(svc)) return reject('ACCESS_REVOKED', 'Device access is unavailable.', 403);
      const input = typeof body.freshInput === 'string' ? body.freshInput.trim() : '';
      if (!input || input.length > 16_000) return reject('TRIAL_INPUT_REQUIRED', 'Enter up to 16,000 characters of fresh input.', 400);
      const active = binding(dir, svc.agentId, deps);
      if (!active) return reject('AGENT_REQUIRED', 'Edit the draft and choose an agent bound to a verified local model.');
      if (trial && deps.refuseUnpaired?.()) return true;
      if (paused(dir) || isRunning(dir, id)) return reject('SERVICE_BUSY', 'Local runs are paused or this service is already running.');
      if (trial) {
        retire(svc);
        svc.agentRevisionHash = active.revision;
        svc.serviceRevisionHash = computeServiceRevisionHash(svc);
        svc.updatedAt = new Date().toISOString();
        writeJson(servicesFile, items);
      }
      const prompt = JSON.stringify({ input, schema: svc.inputsSchema, deliverable: svc.deliverableSpec, acceptance: svc.acceptanceRule });
      try {
        const output = await executeDesktop(dir, deps, id, svc.agentId, active.revision, prompt, true);
        const latest = readServices();
        const current = latest.find(s => s.id === id);
        if (!current || current.serviceRevisionHash !== svc.serviceRevisionHash || current.updatedAt !== svc.updatedAt
            || (!trial && !authorized(current))) return reject('REVISION_CHANGED', 'The service changed during the run. Review it again.');
        if (!trial) {
          sendJson(res, { ok: true, serviceId: id, revisionHash: current.serviceRevisionHash, chargedUsd: 0, publicListed: false, result: output.content }, 200, req);
          return true;
        }
        current.lastTrial = {
          trialId: 'trial-' + randomUUID(), serviceRevisionHash: current.serviceRevisionHash, agentRevisionHash: active.revision,
          passed: false, inputSummary: input.slice(0, 140), output: output.content, source: output.source, ranAt: new Date().toISOString(),
        };
        current.status = 'Awaiting review';
        current.updatedAt = new Date().toISOString();
        writeJson(servicesFile, latest);
        sendJson(res, { ok: true, service: current, trial: current.lastTrial }, 200, req);
      } catch {
        return reject('LOCAL_RUN_FAILED', 'No verified result. Review the local model and service revision before retrying.');
      }
      return true;
    }

    if (action === 'activate-private') {
      const trialValid = Boolean(
        svc.status === 'Awaiting review' && svc.lastTrial?.output && body.acceptOutput === true
        && body.trialId === svc.lastTrial.trialId
        && svc.lastTrial.serviceRevisionHash === svc.serviceRevisionHash
        && svc.lastTrial.agentRevisionHash === svc.agentRevisionHash,
      );
      if (!trialValid) {
        sendJson(res, {
          ok: false,
          code: 'TRIAL_STALE_RETEST_REQUIRED',
          error: 'Edit detected or trial missing — run a passing trial bound to the exact current service and agent revision before activating.',
        }, 409, req);
        return true;
      }
      if (deps.refuseUnpaired?.()) return true;
      svc.lastTrial!.passed = true;
      svc.status = 'Private active';
      svc.audience = 'private_local';
      svc.visibilityLabel = 'Only you · This device · $0';
      svc.publicListed = false;
      svc.priceUsd = 0;
      svc.updatedAt = new Date().toISOString();
      writeJson(servicesFile, items);
      sendJson(res, { ok: true, service: svc }, 200, req);
      return true;
    }

    if (action === 'share-device') {
      if (svc.status !== 'Private active') {
        sendJson(res, { ok: false, code: 'SERVICE_NOT_ACTIVE', error: 'Activate the private service first before issuing a second-device grant.' }, 409, req);
        return true;
      }
      if (body.explicitShareApproved !== true) {
        sendJson(res, { ok: false, code: 'SEPARATE_SHARE_APPROVAL_REQUIRED', error: 'Sharing with another device requires an explicit separate decision.' }, 400, req);
        return true;
      }
      if (deps.refuseUnpaired?.()) return true;
      const rawToken = `aos_dev_${randomBytes(16).toString('hex')}`;
      const grant = {
        revision: svc.serviceRevisionHash,
        grantId: `dgrant-${randomUUID().slice(0, 8)}`,
        deviceLabel: typeof body.deviceLabel === 'string' && body.deviceLabel.trim() ? body.deviceLabel.trim() : 'Second authorized device',
        tokenSha256: hashText(rawToken),
        revoked: false,
        createdAt: new Date().toISOString(),
        revokedAt: null,
      };
      svc.deviceGrants.unshift(grant);
      svc.audience = 'shared_device';
      svc.visibilityLabel = 'Private · Authorized second device · $0';
      svc.publicListed = false;
      svc.priceUsd = 0;
      svc.updatedAt = new Date().toISOString();
      writeJson(servicesFile, items);
      sendJson(res, { ok: true, grantId: grant.grantId, bearerToken: rawToken, publicListed: false, priceUsd: 0, service: svc }, 200, req);
      return true;
    }

    if (action === 'revoke-access') {
      retire(svc);
      svc.status = 'Revoked';
      svc.audience = 'private_local';
      svc.visibilityLabel = 'Revoked · External access disabled · $0';
      svc.updatedAt = new Date().toISOString();
      writeJson(servicesFile, items);
      sendJson(res, { ok: true, service: svc, revokedGrants: svc.deviceGrants.length }, 200, req);
      return true;
    }
  }

  // ── Sprint 40.0.7: Single-Authority Wallet & Approvals Bridge (D09 & D10) ──
  if (path === '/api/desktop/wallet/bridge-status' && method === 'GET') {
    sendJson(res, {
      ok: true,
      singleVaultAuthority: true,
      secondVaultForbidden: true,
      walletState: 'Disconnected',
      automaticSpendLabel: 'Browse only · $0',
      unlockGrantsSpend: false,
      launchAtLoginDefault: false,
      pendingApprovals: null,
      supportedStates: ['Locked', 'Paused', 'Disconnected', 'Browse only · $0', 'Authorized (single operation)'],
    }, 200, req);
    return true;
  }

  if (path === '/api/desktop/wallet/parse-deep-link' && method === 'POST') {
    const body = (await parseBody(req)) as Record<string, unknown>;
    const rawUri = typeof body.uri === 'string' ? body.uri.trim() : '';
    let parsed: URL;
    try { parsed = new URL(rawUri); } catch { return reject('INVALID_DEEP_LINK', 'Invalid review link.', 400); }
    if (parsed.protocol !== 'agent-os:' || parsed.host !== 'open-approval' || parsed.username || parsed.password || parsed.pathname) {
      sendJson(res, { ok: false, code: 'INVALID_DEEP_LINK', error: 'Only agent-os://open-approval review links are accepted.' }, 400, req);
      return true;
    }
    const requestId = parsed.searchParams.get('request_id')?.trim();
    if (!requestId) {
      sendJson(res, { ok: false, code: 'MISSING_REQUEST_ID', error: 'Deep link missing request_id.' }, 400, req);
      return true;
    }
    sendJson(res, {
      ok: true,
      requestId,
      mode: 'review_only',
      autoExecuted: false,
      signingGranted: false,
      spendGranted: false,
      focusOnce: true,
    }, 200, req);
    return true;
  }

  // Only the private native review and the real Orders client can confirm outcomes.
  // Do not read the former shadow queue or mint a receipt from a submitted hash.
  if (path.startsWith('/api/desktop/approvals') || path.startsWith('/api/desktop/orders/')) {
    return reject('NATIVE_REVIEW_REQUIRED', 'Use the existing approval inbox or open Orders in Wallet to check delivery.', 409);
  }

  if (path === '/api/desktop/presenter/project' && method === 'POST') {
    const body = (await parseBody(req)) as Record<string, unknown>;
    const mode = body.mode === 'approved_live_result' ? 'approved_live_result' : 'sample_replay';
    const approvedResult = body.approvedResult && typeof body.approvedResult === 'object'
      ? (body.approvedResult as Record<string, unknown>)
      : null;
    const deck = buildSafeDesktopPresenterChapters({ mode, approvedResult });
    sendJson(res, { ok: true, deck }, 200, req);
    return true;
  }

  if (path === '/api/desktop/resolve-bookmark' && method === 'GET') {
    const from = url.searchParams.get('from') ?? '/';
    const resolved = resolveSafeDesktopBookmark(from);
    sendJson(res, { ok: true, ...resolved }, 200, req);
    return true;
  }

  return false;
}
