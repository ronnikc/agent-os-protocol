#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 59 / Sprint 59.0.2 (`V9-17`, `E59-03`) Verification Suite — Declarative Swarm Protocols,
 * Verified Consensus & Desktop/Hosted Routes:
 * 1. Bounded data-only YAML parser (`swarm-protocol/v1`) accepts all 4 topologies and fails closed
 *    on unknown fields, duplicate keys, anchors (`&`), aliases (`*`), merge keys (`<<:`), custom
 *    tags (`!!js/function`), multi-document streams, unsupported version, and oversized input.
 * 2. All 4 real protocol runners (`hierarchical`, `peer_to_peer`, `adversarial_debate`,
 *    `self_organizing`) run over real `SwarmMessageBus` + `SwarmProtocolEngine` + Ed25519 keys,
 *    proving bus delivery messages NEVER count as votes (`busMessagesNeverCountAsVotes: true`).
 * 3. Cryptographic vote security & consensus edge cases:
 *    - forged signature / wrong key (`403 FORGED_VOTE_REJECTED`),
 *    - self-vote on own authored option (`403 SELF_VOTE_FORBIDDEN`),
 *    - alias voting by 2 agents under 1 principal (`403 ALIAS_VOTE_FORBIDDEN`),
 *    - cross-round replay (`409 VOTE_ROUND_REPLAY`),
 *    - stale evidence revision (`409 VOTE_STALE_EVIDENCE`),
 *    - conflicted judge (`403 JUDGE_CONFLICT_FORBIDDEN`),
 *    - missing quorum (`unresolved_no_quorum`), tie (`unresolved_tie` & `independent_judge_tiebreak`),
 *      timeout (`unresolved_timeout`), and preserved explicit `dissent[]`.
 * 4. Topology switch (`switchProtocol`) preserves exact spent budgets (`spentBudgetPreserved: true`)
 *    and blocks permission/spend expansion (`403 PERMISSION_EXPANSION_FORBIDDEN`); engine restart
 *    authenticates persisted state and prevents replay.
 * 5. Zero-key deterministic 3-protocol identical-input comparison (`scripted_offline_fixture`, `$0`).
 * 6. Real Desktop HTTP routes (`/api/workbench/phase59/*`) with paired operator auth & `Cache-Control: private, no-store`.
 * 7. Real Hosted HTTP routes (`/api/v1/agent-lobby/lobbies/:id/swarm-protocols/*`) across BOTH
 *    native SQLite WAL v3 AND upgraded SQLite WAL v4 with live 6-role RBAC + revocation.
 */

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  SwarmProtocolEngine,
  SwarmProtocolError,
  buildCanonicalProtocolYaml,
  generatePrincipalKeyPair,
  parseSwarmProtocolYaml,
  runThreeProtocolComparison,
  signProtocolVote,
  upgradeHostedSqliteToV8,
  type LobbySession,
  type SwarmProtocolKind,
} from '../../packages/protocol-core/src/index.js';
import { SqliteLobbyStore, startLobbyServer } from '../../packages/lobby-server/src/index.js';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import {
  OPERATOR_SESSION_HEADER_DISPLAY,
  OperatorAuthority,
} from './panel-routes/operator-auth.js';
import {
  DesktopPhase59SwarmProtocolRuntime,
  handleDesktopPhase59SwarmProtocolRoutes,
} from './panel-routes/phase59-swarm-protocols-routes.js';
import type { PanelRouteContext } from './panel-routes/types.js';

