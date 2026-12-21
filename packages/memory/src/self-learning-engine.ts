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
export type LessonStatus = 'pending_review' | 'accepted' | 'dismissed' | 'quarantined';
export type LessonDecisionAction = 'accept_lesson' | 'dismiss_lesson' | 'approve_skill' | 'allow_training' | 'withdraw';

export const LESSON_QUARANTINED_CODE = 'LESSON_QUARANTINED' as const;

export interface LessonRecord {
  id: string;
  title: string;
  summary: string;
  scopePaths: string[];
  sourceEventId: string;
  triggerKind: 'task_retry_resolved' | 'sandbox_undo' | 'pr_merge' | 'user_correction';
  verifiedOutcome: boolean;
  status: LessonStatus;
  memoryAccepted: boolean;
  skillApproved: boolean;
  trainingAllowed: boolean;
  exportAllowed: boolean;
  modelDigestAtCapture?: string;
  createdAt: string;
  decidedAt: string | null;
}

export interface LessonProposalInput {
  title: string;
  summary: string;
  scopePaths?: string[];
  sourceEventId: string;
  triggerKind: LessonRecord['triggerKind'];
  verifiedOutcome: boolean;
  modelDigestAtCapture?: string;
}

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

      CREATE TABLE IF NOT EXISTS learning_lessons (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        scope_paths_json TEXT NOT NULL DEFAULT '[]',
        source_event_id TEXT NOT NULL,
        trigger_kind TEXT NOT NULL,
        verified_outcome INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'quarantined',
        memory_accepted INTEGER NOT NULL DEFAULT 0,
        skill_approved INTEGER NOT NULL DEFAULT 0,
        training_allowed INTEGER NOT NULL DEFAULT 0,
        export_allowed INTEGER NOT NULL DEFAULT 0,
        model_digest_at_capture TEXT,
        created_at TEXT NOT NULL,
        decided_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_learning_lessons_status ON learning_lessons(status);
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

  private static rowToLesson(r: Record<string, unknown>): LessonRecord {
    return {
      id: String(r.id),
      title: String(r.title),
      summary: String(r.summary),
      scopePaths: JSON.parse(String(r.scope_paths_json || '[]')) as string[],
      sourceEventId: String(r.source_event_id),
      triggerKind: String(r.trigger_kind) as LessonRecord['triggerKind'],
      verifiedOutcome: Number(r.verified_outcome) === 1,
      status: String(r.status) as LessonStatus,
      memoryAccepted: Number(r.memory_accepted) === 1,
      skillApproved: Number(r.skill_approved) === 1,
      trainingAllowed: Number(r.training_allowed) === 1,
      exportAllowed: Number(r.export_allowed) === 1,
      ...(r.model_digest_at_capture ? { modelDigestAtCapture: String(r.model_digest_at_capture) } : {}),
      createdAt: String(r.created_at),
      decidedAt: r.decided_at ? String(r.decided_at) : null,
    };
  }

  /**
   * Records a proposed lesson with all four decision flags strictly `false`.
   * Unverified generated material (`verifiedOutcome !== true`) is quarantined and cannot be recalled or trained.
   */
  public recordLessonProposal(input: LessonProposalInput): LessonRecord {
    const now = new Date().toISOString();
    const id = `lesson_${randomBytes(6).toString('hex')}`;
    const title = redactSensitiveText(input.title).text.trim().slice(0, 200);
    const summary = redactSensitiveText(input.summary).text.trim().slice(0, 2000);
    const scopePaths = (input.scopePaths ?? []).map((p) => p.replace(/\\/g, '/').trim()).filter(Boolean);
    const verified = input.verifiedOutcome === true;
    const status: LessonStatus = verified ? 'pending_review' : 'quarantined';
    this.db
      .prepare(
        `INSERT INTO learning_lessons
         (id, title, summary, scope_paths_json, source_event_id, trigger_kind, verified_outcome, status, memory_accepted, skill_approved, training_allowed, export_allowed, model_digest_at_capture, created_at, decided_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?, NULL)`,
      )
      .run(
        id,
        title,
        summary,
        JSON.stringify(scopePaths),
        String(input.sourceEventId ?? '').trim(),
        input.triggerKind,
        verified ? 1 : 0,
        status,
        input.modelDigestAtCapture ?? null,
        now,
      );
    return SelfLearningEngine.rowToLesson(this.db.prepare('SELECT * FROM learning_lessons WHERE id = ?').get(id)!);
  }

  /**
   * Independent owner decisions: accepting a lesson never grants skill, training, or export rights.
   * Quarantined lessons cannot be activated without independent verification first.
   */
  public decideLesson(lessonId: string, action: LessonDecisionAction): LessonRecord {
    const row = this.db.prepare('SELECT * FROM learning_lessons WHERE id = ?').get(lessonId);
    if (!row) throw new Error(`Lesson '${lessonId}' not found.`);
    const current = SelfLearningEngine.rowToLesson(row);
    if ((!current.verifiedOutcome || current.status === 'quarantined') && (action === 'accept_lesson' || action === 'approve_skill' || action === 'allow_training')) {
      const err = new Error(`Lesson '${lessonId}' is quarantined (unverified outcome) and cannot be activated.`) as Error & { code: string };
      err.code = LESSON_QUARANTINED_CODE;
      throw err;
    }
    if (current.status === 'dismissed' && action === 'allow_training') {
      throw new Error(`Lesson '${lessonId}' is dismissed and cannot be enabled for training.`);
    }
    const now = new Date().toISOString();
    let status = current.status;
    let memoryAccepted = current.memoryAccepted;
    let skillApproved = current.skillApproved;
    let trainingAllowed = current.trainingAllowed;
    let exportAllowed = current.exportAllowed;
    switch (action) {
      case 'accept_lesson':
        status = 'accepted';
        memoryAccepted = true;
        break;
      case 'dismiss_lesson':
        status = 'dismissed';
        memoryAccepted = false;
        break;
      case 'approve_skill':
        skillApproved = true;
        break;
      case 'allow_training':
        trainingAllowed = true;
        break;
      case 'withdraw':
        status = 'dismissed';
        memoryAccepted = false;
        skillApproved = false;
        trainingAllowed = false;
        exportAllowed = false;
        break;
    }
    this.db
      .prepare(
        `UPDATE learning_lessons
         SET status = ?, memory_accepted = ?, skill_approved = ?, training_allowed = ?, export_allowed = ?, decided_at = ?
         WHERE id = ?`,
      )
      .run(status, memoryAccepted ? 1 : 0, skillApproved ? 1 : 0, trainingAllowed ? 1 : 0, exportAllowed ? 1 : 0, now, lessonId);
    return SelfLearningEngine.rowToLesson(this.db.prepare('SELECT * FROM learning_lessons WHERE id = ?').get(lessonId)!);
  }

  public listLessons(status?: LessonStatus): LessonRecord[] {
    const rows = status
      ? this.db.prepare('SELECT * FROM learning_lessons WHERE status = ? ORDER BY created_at DESC').all(status)
      : this.db.prepare('SELECT * FROM learning_lessons ORDER BY created_at DESC').all();
    return rows.map((r) => SelfLearningEngine.rowToLesson(r));
  }

  /** Recalls ONLY explicitly accepted, memory-enabled lessons matching the requested scope paths. */
  public recallApprovedLessonsForThread(scopePaths?: string[], limit = 10): LessonRecord[] {
    return SelfLearningEngine.readApprovedLessons(this.db, scopePaths, limit);
  }

  /** Read-only relay access. Never initialize a missing workspace DB or migrate an older one. */
  static readThreadLessons(dbPath: string, scopePaths: string[], limit: number): LessonRecord[] {
    const { DatabaseSync } = require('node:sqlite') as {
      DatabaseSync: new (path: string, options: { readOnly: boolean }) => DatabaseSyncLike;
    };
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='learning_lessons'").get()) return [];
      return SelfLearningEngine.readApprovedLessons(db, scopePaths, limit);
    } finally { db.close(); }
  }

  private static readApprovedLessons(db: DatabaseSyncLike, scopePaths?: string[], limit = 10): LessonRecord[] {
    if (!Number.isSafeInteger(limit) || limit <= 0) return [];
    const rows = db
      .prepare(`SELECT * FROM learning_lessons WHERE status = 'accepted' AND verified_outcome = 1 AND memory_accepted = 1 ORDER BY decided_at DESC, created_at DESC`)
      .all();
    const scope = (path: string) => path.replace(/\\/g, '/').trim().replace(/\/+$/, '');
    const normalizedFilter = (scopePaths ?? []).map(scope).filter(Boolean);
    const matches: LessonRecord[] = [];
    for (const r of rows) {
      const lesson = SelfLearningEngine.rowToLesson(r);
      if (lesson.scopePaths.length === 0) {
        matches.push(lesson);
      } else if (lesson.scopePaths.map(scope).some(sp => sp && normalizedFilter.some(fp => fp === sp || fp.startsWith(sp + '/')))) {
        matches.push(lesson);
      }
      if (matches.length >= limit) break;
    }
    return matches;
  }
}
