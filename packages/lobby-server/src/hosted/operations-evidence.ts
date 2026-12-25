// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Authoritative Hosted Operations Evidence Verifier.
 *
 * Replaces heuristic GitHub check-run-name conversion with strict, fail-closed evidence:
 *  1. Direct `hosted-run` execution evidence recorded on a succeeded `HostedRun` for exact `commitSha`.
 *  2. Authoritative GitHub Actions workflow-YAML-at-SHA command-to-check mapping:
 *     - Reads `.github/workflows/*.yml|*.yaml` at the EXACT `targetCommitSha` (never floating `main`).
 *     - Matches completed `success` GitHub Actions check runs (`head_sha === targetCommitSha`,
 *       `app_slug === 'github-actions'` when reported) to the exact workflow job definition.
 *     - Verifies an active, unskipped, non-`continue-on-error` step executes the exact mandatory
 *       repository command WITHOUT exit-code suppression (`|| true`, `|| :`, `exit 0`, `set +e`,
 *       comments, or `echo` spoofing).
 *     - Fails closed (emits zero `testRuns`) for any arbitrary or unmapped check name!
 */

import { createHash } from 'node:crypto';
import type {
  DeliveryWorkflowRecord,
  VerifiedCiCheckEvidence,
  VerifiedPrEvidence,
  VerifiedTestRunEvidence,
} from '@agent-os-protocol/protocol-core';
import type { HostedState } from './hosted-state.js';

export interface GitHubCheckRunInfo {
  id?: number;
  name: string;
  status: string;
  conclusion: string | null;
  html_url: string | null;
  head_sha?: string | null;
  completed_at?: string | null;
  app_slug?: string | null;
  output_title?: string | null;
  output_summary?: string | null;
}

export interface OperationsEvidenceGitHubClient {
  owner: string;
  repo: string;
  getCheckRunsForRef(ref: string): Promise<{
    status: 'queued' | 'in_progress' | 'completed' | 'none';
    conclusion: 'success' | 'failure' | null;
    total: number;
    runs: GitHubCheckRunInfo[];
  }>;
  listTreePaths(ref?: string): Promise<Set<string>>;
  readFile(path: string, ref?: string): Promise<string>;
  getPullRequest(number: number): Promise<{
    merged: boolean;
    state: string;
    base_ref: string | null;
    head_sha: string | null;
    mergeable: boolean | null;
    draft: boolean;
    html_url: string | null;
  }>;
  getReviewRevisions(number: number): Promise<{ base: string; head: string }>;
}

export interface ParsedWorkflowStep {
  ifExpr?: string;
  continueOnError: boolean;
  runScript?: string;
}

export interface ParsedWorkflowJob {
  jobId: string;
  jobName: string;
  hasMatrix: boolean;
  ifExpr?: string;
  continueOnError: boolean;
  steps: ParsedWorkflowStep[];
}

export interface ParsedWorkflowDefinition {
  workflowPath: string;
  workflowDigest: string;
  workflowName?: string;
  jobs: ParsedWorkflowJob[];
}

function unquoteYamlScalar(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function normalizeShellCommand(cmd: string): string {
  return cmd.trim().replace(/\s+/g, ' ');
}

function stripInlineShellComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function hasErrorSuppression(segment: string): boolean {
  return (
    /\|\|\s*(?:true|:|exit\s+0)\b/i.test(segment) ||
    /;\s*(?:true|exit\s+0)\s*$/i.test(segment) ||
    /\bset\s+\+e\b/i.test(segment) ||
    /\bset\s+\+o\s+errexit\b/i.test(segment)
  );
}

/**
 * Extracts actual executed command segments from a step's shell `run:` script.
 * Rejects commented lines, `echo`/`printf` strings, `set +e` scripts, and `|| true` / `exit 0` bypasses.
 */
export function extractActiveShellCommands(runScript: string): string[] {
  const rawLines = runScript.replace(/\r\n/g, '\n').split('\n');
  // Fail closed if the step disables errexit (`set +e`) anywhere in the script
  for (const rawLine of rawLines) {
    const cleaned = stripInlineShellComment(rawLine).trim();
    if (/\bset\s+\+e\b/i.test(cleaned) || /\bset\s+\+o\s+errexit\b/i.test(cleaned)) {
      return [];
    }
  }

  const commands: string[] = [];
  for (const rawLine of rawLines) {
    const cleaned = stripInlineShellComment(rawLine).trim();
    if (!cleaned) continue;
    // Reject the entire line if it uses `|| true` / `|| :` / `|| exit 0` / `; exit 0` error suppression
    if (hasErrorSuppression(cleaned)) continue;
    // Split on top-level `&&` or `;` outside quotes
    const segments: string[] = [];
    let buf = '';
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < cleaned.length; i += 1) {
      const ch = cleaned[i]!;
      const next = cleaned[i + 1];
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        buf += ch;
      } else if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        buf += ch;
      } else if (!inSingle && !inDouble && ch === '&' && next === '&') {
        segments.push(buf);
        buf = '';
        i += 1;
      } else if (!inSingle && !inDouble && ch === ';') {
        segments.push(buf);
        buf = '';
      } else {
        buf += ch;
      }
    }
    if (buf.trim()) segments.push(buf);

    for (const seg of segments) {
      const norm = normalizeShellCommand(seg);
      if (!norm) continue;
      // Never treat `echo ...` or `printf ...` as executing a command
      if (/^(?:echo|printf)\b/i.test(norm)) continue;
      // Strip optional leading POSIX env var assignments (`FOO=bar npm test` -> `npm test`)
      const withoutEnv = norm.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)+/, '').trim();
      if (withoutEnv) commands.push(withoutEnv);
      if (withoutEnv !== norm) commands.push(norm);
    }
  }
  return commands;
}

