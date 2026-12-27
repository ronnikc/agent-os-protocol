#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 48 / Sprint 48.0.4 — `agent-os status [--json]` CLI.
 *
 * Reads the Desktop Project Store (and optional telemetry snapshot) and renders
 * the exact same `CanonicalDecisionSummary` & `observed_at` timestamps exposed
 * by Desktop Home, Project View, Tauri System Tray, and Hosted Panel.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  DesktopProjectStore,
  getDefaultOsUserDataDir,
  WorkspaceRegistry,
  buildCanonicalDecisionSummary,
  formatCliStatusReport,
  formatTrayDecisionPayload,
  type ActiveRunInput,
  type PendingDecisionItem,
  type ProviderQuotaInput,
  type TaggedMetricInput,
} from '@agent-os-protocol/protocol-core';

interface DecisionTelemetrySnapshot {
  backgroundPaused?: boolean;
  confirmedSpendUsd?: TaggedMetricInput<number>;
  reservedSpendUsd?: TaggedMetricInput<number>;
  providerQuotas?: ProviderQuotaInput[];
  gpuThermal?: TaggedMetricInput<string>;
  stalledThresholdMs?: number;
}

function parseArgs(argv: string[]) {
  let asJson = false;
  let stateDir = process.env.AGENT_OS_STATE_DIR?.trim() || process.env.AGENT_OS_USER_DATA_DIR?.trim() || getDefaultOsUserDataDir();
  let workspaceDir = process.env.AGENT_OS_ACTIVE_WORKSPACE_DIR?.trim();
  let nowMs: number | undefined;
  let stalledThresholdMs: number | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      asJson = true;
    } else if (arg === '--state-dir' && argv[i + 1]) {
      stateDir = argv[++i];
    } else if (arg === '--workspace' && argv[i + 1]) {
      workspaceDir = argv[++i];
    } else if (arg === '--now' && argv[i + 1]) {
      const raw = argv[++i];
      const parsed = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
      if (Number.isFinite(parsed)) nowMs = parsed;
    } else if (arg === '--stalled-threshold-ms' && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed) && parsed > 0) stalledThresholdMs = parsed;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: agent-os status [--json] [--state-dir <dir>] [--workspace <dir>] [--now <iso|ms>]');
      process.exit(0);
    }
  }
  const active = new WorkspaceRegistry(join(stateDir, 'workspaces.json')).getActive();
  return { asJson, stateDir: resolve(stateDir), workspaceDir: resolve(workspaceDir || active?.path || process.cwd()), nowMs, stalledThresholdMs };
}

function readOptionalTelemetry(stateDir: string): DecisionTelemetrySnapshot {
  const telemetryPath = join(stateDir, 'decision-telemetry.json');
  if (!existsSync(telemetryPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(telemetryPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as DecisionTelemetrySnapshot) : {};
  } catch {
    return {};
  }
}

function main(): void {
  const opts = parseArgs(process.argv.slice(2));
  const nested = join(opts.stateDir, 'workbench', 'desktop-projects.json');
  const projectsFile = existsSync(nested) ? nested : join(opts.stateDir, 'desktop-projects.json');
  const pauseFile = join(opts.stateDir, 'desktop-workspaces', 'pause.json');
  const telemetry = readOptionalTelemetry(opts.stateDir);
  const store = existsSync(projectsFile) ? new DesktopProjectStore({ stateFile: projectsFile }) : null;
  const projectInputs = store?.getWorkspaceDecisionInputs(opts.workspaceDir);

  const pendingDecisions: PendingDecisionItem[] = (projectInputs?.pendingRequests ?? []).map((reqItem) => {
    const kind: PendingDecisionItem['kind'] =
      reqItem.category === 'scope_change'
        ? 'scope'
        : reqItem.category === 'pr_review' || reqItem.category === 'merge_readiness'
          ? 'review'
          : 'approval';
    return {
      decision_id: reqItem.request_id,
      kind,
      title: reqItem.title,
      summary: reqItem.description,
      project_id: reqItem.project_id,
      operation_id: reqItem.operation_id ?? null,
      request_id: reqItem.request_id,
      target_view: 'projects',
      action_label: 'Review in Projects',
      action_path: `/workbench/?workspace=work&project=${encodeURIComponent(reqItem.project_id)}`,
      requested_at: reqItem.created_at,
      estimated_cost_usd: null,
    };
  });

  const activeRuns: ActiveRunInput[] = (projectInputs?.activeOutbox ?? []).map((op) => ({
    run_id: op.runtime_session_id || op.operation_id,
    title: `${op.work_unit_id} (${op.assignee_agent_id})`,
    project_id: op.project_id,
    operation_id: op.operation_id,
    execution_mode: op.execution_mode || 'draft_proposal',
    status: op.status,
    last_confirmed_event: op.evidence?.summary
      ? `Report: ${op.evidence.summary}`
      : op.workbench_publish_op_id
        ? 'Draft PR publish intent recorded'
        : op.runtime_session_id
          ? `Running in ${op.execution_mode || 'draft_proposal'}`
          : `Assigned (${op.status})`,
    last_confirmed_at: op.evidence?.reported_at || op.updated_at || op.created_at,
    last_heartbeat_at: op.updated_at || null,
    stalled_threshold_ms: opts.stalledThresholdMs ?? telemetry.stalledThresholdMs,
    reconciliation_required: Boolean(op.reconciliation_required),
  }));

  const reconciliationItems = (projectInputs?.reconciliationOutbox ?? []).map((op) => ({
    id: op.operation_id,
    summary: `Work unit ${op.work_unit_id} has an in-flight external action requiring reconciliation.`,
    external_action_note:
      'Local state rollback never reverses external actions such as completed payments or public GitHub PRs.',
  }));

  const confirmedSpendUsd: TaggedMetricInput<number> = telemetry.confirmedSpendUsd ?? {
    value: projectInputs?.latestSpendObservedAt ? projectInputs.confirmedSpendUsd : null,
    freshness: 'estimated',
    source: 'desktop-project-store',
    observed_at: projectInputs?.latestSpendObservedAt ?? null,
  };
  const reservedSpendUsd: TaggedMetricInput<number> = telemetry.reservedSpendUsd ?? {
    value: projectInputs?.latestSpendObservedAt ? projectInputs.reservedSpendUsd : null,
    freshness: 'estimated',
    source: 'desktop-project-store',
    observed_at: projectInputs?.latestSpendObservedAt ?? null,
  };

  const summary = buildCanonicalDecisionSummary({
    surface: 'cli',
    nowMs: opts.nowMs ?? Date.now(),
    backgroundPaused: existsSync(pauseFile)
      ? JSON.parse(readFileSync(pauseFile, 'utf8')).paused === true
      : telemetry.backgroundPaused ?? false,
    walletMode: 'browse_only_zero',
    walletAutomaticSpendUsd: 0,
    pendingDecisions,
    activeRuns,
    confirmedSpendUsd,
    reservedSpendUsd,
    providerQuotas: telemetry.providerQuotas ?? [],
    gpuThermal: telemetry.gpuThermal,
    reconciliationItems,
  });

  if (opts.asJson) {
    console.log(JSON.stringify({ ok: true, summary, tray: formatTrayDecisionPayload(summary) }, null, 2));
    return;
  }
  console.log(formatCliStatusReport(summary));
}

main();
