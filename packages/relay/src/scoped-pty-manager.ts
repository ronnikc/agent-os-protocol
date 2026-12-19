// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Scoped Loopback PTY Session Manager (Sprint 37.1.0 / PR 3 of 3).
 *
 * Enforces ExecutionPolicyStore checks on session creation, WebSocket attach,
 * reconnect, and every inbound write. Spawns interactive shells with a minimal
 * credential-free environment (`buildMinimalChildEnv`), redacts secrets on output,
 * and kills child processes + closes WebSockets immediately upon revocation.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { WebSocket } from 'ws';
import {
  ExecutionPolicyError,
  buildMinimalChildEnv,
  redactSensitiveText,
  type ExecutionPolicyStore,
  type ExecutionSurface,
} from '@agent-os-protocol/protocol-core';

export interface ScopedPtySessionInfo {
  sessionId: string;
  threadId: string;
  workspaceDir: string;
  worktreePath: string;
  grantId: string;
  shell: string;
  pid: number | null;
  status: 'running' | 'closed' | 'killed';
  createdAt: string;
  closedAt: string | null;
}

/** Session listing without the grant id (a grant id is the attach credential). */
export type ScopedPtySessionSummary = Omit<ScopedPtySessionInfo, 'grantId'>;

interface InternalPtySession {
  info: ScopedPtySessionInfo;
  child: ChildProcess | null;
  sockets: Set<WebSocket>;
  idleTimer: NodeJS.Timeout | null;
  expiryTimer: NodeJS.Timeout | null;
  flushers: Array<() => void>;
}

export interface ScopedPtyManagerOptions {
  /** Kill a session this long after its last socket disconnects (default 30 s, allows reconnect). */
  idleReapMs?: number;
  /** Grace between SIGTERM and SIGKILL for the process group (default 2 s). */
  killGraceMs?: number;
  /** Keep ended sessions listed this long before pruning (default 60 s). */
  endedRetentionMs?: number;
}

const DEFAULT_IDLE_REAP_MS = 30_000;
const DEFAULT_KILL_GRACE_MS = 2_000;
const DEFAULT_ENDED_RETENTION_MS = 60_000;
/** Redaction works on whole lines; partial lines are flushed after this delay or size. */
const OUTPUT_FLUSH_MS = 40;
const OUTPUT_FLUSH_BYTES = 8_192;

/**
 * Kill the whole process tree of a session, not just the shell: on POSIX the shell is
 * spawned as a process-group leader (`detached`), so background jobs started from the
 * terminal die with it; on Windows `taskkill /T` walks the tree.
 */
function killProcessTree(child: ChildProcess, graceMs: number): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
    } catch {
      // Fall through to a direct kill.
    }
    try {
      child.kill();
    } catch {
      // Already exited.
    }
    return;
  }
  const signalGroup = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig);
    } catch {
      try {
        child.kill(sig);
      } catch {
        // Already exited.
      }
    }
  };
  signalGroup('SIGTERM');
  const hard = setTimeout(() => signalGroup('SIGKILL'), graceMs);
  hard.unref();
}

export class ScopedPtyManager {
  private readonly policyStore: ExecutionPolicyStore;
  private readonly sessions = new Map<string, InternalPtySession>();
  private readonly idleReapMs: number;
  private readonly killGraceMs: number;
  private readonly endedRetentionMs: number;

  constructor(policyStore: ExecutionPolicyStore, options: ScopedPtyManagerOptions = {}) {
    this.policyStore = policyStore;
    this.idleReapMs = options.idleReapMs ?? DEFAULT_IDLE_REAP_MS;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.endedRetentionMs = options.endedRetentionMs ?? DEFAULT_ENDED_RETENTION_MS;
    this.policyStore.onRevoke((grantId) => {
      for (const session of this.sessions.values()) {
        if (session.info.grantId === grantId && session.info.status === 'running') {
          this.killSession(session.info.sessionId, 'Policy grant revoked');
        }
      }
    });
  }

