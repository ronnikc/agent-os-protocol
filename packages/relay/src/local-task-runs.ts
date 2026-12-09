// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { AgentProcessHandle, AgentRuntimeAdapter, RuntimeId, TaskRun, TaskRunEventType } from '@agent-os-protocol/protocol-core';

interface Run extends TaskRun {
  sessionId?: string;
}

type TaskRunAction = 'start' | 'retry' | 'resume';

export class LocalTaskRunConflict extends Error {}

export class LocalTaskRuns {
  private runs: Run[];
  private readonly stopByRun = new Map<string, () => Promise<void>>();

  constructor(
    private readonly file: string,
    private readonly workspace: string,
    private readonly adapterFor: (id: RuntimeId) => AgentRuntimeAdapter | undefined,
  ) {
    try {
      this.runs = JSON.parse(readFileSync(file, 'utf8')) as Run[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.runs = [];
    }
    for (const run of this.runs) {
      if (run.state === 'running') this.record(run, 'interrupted', 'interrupted');
    }
  }

  list(taskId: string) {
    return this.runs.filter(run => run.taskId === taskId && (run.workspace === this.workspace || run.workspace.startsWith(this.workspace)))
      .map(({ sessionId, ...run }) => ({
        ...run,
        canResume: run.state === 'interrupted' && Boolean(sessionId && this.adapterFor(run.runtime)?.supportsSessionResume),
      }));
  }

  launch(taskId: string, prompt: string, runtime: RuntimeId, action: TaskRunAction, expectedRunId?: string, overrideCwd?: string) {
    const targetWorkspace = overrideCwd || this.workspace;
    const latest = this.runs.filter(run => run.taskId === taskId && (run.workspace === this.workspace || run.workspace.startsWith(this.workspace))).at(-1);
    if (action === 'start' && latest) return this.list(taskId);
    if (action !== 'start' && (!latest || latest.id !== expectedRunId || latest.state === 'running')) {
      throw new LocalTaskRunConflict('The task run changed. Reopen the run before starting another attempt.');
    }
    const adapter = this.adapterFor(action === 'resume' && latest ? latest.runtime : runtime);
    if (!adapter?.supportsHeadlessMode) throw new LocalTaskRunConflict('The selected runtime cannot run this task.');

    if (action === 'resume') {
      if (!latest || latest.state !== 'interrupted' || !latest.sessionId || !adapter.supportsSessionResume) {
        throw new LocalTaskRunConflict('This run has no resumable runtime session.');
      }
      this.record(latest, 'resumed', 'running');
      void this.execute(latest, adapter, prompt, latest.sessionId);
    } else {
      const run: Run = {
        id: randomUUID(), taskId, workspace: targetWorkspace, runtime: adapter.id, state: 'running', events: [],
      };
      this.runs.push(run);
      try {
        this.record(run, 'started');
      } catch (error) {
        this.runs.pop();
        throw error;
      }
      void this.execute(run, adapter, prompt);
    }
    return this.list(taskId);
  }

  async interrupt() {
    const active = this.runs.filter(run => run.state === 'running');
    const stops = active.map(async run => {
      try {
        this.record(run, 'interrupted', 'interrupted');
      } finally {
        // If the disk is unavailable, startup still reconciles the persisted running entry.
        run.state = 'interrupted';
        await this.stopByRun.get(run.id)?.();
      }
    });
    await Promise.allSettled(stops);
  }

  private record(run: Run, type: TaskRunEventType, state = run.state, sessionId = run.sessionId) {
    const entry = {
      ...run, state, sessionId,
      events: [...run.events, { sequence: run.events.length + 1, at: new Date().toISOString(), type }],
    };
    mkdirSync(dirname(this.file), { recursive: true });
    const temp = this.file + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(temp, JSON.stringify(this.runs.map(candidate => candidate === run ? entry : candidate)), { mode: 0o600 });
      renameSync(temp, this.file);
    } finally {
      rmSync(temp, { force: true });
    }
    Object.assign(run, entry);
  }

  private async execute(run: Run, adapter: AgentRuntimeAdapter, prompt: string, resumeSessionId?: string) {
    let stop: (() => Promise<void>) | undefined;
    let failed = false;
    let received = false;
    let finished = false;
    try {
      if (!(await adapter.detect()).installed) throw new Error('Runtime is unavailable.');
      if (run.state !== 'running') return;
      const handle: AgentProcessHandle = await adapter.startAgent({ cwd: run.workspace, headless: true, resumeSessionId });
      let stopping: Promise<void> | undefined;
      stop = () => stopping ??= adapter.stopAgent(handle).catch(() => {});
      this.stopByRun.set(run.id, stop);
      if (run.state !== 'running') return;
      await adapter.sendInput(handle, {
        type: 'user',
        content: resumeSessionId ? `Resume this interrupted task. Inspect the workspace before repeating any action.\n\n${prompt}` : prompt,
      });
      for await (const event of adapter.readOutput(handle)) {
        if (run.state !== 'running') break;
        const session = event.data as { session_id?: unknown; thread_id?: unknown } | undefined;
        const id = session?.session_id ?? session?.thread_id;
        if (event.type === 'status' && typeof id === 'string' && id && id !== run.sessionId) {
          this.record(run, 'session-ready', run.state, id);
        }
        // Runtime text and tool payloads can contain credentials or repository content.
        if (event.type === 'output' && !received) {
          received = true;
          this.record(run, 'output-received');
        }
        if (event.type === 'error') failed = true;
        if (event.type === 'done') finished = true;
      }
    } catch {
      failed = true;
    } finally {
      await stop?.();
      this.stopByRun.delete(run.id);
      if (run.state === 'running') {
        try {
          if (!failed && finished) this.record(run, 'completed', 'completed');
          else this.record(run, 'failed', 'failed');
        } catch {
          // A persisted running record becomes interrupted when the relay reopens it.
          run.state = 'interrupted';
        }
      }
    }
  }
}
