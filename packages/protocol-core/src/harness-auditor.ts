// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Harness & Scaffolding Bloat Auditor (`@agent-os-protocol/protocol-core`, Phase 22 — Sprint 22.0.0 / AO-22A).
 *
 * Deterministically scans workspace instruction files (`CLAUDE.md`, agent definitions,
 * custom skills, and harness config) and classifies every detected pattern into three buckets:
 *   1. `keep_governance_or_domain` (`removable: false`) — immutable security boundaries,
 *      `DecisionReceipt` gates, FinOps caps, `TaskVerifierContract` commands, and repo facts.
 *   2. `retune_model_conditional` — scaffolding that helps compact local models (7B–14B)
 *      but adds unnecessary overhead on frontier cloud models.
 *   3. `ablate_candidate` — legacy prompt boosters, per-step LLM reviewer loops, and forced
 *      sub-agent splits that inflate token cost without accuracy gain on modern models.
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

export const HARNESS_AUDIT_SCHEMA = 'agent-os-harness-audit/v1' as const;

export type HarnessAuditBucket =
  | 'keep_governance_or_domain'
  | 'retune_model_conditional'
  | 'ablate_candidate';

export interface HarnessAuditFinding {
  id: string;
  bucket: HarnessAuditBucket;
  removable: boolean;
  ruleId: string;
  sourcePath: string;
  lineNumber: number;
  snippet: string;
  recommendation: string;
}

export interface HarnessAuditSummary {
  filesScanned: number;
  totalFindings: number;
  keepCount: number;
  retuneCount: number;
  ablateCandidateCount: number;
  estimatedTokenOverheadPct: number;
}

export interface HarnessAuditReport {
  schema: typeof HARNESS_AUDIT_SCHEMA;
  auditedAt: string;
  rootDir: string;
  summary: HarnessAuditSummary;
  findings: HarnessAuditFinding[];
  reportSha256: string;
}

interface AuditRule {
  ruleId: string;
  bucket: HarnessAuditBucket;
  pattern: RegExp;
  recommendation: string;
}

const AUDIT_RULES: readonly AuditRule[] = [
  // 1. Immutable governance & domain facts (NEVER removable)
  {
    ruleId: 'governance-decision-receipt',
    bucket: 'keep_governance_or_domain',
    pattern: /\b(?:DecisionReceipt|ExecutionGovernancePipeline|APPROVAL_REQUIRED|VOICE_CANNOT_SIGN|ORG_ADMIN_CANNOT_SIGN_FOR_EMPLOYEE)\b/,
    recommendation: 'KEEP (non-negotiable): cryptographic human-in-the-loop governance boundary.',
  },
  {
    ruleId: 'governance-finops-or-verifier',
    bucket: 'keep_governance_or_domain',
    pattern: /\b(?:TaskVerifierContract|WorkspaceFinOpsGuard|InboundPromptFirewall|DelegationChain|verify-all|verify-launch)\b/,
    recommendation: 'KEEP (non-negotiable): deterministic verification, prompt firewall, or hard budget backstop.',
  },
  // 2. Model-tier conditional scaffolding
  {
    ruleId: 'conditional-tight-turn-budget',
    bucket: 'retune_model_conditional',
    pattern: /\b(?:maxTurns\s*[:=]\s*[1-6]\b|token\s+countdown|strict\s+step-by-step\s+checklist)\b/i,
    recommendation: 'RETUNE: restrict tight turn/token countdowns to compact-local (7B–14B) models; relax on frontier models.',
  },
  {
    ruleId: 'conditional-structured-tool-forcing',
    bucket: 'retune_model_conditional',
    pattern: /\b(?:force\s+structured\s+tool\s+mode|always\s+use\s+structured\s+profile)\b/i,
    recommendation: 'RETUNE: switch to `profile: "auto"` so frontier models run `minimal-shell` and local models keep `structured`.',
  },
  // 3. Ablate candidates (legacy overhead on modern frontier models)
  {
    ruleId: 'ablate-per-step-llm-reviewer',
    bucket: 'ablate_candidate',
    pattern: /\b(?:review(?:er)?\s+(?:model|agent)\s+(?:on|for)\s+every\s+(?:step|tool\s+call)|per-tool-call\s+llm\s+review|llm\s+reviewer\s+after\s+every\s+turn)\b/i,
    recommendation: 'ABLATE CANDIDATE: replace per-step LLM reviewers (+50–89% token cost) with end-of-task deterministic TaskVerifierContract checks.',
  },
  {
    ruleId: 'ablate-forced-subagent-split',
    bucket: 'ablate_candidate',
    pattern: /\b(?:always\s+delegate\s+every\s+task|mandatory\s+sub-?agent\s+handoff\s+for\s+all\s+tasks|never\s+edit\s+directly\s+without\s+spawning\s+sub-?agent)\b/i,
    recommendation: 'ABLATE CANDIDATE: allow frontier models to execute single-scope tasks directly; reserve sub-agents for true parallel or isolated work.',
  },
  {
    ruleId: 'ablate-prompt-ritual-booster',
    bucket: 'ablate_candidate',
    pattern: /\b(?:CRITICAL\s*:\s*YOU\s+MUST\s+ALWAYS|IMPORTANT\s*:\s*DOUBLE[- ]CHECK\s+EVERY\s+STEP|BE\s+EXTRA\s+CAREFUL\s+AND\s+VERIFY\s+TWICE)\b/,
    recommendation: 'ABLATE CANDIDATE: remove legacy shouting prompt boosters and verify zero accuracy drop with `agent-os eval ablate`.',
  },
];

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableJson(v)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`)
    .join(',')}}`;
}

