#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 8.4.0 verification — Unified Human-in-the-Loop Approvals Inbox (R8-04).
 */

import assert from 'node:assert/strict';
import { buildUnifiedApprovalsInbox } from '@agent-os-protocol/protocol-core';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.error(`  ✗ ${name}\n    ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function main(): Promise<void> {
  console.log('verify-approvals-inbox — Phase 8 Sprint 8.4.0 Unified Approvals Inbox checks\n');

  await check('Aggregates pending items across all 6 human gates with accurate per-source counts', () => {
    const inbox = buildUnifiedApprovalsInbox({
      lobbyRequests: [
        { request_id: 'req-1', title: 'Deploy to prod', status: 'pending', agent_display_name: 'devops', created_at: '2026-12-06T01:00:00Z' },
        { request_id: 'req-2', title: 'Old decided', status: 'approved', agent_display_name: 'devops' },
      ],
      loopRuns: [
        { runId: 'loop-1', status: 'awaiting_checkpoint', pendingAction: 'merge', spec: { goal: 'Fix CI tests' }, updatedAt: '2026-12-06T02:00:00Z' },
        { runId: 'loop-2', status: 'running', spec: { goal: 'Running fine' } },
      ],
      skillProposals: [
        { id: 'prop-1', skillSlug: 'security-review', status: 'pending_review', rationale: 'Block unvalidated redirects', createdAt: '2026-12-06T01:30:00Z' },
        { id: 'prop-2', skillSlug: 'testing', status: 'approved' },
      ],
      handoffs: [
        { handoffId: 'ho-1', taskId: 't-1', fromAgent: 'backend', toAgent: 'code-review', status: 'pending_review', summary: 'API ready for review', createdAt: '2026-12-06T01:45:00Z' },
      ],
      sandboxDiffs: [
        { taskId: 'sb-1', changedFiles: ['src/app.ts', 'src/index.ts'], agent: 'frontend', createdAt: '2026-12-06T02:15:00Z' },
      ],
      finopsAlerts: [
        { id: 'fin-1', title: 'Daily Cloud Budget > 85%', summary: 'Daily spend reached $22 / $25.', createdAt: '2026-12-06T02:30:00Z' },
      ],
    });

    assert.equal(inbox.totalPending, 6);
    assert.deepEqual(inbox.countsBySource, {
      lobby: 1,
      loop: 1,
      skill: 1,
      handoff: 1,
      sandbox: 1,
      finops: 1,
    });
    // High-priority items sorted ahead of normal-priority items
    assert.equal(inbox.items[0].priority, 'high');
    assert.equal(inbox.items[0].source, 'finops');
  });

  await check('Handles empty inbox gracefully with zero counts', () => {
    const empty = buildUnifiedApprovalsInbox({});
    assert.equal(empty.totalPending, 0);
    assert.equal(empty.items.length, 0);
  });

  console.log(`\nverify-approvals-inbox: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
