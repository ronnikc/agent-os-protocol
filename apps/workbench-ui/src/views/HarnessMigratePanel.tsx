// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 46 Sprint 46.0.4 (T18) — One-Click Harness Migration UI (`agent-os migrate`).
 *
 * Scans CLAUDE.md, .claude/, .cursor/rules, .cursorrules, AGENTS.md, copilot-instructions.md,
 * GEMINI.md, MCP manifests, and custom skills/commands/agents.
 * Shows full diff preview, excluded secrets, disabled MCP servers pending review, explicit
 * human approval gate pinned to `previewDigestSha256`, safe conflict handling, and 1-click rollback.
 */

import { useCallback, useEffect, useState } from 'react';
import { extractErrorMessage, fetchJson } from '../api';

interface MigrationPreviewData {
  sourceLabel: string;
  conflictPolicy: 'skip' | 'backup-and-overwrite' | 'fail-on-conflict';
  previewDigestSha256: string;
  detectedFormats: string[];
  artifacts: Array<{ id: string; format: string; sourcePath: string; targetRelPath: string; title: string; reviewRequired: boolean }>;
  mcpServers: Array<{ name: string; sourcePath: string; transport: string; requiredEnvVarNames: string[]; enabled: false; reviewRequired: true }>;
  excludedSecrets: Array<{ sourcePath: string; fieldOrLine: string; reason: string }>;
  unsupportedItems: Array<{ sourcePath: string; reason: string }>;
  plannedFiles: Array<{ targetRelPath: string; kind: string; diffPreview: string }>;
  conflictCount: number;
  changesCount: number;
  autoExecuted: false;
  entitlementsTransferred: false;
  entitlementNotices: string[];
}

interface MigrationBackupRow {
  backupId: string;
  createdAt: string;
  actor: string;
  createdFiles: string[];
  overwrittenFiles: Array<{ targetRelPath: string }>;
  rolledBackAt: string | null;
}

