// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * GRPO formal reward bridge (`@agent-os/forge`, Sprint 37.4.0 AC5).
 *
 * The `formal-invariant` GRPO verifier is scored by the TypeScript `FormalInvariantVerifier`
 * (`@agent-os/loop` → `scoreFormalInvariantCompletion`), not re-implemented in Python. For a GRPO
 * run whose staged dataset contains `formal-invariant` rows, the training supervisor starts this
 * bridge: a loopback-only HTTP endpoint (`127.0.0.1`, random port) guarded by a per-run bearer
 * token. The local training worker POSTs `{ spec, completion }` for every sampled completion and
 * gets `{ reward, status }` back.
 *
 * - Only specs present in the run's staged dataset are scored (the bridge is not a general solver
 *   oracle), one completion at a time, with a body cap and strict JSON.
 * - Wrong token / host / method / path → 401 / 421 / 405 / 404; unknown fields → 400; a spec
 *   outside the run → 403; an invalid spec → 400; a missing solver (`code: 'unavailable'`) → 503,
 *   which the worker turns into a `verifier_unavailable` failure (never a silent 0 reward).
 * - The bridge closes when the run ends; the token lives only in the run's 0600 config file.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export const FORGE_GRPO_FORMAL_VERIFIER_ID = 'formal-invariant' as const;
export const FORGE_GRPO_FORMAL_SPEC_INVALID_CODE = 'FORGE_GRPO_FORMAL_SPEC_INVALID' as const;
export const FORGE_GRPO_FORMAL_BRIDGE_UNAVAILABLE_CODE = 'FORGE_GRPO_FORMAL_BRIDGE_UNAVAILABLE' as const;

export interface ForgeGrpoFormalReward {
  /** Reward in [0, 1]. */
  reward: number;
  status?: string;
  code?: string;
  detail?: string;
}

/**
 * Scores one completion against one `formal-invariant` spec (the JSON text of
 * `expectedAssertions[0]`). Throw a `TypeError` for an invalid spec.
 */
export type ForgeGrpoFormalScorer = (spec: string, completion: string) => Promise<ForgeGrpoFormalReward>;

export interface ForgeGrpoFormalBridge {
  readonly url: string;
  readonly token: string;
  /** Scored completions / passes so far. */
  stats(): { calls: number; passed: number; refused: number };
  close(): Promise<void>;
}

