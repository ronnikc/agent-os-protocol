// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Admin HTTP Contract for Security Alerts & Admin Security Inbox (`/api/v1/marketplace/admin/alerts*`).
 *
 * Security invariants:
 *  - Every route enforces fixed mainnet platform admin authority server-side,
 *    emits `Cache-Control: no-store`, forbids sensitive notes/tokens/secrets in URL query strings,
 *    and fails closed (`503 ALERTS_STORE_UNAVAILABLE`) when the alerts store is unavailable.
 *  - Managing or resolving alert cases NEVER modifies any publisher suspension status.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { requireVerifiedSellerPrincipal } from '../auth/platform-admin.js';
import type { LobbyStore } from '../store.js';
import {
  PUBLIC_ALERTS_UNAVAILABLE_MSG,
  PublicationAlertsStore,
  type PublicationAlertCaseStatus,
  type PublicationAlertRuleId,
  type PublicationAlertSeverity,
} from './publication-alerts-store.js';

export interface PublicationAlertsRouteDeps {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  path: string;
  readBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  json: (data: unknown, status?: number) => void;
  alertsStore: PublicationAlertsStore;
  lobbyStore: LobbyStore;
}

const VALID_STATUSES = new Set<PublicationAlertCaseStatus>(['open', 'acknowledged', 'investigating', 'resolved']);
const VALID_SEVERITIES = new Set<PublicationAlertSeverity>(['medium', 'high', 'critical']);
const VALID_RULE_IDS = new Set<PublicationAlertRuleId>(['R1', 'R2', 'R3', 'R4']);
const FORBIDDEN_QUERY_KEYS = ['note', 'reason', 'secret', 'token', 'caseRef', 'password', 'key'];

function getCallerCorrelationId(req: IncomingMessage): string | undefined {
  const raw = req.headers['x-request-id'];
  if (typeof raw === 'string' && raw.trim()) return raw.trim().slice(0, 128);
  return undefined;
}

function getRequestSourceIps(req: IncomingMessage): { sourceIp: string | null; forwardedFor: string | null } {
  const sourceIp = typeof req.socket?.remoteAddress === 'string' ? req.socket.remoteAddress : null;
  const xff = req.headers['x-forwarded-for'];
  const forwardedFor = typeof xff === 'string' ? xff : Array.isArray(xff) ? xff.join(',') : null;
  return { sourceIp, forwardedFor };
}

