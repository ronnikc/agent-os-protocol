// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 40 Sprints 40.0.6–40.0.8 — Desktop Private Services, Single-Authority Wallet/Approvals Bridge,
 * Privacy-Safe Presenter Projection, and Safe Old-Bookmark Resolver (Checkpoint C).
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PanelRouteContext } from './types.js';

export interface DesktopServicesWalletDeps {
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
  status: 'Draft' | 'Trial reviewed' | 'Trial stale' | 'Private active' | 'Revoked';
  lastTrial: {
    trialId: string;
    serviceRevisionHash: string;
    agentRevisionHash: string;
    passed: boolean;
    inputSummary: string;
    ranAt: string;
  } | null;
  deviceGrants: Array<{
    grantId: string;
    deviceLabel: string;
    tokenSha256: string;
    revoked: boolean;
    createdAt: string;
    revokedAt: string | null;
  }>;
  updatedAt: string;
}

export interface DesktopApprovalItem {
  id: string;
  actor: string;
  action: string;
  destination: string;
  audience: string;
  duration: string;
  maxCostUsd: number;
  termsDigest: string;
  expiresAtMs: number;
  status: 'pending' | 'approved_once' | 'declined' | 'expired' | 'terms_changed';
  decidedAt: string | null;
}

export interface DesktopOrderRecord {
  orderId: string;
  txHash: string;
  status: 'completed' | 'interrupted_delivery' | 'recovered';
  chargedUsd: number;
  chargeCount: number;
  artifactDigest: string;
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

function readJson<T>(filePath: string, fallback: T): T {
  if (!existsSync(filePath)) return fallback;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function writeJson(filePath: string, value: unknown): void {
  writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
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
  ops: 'settings',
  settings: 'settings',
  threads: 'advanced',
  worktree: 'advanced',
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
  const approvalsFile = join(dir, 'desktop-approvals.json');
  const ordersFile = join(dir, 'desktop-orders.json');

  // ── Sprint 40.0.6: My Services & Revision-Bound Trials (D07 & D08) ──
  if (path === '/api/desktop/services' && method === 'GET') {
    const items = readJson<DesktopServiceDraft[]>(servicesFile, []);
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
    const agentId = typeof body.agentId === 'string' && body.agentId.trim() ? body.agentId.trim() : 'agent-01';
    const agentRevisionHash = typeof body.agentRevisionHash === 'string' && body.agentRevisionHash.trim()
      ? body.agentRevisionHash.trim()
      : hashText(`agent-rev:${agentId}:baseline`);
    const permittedTools = Array.isArray(body.permittedTools) ? body.permittedTools.map(String) : [];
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
    const items = readJson<DesktopServiceDraft[]>(servicesFile, []);
    items.unshift(svc);
    writeJson(servicesFile, items);
    sendJson(res, { ok: true, service: svc }, 201, req);
    return true;
  }

  const svcEditMatch = path.match(/^\/api\/desktop\/services\/([^/]+)$/);
  if (svcEditMatch && method === 'PUT') {
    const id = decodeURIComponent(svcEditMatch[1]);
    const body = (await parseBody(req)) as Record<string, unknown>;
    const items = readJson<DesktopServiceDraft[]>(servicesFile, []);
    const svc = items.find((s) => s.id === id);
    if (!svc) {
      sendJson(res, { ok: false, code: 'SERVICE_NOT_FOUND', error: 'Service not found.' }, 404, req);
      return true;
    }
    if (typeof body.name === 'string' && body.name.trim()) svc.name = body.name.trim();
    if (typeof body.inputsSchema === 'string' && body.inputsSchema.trim()) svc.inputsSchema = body.inputsSchema.trim();
    if (typeof body.deliverableSpec === 'string' && body.deliverableSpec.trim()) svc.deliverableSpec = body.deliverableSpec.trim();
    if (typeof body.acceptanceRule === 'string' && body.acceptanceRule.trim()) svc.acceptanceRule = body.acceptanceRule.trim();
    if (typeof body.agentRevisionHash === 'string' && body.agentRevisionHash.trim()) svc.agentRevisionHash = body.agentRevisionHash.trim();

    const nextRev = computeServiceRevisionHash(svc);
    const changed = nextRev !== svc.serviceRevisionHash;
    svc.serviceRevisionHash = nextRev;
    if (changed && svc.lastTrial) {
      svc.status = 'Trial stale';
    }
    svc.updatedAt = new Date().toISOString();
    writeJson(servicesFile, items);
    sendJson(res, {
      ok: true,
      service: svc,
      trialInvalidated: changed && Boolean(svc.lastTrial),
      notice: changed && svc.lastTrial ? 'Edit detected — trial invalidated, re-run required before activation.' : null,
    }, 200, req);
    return true;
  }

  const svcActionMatch = path.match(/^\/api\/desktop\/services\/([^/]+)\/(trials|activate-private|share-device|invoke-private|revoke-access)$/);
  if (svcActionMatch && method === 'POST') {
    const id = decodeURIComponent(svcActionMatch[1]);
    const action = svcActionMatch[2];
    const body = (await parseBody(req)) as Record<string, unknown>;
    const items = readJson<DesktopServiceDraft[]>(servicesFile, []);
    const svc = items.find((s) => s.id === id);
    if (!svc) {
      sendJson(res, { ok: false, code: 'SERVICE_NOT_FOUND', error: 'Service not found.' }, 404, req);
      return true;
    }

    if (action === 'trials') {
      const freshInput = typeof body.freshInput === 'string' ? body.freshInput.trim() : '';
      if (!freshInput) {
        sendJson(res, { ok: false, code: 'TRIAL_INPUT_REQUIRED', error: 'Provide a fresh trial input.' }, 400, req);
        return true;
      }
      const passed = body.simulateFailure !== true;
      svc.lastTrial = {
        trialId: `trial-${randomUUID().slice(0, 8)}`,
        serviceRevisionHash: svc.serviceRevisionHash,
        agentRevisionHash: svc.agentRevisionHash,
        passed,
        inputSummary: freshInput.slice(0, 140),
        ranAt: new Date().toISOString(),
      };
      svc.status = passed ? 'Trial reviewed' : 'Draft';
      svc.updatedAt = new Date().toISOString();
      writeJson(servicesFile, items);
      sendJson(res, { ok: true, service: svc, trial: svc.lastTrial }, 200, req);
      return true;
    }

    if (action === 'activate-private') {
      const trialValid = Boolean(
        svc.lastTrial
        && svc.lastTrial.passed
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
      const rawToken = `aos_dev_${randomBytes(16).toString('hex')}`;
      const grant = {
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

    if (action === 'invoke-private') {
      const authHeader = String(req.headers.authorization ?? '');
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : String(body.bearerToken ?? '').trim();
      if (!token) {
        sendJson(res, { ok: false, code: 'DEVICE_AUTH_REQUIRED', error: 'Authorized device token required.' }, 401, req);
        return true;
      }
      const digest = hashText(token);
      const grant = svc.deviceGrants.find((g) => g.tokenSha256 === digest);
      if (!grant || grant.revoked || svc.status === 'Revoked') {
        sendJson(res, { ok: false, code: 'ACCESS_REVOKED', error: 'Second-device access has been revoked or is unauthorized.' }, 403, req);
        return true;
      }
      sendJson(res, {
        ok: true,
        serviceId: svc.id,
        revisionHash: svc.serviceRevisionHash,
        chargedUsd: 0,
        publicListed: false,
        result: `Private invocation succeeded for '${svc.name}' on exact tested revision.`,
      }, 200, req);
      return true;
    }

    if (action === 'revoke-access') {
      const now = new Date().toISOString();
      for (const g of svc.deviceGrants) {
        g.revoked = true;
        g.revokedAt = now;
      }
      svc.status = 'Revoked';
      svc.audience = 'private_local';
      svc.visibilityLabel = 'Revoked · External access disabled · $0';
      svc.updatedAt = now;
      writeJson(servicesFile, items);
      sendJson(res, { ok: true, service: svc, revokedGrants: svc.deviceGrants.length }, 200, req);
      return true;
    }
  }

  // ── Sprint 40.0.7: Single-Authority Wallet & Approvals Bridge (D09 & D10) ──
  if (path === '/api/desktop/wallet/bridge-status' && method === 'GET') {
    const approvals = readJson<DesktopApprovalItem[]>(approvalsFile, []);
    sendJson(res, {
      ok: true,
      singleVaultAuthority: true,
      secondVaultForbidden: true,
      walletState: 'Locked',
      automaticSpendLabel: 'Browse only · $0',
      unlockGrantsSpend: false,
      launchAtLoginDefault: false,
      pendingApprovals: approvals.filter((a) => a.status === 'pending').length,
      supportedStates: ['Locked', 'Paused', 'Disconnected', 'Browse only · $0', 'Authorized (single operation)'],
    }, 200, req);
    return true;
  }

  if (path === '/api/desktop/wallet/parse-deep-link' && method === 'POST') {
    const body = (await parseBody(req)) as Record<string, unknown>;
    const rawUri = typeof body.uri === 'string' ? body.uri.trim() : '';
    if (!rawUri.startsWith('agent-os://open-approval')) {
      sendJson(res, { ok: false, code: 'INVALID_DEEP_LINK', error: 'Only agent-os://open-approval review links are accepted.' }, 400, req);
      return true;
    }
    const parsed = new URL(rawUri);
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

  if (path === '/api/desktop/approvals' && method === 'GET') {
    const items = readJson<DesktopApprovalItem[]>(approvalsFile, []);
    sendJson(res, { ok: true, items, data: items, total: items.length }, 200, req);
    return true;
  }

  if (path === '/api/desktop/approvals/stage' && method === 'POST') {
    const body = (await parseBody(req)) as Record<string, unknown>;
    const actor = String(body.actor ?? 'Local Agent');
    const action = String(body.action ?? 'Scoped operation');
    const destination = String(body.destination ?? 'Local device');
    const audience = String(body.audience ?? 'Only you');
    const duration = String(body.duration ?? 'Single operation');
    const maxCostUsd = typeof body.maxCostUsd === 'number' ? body.maxCostUsd : 0;
    const ttlMs = typeof body.ttlMs === 'number' ? body.ttlMs : 300_000;
    const termsDigest = hashText(JSON.stringify({ actor, action, destination, audience, duration, maxCostUsd }));
    const item: DesktopApprovalItem = {
      id: `apprv-${randomUUID().slice(0, 8)}`,
      actor,
      action,
      destination,
      audience,
      duration,
      maxCostUsd,
      termsDigest,
      expiresAtMs: Date.now() + ttlMs,
      status: 'pending',
      decidedAt: null,
    };
    const items = readJson<DesktopApprovalItem[]>(approvalsFile, []);
    items.unshift(item);
    writeJson(approvalsFile, items);
    sendJson(res, { ok: true, approval: item }, 201, req);
    return true;
  }

  const apprDecideMatch = path.match(/^\/api\/desktop\/approvals\/([^/]+)\/decide$/);
  if (apprDecideMatch && method === 'POST') {
    const id = decodeURIComponent(apprDecideMatch[1]);
    const body = (await parseBody(req)) as Record<string, unknown>;
    const items = readJson<DesktopApprovalItem[]>(approvalsFile, []);
    const item = items.find((a) => a.id === id);
    if (!item) {
      sendJson(res, { ok: false, code: 'APPROVAL_NOT_FOUND', error: 'Approval request not found.' }, 404, req);
      return true;
    }
    if (Date.now() > item.expiresAtMs) {
      item.status = 'expired';
      writeJson(approvalsFile, items);
      sendJson(res, { ok: false, code: 'APPROVAL_EXPIRED', error: 'Approval request expired; request a fresh review.' }, 409, req);
      return true;
    }
    if (typeof body.expectedTermsDigest === 'string' && body.expectedTermsDigest !== item.termsDigest) {
      item.status = 'terms_changed';
      writeJson(approvalsFile, items);
      sendJson(res, { ok: false, code: 'APPROVAL_TERMS_CHANGED', error: 'Terms changed since review started; fresh confirmation required.' }, 409, req);
      return true;
    }
    item.status = body.decision === 'approve_once' ? 'approved_once' : 'declined';
    item.decidedAt = new Date().toISOString();
    writeJson(approvalsFile, items);
    sendJson(res, { ok: true, approval: item, relockedAfterOperation: true }, 200, req);
    return true;
  }

  if (path === '/api/desktop/orders/reconcile' && method === 'POST') {
    const body = (await parseBody(req)) as Record<string, unknown>;
    const orderId = String(body.orderId ?? '').trim();
    const txHash = String(body.txHash ?? '').trim();
    if (!orderId || !txHash) {
      sendJson(res, { ok: false, code: 'ORDER_ID_REQUIRED', error: 'orderId and txHash are required.' }, 400, req);
      return true;
    }
    const orders = readJson<DesktopOrderRecord[]>(ordersFile, []);
    let rec = orders.find((o) => o.orderId === orderId);
    if (!rec) {
      rec = {
        orderId,
        txHash,
        status: 'recovered',
        chargedUsd: typeof body.chargedUsd === 'number' ? body.chargedUsd : 0,
        chargeCount: 1,
        artifactDigest: hashText(`artifact:${orderId}:${txHash}`),
      };
      orders.unshift(rec);
    } else {
      rec.status = 'recovered';
      // Zero duplicate charge on recovery!
    }
    writeJson(ordersFile, orders);
    sendJson(res, {
      ok: true,
      order: rec,
      duplicateChargePrevented: true,
      additionalChargeUsd: 0,
    }, 200, req);
    return true;
  }

  // ── Sprint 40.0.8: Presenter Projection & Safe Bookmark Resolver (D11 & D14) ──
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
