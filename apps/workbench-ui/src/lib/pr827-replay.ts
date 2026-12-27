// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Pure zero-network browser-safe offline PR #827 replay model for Desktop HomeView (Sprint 48.0.1).
 * Mirrors `packages/protocol-core/src/pr-event-reconciler.ts` with zero network calls and $0 spend.
 */

export type Pr827Mode = 'forward' | 'out_of_order' | 'reversed';

export interface Pr827Step {
  id: string;
  timestamp: string;
  sha: string;
  role: 'reviewed' | 'earlier' | 'merged' | 'current_head';
  check: string;
  verdict: 'passed' | 'failed' | 'timed_out';
  label: string;
}

export interface Pr827ReplaySnapshot {
  mode: Pr827Mode;
  step: number;
  totalSteps: number;
  status: 'ready' | 'blocked_required_check_failed' | 'awaiting_live_probe';
  blockingCode: string | null;
  timeline: Pr827Step[];
  reliabilityNote: string | null;
  deploymentNote: string | null;
  answers: {
    whatChanged: string;
    whatIsBlocking: string;
    nextStepCostOrDisclosure: string;
    whatCanIDoNow: string;
  };
}

const FORWARD_STEPS: readonly Pr827Step[] = [
  {
    id: 'step-1',
    timestamp: '2026-12-27T01:05:35+07:00',
    sha: 'bb4105aa',
    role: 'reviewed',
    check: 'CI / Windows',
    verdict: 'passed',
    label: '01:05:35 (UTC+7) — Windows passed on reviewed revision bb4105aa',
  },
  {
    id: 'step-2',
    timestamp: '2026-12-27T01:06:15+07:00',
    sha: 'e567cd8f',
    role: 'merged',
    check: 'PR Merge',
    verdict: 'passed',
    label: '01:06:15 (UTC+7) — PR #827 merged to main as e567cd8f',
  },
  {
    id: 'step-3',
    timestamp: '2026-12-27T01:07:09+07:00',
    sha: 'd07ea7e4',
    role: 'earlier',
    check: 'CI / Windows',
    verdict: 'timed_out',
    label: '01:07:09 (UTC+7) — Late Windows timeout on earlier revision d07ea7e4 (+94s after reviewed pass)',
  },
  {
    id: 'step-4',
    timestamp: '2026-12-27T01:27:28+07:00',
    sha: 'e567cd8f',
    role: 'merged',
    check: 'CI / Windows',
    verdict: 'passed',
    label: '01:27:28 (UTC+7) — Windows passed on merged revision e567cd8f',
  },
  {
    id: 'step-5',
    timestamp: '2026-12-27T01:30:10+07:00',
    sha: 'e567cd8f',
    role: 'merged',
    check: 'Deploy Production',
    verdict: 'passed',
    label: '01:30:10 (UTC+7) — Deployment finished — awaiting live /health probes per service',
  },
];

const OUT_OF_ORDER_STEPS: readonly Pr827Step[] = [
  FORWARD_STEPS[2]!,
  FORWARD_STEPS[4]!,
  FORWARD_STEPS[1]!,
  FORWARD_STEPS[3]!,
  FORWARD_STEPS[0]!,
];

const REVERSED_STEPS: readonly Pr827Step[] = [
  {
    id: 'rev-1',
    timestamp: '2026-12-27T01:05:35+07:00',
    sha: 'bb4105aa',
    role: 'reviewed',
    check: 'CI / Windows',
    verdict: 'timed_out',
    label: '01:05:35 (UTC+7) — [Reversed] Windows timed out on reviewed revision bb4105aa',
  },
  {
    id: 'rev-2',
    timestamp: '2026-12-27T01:06:15+07:00',
    sha: 'e567cd8f',
    role: 'current_head',
    check: 'CI / Windows',
    verdict: 'failed',
    label: '01:06:15 (UTC+7) — [Reversed] Current revision e567cd8f failed CI / Windows',
  },
  {
    id: 'rev-3',
    timestamp: '2026-12-27T01:07:09+07:00',
    sha: 'd07ea7e4',
    role: 'earlier',
    check: 'CI / Windows',
    verdict: 'passed',
    label: '01:07:09 (UTC+7) — [Reversed] Late green CI / Windows arrived for earlier revision d07ea7e4',
  },
];