export async function handlePublicationAlertsAdminRoutes(deps: PublicationAlertsRouteDeps): Promise<boolean> {
  const { req, res, url, path, readBody, json, alertsStore, lobbyStore } = deps;
  if (!path.startsWith('/api/v1/marketplace/admin/alerts')) {
    return false;
  }

  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');

  const correlationId = getCallerCorrelationId(req);
  const { sourceIp, forwardedFor } = getRequestSourceIps(req);

  const auth = requireVerifiedSellerPrincipal(req);
  if (!auth.ok) {
    if (auth.status === 401) {
      alertsStore.recordEventSafe({
        eventType: 'pub.auth.unauthenticated_denied',
        outcome: 'denied',
        reasonCode: auth.code,
        resourceKind: 'admin',
        resourceId: 'alerts-inbox',
        httpMethod: req.method || 'GET',
        routeGroup: 'admin.alerts',
        correlationId,
        sourceIp,
        forwardedFor,
      });
    }
    json({ ok: false, code: auth.code, error: auth.error }, auth.status);
    return true;
  }
  if (!auth.principal.isPlatformAdmin) {
    json(
      {
        ok: false,
        code: 'ADMIN_REQUIRED',
        error: 'Verified fixed mainnet platform admin session required.',
      },
      403,
    );
    return true;
  }

  if (!alertsStore.isAvailable()) {
    json({ ok: false, code: 'ALERTS_STORE_UNAVAILABLE', error: PUBLIC_ALERTS_UNAVAILABLE_MSG }, 503);
    return true;
  }

  for (const forbidden of FORBIDDEN_QUERY_KEYS) {
    if (url.searchParams.has(forbidden)) {
      json(
        {
          ok: false,
          code: 'SENSITIVE_QUERY_PARAM_FORBIDDEN',
          error: `Query parameter "${forbidden}" is forbidden in URL query strings.`,
        },
        400,
      );
      return true;
    }
  }

  // GET /api/v1/marketplace/admin/alerts/health — independent delivery queue backlog & outage health
  if (path === '/api/v1/marketplace/admin/alerts/health' && req.method === 'GET') {
    try {
      const health = alertsStore.getDeliveryHealth();
      json({ ok: true, deliveryHealth: health, rulesConfigVersion: alertsStore.rules.version }, 200);
    } catch {
      json({ ok: false, code: 'ALERTS_STORE_UNAVAILABLE', error: PUBLIC_ALERTS_UNAVAILABLE_MSG }, 503);
    }
    return true;
  }

  // POST /api/v1/marketplace/admin/alerts/flush — flush due outbound alert notifications
  if (path === '/api/v1/marketplace/admin/alerts/flush' && req.method === 'POST') {
    try {
      const result = await alertsStore.flushDeliveryQueue();
      json({ ok: true, ...result, deliveryHealth: alertsStore.getDeliveryHealth() }, 200);
    } catch {
      json({ ok: false, code: 'ALERTS_STORE_UNAVAILABLE', error: PUBLIC_ALERTS_UNAVAILABLE_MSG }, 503);
    }
    return true;
  }

  // POST /api/v1/marketplace/admin/alerts/deliveries/:deliveryId/requeue — deliberate dead-letter replay
  const requeueMatch = path.match(/^\/api\/v1\/marketplace\/admin\/alerts\/deliveries\/([^/]+)\/requeue$/);
  if (requeueMatch && req.method === 'POST') {
    const deliveryId = decodeURIComponent(requeueMatch[1] || '').trim();
    try {
      const result = alertsStore.requeueDeadLetter(deliveryId, auth.principal.canonicalDid, correlationId);
      json(result, result.ok ? 200 : result.status);
    } catch {
      json({ ok: false, code: 'ALERTS_STORE_UNAVAILABLE', error: PUBLIC_ALERTS_UNAVAILABLE_MSG }, 503);
    }
    return true;
  }

  // GET /api/v1/marketplace/admin/alerts — cursor-paginated filterable inbox + open count + delivery health
  if (path === '/api/v1/marketplace/admin/alerts' && req.method === 'GET') {
    const rawStatus = url.searchParams.get('status')?.trim();
    const rawSeverity = url.searchParams.get('severity')?.trim();
    const rawRuleId = url.searchParams.get('ruleId')?.trim();
    if (rawStatus && !VALID_STATUSES.has(rawStatus as PublicationAlertCaseStatus)) {
      json({ ok: false, code: 'INVALID_FILTER', error: 'Invalid status filter.' }, 400);
      return true;
    }
    if (rawSeverity && !VALID_SEVERITIES.has(rawSeverity as PublicationAlertSeverity)) {
      json({ ok: false, code: 'INVALID_FILTER', error: 'Invalid severity filter.' }, 400);
      return true;
    }
    if (rawRuleId && !VALID_RULE_IDS.has(rawRuleId as PublicationAlertRuleId)) {
      json({ ok: false, code: 'INVALID_FILTER', error: 'Invalid ruleId filter.' }, 400);
      return true;
    }
    try {
      const result = alertsStore.listAlerts({
        status: (rawStatus as PublicationAlertCaseStatus | undefined) || undefined,
        severity: (rawSeverity as PublicationAlertSeverity | undefined) || undefined,
        ruleId: (rawRuleId as PublicationAlertRuleId | undefined) || undefined,
        caseId: url.searchParams.get('caseId')?.trim() || undefined,
        actor: url.searchParams.get('actor')?.trim() || undefined,
        cursor: url.searchParams.get('cursor')?.trim() || undefined,
        limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined,
        auditActorDid: auth.principal.canonicalDid,
        correlationId,
      });
      json({ ok: true, ...result }, 200);
    } catch {
      json({ ok: false, code: 'ALERTS_STORE_UNAVAILABLE', error: PUBLIC_ALERTS_UNAVAILABLE_MSG }, 503);
    }
    return true;
  }

  // Match /api/v1/marketplace/admin/alerts/:id/(events|acknowledge|investigate|resolve|hold)
  const actionMatch = path.match(
    /^\/api\/v1\/marketplace\/admin\/alerts\/([^/]+)\/(events|acknowledge|investigate|resolve|hold)$/,
  );
  if (actionMatch) {
    const caseId = decodeURIComponent(actionMatch[1] || '').trim();
    const action = actionMatch[2];
    if (!caseId) {
      json({ ok: false, code: 'ALERT_NOT_FOUND', error: 'Alert case ID is required.' }, 404);
      return true;
    }

    if (action === 'events' && req.method === 'GET') {
      try {
        const alertCase = alertsStore.getCase(caseId);
        if (!alertCase) {
          json({ ok: false, code: 'ALERT_NOT_FOUND', error: 'Security alert case not found.' }, 404);
          return true;
        }
        const events = alertsStore.listCaseEvents(caseId, {
          limit: url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : undefined,
          auditActorDid: auth.principal.canonicalDid,
          correlationId,
        });
        json({ ok: true, alert: alertCase, events }, 200);
      } catch {
        json({ ok: false, code: 'ALERTS_STORE_UNAVAILABLE', error: PUBLIC_ALERTS_UNAVAILABLE_MSG }, 503);
      }
      return true;
    }

    if (action === 'acknowledge' && req.method === 'POST') {
      try {
        const result = alertsStore.acknowledgeAlert(caseId, auth.principal.canonicalDid, correlationId);
        json(result, result.ok ? 200 : result.status);
      } catch {
        json({ ok: false, code: 'ALERTS_STORE_UNAVAILABLE', error: PUBLIC_ALERTS_UNAVAILABLE_MSG }, 503);
      }
      return true;
    }

    if (action === 'investigate' && req.method === 'POST') {
      const body = await readBody(req);
      try {
        const result = alertsStore.investigateAlert(caseId, auth.principal.canonicalDid, {
          ownerDid: typeof body.ownerDid === 'string' ? body.ownerDid : undefined,
          preservationHold: body.preservationHold === true,
          holdReviewAt: typeof body.holdReviewAt === 'string' ? body.holdReviewAt : undefined,
          holdReleaseCriteria: typeof body.holdReleaseCriteria === 'string' ? body.holdReleaseCriteria : undefined,
          correlationId,
        });
        json(result, result.ok ? 200 : result.status);
      } catch {
        json({ ok: false, code: 'ALERTS_STORE_UNAVAILABLE', error: PUBLIC_ALERTS_UNAVAILABLE_MSG }, 503);
      }
      return true;
    }

    if (action === 'resolve' && req.method === 'POST') {
      const body = await readBody(req);
      try {
        const result = alertsStore.resolveAlert(caseId, auth.principal.canonicalDid, {
          resolutionCode: typeof body.resolutionCode === 'string' ? body.resolutionCode : undefined,
          correlationId,
        });
        json(result, result.ok ? 200 : result.status);
      } catch {
        json({ ok: false, code: 'ALERTS_STORE_UNAVAILABLE', error: PUBLIC_ALERTS_UNAVAILABLE_MSG }, 503);
      }
      return true;
    }

    if (action === 'hold' && req.method === 'POST') {
      const body = await readBody(req);
      if (typeof body.active !== 'boolean') {
        json({ ok: false, code: 'INVALID_HOLD_REQUEST', error: 'active (boolean) is required.' }, 400);
        return true;
      }
      try {
        const result = alertsStore.setPreservationHold(caseId, auth.principal.canonicalDid, {
          active: body.active,
          holdOwner: typeof body.holdOwner === 'string' ? body.holdOwner : undefined,
          reviewAt: typeof body.reviewAt === 'string' ? body.reviewAt : undefined,
          releaseCriteria: typeof body.releaseCriteria === 'string' ? body.releaseCriteria : undefined,
          correlationId,
        });
        json(result, result.ok ? 200 : result.status);
      } catch {
        json({ ok: false, code: 'ALERTS_STORE_UNAVAILABLE', error: PUBLIC_ALERTS_UNAVAILABLE_MSG }, 503);
      }
      return true;
    }
  }

  return false;
}
