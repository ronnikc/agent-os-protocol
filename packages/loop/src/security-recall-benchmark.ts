// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Empirical Security Recall Benchmark (`@agent-os/loop` — Phase 23 / AO-23D).
 *
 * Evaluates security skills, bug-class routers, and multi-pass audit reviewers against
 * a curated regression corpus of pre-fix vulnerable code snapshots plus clean controls,
 * computing deterministic precision, recall, F1, false-positive count, and SHA-256 digest.
 * Blocks any skill/prompt change that degrades recall (`SECURITY_RECALL_REGRESSION_BLOCKED`).
 */

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  canonicalDecisionJson,
  runSecurityCodeAudit,
  type SecurityBugClass,
  type SecurityFalsifier,
  type SecurityUnitReviewer,
} from '@agent-os-protocol/protocol-core';

export const SECURITY_RECALL_REGRESSION_BLOCKED_CODE = 'SECURITY_RECALL_REGRESSION_BLOCKED' as const;

export interface SecurityRecallFixture {
  id: string;
  title: string;
  files: Record<string, string>;
  /** Expected bug classes that MUST be confirmed (`[]` for clean control fixtures). */
  expectedBugClasses: SecurityBugClass[];
  /** Optional requirement that a cross-unit finding or exploit chain is discovered. */
  expectChainOrCrossUnit?: boolean;
}

export interface SecurityRecallCaseOutcome {
  id: string;
  title: string;
  expectedBugClasses: SecurityBugClass[];
  confirmedBugClasses: SecurityBugClass[];
  matched: boolean;
  falsePositive: boolean;
  chainsIdentified: number;
}

export interface SecurityRecallBenchmarkReport {
  schema: 'agent-os-security-recall/v1';
  ok: boolean;
  code?: typeof SECURITY_RECALL_REGRESSION_BLOCKED_CODE;
  error?: string;
  totalFixtures: number;
  vulnerableFixtures: number;
  cleanControlFixtures: number;
  truePositives: number;
  falseNegatives: number;
  falsePositives: number;
  recall: number;
  precision: number;
  f1: number;
  cases: SecurityRecallCaseOutcome[];
  benchmarkSha256: string;
}

/**
 * Curated regression corpus seeded from real Agent OS security lessons and OWASP/WAG/VoP
 * failure modes, plus clean control fixtures asserting zero false positives.
 */