  createSession(input: {
    threadId: string;
    workspaceDir: string;
    worktreePath: string;
    grantId: string | undefined;
    surface: ExecutionSurface;
  }): ScopedPtySessionInfo {
    const decision = this.policyStore.evaluate({
      grantId: input.grantId,
      surface: input.surface,
      workspaceDir: input.workspaceDir,
      threadId: input.threadId,
      target: 'pty',
      action: 'pty:attach',
    });
    if (!decision.allowed) {
      throw new ExecutionPolicyError(403, decision.code, decision.reason);
    }

    const cwd = existsSync(input.worktreePath) ? resolve(input.worktreePath) : resolve(input.workspaceDir);
    const isWin = process.platform === 'win32';
    const shell = isWin ? (process.env.COMSPEC || 'cmd.exe') : '/bin/sh';
    const args = isWin ? ['/Q'] : [];

    const child = spawn(shell, args, {
      cwd,
      env: buildMinimalChildEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // Process-group leader on POSIX so revocation can kill every descendant.
      detached: !isWin,
    });

    const sessionId = `pty_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
    const info: ScopedPtySessionInfo = {
      sessionId,
      threadId: input.threadId,
      workspaceDir: resolve(input.workspaceDir),
      worktreePath: cwd,
      grantId: decision.grant!.grantId,
      shell,
      pid: child.pid ?? null,
      status: 'running',
      createdAt: new Date().toISOString(),
      closedAt: null,
    };

    const internal: InternalPtySession = { info, child, sockets: new Set(), idleTimer: null, expiryTimer: null, flushers: [] };
    this.sessions.set(sessionId, internal);

    const send = (frame: string) => {
      for (const ws of internal.sockets) {
        if (ws.readyState === ws.OPEN) {
          try {
            ws.send(frame);
          } catch {
            internal.sockets.delete(ws);
          }
        }
      }
    };

    // Line-buffered redaction so a secret split across two chunks is still caught.
    const makeStream = (stream: 'stdout' | 'stderr') => {
      let pending = '';
      let timer: NodeJS.Timeout | null = null;
      const emit = (text: string) => {
        if (!text) return;
        send(JSON.stringify({ type: 'output', stream, data: redactSensitiveText(text).text }));
      };
      const flushAll = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        const rest = pending;
        pending = '';
        emit(rest);
      };
      internal.flushers.push(flushAll);
      return (chunk: Buffer) => {
        pending += chunk.toString('utf8');
        const lastNl = pending.lastIndexOf('\n');
        if (lastNl >= 0) {
          emit(pending.slice(0, lastNl + 1));
          pending = pending.slice(lastNl + 1);
        }
        if (pending.length >= OUTPUT_FLUSH_BYTES) {
          flushAll();
        } else if (pending && !timer) {
          timer = setTimeout(flushAll, OUTPUT_FLUSH_MS);
        }
      };
    };

    child.stdout?.on('data', makeStream('stdout'));
    child.stderr?.on('data', makeStream('stderr'));
    child.on('error', () => {
      // Spawn failures surface as exit below; never crash the panel.
    });
    child.on('exit', (code, signal) => {
      for (const flush of internal.flushers) flush();
      if (internal.info.status === 'running') {
        internal.info.status = 'closed';
        internal.info.closedAt = new Date().toISOString();
      }
      // The shell is gone; make sure nothing it started outlives it.
      killProcessTree(child, this.killGraceMs);
      const exitFrame = JSON.stringify({ type: 'exit', code, signal });
      for (const ws of internal.sockets) {
        try {
          if (ws.readyState === ws.OPEN) {
            ws.send(exitFrame);
            ws.close(1000, 'Process exited');
          }
        } catch {
          // Ignore socket close races
        }
      }
      internal.sockets.clear();
      this.scheduleCleanup(internal);
    });

    // Grant expiry ends the session, not just future writes.
    const msToExpiry = Math.max(0, decision.grant!.expiresAtMs - Date.now());
    internal.expiryTimer = setTimeout(() => this.killSession(sessionId, 'Execution grant expired'), msToExpiry);
    internal.expiryTimer.unref();
    // A session nobody ever attaches to is reaped like an abandoned one.
    this.armIdleReap(internal);

    return { ...info };
  }

  private armIdleReap(session: InternalPtySession): void {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      if (session.sockets.size === 0 && session.info.status === 'running') {
        this.killSession(session.info.sessionId, 'No client attached');
      }
    }, this.idleReapMs);
    session.idleTimer.unref();
  }

  private scheduleCleanup(session: InternalPtySession): void {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    if (session.expiryTimer) clearTimeout(session.expiryTimer);
    session.idleTimer = null;
    session.expiryTimer = null;
    const t = setTimeout(() => {
      if (this.sessions.get(session.info.sessionId) === session) this.sessions.delete(session.info.sessionId);
    }, this.endedRetentionMs);
    t.unref();
  }

  listSessions(): ScopedPtySessionSummary[] {
    return Array.from(this.sessions.values()).map(({ info }) => {
      const { grantId: _omit, ...summary } = info;
      return summary;
    });
  }

  getSession(sessionId: string): ScopedPtySessionInfo | null {
    const s = this.sessions.get(sessionId);
    return s ? { ...s.info } : null;
  }

  attachWebSocket(
    sessionId: string,
    ws: WebSocket,
    params: { grantId: string | undefined; surface: ExecutionSurface; workspaceDir: string },
  ): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.info.status !== 'running') {
      ws.close(1008, 'PTY session not found or closed');
      return;
    }
    // The caller must present the exact grant the session was created under; a session id
    // alone is never enough to attach.
    if (!params.grantId || params.grantId !== session.info.grantId) {
      ws.close(1008, 'Policy denied: GRANT_NOT_FOUND');
      return;
    }
    const grantId = params.grantId;
    const evaluate = (action: 'pty:attach' | 'pty:write') =>
      this.policyStore.evaluate({
        grantId,
        surface: params.surface,
        // Bound to the workspace the session was created in, independent of later switches.
        workspaceDir: session.info.workspaceDir,
        threadId: session.info.threadId,
        target: 'pty',
        action,
      });

    const attachCheck = evaluate('pty:attach');
    if (!attachCheck.allowed) {
      ws.close(1008, `Policy denied: ${attachCheck.code}`);
      return;
    }

    session.sockets.add(ws);
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    ws.send(JSON.stringify({ type: 'ready', sessionId, shell: session.info.shell, cwd: session.info.worktreePath }));

    ws.on('message', (raw) => {
      const writeCheck = evaluate('pty:write');
      if (!writeCheck.allowed) {
        try {
          ws.send(JSON.stringify({ type: 'error', code: writeCheck.code, error: writeCheck.reason }));
        } catch {
          // ignore
        }
        ws.close(1008, 'Policy revoked or write denied');
        return;
      }
      if (!session.child?.stdin?.writable) return;
      const text = raw.toString();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const frame = parsed as { type?: unknown; data?: unknown };
        if (frame.type === 'input' && typeof frame.data === 'string') {
          session.child.stdin.write(frame.data);
        } else if (frame.type === 'kill') {
          this.killSession(sessionId, 'Requested by client');
        }
        // Any other control frame (resize, ping, ...) is ignored, never written to the shell.
        return;
      }
      // Non-JSON (or bare JSON scalar) frames are literal terminal input.
      session.child.stdin.write(text);
    });

    const detach = () => {
      session.sockets.delete(ws);
      if (session.sockets.size === 0 && session.info.status === 'running') {
        this.armIdleReap(session);
      }
    };
    ws.on('close', detach);
    ws.on('error', detach);
  }

  killSession(sessionId: string, reason = 'Killed by operator'): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    if (session.info.status === 'running') {
      session.info.status = 'killed';
      session.info.closedAt = new Date().toISOString();
    }
    for (const ws of session.sockets) {
      try {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: 'revoked', reason }));
          ws.close(1008, reason.slice(0, 120));
        }
      } catch {
        // Ignore close races
      }
    }
    session.sockets.clear();
    if (session.child) {
      killProcessTree(session.child, this.killGraceMs);
    }
    this.scheduleCleanup(session);
    return true;
  }

  /** Kill every session (panel shutdown). */
  disposeAll(reason = 'Panel shutting down'): void {
    for (const [id, session] of Array.from(this.sessions.entries())) {
      this.killSession(id, reason);
      // The process may exit before the SIGKILL timer fires, so escalate now.
      const pid = session.child?.pid;
      if (pid && process.platform !== 'win32') {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
    }
  }
}