export interface ForgeGrpoFormalBridgeOptions {
  /** Specs (exact `expectedAssertions[0]` texts) the run may score. */
  allowedSpecs: Iterable<string>;
  /** Max request body (default 256 KiB). */
  maxBodyBytes?: number;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function readBody(req: IncomingMessage, max: number): Promise<string | { tooLarge: true }> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) {
        over = true;
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolveBody(over ? { tooLarge: true } : Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** Starts the loopback bridge. Resolves once it listens. */
export async function startGrpoFormalRewardBridge(scorer: ForgeGrpoFormalScorer, options: ForgeGrpoFormalBridgeOptions): Promise<ForgeGrpoFormalBridge> {
  const token = randomBytes(32).toString('base64url');
  const expectedAuth = Buffer.from(`Bearer ${token}`, 'utf8');
  const allowed = new Set(options.allowedSpecs);
  const maxBody = options.maxBodyBytes ?? 256 * 1024;
  let calls = 0;
  let passed = 0;
  let refused = 0;
  let chain: Promise<unknown> = Promise.resolve();
  let port = 0;

  const server: Server = createServer((req, res) => {
    void (async () => {
      const auth = Buffer.from(String(req.headers.authorization ?? ''), 'utf8');
      if (auth.length !== expectedAuth.length || !timingSafeEqual(auth, expectedAuth)) {
        refused++;
        return sendJson(res, 401, { error: 'Missing or wrong bridge token.', code: 'FORGE_GRPO_FORMAL_UNAUTHORIZED' });
      }
      if (req.headers.host !== `127.0.0.1:${port}`) return sendJson(res, 421, { error: 'Unexpected Host header.', code: 'FORGE_GRPO_FORMAL_BAD_HOST' });
      if ((req.url ?? '').split('?')[0] !== '/score') return sendJson(res, 404, { error: 'Not found.', code: 'FORGE_GRPO_FORMAL_NOT_FOUND' });
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'POST only.', code: 'FORGE_GRPO_FORMAL_METHOD' });
      const raw = await readBody(req, maxBody);
      if (typeof raw !== 'string') return sendJson(res, 413, { error: 'Body too large.', code: 'FORGE_GRPO_FORMAL_BODY_TOO_LARGE' });
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON.', code: 'FORGE_GRPO_FORMAL_INVALID_JSON' });
      }
      const o = body as Record<string, unknown> | null;
      if (!o || typeof o !== 'object' || Array.isArray(o) || Object.keys(o).some((k) => k !== 'spec' && k !== 'completion')) {
        return sendJson(res, 400, { error: 'Body must be { spec, completion }.', code: 'FORGE_GRPO_FORMAL_INVALID_BODY' });
      }
      if (typeof o.spec !== 'string' || typeof o.completion !== 'string') {
        return sendJson(res, 400, { error: 'spec and completion must be strings.', code: 'FORGE_GRPO_FORMAL_INVALID_BODY' });
      }
      if (!allowed.has(o.spec)) {
        return sendJson(res, 403, { error: "The spec is not part of this run's dataset.", code: 'FORGE_GRPO_FORMAL_SPEC_NOT_IN_RUN' });
      }
      const spec = o.spec;
      const completion = o.completion;
      // One completion at a time: solver runs are CPU-heavy and the worker scores sequentially.
      const job = chain.then(() => scorer(spec, completion));
      chain = job.catch(() => undefined);
      try {
        const r = await job;
        if (r?.code === 'unavailable') {
          // A missing solver is not a wrong answer: fail the run honestly instead of rewarding 0.
          return sendJson(res, 503, {
            error: `Formal solver unavailable: ${typeof r.detail === 'string' ? r.detail.slice(0, 400) : ''}`,
            code: FORGE_GRPO_FORMAL_BRIDGE_UNAVAILABLE_CODE,
          });
        }
        const reward = typeof r?.reward === 'number' && Number.isFinite(r.reward) ? Math.min(1, Math.max(0, r.reward)) : 0;
        calls++;
        if (reward > 0) passed++;
        return sendJson(res, 200, {
          reward,
          status: typeof r?.status === 'string' ? r.status : 'unknown',
          ...(typeof r?.code === 'string' ? { code: r.code } : {}),
          detail: typeof r?.detail === 'string' ? r.detail.slice(0, 600) : '',
        });
      } catch (err) {
        if (err instanceof TypeError) {
          return sendJson(res, 400, { error: err.message.slice(0, 400), code: FORGE_GRPO_FORMAL_SPEC_INVALID_CODE });
        }
        return sendJson(res, 500, { error: `Formal verifier failed: ${(err instanceof Error ? err.message : String(err)).slice(0, 400)}`, code: 'FORGE_GRPO_FORMAL_SCORER_FAILED' });
      }
    })().catch(() => {
      try {
        sendJson(res, 500, { error: 'Bridge error.', code: 'FORGE_GRPO_FORMAL_SCORER_FAILED' });
      } catch {
        /* response already sent */
      }
    });
  });
  server.requestTimeout = 0;
  server.headersTimeout = 30_000;
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  port = (server.address() as AddressInfo).port;
  let closed = false;
  return {
    url: `http://127.0.0.1:${port}/score`,
    token,
    stats: () => ({ calls, passed, refused }),
    close: () =>
      new Promise<void>((resolveClose) => {
        if (closed) return resolveClose();
        closed = true;
        server.close(() => resolveClose());
        server.closeAllConnections?.();
      }),
  };
}

/** `formal-invariant` specs (expectedAssertions[0]) of a staged GRPO JSONL dataset. */
export function collectFormalInvariantSpecs(jsonl: string): string[] {
  const specs = new Set<string>();
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const r = row as { verifierId?: unknown; verifier_id?: unknown; expectedAssertions?: unknown; expected_assertions?: unknown };
    const id = r.verifierId ?? r.verifier_id;
    const assertions = r.expectedAssertions ?? r.expected_assertions;
    if (id === FORGE_GRPO_FORMAL_VERIFIER_ID && Array.isArray(assertions) && typeof assertions[0] === 'string') specs.add(assertions[0]);
  }
  return [...specs];
}