let passed = 0;
let failed = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err instanceof Error ? err.stack || err.message : String(err)}`);
    failed++;
  }
}

function expectProtoError(fn: () => unknown, code: string, status: number): SwarmProtocolError {
  try {
    fn();
    assert.fail(`Expected SwarmProtocolError(${code}, ${status}) but succeeded`);
  } catch (err) {
    assert(err instanceof SwarmProtocolError, `Expected SwarmProtocolError, got ${String(err)}`);
    assert.equal(err.code, code, `Expected ${code}, got ${err.code}: ${err.message}`);
    assert.equal(err.status, status, `Expected HTTP ${status}, got ${err.status}`);
    return err;
  }
}

async function reqJson(
  baseUrl: string,
  path: string,
  opts?: { method?: string; body?: unknown; extraHeaders?: Record<string, string> },
): Promise<{ status: number; json: any; headers: Headers }> {
  const method = opts?.method ?? (opts?.body !== undefined ? 'POST' : 'GET');
  const headers: Record<string, string> = { ...(opts?.extraHeaders ?? {}) };
  let body: string | undefined;
  if (opts?.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const res = await fetch(`${baseUrl}${path}`, { method, headers, body });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null, headers: res.headers };
}

async function main(): Promise<void> {
  console.log('=== Phase 59 / Sprint 59.0.2 — Declarative Swarm Protocols, Verified Consensus & Routes ===');
  const workRoot = mkdtempSync(join(tmpdir(), 'aos-p59-proto-'));
  const repoRoot = resolve(import.meta.dirname ?? __dirname, '../..');

  try {
    // 1. Bounded data-only YAML parser safety
    await check('1. Bounded data-only swarm-protocol/v1 YAML parser rejects unknown fields, duplicate keys, anchors, aliases, tags & oversize', () => {
      for (const proto of ['hierarchical', 'peer_to_peer', 'adversarial_debate', 'self_organizing'] as SwarmProtocolKind[]) {
        const spec = parseSwarmProtocolYaml(buildCanonicalProtocolYaml(proto));
        assert.equal(spec.schemaVersion, 'swarm-protocol/v1');
        assert.equal(spec.protocol, proto);
        assert.equal(spec.budgets.maxMeteredCostMicroUsd, 0);
      }

      const validYaml = buildCanonicalProtocolYaml('peer_to_peer');

      // Unknown field -> PROTOCOL_YAML_UNKNOWN_FIELD
      expectProtoError(
        () => parseSwarmProtocolYaml(`${validYaml}\nunexpectedField: sneaky\n`),
        'PROTOCOL_YAML_UNKNOWN_FIELD',
        400,
      );

      // Duplicate key -> PROTOCOL_YAML_DUPLICATE_KEY
      expectProtoError(
        () => parseSwarmProtocolYaml(`${validYaml}\nname: Duplicate Name\n`),
        'PROTOCOL_YAML_DUPLICATE_KEY',
        400,
      );

      // Anchor / Alias billion-laughs expansion -> PROTOCOL_YAML_EXPANSION_FORBIDDEN
      expectProtoError(
        () => parseSwarmProtocolYaml(`schemaVersion: &v swarm-protocol/v1\nname: *v\n`),
        'PROTOCOL_YAML_EXPANSION_FORBIDDEN',
        400,
      );

      // Merge key -> PROTOCOL_YAML_EXPANSION_FORBIDDEN
      expectProtoError(
        () => parseSwarmProtocolYaml(`${validYaml}\n<<: *base\n`),
        'PROTOCOL_YAML_EXPANSION_FORBIDDEN',
        400,
      );

      // Custom tag (!!js/function) -> PROTOCOL_YAML_UNSAFE_FEATURE
      expectProtoError(
        () => parseSwarmProtocolYaml(`schemaVersion: !!js/function "function(){}"\n`),
        'PROTOCOL_YAML_UNSAFE_FEATURE',
        400,
      );

      // Unsupported schema version -> PROTOCOL_UNSUPPORTED_VERSION
      expectProtoError(
        () => parseSwarmProtocolYaml(validYaml.replace('swarm-protocol/v1', 'swarm-protocol/v99')),
        'PROTOCOL_UNSUPPORTED_VERSION',
        400,
      );

      // Oversized YAML (> 64 KiB) -> 413 PROTOCOL_YAML_TOO_LARGE
      expectProtoError(
        () => parseSwarmProtocolYaml(`${validYaml}\n# ${'a'.repeat(70_000)}`),
        'PROTOCOL_YAML_TOO_LARGE',
        413,
      );
    });

    // 2. All 4 real runners + bus messages NEVER count as votes
    await check('2. All 4 real runners execute on SwarmMessageBus and bus log messages confer zero voting authority', () => {
      const engine = new SwarmProtocolEngine({
        storeDir: join(workRoot, 'engine-all4'),
        forbiddenCheckoutDirs: [repoRoot],
        journalHmacKey: randomBytes(32),
      });

      for (const proto of ['hierarchical', 'peer_to_peer', 'adversarial_debate', 'self_organizing'] as SwarmProtocolKind[]) {
        const yaml = buildCanonicalProtocolYaml(proto);
        const spec = parseSwarmProtocolYaml(yaml);
        const keys = new Map<string, ReturnType<typeof generatePrincipalKeyPair>>();
        const pubMap: Record<string, string> = {};
        for (const r of spec.roster) {
          if (!keys.has(r.principalId)) {
            const kp = generatePrincipalKeyPair(r.principalId);
            keys.set(r.principalId, kp);
            pubMap[r.principalId] = kp.publicKeyPem;
          }
        }
        const runId = `all4-${proto}`;
        engine.createRun({ runId, specOrYaml: yaml, trustedPublicKeysByPrincipal: pubMap });
        const ch = spec.channels[0]!;
        const sender = ch.writers[0]!;
        const rec = ch.readers.find((r) => r !== sender) ?? ch.readers[0]!;
        // Post a fake "VOTE:" message on the bus -> MUST NOT create any vote!
        engine.sendBusMessage(runId, {
          messageId: `fake-vote-msg-${proto}`,
          senderAgentId: sender,
          channelId: ch.channelId,
          recipientAgentIds: ch.kind === 'dm' ? [rec] : undefined,
          roundNumber: 1,
          content: `VOTE: ${spec.options[0]} (bus message must never count as vote)`,
        });
        const summary = engine.getRunSummary(runId);
        assert.equal(summary.rounds[0]!.votes.length, 0);
        assert.equal(summary.busMessagesNeverCountAsVotes, true);
        const earlyFinalize = engine.finalizeRound(runId);
        assert(
          earlyFinalize.outcome === 'unresolved_no_quorum' || earlyFinalize.outcome === 'unresolved_missing_judge',
          `Expected unresolved outcome without cryptographic votes, got ${earlyFinalize.outcome}`,
        );
        assert.equal(earlyFinalize.validDistinctVotes, 0);
      }
    });

    // 3. Vote forgery, self-vote, alias voting, cross-round replay, stale evidence, conflicted judge, tie, timeout, dissent
    await check('3. Vote attacks (forged, self-vote, alias, replay, stale evidence, conflicted judge) & explicit quorum/tie/timeout/dissent', () => {
      let fakeNow = 1_750_000_000_000;
      const engine = new SwarmProtocolEngine({
        storeDir: join(workRoot, 'engine-votes'),
        forbiddenCheckoutDirs: [repoRoot],
        journalHmacKey: randomBytes(32),
        nowMs: () => fakeNow,
      });

      const kpA = generatePrincipalKeyPair('principal-a');
      const kpB = generatePrincipalKeyPair('principal-b');
      const kpJudgeClean = generatePrincipalKeyPair('principal-judge-clean');
      const kpJudgeConflicted = generatePrincipalKeyPair('principal-judge-conflict');
      const kpAttacker = generatePrincipalKeyPair('principal-attacker');

      const yaml = `schemaVersion: swarm-protocol/v1
name: Debate Attack Matrix
protocol: adversarial_debate
executionMode: scripted_offline_fixture
question: "Approve canary rollout?"
evidenceRevision: rev-1
options:
  - approve_canary
  - hold_release
budgets:
  maxMessagesPerAgent: 5
  maxRunMessages: 20
  maxBytesPerMessage: 2048
  maxBytesPerAgent: 8192
  maxRunBytes: 32768
  maxFanOutPerMessage: 6
  maxRounds: 4
  maxQueueDepthPerRecipient: 12
  maxTotalQueueDepth: 32
  maxWallTimeMs: 10000
  maxConcurrentInferenceSlots: 2
  maxMeteredCostMicroUsd: 0
roster:
  - agentId: pro-1
    principalId: principal-a
    role: advocate_pro
  - agentId: pro-alias
    principalId: principal-a
    role: peer
  - agentId: con-1
    principalId: principal-b
    role: advocate_con
  - agentId: judge-conflict
    principalId: principal-judge-conflict
    role: judge
    conflictWithOptions: [approve_canary]
  - agentId: judge-clean
    principalId: principal-judge-clean
    role: judge
channels:
  - channelId: board-debate
    kind: board
    writers: [pro-1, con-1]
    readers: [pro-1, pro-alias, con-1, judge-conflict, judge-clean]
consensus:
  quorum: 3
  tieRule: independent_judge_tiebreak
  timeoutRule: unresolved_timeout
  judgeRequired: true
  forbidSelfVote: true
`;

      const run = engine.createRun({
        runId: 'debate-sec-01',
        specOrYaml: yaml,
        trustedPublicKeysByPrincipal: {
          'principal-a': kpA.publicKeyPem,
          'principal-b': kpB.publicKeyPem,
          'principal-judge-conflict': kpJudgeConflicted.publicKeyPem,
          'principal-judge-clean': kpJudgeClean.publicKeyPem,
        },
        optionAuthorsByOption: {
          approve_canary: ['pro-1'],
        },
      });
      const r1Digest = run.currentRoundTupleDigest;

      // 3a. Forged signature (signed by wrong key) -> 403 FORGED_VOTE_REJECTED
      const forged = signProtocolVote(
        {
          runId: 'debate-sec-01',
          roundNumber: 1,
          roundTupleDigest: r1Digest,
          voterAgentId: 'con-1',
          voterPrincipalId: 'principal-b',
          optionId: 'hold_release',
          evidenceRevision: 'rev-1',
          nonce: 'n-forged',
          rationale: 'forged',
        },
        kpAttacker.privateKeyPem,
      );
      expectProtoError(() => engine.submitAuthenticatedVote('debate-sec-01', forged), 'FORGED_VOTE_REJECTED', 403);

      // 3b. Self-vote (pro-1 authored approve_canary) -> 403 SELF_VOTE_FORBIDDEN
      const selfVote = signProtocolVote(
        {
          runId: 'debate-sec-01',
          roundNumber: 1,
          roundTupleDigest: r1Digest,
          voterAgentId: 'pro-1',
          voterPrincipalId: 'principal-a',
          optionId: 'approve_canary',
          evidenceRevision: 'rev-1',
          nonce: 'n-self',
          rationale: 'self vote',
        },
        kpA.privateKeyPem,
      );
      expectProtoError(() => engine.submitAuthenticatedVote('debate-sec-01', selfVote), 'SELF_VOTE_FORBIDDEN', 403);

      const byAlias = signProtocolVote({
        runId: 'debate-sec-01', roundNumber: 1, roundTupleDigest: r1Digest, voterAgentId: 'pro-alias',
        voterPrincipalId: 'principal-a', optionId: 'approve_canary', evidenceRevision: 'rev-1',
        nonce: 'alias-author', rationale: 'same principal as author',
      }, kpA.privateKeyPem);
      expectProtoError(() => engine.submitAuthenticatedVote('debate-sec-01', byAlias), 'SELF_VOTE_FORBIDDEN', 403);

      // 3c. Conflicted judge -> 403 JUDGE_CONFLICT_FORBIDDEN
      const conflictedVote = signProtocolVote(
        {
          runId: 'debate-sec-01',
          roundNumber: 1,
          roundTupleDigest: r1Digest,
          voterAgentId: 'judge-conflict',
          voterPrincipalId: 'principal-judge-conflict',
          optionId: 'approve_canary',
          evidenceRevision: 'rev-1',
          nonce: 'n-conflict',
          rationale: 'conflicted judge',
        },
        kpJudgeConflicted.privateKeyPem,
      );
      expectProtoError(() => engine.submitAuthenticatedVote('debate-sec-01', conflictedVote), 'JUDGE_CONFLICT_FORBIDDEN', 403);

      // 3d. Valid vote by pro-1 for hold_release + Alias vote by pro-alias (same principal-a!) -> 403 ALIAS_VOTE_FORBIDDEN
      const validProVote = signProtocolVote(
        {
          runId: 'debate-sec-01',
          roundNumber: 1,
          roundTupleDigest: r1Digest,
          voterAgentId: 'pro-1',
          voterPrincipalId: 'principal-a',
          optionId: 'hold_release',
          evidenceRevision: 'rev-1',
          nonce: 'n-pro-hold',
          rationale: 'conceded after evidence review',
        },
        kpA.privateKeyPem,
      );
      engine.submitAuthenticatedVote('debate-sec-01', validProVote);

      const aliasVote = signProtocolVote(
        {
          runId: 'debate-sec-01',
          roundNumber: 1,
          roundTupleDigest: r1Digest,
          voterAgentId: 'pro-alias',
          voterPrincipalId: 'principal-a',
          optionId: 'hold_release',
          evidenceRevision: 'rev-1',
          nonce: 'n-alias',
          rationale: 'second vote via alias',
        },
        kpA.privateKeyPem,
      );
      expectProtoError(() => engine.submitAuthenticatedVote('debate-sec-01', aliasVote), 'ALIAS_VOTE_FORBIDDEN', 403);

      // 3e. Advance to Round 2 with new evidenceRevision rev-2 -> Round 1 vote replay fails (409 VOTE_ROUND_REPLAY)
      //     and stale evidence revision fails (409 VOTE_STALE_EVIDENCE)
      const round2 = engine.advanceRound('debate-sec-01', { evidenceRevision: 'rev-2', optionAuthorsByOption: {} });
      expectProtoError(() => engine.submitAuthenticatedVote('debate-sec-01', validProVote), 'VOTE_ROUND_REPLAY', 409);

      const staleEvidenceVote = signProtocolVote(
        {
          runId: 'debate-sec-01',
          roundNumber: 2,
          roundTupleDigest: round2.roundTupleDigest,
          voterAgentId: 'con-1',
          voterPrincipalId: 'principal-b',
          optionId: 'hold_release',
          evidenceRevision: 'rev-1', // stale!
          nonce: 'n-stale',
          rationale: 'stale rev',
        },
        kpB.privateKeyPem,
      );
      expectProtoError(() => engine.submitAuthenticatedVote('debate-sec-01', staleEvidenceVote), 'VOTE_STALE_EVIDENCE', 409);

      // 3f. Round 2 tie broken cleanly by unconflicted independent judge (1-1 + judge -> 2-1, OR 2-way tie with judge tiebreak)
      //     Cast 2 votes (pro-1 -> approve_canary, con-1 -> hold_release) + clean judge -> approve_canary (quorum 3, dissent preserved)
      engine.submitAuthenticatedVote(
        'debate-sec-01',
        signProtocolVote(
          { runId: 'debate-sec-01', roundNumber: 2, roundTupleDigest: round2.roundTupleDigest, voterAgentId: 'pro-1', voterPrincipalId: 'principal-a', optionId: 'approve_canary', evidenceRevision: 'rev-2', nonce: 'n2-a', rationale: 'canary metrics green' },
          kpA.privateKeyPem,
        ),
      );
      engine.submitAuthenticatedVote(
        'debate-sec-01',
        signProtocolVote(
          { runId: 'debate-sec-01', roundNumber: 2, roundTupleDigest: round2.roundTupleDigest, voterAgentId: 'con-1', voterPrincipalId: 'principal-b', optionId: 'hold_release', evidenceRevision: 'rev-2', nonce: 'n2-b', rationale: 'prefer extra soak' },
          kpB.privateKeyPem,
        ),
      );
      engine.submitAuthenticatedVote(
        'debate-sec-01',
        signProtocolVote(
          { runId: 'debate-sec-01', roundNumber: 2, roundTupleDigest: round2.roundTupleDigest, voterAgentId: 'judge-clean', voterPrincipalId: 'principal-judge-clean', optionId: 'approve_canary', evidenceRevision: 'rev-2', nonce: 'n2-j', rationale: 'evidence supports canary' },
          kpJudgeClean.privateKeyPem,
        ),
      );
      const r2Result = engine.finalizeRound('debate-sec-01');
      assert.equal(r2Result.outcome, 'consensus_reached');
      assert.equal(r2Result.winnerOptionId, 'approve_canary');
      assert.equal(r2Result.dissent.length, 1);
      assert.equal(r2Result.dissent[0]!.voterAgentId, 'con-1');

      // 3g. Explicit unresolved_tie & unresolved_timeout checks on peer_to_peer run
      const kpP1 = generatePrincipalKeyPair('p1');
      const kpP2 = generatePrincipalKeyPair('p2');
      const tieYaml = `schemaVersion: swarm-protocol/v1
name: Tie And Timeout Test
protocol: peer_to_peer
executionMode: scripted_offline_fixture
question: "Pick option?"
evidenceRevision: rev-tie
options: [opt_x, opt_y]
budgets:
  maxMessagesPerAgent: 4
  maxRunMessages: 16
  maxBytesPerMessage: 1024
  maxBytesPerAgent: 4096
  maxRunBytes: 16384
  maxFanOutPerMessage: 4
  maxRounds: 4
  maxQueueDepthPerRecipient: 8
  maxTotalQueueDepth: 16
  maxWallTimeMs: 5000
  maxConcurrentInferenceSlots: 1
  maxMeteredCostMicroUsd: 0
roster:
  - agentId: p1
    principalId: p1
    role: peer
  - agentId: p2
    principalId: p2
    role: peer
channels:
  - channelId: board-p
    kind: board
    writers: [p1, p2]
    readers: [p1, p2]
consensus:
  quorum: 2
  tieRule: unresolved_tie
  timeoutRule: unresolved_timeout
  judgeRequired: false
`;
      const tieRun = engine.createRun({
        runId: 'tie-run-1',
        specOrYaml: tieYaml,
        trustedPublicKeysByPrincipal: { p1: kpP1.publicKeyPem, p2: kpP2.publicKeyPem },
      });
      engine.submitAuthenticatedVote(
        'tie-run-1',
        signProtocolVote(
          { runId: 'tie-run-1', roundNumber: 1, roundTupleDigest: tieRun.currentRoundTupleDigest, voterAgentId: 'p1', voterPrincipalId: 'p1', optionId: 'opt_x', evidenceRevision: 'rev-tie', nonce: 't1', rationale: 'x' },
          kpP1.privateKeyPem,
        ),
      );
      engine.submitAuthenticatedVote(
        'tie-run-1',
        signProtocolVote(
          { runId: 'tie-run-1', roundNumber: 1, roundTupleDigest: tieRun.currentRoundTupleDigest, voterAgentId: 'p2', voterPrincipalId: 'p2', optionId: 'opt_y', evidenceRevision: 'rev-tie', nonce: 't2', rationale: 'y' },
          kpP2.privateKeyPem,
        ),
      );
      const tieRes = engine.finalizeRound('tie-run-1');
      assert.equal(tieRes.outcome, 'unresolved_tie');
      assert.equal(tieRes.winnerOptionId, null);
      assert.equal(tieRes.dissent.length, 2);

      // Advance round + expire wall time -> unresolved_timeout
      engine.advanceRound('tie-run-1');
      fakeNow += 6_000;
      const timeoutRes = engine.finalizeRound('tie-run-1');
      assert.equal(timeoutRes.outcome, 'unresolved_timeout');
    });

    // 4. Topology switch preserves spent budget & refuses permission expansion + restart continuity
    await check('4. Topology switch preserves spent budgets, refuses permission/spend expansion (403) & survives engine restart', () => {
      const storeDir = join(workRoot, 'engine-switch');
      const hmacKey = randomBytes(32);
      const engine1 = new SwarmProtocolEngine({
        storeDir,
        forbiddenCheckoutDirs: [repoRoot],
        journalHmacKey: hmacKey,
      });
      const yaml = buildCanonicalProtocolYaml('hierarchical');
      const spec = parseSwarmProtocolYaml(yaml);
      const pubMap: Record<string, string> = {};
      for (const r of spec.roster) {
        pubMap[r.principalId] = generatePrincipalKeyPair(r.principalId).publicKeyPem;
      }
      engine1.createRun({ runId: 'switch-01', specOrYaml: yaml, trustedPublicKeysByPrincipal: pubMap });
      engine1.sendBusMessage('switch-01', { messageId: 'sw-1', senderAgentId: 'lead-arch', channelId: 'dm-lead-mgr', recipientAgentIds: ['mgr-reliability'], roundNumber: 1, content: 'msg 1' });
      engine1.sendBusMessage('switch-01', { messageId: 'sw-2', senderAgentId: 'mgr-reliability', channelId: 'board-specialists', roundNumber: 1, content: 'msg 2' });
      const before = engine1.getRunSummary('switch-01');
      assert.equal(before.busSnapshot.messageCount, 2);

      // Attempt to widen channel writers during topology switch -> 403 PERMISSION_EXPANSION_FORBIDDEN
      expectProtoError(
        () =>
          engine1.switchProtocol('switch-01', {
            toProtocol: 'peer_to_peer',
            proposedChannels: [
              { channelId: 'dm-lead-mgr', kind: 'dm', writers: ['lead-arch', 'mgr-reliability', 'spec-idempotency'], readers: ['lead-arch', 'mgr-reliability'] },
            ],
          }),
        'PERMISSION_EXPANSION_FORBIDDEN',
        403,
      );

      // Attempt to raise metered spend cap during switch -> 403 PERMISSION_EXPANSION_FORBIDDEN
      expectProtoError(
        () =>
          engine1.switchProtocol('switch-01', {
            toProtocol: 'peer_to_peer',
            proposedMaxCostMicroUsd: 500,
          }),
        'PERMISSION_EXPANSION_FORBIDDEN',
        403,
      );

      // Valid topology switch preserves exact spent messages & bytes
      const switched = engine1.switchProtocol('switch-01', { toProtocol: 'peer_to_peer' });
      assert.equal(switched.protocol, 'peer_to_peer');
      assert.equal(switched.busSnapshot.messageCount, 2);
      assert.equal(switched.busSnapshot.totalBytes, before.busSnapshot.totalBytes);
      assert.equal(switched.protocolSwitches.length, 1);
      assert.equal(switched.protocolSwitches[0]!.spentBudgetPreserved, true);
      assert.equal(switched.protocolSwitches[0]!.permissionsExpanded, false);

      // Restart engine from disk -> preserves protocol, round 2, and exact spent message count
      const engine2 = new SwarmProtocolEngine({
        storeDir,
        forbiddenCheckoutDirs: [repoRoot],
        journalHmacKey: hmacKey,
      });
      const reloaded = engine2.getRunSummary('switch-01');
      assert.equal(reloaded.protocol, 'peer_to_peer');
      assert.equal(reloaded.currentRoundNumber, 2);
      assert.equal(reloaded.busSnapshot.messageCount, 2);
    });

    // 5. Deterministic zero-key 3-protocol identical-input comparison
    const reviewRun = (name: string, timer = () => Date.now()) => {
      const storeDir = join(workRoot, name);
      const journalHmacKey = randomBytes(32);
      const engine = new SwarmProtocolEngine({ storeDir, journalHmacKey, nowMs: timer });
      const spec = parseSwarmProtocolYaml(buildCanonicalProtocolYaml('peer_to_peer'));
      const pairs = Object.fromEntries(spec.roster.map(r => [r.principalId, generatePrincipalKeyPair(r.principalId)]));
      const trustedPublicKeysByPrincipal = Object.fromEntries(Object.entries(pairs).map(([id, k]) => [id, k.publicKeyPem]));
      const args = { runId: name, specOrYaml: spec, trustedPublicKeysByPrincipal };
      const summary = engine.createRun(args);
      const vote = (i: number) => {
        const { agentId, principalId } = spec.roster[i]!;
        return signProtocolVote({ runId: name, roundNumber: 1, roundTupleDigest: summary.currentRoundTupleDigest,
          voterAgentId: agentId, voterPrincipalId: principalId, optionId: spec.options[0]!, evidenceRevision: spec.evidenceRevision,
          nonce: 'test-' + i, rationale: 'review' }, pairs[principalId]!.privateKeyPem);
      };
      return { engine, storeDir, journalHmacKey, spec, args, vote };
    };
    await check('Refused switches do not partially change the live channel ACL', () => {
      const id = 'atomic';
      const { engine, spec } = reviewRun(id);
      const before = engine.getBus(id).getSnapshot();
      const first = spec.channels[0]!;
      expectProtoError(() => engine.switchProtocol(id, { toProtocol: 'self_organizing', proposedChannels: [
        { ...first, readers: first.readers.slice(1) }, { ...first, channelId: 'unknown' },
      ] }), 'PERMISSION_EXPANSION_FORBIDDEN', 403);
      assert.deepEqual(engine.getBus(id).getSnapshot().channels, before.channels);
    });
    await check('Topology changes cannot regrant removed readers or reset the evidence revision', () => {
      const id = 'attenuation';
      const { engine, spec } = reviewRun(id);
      const first = spec.channels[0]!;
      engine.getBus(id).revokeRecipientFromChannel(first.channelId, first.readers[0]!);
      expectProtoError(() => engine.switchProtocol(id, { toProtocol: 'self_organizing', proposedChannels: [first] }),
        'PERMISSION_EXPANSION_FORBIDDEN', 403);
      engine.switchProtocol(id, { toProtocol: 'self_organizing', evidenceRevision: 'rev-new' });
      assert.equal(engine.advanceRound(id).tuple.evidenceRevision, 'rev-new');
    });
    await check('Expired votes and new rounds cannot extend the run deadline', () => {
      let now = 1000;
      const id = 'expiry';
      const { engine, spec, vote } = reviewRun(id, () => now);
      now += spec.budgets.maxWallTimeMs;
      assert.throws(() => engine.submitAuthenticatedVote(id, vote(0)), /TIMEOUT/);
      assert.equal(engine.finalizeRound(id).outcome, 'unresolved_timeout');
      assert.throws(() => engine.advanceRound(id), /TIMEOUT/);
    });
    await check('Independent voting identities require distinct keys', () => {
      const { engine, args, spec } = reviewRun('keys');
      const first = spec.roster[0]!, second = spec.roster[1]!;
      const keys = { ...args.trustedPublicKeysByPrincipal, [second.principalId]: args.trustedPublicKeysByPrincipal[first.principalId]! };
      expectProtoError(() => engine.createRun({ ...args, runId: 'duplicate-key', trustedPublicKeysByPrincipal: keys }), 'PROTOCOL_INVALID_SPEC', 400);
    });
    await check('Desktop operator configuration restores the bus and spent budget across restart', () => {
      const { args } = reviewRun('operator');
      const root = join(workRoot, 'persistent');
      const opts = { userDataDir: root, repoRoot, activeWorkspaceDir: repoRoot, storeDirOverride: join(workRoot, 'temporary') };
      const vars = ['AGENT_OS_SWARM_BUS_STORE_DIR', 'AGENT_OS_SWARM_BUS_KEYS_FILE'];
      const saved = vars.map(k => process.env[k]);
      try {
        process.env.AGENT_OS_SWARM_BUS_STORE_DIR = root;
        process.env.AGENT_OS_SWARM_BUS_KEYS_FILE = join(workRoot, 'operator.json');
        writeFileSync(process.env.AGENT_OS_SWARM_BUS_KEYS_FILE, JSON.stringify({ journalHmacKeyBase64: randomBytes(32).toString('base64'),
          trustedPublicKeysByPrincipal: args.trustedPublicKeysByPrincipal }), { mode: 0o600 });
        const first = new DesktopPhase59SwarmProtocolRuntime(opts);
        first.engine.createRun(args);
        first.engine.sendBusMessage(args.runId, { messageId: 'durable', roundNumber: 1, channelId: 'board-evidence', senderAgentId: 'peer-sre', content: 'persist' });
        const second = new DesktopPhase59SwarmProtocolRuntime(opts);
        assert.equal(second.engine.getRunSummary(args.runId).busSnapshot.messageCount, 1);
        delete process.env.AGENT_OS_SWARM_BUS_KEYS_FILE;
        assert.throws(() => new DesktopPhase59SwarmProtocolRuntime(opts));
      } finally {
        vars.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
      }
    });

    await check('No silent reset when a journal disappears. Stale runtimes cannot overwrite another round.', () => {
      const id = 'revision-guard';
      const { engine, storeDir, journalHmacKey } = reviewRun(id);
      const stale = new SwarmProtocolEngine({ storeDir, journalHmacKey });
      engine.advanceRound(id);
      expectProtoError(() => stale.advanceRound(id), 'PROTOCOL_STATE_TAMPERED', 409);
      rmSync(engine.getBus(id).journalPath);
      assert.throws(() => new SwarmProtocolEngine({ storeDir, journalHmacKey }), /BUS_LOG_TAMPERED/);
    });
    await check('A lower spending ceiling survives a switch and cannot release outstanding reservations', () => {
      const { engine, args } = reviewRun('budget');
      const id = 'limit';
      const spec = structuredClone(args.specOrYaml);
      spec.executionMode = 'live_model_run';
      spec.budgets.maxMeteredCostMicroUsd = 100;
      engine.createRun({ ...args, runId: id, specOrYaml: spec, spendAuthorizedBy: 'operator', allowPositiveMeteredSpend: true });
      const bus = engine.getBus(id);
      bus.beginMeteredInferenceCall({ agentId: 'peer-sre', callId: 'pending', estimatedCostMicroUsd: 20, roundNumber: 1, description: 'fixture only' });
      assert.throws(() => engine.switchProtocol(id, { toProtocol: 'self_organizing', proposedMaxCostMicroUsd: 10 }), /COST_BUDGET_EXCEEDED/);
      const summary = engine.switchProtocol(id, { toProtocol: 'self_organizing', proposedMaxCostMicroUsd: 30 });
      assert.equal(summary.busSnapshot.budgets.maxMeteredCostMicroUsd, 30);
      assert.equal(summary.busSnapshot.inFlightCostMicroUsd, 20);
      expectProtoError(() => engine.switchProtocol(id, { toProtocol: 'peer_to_peer', proposedMaxCostMicroUsd: 40 }),
        'PERMISSION_EXPANSION_FORBIDDEN', 403);
    });

    await check('Two-option comparisons preserve quoted questions, options and evidence', () => {
      const question = 'Which design handles "unavailable" responses?';
      const options = ['retry "once"', 'stop here'];
      const evidenceRevision = 'rev #2';
      const report = runThreeProtocolComparison({ storeDir: join(workRoot, 'binary'), question, options, evidenceRevision });
      assert.equal(report.results.length, 3);
      assert.ok(report.results.every(r => r.winnerOptionId === options[0] && r.dissent[0]?.optionId === options[1]));
      assert.equal(report.question, question);
      assert.equal(report.evidenceRevision, evidenceRevision);
    });
    await check('Validation catches invalid limits, reserved options and empty channels before run creation', () => {
      const yaml = buildCanonicalProtocolYaml('hierarchical');
      for (const invalid of [yaml.replace('maxRounds: 4', 'maxRounds: 0'),
        yaml.replace('adopt_regional_outbox_with_canary', 'abstain'), yaml.replace(/writers: .*/, 'writers: []')]) {
        expectProtoError(() => parseSwarmProtocolYaml(invalid), 'PROTOCOL_INVALID_SPEC', 400);
      }
    });

    await check('5. Zero-key 3-protocol identical-input comparison (scripted_offline_fixture, $0, chatter containment & dissent)', () => {
      const report = runThreeProtocolComparison({
        storeDir: join(workRoot, 'cmp-run'),
        forbiddenCheckoutDirs: [repoRoot],
      });
      assert.equal(report.executionMode, 'scripted_offline_fixture');
      assert.equal(report.costUsd, 0);
      assert.equal(report.busMessagesNeverCountAsVotes, true);
      assert.equal(report.results.length, 3);
      assert.deepEqual(
        report.results.map((r) => r.protocol),
        ['hierarchical', 'peer_to_peer', 'adversarial_debate'],
      );
      for (const entry of report.results) {
        assert.equal(entry.outcome, 'consensus_reached');
        assert.equal(entry.winnerOptionId, 'adopt_regional_outbox_with_canary');
        assert.equal(entry.spentCostMicroUsd, 0);
        assert(entry.dissentCount >= 1, `${entry.protocol} preserves explicit dissent`);
        assert(entry.messageCount >= 5);
      }
      const p2p = report.results.find((r) => r.protocol === 'peer_to_peer')!;
      assert(p2p.refusalCount >= 1, 'peer_to_peer runaway chatter halted by 429 budget cap');
    });

    // 6. Real Desktop HTTP routes (`/api/workbench/phase59/*`)
    await check('6. Real Desktop HTTP routes (/api/workbench/phase59/*): paired auth, YAML validation, comparison & run lifecycle', async () => {
      const deskRoot = join(workRoot, 'desktop-http');
      const operator = new OperatorAuthority();
      const { code } = operator.issuePairingCode();
      const opSecret = operator.pairWithCode(code)!;
      const runtime = new DesktopPhase59SwarmProtocolRuntime({
        userDataDir: join(deskRoot, 'ud'),
        repoRoot: join(deskRoot, 'repo'),
        activeWorkspaceDir: join(deskRoot, 'ws'),
        storeDirOverride: join(deskRoot, 'p59-state'),
      });
      const srv = createServer(async (req: IncomingMessage, res: ServerResponse) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const parseBody = async (r: IncomingMessage): Promise<Record<string, unknown>> => {
          const chunks: Buffer[] = [];
          for await (const c of r) chunks.push(Buffer.from(c));
          const raw = Buffer.concat(chunks).toString('utf8');
          return raw.trim() ? JSON.parse(raw) : {};
        };
        const sendJson = (resp: ServerResponse, data: unknown, status = 200) => {
          resp.statusCode = status;
          resp.setHeader('Content-Type', 'application/json');
          resp.end(JSON.stringify(data));
        };
        const ctx: PanelRouteContext = {
          req,
          res,
          url,
          path: url.pathname,
          method: req.method ?? 'GET',
          parseBody,
          sendJson,
          isAllowedLocalMutation: () => true,
          matchRoute: () => null,
          broadcastWs: () => undefined,
        };
        const handled = await handleDesktopPhase59SwarmProtocolRoutes(ctx, runtime, {
          userDataDir: join(deskRoot, 'ud'),
          repoRoot: join(deskRoot, 'repo'),
          getActiveWorkspaceDir: () => join(deskRoot, 'ws'),
          operator,
        });
        if (!handled) sendJson(res, { ok: false, error: 'not found' }, 404);
      });
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
      const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
      const opHeaders = { Origin: base, [OPERATOR_SESSION_HEADER_DISPLAY]: opSecret };
      const getHeaders = { [OPERATOR_SESSION_HEADER_DISPLAY]: opSecret, 'Sec-Fetch-Site': 'same-origin' };

      try {
        // Unpaired rejected (403)
        const unauth = await reqJson(base, '/api/workbench/phase59/status');
        assert.equal(unauth.status, 403);
        assert.equal(unauth.headers.get('cache-control'), 'private, no-store');

        // Paired status returns $0 Browse-Only summary with zero host paths
        const st = await reqJson(base, '/api/workbench/phase59/status', { extraHeaders: getHeaders });
        assert.equal(st.status, 200);
        assert.equal(st.json.defaultSpendMode, 'Browse only · $0');
        assert.equal(JSON.stringify(st.json).includes(deskRoot), false);

        // Validate YAML (valid 200 + invalid unknown field 400)
        const vOk = await reqJson(base, '/api/workbench/phase59/validate-yaml', {
          extraHeaders: opHeaders,
          body: { yaml: buildCanonicalProtocolYaml('adversarial_debate') },
        });
        assert.equal(vOk.status, 200);
        const vBad = await reqJson(base, '/api/workbench/phase59/validate-yaml', {
          extraHeaders: opHeaders,
          body: { yaml: `${buildCanonicalProtocolYaml('peer_to_peer')}\nextraBadKey: 1\n` },
        });
        assert.equal(vBad.status, 400);
        assert.equal(vBad.json.code, 'PROTOCOL_YAML_UNKNOWN_FIELD');

        const { args } = reviewRun('desktop-request');
        const liveSpec = { ...args.specOrYaml, executionMode: 'live_model_run' };
        const unpinned = await reqJson(base, '/api/workbench/phase59/runs', { extraHeaders: opHeaders,
          body: { runId: 'live-unpinned', spec: liveSpec, trustedPublicKeysByPrincipal: args.trustedPublicKeysByPrincipal } });
        assert.equal(unpinned.status, 403);
        const paid = await reqJson(base, '/api/workbench/phase59/runs', { extraHeaders: opHeaders,
          body: { runId: 'paid', spec: { ...args.specOrYaml, budgets: { ...args.specOrYaml.budgets, maxMeteredCostMicroUsd: 100 } },
            allowPositiveMeteredSpend: true, spendAuthorizedBy: 'browser', trustedPublicKeysByPrincipal: args.trustedPublicKeysByPrincipal } });
        assert.equal(paid.status, 403);

        // Run zero-key 3-protocol comparison
        const cmp = await reqJson(base, '/api/workbench/phase59/compare', { extraHeaders: opHeaders, body: {} });
        assert.equal(cmp.status, 200);
        assert.equal(cmp.json.report.executionMode, 'scripted_offline_fixture');
        assert.equal(cmp.json.report.results.length, 3);
      } finally {
        await new Promise<void>((r) => srv.close(() => r()));
      }
    });

    // 7. Real Hosted HTTP routes across SQLite WAL v3 AND v4
    for (const mode of ['v3', 'v4'] as const) {
      await check(`7.${mode === 'v3' ? '1' : '2'}. Real Hosted HTTP routes (/swarm-protocols/*) on SQLite WAL ${mode}: 6-role RBAC, compare & revocation`, async () => {
        const hRoot = join(workRoot, `hosted-${mode}`);
        const dbPath = join(hRoot, `lobby-${mode}.sqlite`);
        const lobbyId = `lobby-p59-${mode}`;
        const ownerDid = `did:ccd:owner-p59-${mode}`;
        const contribDid = `did:ccd:contrib-p59-${mode}`;
        const viewerDid = `did:ccd:viewer-p59-${mode}`;
        const revokedDid = `did:ccd:revoked-p59-${mode}`;

        const seed = new SqliteLobbyStore(dbPath);
        try {
          const nowIso = new Date().toISOString();
          const lobby: LobbySession = {
            lobby_id: lobbyId,
            org_id: 'org-p59',
            name: `Phase 59 Hosted (${mode})`,
            visibility: 'private',
            join_policy: 'allowlisted',
            created_by: ownerDid,
            created_at: nowIso,
            updated_at: nowIso,
            status: 'active',
            message_seq: 0,
            connected_agent_ids: [],
            allowlist: [ownerDid, contribDid, viewerDid],
          };
          await seed.createLobby(lobby);
          await seed.addMember({ id: `m-owner-${mode}`, lobby_id: lobbyId, identity_ref: ownerDid, role: 'owner', status: 'active', invited_by_identity_ref: ownerDid });
          await seed.addMember({ id: `m-contrib-${mode}`, lobby_id: lobbyId, identity_ref: contribDid, role: 'contributor', status: 'active', invited_by_identity_ref: ownerDid });
          await seed.addMember({ id: `m-viewer-${mode}`, lobby_id: lobbyId, identity_ref: viewerDid, role: 'viewer', status: 'active', invited_by_identity_ref: ownerDid });
          await seed.addMember({ id: `m-revoked-${mode}`, lobby_id: lobbyId, identity_ref: revokedDid, role: 'contributor', status: 'revoked', invited_by_identity_ref: ownerDid });
        } finally {
          seed.close();
        }

        if (mode === 'v4') {
          const up = upgradeHostedSqliteToV8(dbPath, { sourceVersion: '7.7.0' });
          assert.equal(up.rolledBack, false);
        }

        const store = new SqliteLobbyStore(dbPath);
        assert.equal(store.getStoredSchemaVersion(), mode === 'v4' ? 4 : 3);
        const srv = await startLobbyServer({ port: 0, store, autoDefaultLobby: false });
        const base = `http://127.0.0.1:${srv.port}`;

        const ownerToken = issueSessionToken(ownerDid, lobbyId);
        const contribToken = issueSessionToken(contribDid, lobbyId);
        const viewerToken = issueSessionToken(viewerDid, lobbyId);
        const revokedToken = issueSessionToken(revokedDid, lobbyId);

        try {
          // Guest -> 401 with private, no-store
          const guest = await reqJson(base, `/api/v1/agent-lobby/lobbies/${lobbyId}/swarm-protocols/status`);
          assert.equal(guest.status, 401);
          assert.equal(guest.headers.get('cache-control'), 'private, no-store');

          // Viewer & Revoked -> 403
          const viewer = await reqJson(base, `/api/v1/agent-lobby/lobbies/${lobbyId}/swarm-protocols/status`, {
            extraHeaders: { Authorization: `Bearer ${viewerToken}` },
          });
          assert.equal(viewer.status, 403);
          const revoked = await reqJson(base, `/api/v1/agent-lobby/lobbies/${lobbyId}/swarm-protocols/status`, {
            extraHeaders: { Authorization: `Bearer ${revokedToken}` },
          });
          assert.equal(revoked.status, 403);

          // Contributor -> 200 redacted read-only (canManage: false), 403 on mutation
          const contribGet = await reqJson(base, `/api/v1/agent-lobby/lobbies/${lobbyId}/swarm-protocols/status`, {
            extraHeaders: { Authorization: `Bearer ${contribToken}` },
          });
          assert.equal(contribGet.status, 200);
          assert.equal(contribGet.json.canManage, false);

          const contribMut = await reqJson(base, `/api/v1/agent-lobby/lobbies/${lobbyId}/swarm-protocols/compare`, {
            extraHeaders: { Authorization: `Bearer ${contribToken}` },
            body: {},
          });
          assert.equal(contribMut.status, 403);
          assert.equal(contribMut.json.code, 'ROLE_FORBIDDEN');

          // Owner -> full access, comparison & run creation
          const ownerGet = await reqJson(base, `/api/v1/agent-lobby/lobbies/${lobbyId}/swarm-protocols/status`, {
            extraHeaders: { Authorization: `Bearer ${ownerToken}` },
          });
          assert.equal(ownerGet.status, 200);
          assert.equal(ownerGet.json.canManage, true);

          const cmp = await reqJson(base, `/api/v1/agent-lobby/lobbies/${lobbyId}/swarm-protocols/compare`, {
            extraHeaders: { Authorization: `Bearer ${ownerToken}` },
            body: {},
          });
          assert.equal(cmp.status, 200);
          assert.equal(cmp.json.report.results.length, 3);
          assert.equal(cmp.json.report.costUsd, 0);
          const prefix = `/api/v1/agent-lobby/lobbies/${lobbyId}/swarm-protocols`;
          const { args } = reviewRun('host-' + mode);
          const post = (suffix: string, body: unknown) => reqJson(base, prefix + suffix,
            { extraHeaders: { Authorization: `Bearer ${ownerToken}` }, body });
          const started = await post('/runs', { runId: 'shared', spec: args.specOrYaml,
            trustedPublicKeysByPrincipal: args.trustedPublicKeysByPrincipal });
          assert.equal(started.status, 201);
          const sent = await post('/runs/shared/send', { messageId: 'a', senderAgentId: 'peer-sre',
            content: 'fixture content', roundNumber: 1, channelId: 'board-evidence' });
          assert.equal(sent.status, 200);
          const view = await reqJson(base, prefix + '/status', { extraHeaders: { Authorization: `Bearer ${contribToken}` } });
          assert.equal(view.json.runs[0].messageCount, 1);
          assert.equal(view.json.runs[0].busSnapshot, undefined);
          assert.doesNotMatch(JSON.stringify(view.json), /peer-sre|fixture content/);
          const changed = await post('/runs/shared/switch-protocol', { toProtocol: 'self_organizing' });
          assert.equal(changed.status, 200);
          assert.equal(changed.json.run.busSnapshot.messageCount, 1);
          const old = await post('/runs/shared/send', { messageId: 'b', senderAgentId: 'peer-sre',
            content: 'expired round', roundNumber: 1, channelId: 'board-evidence' });
          assert.equal(old.status, 409);
          assert.equal((await post('/runs/shared/finalize', {})).json.consensus.validDistinctVotes, 0);
        } finally {
          await srv.close();
          store.close();
        }
      });
    }
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
