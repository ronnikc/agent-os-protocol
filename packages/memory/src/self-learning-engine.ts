// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Closed-Loop Self-Learning Engine (`@agent-os/memory`).
 *
 * Turns real execution feedback (retried task fixes, Sandbox Undos, PR merges) into:
 *  1. Redacted failure episodes in `MemoryStore`
 *  2. Outcome telemetry rows in `OutcomeTelemetryStore`
 *  3. Strictly review-gated `SkillPatchProposal` drafts (`pending_review` — NEVER mutates active skills)
 *  4. Deterministic replayable `StoredEvalCase` regression tests for the A/B Eval Harness
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { redactSensitiveText } from '@agent-os-protocol/protocol-core';
import type { MemoryStore } from './sqlite-memory-store.js';
import type { OutcomeStatus, OutcomeTelemetryStore } from './outcome-telemetry.js';

interface SqliteStatementLike {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

interface DatabaseSyncLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

const require = createRequire(import.meta.url);

export type ProposalStatus = 'pending_review' | 'approved' | 'dismissed';

export interface SkillPatchProposal {
  id: string;
  targetSkillSlug: string;
  agentSlug: string;
  triggerKind: 'task_retry_resolved' | 'sandbox_undo' | 'pr_merge';
  rationale: string;
  proposedRuleMarkdown: string;
  evalCaseId: string;
  episodeId: string;
  status: ProposalStatus;
  createdAt: string;
  decidedAt: string | null;
}

export interface StoredEvalCase {
  id: string;
  skillSlug: string;
  title: string;
  prompt: string;
  expectedSubstrings: string[];
  forbiddenSubstrings: string[];
  sourceEpisodeId: string;
  createdAt: string;
}

export interface LearningEventInput {
  kind: 'task_retry_resolved' | 'sandbox_undo' | 'pr_merge';
  agentSlug: string;
  skillSlug?: string;
  taskId?: string;
  scopePaths?: string[];
  errorSignature: string;
  rootCause?: string;
  fixSummary?: string;
  expectedRuleToken?: string;
  forbiddenPatternToken?: string;
  runtime?: string;
  model?: string;
  retries?: number;
  tokensUsed?: number;
  costUsd?: number;
  durationMs?: number;
}

const PACKAGE_OWNER_MAP: Record<string, string[]> = {
  'relay': ['backend', 'ui-assist-integration'],
  'lobby-server': ['backend', 'lobby-architect'],
  'lobby-client': ['backend', 'lobby-architect'],
  'protocol-core': ['backend', 'frontend'],
  'adapters': ['runtime-adapter', 'backend'],
  'providers': ['backend'],
  'identity-concordium': ['identity', 'security'],
  'identity-derived': ['identity', 'privacy-engineer'],
  'concordium-commerce': ['commerce-payments', 'identity'],
  'consent-negotiation': ['privacy-engineer', 'security'],
  'aesirx-cmp-mcp': ['mcp-architect', 'privacy-engineer'],
  'local-sandbox': ['security', 'infrastructure'],
  'memory': ['backend', 'data-pipeline-engineer'],
  'knowledge-engine': ['data-pipeline-engineer', 'backend'],
  'slack-relay': ['integration-reliability', 'backend'],
  'registry-identity': ['identity', 'security'],
  'ui-assist-core': ['ui-assist', 'frontend'],
  'ui-assist-embed': ['ui-assist', 'frontend'],
  'loop': ['backend', 'planning'],
};

/**
 * Dynamically resolve owning specialist slugs for any repository file path,
 * covering all monorepo packages + bundled specialist definitions.
 */
export function resolveOwnersForPath(filePath: string, repoRoot?: string): string[] {
  const norm = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  const isTest = /(?:^|\/)(?:verify-|test-)|\.test\.[cm]?[jt]sx?$/i.test(norm);

  const pkgMatch = norm.match(/^packages\/([^/]+)\//);
  if (pkgMatch) {
    const base = PACKAGE_OWNER_MAP[pkgMatch[1]] ?? ['backend'];
    return isTest ? ['test', ...base.filter((a) => a !== 'test')] : [...base];
  }
  if (norm.startsWith('apps/desktop/')) return ['infrastructure', 'security', 'frontend'];
  if (norm.startsWith('apps/lobby-web/')) return ['frontend', 'lobby-architect'];
  if (norm.startsWith('apps/website/')) return ['frontend', 'seo'];
  if (norm.startsWith('agent-os-panel/')) return ['frontend', 'ui-assist'];
  if (norm.startsWith('.github/workflows/')) return ['release', 'build-integrity'];

  // Dynamic fallback: check bundled agent slugs mentioned directly in the path
  if (repoRoot) {
    const agentsDir = join(repoRoot, 'agent-os', 'sub-agents', 'agents');
    if (existsSync(agentsDir)) {
      const matched: string[] = [];
      for (const f of readdirSync(agentsDir)) {
        if (!f.endsWith('.md')) continue;
        const slug = f.slice(0, -3);
        if (norm.toLowerCase().includes(slug)) {
          matched.push(slug);
          if (matched.length >= 2) break;
        }
      }
      if (matched.length > 0) return matched;
    }
  }

  return norm.endsWith('.md') ? ['documentation'] : ['backend'];
}

export function listBundledAgentSlugs(repoRoot: string): string[] {
  const agentsDir = join(repoRoot, 'agent-os', 'sub-agents', 'agents');
  if (!existsSync(agentsDir)) return [];
  return readdirSync(agentsDir)
    .filter((f) => f.endsWith('.md'))
    .map((f) => {
      const raw = readFileSync(join(agentsDir, f), 'utf8');
      return raw.match(/^Slug:[^\S\r\n]*(.+)$/m)?.[1]?.trim() || f.slice(0, -3);
    })
    .sort();
}

export class SelfLearningEngine {
  private readonly db: DatabaseSyncLike;
  private closed = false;

  constructor(
    dbPath: string,
    private readonly memoryStore: MemoryStore,
    private readonly telemetryStore: OutcomeTelemetryStore,
  ) {
    const mod = require('node:sqlite') as { DatabaseSync: new (path: string) => DatabaseSyncLike };
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new mod.DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS learning_proposals (
        id TEXT PRIMARY KEY,
        target_skill_slug TEXT NOT NULL,
        agent_slug TEXT NOT NULL,
        trigger_kind TEXT NOT NULL,
        rationale TEXT NOT NULL,
        proposed_rule_markdown TEXT NOT NULL,
        eval_case_id TEXT NOT NULL,
        episode_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending_review',
        created_at TEXT NOT NULL,
        decided_at TEXT
      );

      CREATE TABLE IF NOT EXISTS eval_cases (
        id TEXT PRIMARY KEY,
        skill_slug TEXT NOT NULL,
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        expected_json TEXT NOT NULL DEFAULT '[]',
        forbidden_json TEXT NOT NULL DEFAULT '[]',
        source_episode_id TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_eval_cases_skill ON eval_cases(skill_slug);
    `);
  }

  public close(): void {
    if (!this.closed) {
      this.closed = true;
      this.db.close();
    }
  }

  private rowToProposal(r: Record<string, unknown>): SkillPatchProposal {
    return {
      id: String(r.id),
      targetSkillSlug: String(r.target_skill_slug),
      agentSlug: String(r.agent_slug),
      triggerKind: String(r.trigger_kind) as SkillPatchProposal['triggerKind'],
      rationale: String(r.rationale),
      proposedRuleMarkdown: String(r.proposed_rule_markdown),
      evalCaseId: String(r.eval_case_id),
      episodeId: String(r.episode_id),
      status: String(r.status) as ProposalStatus,
      createdAt: String(r.created_at),
      decidedAt: r.decided_at ? String(r.decided_at) : null,
    };
  }

  private rowToEvalCase(r: Record<string, unknown>): StoredEvalCase {
    return {
      id: String(r.id),
      skillSlug: String(r.skill_slug),
      title: String(r.title),
      prompt: String(r.prompt),
      expectedSubstrings: JSON.parse(String(r.expected_json || '[]')) as string[],
      forbiddenSubstrings: JSON.parse(String(r.forbidden_json || '[]')) as string[],
      sourceEpisodeId: String(r.source_episode_id ?? ''),
      createdAt: String(r.created_at),
    };
  }

  /**
   * Process a post-task / Sandbox-Undo / PR-merge feedback event into:
   *  - Failure episode (redacted)
   *  - Telemetry scorecard row
   *  - Review-gated Skill Studio `pending_review` patch proposal (never auto-applied!)
   *  - Replayable regression `StoredEvalCase`
   */
  public learnFromOutcome(input: LearningEventInput): {
    episodeId: string;
    outcomeId: string;
    proposal: SkillPatchProposal;
    evalCase: StoredEvalCase;
  } {
    const now = new Date().toISOString();
    const cleanErr = redactSensitiveText(input.errorSignature).text.trim();
    const cleanCause = redactSensitiveText(input.rootCause ?? '').text.trim();
    const cleanFix = redactSensitiveText(input.fixSummary ?? '').text.trim();
    const targetSkillSlug = (input.skillSlug || `${input.agentSlug}-quality-gate`).trim();

    const episode = this.memoryStore.recordFailureEpisode({
      agentSlug: input.agentSlug,
      taskId: input.taskId,
      scopePaths: input.scopePaths,
      errorSignature: cleanErr,
      rootCause: cleanCause,
      fixSummary: cleanFix,
      outcome: input.kind === 'sandbox_undo' ? 'human_undo' : 'resolved',
    });

    const outcomeStatus: OutcomeStatus =
      input.kind === 'sandbox_undo' ? 'human_undo' : input.kind === 'task_retry_resolved' ? 'retry_pass' : 'pass';
    const outcome = this.telemetryStore.recordOutcome({
      taskId: input.taskId,
      agentSlug: input.agentSlug,
      runtime: input.runtime,
      model: input.model,
      skillRefs: [targetSkillSlug],
      status: outcomeStatus,
      retries: input.retries ?? (input.kind === 'task_retry_resolved' ? 1 : 0),
      tokensUsed: input.tokensUsed,
      costUsd: input.costUsd,
      durationMs: input.durationMs,
    });

    const evalCaseId = `eval_${randomBytes(6).toString('hex')}`;
    const expected = input.expectedRuleToken ? [redactSensitiveText(input.expectedRuleToken).text] : [];
    const forbidden = input.forbiddenPatternToken ? [redactSensitiveText(input.forbiddenPatternToken).text] : [];
    const evalTitle = `Regression: ${cleanErr.slice(0, 72)}`;
    const evalPrompt = `Address task touching ${(input.scopePaths ?? []).join(', ') || input.agentSlug} while avoiding: ${cleanErr}`;

    this.db
      .prepare(
        `INSERT INTO eval_cases (id, skill_slug, title, prompt, expected_json, forbidden_json, source_episode_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(evalCaseId, targetSkillSlug, evalTitle, evalPrompt, JSON.stringify(expected), JSON.stringify(forbidden), episode.id, now);

    const proposalId = `prop_${randomBytes(6).toString('hex')}`;
    const rationale =
      input.kind === 'sandbox_undo'
        ? `User rolled back sandbox changes (${cleanErr}). Review and add guardrail to ${targetSkillSlug}.`
        : `Resolved after retry (${cleanErr}). Capture verified fix pattern in ${targetSkillSlug}.`;
    const proposedRuleMarkdown = [
      `### Guardrail (${now.slice(0, 10)})`,
      `- **Failure pattern:** ${cleanErr}`,
      cleanCause ? `- **Root cause:** ${cleanCause}` : '',
      cleanFix ? `- **Required fix / check:** ${cleanFix}` : '- **Required check:** Verify diff before applying changes.',
    ]
      .filter(Boolean)
      .join('\n');

    this.db
      .prepare(
        `INSERT INTO learning_proposals
         (id, target_skill_slug, agent_slug, trigger_kind, rationale, proposed_rule_markdown, eval_case_id, episode_id, status, created_at, decided_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending_review', ?, NULL)`,
      )
      .run(proposalId, targetSkillSlug, input.agentSlug, input.kind, rationale, proposedRuleMarkdown, evalCaseId, episode.id, now);

    return {
      episodeId: episode.id,
      outcomeId: outcome.id,
      proposal: this.rowToProposal(this.db.prepare('SELECT * FROM learning_proposals WHERE id = ?').get(proposalId)!),
      evalCase: this.rowToEvalCase(this.db.prepare('SELECT * FROM eval_cases WHERE id = ?').get(evalCaseId)!),
    };
  }

  public listProposals(status?: ProposalStatus): SkillPatchProposal[] {
    const rows = status
      ? this.db.prepare('SELECT * FROM learning_proposals WHERE status = ? ORDER BY created_at DESC').all(status)
      : this.db.prepare('SELECT * FROM learning_proposals ORDER BY created_at DESC').all();
    return rows.map((r) => this.rowToProposal(r));
  }

  public decideProposal(id: string, decision: 'approved' | 'dismissed'): SkillPatchProposal | null {
    const existing = this.db.prepare('SELECT * FROM learning_proposals WHERE id = ?').get(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db.prepare('UPDATE learning_proposals SET status = ?, decided_at = ? WHERE id = ?').run(decision, now, id);
    return this.rowToProposal(this.db.prepare('SELECT * FROM learning_proposals WHERE id = ?').get(id)!);
  }

  public listEvalCases(skillSlug?: string): StoredEvalCase[] {
    const rows = skillSlug
      ? this.db.prepare('SELECT * FROM eval_cases WHERE skill_slug = ? ORDER BY created_at DESC').all(skillSlug)
      : this.db.prepare('SELECT * FROM eval_cases ORDER BY created_at DESC').all();
    return rows.map((r) => this.rowToEvalCase(r));
  }
}
