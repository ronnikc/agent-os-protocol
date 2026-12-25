// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 46 Sprint 46.0.4 (T18) + Sprint 46.0.5 Hardened — One-Click Harness Migration UI (`agent-os migrate`).
 *
 * Scans CLAUDE.md, .claude/, .cursor/rules, .cursorrules, AGENTS.md, copilot-instructions.md,
 * GEMINI.md, MCP manifests, and custom skills/commands/agents directly into real Agent OS workflows
 * (draft skills, draft agents, workspace instructions, disabled review-only commands & MCP configs).
 * Renders full collapsible diff previews, excluded secrets, disabled MCP server specs, explicit
 * human approval gate pinned to `previewDigestSha256`, safe conflict handling, and intervening-edit-protected rollback.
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
    void load(conflictPolicy);
  }, [conflictPolicy, load]);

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
          ? '✓ Already up to date (idempotent no-op, 0 files written).'
          : `✓ Migrated ${res.writtenFiles.length} file(s) into Agent OS workflows with confidential backup ${res.backupId} (${res.excludedSecretsCount} secrets excluded, autoExecuted=false).`,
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
      setStatusMsg(`✓ Rolled back ${backupId}: restored ${res.restoredFiles.length} file(s), removed ${res.removedFiles.length} migrated file(s).`);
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
          <h3 className="text-base font-semibold">
            One-Click Harness Migration (<code>agent-os migrate</code>)
          </h3>
          <p className="wb-muted mt-1 text-xs">
            Import CLAUDE.md, .claude/, .cursor/rules, .cursorrules, AGENTS.md, copilot-instructions.md, GEMINI.md, MCP manifests, and custom skills/commands directly into Agent OS draft skills, draft agents, instructions, and disabled pending-review MCP configs. Secrets, separated CLI creds, and URL creds are excluded fail-closed; third-party subscriptions never transfer.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <select
            className="wb-input text-xs"
            aria-label="Conflict policy"
            value={conflictPolicy}
            onChange={(e) => setConflictPolicy(e.target.value as 'skip' | 'backup-and-overwrite' | 'fail-on-conflict')}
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
        <div role="status" className="wb-alert wb-alert-success">
          {statusMsg}
        </div>
      )}
      {errorMsg && (
        <div role="alert" className="wb-alert wb-alert-danger">
          ✕ {errorMsg}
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

          <div className="wb-panel-alt rounded-lg border p-3 space-y-2 font-mono text-[11px]">
            <div>Preview Digest: {preview.previewDigestSha256.slice(0, 16)}… · autoExecuted=false · entitlementsTransferred=false</div>
            {preview.plannedFiles.length > 0 && (
              <details open>
                <summary className="cursor-pointer font-semibold">Planned File Diffs ({preview.plannedFiles.length})</summary>
                <div className="mt-2 max-h-56 overflow-auto space-y-2 text-[10px]">
                  {preview.plannedFiles.map((f) => (
                    <div key={f.targetRelPath} className="rounded border p-2">
                      <div className="font-semibold">[{f.kind}] {f.targetRelPath}</div>
                      {f.diffPreview && <pre className="mt-1 whitespace-pre-wrap opacity-85">{f.diffPreview}</pre>}
                    </div>
                  ))}
                </div>
              </details>
            )}
            {preview.excludedSecrets.length > 0 && (
              <details>
                <summary className="cursor-pointer wb-text-warn">⚠ Excluded Secrets &amp; Redacted Locations ({preview.excludedSecrets.length})</summary>
                <ul className="mt-1 list-disc pl-5 text-[10px]">
                  {preview.excludedSecrets.map((s, i) => (
                    <li key={`${s.sourcePath}:${s.fieldOrLine}:${i}`}>{s.sourcePath} ({s.fieldOrLine}): {s.reason}</li>
                  ))}
                </ul>
              </details>
            )}
            {preview.mcpServers.length > 0 && (
              <details>
                <summary className="cursor-pointer">Disabled Pending-Review MCP Servers ({preview.mcpServers.length})</summary>
                <ul className="mt-1 list-disc pl-5 text-[10px]">
                  {preview.mcpServers.map((m) => (
                    <li key={`${m.name}:${m.sourcePath}`}>
                      {m.name} ({m.transport}) · enabled=false · reviewRequired=true · env vars: {m.requiredEnvVarNames.join(', ') || 'none'}
                    </li>
                  ))}
                </ul>
              </details>
            )}
            {preview.unsupportedItems.length > 0 && (
              <div className="wb-text-warn">
                ⚠ Unsupported/skipped items: {preview.unsupportedItems.map((u) => `${u.sourcePath} (${u.reason})`).join('; ')}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-1.5">
              <input type="checkbox" checked={approved} onChange={(e) => setApproved(e.target.checked)} />
              I reviewed the diff preview above and approve importing into Agent OS workflows (secrets excluded, zero auto-execution)
            </label>
            <button
              type="button"
              className="wb-btn wb-btn-accent text-xs"
              disabled={busy || !approved || preview.changesCount === 0}
              onClick={() => void handleApply()}
            >
              Apply Approved Migration
            </button>
            {preview.changesCount === 0 && <span className="wb-muted text-[11px]">Workspace is already up to date (0 planned changes).</span>}
          </div>
        </div>
      )}

      {backups.length > 0 && (
        <div className="wb-panel-alt rounded-lg border p-3 space-y-2 text-xs">
          <h4 className="font-semibold">Confidential Migration Backups &amp; Intervening-Edit-Protected Rollback</h4>
          {backups.map((b) => (
            <div key={b.backupId} className="flex flex-wrap items-center justify-between gap-2 rounded border px-2.5 py-1.5 font-mono text-[11px]">
              <span>
                {b.backupId} · created {b.createdFiles.length} / overwritten {b.overwrittenFiles.length} · {b.rolledBackAt ? `rolled back ${b.rolledBackAt}` : 'active'}
              </span>
              {!b.rolledBackAt && (
                <button type="button" className="wb-btn text-xs" disabled={busy} onClick={() => void handleRollback(b.backupId)}>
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
