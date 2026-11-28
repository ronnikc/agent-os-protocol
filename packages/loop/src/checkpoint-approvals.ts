// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { randomUUID } from 'node:crypto';
import type { CheckpointAction } from './orchestrator.js';

interface CheckpointRequest {
  id: string;
  runId: string;
  action: CheckpointAction;
  scope: string;
  requestedAt: number;
  expiresAt: number;
}

export interface CheckpointDecision extends CheckpointRequest {
  decision: 'approved' | 'rejected' | 'expired' | 'cancelled';
  actor: 'local-panel operator' | 'panel';
  decidedAt: number;
}

export class CheckpointApprovals {
  private readonly pending = new Map<string, {
    request: CheckpointRequest;
    resolve: (allowed: boolean) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  constructor(private readonly audit: (decision: CheckpointDecision) => void, private readonly lifetimeMs = 10 * 60_000) {}

  request(runId: string, action: CheckpointAction, scope: string) {
    if (this.pending.has(runId)) throw new Error('A decision is already pending for this run.');
    const requestedAt = Date.now();
    const request = { id: randomUUID(), runId, action, scope, requestedAt, expiresAt: requestedAt + this.lifetimeMs };
    const result = new Promise<boolean>(resolve => {
      const timer = setTimeout(() => this.finish(runId, 'expired', 'panel'), this.lifetimeMs);
      timer.unref();
      this.pending.set(runId, { request, resolve, timer });
    });
    return { request, result };
  }

  decide(runId: string, requestId: string, approve: boolean): boolean {
    const entry = this.pending.get(runId);
    if (!entry || entry.request.id !== requestId) return false;
    if (entry.request.expiresAt <= Date.now()) {
      this.finish(runId, 'expired', 'panel');
      return false;
    }
    return this.finish(runId, approve ? 'approved' : 'rejected', 'local-panel operator');
  }

  cancel(runId: string): void {
    this.finish(runId, 'cancelled', 'panel');
  }

  private finish(runId: string, decision: CheckpointDecision['decision'], actor: CheckpointDecision['actor']): boolean {
    const entry = this.pending.get(runId);
    if (!entry) return false;
    this.pending.delete(runId);
    clearTimeout(entry.timer);
    try {
      this.audit({ ...entry.request, decision, actor, decidedAt: Date.now() });
    } catch {
      entry.resolve(false);
      return false;
    }
    entry.resolve(decision === 'approved');
    return true;
  }
}