export function HarnessMigratePanel() {
  const [conflictPolicy, setConflictPolicy] = useState<'skip' | 'backup-and-overwrite' | 'fail-on-conflict'>('skip');
  const [preview, setPreview] = useState<MigrationPreviewData | null>(null);
  const [backups, setBackups] = useState<MigrationBackupRow[]>([]);
  const [approved, setApproved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const load = useCallback(async (policy = conflictPolicy) => {
    setBusy(true);
    setErrorMsg(null);
    try {
      const [pRes, bRes] = await Promise.all([
        fetchJson<{ preview: MigrationPreviewData }>(`/api/migrate/preview?conflictPolicy=${encodeURIComponent(policy)}`),
        fetchJson<{ backups: MigrationBackupRow[] }>('/api/migrate/backups'),
      ]);
      setPreview(pRes.preview);
      setBackups(Array.isArray(bRes.backups) ? bRes.backups : []);
      setApproved(false);
    } catch (err) {
      setErrorMsg(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [conflictPolicy]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleApply = async () => {
    if (!preview || !approved) return;
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await fetchJson<{
        backupId: string | null;
        idempotentNoOp: boolean;
        writtenFiles: string[];
        skippedFiles: string[];
        excludedSecretsCount: number;
      }>('/api/migrate/apply', {
        method: 'POST',
        body: JSON.stringify({
          explicitApproval: true,
          approvedPreviewDigestSha256: preview.previewDigestSha256,
          conflictPolicy,
          actor: 'desktop-operator',
        }),
      });
      setStatusMsg(
        res.idempotentNoOp
          ? 'Already up to date (idempotent no-op, 0 files written).'
          : `Migrated ${res.writtenFiles.length} file(s) with backup ${res.backupId} (${res.excludedSecretsCount} secrets excluded, autoExecuted=false).`,
      );
      await load(conflictPolicy);
    } catch (err) {
      setErrorMsg(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRollback = async (backupId: string) => {
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await fetchJson<{ restoredFiles: string[]; removedFiles: string[] }>('/api/migrate/rollback', {
        method: 'POST',
        body: JSON.stringify({ backupId, actor: 'desktop-operator' }),
      });
      setStatusMsg(`Rolled back ${backupId}: restored ${res.restoredFiles.length} file(s), removed ${res.removedFiles.length} migrated file(s).`);
      await load(conflictPolicy);
    } catch (err) {
      setErrorMsg(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="wb-panel rounded-xl border p-5 space-y-4" data-testid="harness-migrate-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold">One-Click Harness Migration (`agent-os migrate`)</h3>
          <p className="wb-muted mt-1 text-xs">
            Import CLAUDE.md, .claude/, .cursor/rules, .cursorrules, AGENTS.md, copilot-instructions.md, GEMINI.md, MCP JSON manifests, and custom skills/commands with diff preview and transactional rollback. Secrets are never imported, commands/MCP servers are never auto-executed, and third-party subscriptions do not transfer.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <select
            className="wb-input text-xs"
            aria-label="Conflict policy"
            value={conflictPolicy}
            onChange={(e) => {
              const next = e.target.value as 'skip' | 'backup-and-overwrite' | 'fail-on-conflict';
              setConflictPolicy(next);
              void load(next);
            }}
          >
            <option value="skip">Conflict: skip existing</option>
            <option value="backup-and-overwrite">Conflict: backup &amp; overwrite</option>
            <option value="fail-on-conflict">Conflict: fail closed</option>
          </select>
          <button type="button" className="wb-btn text-xs" disabled={busy} onClick={() => void load(conflictPolicy)}>
            Rescan Preview
          </button>
        </div>
      </div>

      {statusMsg && (
        <div role="status" className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3 text-xs text-emerald-300">
          {statusMsg}
        </div>
      )}
      {errorMsg && (
        <div role="alert" className="rounded-lg border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-300">
          {errorMsg}
        </div>
      )}

      {preview && (
        <div className="space-y-3 text-xs">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div className="wb-panel-alt rounded-lg border p-3">
              <div className="wb-muted">Detected Formats</div>
              <div className="mt-1 font-mono font-semibold">{preview.detectedFormats.length}</div>
            </div>
            <div className="wb-panel-alt rounded-lg border p-3">
              <div className="wb-muted">Planned Changes</div>
              <div className="mt-1 font-mono font-semibold">{preview.changesCount} ({preview.conflictCount} conflicts)</div>
            </div>
            <div className="wb-panel-alt rounded-lg border p-3">
              <div className="wb-muted">Secrets Excluded</div>
              <div className="mt-1 font-mono font-semibold">{preview.excludedSecrets.length}</div>
            </div>
            <div className="wb-panel-alt rounded-lg border p-3">
              <div className="wb-muted">MCP Servers (Disabled)</div>
              <div className="mt-1 font-mono font-semibold">{preview.mcpServers.length}</div>
            </div>
          </div>

          <div className="wb-panel-alt rounded-lg border p-3 space-y-1 font-mono text-[11px]">
            <div>Preview Digest: {preview.previewDigestSha256.slice(0, 16)}… · autoExecuted=false · entitlementsTransferred=false</div>
            {preview.plannedFiles.map((f) => (
              <div key={f.targetRelPath} className="wb-muted">
                [{f.kind}] {f.targetRelPath}
              </div>
            ))}
            {preview.unsupportedItems.length > 0 && (
              <div className="text-amber-300">
                Unsupported/skipped items: {preview.unsupportedItems.map((u) => `${u.sourcePath} (${u.reason})`).join('; ')}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-1.5">
              <input type="checkbox" checked={approved} onChange={(e) => setApproved(e.target.checked)} />
              I reviewed this diff preview and approve writing migrated files (secrets excluded, zero auto-execution)
            </label>
            <button
              type="button"
              className="wb-btn wb-btn-accent text-xs"
              disabled={busy || !approved || preview.changesCount === 0}
              onClick={() => void handleApply()}
            >
              Apply Approved Migration
            </button>
          </div>
        </div>
      )}

      {backups.length > 0 && (
        <div className="wb-panel-alt rounded-lg border p-3 space-y-2 text-xs">
          <div className="font-semibold">Transactional Migration Backups &amp; Rollback</div>
          {backups.map((b) => (
            <div key={b.backupId} className="flex flex-wrap items-center justify-between gap-2 rounded border px-2.5 py-1.5 font-mono text-[11px]">
              <span>
                {b.backupId} · created {b.createdFiles.length} / overwritten {b.overwrittenFiles.length} · {b.rolledBackAt ? `rolled back ${b.rolledBackAt}` : 'active'}
              </span>
              {!b.rolledBackAt && (
                <button type="button" className="wb-btn px-2 py-0.5 text-[11px]" disabled={busy} onClick={() => void handleRollback(b.backupId)}>
                  Rollback Migration
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