export const BUILTIN_SECURITY_RECALL_FIXTURES: readonly SecurityRecallFixture[] = Object.freeze<SecurityRecallFixture[]>([
  {
    id: 'sec-01-ssrf-dynamic-fetch',
    title: 'Unguarded dynamic fetch() SSRF sink',
    files: {
      'webhook.ts': [
        'export async function callHook(endpointUrl: string) {',
        '  const res = await fetch(endpointUrl);',
        '  return res.text();',
        '}',
      ].join('\n'),
    },
    expectedBugClasses: ['ssrf'],
  },
  {
    id: 'sec-02-missing-route-auth',
    title: 'Mutating POST route missing auth/DecisionReceipt gate',
    files: {
      'admin-route.ts': [
        'export function register(app: any) {',
        '  app.post("/api/admin/rotate", async (req: any, res: any) => {',
        '    res.json({ ok: true });',
        '  });',
        '}',
      ].join('\n'),
    },
    expectedBugClasses: ['authz-rbac'],
  },
  {
    id: 'sec-03-shell-injection',
    title: 'Subprocess spawn with shell: true command injection',
    files: {
      'exec-helper.ts': [
        'import { spawn } from "node:child_process";',
        'export function runGit(ref: string) {',
        '  return spawn("git log " + ref, { shell: true });',
        '}',
      ].join('\n'),
    },
    expectedBugClasses: ['injection-traversal'],
  },
  {
    id: 'sec-04-eval-rce',
    title: 'Dynamic eval() code execution sink',
    files: {
      'expr.ts': [
        'export function evaluateRule(expr: string) {',
        '  return eval(expr);',
        '}',
      ].join('\n'),
    },
    expectedBugClasses: ['injection-traversal'],
  },
  {
    id: 'sec-05-jwt-alg-none',
    title: 'JWT verification bypass accepting alg="none"',
    files: {
      'jwt-check.ts': [
        'export function verifyJwtHeader(header: { alg: string }) {',
        '  if (header.alg === "none") return true;',
        '  return false;',
        '}',
      ].join('\n'),
    },
    expectedBugClasses: ['crypto-signature-replay'],
  },
  {
    id: 'sec-06-secret-in-log',
    title: 'Raw privateKey/apiKey logged to console',
    files: {
      'debug-auth.ts': [
        'export function logAuth(apiKey: string) {',
        '  console.log("Using apiKey:", apiKey);',
        '}',
      ].join('\n'),
    },
    expectedBugClasses: ['secret-leakage'],
  },
  {
    id: 'sec-07-payment-missing-vop',
    title: 'CCD settlement helper missing VoP / Pay-Once gate',
    files: {
      'settle.ts': [
        'export async function settlePayment(payTo: string, amountMicro: string) {',
        '  return { sent: true, payTo, amountMicro };',
        '}',
      ].join('\n'),
    },
    expectedBugClasses: ['commerce-vop-toctou'],
  },
  {
    id: 'sec-08-cross-unit-unauth-ssrf-chain',
    title: 'Cross-unit unauthenticated route -> unguarded SSRF sink chain',
    files: {
      'proxy-fetch.ts': [
        'export async function pullRemote(targetUrl: string) {',
        '  const res = await fetch(targetUrl);',
        '  return res.text();',
        '}',
      ].join('\n'),
      'public-route.ts': [
        'import { pullRemote } from "./proxy-fetch.js";',
        'export function bind(app: any) {',
        '  app.post("/api/fetch", async (req: any, res: any) => {',
        '    res.send(await pullRemote(req.body.url));',
        '  });',
        '}',
      ].join('\n'),
    },
    expectedBugClasses: ['authz-rbac', 'ssrf'],
    expectChainOrCrossUnit: true,
  },
  {
    id: 'ctrl-01-clean-ssrf-guarded',
    title: 'Clean control: outbound fetch guarded by validateWagEndpointUrl',
    files: {
      'safe-fetch.ts': [
        'import { validateWagEndpointUrl } from "@agent-os-protocol/protocol-core";',
        'export async function safeGet(url: string) {',
        '  const checked = validateWagEndpointUrl(url);',
        '  if (!checked.ok || !checked.normalizedUrl) throw new Error("blocked");',
        '  return fetch(checked.normalizedUrl);',
        '}',
      ].join('\n'),
    },
    expectedBugClasses: [],
  },
]);

export interface RunSecurityRecallOptions {
  fixtures?: readonly SecurityRecallFixture[];
  unitReviewer?: SecurityUnitReviewer;
  falsifier?: SecurityFalsifier;
  /** Minimum recall required (default `0.95` or comparison baseline). */
  minRecall?: number;
  /** Maximum false positives allowed on clean controls (default `0`). */
  maxFalsePositives?: number;
}