function isStepConditionProvenForCheck(ifExpr: string | undefined, checkRunName: string): boolean {
  if (!ifExpr || !ifExpr.trim()) return true;
  const cleaned = ifExpr.trim().replace(/^\$\{\{\s*|\s*\}\}$/g, '').trim();
  if (!cleaned) return true;
  if (/^true$/i.test(cleaned) || /^success\(\)$/i.test(cleaned)) return true;
  if (/^false$/i.test(cleaned) || /\bfailure\(\)/i.test(cleaned) || /\bcancelled\(\)/i.test(cleaned)) {
    return false;
  }
  // Allow explicit runner.os guard ONLY when the check run name proves that OS matrix leg ran
  const osMatch = cleaned.match(/^runner\.os\s*==\s*['"](Linux|Windows|macOS)['"]$/i);
  if (osMatch) {
    const targetOs = osMatch[1]!.toLowerCase();
    const lc = checkRunName.toLowerCase();
    if (targetOs === 'linux') return /\b(ubuntu|linux)\b/.test(lc);
    if (targetOs === 'windows') return /\b(windows|win32)\b/.test(lc);
    if (targetOs === 'macos') return /\b(macos|darwin|osx)\b/.test(lc);
  }
  // Fail closed on arbitrary unknown `if:` conditions because the step may have been skipped!
  return false;
}

/**
 * Parses a GitHub Actions workflow YAML file (zero external dependencies, fail-closed) to extract
 * job definitions and their step `run:` scripts.
 */
export function extractWorkflowJobCommands(yamlText: string, workflowPath: string): ParsedWorkflowDefinition {
  const workflowDigest = createHash('sha256').update(yamlText, 'utf8').digest('hex');
  const lines = yamlText.replace(/\r\n/g, '\n').split('\n');
  let workflowName: string | undefined;
  const jobs: ParsedWorkflowJob[] = [];

  let inJobs = false;
  let jobsIndent = -1;
  let jobKeyIndent = -1;
  let currentJob: ParsedWorkflowJob | null = null;
  let jobFieldIndent = -1;
  let inStrategy = false;
  let strategyIndent = -1;
  let inSteps = false;
  let stepsIndent = -1;
  let currentStep: ParsedWorkflowStep | null = null;
  let stepItemIndent = -1;
  let stepFieldIndent = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!;
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    const trimmed = raw.trim();

    if (indent === 0) {
      inStrategy = false;
      inSteps = false;
      currentJob = null;
      currentStep = null;
      jobKeyIndent = -1;
      jobFieldIndent = -1;
      if (trimmed.startsWith('name:')) {
        workflowName = unquoteYamlScalar(trimmed.slice('name:'.length));
        inJobs = false;
      } else if (/^jobs\s*:\s*$/.test(trimmed)) {
        inJobs = true;
        jobsIndent = 0;
      } else {
        inJobs = false;
      }
      continue;
    }

    if (!inJobs) continue;

    // Detect a new job key under `jobs:` strictly at `jobKeyIndent`
    if (jobKeyIndent === -1 || indent === jobKeyIndent) {
      const jobKeyMatch = trimmed.match(/^([A-Za-z0-9_-]+)\s*:\s*$/);
      if (jobKeyMatch && indent > jobsIndent) {
        jobKeyIndent = indent;
        currentJob = {
          jobId: jobKeyMatch[1]!,
          jobName: jobKeyMatch[1]!,
          hasMatrix: false,
          continueOnError: false,
          steps: [],
        };
        jobs.push(currentJob);
        jobFieldIndent = -1;
        inStrategy = false;
        inSteps = false;
        currentStep = null;
        stepItemIndent = -1;
        stepFieldIndent = -1;
        continue;
      }
    }

    if (!currentJob || indent <= jobKeyIndent) continue;
    if (jobFieldIndent === -1) jobFieldIndent = indent;

    // Track exiting `strategy:` or `steps:` when indentation returns to job-field level
    if (inStrategy && indent <= strategyIndent) inStrategy = false;
    if (inSteps && indent <= stepsIndent && !trimmed.startsWith('-')) {
      inSteps = false;
      currentStep = null;
      stepItemIndent = -1;
      stepFieldIndent = -1;
    }

    if (inStrategy) {
      if (/^matrix\s*:/.test(trimmed)) currentJob.hasMatrix = true;
      continue;
    }

    if (inSteps) {
      const isNewStepItem = trimmed.startsWith('- ') || trimmed === '-';
      if (isNewStepItem && (stepItemIndent === -1 || indent === stepItemIndent)) {
        stepItemIndent = indent;
        stepFieldIndent = -1;
        currentStep = { continueOnError: false };
        currentJob.steps.push(currentStep);
        const afterDash = trimmed.slice(1).trim();
        if (afterDash) {
          stepFieldIndent = indent + 2;
          i = parseStepField(lines, i, stepFieldIndent, afterDash, currentStep);
        }
        continue;
      }
      if (currentStep && indent > stepItemIndent) {
        if (stepFieldIndent === -1) stepFieldIndent = indent;
        // Only parse direct step-level keys (`if:`, `continue-on-error:`, `run:`), never nested `env:`/`with:` keys!
        if (indent === stepFieldIndent) {
          i = parseStepField(lines, i, indent, trimmed, currentStep);
        }
        continue;
      }
    }

    // Job-level fields (`name:`, `if:`, `continue-on-error:`, `strategy:`, `steps:`)
    if (indent === jobFieldIndent && !inSteps) {
      if (trimmed.startsWith('name:')) {
        currentJob.jobName = unquoteYamlScalar(trimmed.slice('name:'.length));
      } else if (trimmed.startsWith('if:')) {
        currentJob.ifExpr = unquoteYamlScalar(trimmed.slice('if:'.length));
      } else if (trimmed.startsWith('continue-on-error:')) {
        currentJob.continueOnError = /^true$/i.test(unquoteYamlScalar(trimmed.slice('continue-on-error:'.length)));
      } else if (/^strategy\s*:/.test(trimmed)) {
        inStrategy = true;
        strategyIndent = indent;
      } else if (/^steps\s*:/.test(trimmed)) {
        inSteps = true;
        stepsIndent = indent;
        stepItemIndent = -1;
        currentStep = null;
      }
    }
  }

  return { workflowPath, workflowDigest, workflowName, jobs };
}

function parseStepField(
  lines: readonly string[],
  lineIdx: number,
  fieldIndent: number,
  trimmedField: string,
  step: ParsedWorkflowStep,
): number {
  if (trimmedField.startsWith('if:')) {
    step.ifExpr = unquoteYamlScalar(trimmedField.slice('if:'.length));
    return lineIdx;
  }
  if (trimmedField.startsWith('continue-on-error:')) {
    step.continueOnError = /^true$/i.test(unquoteYamlScalar(trimmedField.slice('continue-on-error:'.length)));
    return lineIdx;
  }
  if (trimmedField.startsWith('run:')) {
    const rest = trimmedField.slice('run:'.length).trim();
    if (/^[|>][+-]?$/.test(rest)) {
      const blockLines: string[] = [];
      let blockIndent = -1;
      let j = lineIdx + 1;
      while (j < lines.length) {
        const nextRaw = lines[j]!;
        if (!nextRaw.trim()) {
          blockLines.push('');
          j += 1;
          continue;
        }
        const nextIndent = nextRaw.length - nextRaw.trimStart().length;
        if (nextIndent <= fieldIndent) break;
        if (blockIndent === -1) blockIndent = nextIndent;
        blockLines.push(nextRaw.slice(Math.min(blockIndent, nextIndent)));
        j += 1;
      }
      step.runScript = rest.startsWith('>') ? blockLines.join(' ') : blockLines.join('\n');
      return j - 1;
    }
    step.runScript = unquoteYamlScalar(rest);
  }
  return lineIdx;
}

export function matchCheckRunToWorkflowJob(
  checkRunName: string,
  wf: ParsedWorkflowDefinition,
): ParsedWorkflowJob | null {
  const name = checkRunName.trim();
  if (!name) return null;
  for (const job of wf.jobs) {
    const candidates = new Set<string>([job.jobName, job.jobId]);
    if (wf.workflowName) {
      candidates.add(`${wf.workflowName} / ${job.jobName}`);
      candidates.add(`${wf.workflowName} / ${job.jobId}`);
    }
    for (const c of candidates) {
      if (name === c) return job;
      if (job.hasMatrix && name.startsWith(`${c} (`) && name.endsWith(')')) return job;
    }
  }
  return null;
}

/**
 * Resolves authoritative Hosted Operations Evidence for `targetCommitSha`:
 *  - Collects direct `hosted-run` command evidence matching exact `targetCommitSha`.
 *  - Queries GitHub check-runs & PR status on exact `targetCommitSha`.
 *  - Maps completed `success` GitHub Actions check runs ONLY via `.github/workflows/*.yml|*.yaml`
 *    read at exact `targetCommitSha`, proving active unskipped steps actually ran each mandatory command.
 */
export async function resolveAuthoritativeHostedOperationsEvidence(input: {
  hostedState: HostedState;
  workflow: DeliveryWorkflowRecord;
  targetCommitSha: string;
  prNumber?: number;
  githubClient?: OperationsEvidenceGitHubClient | null;
  nowIso?: string;
}): Promise<{
  testRuns: VerifiedTestRunEvidence[];
  ciCheck: VerifiedCiCheckEvidence | null;
  prStatus: VerifiedPrEvidence | null;
}> {
  const targetSha = input.targetCommitSha.trim().toLowerCase();
  const nowIso = input.nowIso ?? new Date().toISOString();
  const testRuns: VerifiedTestRunEvidence[] = [];
  let ciCheck: VerifiedCiCheckEvidence | null = null;
  let prStatus: VerifiedPrEvidence | null = null;

  // 1. Direct succeeded HostedRun test evidence recorded on exact targetCommitSha
  for (const run of input.hostedState.runs ?? []) {
    if (run.state !== 'succeeded' || !run.artifacts) continue;
    const art = run.artifacts as unknown as Record<string, unknown>;
    const runSha = String(art.commitSha ?? art.commit_sha ?? '').trim().toLowerCase();
    if (runSha && runSha === targetSha && Array.isArray(art.testRuns)) {
      for (const tr of art.testRuns as Array<Record<string, unknown>>) {
        testRuns.push({
          command: String(tr.command ?? ''),
          exitCode: Number(tr.exitCode ?? 1),
          commitSha: runSha,
          executedAt: String(tr.executedAt ?? new Date(run.started).toISOString()),
          verifiedBy: 'hosted-run',
          mappingSource: 'hosted-run-direct',
          outputDigest: String(tr.outputDigest ?? createHash('sha256').update(JSON.stringify(tr)).digest('hex')),
        });
      }
    }
  }

  // 2. Authoritative GitHub API check-runs + workflow-at-SHA command mapping + PR status
  const client = input.githubClient;
  if (client && targetSha) {
    const checks = await client.getCheckRunsForRef(targetSha).catch(() => null);
    if (checks && checks.total > 0) {
      const hasPending =
        checks.status === 'in_progress' ||
        checks.status === 'queued' ||
        checks.runs.some((r) => r.status !== 'completed');
      const failedChecks = checks.runs
        .filter((r) => r.status === 'completed' && r.conclusion !== 'success' && r.conclusion !== 'neutral' && r.conclusion !== 'skipped')
        .map((r) => r.name);
      const passedSuccessChecks = checks.runs.filter((r) => {
        if (r.status !== 'completed' || r.conclusion !== 'success') return false;
        if (r.head_sha && r.head_sha.trim().toLowerCase() !== targetSha) return false;
        if (r.app_slug && r.app_slug.trim().toLowerCase() !== 'github-actions') return false;
        return true;
      });
      const anySuccess = checks.runs.some((r) => r.status === 'completed' && r.conclusion === 'success');
      const status = hasPending
        ? 'pending'
        : failedChecks.length > 0 || checks.conclusion === 'failure'
          ? 'failure'
          : anySuccess
            ? 'success'
            : 'unknown';

      ciCheck = {
        commitSha: targetSha,
        status,
        checkCount: checks.total,
        ...(failedChecks.length > 0 ? { failedChecks } : {}),
        url: `https://github.com/${client.owner}/${client.repo}/commit/${targetSha}/checks`,
        fetchedAt: nowIso,
        verifiedSource: 'github-api',
      };

      // Map passing GitHub Actions check runs ONLY via actual `.github/workflows/*.yml|*.yaml` at exact `targetSha`!
      const requiredCommands = (input.workflow.inception.verificationCommands ?? [])
        .map((c) => normalizeShellCommand(c))
        .filter(Boolean);
      if (status === 'success' && passedSuccessChecks.length > 0 && requiredCommands.length > 0) {
        const treePaths = await client.listTreePaths(targetSha).catch(() => new Set<string>());
        const workflowPaths = [...treePaths]
          .filter((p) => /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(p))
          .sort()
          .slice(0, 32);

        const parsedWorkflows: ParsedWorkflowDefinition[] = [];
        for (const wfPath of workflowPaths) {
          const content = await client.readFile(wfPath, targetSha).catch(() => null);
          if (typeof content === 'string' && content.trim()) {
            parsedWorkflows.push(extractWorkflowJobCommands(content, wfPath));
          }
        }

        const recordedCmds = new Set<string>();
        for (const runCheck of passedSuccessChecks) {
          for (const wfDef of parsedWorkflows) {
            const matchedJob = matchCheckRunToWorkflowJob(runCheck.name, wfDef);
            if (!matchedJob) continue;
            if (matchedJob.continueOnError) continue;
            if (!isStepConditionProvenForCheck(matchedJob.ifExpr, runCheck.name)) continue;

            const executedCommands = new Set<string>();
            for (const step of matchedJob.steps) {
              if (step.continueOnError || !step.runScript) continue;
              if (!isStepConditionProvenForCheck(step.ifExpr, runCheck.name)) continue;
              for (const cmd of extractActiveShellCommands(step.runScript)) {
                executedCommands.add(cmd);
              }
            }

            for (const reqCmd of requiredCommands) {
              if (recordedCmds.has(reqCmd)) continue;
              if (!executedCommands.has(reqCmd)) continue;
              recordedCmds.add(reqCmd);
              testRuns.push({
                command: reqCmd,
                exitCode: 0,
                commitSha: targetSha,
                executedAt: runCheck.completed_at || nowIso,
                verifiedBy: 'ci-check-run',
                mappingSource: 'github-actions-workflow-at-sha',
                workflowPath: wfDef.workflowPath,
                workflowDigest: wfDef.workflowDigest,
                jobId: matchedJob.jobId,
                checkRunName: runCheck.name,
                ...(typeof runCheck.id === 'number' ? { checkRunId: runCheck.id } : {}),
                outputDigest: createHash('sha256')
                  .update(
                    `${targetSha}:${wfDef.workflowPath}:${wfDef.workflowDigest}:${matchedJob.jobId}:${runCheck.id ?? runCheck.name}:${reqCmd}:success`,
                  )
                  .digest('hex'),
              });
            }
          }
        }
      }
    }

    if (input.prNumber) {
      const [pr, revs] = await Promise.all([
        client.getPullRequest(input.prNumber).catch(() => null),
        client.getReviewRevisions(input.prNumber).catch(() => null),
      ]);
      if (pr && revs) {
        const canonicalPrUrl =
          pr.html_url && pr.html_url.startsWith(`https://github.com/${client.owner}/${client.repo}/pull/`)
            ? pr.html_url
            : `https://github.com/${client.owner}/${client.repo}/pull/${input.prNumber}`;
        prStatus = {
          prUrl: canonicalPrUrl,
          prNumber: input.prNumber,
          headSha: revs.head.toLowerCase(),
          baseBranch: pr.base_ref || 'main',
          state: pr.merged ? 'merged' : pr.state === 'open' ? 'open' : 'closed',
          mergeable: Boolean(pr.merged || (pr.state === 'open' && !pr.draft && pr.mergeable === true)),
          fetchedAt: nowIso,
          verifiedSource: 'github-api',
        };
      }
    }
  }

  return { testRuns, ciCheck, prStatus };
}
