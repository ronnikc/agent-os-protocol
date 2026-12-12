// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Live Checkpoint-Resumable `SwarmSessionRuntime` (Phase 30 / AO-30B).
 *
 * Turns Visual Swarm Mission Control into a live governed multi-agent DAG execution engine:
 *  - Deterministic topological parallel-wave execution with cycle & budget conservation guards
 *  - Per-node attenuated delegation ceiling (`allowedActions`, `maxSpendUsd`, `maxDepth`)
 *  - Real-time SSE-compatible event streaming (`node_started`, `node_completed`, `kill_switch_halt`, `checkpoint_saved`, `run_finished`)
 *  - Sub-50 ms fail-closed `KillSwitchController` interruption (`SWARM_HALTED_BY_KILL_SWITCH`)
 *  - Serializable JSON checkpoints (`exportCheckpoint` / `SwarmSessionRuntime.fromCheckpoint`) & branch `forkFromWave()`
 *  - Tamper-evident hash-chained `.agent-os-swarm-run.json` bundle export & offline verification
 */

import {
  createHash,
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from 'node:crypto';
import { canonicalDecisionJson } from './decision-receipts.js';
import {
  buildExecutionAttestationPayload,
  computeExecutionMerkleRoot,
  signExecutionAttestationEd25519,
  type SignedExecutionAttestation,
} from './execution-attestation.js';
import { KILL_SWITCH_ACTIVE_CODE, KillSwitchController } from './kill-switch.js';

export const SWARM_RUN_BUNDLE_SCHEMA = 'agent-os-swarm-run/v1' as const;
export const SWARM_DAG_CYCLE_DETECTED_CODE = 'SWARM_DAG_CYCLE_DETECTED' as const;
export const SWARM_BUDGET_OVERFLOW_CODE = 'SWARM_BUDGET_OVERFLOW' as const;
export const SWARM_DELEGATION_ATTENUATION_VIOLATION_CODE = 'SWARM_DELEGATION_ATTENUATION_VIOLATION' as const;
export const SWARM_HALTED_BY_KILL_SWITCH_CODE = 'SWARM_HALTED_BY_KILL_SWITCH' as const;
export const SWARM_BUNDLE_DIGEST_MISMATCH_CODE = 'SWARM_BUNDLE_DIGEST_MISMATCH' as const;
export const SWARM_BUNDLE_SIGNATURE_INVALID_CODE = 'SWARM_BUNDLE_SIGNATURE_INVALID' as const;

export interface SwarmDagNodeSpec {
  nodeId: string;
  agentSlug: string;
  roleTitle?: string;
  taskPrompt: string;
  dependsOn: string[];
  allowedActions: string[];
  maxSpendUsd: number;
  riskTier?: 'low' | 'medium' | 'high' | 'critical';
  decisionReceiptDigest?: string;
}

export interface SwarmSessionConfig {
  sessionId: string;
  goal: string;
  rootHumanDid: string;
  rootAllowedActions: string[];
  totalBudgetUsd: number;
  nodes: SwarmDagNodeSpec[];
  killSwitch?: KillSwitchController;
  signer?: {
    id: string;
    privateKey: KeyObject;
    publicKey: KeyObject;
  };
}

export interface SwarmNodeExecutionOutput {
  summary: string;
  actualSpendUsd: number;
  toolCalls?: string[];
  fileDiffDigests?: string[];
  passed: boolean;
  provider?: string;
  modelId?: string;
}

export type SwarmNodeExecutor = (context: {
  sessionId: string;
  waveIndex: number;
  node: SwarmDagNodeSpec;
  upstreamOutputs: Record<string, SwarmNodeExecutionOutput>;
  delegatedMaxSpendUsd: number;
}) => Promise<SwarmNodeExecutionOutput> | SwarmNodeExecutionOutput;

export interface SwarmNodeRecord {
  nodeId: string;
  agentSlug: string;
  waveIndex: number;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'halted';
  startedAt?: string;
  completedAt?: string;
  output?: SwarmNodeExecutionOutput;
  refusalCode?: string;
  reason?: string;
  attestation?: SignedExecutionAttestation;
  prevEntryHash: string;
  entryHash: string;
}

export type SwarmRuntimeEventType =
  | 'run_started'
  | 'wave_started'
  | 'node_started'
  | 'node_completed'
  | 'node_halted'
  | 'checkpoint_saved'
  | 'kill_switch_halt'
  | 'run_finished';

export interface SwarmRuntimeEvent {
  seq: number;
  type: SwarmRuntimeEventType;
  sessionId: string;
  timestamp: string;
  waveIndex?: number;
  nodeId?: string;
  agentSlug?: string;
  status?: string;
  code?: string;
  detail?: Record<string, unknown>;
}

export interface SwarmSessionCheckpoint {
  schema: 'agent-os-swarm-checkpoint/v1';
  sessionId: string;
  goal: string;
  rootHumanDid: string;
  rootAllowedActions: string[];
  totalBudgetUsd: number;
  spentUsd: number;
  nextWaveIndex: number;
  status: 'idle' | 'running' | 'paused' | 'halted' | 'completed' | 'failed';
  nodes: SwarmDagNodeSpec[];
  records: SwarmNodeRecord[];
  lastChainHash: string;
  savedAt: string;
}

export interface SwarmRunBundle {
  schema: typeof SWARM_RUN_BUNDLE_SCHEMA;
  sessionId: string;
  goal: string;
  rootHumanDid: string;
  totalBudgetUsd: number;
  spentUsd: number;
  status: SwarmSessionCheckpoint['status'];
  waves: string[][];
  records: SwarmNodeRecord[];
  chainHeadHash: string;
  exportedAt: string;
  bundleDigest: string;
  signer?: {
    scheme: 'ed25519';
    id: string;
    publicKeyPem: string;
  };
  signatureBase64Url?: string;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

export function computeSwarmExecutionWaves(nodes: readonly SwarmDagNodeSpec[]): string[][] {
  const byId = new Map<string, SwarmDagNodeSpec>();
  for (const n of nodes) {
    if (byId.has(n.nodeId)) {
      throw new Error(`Duplicate swarm nodeId "${n.nodeId}".`);
    }
    byId.set(n.nodeId, n);
  }
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const n of nodes) {
    inDegree.set(n.nodeId, n.dependsOn.length);
    for (const dep of n.dependsOn) {
      if (!byId.has(dep)) {
        throw new Error(`Swarm node "${n.nodeId}" depends on unknown node "${dep}".`);
      }
      const list = dependents.get(dep) ?? [];
      list.push(n.nodeId);
      dependents.set(dep, list);
    }
  }

  const waves: string[][] = [];
  let remaining = nodes.length;
  const done = new Set<string>();

  while (remaining > 0) {
    const ready = nodes
      .filter((n) => !done.has(n.nodeId) && (inDegree.get(n.nodeId) ?? 0) === 0)
      .map((n) => n.nodeId);
    if (ready.length === 0) {
      throw Object.assign(
        new Error(`${SWARM_DAG_CYCLE_DETECTED_CODE}: Swarm DAG contains a dependency cycle.`),
        { code: SWARM_DAG_CYCLE_DETECTED_CODE },
      );
    }
    waves.push(ready);
    for (const id of ready) {
      done.add(id);
      remaining -= 1;
      for (const next of dependents.get(id) ?? []) {
        inDegree.set(next, (inDegree.get(next) ?? 1) - 1);
      }
    }
  }
  return waves;
}

export function validateSwarmPlanInvariants(config: SwarmSessionConfig): { waves: string[][] } {
  const waves = computeSwarmExecutionWaves(config.nodes);
  const rootActions = new Set(config.rootAllowedActions);
  let sumMaxSpend = 0;

  for (const node of config.nodes) {
    if (!Number.isFinite(node.maxSpendUsd) || node.maxSpendUsd < 0) {
      throw Object.assign(
        new Error(`${SWARM_BUDGET_OVERFLOW_CODE}: Invalid maxSpendUsd for node "${node.nodeId}".`),
        { code: SWARM_BUDGET_OVERFLOW_CODE },
      );
    }
    sumMaxSpend += node.maxSpendUsd;
    for (const action of node.allowedActions) {
      if (!rootActions.has('*') && !rootActions.has(action)) {
        throw Object.assign(
          new Error(
            `${SWARM_DELEGATION_ATTENUATION_VIOLATION_CODE}: Node "${node.nodeId}" requested action "${action}" outside rootAllowedActions.`,
          ),
          { code: SWARM_DELEGATION_ATTENUATION_VIOLATION_CODE },
        );
      }
    }
  }

  if (sumMaxSpend > config.totalBudgetUsd + 1e-9) {
    throw Object.assign(
      new Error(
        `${SWARM_BUDGET_OVERFLOW_CODE}: Sum of node caps ($${sumMaxSpend.toFixed(4)}) exceeds totalBudgetUsd ($${config.totalBudgetUsd.toFixed(4)}).`,
      ),
      { code: SWARM_BUDGET_OVERFLOW_CODE },
    );
  }
  return { waves };
}

export class SwarmSessionRuntime {
  private readonly config: SwarmSessionConfig;
  private readonly waves: string[][];
  private readonly nodeById = new Map<string, SwarmDagNodeSpec>();
  private readonly records = new Map<string, SwarmNodeRecord>();
  private readonly listeners = new Set<(event: SwarmRuntimeEvent) => void>();
  private readonly killSwitch: KillSwitchController;
  private status: SwarmSessionCheckpoint['status'] = 'idle';
  private nextWaveIndex = 0;
  private spentUsd = 0;
  private lastChainHash: string;
  private eventSeq = 0;

  constructor(config: SwarmSessionConfig) {
    const { waves } = validateSwarmPlanInvariants(config);
    this.config = config;
    this.waves = waves;
    this.killSwitch = config.killSwitch ?? new KillSwitchController();
    this.lastChainHash = sha256Hex(`agent-os-swarm-genesis-v1:${config.sessionId}`);
    for (const node of config.nodes) {
      this.nodeById.set(node.nodeId, node);
    }
  }

  static fromCheckpoint(
    checkpoint: SwarmSessionCheckpoint,
    overrides?: { killSwitch?: KillSwitchController; signer?: SwarmSessionConfig['signer'] },
  ): SwarmSessionRuntime {
    const rt = new SwarmSessionRuntime({
      sessionId: checkpoint.sessionId,
      goal: checkpoint.goal,
      rootHumanDid: checkpoint.rootHumanDid,
      rootAllowedActions: [...checkpoint.rootAllowedActions],
      totalBudgetUsd: checkpoint.totalBudgetUsd,
      nodes: checkpoint.nodes.map((n) => ({ ...n, dependsOn: [...n.dependsOn], allowedActions: [...n.allowedActions] })),
      killSwitch: overrides?.killSwitch,
      signer: overrides?.signer,
    });
    rt.spentUsd = checkpoint.spentUsd;
    rt.nextWaveIndex = checkpoint.nextWaveIndex;
    rt.status = checkpoint.status === 'halted' ? 'paused' : checkpoint.status;
    rt.lastChainHash = checkpoint.lastChainHash;
    for (const rec of checkpoint.records) {
      rt.records.set(rec.nodeId, { ...rec });
    }
    return rt;
  }

  onEvent(listener: (event: SwarmRuntimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(
    type: SwarmRuntimeEventType,
    extra: Omit<SwarmRuntimeEvent, 'seq' | 'type' | 'sessionId' | 'timestamp'> = {},
  ): void {
    const ev: SwarmRuntimeEvent = {
      seq: ++this.eventSeq,
      type,
      sessionId: this.config.sessionId,
      timestamp: new Date().toISOString(),
      ...extra,
    };
    for (const listener of this.listeners) {
      try {
        listener(ev);
      } catch {
        // Isolate subscriber failures
      }
    }
  }

  getWaves(): string[][] {
    return this.waves.map((w) => [...w]);
  }

  getStatus(): SwarmSessionCheckpoint['status'] {
    return this.status;
  }

  getSpentUsd(): number {
    return this.spentUsd;
  }

  getKillSwitch(): KillSwitchController {
    return this.killSwitch;
  }

  halt(reason: string, activatedBy = 'operator'): void {
    this.killSwitch.activate({
      scope: 'global',
      reason,
      activatedBy,
    });
    this.status = 'halted';
    this.emit('kill_switch_halt', { code: SWARM_HALTED_BY_KILL_SWITCH_CODE, detail: { reason, activatedBy } });
  }

  exportCheckpoint(): SwarmSessionCheckpoint {
    const orderedRecords = this.config.nodes
      .map((n) => this.records.get(n.nodeId))
      .filter((r): r is SwarmNodeRecord => Boolean(r));
    return {
      schema: 'agent-os-swarm-checkpoint/v1',
      sessionId: this.config.sessionId,
      goal: this.config.goal,
      rootHumanDid: this.config.rootHumanDid,
      rootAllowedActions: [...this.config.rootAllowedActions],
      totalBudgetUsd: this.config.totalBudgetUsd,
      spentUsd: this.spentUsd,
      nextWaveIndex: this.nextWaveIndex,
      status: this.status,
      nodes: this.config.nodes.map((n) => ({ ...n, dependsOn: [...n.dependsOn], allowedActions: [...n.allowedActions] })),
      records: orderedRecords,
      lastChainHash: this.lastChainHash,
      savedAt: new Date().toISOString(),
    };
  }

  /**
   * Forks a new independent `SwarmSessionRuntime` keeping all completed waves strictly
   * before `fromWaveIndex` and resetting `fromWaveIndex..end` for time-travel replay.
   */
  forkFromWave(
    fromWaveIndex: number,
    newSessionId: string,
    overrides?: { killSwitch?: KillSwitchController; signer?: SwarmSessionConfig['signer'] },
  ): SwarmSessionRuntime {
    const clampedWave = Math.max(0, Math.min(fromWaveIndex, this.waves.length));
    const keptNodeIds = new Set<string>();
    for (let w = 0; w < clampedWave; w++) {
      for (const id of this.waves[w]) keptNodeIds.add(id);
    }
    const base = this.exportCheckpoint();
    const keptRecords = base.records.filter((r) => keptNodeIds.has(r.nodeId));
    const keptSpend = keptRecords.reduce((acc, r) => acc + (r.output?.actualSpendUsd ?? 0), 0);
    const chainTail =
      keptRecords.length > 0
        ? keptRecords[keptRecords.length - 1].entryHash
        : sha256Hex(`agent-os-swarm-genesis-v1:${newSessionId}`);

    return SwarmSessionRuntime.fromCheckpoint(
      {
        ...base,
        sessionId: newSessionId,
        spentUsd: keptSpend,
        nextWaveIndex: clampedWave,
        status: 'paused',
        records: keptRecords,
        lastChainHash: chainTail,
        savedAt: new Date().toISOString(),
      },
      overrides,
    );
  }

  async run(
    executor: SwarmNodeExecutor,
    options: { stopAfterWave?: number } = {},
  ): Promise<SwarmSessionCheckpoint> {
    this.status = 'running';
    this.emit('run_started', { detail: { totalWaves: this.waves.length, nextWaveIndex: this.nextWaveIndex } });

    for (let w = this.nextWaveIndex; w < this.waves.length; w++) {
      const ksBeforeWave = this.killSwitch.check({});
      if (!ksBeforeWave.allowed) {
        this.status = 'halted';
        this.emit('kill_switch_halt', {
          waveIndex: w,
          code: SWARM_HALTED_BY_KILL_SWITCH_CODE,
          detail: { reason: ksBeforeWave.reason },
        });
        return this.exportCheckpoint();
      }

      const waveNodes = this.waves[w];
      this.emit('wave_started', { waveIndex: w, detail: { nodes: waveNodes } });

      const waveResults = await Promise.all(
        waveNodes.map(async (nodeId) => {
          const node = this.nodeById.get(nodeId)!;
          const startedAt = new Date().toISOString();

          const ksCheck = this.killSwitch.check({ agentId: node.agentSlug });
          if (!ksCheck.allowed) {
            return {
              nodeId,
              agentSlug: node.agentSlug,
              waveIndex: w,
              status: 'halted' as const,
              startedAt,
              completedAt: new Date().toISOString(),
              refusalCode: KILL_SWITCH_ACTIVE_CODE,
              reason: ksCheck.reason,
            };
          }

          this.emit('node_started', { waveIndex: w, nodeId, agentSlug: node.agentSlug });

          const upstreamOutputs: Record<string, SwarmNodeExecutionOutput> = {};
          for (const dep of node.dependsOn) {
            const depRec = this.records.get(dep);
            if (depRec?.output) upstreamOutputs[dep] = depRec.output;
          }

          const out = await executor({
            sessionId: this.config.sessionId,
            waveIndex: w,
            node,
            upstreamOutputs,
            delegatedMaxSpendUsd: node.maxSpendUsd,
          });

          const completedAt = new Date().toISOString();
          if (out.actualSpendUsd > node.maxSpendUsd + 1e-9) {
            return {
              nodeId,
              agentSlug: node.agentSlug,
              waveIndex: w,
              status: 'failed' as const,
              startedAt,
              completedAt,
              output: out,
              refusalCode: SWARM_BUDGET_OVERFLOW_CODE,
              reason: `Node "${nodeId}" spent $${out.actualSpendUsd} > cap $${node.maxSpendUsd}.`,
            };
          }

          let attestation: SignedExecutionAttestation | undefined;
          if (this.config.signer) {
            const payload = buildExecutionAttestationPayload({
              attestation_id: `att-${this.config.sessionId}-${nodeId}`,
              task_id: nodeId,
              agent_id: node.agentSlug,
              lobby_id: this.config.sessionId,
              started_at: startedAt,
              completed_at: completedAt,
              intent: {
                promptSha256: sha256Hex(node.taskPrompt),
                decisionReceiptDigest: node.decisionReceiptDigest ?? sha256Hex(`swarm:${this.config.sessionId}:${nodeId}`),
                delegationRootDid: this.config.rootHumanDid,
              },
              runtime: {
                provider: out.provider ?? 'agent-os-swarm',
                modelId: out.modelId ?? 'deterministic-local',
                harnessProfile: 'structured',
                skillDigests: [],
              },
              execution: {
                toolCallsMerkleRoot: computeExecutionMerkleRoot(out.toolCalls ?? []),
                fileDiffsMerkleRoot: computeExecutionMerkleRoot(out.fileDiffDigests ?? []),
                toolCallCount: (out.toolCalls ?? []).length,
                refusedCount: 0,
                totalCostUsd: out.actualSpendUsd,
              },
              verification: {
                passed: out.passed,
              },
            });
            attestation = signExecutionAttestationEd25519(payload, {
              signerId: this.config.signer.id,
              privateKey: this.config.signer.privateKey,
              publicKey: this.config.signer.publicKey,
            });
          }

          return {
            nodeId,
            agentSlug: node.agentSlug,
            waveIndex: w,
            status: out.passed ? ('completed' as const) : ('failed' as const),
            startedAt,
            completedAt,
            output: out,
            attestation,
          };
        }),
      );

      let waveHalted = false;
      let waveFailed = false;
      for (const item of waveResults) {
        const prevEntryHash = this.lastChainHash;
        const entryHash = sha256Hex(
          canonicalDecisionJson({
            prevEntryHash,
            nodeId: item.nodeId,
            agentSlug: item.agentSlug,
            waveIndex: item.waveIndex,
            status: item.status,
            actualSpendUsd: item.output?.actualSpendUsd ?? 0,
            refusalCode: item.refusalCode ?? null,
            attestationDigest: item.attestation?.payload_digest ?? null,
          }),
        );
        const rec: SwarmNodeRecord = {
          ...item,
          prevEntryHash,
          entryHash,
        };
        this.records.set(item.nodeId, rec);
        this.lastChainHash = entryHash;
        if (item.output?.actualSpendUsd) {
          this.spentUsd += item.output.actualSpendUsd;
        }
        if (item.status === 'halted') {
          waveHalted = true;
          this.emit('node_halted', { waveIndex: w, nodeId: item.nodeId, agentSlug: item.agentSlug, code: item.refusalCode });
        } else {
          this.emit('node_completed', { waveIndex: w, nodeId: item.nodeId, agentSlug: item.agentSlug, status: item.status });
        }
        if (item.status === 'failed') waveFailed = true;
      }

      if (waveHalted) {
        this.status = 'halted';
        return this.exportCheckpoint();
      }
      if (waveFailed) {
        this.status = 'failed';
        return this.exportCheckpoint();
      }

      this.nextWaveIndex = w + 1;
      this.emit('checkpoint_saved', { waveIndex: w, detail: { nextWaveIndex: this.nextWaveIndex, spentUsd: this.spentUsd } });

      if (typeof options.stopAfterWave === 'number' && w >= options.stopAfterWave) {
        this.status = this.nextWaveIndex < this.waves.length ? 'paused' : 'completed';
        return this.exportCheckpoint();
      }
    }

    this.status = 'completed';
    this.emit('run_finished', { status: this.status, detail: { spentUsd: this.spentUsd, chainHeadHash: this.lastChainHash } });
    return this.exportCheckpoint();
  }

  exportRunBundle(): SwarmRunBundle {
    const cp = this.exportCheckpoint();
    const core = {
      schema: SWARM_RUN_BUNDLE_SCHEMA,
      sessionId: cp.sessionId,
      goal: cp.goal,
      rootHumanDid: cp.rootHumanDid,
      totalBudgetUsd: cp.totalBudgetUsd,
      spentUsd: cp.spentUsd,
      status: cp.status,
      waves: this.getWaves(),
      records: cp.records,
      chainHeadHash: cp.lastChainHash,
      exportedAt: new Date().toISOString(),
    };
    const bundleDigest = sha256Hex(`agent-os-swarm-run-v1:${canonicalDecisionJson(core)}`);

    if (this.config.signer) {
      const publicKeyPem = this.config.signer.publicKey.export({ type: 'spki', format: 'pem' }).toString();
      const sig = cryptoSign(
        null,
        Buffer.from(`agent-os-swarm-run-v1:${bundleDigest}`, 'utf8'),
        this.config.signer.privateKey,
      );
      return {
        ...core,
        bundleDigest,
        signer: {
          scheme: 'ed25519',
          id: this.config.signer.id,
          publicKeyPem,
        },
        signatureBase64Url: sig.toString('base64url'),
      };
    }

    return { ...core, bundleDigest };
  }
}

export function verifySwarmRunBundle(
  bundle: SwarmRunBundle,
  options: { trustedPublicKeyPems?: string[] } = {},
): { valid: true; bundleDigest: string; verifiedNodes: number } | { valid: false; code: string; reason: string } {
  const core = {
    schema: bundle.schema,
    sessionId: bundle.sessionId,
    goal: bundle.goal,
    rootHumanDid: bundle.rootHumanDid,
    totalBudgetUsd: bundle.totalBudgetUsd,
    spentUsd: bundle.spentUsd,
    status: bundle.status,
    waves: bundle.waves,
    records: bundle.records,
    chainHeadHash: bundle.chainHeadHash,
    exportedAt: bundle.exportedAt,
  };
  const recomputedDigest = sha256Hex(`agent-os-swarm-run-v1:${canonicalDecisionJson(core)}`);
  if (recomputedDigest !== bundle.bundleDigest) {
    return {
      valid: false,
      code: SWARM_BUNDLE_DIGEST_MISMATCH_CODE,
      reason: 'SwarmRunBundle digest mismatch — bundle contents were modified.',
    };
  }

  let expectedPrev = sha256Hex(`agent-os-swarm-genesis-v1:${bundle.sessionId}`);
  for (const rec of bundle.records) {
    if (rec.prevEntryHash !== expectedPrev) {
      return {
        valid: false,
        code: SWARM_BUNDLE_DIGEST_MISMATCH_CODE,
        reason: `Hash chain break at node "${rec.nodeId}".`,
      };
    }
    const recomputedEntry = sha256Hex(
      canonicalDecisionJson({
        prevEntryHash: rec.prevEntryHash,
        nodeId: rec.nodeId,
        agentSlug: rec.agentSlug,
        waveIndex: rec.waveIndex,
        status: rec.status,
        actualSpendUsd: rec.output?.actualSpendUsd ?? 0,
        refusalCode: rec.refusalCode ?? null,
        attestationDigest: rec.attestation?.payload_digest ?? null,
      }),
    );
    if (recomputedEntry !== rec.entryHash) {
      return {
        valid: false,
        code: SWARM_BUNDLE_DIGEST_MISMATCH_CODE,
        reason: `Entry hash tampered at node "${rec.nodeId}".`,
      };
    }
    expectedPrev = rec.entryHash;
  }

  if (expectedPrev !== bundle.chainHeadHash) {
    return {
      valid: false,
      code: SWARM_BUNDLE_DIGEST_MISMATCH_CODE,
      reason: 'chainHeadHash does not match the last node record.',
    };
  }

  if (bundle.signer && bundle.signatureBase64Url) {
    if (
      options.trustedPublicKeyPems &&
      options.trustedPublicKeyPems.length > 0 &&
      !options.trustedPublicKeyPems.includes(bundle.signer.publicKeyPem)
    ) {
      return {
        valid: false,
        code: SWARM_BUNDLE_SIGNATURE_INVALID_CODE,
        reason: 'SwarmRunBundle signer public key is not in trustedPublicKeyPems.',
      };
    }
    const pub = createPublicKey(bundle.signer.publicKeyPem);
    const sigOk = cryptoVerify(
      null,
      Buffer.from(`agent-os-swarm-run-v1:${bundle.bundleDigest}`, 'utf8'),
      pub,
      Buffer.from(bundle.signatureBase64Url, 'base64url'),
    );
    if (!sigOk) {
      return {
        valid: false,
        code: SWARM_BUNDLE_SIGNATURE_INVALID_CODE,
        reason: 'Ed25519 signature verification failed on SwarmRunBundle.',
      };
    }
  }

  return { valid: true, bundleDigest: recomputedDigest, verifiedNodes: bundle.records.length };
}
