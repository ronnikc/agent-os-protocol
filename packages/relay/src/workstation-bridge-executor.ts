// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Workstation Bridge executor (Sprint 37.4.0 / AC1): the workstation side of a cross-machine
 * handoff.
 *
 * The lobby queues a zero-secret proposal for this workstation's bridge node. The workstation
 * OWNER approves it locally (the lobby enforces that only the owner can, and that a passing
 * verifier verdict exists when the proposal requires one). This executor never approves anything.
 * It polls the owner's own proposal list and runs only proposals that are:
 *   - `locally_approved`;
 *   - approved by the node's owner;
 *   - verifier-passed when required;
 *   - free of secret-shaped content (re-scanned here, fail closed).
 * Each one runs ONCE on the local runtime. The outcome is reported automatically through
 * `completeProposalLocally`, which feeds the lobby's Task DAG: completion promotes the downstream
 * nodes, and a failure counts a stall. Results are redacted and capped before they leave the
 * machine.
 *
 * At-most-once: a proposal id is persisted as `started` BEFORE it runs. If the executor restarts
 * mid-run, that proposal is reported as `failed` (outcome unknown) instead of being run again.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { redactSensitiveText, type RemoteOffloadAttemptRecord } from '@agent-os-protocol/protocol-core';

/** Max bytes of a reported outcome (the lobby's limit is 32 KB). */
export const BRIDGE_EXECUTOR_RESULT_MAX = 16 * 1024;
const MAX_TRACKED = 500;
const STATE_SCHEMA = 'agent-os-bridge-executor/v1';

/** The subset of a lobby bridge proposal this executor reads. */
export interface BridgeExecutorProposal {
  proposal_id: string;
  target_node_id: string;
  target_owner_ref: string;
  title: string;
  description: string;
  target_files?: string[];
  require_verifier?: boolean;
  status: string;
  local_approved_by?: string;
  verifier_verdict?: { passed?: boolean };
}

export interface BridgeExecutorClient {
  listProposals(nodeId: string): Promise<{ status: number; data: any }>;
  completeProposalLocally(
    nodeId: string,
    proposalId: string,
    input: { outcome: 'completed' | 'failed'; result?: string; notes?: string },
  ): Promise<{ status: number; data: any }>;
}

export type BridgeRunOutcome = { ok: true; text: string } | { ok: false; error: string };

export interface WorkstationBridgeExecutorOptions {
  client: BridgeExecutorClient;
  nodeId: string;
  /** Runs one approved proposal on the local runtime. */
  run: (prompt: string, proposal: BridgeExecutorProposal) => Promise<BridgeRunOutcome>;
  /** Persisted started/reported ids (at-most-once across restarts). `null` = in memory. */
  stateFile?: string | null;
  pollMs?: number;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

interface TrackedEntry {
  state: 'started' | 'reported';
  at: string;
  /** Outcome awaiting delivery (kept until the lobby accepts it). */
  pending?: { outcome: 'completed' | 'failed'; result: string };
}

/** The framed prompt the local runtime receives for an approved proposal. */
export function bridgeProposalPrompt(p: BridgeExecutorProposal): string {
  const parts = [
    '## APPROVED WORKSTATION BRIDGE PROPOSAL',
    `**Proposal:** ${p.proposal_id}`,
    `**Title:** ${p.title}`,
    '',
    '### Description',
    p.description || '(no description)',
  ];
  if (p.target_files?.length) parts.push('', `**Files:** ${p.target_files.slice(0, 50).join(', ')}`);
  parts.push(
    '',
    '### Instructions',
    '- The workstation owner approved this handoff. Execute it on this machine.',
    '- Provide your result as the final output. If blocked, describe the blocker clearly.',
  );
  return parts.join('\n');
}

function capUtf8(text: string, max: number): string {
  if (Buffer.byteLength(text, 'utf8') <= max) return text;
  let out = text.slice(0, max);
  while (Buffer.byteLength(out, 'utf8') > max - 16) out = out.slice(0, -64);
  return `${out}\n…(truncated)`;
}

export class WorkstationBridgeExecutor {
  private readonly tracked = new Map<string, TrackedEntry>();
  private timer: NodeJS.Timeout | null = null;
  private ticking: Promise<void> | null = null;
  private stopped = false;

  constructor(private readonly opts: WorkstationBridgeExecutorOptions) {
    if (!opts.nodeId?.trim()) throw new TypeError('WorkstationBridgeExecutor requires a nodeId.');
    this.load();
  }

  private log(level: 'info' | 'warn' | 'error', message: string): void {
    (this.opts.log ?? ((l, m) => console.log(`[bridge-executor] ${l}: ${m}`)))(level, message);
  }

