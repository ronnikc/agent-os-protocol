// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { ProjectOutboxRecord, TaskVerifierContract } from '@agent-os-protocol/protocol-core';
import type { WorktreeEditCommand, WorktreeEditingProfile } from './desktop-project-execution.js';

function outside(root: string, file: string): boolean {
  const path = relative(root, file);
  return isAbsolute(path) || path === '..' || path.startsWith('..' + sep);
}

/** Only operator-owned Desktop data can supply executable paths or arguments.
 * The repository, project description and HTTP bodies never supply commands. */
export function resolveProjectEditor(stateDir: string, workspace: string, op: Omit<ProjectOutboxRecord, 'lease_token'>):
    { profile: WorktreeEditingProfile; verifiers: TaskVerifierContract[] } | null {
  if (!op.worktree_path || !op.repo_sha || !op.target_paths.length || !op.acceptance_checks.length
      || op.deliverable_kind !== 'code_repo' || op.billing_mode !== 'free_local') return null;
  try {
    const file = join(stateDir, 'project-editors.json');
    const info = lstatSync(file);
    const root = realpathSync(workspace);
    if (!info.isFile() || info.size > 128 * 1024 || !outside(root, realpathSync(file))
        || (process.platform !== 'win32' && (info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0))) return null;
    const config = JSON.parse(readFileSync(file, 'utf8'));
    if (config.version !== 1 || !Array.isArray(config.profiles)) return null;
    const matches = config.profiles.filter((p: Record<string, unknown>) =>
      p?.workspace === root && p.agent === op.assignee_agent_id && p.localOnly === true
      && p.costUsd === 0 && Array.isArray(p.paths) && op.target_paths.every(path => (p.paths as string[]).includes(path))
      && Array.isArray(p.checks) && JSON.stringify(p.checks.map((v: {id: string}) => v.id)) === JSON.stringify(op.acceptance_checks));
    if (matches.length !== 1) return null;
    const item = matches[0];
    if (![item.label, item.model].every(v => typeof v === 'string' && v.trim() && v.length <= 120)) return null;
    const parse = (spec: WorktreeEditCommand) => {
      if (!isAbsolute(spec.command) || !Array.isArray(spec.args) || spec.args.length > 64
          || spec.args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) throw Error('Bad arguments');
      const command = realpathSync(spec.command);
      if (!outside(root, command) || !statSync(command).isFile()) throw Error('Invalid executable');
      // Batch wrappers pass arguments through cmd.exe, including the assignment text.
      if (process.platform === 'win32' && !command.toLowerCase().endsWith('.exe')) throw Error('Use a native executable');
      return { command, args: spec.args };
    };
    const editor = parse(item.editor);
    const verifiers: TaskVerifierContract[] = item.checks.map((check: WorktreeEditCommand & { id: string }) => ({
      ...parse(check), kind: 'command', required: true, id: check.id, description: check.id,
    }));
    const routingId = createHash('sha256').update(JSON.stringify([item, editor, verifiers])).digest('hex');
    const handoff = op.worker_handoff;
    if (handoff?.editorBinding && handoff.editorBinding !== routingId) return null;
    // The instruction travels as a separate data argument. No shell or interpolation.
    const editCommand = { ...editor, args: [...editor.args, JSON.stringify({
      task: op.task_id, instruction: handoff?.brief ?? op.instruction,
      ...(handoff ? { excerpts: handoff.excerpts, handoffDigest: handoff.digest } : {}),
      paths: op.target_paths, checks: op.acceptance_checks,
    })] };
    const profileId = 'editor-' + createHash('sha256').update(JSON.stringify([item, editCommand, verifiers,
      op.operation_id, op.attempt_id, op.repo_sha])).digest('hex');
    return { profile: { profileId, routingId, kind: 'acp_cli', label: item.label, modelId: item.model,
      localOnlyCapable: true, estimatedCostUsd: 0, editCommand }, verifiers };
  } catch {
    return null;
  }
}
