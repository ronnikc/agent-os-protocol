// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import type { ChildProcess } from 'node:child_process';

/** Start a test Panel with --port 0 and use the port it actually bound. Guessing
 * a port can collide with a service or pick one that fetch refuses (5060/5061).
 * Read only a complete sidecar handshake. Output also contains pairing data. */
export async function testPanelPort(child: ChildProcess, output: () => string, timeoutMs = 40_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('Panel exited before readiness');
    const ready = /^AGENT_OS_READY:(\{[^\r\n]*\})\r?\n/m.exec(output());
    if (ready) {
      const { ready: ok, panelPort } = JSON.parse(ready[1]!);
      if (ok !== true || !Number.isInteger(panelPort) || panelPort < 1 || panelPort > 65535) {
        throw new Error('Invalid Panel readiness message');
      }
      return panelPort;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Timed out waiting for Panel readiness');
}