export function evaluatePr827Replay(mode: Pr827Mode = 'forward', step?: number): Pr827ReplaySnapshot {
  const source = mode === 'out_of_order' ? OUT_OF_ORDER_STEPS : mode === 'reversed' ? REVERSED_STEPS : FORWARD_STEPS;
  const totalSteps = source.length;
  const clamped = step === undefined ? totalSteps : Math.max(1, Math.min(totalSteps, Math.floor(step)));
  const slice = source.slice(0, clamped);

  if (mode === 'reversed') {
    return {
      mode,
      step: clamped,
      totalSteps,
      status: 'blocked_required_check_failed',
      blockingCode: 'BLOCKED_REQUIRED_CHECK_FAILED',
      timeline: slice,
      reliabilityNote:
        clamped >= 3
          ? 'Earlier revision d07ea7e4 reported green later, but a stale green check can NEVER clear a current failure on e567cd8f.'
          : null,
      deploymentNote: null,
      answers: {
        whatChanged: 'Reversed safety check on PR #827: current revision e567cd8f failed CI / Windows while an earlier revision d07ea7e4 later reported green.',
        whatIsBlocking: 'Required check "CI / Windows" failed on current revision e567cd8f. Late green from earlier commit d07ea7e4 is refused.',
        nextStepCostOrDisclosure: 'Bundled offline replay · 0 network calls · $0 spend · zero credentials required.',
        whatCanIDoNow: 'Inspect the failing current-revision check, fix the issue in an isolated worktree, and re-verify before merging.',
      },
    };
  }

  const hasDeploy = slice.some((s) => s.check === 'Deploy Production');
  const hasEarlierTimeout = slice.some((s) => s.role === 'earlier' && s.verdict === 'timed_out');
  const status = hasDeploy ? 'awaiting_live_probe' : 'ready';
  const reliabilityNote = hasEarlierTimeout
    ? 'An earlier revision (d07ea7e4) timed out 94 seconds after the reviewed revision (bb4105aa) passed; kept in test-reliability history without overturning current status.'
    : null;
  const deploymentNote = hasDeploy
    ? 'Deployment finished — awaiting live probe on agent-os-protocol.com, lobby.agent-os-protocol.com, and wallet.agent-os-protocol.com for merged SHA e567cd8f.'
    : null;

  return {
    mode,
    step: clamped,
    totalSteps,
    status,
    blockingCode: hasDeploy ? 'AWAITING_LIVE_PROBE' : null,
    timeline: slice,
    reliabilityNote,
    deploymentNote,
    answers: {
      whatChanged: 'PR #827 enforced project boundaries, verified local learning, and hardened release checks (bb4105aa reviewed → e567cd8f merged).',
      whatIsBlocking: hasDeploy
        ? 'No failing checks on e567cd8f. Deployment finished — awaiting live /health probes per service.'
        : hasEarlierTimeout
          ? 'Nothing is blocking current revision e567cd8f. Late timeout belonged to superseded earlier revision d07ea7e4 (+94s).'
          : 'Nothing is blocking current revision bb4105aa / e567cd8f.',
      nextStepCostOrDisclosure: 'Bundled offline replay · 0 network calls · $0 spend · zero credentials or model account required.',
      whatCanIDoNow: hasDeploy
        ? 'Confirm each service /health reports e567cd8f, check a public PR URL, or start your own isolated job.'
        : 'Step forward through the timeline, test Reversed mode, check a public PR, or start your own job.',
    },
  };
}