export function auditHarnessText(input: {
  sourcePath: string;
  content: string;
}): HarnessAuditFinding[] {
  const findings: HarnessAuditFinding[] = [];
  const lines = input.content.split(/\r?\n/);
  const seenPerRule = new Set<string>();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    for (const rule of AUDIT_RULES) {
      if (rule.pattern.test(line)) {
        const dedupKey = `${input.sourcePath}::${rule.ruleId}::${i + 1}`;
        if (seenPerRule.has(dedupKey)) continue;
        seenPerRule.add(dedupKey);
        findings.push({
          id: `ha_${createHash('sha256').update(dedupKey).digest('hex').slice(0, 12)}`,
          bucket: rule.bucket,
          removable: rule.bucket !== 'keep_governance_or_domain',
          ruleId: rule.ruleId,
          sourcePath: input.sourcePath.replace(/\\/g, '/'),
          lineNumber: i + 1,
          snippet: line.trim().slice(0, 140),
          recommendation: rule.recommendation,
        });
      }
    }
  }
  return findings;
}

function collectDefaultHarnessFiles(rootDir: string): Array<{ sourcePath: string; content: string }> {
  const files: Array<{ sourcePath: string; content: string }> = [];
  const candidates = [
    join(rootDir, 'CLAUDE.md'),
    join(rootDir, 'agent-os', 'RULES.md'),
    join(rootDir, 'agent-os', 'SPRINTS.md'),
  ];

  const agentsDir = join(rootDir, 'agent-os', 'sub-agents', 'agents');
  if (existsSync(agentsDir)) {
    for (const entry of readdirSync(agentsDir).sort()) {
      if (entry.endsWith('.md')) {
        candidates.push(join(agentsDir, entry));
      }
    }
  }

  for (const absPath of candidates) {
    if (!existsSync(absPath)) continue;
    try {
      const content = readFileSync(absPath, 'utf8');
      files.push({
        sourcePath: relative(rootDir, absPath).replace(/\\/g, '/'),
        content,
      });
    } catch {
      // Skip unreadable file safely.
    }
  }
  return files;
}

export function auditHarnessWorkspace(options: {
  rootDir: string;
  files?: ReadonlyArray<{ sourcePath: string; content: string }>;
  auditedAt?: string;
}): HarnessAuditReport {
  const rootDir = resolve(options.rootDir);
  const files = options.files ?? collectDefaultHarnessFiles(rootDir);
  const findings: HarnessAuditFinding[] = [];

  for (const file of files) {
    findings.push(...auditHarnessText(file));
  }

  const keepCount = findings.filter((f) => f.bucket === 'keep_governance_or_domain').length;
  const retuneCount = findings.filter((f) => f.bucket === 'retune_model_conditional').length;
  const ablateCandidateCount = findings.filter((f) => f.bucket === 'ablate_candidate').length;
  const estimatedTokenOverheadPct = Math.min(85, ablateCandidateCount * 15 + retuneCount * 6);

  const summary: HarnessAuditSummary = {
    filesScanned: files.length,
    totalFindings: findings.length,
    keepCount,
    retuneCount,
    ablateCandidateCount,
    estimatedTokenOverheadPct,
  };

  const auditedAt = options.auditedAt ?? new Date().toISOString();
  const reportSha256 = createHash('sha256')
    .update(stableJson({ schema: HARNESS_AUDIT_SCHEMA, summary, findings }), 'utf8')
    .digest('hex');

  return {
    schema: HARNESS_AUDIT_SCHEMA,
    auditedAt,
    rootDir,
    summary,
    findings,
    reportSha256,
  };
}
