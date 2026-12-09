// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/** Shared typed context for modular Local Panel HTTP route handlers. */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DecisionOutcome, DecisionReceipt, LobbyRequest } from '@agent-os-protocol/protocol-core';

export interface PanelRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  path: string;
  method: string;
  parseBody: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  sendJson: (res: ServerResponse, data: unknown, status?: number, req?: IncomingMessage) => void;
  isAllowedLocalMutation: (req: IncomingMessage) => boolean;
  matchRoute: (pattern: string, path: string) => Record<string, string> | null;
  broadcastWs: (type: string, payload: unknown) => void;
}

export type RecordLocalRequestDecisionFn = (params: {
  requestId: string;
  decision: DecisionOutcome;
  decidedBy: string;
  decisionNotes: string;
  expectedTermsDigest?: string;
  clientReceipt?: DecisionReceipt;
}) => Promise<
  | { ok: true; request: LobbyRequest }
  | { ok: false; status: number; error: string; terms_digest?: string }
>;
