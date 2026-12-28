#!/usr/bin/env tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 46 Sprint 46.0.4 (T18) — `agent-os migrate` CLI Entrypoint.
 *
 * Usage:
 *   agent-os migrate [dir] [--preview] [--on-conflict skip|backup-and-overwrite|fail-on-conflict] [--json]
 *   agent-os migrate [dir] --apply --approve-digest <previewDigestSha256> [--actor <name>] [--on-conflict ...] [--json]
 *   agent-os migrate [dir] --rollback <backupId> [--actor <name>] [--json]
 *   agent-os migrate [dir] --list-backups [--json]
 *
 * Defaults to strictly read-only preview (never writes files without `--apply --approve-digest <sha>`).
 * Never imports API keys, bearer tokens, env secrets, or session cookies; never auto-executes commands
 * or MCP servers; never claims third-party subscriptions transfer as entitlements.
 */

import { resolve } from 'node:path';
import {
  HarnessMigrationError,
  ManagedSkillSyncError,
  applyHarnessMigration,
  applyManagedSkillSync,
  listHarnessMigrationBackups,
  previewHarnessMigration,
  previewManagedSkillSync,
  rollbackHarnessMigration,
  rollbackManagedSkillSync,
  type HarnessConflictPolicy,
} from '@agent-os/adapters';