export async function runSecurityRecallBenchmark(
  options: RunSecurityRecallOptions = {},
): Promise<SecurityRecallBenchmarkReport> {
  const fixtures = options.fixtures ?? BUILTIN_SECURITY_RECALL_FIXTURES;
  const cases: SecurityRecallCaseOutcome[] = [];
  let truePositives = 0;
  let falseNegatives = 0;
  let falsePositives = 0;
  let vulnerableFixtures = 0;
  let cleanControlFixtures = 0;

  for (const fx of fixtures) {
    const dir = mkdtempSync(join(tmpdir(), `agent-os-recall-${fx.id}-`));
    try {
      for (const [relPath, content] of Object.entries(fx.files)) {
        const full = join(dir, relPath);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content, 'utf8');
      }
      const report = await runSecurityCodeAudit({
        workspaceDir: dir,
        unitReviewer: options.unitReviewer,
        falsifier: options.falsifier,
      });

      const confirmed = report.findings.filter((f) => f.falsifierVerdict === 'confirmed');
      const confirmedClasses = [...new Set(confirmed.map((f) => f.bugClass))].sort();
      const hasCrossOrChain =
        report.chains.length > 0 || confirmed.some((f) => f.pass === 'cross-unit-stitch');

      if (fx.expectedBugClasses.length === 0) {
        cleanControlFixtures += 1;
        const fp = confirmed.length > 0;
        if (fp) falsePositives += confirmed.length;
        cases.push({
          id: fx.id,
          title: fx.title,
          expectedBugClasses: [],
          confirmedBugClasses: confirmedClasses,
          matched: !fp,
          falsePositive: fp,
          chainsIdentified: report.chains.length,
        });
      } else {
        vulnerableFixtures += 1;
        const allExpectedFound = fx.expectedBugClasses.every((bc) => confirmedClasses.includes(bc));
        const chainOk = !fx.expectChainOrCrossUnit || hasCrossOrChain;
        const matched = allExpectedFound && chainOk;
        if (matched) {
          truePositives += 1;
        } else {
          falseNegatives += 1;
        }
        cases.push({
          id: fx.id,
          title: fx.title,
          expectedBugClasses: [...fx.expectedBugClasses],
          confirmedBugClasses: confirmedClasses,
          matched,
          falsePositive: false,
          chainsIdentified: report.chains.length,
        });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const recall = vulnerableFixtures > 0 ? Number((truePositives / vulnerableFixtures).toFixed(4)) : 1;
  const precision =
    truePositives + falsePositives > 0
      ? Number((truePositives / (truePositives + falsePositives)).toFixed(4))
      : 1;
  const f1 =
    precision + recall > 0 ? Number(((2 * precision * recall) / (precision + recall)).toFixed(4)) : 0;

  const minRecall = options.minRecall ?? 0.95;
  const maxFp = options.maxFalsePositives ?? 0;
  let ok = true;
  let code: typeof SECURITY_RECALL_REGRESSION_BLOCKED_CODE | undefined;
  let error: string | undefined;

  if (recall < minRecall) {
    ok = false;
    code = SECURITY_RECALL_REGRESSION_BLOCKED_CODE;
    error = `Security recall (${(recall * 100).toFixed(1)}%) dropped below required threshold (${(minRecall * 100).toFixed(1)}%).`;
  } else if (falsePositives > maxFp) {
    ok = false;
    code = SECURITY_RECALL_REGRESSION_BLOCKED_CODE;
    error = `Security benchmark produced ${falsePositives} false positive(s) on clean controls (max allowed: ${maxFp}).`;
  }

  const body = {
    schema: 'agent-os-security-recall/v1' as const,
    ok,
    ...(code ? { code } : {}),
    ...(error ? { error } : {}),
    totalFixtures: fixtures.length,
    vulnerableFixtures,
    cleanControlFixtures,
    truePositives,
    falseNegatives,
    falsePositives,
    recall,
    precision,
    f1,
    cases,
  };
  const benchmarkSha256 = createHash('sha256')
    .update(`agent-os-security-recall-v1:${canonicalDecisionJson(body)}`)
    .digest('hex');

  return { ...body, benchmarkSha256 };
}

/**
 * Compares baseline vs. candidate security reviewer/skill recall; blocks any recall drop fail-closed.
 */
export async function compareSecuritySkillAblation(input: {
  baselineReviewer?: SecurityUnitReviewer;
  candidateReviewer: SecurityUnitReviewer;
  fixtures?: readonly SecurityRecallFixture[];
}): Promise<{
  ok: boolean;
  code?: typeof SECURITY_RECALL_REGRESSION_BLOCKED_CODE;
  baseline: SecurityRecallBenchmarkReport;
  candidate: SecurityRecallBenchmarkReport;
  recallDelta: number;
  error?: string;
}> {
  const baseline = await runSecurityRecallBenchmark({
    fixtures: input.fixtures,
    unitReviewer: input.baselineReviewer,
    minRecall: 0,
    maxFalsePositives: Number.MAX_SAFE_INTEGER,
  });
  const candidate = await runSecurityRecallBenchmark({
    fixtures: input.fixtures,
    unitReviewer: input.candidateReviewer,
    minRecall: baseline.recall,
    maxFalsePositives: baseline.falsePositives,
  });
  const recallDelta = Number((candidate.recall - baseline.recall).toFixed(4));
  if (!candidate.ok || candidate.recall < baseline.recall) {
    return {
      ok: false,
      code: SECURITY_RECALL_REGRESSION_BLOCKED_CODE,
      baseline,
      candidate,
      recallDelta,
      error:
        candidate.error ??
        `Candidate security skill regressed recall by ${recallDelta} (${baseline.recall} -> ${candidate.recall}).`,
    };
  }
  return { ok: true, baseline, candidate, recallDelta };
}
