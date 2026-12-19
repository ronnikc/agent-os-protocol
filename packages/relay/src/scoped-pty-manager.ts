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

interface InternalPtySession {
  info: ScopedPtySessionInfo;
  child: ChildProcess | null;
  sockets: Set<WebSocket>;
}

export class ScopedPtyManager {
  private readonly policyStore: ExecutionPolicyStore;
  private readonly sessions = new Map<string, InternalPtySession>();

  constructor(policyStore: ExecutionPolicyStore) {
    this.policyStore = policyStore;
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
    });

    const sessionId = `pty_${randomUUID().slice(0, 12)}`;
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

    const internal: InternalPtySession = { info, child, sockets: new Set() };
    this.sessions.set(sessionId, internal);

    const broadcastOutput = (stream: 'stdout' | 'stderr', chunk: Buffer) => {
      const text = redactSensitiveText(chunk.toString('utf8')).text;
      const frame = JSON.stringify({ type: 'output', stream, data: text });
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

    child.stdout?.on('data', (chunk: Buffer) => broadcastOutput('stdout', chunk));
    child.stderr?.on('data', (chunk: Buffer) => broadcastOutput('stderr', chunk));
    child.on('exit', (code, signal) => {
      if (internal.info.status === 'running') {
        internal.info.status = 'closed';
        internal.info.closedAt = new Date().toISOString();
      }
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
    });

    return { ...info };
  }

  listSessions(): ScopedPtySessionInfo[] {
    return Array.from(this.sessions.values()).map((s) => ({ ...s.info }));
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

    const attachCheck = this.policyStore.evaluate({
      grantId: params.grantId ?? session.info.grantId,
      surface: params.surface,
      workspaceDir: params.workspaceDir || session.info.workspaceDir,
      threadId: session.info.threadId,
      target: 'pty',
      action: 'pty:attach',
    });
    if (!attachCheck.allowed) {
      ws.close(1008, `Policy denied: ${attachCheck.code}`);
      return;
    }

    session.sockets.add(ws);
    ws.send(JSON.stringify({ type: 'ready', sessionId, shell: session.info.shell, cwd: session.info.worktreePath }));

    ws.on('message', (raw) => {
      const writeCheck = this.policyStore.evaluate({
        grantId: params.grantId ?? session.info.grantId,
        surface: params.surface,
        workspaceDir: params.workspaceDir || session.info.workspaceDir,
        threadId: session.info.threadId,
        target: 'pty',
        action: 'pty:write',
      });
      if (!writeCheck.allowed) {
        ws.send(JSON.stringify({ type: 'error', code: writeCheck.code, error: writeCheck.reason }));
        ws.close(1008, 'Policy revoked or write denied');
        return;
      }
      if (!session.child?.stdin?.writable) return;
      const text = raw.toString();
      try {
        const parsed = JSON.parse(text) as { type?: string; data?: string };
        if (parsed.type === 'input' && typeof parsed.data === 'string') {
          session.child.stdin.write(parsed.data);
          return;
        }
        if (parsed.type === 'kill') {
          this.killSession(sessionId, 'Requested by client');
          return;
        }
      } catch {
        // Treat non-JSON frames as literal terminal input
      }
      session.child.stdin.write(text);
    });

    ws.on('close', () => {
      session.sockets.delete(ws);
    });
    ws.on('error', () => {
      session.sockets.delete(ws);
    });
  }

  killSession(sessionId: string, reason = 'Killed by operator'): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    session.info.status = 'killed';
    session.info.closedAt = new Date().toISOString();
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
    if (session.child && session.child.exitCode === null && !session.child.killed) {
      try {
        session.child.kill();
      } catch {
        // Ignore already exited
      }
    }
    return true;
  }
}