function printUsage(): void {
  console.log(`Usage:
  agent-os migrate [dir] [--preview] [--on-conflict skip|backup-and-overwrite|fail-on-conflict] [--json]
  agent-os migrate [dir] --apply --approve-digest <sha256> [--actor <name>] [--on-conflict ...] [--json]
  agent-os migrate [dir] --rollback <backupId> [--actor <name>] [--json]
  agent-os migrate [dir] --list-backups [--json]

Safety invariants:
  - Read-only preview by default; writes require explicit --apply --approve-digest <sha256>.
  - API keys, tokens, env secrets, and cookies are strictly excluded (never copied).
  - Imported commands and MCP servers are never auto-executed (registered disabled pending review).
  - Third-party subscriptions are never transferred as entitlements.`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    printUsage();
    return;
  }

  let dir = process.cwd();
  let applyMode = false;
  let approveDigest = '';
  let rollbackId = '';
  let listBackups = false;
  let syncMode: 'none' | 'preview' | 'apply' | 'rollback' = 'none';
  let syncRollbackId = '';
  const syncGuidelines: string[] = [];
  let conflictPolicy: HarnessConflictPolicy = 'skip';
  let actor = process.env.USER || process.env.USERNAME || 'cli-operator';
  let asJson = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--preview') {
      applyMode = false;
    } else if (a === '--apply') {
      applyMode = true;
    } else if (a === '--sync-preview') {
      syncMode = 'preview';
    } else if (a === '--sync-apply') {
      syncMode = 'apply';
    } else if (a === '--sync-rollback') {
      syncMode = 'rollback';
      syncRollbackId = String(args[++i] ?? '').trim();
    } else if (a === '--guideline') {
      const g = String(args[++i] ?? '').trim();
      if (g) syncGuidelines.push(g);
    } else if (a === '--approve-digest') {
      approveDigest = String(args[++i] ?? '').trim();
    } else if (a === '--rollback') {
      rollbackId = String(args[++i] ?? '').trim();
    } else if (a === '--list-backups') {
      listBackups = true;
    } else if (a === '--on-conflict') {
      const v = String(args[++i] ?? '').trim();
      if (v === 'skip' || v === 'backup-and-overwrite' || v === 'fail-on-conflict') {
        conflictPolicy = v;
      } else {
        throw new HarnessMigrationError('MIGRATE_INVALID_INPUT', `Invalid --on-conflict policy "${v}".`, 400);
      }
    } else if (a === '--actor') {
      actor = String(args[++i] ?? '').trim() || actor;
    } else if (a === '--json') {
      asJson = true;
    } else if (!a.startsWith('-')) {
      dir = resolve(a);
    }
  }

  if (syncMode !== 'none') {
    const defaultGuidelines = syncGuidelines.length > 0
      ? syncGuidelines
      : [
          'Run independent AOS worktree verifiers (`aos_verified`) before accepting code changes.',
          'Never promote unverified second-opinion advice directly into verified project facts or Forge datasets.',
        ];
    if (syncMode === 'rollback') {
      const res = rollbackManagedSkillSync({ workspaceDir: dir, backupId: syncRollbackId });
      if (asJson) console.log(JSON.stringify(res, null, 2));
      else console.log(`Rolled back managed AGENTS.md sync ${res.backupId}: restored=${res.restoredFiles.length}, removed=${res.removedFiles.length}`);
      return;
    }
    if (syncMode === 'apply') {
      if (!approveDigest) {
        throw new ManagedSkillSyncError(403, 'SYNC_APPROVAL_REQUIRED', 'Pass --approve-digest <previewDigest> from --sync-preview before applying.');
      }
      const res = applyManagedSkillSync({
        workspaceDir: dir,
        managedGuidelines: defaultGuidelines,
        explicitApproval: true,
        approvedPreviewDigest: approveDigest,
        actor,
      });
      if (asJson) console.log(JSON.stringify(res, null, 2));
      else console.log(`Applied managed AGENTS.md sync (${res.idempotentNoOp ? 'idempotent no-op' : `backup=${res.backupId}`}); handwritten bytes preserved: ${res.handwrittenPreservedBytes}`);
      return;
    }
    const preview = previewManagedSkillSync({
      workspaceDir: dir,
      managedGuidelines: defaultGuidelines,
    });
    if (asJson) {
      const plannedFiles = preview.plannedFiles.map(({ plannedContent: _, ...metadata }) => metadata);
      console.log(JSON.stringify({ ok: true, preview: { ...preview, plannedFiles } }, null, 2));
    }
    else console.log(`Managed AGENTS.md sync preview: digest=${preview.previewDigest}, changes=${preview.changesCount}, handwrittenPreservedBytes=${preview.handwrittenPreservedBytes}`);
    return;
  }

  if (listBackups) {
    const backups = listHarnessMigrationBackups(dir);
    if (asJson) {
      console.log(JSON.stringify({ ok: true, directory: dir, backups }, null, 2));
    } else {
      console.log(`Migration backups in ${dir}: ${backups.length}`);
      for (const b of backups) {
        console.log(`  - ${b.backupId}  created=${b.createdAt}  rolledBack=${b.rolledBackAt ?? 'no'}`);
      }
    }
    return;
  }

  if (rollbackId) {
    const res = rollbackHarnessMigration({ sourceDir: dir, backupId: rollbackId, actor });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Rolled back migration ${res.backupId}: restored=${res.restoredFiles.length}, removed=${res.removedFiles.length}`);
    }
    return;
  }

  if (applyMode) {
    if (!approveDigest) {
      throw new HarnessMigrationError(
        'MIGRATE_APPROVAL_REQUIRED',
        'Refused --apply without explicit --approve-digest <previewDigestSha256>. Run preview first.',
        403,
      );
    }
    const res = applyHarnessMigration({
      sourceDir: dir,
      explicitApproval: true,
      approvedPreviewDigestSha256: approveDigest,
      actor,
      conflictPolicy,
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Applied harness migration (${res.idempotentNoOp ? 'idempotent no-op' : `backup=${res.backupId}`}):`);
      console.log(`  Written: ${res.writtenFiles.length} | Skipped: ${res.skippedFiles.length} | Excluded secrets: ${res.excludedSecretsCount}`);
      console.log('  autoExecuted=false | entitlementsTransferred=false');
    }
    return;
  }

  const preview = previewHarnessMigration(dir, { conflictPolicy });
  if (asJson) {
    console.log(JSON.stringify({ ok: true, preview }, null, 2));
  } else {
    console.log(`Agent OS Harness Migration Preview (${preview.sourceLabel})`);
    console.log(`  Preview Digest : ${preview.previewDigestSha256}`);
    console.log(`  Conflict Policy: ${conflictPolicy}`);
    console.log(`  Detected       : ${preview.detectedFormats.join(', ') || '(none)'}`);
    console.log(`  Planned Files  : ${preview.plannedFiles.length} (${preview.changesCount} change(s), ${preview.conflictCount} conflict(s))`);
    console.log(`  MCP Servers    : ${preview.mcpServers.length} (all imported disabled / reviewRequired=true)`);
    console.log(`  Secrets Scrubbed: ${preview.excludedSecrets.length} (values excluded)`);
    console.log(`  Unsupported    : ${preview.unsupportedItems.length}`);
    console.log('  Safety         : autoExecuted=false | entitlementsTransferred=false');
    for (const pf of preview.plannedFiles) {
      if (pf.kind === 'unchanged') continue;
      console.log(`\n  [${pf.kind}] ${pf.targetRelPath}`);
      if (pf.diffPreview) {
        console.log(pf.diffPreview);
      }
    }
    if (preview.changesCount > 0) {
      console.log(
        `\nTo apply after review:\n  agent-os migrate "${dir}" --apply --approve-digest ${preview.previewDigestSha256} --on-conflict ${conflictPolicy}`,
      );
    }
  }
}

main().catch((err) => {
  const code = err instanceof HarnessMigrationError ? err.code : 'MIGRATE_ERROR';
  const message = err instanceof Error ? err.message : String(err);
  if (process.argv.includes('--json')) {
    console.error(JSON.stringify({ ok: false, code, error: message }));
  } else {
    console.error(`[${code}] ${message}`);
  }
  process.exit(1);
});
