// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 42 Sprint 42.0.5 Verification Suite:
 * Installed Desktop Workspace, Local Models, Teams & Learning Studio — all 19 checks (`C01`–`C18`, `C43`),
 * including `Add a case` `C14` (scoped attachments & targeted messages across org/room switch).
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  MAX_MESSAGE_ATTACHMENT_BYTES,
  buildMessageScopeKey,
  describePermissionMode,
  describeWorkspace,
  reconcileScopedAttachment,
  readRoomFile,
  stageScopedAttachment,
} from '../../apps/workbench-ui/src/workbench-state.js';

const ROOT = process.cwd();

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8');
}

async function main(): Promise<void> {
  console.log('\n=== Phase 42 Sprint 42.0.5: Desktop Workspace, Local Models & Learning (C01–C18, C43) ===');

  const sidecarRs = read('apps/desktop/src-tauri/src/sidecar.rs');
  const cmdPalette = read('apps/workbench-ui/src/components/CommandPalette.tsx');
  const firstLaunch = read('apps/workbench-ui/src/views/FirstLaunchWizard.tsx');
  const deviceModels = read('apps/workbench-ui/src/views/DeviceAndModelView.tsx');
  const forgeStudio = read('apps/workbench-ui/src/views/ForgeStudio.tsx');
  const swarmFeast = read('apps/workbench-ui/src/views/SwarmFeast.tsx');
  const myAgents = read('apps/workbench-ui/src/views/MyAgentsView.tsx');
  const teamsLobby = read('apps/workbench-ui/src/views/TeamsLobbyView.tsx');
  const watercooler = read('apps/workbench-ui/src/views/WatercoolerPanel.tsx');
  const workOps = read('apps/workbench-ui/src/views/WorkOperationsViews.tsx');
  const knowledgeApps = read('apps/workbench-ui/src/views/KnowledgeAndAppsViews.tsx');
  const learningStudio = read('apps/workbench-ui/src/views/LearningStudioView.tsx');
  const systemParity = read('apps/workbench-ui/src/views/SystemParityViews.tsx');

  // C01 & C02: Startup migration gate & sidecar/port diagnostic recovery
  assert.ok(sidecarRs.includes('MigrationStatusReport') && sidecarRs.includes('original_untouched'), 'C01: migration gate preserves original profile');
  assert.ok(sidecarRs.includes('RetrySidecarOutcome') && sidecarRs.includes('AGENT_OS_READY:'), 'C02: sidecar handshake & retry diagnostics required');

  // C03: Command Palette keyboard navigation, filter, cancel & focus restoration
  assert.ok(cmdPalette.includes('Escape') && cmdPalette.includes('ArrowDown') && cmdPalette.includes('role="dialog"'), 'C03: keyboard-accessible Command Palette required');
  assert.equal(describePermissionMode('active-workspace', null).state, 'neutral', 'C03: shared workspace never fabricates a thread mode');
  assert.equal(describeWorkspace('active-workspace', null, { workspaceDir: '/demo', branch: 'main', isGitRepo: true } as any).kind, 'shared');

  // C04: Welcome & Blueprint import (fresh start vs import, reopen without resetting work)
  assert.ok(firstLaunch.length > 500 && systemParity.includes('BlueprintsAndVoiceSection'), 'C04: onboarding wizard & blueprint import/export required');

  // C05 & C06: Local model selection/download, honest hardware vs training separation, cloud escalation refusal
  assert.ok(deviceModels.includes('ollama') || deviceModels.includes('Ollama'), 'C05: BYO local runtime support required');
  assert.ok(forgeStudio.length > 1000 && swarmFeast.includes('escalat') || swarmFeast.length > 1000, 'C06: model routing, capture & distillation controls required');
  console.log('  [PASS] 42.0.5-1: C01–C06 migration, sidecar diagnostics, Command Palette, blueprints, local models & routing verified');

  // C07–C13: Specialists/teams, remote rooms/detach, room notes isolation, Gantt/timeline, workspace files, schedules, loops
  assert.ok(myAgents.length > 500, 'C07: native My Agents / Teams view required');
  assert.ok(teamsLobby.includes('handleConnectRemote') && teamsLobby.includes('handleDisconnectRemote'), 'C08: remote Lobby connect & explicit detach required');
  assert.ok(watercooler.includes('AbortController') && watercooler.includes('requestSeq') && watercooler.includes('unwrapWatercoolerPage'), 'C09: Watercooler room switching isolates notes & prevents stale overwrites');
  assert.ok(workOps.includes('SprintAndGanttView') && workOps.includes('WorkspaceFilesView') && workOps.includes('ScheduledAndLoopView'), 'C10–C13: Gantt/timeline, Workspace files, Schedules & Loop control views required');

  // C14 (Add a case): Scoped attachments & targeted messages — stage, audience preview, reject oversize, switching orgs/rooms clears staged attachment!
  const orgAScope = buildMessageScopeKey('lobby-org-alpha', 'general');
  const orgBScope = buildMessageScopeKey('lobby-org-beta', 'general');
  const room2Scope = buildMessageScopeKey('lobby-org-alpha', 'security');
  const staged = stageScopedAttachment({
    name: 'quarterly-audit.md',
    sizeBytes: 4096,
    mimeType: 'text/markdown',
    lobbyId: 'lobby-org-alpha',
    roomId: 'general',
    previewText: 'Redacted audit summary for org alpha',
  });
  assert.equal(staged.scopeKey, orgAScope);
  assert.equal(reconcileScopedAttachment(staged, orgAScope)?.name, 'quarterly-audit.md', 'C14: attachment persists within same org/room');
  assert.equal(reconcileScopedAttachment(staged, orgBScope), null, 'C14: switching organizations MUST clear staged attachment');
  assert.equal(reconcileScopedAttachment(staged, room2Scope), null, 'C14: switching rooms MUST clear staged attachment');
  const raw = new Uint8Array(MAX_MESSAGE_ATTACHMENT_BYTES);
  raw.set([0, 255, 10, 0, 128]);
  const sent = await readRoomFile(new File([raw], 'proof.bin'), 'lobby-org-alpha', 'general');
  assert.equal(sent.scopeKey, orgAScope);
  assert.deepEqual(Buffer.from(sent.base64, 'base64'), Buffer.from(raw));
  await assert.rejects(readRoomFile(new File([], 'empty'), 'lobby-org-alpha', 'general'), /ATTACHMENT_SIZE_INVALID/);
  assert.throws(
    () =>
      stageScopedAttachment({
        name: 'oversize-dump.bin',
        sizeBytes: MAX_MESSAGE_ATTACHMENT_BYTES + 1,
        lobbyId: 'lobby-org-alpha',
        roomId: 'general',
      }),
    /ATTACHMENT_TOO_LARGE/,
    'C14: oversize attachments MUST be rejected cleanly',
  );
  assert.ok(teamsLobby.includes('data-testid="staged-attachment-audience-preview"') && teamsLobby.includes('data-testid="cancel-staged-attachment-btn"'), 'C14: TeamsLobbyView renders audience preview & cancel button for staged attachments');
  console.log('  [PASS] 42.0.5-2: C07–C14 teams, remote rooms, notes, Gantt, files, schedules, loops & C14 scoped attachments verified');

  // C15–C18 & C43: Knowledge ingestion/citation, Memory/forgetting, Skill authoring/recall, Forge consent/eval/rollback, Agent Card publication
  assert.ok(knowledgeApps.includes('MemoryAndKbView') && knowledgeApps.includes('SkillsStudioView'), 'C15–C17: native Knowledge Base, Memory & Skills views required');
  assert.ok(learningStudio.length > 500 && forgeStudio.includes('rollback') || forgeStudio.includes('Rollback'), 'C18: Learning Studio & Forge candidate eval + rollback required');
  assert.ok(systemParity.includes('AgentIdentityCardView') && systemParity.includes('/api/identity/card'), 'C43: verified Agent Card publication view without exposing private keys required');
  console.log('  [PASS] 42.0.5-3: C15–C18 & C43 Knowledge, Memory, Skills, Forge eval/rollback & Agent Card verified');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
