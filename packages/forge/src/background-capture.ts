// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Opt-In Parallel Background Training-Data Capture Queue
 * (`@agent-os/forge`, Phase 37 — Sprint 37.2.0 / AO-37B).
 *
 * - Default `OFF` per workspace.
 * - Strictly non-blocking (`enqueue()` drops newest when full; never blocks dispatch).
 * - Excludes held-out replay rows, unverified failures, and unapproved provider outputs.
 * - Scrubs every accepted event with `redactSensitiveText`.
 */

import { redactSensitiveText } from '@agent-os-protocol/protocol-core';
import {
  compileForgeDataset,
  type CompiledForgeDataset,
  type ForgeDatasetFormat,
} from './dataset-compiler.js';
import type { ForgePermissionStore } from './permissions-and-lineage.js';

export type ForgeCaptureEventKind = 'worktree-diff' | 'retry-dpo' | 'memory-update' | 'grpo-loop';

export interface ForgeCaptureEvent {
  sourceId: string;
  kind: ForgeCaptureEventKind;
  workspaceDir: string;
  prompt: string;
  chosen: string;
  rejected?: string;
  verifierId?: string;
  expectedAssertions?: readonly string[];
  outcomePassed: boolean;
  isHeldOutReplay?: boolean;
  providerId?: string;
  providerReuseGrantId?: string;
}

export interface ForgeCaptureEnqueueResult {
  accepted: boolean;
  reason?: string;
}

export interface ForgeCaptureStats {
  workspaceDir: string;
  enabled: boolean;
  queuedCount: number;
  droppedCount: number;
  rejectedCount: number;
  acceptedCount: number;
  maxQueueSize: number;
}

export class ForgeBackgroundCaptureQueue {
  private readonly enabledByWorkspace = new Map<string, boolean>();
  private readonly queues = new Map<string, ForgeCaptureEvent[]>();
  private readonly statsByWorkspace = new Map<
    string,
    { dropped: number; rejected: number; accepted: number }
  >();

  constructor(
    private readonly options: {
      maxQueueSize?: number;
      permissionStore?: ForgePermissionStore;
    } = {},
  ) {}

  private get maxQueueSize(): number {
    return Math.max(1, this.options.maxQueueSize ?? 256);
  }

  private getStatsBucket(workspaceDir: string) {
    let bucket = this.statsByWorkspace.get(workspaceDir);
    if (!bucket) {
      bucket = { dropped: 0, rejected: 0, accepted: 0 };
      this.statsByWorkspace.set(workspaceDir, bucket);
    }
    return bucket;
  }

  isEnabled(workspaceDir: string): boolean {
    return this.enabledByWorkspace.get(workspaceDir) === true;
  }

  setEnabled(workspaceDir: string, enabled: boolean): void {
    this.enabledByWorkspace.set(workspaceDir, enabled === true);
  }

  enqueue(event: ForgeCaptureEvent): ForgeCaptureEnqueueResult {
    const bucket = this.getStatsBucket(event.workspaceDir);
    if (!this.isEnabled(event.workspaceDir)) {
      bucket.rejected++;
      return { accepted: false, reason: 'capture_disabled' };
    }
    if (!event.outcomePassed) {
      bucket.rejected++;
      return { accepted: false, reason: 'outcome_not_verified' };
    }
    if (event.isHeldOutReplay) {
      bucket.rejected++;
      return { accepted: false, reason: 'held_out_replay_excluded' };
    }
    if (event.kind === 'retry-dpo' && (!event.rejected || event.rejected.trim().length === 0)) {
      bucket.rejected++;
      return { accepted: false, reason: 'unpaired_negative_rejected' };
    }
    if (event.providerId) {
      if (!this.options.permissionStore) {
        bucket.rejected++;
        return { accepted: false, reason: 'provider_reuse_grant_required' };
      }
      const check = this.options.permissionStore.checkGrant({
        grantId: event.providerReuseGrantId,
        workspaceDir: event.workspaceDir,
        purpose: 'provider-reuse',
        providerId: event.providerId,
        sourceId: event.sourceId,
      });
      if (!check.allowed) {
        bucket.rejected++;
        return { accepted: false, reason: 'provider_reuse_denied' };
      }
    }

    let q = this.queues.get(event.workspaceDir);
    if (!q) {
      q = [];
      this.queues.set(event.workspaceDir, q);
    }
    if (q.length >= this.maxQueueSize) {
      bucket.dropped++;
      return { accepted: false, reason: 'queue_full_dropped' };
    }

    q.push({
      ...event,
      prompt: redactSensitiveText(event.prompt).text,
      chosen: redactSensitiveText(event.chosen).text,
      ...(event.rejected !== undefined ? { rejected: redactSensitiveText(event.rejected).text } : {}),
    });
    bucket.accepted++;
    return { accepted: true };
  }

  flushToDataset(workspaceDir: string, datasetId?: string): CompiledForgeDataset | null {
    const q = this.queues.get(workspaceDir);
    if (!q || q.length === 0) return null;
    const batch = q.splice(0, q.length);

    const formats = new Set<ForgeDatasetFormat>(['sft']);
    const documents = [];
    const diffPairs = [];
    const grpoItems = [];

    for (const ev of batch) {
      if (ev.kind === 'worktree-diff' || ev.kind === 'retry-dpo') {
        if (ev.rejected !== undefined) formats.add('dpo');
        diffPairs.push({
          sourceId: ev.sourceId,
          prompt: ev.prompt,
          chosen: ev.chosen,
          ...(ev.rejected !== undefined ? { rejected: ev.rejected } : {}),
        });
      } else if (ev.kind === 'grpo-loop' && ev.verifierId) {
        formats.add('grpo');
        grpoItems.push({
          sourceId: ev.sourceId,
          prompt: ev.prompt,
          verifierId: ev.verifierId,
          expectedAssertions: ev.expectedAssertions ?? ['pass'],
        });
      } else {
        documents.push({
          sourceId: ev.sourceId,
          sourceType: 'diary' as const,
          title: ev.prompt,
          content: ev.chosen,
        });
      }
    }

    return compileForgeDataset({
      workspaceDir,
      ...(datasetId ? { datasetId } : {}),
      formats: [...formats],
      documents,
      diffPairs,
      grpoItems,
      redactSecrets: true,
    });
  }

  getStats(workspaceDir: string): ForgeCaptureStats {
    const bucket = this.getStatsBucket(workspaceDir);
    return {
      workspaceDir,
      enabled: this.isEnabled(workspaceDir),
      queuedCount: this.queues.get(workspaceDir)?.length ?? 0,
      droppedCount: bucket.dropped,
      rejectedCount: bucket.rejected,
      acceptedCount: bucket.accepted,
      maxQueueSize: this.maxQueueSize,
    };
  }
}