  private load(): void {
    const file = this.opts.stateFile;
    if (!file || !existsSync(file)) return;
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as { schema?: string; entries?: Record<string, TrackedEntry> };
      if (raw.schema !== STATE_SCHEMA || !raw.entries || typeof raw.entries !== 'object') {
        this.log('warn', `${file} has an unknown schema; ignored.`);
        return;
      }
      for (const [id, e] of Object.entries(raw.entries).slice(-MAX_TRACKED)) {
        if (!/^[A-Za-z0-9_-]{1,80}$/.test(id) || !e || (e.state !== 'started' && e.state !== 'reported')) continue;
        const pending =
          e.pending && (e.pending.outcome === 'completed' || e.pending.outcome === 'failed') && typeof e.pending.result === 'string'
            ? { outcome: e.pending.outcome, result: capUtf8(e.pending.result, BRIDGE_EXECUTOR_RESULT_MAX) }
            : undefined;
        this.tracked.set(id, { state: e.state, at: typeof e.at === 'string' ? e.at : new Date().toISOString(), ...(pending ? { pending } : {}) });
      }
    } catch (err) {
      this.log('warn', `${file} is not valid JSON; ignored (${err instanceof Error ? err.message : String(err)}).`);
    }
  }

  private save(): void {
    const file = this.opts.stateFile;
    if (!file) return;
    while (this.tracked.size > MAX_TRACKED) {
      const oldest = this.tracked.keys().next().value as string;
      this.tracked.delete(oldest);
    }
    try {
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.${randomUUID().slice(0, 8)}.tmp`;
      writeFileSync(tmp, JSON.stringify({ schema: STATE_SCHEMA, nodeId: this.opts.nodeId, entries: Object.fromEntries(this.tracked) }, null, 2), { mode: 0o600 });
      renameSync(tmp, file);
    } catch (err) {
      this.log('warn', `Could not persist bridge executor state: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  start(): void {
    if (this.timer || this.stopped) return;
    const pollMs = Math.max(250, this.opts.pollMs ?? 3000);
    const loop = (): void => {
      if (this.stopped) return;
      this.ticking = this.tick().catch((err) => this.log('warn', `poll failed: ${err instanceof Error ? err.message : String(err)}`));
      void this.ticking.finally(() => {
        if (!this.stopped) this.timer = setTimeout(loop, pollMs);
      });
    };
    loop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.ticking;
  }

  /** One poll: deliver pending outcomes, then run each newly approved proposal (serially). */
  async tick(): Promise<void> {
    const listed = await this.opts.client.listProposals(this.opts.nodeId);
    if (listed.status !== 200 || !Array.isArray(listed.data?.proposals)) {
      this.log('warn', `listing proposals for ${this.opts.nodeId} failed (HTTP ${listed.status}).`);
      return;
    }
    const proposals = (listed.data.proposals as BridgeExecutorProposal[]).filter((p) => p && p.target_node_id === this.opts.nodeId);
    for (const p of proposals) {
      if (this.stopped) return;
      if (p.status !== 'locally_approved') {
        // The lobby already has an outcome: nothing left to deliver for this id.
        const t = this.tracked.get(p.proposal_id);
        if (t && t.state !== 'reported' && (p.status === 'completed' || p.status === 'failed')) {
          this.tracked.set(p.proposal_id, { state: 'reported', at: new Date().toISOString() });
          this.save();
        }
        continue;
      }
      const t = this.tracked.get(p.proposal_id);
      if (t?.state === 'reported') continue;
      if (t?.pending) {
        await this.report(p, t.pending.outcome, t.pending.result);
        continue;
      }
      if (t?.state === 'started') {
        // Started before a restart with no recorded outcome: never re-run; report it as failed.
        await this.report(p, 'failed', 'The workstation executor restarted while this proposal was running; the outcome is unknown and it was not re-run.');
        continue;
      }
      await this.execute(p);
    }
  }

  private static gate(p: BridgeExecutorProposal): string | null {
    if (!p.local_approved_by || p.local_approved_by !== p.target_owner_ref) return 'not approved by the workstation owner';
    if (p.require_verifier !== false && !p.verifier_verdict?.passed) return 'a passing verifier verdict is required';
    const scan = redactSensitiveText(`${p.title}\n${p.description}\n${(p.target_files ?? []).join('\n')}`);
    if (scan.redacted) return `secret-shaped content in the proposal (${scan.categories.join(', ')})`;
    return null;
  }

  /** An operator may hand back a locally verified result to ONE already approved
   * proposal. Never execute lobby-supplied text, send source, or forward a lease. */
  static async deliverPairedResult(
    client: BridgeExecutorClient, workstation: string, proposalId: string, ownerRef: string,
    current: () => RemoteOffloadAttemptRecord,
  ): Promise<void> {
    const before = current();
    const listed = await client.listProposals(workstation);
    const proposals: BridgeExecutorProposal[] = listed.status === 200 && Array.isArray(listed.data?.proposals)
      ? listed.data.proposals : [];
    const proposal = proposals.find(p => p.proposal_id === proposalId && p.target_node_id === workstation);
    if (!proposal || proposal.status !== 'locally_approved' || !ownerRef || proposal.target_owner_ref !== ownerRef
        || WorkstationBridgeExecutor.gate(proposal)) throw new Error('No approved owner proposal');
    const a = current();
    if (a.attemptId !== before.attemptId || !a.nodeId || a.executionTarget !== 'paired_node' || !a.telemetry
        || !a.verdict || !a.orphanedWorkspaceCleaned || (a.status !== 'completed' && a.status !== 'failed')
        || (a.status === 'completed') !== a.verdict.passed || !a.reviewedDiffDigest) throw new Error('No current verified result');
    const summary = buildPairedNodeBridgeResultSummary({
      ...a.telemetry, nodeId: a.nodeId, attemptId: a.attemptId, verifierPassed: a.verdict.passed,
      summary: `review=${a.reviewedDiffDigest} output=${a.verdict.outputDigest} queue=${a.telemetry.queueDelayMs}ms`,
    });
    const response = await client.completeProposalLocally(workstation, proposalId, {
      outcome: a.verdict.passed ? 'completed' : 'failed', result: summary,
    });
    if (response.status !== 200) throw new Error('Bridge did not confirm result delivery');
  }

  private async execute(p: BridgeExecutorProposal): Promise<void> {
    const refusal = WorkstationBridgeExecutor.gate(p);
    this.tracked.set(p.proposal_id, { state: 'started', at: new Date().toISOString() });
    this.save();
    let outcome: 'completed' | 'failed';
    let result: string;
    if (refusal) {
      outcome = 'failed';
      result = `Refused to run on this workstation: ${refusal}.`;
      this.log('warn', `proposal ${p.proposal_id} refused: ${refusal}`);
    } else {
      this.log('info', `running approved proposal ${p.proposal_id} "${p.title.slice(0, 60)}"`);
      let run: BridgeRunOutcome;
      try {
        run = await this.opts.run(bridgeProposalPrompt(p), p);
      } catch (err) {
        run = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (run.ok && run.text.trim()) {
        outcome = 'completed';
        result = run.text;
      } else {
        outcome = 'failed';
        result = run.ok ? 'The local runtime finished without a result.' : `Local run failed: ${run.error}`;
      }
    }
    const safe = capUtf8(redactSensitiveText(result).text, BRIDGE_EXECUTOR_RESULT_MAX);
    this.tracked.set(p.proposal_id, { state: 'started', at: new Date().toISOString(), pending: { outcome, result: safe } });
    this.save();
    await this.report(p, outcome, safe);
  }

  private async report(p: BridgeExecutorProposal, outcome: 'completed' | 'failed', result: string): Promise<void> {
    let res: { status: number; data: any };
    try {
      res = await this.opts.client.completeProposalLocally(this.opts.nodeId, p.proposal_id, { outcome, result });
    } catch (err) {
      this.log('warn', `reporting ${p.proposal_id} failed (will retry): ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (res.status === 400 && res.data?.code === 'SECRET_MATERIAL_FORBIDDEN') {
      // The lobby's zero-secret scan is stricter than local redaction: withhold the text.
      res = await this.opts.client
        .completeProposalLocally(this.opts.nodeId, p.proposal_id, {
          outcome,
          result: 'Result withheld: it contained secret-shaped content that may not leave this workstation.',
        })
        .catch(() => ({ status: 0, data: {} }));
    }
    if (res.status === 404) {
      // The lobby no longer knows this proposal (e.g. it restarted): nothing left to deliver.
      this.tracked.set(p.proposal_id, { state: 'reported', at: new Date().toISOString() });
      this.save();
      this.log('warn', `proposal ${p.proposal_id} is no longer known to the lobby; outcome dropped.`);
      return;
    }
    if (res.status === 200 || res.status === 409) {
      this.tracked.set(p.proposal_id, { state: 'reported', at: new Date().toISOString() });
      this.save();
      this.log('info', `proposal ${p.proposal_id} reported as ${outcome}${res.status === 409 ? ' (already reported)' : ''}`);
      return;
    }
    this.log('warn', `the lobby refused the outcome for ${p.proposal_id} (HTTP ${res.status} ${res.data?.code ?? ''}); will retry.`);
  }
}

/**
 * Formats a secret-redacted, bounded Hosted Relay summary for a Phase 51 paired-node offload run.
 */
export function buildPairedNodeBridgeResultSummary(input: {
  nodeId: string;
  attemptId: string;
  verifierPassed: boolean;
  cacheHit: boolean;
  totalWallMs: number;
  snapshotTransferMs: number;
  executionMs: number;
  teardownMs: number;
  summary: string;
}): string {
  const raw = [
    `[paired-node:${input.nodeId}] attempt=${input.attemptId} verdict=${input.verifierPassed ? 'PASS' : 'FAIL'}`,
    `turnaround=${input.totalWallMs}ms (transfer=${input.snapshotTransferMs}ms, cache=${input.cacheHit ? 'warm' : 'cold'}, exec=${input.executionMs}ms, teardown=${input.teardownMs}ms)`,
    input.summary,
  ].join('\n');
  return capUtf8(redactSensitiveText(raw).text, BRIDGE_EXECUTOR_RESULT_MAX);
}
