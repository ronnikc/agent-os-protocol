#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { assertStatePathOutsideWorkspace, computeKeyFingerprintSha256 } from '@agent-os-protocol/protocol-core';
import { operatorSigningKey, PairedLinuxNodeWorkerServer, type PairedNodeWorkerServerOptions } from '@agent-os/local-sandbox';

async function main() {
  if (process.platform !== 'linux' || !process.argv[2]) throw new Error('Provide a private Linux worker state directory');
  const state = resolve(process.argv[2]);
  const config = join(state, 'worker.json');
  assertStatePathOutsideWorkspace(config, process.cwd());
  const opts = JSON.parse(readFileSync(config, 'utf8')) as PairedNodeWorkerServerOptions & { port?: number };
  const keys = operatorSigningKey(state, process.cwd());
  const worker = new PairedLinuxNodeWorkerServer({ ...opts, privateKeyPem: keys.privateKeyPem, poolDir: join(state, 'pool') });
  const { endpoint } = await worker.start('127.0.0.1', opts.port ?? 4781);
  console.log('Worker fingerprint', computeKeyFingerprintSha256(worker.publicKeyPem));
  console.log('Operator fingerprint', computeKeyFingerprintSha256(opts.operatorPublicKeyPem));
  console.log('Paste a fresh challenge JSON line to sign it. Use Ctrl+C to stop.');
  const lines = createInterface({ input: process.stdin });
  lines.on('line', line => {
    try {
      const ch = JSON.parse(line);
      if (!ch.challengeId || !ch.nonce || !(Date.parse(ch.expiresAt) > Date.now())) throw new Error();
      const proof = { challengeId: ch.challengeId, nodeId: worker.nodeId, displayName: worker.displayName,
        platform: 'linux', endpoint, publicKeyPem: worker.publicKeyPem, pinnedRunnerImages: worker.pinnedRunnerImages,
        resourceCeilings: worker.resourceCeilings, signatureBase64: worker.signChallenge(ch) };
      console.log(JSON.stringify(proof));
    } catch { console.error('Invalid or expired challenge.'); }
  });
  const stop = () => { lines.close(); void worker.stop(); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
void main().catch(() => { console.error('Worker startup failed. Check private state, key, endpoint and port.'); process.exitCode = 1; });
