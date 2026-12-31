// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 47 / Sprint 47.0.0 (WP-B) — Desktop Workbench First-Class Projects Workspace (`DESIGN.md`).
 *
 * Mirrors Hosted Panel Projects natively inside `Work & Threads` without cloning third-party layouts:
 * - Left pane: Workspace-pinned Project list with search, status/Boss/visibility badges, and "+ New Project".
 * - Right pane: Project Header (Name, Goal, Appointed Boss, Active Roster chips, Worker cap, $0/cost
 *   boundary, "Desktop local · stops on close/sleep" continuation badge, 1-click Pause/Resume/Complete/Archive)
 *   + Root Thread centerpiece + Child Threads + Durable Outbox / DAG Workers + Scoped Requests & DecisionReceipts.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Archive,
  BookOpen,
  CheckCircle2,
  Database,
  FolderKanban,
  GitBranch,
  MessageSquare,
  PauseCircle,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  ShieldAlert,
} from 'lucide-react';
import { WorktreeReviewPane } from '../components/WorktreeReviewPane';
import {
  answerWorkbenchProjectRequest,
  extractErrorMessage,
  fetchJson,
  triageWorkbenchProjectRequest,
  type ProcessFlowNodeView,
  type ProcessFlowReviewView,
  type WorkspaceInfo,
} from '../api';
import { ProcessFlowCanvas } from './ProcessFlowCanvas';

export interface DesktopProjectSummary {
  project_id: string;
  lobby_id: string;
  name: string;
  goal: string;
  description?: string;
  visibility: 'private' | 'public_redacted';
  status: 'active' | 'paused' | 'completed' | 'archived';
  revision: number;
  boss_agent_id?: string | null;
  selected_roster_ids: string[];
  root_thread_id: string;
  limits: {
    maxActiveWorkers: number;
    maxChildThreads: number;
    maxChildThreadDepth: number;
    maxConcurrentWorktrees: number;
  };
  updated_at: string;
  created_at: string;
}

export interface DesktopProjectBoard {
  worktree_profiles?: Record<string, { id: string; label: string }>;
  project: DesktopProjectSummary;
  rootThread: { threadId: string; title: string; messages?: Array<{ id: string; role: string; content: string; createdAt: string }> } | null;
  childThreads: Array<{ threadId: string; title: string; messages?: Array<{ id: string; content: string }>; assignedAgents?: string[]; branch?: string | null; workspaceMode?: string; threadDepth?: number; linkedTaskId?: string | null }>;
  outbox: Array<{
    operation_id: string;
    child_thread_id: string;
    work_unit_id: string;
    task_id: string;
    deliverable_kind: string;
    assignee_agent_id: string;
    reviewer_agent_id?: string | null;
    status: string;
    assignment_revision: number;
    runtime_session_id?: string | null;
    execution_mode?: 'draft_proposal' | 'isolated_worktree';
    tested_tree_sha256?: string | null;
    reviewed_selection_digest?: string | null;
    pr_number?: number | null;
    pr_url?: string | null;
    delivery_record_id?: string | null;
    reconciliation_required?: boolean;
    requires_worktree: boolean;
    worktree_branch?: string | null;
    continuation_boundary: string;
    provider_profile: string;
    billing_mode: string;
    local_only: boolean;
    estimated_cost_usd: number;
    blocked_reason?: string | null;
    disposition?: string;
    requires_human_approval?: boolean;
    evidence?: {
      artifact_refs?: string[];
      summary: string;
      output_digest: string;
      verified_tests_passed?: boolean;
      verification_provenance?: 'aos_verified' | 'ci_observed' | 'worker_reported' | 'legacy_worker_reported' | null;
      tested_tree_sha256?: string | null;
      review_verdict?: string;
    } | null;
  }>;
  requests: Array<{
    request_id: string;
    category: string;
    title: string;
    description: string;
    status: string;
    agent_id: string;
    terms_digest: string;
    decision_receipt?: unknown;
    created_at: string;
  }>;
  completionReadiness: {
    ready: boolean;
    blocking_work_units: string[];
    blocking_requests: string[];
    reason?: string;
  };
  continuationBoundary: string;
}

export interface ProjectsWorkspaceViewProps {
  workspace: WorkspaceInfo | null;
  draft?: { name: string; goal: string; assigned: boolean } | null;
  initialSurfaceView?: 'workspace' | 'flow';
  backgroundPaused?: boolean;
  onDraftOpened?: () => void;
  onOpenThread?: (threadId: string) => void;
  onOpenWallet?: () => void;
  onEmergencyPause?: () => void;
  onStatus?: (msg: string) => void;
  onError?: (msg: string | null) => void;
}

function WorkerHandoffRecoveryPane({
  endpoint,
  assignmentRevision,
  rosterIds,
  assigneeId,
  onCommitted,
}: {
  endpoint: string;
  assignmentRevision: number;
  rosterIds: string[];
  assigneeId: string;
  onCommitted: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [recovery, setRecovery] = useState<{
    reconciliationRequired: boolean;
    lastConfirmedEdit: {summary: string};
    lastVerifiedTest: {provenance: string; passed: boolean | null};
    remainingAllowanceUsd: {value: number | null; freshness: string};
    unconfirmedExternalActions: {actionId: string; reconciliationHint: string}[];
    quotaWindow: { freshness: string; resetAt: string | null };
    choices: Array<{
      id: string;
      label: string;
      available: boolean;
      blockedCode?: string;
      reason: string;
      eligibleTargets?: Array<{ agentId?: string; runtimeId: string; model?: string; label: string; billingMode: string; isLocalOnly: boolean }>;
    }>;
  } | null>(null);
  const [preview, setPreview] = useState<{
    previewDigest: string;
    purpose: string;
    targetAgentId: string;
    targetRuntimeId: string;
    targetModel: string | null;
    structuredBrief: string;
    redactedExcerpts: {relativePath: string; excerpt: string}[];
    resumeNegotiation: { mode: string; reason: string };
    filesLeavingDevice: string[];
    totalOutboundBytes: number;
    billingDelta: { disclosure: string; billingModeChanged: boolean };
    missingCapabilities: string[];
  } | null>(null);
  const [targetAgent, setTargetAgent] = useState(assigneeId);
  const [purpose, setPurpose] = useState<'continue_work' | 'cross_provider_review'>('continue_work');
  const [committedMsg, setCommittedMsg] = useState('');

  const loadRecovery = async () => {
    setLoading(true);
    setError('');
    setPreview(null);
    setCommittedMsg('');
    try {
      const data = await fetchJson<{ ok: boolean; recovery: typeof recovery }>(`${endpoint}/recovery`);
      setRecovery(data.recovery);
      const first = data.recovery?.choices.find(c => c.available && c.eligibleTargets?.length)?.eligibleTargets?.[0];
      if (first?.agentId) setTargetAgent(first.agentId);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const handleToggle = () => {
    const next = !open;
    setOpen(next);
    if (next) void loadRecovery();
  };

  const handlePreview = async (target: { runtimeId: string; model?: string; billingMode: string; isLocalOnly: boolean }) => {
    setLoading(true);
    setError('');
    setCommittedMsg('');
    try {
      const data = await fetchJson<{ ok: boolean; preview: typeof preview }>(`${endpoint}/handoff-preview`, {
        method: 'POST',
        body: JSON.stringify({
          purpose,
          target_agent_id: targetAgent || assigneeId,
          target,
        }),
      });
      setPreview(data.preview);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const handleCommit = async () => {
    if (!preview) return;
    setLoading(true);
    setError('');
    try {
      const data = await fetchJson<{ ok: boolean; handoff: { handoffId: string; targetRuntimeId: string; resumeMode: string } }>(
        `${endpoint}/handoff-commit`,
        {
          method: 'POST',
          body: JSON.stringify({
            confirmed: true,
            preview_digest: preview.previewDigest,
            expected_assignment_revision: assignmentRevision,
          }),
        },
      );
      setRecovery(null);
      setCommittedMsg(`Handoff ${data.handoff.handoffId} committed to ${data.handoff.targetRuntimeId} (${data.handoff.resumeMode}).`);
      setPreview(null);
      await onCommitted();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-w-0 max-w-full">
      <button
        type="button"
        className="wb-btn text-xs"
        data-testid="desktop-handoff-recovery-btn"
        aria-expanded={open}
        disabled={loading}
        onClick={handleToggle}
      >
        {open ? 'Hide Recovery & Handoff' : 'Recovery & Handoff'}
      </button>
      {open && (
        <div
          className="wb-panel-alt mt-2 rounded-lg border p-3 space-y-2 text-xs"
          data-testid="desktop-handoff-recovery-panel"
          onKeyDown={(e) => { if (e.key === 'Escape') setOpen(false); }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <strong>Quota Recovery &amp; Cross-Provider Handoff</strong>
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Handoff purpose"
                className="wb-input text-xs"
                value={purpose}
                disabled={loading}
                onChange={(e) => {setPreview(null); setPurpose(e.target.value === 'cross_provider_review' ? 'cross_provider_review' : 'continue_work');}}
              >
                <option value="continue_work">Continue work in-thread</option>
                <option value="cross_provider_review">Route to independent review</option>
              </select>
              <select
                aria-label="Target specialist agent"
                className="wb-input text-xs"
                value={targetAgent}
                disabled={loading}
                onChange={(e) => {setPreview(null); setTargetAgent(e.target.value);}}
              >
                {rosterIds.map((id) => <option key={id} value={id}>{id}</option>)}
              </select>
            </div>
          </div>
          {error && <p role="alert" className="text-red-400">{error}</p>}
          {committedMsg && <p role="status" className="text-emerald-400">{committedMsg}</p>}
          {recovery && (
            <div className="space-y-2">
              <div className="wb-muted">
                <div>Last edit: {recovery.lastConfirmedEdit.summary}</div>
                <div>Checks: {recovery.lastVerifiedTest.provenance} · {recovery.lastVerifiedTest.passed == null ? 'no verified result' : recovery.lastVerifiedTest.passed ? 'passed' : 'failed'}</div>
                <div>Allowance: {recovery.remainingAllowanceUsd.value ?? 'unknown'} ({recovery.remainingAllowanceUsd.freshness})</div>
                {recovery.unconfirmedExternalActions.map(a => <div key={a.actionId}>{a.reconciliationHint}</div>)}
                Quota reset window: {recovery.quotaWindow.resetAt ?? `unavailable (${recovery.quotaWindow.freshness})`}
                {recovery.reconciliationRequired ? ' · External reconciliation required before handoff.' : ''}
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                {recovery.choices.map((c) => (
                  <div key={c.id} className="wb-panel rounded border p-2 space-y-1">
                    <div className="font-semibold">{c.label}</div>
                    <p className="wb-muted text-[11px]">{c.reason}</p>
                    {c.available && c.eligibleTargets && c.eligibleTargets.filter(t => !t.agentId || t.agentId === targetAgent).map((t) => (
                      <button
                        key={t.runtimeId}
                        type="button"
                        className="wb-btn text-[11px] w-full"
                        disabled={loading}
                        onClick={() => void handlePreview(t)}
                      >
                        Preview {t.label}
                      </button>
                    ))}
                  </div>
                ))}
              </div>
            </div>
          )}
          {preview && (
            <div className="wb-panel rounded border border-sky-500 p-2.5 space-y-1.5" data-testid="desktop-handoff-preview-card">
              <div className="font-semibold">Handoff Preview ({preview.previewDigest.slice(0, 12)})</div>
              <div>Worker: {preview.targetAgentId} · {preview.targetRuntimeId} · {preview.targetModel}</div>
              <pre className="whitespace-pre-wrap break-all">{preview.structuredBrief}</pre>
              {preview.redactedExcerpts.map((e, i) => <pre className="whitespace-pre-wrap break-all" key={i}>{e.relativePath}{'\n'}{e.excerpt}</pre>)}
              <div className="wb-muted">Resume mode: {preview.resumeNegotiation.mode} — {preview.resumeNegotiation.reason}</div>
              <div>Files leaving device: {preview.filesLeavingDevice.length > 0 ? preview.filesLeavingDevice.join(', ') : 'None (0 bytes outbound)'}</div>
              <div>{preview.billingDelta.disclosure}</div>
              <div>Ambient authority inherited: None (0 tokens, 0 wallet grants, 0 hidden reasoning, 0 unspent permissions).</div>
              {preview.missingCapabilities.length > 0 && (
                <div>Missing capabilities: {preview.missingCapabilities.join(', ')}</div>
              )}
              <div className="flex flex-wrap gap-2 pt-1">
                <button type="button" className="wb-btn wb-btn-accent text-xs" disabled={loading} onClick={() => void handleCommit()}>
                  Confirm &amp; Commit Handoff
                </button>
                <button type="button" className="wb-btn text-xs" disabled={loading} onClick={() => setPreview(null)}>
                  Cancel Preview
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function SecondOpinionConsultPane({
  endpoint,
  localOnly,
}: {
  endpoint: string;
  localOnly: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [statusMsg, setStatusMsg] = useState('');
  const [question, setQuestion] = useState('Verify edge cases and failure modes for this patch.');
  const [targetProvider, setTargetProvider] = useState(localOnly ? 'local-ollama' : 'codex-cli');
  const [targetModel, setTargetModel] = useState(localOnly ? 'qwen2.5-coder:7b' : 'gpt-6.3');
  const [advice, setAdvice] = useState('');
  const [dispatchAvailable, setDispatchAvailable] = useState(false);
  const [maxCostUsd, setMaxCostUsd] = useState('0.15');
  const [preview, setPreview] = useState<{
    previewDigest: string;
    destination: { endpointLabel: string; providerId: string; model: string; isCloudDestination: boolean };
    totalOutboundBytes: number;
    filesLeavingDevice: string[];
    estimatedCostUsd: number;
    maxCostUsd: number;
    redactedQuestion: string;
  } | null>(null);

  const handleRenderPreview = async () => {
    setLoading(true);
    setError('');
    setStatusMsg('');
    try {
      setAdvice('');
      const isLocalTarget = targetProvider === 'local-ollama';
      const data = await fetchJson<{ ok: boolean; preview: typeof preview; dispatchAvailable: boolean }>(`${endpoint}/consult-preview`, {
        method: 'POST',
        body: JSON.stringify({
          question,
          target: {
            providerId: targetProvider,
            model: targetModel,
            isLocalOnly: isLocalTarget,
          },
          max_cost_usd: Number(maxCostUsd),
          estimated_cost_usd: isLocalTarget ? 0 : 0.03,
        }),
      });
      setDispatchAvailable(data.dispatchAvailable);
      setPreview(data.preview);
    } catch (err) {
      setPreview(null);
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const handleDecision = async (approved: boolean) => {
    if (!preview) return;
    setLoading(true);
    setError('');
    try {
      const data = await fetchJson<{ ok: boolean; consult: { consultId: string; status: string; sideEffects: string; sanitizedAdviceText: string | null } }>(
        `${endpoint}/consult-decide`,
        {
          method: 'POST',
          body: JSON.stringify({
            approved,
            preview_digest: preview.previewDigest,
            reason: approved ? 'operator_approved_bounded_consult' : 'operator_denied_consult',
          }),
        },
      );
      setAdvice(data.consult.sanitizedAdviceText ?? '');
      setStatusMsg(
        approved
          ? `Bounded consult ${data.consult.consultId} recorded (advisory_only; excluded from Project facts & Forge).`
          : `Consult ${data.consult.consultId} denied — original attempt, diff, and receipts untouched.`,
      );
      setPreview(null);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-w-0 max-w-full">
      <button
        type="button"
        className="wb-btn text-xs"
        data-testid="desktop-consult-preview-btn"
        aria-expanded={open}
        disabled={loading}
        onClick={() => { setOpen(!open); setError(''); setStatusMsg(''); }}
      >
        {open ? 'Hide Second-Opinion Consult' : 'Second-Opinion Consult'}
      </button>
      {open && (
        <div
          className="wb-panel-alt mt-2 rounded-lg border p-3 space-y-2 text-xs"
          data-testid="desktop-consult-panel"
          onKeyDown={(e) => { if (e.key === 'Escape') setOpen(false); }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <strong>Bounded Single-Hop Consultation (Advisory Only)</strong>
            <span className="wb-muted">Max depth 1 · Excluded from Project facts &amp; Forge</span>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <select
              aria-label="Consult target provider"
              className="wb-input text-xs"
              value={targetProvider}
              disabled={loading}
              onChange={(e) => {
                const p = e.target.value;
                setTargetProvider(p);
                setPreview(null);
                setTargetModel(p === 'local-ollama' ? 'qwen2.5-coder:7b' : p === 'codex-cli' ? 'gpt-6.3' : 'claude-opus');
              }}
            >
              <option value="local-ollama">Local Ollama (0 bytes outbound)</option>
              <option value="codex-cli">Codex CLI (cloud)</option>
              <option value="claude-cli">Claude CLI (cloud)</option>
            </select>
            <input
              aria-label="Consult target model"
              className="wb-input text-xs"
              value={targetModel}
              disabled={loading}
              onChange={(e) => {setPreview(null); setTargetModel(e.target.value);}}
            />
            <input
              aria-label="Consult hard cost cap USD"
              className="wb-input text-xs"
              value={maxCostUsd}
              disabled={loading}
              onChange={(e) => {setPreview(null); setMaxCostUsd(e.target.value);}}
              placeholder="Max USD (e.g. 0.15)"
            />
          </div>
          <textarea
            aria-label="Second-opinion question"
            className="wb-input w-full text-xs"
            rows={2}
            value={question}
            disabled={loading}
              onChange={(e) => {setPreview(null); setQuestion(e.target.value);}}
          />
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="wb-btn wb-btn-accent text-xs"
              data-testid="desktop-consult-render-btn"
              disabled={loading || !question.trim()}
              onClick={() => void handleRenderPreview()}
            >
              Render Dry-Run Preview
            </button>
          </div>
          {error && <p role="alert" className="text-red-400">{error}</p>}
          {statusMsg && <p role="status" className="text-emerald-400">{statusMsg}</p>}
          {advice && <div>
            <strong>Unverified advice · Independent checks required</strong>
            <pre className="whitespace-pre-wrap break-all">{advice}</pre>
          </div>}
          {preview && (
            <div className="wb-panel rounded border border-sky-500 p-2.5 space-y-1.5" data-testid="desktop-consult-preview-card">
              <div className="font-semibold">Consult Preview ({preview.previewDigest.slice(0, 12)})</div>
              <div>Destination: {preview.destination.endpointLabel} ({preview.destination.providerId} / {preview.destination.model})</div>
              <div>Outbound payload: {preview.totalOutboundBytes} bytes · Files leaving device: {preview.filesLeavingDevice.length > 0 ? preview.filesLeavingDevice.join(', ') : 'None'}</div>
              <pre className="whitespace-pre-wrap break-all">{preview.redactedQuestion}</pre>
              {!dispatchAvailable && <p>Preview only. No matching provider is configured for this consultation.</p>}
              <div>Cost cap: est ${preview.estimatedCostUsd.toFixed(4)} / max ${preview.maxCostUsd.toFixed(4)}</div>
              <div className="wb-muted">Advisory only: requires independent AOS verification before acceptance; never promoted to Project facts or Forge.</div>
              <div className="flex flex-wrap gap-2 pt-1">
                <button
                  type="button"
                  className="wb-btn wb-btn-accent text-xs"
                  data-testid="desktop-consult-approve-btn"
                  disabled={loading || !dispatchAvailable}
                  onClick={() => void handleDecision(true)}
                >
                  Confirm Bounded Consult
                </button>
                <button
                  type="button"
                  className="wb-btn text-xs"
                  data-testid="desktop-consult-deny-btn"
                  disabled={loading}
                  onClick={() => void handleDecision(false)}
                >
                  Deny (Keep Original Untouched)
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function PluginInstallPreviewPane({ projectId }: { projectId: string }) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [statusMsg, setStatusMsg] = useState('');
  const [manifestJson, setManifestJson] = useState('');
  const [artifactContent, setArtifactContent] = useState('');
  const [preview, setPreview] = useState<{
    packageId: string;
    title: string;
    version: string;
    publisherDid: string;
    publisherTrust: string;
    signatureValid: boolean;
    installAllowed: boolean;
    installBlockReason?: string;
    installPreviewDigest: string;
    artifactSha256: string;
    hooksDigest: string;
    safetyReport: { safe: boolean; safetyScore: number; issues: string[] };
    permissionDiff: { alreadyAllowed: string[]; newlyRequested: string[]; blockedByPolicy: string[] };
    hooks: Array<{ id: string; event: string; command: string; enabled: boolean; blockedCode: string }>;
  } | null>(null);
  const [installed, setInstalled] = useState<{
    packageId: string;
    artifactSha256: string;
    hooksDigest: string;
    hooks: Array<{ id: string; enabled: boolean }>;
  } | null>(null);

  const handlePreview = async () => {
    setLoading(true);
    setError('');
    setStatusMsg('');
    try {
      setInstalled(null);
      const parsed = JSON.parse(manifestJson || '{}');
      const data = await fetchJson<{ ok: boolean; preview: typeof preview }>(
        `/api/workbench/projects/${encodeURIComponent(projectId)}/plugin-preview`,
        {
          method: 'POST',
          body: JSON.stringify({
            manifest: parsed,
            artifact_content: artifactContent,
          }),
        },
      );
      setPreview(data.preview);
    } catch (err) {
      setPreview(null);
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const handleInstall = async () => {
    if (!preview) return;
    setLoading(true);
    setError('');
    try {
      const data = await fetchJson<{ ok: boolean; plugin: typeof installed }>(
        `/api/workbench/projects/${encodeURIComponent(projectId)}/plugin-install`,
        {
          method: 'POST',
          body: JSON.stringify({
            confirmed: true,
            preview_digest: preview.installPreviewDigest,
          }),
        },
      );
      setInstalled(data.plugin);
      setStatusMsg(`Installed ${preview.packageId}@${preview.version} with executable hooks strictly disabled until separately approved.`);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const handleApproveHooks = async () => {
    if (!installed || installed.hooks.length === 0) return;
    setLoading(true);
    setError('');
    try {
      const data = await fetchJson<{ ok: boolean; plugin: typeof installed }>(
        `/api/workbench/projects/${encodeURIComponent(projectId)}/plugin-hooks-approve`,
        {
          method: 'POST',
          body: JSON.stringify({
            confirmed: true,
            package_id: installed.packageId,
            artifact_sha256: installed.artifactSha256,
            hooks_digest: installed.hooksDigest,
            hook_ids: installed.hooks.map((h) => h.id),
          }),
        },
      );
      setInstalled(data.plugin);
      setStatusMsg(`Separately approved ${installed.hooks.length} executable hook(s) for ${installed.packageId}.`);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-w-0 max-w-full">
      <button
        type="button"
        className="wb-btn text-xs"
        data-testid="desktop-plugin-preview-btn"
        aria-expanded={open}
        disabled={loading}
        onClick={() => { setOpen(!open); setError(''); setStatusMsg(''); }}
      >
        {open ? 'Hide Signed Plugin Preview' : 'Signed Plugin Preview'}
      </button>
      {open && (
        <div
          className="wb-panel-alt mt-2 rounded-lg border p-3 space-y-2 text-xs"
          data-testid="desktop-plugin-preview-panel"
          onKeyDown={(e) => { if (e.key === 'Escape') setOpen(false); }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <strong>Signed Plugin Install Preview</strong>
            <span className="wb-muted">Valid signature proves provenance only · Hooks disabled by default (PLUGIN_HOOKS_APPROVAL_REQUIRED)</span>
          </div>
          <textarea
            aria-label="Signed plugin manifest JSON"
            className="wb-input w-full text-xs font-mono"
            rows={3}
            placeholder="Paste signed agent-os-package/v1 manifest JSON..."
            value={manifestJson}
            disabled={loading}
            onChange={(e) => { setManifestJson(e.target.value); setPreview(null); setInstalled(null); setStatusMsg(''); }}
          />
          <textarea
            aria-label="Plugin artifact content"
            className="wb-input w-full text-xs font-mono"
            rows={2}
            placeholder="Paste artifact content for offline SHA-256 & static safety verification..."
            value={artifactContent}
            disabled={loading}
            onChange={(e) => { setArtifactContent(e.target.value); setPreview(null); setInstalled(null); setStatusMsg(''); }}
          />
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="wb-btn wb-btn-accent text-xs"
              data-testid="desktop-plugin-verify-btn"
              disabled={loading || !manifestJson.trim()}
              onClick={() => void handlePreview()}
            >
              Verify Signature &amp; Preview Diff
            </button>
          </div>
          {error && <p role="alert" className="text-red-400">{error}</p>}
          {statusMsg && <p role="status" className="text-emerald-400">{statusMsg}</p>}
          {preview && (
            <div className="wb-panel rounded border border-sky-500 p-2.5 space-y-1.5" data-testid="desktop-plugin-preview-card">
              <div className="font-semibold">{preview.title} ({preview.packageId}@{preview.version})</div>
              <div>Publisher: {preview.publisherDid} · Trust: {preview.publisherTrust} · Safety: {preview.safetyReport.safetyScore}/100</div>
              <div>New permissions: {preview.permissionDiff.newlyRequested.join(', ') || 'None'} · Blocked: {preview.permissionDiff.blockedByPolicy.join(', ') || 'None'}</div>
              <div>Executable hooks: {preview.hooks.length > 0 ? `${preview.hooks.length} declared (ALL disabled by default — PLUGIN_HOOKS_APPROVAL_REQUIRED)` : 'None'}</div>
              {preview.hooks.map(h => (
                <div key={h.id} className="break-all">
                  <strong>{h.id} · {h.event}</strong> <code dir="ltr">{h.command}</code>
                </div>
              ))}
              {preview.installBlockReason && <div className="text-red-400">Blocked: {preview.installBlockReason}</div>}
              <div className="flex flex-wrap gap-2 pt-1">
                <button
                  type="button"
                  className="wb-btn wb-btn-accent text-xs"
                  data-testid="desktop-plugin-install-btn"
                  disabled={loading || !!installed || !preview.installAllowed}
                  onClick={() => void handleInstall()}
                >
                  Install (Hooks Disabled)
                </button>
                {installed && installed.hooks.some((h) => !h.enabled) && (
                  <button
                    type="button"
                    className="wb-btn text-xs"
                    data-testid="desktop-plugin-approve-hooks-btn"
                    disabled={loading}
                    onClick={() => void handleApproveHooks()}
                  >
                    Approve Hooks Separately
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

interface Phase50StewardSnapshot {
  queue?: {
    repository: string; truncated: boolean;
    issues: Array<{ issueNumber: number; title: string; eligible: boolean; executionAllowed: boolean;
      revisionDigest: string; exclusionReasons: string[] }>;
    pulls: Array<{ number: number; sha: string; freshness: string; ready: boolean; reason: string; observed: string }>;
    assignments: Array<{ issueNumber: number; state: string }>;
  } | null;
  queuePolicy: {
    mode: string;
    maxConcurrentIssues: number;
    stopBoundary: string;
    forkPosture: string;
    oidcWriteGrantSeparate: boolean;
    autoMergeOrClosePermitted: boolean;
  };
  assurance: {
    defensiveOnly: boolean;
    securityPolicy: { present: boolean; path: string | null; automatedRemediationPermitted: boolean; reason: string };
    codeownersRulesCount: number;
    offensiveActionsForbidden: boolean;
  };
  formalKernel: {
    specPath: string;
    models: string[];
    modelProofDoesNotReplaceRuntimeChecks: boolean;
  };
  reviewLessons: Array<{
    lessonId: string;
    title: string;
    owner: string;
    status: string;
    expiresAt: string;
    targetPaths: string[];
    canApprove: boolean;
    scriptSha256: string;
    verifierContract: { command?: string; args?: string[] };
    provenance: { prNumber: number; commitSha: string; proposerId: string };
    approvedBy: string | null;
    mutatesSystemPrompt: boolean;
  }>;
}

function GitHubQueueAssurancePane({ projectId }: { projectId: string }) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [statusMsg, setStatusMsg] = useState('');
  const [data, setData] = useState<Phase50StewardSnapshot | null>(null);

  const loadSnapshot = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await fetchJson<Phase50StewardSnapshot & { ok: boolean }>(
        `/api/workbench/projects/${encodeURIComponent(projectId)}/phase50-steward`,
      );
      setData(res);
    } catch (err) {
      setData(null);
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  const handleToggle = () => {
    const next = !open;
    setOpen(next);
    if (next) void loadSnapshot();
  };

  const admitIssue = async (issueNumber: number, revisionDigest: string) => {
    if (!window.confirm(`Assign ${data?.queue?.repository} #${issueNumber} to an isolated local worktree? Publication requires separate review and approval.`)) return;
    setLoading(true);
    setError('');
    try {
      await fetchJson(`/api/workbench/projects/${encodeURIComponent(projectId)}/phase50-steward`, {
        method: 'POST', body: JSON.stringify({ issueNumber, revisionDigest, confirmed: true }),
      });
      setStatusMsg(`Assigned #${issueNumber}. Refresh tasks to review the worktree.`);
      await loadSnapshot();
    } catch (err) { setError(extractErrorMessage(err)); }
    finally { setLoading(false); }
  };

  const handleApproveLesson = async (lessonId: string) => {
    setLoading(true);
    setError('');
    setStatusMsg('');
    try {
      await fetchJson(
        `/api/workbench/projects/${encodeURIComponent(projectId)}/review-lessons/${encodeURIComponent(lessonId)}/approve`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      setStatusMsg(`Approved executable review lesson ${lessonId}.`);
      await loadSnapshot();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const handlePruneLessons = async () => {
    setLoading(true);
    setError('');
    setStatusMsg('');
    try {
      const res = await fetchJson<{ expiredIds: string[]; redundantIds: string[]; activeApprovedCount: number }>(
        `/api/workbench/projects/${encodeURIComponent(projectId)}/review-lessons/prune`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      setStatusMsg(`Pruned ${res.expiredIds.length} expired & ${res.redundantIds.length} redundant lesson(s).`);
      await loadSnapshot();
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="wb-panel border rounded-xl p-3 space-y-2 text-xs" data-testid="desktop-phase50-steward-pane">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <strong>GitHub Queue Observation, Assurance &amp; Review Lessons</strong>
          <span className="wb-badge">Observation Mode · max 1 issue · draft PR stop</span>
        </div>
        <button
          type="button"
          className="wb-btn text-xs"
          data-testid="desktop-phase50-steward-toggle"
          onClick={handleToggle}
        >
          {open ? 'Hide Queue & Assurance' : 'Inspect Queue & Assurance'}
        </button>
      </div>
      {open && (
        <div
          className="space-y-2.5 pt-1 border-t border-[var(--wb-border)]"
          data-testid="desktop-phase50-steward-body"
          onKeyDown={(e) => { if (e.key === 'Escape') setOpen(false); }}
        >
          {error && <p role="alert" className="text-red-400">{error}</p>}
          {statusMsg && <p role="status" className="text-emerald-400">{statusMsg}</p>}
          {data && (
            <div className="space-y-2">
              <div className="flex flex-wrap gap-1.5">
                <span className="wb-badge">Mode: {data.queuePolicy.mode}</span>
                <span className="wb-badge">Forks: {data.queuePolicy.forkPosture}</span>
                <span className="wb-badge">OIDC identity != write grant</span>
                <span className="wb-badge">
                  SECURITY.md: {data.assurance.securityPolicy.present ? (data.assurance.securityPolicy.automatedRemediationPermitted ? 'Present (defensive only)' : 'Opted out') : 'Missing (fail-closed)'}
                </span>
                <span className="wb-badge">Formal models: {data.formalKernel.models.length} bounded FSMs</span>
              </div>
              <button className="wb-btn" type="button" disabled={loading} onClick={() => void loadSnapshot()}>Refresh queue</button>
              {data.queue ? <div className="space-y-1 break-words">
                <strong>{data.queue.repository}</strong>
                {data.queue.truncated && <p>Showing the first page only. Open GitHub for the full queue.</p>}
                {data.queue.issues.map(i => <div key={i.issueNumber}>
                  #{i.issueNumber} {i.title} · {i.eligible ? 'Eligible' : i.exclusionReasons.join(' ')}
                  {i.executionAllowed && !data.queue?.assignments.some(a => a.issueNumber === i.issueNumber) &&
                    <button className="wb-btn" type="button" disabled={loading}
                      onClick={() => void admitIssue(i.issueNumber, i.revisionDigest)}>Assign issue</button>}
                </div>)}
                {data.queue.assignments.map(a => <p key={a.issueNumber}>#{a.issueNumber} · {a.state}</p>)}
                {data.queue.pulls.map(p => <p key={p.number}>PR #{p.number} · {p.sha.slice(0, 8)} · {p.freshness} at {p.observed} · {p.ready ? 'Ready for human review' : p.reason || 'Blocked'}</p>)}
              </div> : <p className="wb-muted">No GitHub repository connected to this project.</p>}
              <p className="wb-muted">{data.assurance.securityPolicy.reason}</p>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <strong>Executable Review Lessons ({data.reviewLessons.length})</strong>
                <button
                  type="button"
                  className="wb-btn text-xs"
                  data-testid="desktop-prune-lessons-btn"
                  disabled={loading}
                  onClick={() => void handlePruneLessons()}
                >
                  Prune Expired / Redundant
                </button>
              </div>
              {data.reviewLessons.length === 0 ? (
                <p className="wb-muted">No review lessons proposed yet. Lessons require human approval, carry bounded expiry, and never bloat permanent system prompts.</p>
              ) : (
                <div className="space-y-1.5">
                  {data.reviewLessons.map((lesson) => (
                    <div key={lesson.lessonId} className="wb-panel border rounded p-2 flex flex-wrap items-center justify-between gap-2">
                      <div className="space-y-0.5 min-w-0">
                        <div className="font-semibold break-words">{lesson.title}</div>
                        <div className="text-[11px] wb-muted">
                          Owner: {lesson.owner} · Status: {lesson.status} · Paths: {lesson.targetPaths.join(', ')}
                        </div>
                      </div>
                      <div className="text-xs w-full break-all">
                        PR #{lesson.provenance.prNumber} · {lesson.provenance.commitSha} · Proposed by {lesson.provenance.proposerId}
                        <div>Expires {lesson.expiresAt}</div>
                        <div>Script SHA-256 {lesson.scriptSha256}</div>
                        <code>{JSON.stringify([lesson.verifierContract.command, ...(lesson.verifierContract.args ?? [])])}</code>
                        {lesson.status === 'proposed' && !lesson.canApprove && <p>Requires a different reviewer.</p>}
                      </div>
                      {lesson.canApprove && (
                        <button
                          type="button"
                          className="wb-btn wb-btn-accent text-xs"
                          data-testid="desktop-approve-lesson-btn"
                          disabled={loading}
                          onClick={() => void handleApproveLesson(lesson.lessonId)}
                        >
                          Approve Lesson
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function DeliveryRecordView({ endpoint, id }: { endpoint: string; id: string }) {
  const [record, setRecord] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const toggle = async () => {
    if (record) { setRecord(null); return; }
    setLoading(true);
    setError('');
    try {
      const { deliveryRecord } = await fetchJson<{ deliveryRecord: { delivery_record_id: string } }>(
        endpoint + '/delivery-record',
      );
      if (deliveryRecord?.delivery_record_id !== id) throw new Error('Refresh the project to check the linked record.');
      setRecord(JSON.stringify(deliveryRecord, null, 2));
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };
  return (
    <div className="min-w-0 max-w-full">
      <button type="button" className="wb-btn text-xs" data-testid="desktop-delivery-record-badge"
        disabled={loading} aria-expanded={!!record} onClick={() => void toggle()}>
        {record ? 'Hide' : 'Inspect'} Delivery Record v1 · {id.slice(0, 14)}
      </button>
      {error && <p role="alert">{error}</p>}
      {record && <pre tabIndex={0} aria-label="Project delivery record" className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all">{record}</pre>}
    </div>
  );
}

export function ProjectsWorkspaceView({
  workspace,
  draft,
  initialSurfaceView = 'workspace',
  backgroundPaused = false,
  onDraftOpened,
  onOpenThread,
  onOpenWallet,
  onEmergencyPause,
  onStatus,
  onError,
}: ProjectsWorkspaceViewProps) {
  const [surfaceView, setSurfaceView] = useState<'workspace' | 'flow'>(initialSurfaceView);
  useEffect(() => {
    setSurfaceView(initialSurfaceView);
  }, [initialSurfaceView]);
  const [projects, setProjects] = useState<DesktopProjectSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const listSeq = useRef(0);
  const boardSeq = useRef(0);
  const selectedId = useRef<string | null>(null);
  const [snapshot, setBoard] = useState<DesktopProjectBoard | null>(null);
  const board = snapshot?.project.project_id === activeId ? snapshot : null;
  const [loadingBoard, setLoadingBoard] = useState(false);
  const [roster, setRoster] = useState<Array<{ id: string; name: string }>>([]);
  const [selectedItems, setSelectedItems] = useState<string[]>([]);
  const [rootTurns, setRootTurns] = useState<Array<{ id: string; role: string; content: string; createdAt: string }>>([]);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState('');
  const [subTab, setSubTab] = useState<'root' | 'outbox' | 'children' | 'requests' | 'context'>('root');
  const [contextItems, setContextItems] = useState<Array<{
    item_id: string;
    title: string;
    content: string;
    tier: string;
    revision: number;
    scope: string;
    source_ref: string;
    rights_classification: string;
    content_sha256: string;
    local_only: boolean;
  }>>([]);
  type Catalog = {
    items: typeof contextItems;
    next_offset?: number | null;
    total_accessible?: number;
    residency_disclosure?: string;
    catalog_revision?: string;
  };
  const [catalogPage, setCatalogPage] = useState<Pick<Catalog, 'next_offset' | 'total_accessible' | 'catalog_revision'>>({});
  const [contextResidency, setContextResidency] = useState<string>('local-device-only');
  const [forgeInfo, setForgeInfo] = useState<{
    grants: Array<{ grant_id: string; purpose: string; consumed_at?: string | null; target_agent_id?: string | null; expires_at?: string; revoked_at?: string | null }>;
    manifests: Array<{ available: boolean; dataset_id: string; dataset_digest: string; row_counts: { total: number }; split_counts: { train: number; held_out: number }; exclusions: Array<{ source_id: string; reason: string; detail: string }> }>;
    generations: Array<{ generation_id: string; agent_id: string; status: string; eval_gate_passed: boolean; redteam_gate_passed: boolean; backend: string; evidence_class: string; held_out_score: number; baseline_score: number }>;
    hardware?: { modelId: string; modelDigest: string; platform: string; arch: string; totalRamGb: number; supportedBackends: string[]; disclosure: string };
  }>({ grants: [], manifests: [], generations: [] });
  const [sourceThread, setSourceThread] = useState('');
  const [trainTarget, setTrainTarget] = useState('');
  const [prediction, setPrediction] = useState<{ generation: string; text: string } | null>(null);
  const [ctxTitle, setCtxTitle] = useState('');
  const [ctxContent, setCtxContent] = useState('');
  const [ctxTier, setCtxTier] = useState<'reviewed_knowledge' | 'pinned_charter' | 'durable_memory'>('reviewed_knowledge');
  const [ctxRights, setCtxRights] = useState<'owned_permitted' | 'open_source_permitted' | 'frontier_provider_restricted'>('owned_permitted');
  const [forgePreview, setForgePreview] = useState<{
    dataset_digest: string;
    row_counts: { total: number };
    split_counts: { train: number; validation: number; held_out: number };
    exclusions: Array<{ source_id: string; reason: string; detail: string }>;
  } | null>(null);
  const [forgeCurateChecked, setForgeCurateChecked] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newGoal, setNewGoal] = useState('');
  const [newRoster, setNewRoster] = useState<string[]>([]);
  const [newBoss, setNewBoss] = useState('');
  const [reviewUnit, setReviewUnit] = useState('');
  const [flowReview, setFlowReview] = useState<ProcessFlowReviewView | null>(null);
  const flowReviewRef = useRef<HTMLDivElement>(null);
  const [unitPaths, setUnitPaths] = useState('');
  const [unitChecks, setUnitChecks] = useState('');
  const reviewStatus = useCallback((message: string) => onStatus?.(message), [onStatus]);
  const [dispatchOpen, setDispatchOpen] = useState(false);
  const [unitId, setUnitId] = useState('');
  const [unitTitle, setUnitTitle] = useState('');
  const [unitKind, setUnitKind] = useState<'code_repo' | 'docs_text' | 'review'>('docs_text');
  const [unitAssignee, setUnitAssignee] = useState('');
  const [unitReviewer, setUnitReviewer] = useState('');
  const [rootMsg, setRootMsg] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!draft) return;
    setNewName(draft.name);
    setNewGoal(draft.goal);
    setNewBoss('');
    setNewRoster([]);
    setCreateOpen(true);
    if (draft.assigned) onStatus?.('Select a local agent as Project Boss before creating the project, or continue in direct mode.');
    onDraftOpened?.();
  }, [draft, onDraftOpened, onStatus]);

  useEffect(() => {
    if (!createOpen) return;
    let current = true;
    type Agents = { items?: typeof roster; data?: typeof roster };
    void fetchJson<Agents>('/api/desktop/agents').then((res) => {
      if (current) setRoster(res.items ?? res.data ?? []);
    }).catch(() => {
      if (current) {
        setRoster([]);
        setLocalError('Could not load My Agents. Reopen New Project to retry.');
      }
    });
    return () => { current = false; };
  }, [createOpen]);

  const selectProject = useCallback((pid: string | null) => {
    if (selectedId.current === pid) return;
    selectedId.current = pid;
    ++boardSeq.current;
    setActiveId(pid);
    setBoard(null);
    setLoadingBoard(!!pid);
    setLocalError(null);
    setRootMsg('');
    setRootTurns([]);
    setContextItems([]);
    setCatalogPage({});
    setCtxTitle('');
    setSourceThread('');
    setTrainTarget('');
    setPrediction(null);
    setCtxContent('');
    setCtxTier('reviewed_knowledge');
    setCtxRights('owned_permitted');
    setSubTab('root');
    setUnitId('');
    setUnitTitle('');
    setUnitKind('docs_text');
    setUnitAssignee('');
    setUnitReviewer('');
    setReviewUnit('');
    setFlowReview(null);
    setUnitPaths('');
    setUnitChecks('');
    setDispatchOpen(false);
    setForgeInfo({ grants: [], manifests: [], generations: [] });
    setSelectedItems([]);
    setForgePreview(null);
    setForgeCurateChecked(false);
  }, []);

  const loadProjects = useCallback(async () => {
    const seq = ++listSeq.current;
    setLoading(true);
    setLocalError(null);
    try {
      const q = search.trim() ? `?limit=50&q=${encodeURIComponent(search.trim())}` : '?limit=50';
      const data = await fetchJson<{ ok: boolean; projects: DesktopProjectSummary[] }>(`/api/workbench/projects${q}`);
      if (seq !== listSeq.current) return;
      const list = Array.isArray(data.projects) ? data.projects : [];
      setProjects(list);
      const prev = selectedId.current;
      selectProject(prev && list.some((p) => p.project_id === prev) ? prev : list[0]?.project_id ?? null);
    } catch (err) {
      if (seq !== listSeq.current) return;
      setProjects([]);
      selectProject(null);
      const msg = extractErrorMessage(err);
      setLocalError(msg);
      onError?.(msg);
    } finally {
      if (seq === listSeq.current) setLoading(false);
    }
  }, [search, onError, selectProject]);

  const loadBoard = useCallback(async (pid: string | null) => {
    if (!pid || pid !== selectedId.current) return;
    const seq = ++boardSeq.current;
    setLoadingBoard(true);
    try {
      const data = await fetchJson<DesktopProjectBoard & { ok: boolean }>(
        `/api/workbench/projects/${encodeURIComponent(pid)}/board`,
      );
      if (seq !== boardSeq.current) return;
      if (data.project?.project_id !== pid) throw new Error('Project changed. Refresh the project list.');
      const [ctxRes, forgeRes, turnsRes] = await Promise.all([
        fetchJson<Catalog>(
          `/api/workbench/projects/${encodeURIComponent(pid)}/context?catalog=1&limit=25&offset=0`,
        ),
        fetchJson<{ ok: boolean; grants?: typeof forgeInfo.grants; manifests?: typeof forgeInfo.manifests; generations?: typeof forgeInfo.generations; hardware?: typeof forgeInfo.hardware }>(
          `/api/workbench/projects/${encodeURIComponent(pid)}/forge/grants`,
        ),
        data.rootThread?.threadId
          ? fetchJson<{ turns?: typeof rootTurns }>(`/api/workbench/threads/${encodeURIComponent(data.rootThread.threadId)}/turns?limit=100`)
          : { turns: [] },
      ]);
      if (seq !== boardSeq.current) return;
      setBoard(data);
      const combined = [...(data.rootThread?.messages ?? []), ...(turnsRes.turns ?? [])];
      setRootTurns([...new Map(combined.map((turn) => [turn.id, turn])).values()]
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(-100));
      setContextItems(Array.isArray(ctxRes.items) ? ctxRes.items : []);
      setSelectedItems((ids) => ids.filter((id) => ctxRes.items?.some((it) => it.item_id === id)));
      setForgeCurateChecked(false);
      setForgePreview(null);
      setCatalogPage({ next_offset: ctxRes.next_offset, total_accessible: ctxRes.total_accessible, catalog_revision: ctxRes.catalog_revision });
      setContextResidency(ctxRes.residency_disclosure || 'local-device-only');
      setForgeInfo({
        grants: Array.isArray(forgeRes.grants) ? forgeRes.grants : [],
        manifests: Array.isArray(forgeRes.manifests) ? forgeRes.manifests : [],
        generations: Array.isArray(forgeRes.generations) ? forgeRes.generations : [],
        hardware: forgeRes.hardware,
      });
    } catch (err) {
      if (seq !== boardSeq.current) return;
      setBoard(null);
      setLocalError(extractErrorMessage(err));
    } finally {
      if (seq === boardSeq.current) setLoadingBoard(false);
    }
  }, []);

  useEffect(() => {
    void loadProjects();
  }, [loadProjects]);

  useEffect(() => {
    void loadBoard(activeId);
  }, [activeId, loadBoard]);

  const running = board?.outbox.some((o) => o.status === 'active' && !!o.runtime_session_id);
  useEffect(() => {
    // Background refresh replaces the catalog, including the user's selection and consent.
    if (!running || busy || loadingBoard || subTab === 'context') return;
    const timer = window.setTimeout(() => void loadBoard(activeId), 3000);
    return () => window.clearTimeout(timer);
  }, [running, busy, loadingBoard, activeId, loadBoard, subTab]);

  useEffect(() => {
    setSelectedItems([]);
    setForgePreview(null);
    setForgeCurateChecked(false);
  }, [catalogPage.catalog_revision, activeId]);

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim() || !newGoal.trim()) return;
    setBusy(true);
    setLocalError(null);
    try {
      const rosterIds = newRoster.filter((id) => roster.some((agent) => agent.id === id));
      const created = await fetchJson<{ ok: boolean; project: DesktopProjectSummary }>('/api/workbench/projects', {
        method: 'POST',
        body: JSON.stringify({
          name: newName.trim(),
          goal: newGoal.trim(),
          visibility: 'private',
          selected_roster_ids: rosterIds,
          boss_agent_id: newBoss.trim() || null,
          idempotency_key: `desk-ui-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        }),
      });
      setCreateOpen(false);
      setNewName('');
      setNewGoal('');
      setNewRoster([]);
      setNewBoss('');
      if (search) setSearch('');
      else await loadProjects();
      if (created.project?.project_id) {
        selectProject(created.project.project_id);
        onStatus?.(`Created project "${created.project.name}".`);
      }
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleLifecycle = async (action: 'pause' | 'resume' | 'complete' | 'archive') => {
    if (!board?.project) return;
    setBusy(true);
    setLocalError(null);
    try {
      await fetchJson(`/api/workbench/projects/${encodeURIComponent(board.project.project_id)}/lifecycle`, {
        method: 'POST',
        body: JSON.stringify({ action, expected_revision: board.project.revision }),
      });
      await loadProjects();
      await loadBoard(board.project.project_id);
      onStatus?.(`Project "${board.project.name}" transitioned via ${action}.`);
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDispatchUnit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!board?.project || !unitId.trim() || !unitTitle.trim()) return;
    setBusy(true);
    setLocalError(null);
    try {
      const assignee = unitAssignee.trim();
      await fetchJson(`/api/workbench/projects/${encodeURIComponent(board.project.project_id)}/dispatch`, {
        method: 'POST',
        body: JSON.stringify({
          idempotency_key: `desk-disp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          node: {
            work_unit_id: unitId.trim(),
            title: unitTitle.trim(),
            description: unitTitle.trim(),
            deliverable_kind: unitKind,
            assignee_agent_id: assignee,
            reviewer_agent_id: unitKind === 'code_repo' ? null : unitReviewer.trim() || null,
            ...(unitKind === 'code_repo' ? { target_paths: unitPaths.split(',').map(s => s.trim()).filter(Boolean) } : {}),
            depends_on: [],
            acceptance_checks: unitKind === 'code_repo' ? unitChecks.split(',').map(s => s.trim()).filter(Boolean) : ['Reviewed output'],
            billing_mode: 'free_local',
            local_only: true,
          },
        }),
      });
      setDispatchOpen(false);
      setSubTab('outbox');
      setUnitId('');
      setUnitTitle('');
      setUnitPaths('');
      setUnitChecks('');
      await loadBoard(board.project.project_id);
      onStatus?.(`Dispatched work unit "${unitId.trim()}" in project "${board.project.name}".`);
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRun = async (unit: DesktopProjectBoard['outbox'][number], action: 'start' | 'accept' | 'review' | 'control' | 'cancel' | 'skip') => {
    if (!board || busy) return;
    if (action === 'control' && unit.status === 'in_review' &&
        !window.confirm('Return this draft to the assignment queue? The prior message stays in the child thread.')) return;
    if (action === 'skip' && !window.confirm('Exclude this cancelled task from the completion gate? It stays recorded as skipped and supplies no evidence.')) return;
    if (action === 'cancel' && !window.confirm('Cancel this assignment and stop any active local run?')) return;
    const pid = board.project.project_id;
    setBusy(true);
    setLocalError(null);
    try {
      await fetchJson(`/api/workbench/projects/${encodeURIComponent(pid)}/outbox/${encodeURIComponent(unit.operation_id)}/${action === 'cancel' || action === 'skip' ? 'control' : action}`, {
        method: 'POST',
        body: JSON.stringify({
          confirmed: true, expected_assignment_revision: unit.assignment_revision,
          ...(action === 'accept' || action === 'review' ? { output_digest: unit.evidence?.output_digest } : {}),
          ...(action === 'control' ? { action: 'resume' } : action === 'cancel' ? { action: 'cancel' } : action === 'skip' ? { action: 'skip_disposition' } : {}),
        }),
      });
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      await loadBoard(pid);
      setBusy(false);
    }
  };

  const handleSendRootMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!board?.rootThread || !rootMsg.trim()) return;
    setBusy(true);
    setLocalError(null);
    try {
      await fetchJson(`/api/workbench/threads/${encodeURIComponent(board.rootThread.threadId)}/turns`, {
        method: 'POST',
        body: JSON.stringify({ prompt: rootMsg.trim() }),
      });
      setRootMsg('');
      await loadBoard(board.project.project_id);
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const loadMoreContext = async () => {
    if (!board || busy || catalogPage.next_offset == null) return;
    const pid = board.project.project_id;
    const seq = boardSeq.current;
    setBusy(true);
    setLocalError(null);
    try {
      const page = await fetchJson<Catalog>(
        `/api/workbench/projects/${encodeURIComponent(pid)}/context?catalog=1&limit=25&offset=${catalogPage.next_offset}`,
      );
      if (seq !== boardSeq.current) return;
      if (!page.catalog_revision || page.catalog_revision !== catalogPage.catalog_revision) {
        setSelectedItems([]);
        setForgePreview(null);
        setForgeCurateChecked(false);
        await loadBoard(pid);
        setLocalError('The source list changed. Review the refreshed items before selecting again.');
        return;
      }
      setContextItems((prev) => [...new Map([...prev, ...page.items].map((it) => [it.item_id, it])).values()]);
      setCatalogPage({ next_offset: page.next_offset, total_accessible: page.total_accessible, catalog_revision: page.catalog_revision });
    } catch (err) {
      setLocalError(extractErrorMessage(err));
      await loadBoard(pid);
    } finally {
      setBusy(false);
    }
  };

  const handlePublishContext = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!board?.project || !ctxTitle.trim() || !ctxContent.trim()) return;
    setBusy(true);
    setLocalError(null);
    try {
      await fetchJson(`/api/workbench/projects/${encodeURIComponent(board.project.project_id)}/context`, {
        method: 'POST',
        body: JSON.stringify({
          title: ctxTitle.trim(),
          content: ctxContent.trim(),
          tier: ctxTier,
          rights_classification: ctxRights,
          source_thread_id: sourceThread || board.project.root_thread_id,
          source_ref: `thread:${sourceThread || board.project.root_thread_id}`,
          local_only: true,
        }),
      });
      setCtxTitle('');
      setCtxContent('');
      setSourceThread('');
      await loadBoard(board.project.project_id);
      onStatus?.('Published scoped project context item.');
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleWithdrawContext = async (itemId: string) => {
    if (!board?.project) return;
    setBusy(true);
    setLocalError(null);
    try {
      await fetchJson(`/api/workbench/projects/${encodeURIComponent(board.project.project_id)}/context/${encodeURIComponent(itemId)}/withdraw`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'withdrawn_by_desktop_operator' }),
      });
      await loadBoard(board.project.project_id);
      onStatus?.(`Withdrew context item ${itemId} and quarantined affected Forge descendants.`);
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const decideRequest = async (event: React.FormEvent<HTMLFormElement>, requestId: string) => {
    event.preventDefault();
    if (!board || busy) return;
    const form = event.currentTarget;
    const decision = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value');
    if (!decision) return;
    const pid = board.project.project_id;
    setLocalError(null);
    setBusy(true);
    try {
      let receipt;
      if (decision === 'approved') {
        const raw = String(new FormData(form).get('receipt') ?? '').trim();
        if (raw) {
          try {
            receipt = JSON.parse(raw);
            if (!receipt?.payload || !receipt.signer?.id || !receipt.signature || !receipt.payload_digest || /PRIVATE KEY/.test(raw)) throw Error();
          } catch {
            throw new Error('Enter a signed DecisionReceipt in JSON format.');
          }
        }
        if (!window.confirm('Approve request ' + requestId + ' for this project? This may resume the linked work.')) return;
      }
      await fetchJson(`/api/workbench/projects/${encodeURIComponent(pid)}/requests/${encodeURIComponent(requestId)}/triage`, {
        method: 'POST', body: JSON.stringify({ actor_kind: 'human', decision, decision_receipt: receipt }),
      });
      form.reset();
      await loadBoard(pid);
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleForgePreview = async () => {
    if (!board?.project || !selectedItems.length) return;
    setForgePreview(null);
    setForgeCurateChecked(false);
    setBusy(true);
    setLocalError(null);
    try {
      const res = await fetchJson<{ ok: boolean; manifest: typeof forgePreview }>(
        `/api/workbench/projects/${encodeURIComponent(board.project.project_id)}/forge/dataset/preview`,
        { method: 'POST', body: JSON.stringify({ selected_item_ids: selectedItems }) },
      );
      setForgePreview(res.manifest ?? null);
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleForgeCompile = async () => {
    if (!board?.project) return;
    if (!forgeCurateChecked || !forgePreview?.dataset_digest || !forgePreview.row_counts.total) {
      setLocalError('Confirm the explicit project:dataset_curate owner grant checkbox first.');
      return;
    }
    setBusy(true);
    setLocalError(null);
    try {
      const gr = await fetchJson<{ ok: boolean; grant: { grant_id: string } }>(
        `/api/workbench/projects/${encodeURIComponent(board.project.project_id)}/forge/grants`,
        { method: 'POST', body: JSON.stringify({ purpose: 'project:dataset_curate', actor_kind: 'human' }) },
      );
      const res = await fetchJson<{ ok: boolean; manifest: { dataset_id: string; row_counts: { total: number } } }>(
        `/api/workbench/projects/${encodeURIComponent(board.project.project_id)}/forge/dataset/compile`,
        { method: 'POST', body: JSON.stringify({ curate_grant_id: gr.grant.grant_id, selected_item_ids: selectedItems, expected_dataset_digest: forgePreview.dataset_digest }) },
      );
      await loadBoard(board.project.project_id);
      onStatus?.(`Compiled immutable Forge dataset ${res.manifest.dataset_id} (${res.manifest.row_counts.total} rows).`);
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setForgePreview(null);
      setForgeCurateChecked(false);
      setBusy(false);
    }
  };

  const handleExport = async (mf: typeof forgeInfo.manifests[number]) => {
    if (!board || busy || !mf.available || !window.confirm(`Authorize a private export of ${mf.dataset_id} (${mf.row_counts.total} rows, SHA-256 ${mf.dataset_digest}) to this device?`)) return;
    const pid = board.project.project_id;
    const base = `/api/workbench/projects/${encodeURIComponent(pid)}/forge`;
    setBusy(true);
    setLocalError(null);
    try {
      const { grant } = await fetchJson<{ grant: { grant_id: string } }>(base + '/grants', {
        method: 'POST',
        body: JSON.stringify({ purpose: 'project:dataset_export', actor_kind: 'human', dataset_id: mf.dataset_id, dataset_digest: mf.dataset_digest }),
      });
      const archive = await fetchJson<{ archive_json: string; archive_filename: string; archive_digest: string }>(base + '/dataset/export', {
        method: 'POST', body: JSON.stringify({ dataset_id: mf.dataset_id, export_grant_id: grant.grant_id }),
      });
      const bytes = new TextEncoder().encode(archive.archive_json);
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (n) => n.toString(16).padStart(2, '0')).join('');
      if (!archive.archive_json || archive.archive_digest !== digest) throw new Error('Archive integrity check failed. Export cancelled.');
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([bytes], { type: 'application/json' }));
      link.download = archive.archive_filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      onStatus?.(`Exported ${archive.archive_filename} · SHA-256 ${digest}`);
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      await loadBoard(pid);
      setBusy(false);
    }
  };

  const handleRevokeForgeGrant = async (grantId: string) => {
    if (!board?.project) return;
    setBusy(true);
    setLocalError(null);
    try {
      await fetchJson(`/api/workbench/projects/${encodeURIComponent(board.project.project_id)}/forge/grants/${encodeURIComponent(grantId)}`, {
        method: 'DELETE',
      });
      await loadBoard(board.project.project_id);
      onStatus?.(`Revoked Forge grant ${grantId} and quarantined affected descendants.`);
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const runForgeAction = async (
    intent: { kind: 'train'; dataset: typeof forgeInfo.manifests[number] }
      | { kind: 'activate'; generation: typeof forgeInfo.generations[number] }
      | { kind: 'predict'; generation: typeof forgeInfo.generations[number]; prompt: string },
  ) => {
    if (!board || busy || board.project.status !== 'active') return;
    const pid = board.project.project_id;
    const base = `/api/workbench/projects/${encodeURIComponent(pid)}/forge/`;
    const post = <T,>(path: string, value: unknown) =>
      fetchJson<T>(base + path, { method: 'POST', body: JSON.stringify(value) });
    const issue = async (purpose: string, scope: Record<string, string>) =>
      (await post<{ grant: { grant_id: string } }>('grants', { purpose, actor_kind: 'human', ...scope })).grant.grant_id;
    setBusy(true);
    setLocalError(null);
    setPrediction(null);
    try {
      if (intent.kind === 'train') {
        const hw = forgeInfo.hardware;
        const { dataset_id, dataset_digest } = intent.dataset;
        if (!intent.dataset.available || !trainTarget || !hw?.supportedBackends.includes('cpu_sft')) return;
        if (!window.confirm(`Authorize one local CPU training run on ${dataset_id} (${dataset_digest}) for ${trainTarget}? Activation requires separate approval.`)) return;
        const grant = await issue('project:local_train', { dataset_id, dataset_digest, target_agent_id: trainTarget });
        await post('train', {
          agent_id: trainTarget, dataset_id, train_grant_id: grant, backend: 'cpu_sft', method: 'sft_classifier',
          baseline_model_id: hw.modelId, baseline_model_digest: hw.modelDigest,
        });
        onStatus?.('Local training finished. Review held-out scores and safety checks before activation.');
      } else if (intent.kind === 'activate') {
        const { generation_id, agent_id } = intent.generation;
        if (!window.confirm(`Activate ${generation_id} for local response selection by ${agent_id} in this project?`)) return;
        const grant = await issue('project:model_activate', { target_generation_id: generation_id });
        await post('generations/' + encodeURIComponent(generation_id) + '/activate', { activate_grant_id: grant });
        onStatus?.('Local response classifier activated.');
      } else {
        if (!intent.prompt.trim()) return;
        const result = await post<{ generation_id: string; response: string }>('predict', {
          agent_id: intent.generation.agent_id, prompt: intent.prompt.trim(),
        });
        if (result.generation_id !== intent.generation.generation_id) throw new Error('The active generation changed. Try again.');
        setPrediction({ generation: result.generation_id, text: result.response });
      }
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      await loadBoard(pid);
      setBusy(false);
    }
  };

  const handleForgeRollback = async (agentId: string, generationId: string | null = null) => {
    if (!board?.project) return;
    setBusy(true);
    setLocalError(null);
    try {
      await fetchJson(`/api/workbench/projects/${encodeURIComponent(board.project.project_id)}/forge/rollback`, {
        method: 'POST',
        body: JSON.stringify({ agent_id: agentId, target_generation_id: generationId }),
      });
      await loadBoard(board.project.project_id);
      onStatus?.(`Rolled back agent ${agentId} to ${generationId ?? 'the baseline'}.`);
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const activeProject = board?.project ?? null;
  const activeWorkers = (board?.outbox ?? []).filter((o) => o.status === 'active' || o.status === 'in_review').length;
  const pendingReqs = (board?.requests ?? []).filter((r) => r.status === 'pending' || r.status === 'deferred').length;

  const selectedReview = flowReview && board?.outbox.find((op) => op.operation_id === flowReview.operationId);
  const sameSelection = !!(flowReview && selectedReview &&
    selectedReview.child_thread_id === flowReview.threadId &&
    selectedReview.assignment_revision === flowReview.assignmentRevision &&
    selectedReview.assignee_agent_id === flowReview.assigneeId &&
    (selectedReview.reviewed_selection_digest ?? null) === flowReview.selectionDigest &&
    (selectedReview.tested_tree_sha256 ?? null) === flowReview.testedTree &&
    (selectedReview.evidence?.output_digest ?? null) === flowReview.outputDigest);
  const hasReviewBoard = !!board && surfaceView === 'workspace' && subTab === 'outbox';
  useEffect(() => {
    if (flowReview && hasReviewBoard) {
      if (!sameSelection) {
        setReviewUnit('');
        setFlowReview(null);
        setLocalError('The selected assignment changed. Reopen its current revision from Process Flow.');
      } else {
        flowReviewRef.current?.focus();
      }
    }
  }, [flowReview, hasReviewBoard, sameSelection]);

  const handleOpenFlowDiff = (node: ProcessFlowNodeView, target: ProcessFlowReviewView) => {
    if (!node.projectId || !node.operationId) return;
    selectProject(node.projectId);
    setSurfaceView('workspace');
    setSubTab('outbox');
    setBoard(null);
    setFlowReview(target);
    setReviewUnit(node.operationId);
    void loadBoard(node.projectId);
  };

  return (
    <div className="space-y-4">
      <div
        className="flex flex-wrap items-center justify-between gap-2"
        role="group"
        aria-label="Projects view mode"
        data-testid="desktop-projects-surface-switcher"
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            className={`wb-btn min-h-[36px] text-xs${surfaceView === 'workspace' ? ' wb-btn-accent' : ''}`}
            aria-pressed={surfaceView === 'workspace'}
            data-testid="desktop-projects-mode-workspace"
            onClick={() => setSurfaceView('workspace')}
          >
            <FolderKanban size={13} aria-hidden="true" />
            Projects Workspace
          </button>
          <button
            type="button"
            className={`wb-btn min-h-[36px] text-xs${surfaceView === 'flow' ? ' wb-btn-accent' : ''}`}
            aria-pressed={surfaceView === 'flow'}
            data-testid="desktop-projects-mode-flow"
            onClick={() => setSurfaceView('flow')}
          >
            <GitBranch size={13} aria-hidden="true" />
            Live Process Flow
          </button>
        </div>
      </div>

      {surfaceView === 'flow' ? (
        <ProcessFlowCanvas
          operatorLabel={workspace?.name ? `Desktop Operator (${workspace.name})` : 'Desktop Operator'}
          backgroundPaused={backgroundPaused}
          onOpenDiff={handleOpenFlowDiff}
          onOpenWallet={onOpenWallet}
          onEmergencyPause={onEmergencyPause}
          onSubmitAnswer={async (node, answer, clientRequestId) => {
            if (!node.requestId) {
              throw new Error('No pending clarification request is bound to this work unit.');
            }
            const threadId = node.threadId || projects.find((p) => p.project_id === node.projectId)?.root_thread_id || '';
            if (!threadId) {
              throw new Error('Bound thread could not be resolved for this clarification request.');
            }
            await answerWorkbenchProjectRequest(node.projectId, node.requestId, {
              threadId,
              revisionDigest: node.revisionDigest,
              answer,
              clientRequestId,
            });
          }}
          onSubmitApproval={async (node, receiptJson) => {
            if (!node.requestId) {
              throw new Error('No pending permission request is bound to this work unit.');
            }
            let parsedReceipt: unknown;
            try {
              parsedReceipt = JSON.parse(receiptJson);
            } catch {
              throw new Error('Signed DecisionReceipt must be valid JSON.');
            }
            const res = await triageWorkbenchProjectRequest(node.projectId, node.requestId, {
              decision: 'approved',
              decision_receipt: parsedReceipt,
              ...(node.threadId ? { expected_thread_id: node.threadId } : {}),
              expected_revision_digest: node.revisionDigest,
            });
            return {
              resumedOperationId: res.resumedOperationId,
              requestStatus: res.request?.status ?? 'approved',
            };
          }}
          onStatus={onStatus}
        />
      ) : (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 [overflow-wrap:anywhere] [&_button]:min-h-9 [&_.wb-input]:min-h-9 [&_input[type=checkbox]]:size-4 [&_input[type=checkbox]]:accent-[var(--wb-accent)] [&>*]:min-w-0 [&_input]:min-w-0 [&_select]:min-w-0 [&_.wb-badge]:whitespace-normal" data-testid="desktop-projects-workspace">
      {/* Left Pane: Project List */}
      <aside className="lg:col-span-4 wb-panel border rounded-xl p-4 space-y-3" aria-label="Projects list">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <FolderKanban size={16} aria-hidden="true" />
            <h2 className="text-sm font-semibold">Projects ({projects.length})</h2>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              className="wb-btn min-h-[34px] text-xs"
              disabled={busy || loading}
              onClick={() => { void loadProjects(); void loadBoard(activeId); }}
              aria-label="Refresh projects"
            >
              <RefreshCw size={12} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="wb-btn wb-btn-accent min-h-[34px] text-xs"
              onClick={() => setCreateOpen((v) => !v)}
              data-testid="desktop-new-project-btn"
            >
              <Plus size={12} aria-hidden="true" />
              New Project
            </button>
          </div>
        </div>

        <div className="relative">
          <Search size={13} className="absolute left-2.5 top-2.5 opacity-60" aria-hidden="true" />
          <input
            type="search"
            value={search} disabled={busy}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search projects…"
            aria-label="Search projects"
            className="wb-input pl-9 w-full text-xs"
            style={{ paddingLeft: '30px' }}
          />
        </div>

        {createOpen && (
          <form onSubmit={handleCreateProject} className="wb-panel border rounded-xl p-3 space-y-2" data-testid="desktop-new-project-form">
            <div className="text-xs font-semibold">New Local Project (Private · $0 default)</div>
            <input
              type="text"
              required
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Project name"
              aria-label="Project name"
              className="wb-input w-full text-xs"
            />
            <textarea
              required
              rows={2}
              value={newGoal}
              onChange={(e) => setNewGoal(e.target.value)}
              placeholder="Concrete project goal"
              aria-label="Project goal"
              className="wb-input w-full text-xs"
            />
            <fieldset className="space-y-1 text-xs">
              <legend>My Agents</legend>
              {roster.length === 0 && <p>No agents available. You can create an empty project or configure an agent in My Agents.</p>}
              {roster.map((agent) => (
                <label key={agent.id} className="flex items-center gap-2">
                  <input type="checkbox" checked={newRoster.includes(agent.id)} onChange={(e) => {
                    setNewRoster(e.target.checked ? [...newRoster, agent.id] : newRoster.filter((id) => id !== agent.id));
                    if (!e.target.checked && newBoss === agent.id) setNewBoss('');
                  }} />
                  {agent.name} · {agent.id}
                </label>
              ))}
            </fieldset>
            <label className="text-xs">Project Boss
              <select value={newBoss} onChange={(e) => setNewBoss(e.target.value)} className="wb-input w-full text-xs">
                <option value="">Direct specialists</option>
                {roster.filter((agent) => newRoster.includes(agent.id)).map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
              </select>
            </label>
            <div className="flex justify-end gap-2">
              <button type="button" className="wb-btn text-xs" onClick={() => setCreateOpen(false)}>Cancel</button>
              <button type="submit" disabled={busy} className="wb-btn wb-btn-accent text-xs">Create</button>
            </div>
          </form>
        )}

        {localError && (
          <div role="alert" className="text-xs p-2 rounded border border-red-500/40 text-[var(--wb-danger)]">
            {localError}
          </div>
        )}

        <div className="space-y-2 max-h-[540px] overflow-y-auto" role="group" aria-label="Available projects">
          {loading && projects.length === 0 && <p className="text-xs opacity-70">Loading projects...</p>}
          {!loading && projects.length === 0 && (
            <p className="text-xs opacity-70">
              No projects in {workspace?.name ?? 'this workspace'} yet. Create one to coordinate a Root Thread, DAG tasks, and scoped reviews.
            </p>
          )}
          {projects.map((p) => {
            const selected = activeId === p.project_id;
            return (
              <button
                key={p.project_id}
                type="button"
                disabled={busy}
                onClick={() => selectProject(p.project_id)}
                aria-current={selected ? 'true' : 'false'}
                className="w-full text-left wb-panel border rounded-xl p-3 space-y-1 transition cursor-pointer"
                style={selected ? { borderColor: 'var(--wb-accent)' } : undefined}
                data-testid={`desktop-project-item-${p.project_id}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <strong className="text-xs truncate">{p.name}</strong>
                  <span className="wb-badge text-[11px]">{p.status}</span>
                </div>
                <p className="text-xs opacity-75 line-clamp-2">{p.goal}</p>
                <div className="flex flex-wrap gap-1 pt-1">
                  <span className="wb-badge text-[10px]">{p.boss_agent_id ? `Boss: ${p.boss_agent_id}` : 'Direct'}</span>
                  <span className="wb-badge text-[10px]">{p.selected_roster_ids.length} agents</span>
                  <span className="wb-badge text-[10px]">rev {p.revision}</span>
                </div>
              </button>
            );
          })}
        </div>
      </aside>

      {/* Right Pane: Project Header + Root Thread Centerpiece + Sub-Views */}
      <section className="lg:col-span-8 wb-panel border rounded-xl p-4 space-y-4" aria-label="Active project workspace">
        {!activeProject || !board ? (
          <div className="py-12 text-center space-y-2 opacity-75">
            <FolderKanban size={24} className="mx-auto" aria-hidden="true" />
            <p role="status" className="text-sm">{loadingBoard ? 'Opening project…' : activeId ? 'Project unavailable. Refresh to retry.' : 'Select or create a Project to coordinate specialists locally.'}</p>
            <p className="text-xs">Desktop local workers respect workspace pinning, $0 Browse-Only defaults, and stop on laptop close/sleep.</p>
          </div>
        ) : (
          <>
            <header className="space-y-2 border-b pb-3" style={{ borderColor: 'var(--wb-border)' }}>
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h2 className="text-base font-semibold">{activeProject.name}</h2>
                  <p className="text-xs opacity-80">{activeProject.goal}</p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {activeProject.status === 'active' && (
                    <button type="button" disabled={busy} className="wb-btn text-xs min-h-[34px]" onClick={() => void handleLifecycle('pause')}>
                      <PauseCircle size={12} aria-hidden="true" /> Pause
                    </button>
                  )}
                  {activeProject.status === 'paused' && (
                    <button type="button" disabled={busy} className="wb-btn wb-btn-accent text-xs min-h-[34px]" onClick={() => void handleLifecycle('resume')}>
                      <Play size={12} aria-hidden="true" /> Resume
                    </button>
                  )}
                  {activeProject.status !== 'archived' && activeProject.status !== 'completed' && (
                    <button type="button" disabled={busy} className="wb-btn text-xs min-h-[34px]" onClick={() => void handleLifecycle('complete')}>
                      <CheckCircle2 size={12} aria-hidden="true" /> Complete
                    </button>
                  )}
                  {activeProject.status !== 'archived' && (
                    <button type="button" disabled={busy} className="wb-btn text-xs min-h-[34px]" onClick={() => void handleLifecycle('archive')}>
                      <Archive size={12} aria-hidden="true" /> Archive
                    </button>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap gap-1.5 text-[11px]">
                <span className="wb-badge">Status: {activeProject.status}</span>
                <span className="wb-badge">{activeProject.boss_agent_id ? `Boss: ${activeProject.boss_agent_id}` : 'No Boss (Direct)'}</span>
                <span className="wb-badge">Assigned slots: {activeWorkers}/{activeProject.limits.maxActiveWorkers}</span>
                <span className="wb-badge">Local · $0 default</span>
                <span className="wb-badge" data-testid="desktop-continuation-boundary">Desktop local · stops on close/sleep</span>
              </div>
              <div className="flex flex-wrap gap-1 text-[10px]">
                {activeProject.selected_roster_ids.map((id) => (
                  <span key={id} className="wb-badge">{id}</span>
                ))}
              </div>
            </header>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Project sections"
                onKeyDown={(event) => {
                  const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
                  const index = tabs.indexOf(document.activeElement as HTMLButtonElement);
                  const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length
                    : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length
                    : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1;
                  if (next < 0) return;
                  event.preventDefault();
                  tabs[next].focus();
                  tabs[next].click();
                }}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={subTab === 'root'}
                  tabIndex={subTab === 'root' ? 0 : -1} id="project-tab-root" aria-controls="project-section"
                  className="wb-btn text-xs min-h-[36px]"
                  style={subTab === 'root' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                  onClick={() => setSubTab('root')}
                >
                  <MessageSquare size={12} aria-hidden="true" /> Root Thread
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={subTab === 'outbox'}
                  tabIndex={subTab === 'outbox' ? 0 : -1} id="project-tab-outbox" aria-controls="project-section"
                  className="wb-btn text-xs min-h-[36px]"
                  style={subTab === 'outbox' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                  onClick={() => setSubTab('outbox')}
                >
                  Tasks &amp; Outbox ({board.outbox.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={subTab === 'children'}
                  tabIndex={subTab === 'children' ? 0 : -1} id="project-tab-children" aria-controls="project-section"
                  className="wb-btn text-xs min-h-[36px]"
                  style={subTab === 'children' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                  onClick={() => setSubTab('children')}
                >
                  <GitBranch size={12} aria-hidden="true" /> Child Threads ({board.childThreads.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={subTab === 'requests'}
                  tabIndex={subTab === 'requests' ? 0 : -1} id="project-tab-requests" aria-controls="project-section"
                  className="wb-btn text-xs min-h-[36px]"
                  style={subTab === 'requests' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                  onClick={() => setSubTab('requests')}
                >
                  <ShieldAlert size={12} aria-hidden="true" /> Requests ({pendingReqs})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={subTab === 'context'}
                  tabIndex={subTab === 'context' ? 0 : -1} id="project-tab-context" aria-controls="project-section"
                  className="wb-btn text-xs min-h-[36px]"
                  style={subTab === 'context' ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                  onClick={() => setSubTab('context')}
                  data-testid="desktop-project-context-tab"
                >
                  <Database size={12} aria-hidden="true" /> Context &amp; Forge ({contextItems.length})
                </button>
              </div>
              {activeProject.status === 'active' && (
                <button
                  type="button"
                  className="wb-btn wb-btn-accent text-xs min-h-[36px]"
                  disabled={busy || !activeProject.selected_roster_ids.length}
                  onClick={() => {
                    setUnitAssignee(activeProject.selected_roster_ids[0] ?? '');
                    setUnitReviewer('');
                    setDispatchOpen((v) => !v);
                  }}
                >
                  <Plus size={12} aria-hidden="true" /> Dispatch Work Unit
                </button>
              )}
            </div>

            {dispatchOpen && (
              <form onSubmit={handleDispatchUnit} className="wb-panel border rounded-xl p-3 space-y-2">
                <div className="text-xs font-semibold">Dispatch Scoped Work Unit</div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <input type="text" required value={unitId} onChange={(e) => setUnitId(e.target.value)} placeholder="work_unit_id (e.g. api-v2)" className="wb-input text-xs" />
                  <input type="text" required value={unitTitle} onChange={(e) => setUnitTitle(e.target.value)} placeholder="Deliverable title" className="wb-input text-xs" />
                  <select aria-label="Deliverable kind" value={unitKind} onChange={(e) => setUnitKind(e.target.value as 'code_repo' | 'docs_text' | 'review')} className="wb-input text-xs">
                    <option value="docs_text">Docs / Text (zero worktree)</option>
                    <option value="code_repo">Code / Repo (isolated worktree)</option>
                    <option value="review">Independent Review</option>
                  </select>
                  <select required aria-label="Assignee" value={unitAssignee} onChange={(e) => { setUnitAssignee(e.target.value); setUnitReviewer(''); }} className="wb-input text-xs">
                    <option value="">Choose a project agent</option>
                    {activeProject.selected_roster_ids.map((id) => <option key={id}>{id}</option>)}
                  </select>
                  {unitKind === 'code_repo' ? <>
                    <input className="wb-input text-xs" required aria-label="Editable paths" placeholder="Editable paths, comma separated"
                      value={unitPaths} onChange={e => setUnitPaths(e.target.value)} />
                    <input className="wb-input text-xs" required aria-label="Approved check IDs" placeholder="Approved check IDs, comma separated"
                      value={unitChecks} onChange={e => setUnitChecks(e.target.value)} />
                    <p className="wb-muted text-xs">The paired operator independently reviews the worker’s changes.</p>
                  </> : <select aria-label="Independent reviewer"  value={unitReviewer} onChange={(e) => setUnitReviewer(e.target.value)} className="wb-input text-xs">
                    <option value="">No independent reviewer</option>
                    {activeProject.selected_roster_ids.filter((id) => id !== unitAssignee).map((id) => <option key={id}>{id}</option>)}
                  </select>}
                </div>
                <div className="flex justify-end gap-2">
                  <button type="button" className="wb-btn text-xs" onClick={() => setDispatchOpen(false)}>Cancel</button>
                  <button type="submit" disabled={busy} className="wb-btn wb-btn-accent text-xs">Dispatch</button>
                </div>
              </form>
            )}

            <div role="tabpanel" id="project-section" aria-labelledby={`project-tab-${subTab}`}>
            {subTab === 'root' && (
              <div className="space-y-3" aria-live="polite">
                <div className="space-y-2 max-h-[340px] overflow-y-auto">
                  {rootTurns.length === 0 ? (
                    <p className="text-xs opacity-70">Root Project Thread is ready. Coordinate your Project Boss or dispatch tracked tasks above.</p>
                  ) : (
                    rootTurns.map((m) => (
                      <div key={m.id} className="wb-panel border rounded-xl p-2.5 text-xs space-y-1">
                        <div className="font-semibold opacity-80">{m.role}</div>
                        <div className="whitespace-pre-wrap">{m.content}</div>
                      </div>
                    ))
                  )}
                </div>
                {activeProject.status !== 'archived' && board.rootThread && (
                  <form onSubmit={handleSendRootMessage} className="flex gap-2">
                    <input
                      type="text"
                      value={rootMsg}
                      onChange={(e) => setRootMsg(e.target.value)}
                      placeholder="Post goal or follow-up to Root Thread..."
                      aria-label="Message Project Root Thread"
                      className="wb-input flex-1 text-xs"
                    />
                    <button type="submit" disabled={busy || !rootMsg.trim()} className="wb-btn wb-btn-accent text-xs">
                      <Send size={12} aria-hidden="true" /> Add note
                    </button>
                  </form>
                )}
              </div>
            )}

            {subTab === 'outbox' && (
              <div className="space-y-2">
                <div className="text-xs opacity-80">
                  Completion Gate: {board.completionReadiness.ready ? 'Ready to complete' : board.completionReadiness.reason}
                </div>
                <GitHubQueueAssurancePane key={activeProject.project_id} projectId={activeProject.project_id} />
                {board.outbox.length === 0 ? (
                  <p className="text-xs opacity-70">No work units dispatched yet.</p>
                ) : (
                  board.outbox.map((o) => {
                    const draft = o.runtime_session_id && o.evidence && board.childThreads
                      .find((child) => child.threadId === o.child_thread_id)?.messages
                      ?.find((msg) => o.evidence?.artifact_refs?.[0] === `thread:${o.child_thread_id}#${msg.id}`);
                    const reviewing = o.runtime_session_id?.startsWith('project-review-');
                    const endpoint = '/api/workbench/projects/' + encodeURIComponent(activeProject.project_id)
                      + '/outbox/' + encodeURIComponent(o.operation_id);
                    const editor = board?.worktree_profiles?.[o.operation_id];
                    const execModeLabel = o.execution_mode === 'isolated_worktree' ? 'Isolated worktree' : 'Draft proposal';
                    const prov = o.evidence?.verification_provenance;
                    const provenanceLabel = prov === 'aos_verified'
                      ? o.evidence?.verified_tests_passed ? 'AOS verified' : 'AOS check failed or expired'
                      : prov === 'ci_observed'
                        ? 'CI observed'
                        : prov === 'legacy_worker_reported'
                          ? 'Legacy worker report'
                          : o.evidence?.verified_tests_passed
                            ? 'Unverified worker report'
                            : null;
                    return (
                    <div key={o.operation_id} className="wb-panel border rounded-xl p-3 space-y-1.5 text-xs">
                      {sameSelection && flowReview?.operationId === o.operation_id && (
                        <div ref={flowReviewRef} tabIndex={-1} data-testid="desktop-flow-review-target" className="break-all">
                          <strong>Selected assignment {o.work_unit_id} · Revision {o.assignment_revision}</strong>
                          {flowReview.selectionDigest && <p>Reviewed selection <code>{flowReview.selectionDigest}</code></p>}
                          {o.execution_mode !== 'isolated_worktree' && !draft && <p>No local worktree or draft is available for this assignment.</p>}
                        </div>
                      )}
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <strong>{o.work_unit_id}</strong>
                        <div className="flex flex-wrap gap-1">
                          <span className="wb-badge">{o.status === 'active' ? (o.runtime_session_id ? 'Running' : 'Assigned') : o.status.replaceAll('_', ' ')}</span>
                          <span className="wb-badge">{o.deliverable_kind}</span>
                          <span className="wb-badge" data-testid="desktop-outbox-mode-badge">{execModeLabel}</span>
                          {provenanceLabel && (
                            <span
                              className="wb-badge"
                              style={{
                                borderColor: o.evidence?.verified_tests_passed && (prov === 'aos_verified' || prov === 'ci_observed') ? 'var(--wb-success)' : 'var(--wb-warn)',
                                color: o.evidence?.verified_tests_passed && (prov === 'aos_verified' || prov === 'ci_observed') ? 'var(--wb-success)' : 'var(--wb-warn)',
                              }}
                              data-testid="desktop-outbox-provenance-badge"
                            >
                              {provenanceLabel}
                            </span>
                          )}
                          <span className="wb-badge">rev {o.assignment_revision}</span>
                        </div>
                      </div>
                      <div className="flex flex-wrap gap-1.5 text-[11px] opacity-85">
                        <span>Assignee: {o.assignee_agent_id}</span>
                        {o.reviewer_agent_id && <span>· Reviewer: {o.reviewer_agent_id}</span>}
                        <span>· {o.billing_mode} ({o.estimated_cost_usd > 0 ? `$${o.estimated_cost_usd.toFixed(4)}` : '$0'})</span>
                        <span>· {o.requires_worktree ? (o.worktree_branch ? `Branch: ${o.worktree_branch}` : 'Isolated worktree') : 'No worktree'}</span>
                      </div>
                      {o.blocked_reason && <div className="text-[11px] text-[var(--wb-warn)]">Blocked: {o.blocked_reason}</div>}
                      {o.reconciliation_required && (
                        <div className="flex flex-wrap items-center gap-2 rounded border px-2 py-1 text-[11px]" style={{ borderColor: 'var(--wb-warn)', color: 'var(--wb-warn)' }} data-testid="desktop-reconciliation-required-banner">
                          <span>Reconciliation required — inspect external PR/payment state before retrying. Local rollback never reverses external actions.</span>
                        </div>
                      )}
                      {o.reviewed_selection_digest && o.tested_tree_sha256 !== o.reviewed_selection_digest && (
                        <div className="flex flex-wrap items-center gap-2 rounded border px-2 py-1 text-[11px]" style={{ borderColor: 'var(--wb-warn)', color: 'var(--wb-warn)' }} data-testid="desktop-retest-required-banner">
                          <span>Selection changed — prior test pass expired. Retest the trimmed selection before opening a Draft PR.</span>
                        </div>
                      )}
                      {activeProject.status === 'active' && o.status === 'in_review' && o.execution_mode === 'isolated_worktree' && !o.pr_url && (
                        o.reconciliation_required
                          ? <button type="button" className="wb-btn text-xs" disabled={busy} onClick={async () => {
                            if (!window.confirm('Resume the same approved draft PR operation and check for an existing PR first?')) return;
                            setBusy(true);
                            try {
                              await fetchJson(endpoint + '/publish-draft-pr', { method: 'POST',
                                body: JSON.stringify({ confirmed: true, expected_assignment_revision: o.assignment_revision }) });
                              await loadBoard(activeProject.project_id);
                            } catch (err) { setLocalError(extractErrorMessage(err)); }
                            finally { setBusy(false); }
                          }}>Reconcile approved draft</button>
                          : <>
                            <button type="button" className="wb-btn text-xs" onClick={() => {
                              setFlowReview(null);
                              setReviewUnit(reviewUnit === o.operation_id ? '' : o.operation_id);
                            }}>
                              {reviewUnit === o.operation_id ? 'Close review' : 'Review changes and prepare draft PR'}
                            </button>
                            {reviewUnit === o.operation_id && (!flowReview || sameSelection) && <WorktreeReviewPane
                              key={o.operation_id + '-' + o.assignment_revision} threadId={o.child_thread_id} thread={null}
                              projectUnit={{ endpoint, operationId: o.operation_id, revision: o.assignment_revision,
                                refresh: () => loadBoard(activeProject.project_id) }}
                              onError={setLocalError} onStatus={reviewStatus} />}
                          </>
                      )}
                      {o.pr_url && (
                        <div className="flex flex-wrap items-center gap-2 text-[11px]" data-testid="desktop-linked-draft-pr">
                          <a href={o.pr_url} target="_blank" rel="noopener noreferrer" className="underline">
                            Draft PR #{o.pr_number ?? '—'}
                          </a>
                          {o.delivery_record_id && (
                            <DeliveryRecordView key={endpoint + ':' + o.delivery_record_id} endpoint={endpoint} id={o.delivery_record_id} />
                          )}
                        </div>
                      )}
                      {activeProject.status === 'active' && o.status === 'active' && !o.blocked_reason && (
                        o.runtime_session_id ? <p role="status">{reviewing ? 'Independent review in progress' : 'Running locally'}</p> :
                          <div className="flex flex-wrap items-center gap-2">
                            <span>Awaiting start</span>
                            {o.requires_worktree && !editor && (
                              <span className="wb-muted">No approved local editing profile. A draft leaves files unchanged.</span>
                            )}
                            {o.requires_worktree && editor && (
                              <button
                                type="button"
                                disabled={busy}
                                className="wb-btn wb-btn-accent text-xs"
                                data-testid="desktop-run-isolated-worktree-btn"
                                onClick={async () => {
                                  if (!board) return;
                                  setBusy(true);
                                  setLocalError(null);
                                  try {
                                    await fetchJson(
                                      `/api/workbench/projects/${encodeURIComponent(board.project.project_id)}/outbox/${encodeURIComponent(o.operation_id)}/execute-worktree`,
                                      {
                                        method: 'POST',
                                        body: JSON.stringify({
                                          confirmed: true,
                                          expected_assignment_revision: o.assignment_revision,
                                          profile_id: editor.id,
                                        }),
                                      },
                                    );
                                    await loadBoard(board.project.project_id);
                                    onStatus?.(`Isolated worktree run completed for ${o.work_unit_id}.`);
                                  } catch (err) {
                                    await loadBoard(board.project.project_id);
                                    setLocalError(extractErrorMessage(err));
                                  } finally {
                                    setBusy(false);
                                  }
                                }}
                              >
                                Run in isolated worktree with {editor.label}
                              </button>
                            )}
                            <button type="button" disabled={busy} className="wb-btn text-xs" onClick={() => void handleRun(o, 'start')}>Run local draft</button>
                          </div>
                      )}
                      {(o.status === 'failed' || (o.status === 'blocked' && !o.blocked_reason?.startsWith('awaiting_human_approval'))) && activeProject.status === 'active' &&
                        <button type="button" className="wb-btn text-xs" disabled={busy} onClick={() => void handleRun(o, 'control')}>Resume assignment</button>}
                      {activeProject.status === 'active' && o.status !== 'completed' && (
                        <>
                          <WorkerHandoffRecoveryPane
                            endpoint={endpoint}
                            assignmentRevision={o.assignment_revision}
                            rosterIds={activeProject.selected_roster_ids}
                            assigneeId={o.assignee_agent_id}
                            onCommitted={() => loadBoard(activeProject.project_id)}
                          />
                          <SecondOpinionConsultPane
                            endpoint={endpoint}
                            localOnly={o.local_only === true}
                          />
                          <PluginInstallPreviewPane projectId={activeProject.project_id} />
                        </>
                      )}
                      {o.evidence && (
                        <div className="text-[11px] opacity-80">
                          Evidence ({o.evidence.output_digest.slice(0, 12)}): {o.evidence.summary}
                          {o.runtime_session_id && o.execution_mode !== 'isolated_worktree' && o.status === 'in_review' && (draft ? (
                            <div className="my-2 space-y-2 text-sm">
                              <p className="whitespace-pre-wrap">{draft.content}</p>
                              {o.requires_worktree ? (
                                <p>Code proposal only. Complete the work in the isolated worktree and submit test evidence.</p>
                              ) : activeProject.status === 'active' && (
                                <div className="flex flex-wrap gap-2 items-center">
                                  {o.reviewer_agent_id ? (
                                    <>
                                      <p className="w-full">Approval by {o.reviewer_agent_id} will complete this task.</p>
                                      <button type="button" className="wb-btn text-xs" disabled={busy} onClick={() => void handleRun(o, 'review')}>Run independent review</button>
                                    </>
                                  ) : (
                                    <button type="button" className="wb-btn text-xs" disabled={busy} onClick={() => void handleRun(o, 'accept')}>Accept reviewed draft</button>
                                  )}
                                  {!o.requires_human_approval && <button type="button" className="wb-btn text-xs" disabled={busy} onClick={() => void handleRun(o, 'control')}>Return for revision</button>}
                                </div>
                              )}
                            </div>
                          ) : <p>Draft unavailable. Refresh the project before reviewing.</p>)}
                          {o.evidence.review_verdict ? ` · Review: ${o.evidence.review_verdict}` : ''}
                        </div>
                      )}
                      {o.status === 'cancelled' && activeProject.status === 'active' && (o.disposition === 'explicitly_skipped'
                        ? <p>Skipped. No completion evidence.</p>
                        : board.completionReadiness.blocking_work_units?.includes(o.work_unit_id) &&
                          <button type="button" className="wb-btn text-xs" disabled={busy} onClick={() => void handleRun(o, 'skip')}>Mark cancelled task as skipped</button>)}
                      {activeProject.status === 'active' && !['completed', 'cancelled'].includes(o.status) && (
                        <button type="button" className="wb-btn text-xs" disabled={busy} onClick={() => void handleRun(o, 'cancel')}>Cancel assignment</button>
                      )}
                    </div>
                    );
                  })
                )}
              </div>
            )}

            {subTab === 'children' && (
              <div className="space-y-2">
                {board.childThreads.length === 0 ? (
                  <p className="text-xs opacity-70">No child threads yet.</p>
                ) : (
                  board.childThreads.map((ct) => (
                    <div key={ct.threadId} className="wb-panel border rounded-xl p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="space-y-0.5">
                        <strong>{ct.title}</strong>
                        <div className="text-[11px] opacity-75">
                          Depth {ct.threadDepth ?? 1} · {ct.branch ? `Branch: ${ct.branch}` : 'Shared workspace'} · Agents: {(ct.assignedAgents ?? []).join(', ') || 'Unassigned'}
                        </div>
                      </div>
                      {onOpenThread && (
                        <button type="button" className="wb-btn text-xs" onClick={() => onOpenThread(ct.threadId)}>
                          Open Thread
                        </button>
                      )}
                    </div>
                  ))
                )}
              </div>
            )}

            {subTab === 'context' && (
              <div className="space-y-4" data-testid="desktop-project-context-panel">
                <div className="wb-panel border rounded-xl p-3 space-y-2 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <strong className="flex items-center gap-1.5">
                      <BookOpen size={13} aria-hidden="true" /> Canonical Scope: <code>project:{activeProject.project_id}</code>
                    </strong>
                    <span className="wb-badge">Residency: {contextResidency}</span>
                  </div>
                  <p className="opacity-80">
                    Scoped context stays strictly isolated to this project. Summaries inherit the strictest source ACL, and withdrawal immediately evicts indexes and quarantines downstream Forge candidates.
                  </p>
                </div>

                {activeProject.status !== 'archived' && (
                  <form onSubmit={handlePublishContext} className="wb-panel border rounded-xl p-3 space-y-2 text-xs">
                    <div className="font-semibold">Publish Scoped Context Item</div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <select aria-label="Source thread" value={sourceThread} onChange={(e) => setSourceThread(e.target.value)} className="wb-input text-xs">
                        <option value="">Project root</option>
                        {board.childThreads.map((thread) => <option key={thread.threadId} value={thread.threadId}>{thread.title}</option>)}
                      </select>
                      <input type="text" required value={ctxTitle} onChange={(e) => setCtxTitle(e.target.value)} aria-label="Decision or rule title" placeholder="Decision or rule title" className="wb-input text-xs" />
                      <select aria-label="Context tier" value={ctxTier} onChange={(e) => setCtxTier(e.target.value as 'reviewed_knowledge' | 'pinned_charter' | 'durable_memory')} className="wb-input text-xs">
                        <option value="reviewed_knowledge">Reviewed Knowledge</option>
                        <option value="pinned_charter">Pinned Charter</option>
                        <option value="durable_memory">Durable Memory</option>
                      </select>
                      <select aria-label="Content rights" value={ctxRights} onChange={(e) => setCtxRights(e.target.value as 'owned_permitted' | 'open_source_permitted' | 'frontier_provider_restricted')} className="wb-input text-xs">
                        <option value="owned_permitted">Owned · Permitted</option>
                        <option value="open_source_permitted">Open Source · Permitted</option>
                        <option value="frontier_provider_restricted">Frontier Provider (Auto-Excluded)</option>
                      </select>
                    </div>
                    <textarea required rows={2} aria-label="Reviewed context" value={ctxContent} onChange={(e) => setCtxContent(e.target.value)} placeholder="Verified project decision or architectural rule (secrets & hidden CoT rejected)" className="wb-input w-full text-xs" />
                    <div className="flex justify-end">
                      <button type="submit" disabled={busy} className="wb-btn wb-btn-accent text-xs">Publish Context</button>
                    </div>
                  </form>
                )}

                <div className="space-y-2">
                  <p role="status" className="text-xs wb-muted">Reviewed sources · {contextItems.length} of {catalogPage.total_accessible ?? contextItems.length}</p>
                  {contextItems.length === 0 ? (
                    <p className="text-xs opacity-70">No reviewed sources are available yet.</p>
                  ) : (
                    contextItems.map((it) => (
                      <div key={it.item_id} className="wb-panel border rounded-xl p-3 space-y-1 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <label className="flex items-center gap-2">
                              <input type="checkbox" disabled={busy || activeProject.status === 'archived'} checked={selectedItems.includes(it.item_id)}
                                aria-label={`Include ${it.title} in dataset preview`}
                                onChange={(e) => {
                                  setSelectedItems(e.target.checked ? [...selectedItems, it.item_id] : selectedItems.filter((id) => id !== it.item_id));
                                  setForgePreview(null);
                                  setForgeCurateChecked(false);
                                }} />
                              <strong>{it.title}</strong>
                            </label>
                            <span className="wb-badge">{it.tier.replaceAll('_', ' ')}</span>
                            <span className="wb-badge">rev {it.revision}</span>
                            <span className="wb-badge">{it.rights_classification.replaceAll('_', ' ')}</span>
                          </div>
                          {activeProject.status !== 'archived' && (
                            <button type="button" disabled={busy} className="wb-btn text-xs" onClick={() => void handleWithdrawContext(it.item_id)}>
                              Withdraw
                            </button>
                          )}
                        </div>
                        <p className="opacity-85 whitespace-pre-wrap">{it.content}</p>
                        <div className="text-[10px] opacity-70">Scope: {it.scope} · Source: {it.source_ref} · SHA {it.content_sha256.slice(0, 12)}</div>
                      </div>
                    ))
                  )}
                  {catalogPage.next_offset != null && (
                    <button type="button" className="wb-btn" disabled={busy} onClick={() => void loadMoreContext()}>Load more sources</button>
                  )}
                </div>

                <div className="wb-panel border rounded-xl p-3 space-y-2.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <strong>Create training dataset from project (Controlled Forge)</strong>
                    <div className="flex flex-wrap gap-1">
                      <span className="wb-badge">Training Capture: Default OFF</span>
                      <span className="wb-badge">
                        Available grants: {forgeInfo.grants.filter((g) => !g.consumed_at && !g.revoked_at && (!g.expires_at || Date.parse(g.expires_at) > Date.now())).length}
                      </span>
                    </div>
                  </div>
                  {forgeInfo.grants.some((g) => !g.revoked_at && (!g.expires_at || Date.parse(g.expires_at) > Date.now())) && (
                    <div className="flex flex-wrap gap-1.5">
                      {forgeInfo.grants
                        .filter((g) => !g.revoked_at && (!g.expires_at || Date.parse(g.expires_at) > Date.now()))
                        .map((g) => (
                          <span key={g.grant_id} className="wb-badge inline-flex items-center gap-1.5">
                            <span>{g.purpose}{g.target_agent_id ? ` · ${g.target_agent_id}` : ''}{g.consumed_at ? ' · used' : ''}</span>
                            <button
                              type="button"
                              disabled={busy}
                              className="underline text-[10px]"
                              onClick={() => void handleRevokeForgeGrant(g.grant_id)}
                            >
                              Revoke
                            </button>
                          </span>
                        ))}
                    </div>
                  )}
                  {forgeInfo.hardware && (
                    <div className="text-[11px] opacity-80">
                      Detected local host: {forgeInfo.hardware.platform}/{forgeInfo.hardware.arch} · {forgeInfo.hardware.totalRamGb} GB RAM · Backends: {forgeInfo.hardware.supportedBackends.join(', ') || 'none'} · {forgeInfo.hardware.disclosure}
                    </div>
                  )}
                  <label className="flex items-center gap-2 cursor-pointer min-h-10">
                    <input type="checkbox" disabled={busy || !forgePreview?.row_counts.total} checked={forgeCurateChecked} onChange={(e) => setForgeCurateChecked(e.target.checked)} />
                    <span>I authorize creating this dataset from the reviewed selection.</span>
                  </label>
                  <div className="flex flex-wrap gap-2">
                    <span className="self-center" role="status">{selectedItems.length ? `${selectedItems.length} selected` : 'Select context items above to preview.'}</span>
                    <button type="button" disabled={busy || !selectedItems.length} className="wb-btn text-xs" onClick={() => void handleForgePreview()}>
                      Run Redacted Preview
                    </button>
                    <button type="button" disabled={busy || !forgeCurateChecked || !forgePreview?.row_counts.total} className="wb-btn wb-btn-accent text-xs" onClick={() => void handleForgeCompile()}>
                      Compile Immutable Dataset
                    </button>
                  </div>
                  {forgePreview && (
                    <div className="p-2 rounded border text-[11px] space-y-1">
                      <div>
                        Preview · SHA {forgePreview.dataset_digest.slice(0, 12)} · <strong>{forgePreview.row_counts.total}</strong> eligible row(s) · Splits: train={forgePreview.split_counts.train}, val={forgePreview.split_counts.validation}, held_out={forgePreview.split_counts.held_out}
                      </div>
                      {forgePreview.exclusions.length > 0 && (
                        <div>
                          Excluded ({forgePreview.exclusions.length}): {forgePreview.exclusions.map((e) => `${e.source_id} (${e.reason})`).join('; ')}
                        </div>
                      )}
                    </div>
                  )}
                  {forgeInfo.manifests.length > 0 && (
                    <div className="space-y-1 pt-1">
                      <div className="font-semibold">Compiled Datasets ({forgeInfo.manifests.length})</div>
                      {activeProject.status === 'active' && forgeInfo.hardware?.supportedBackends.includes('cpu_sft') && (
                        <div className="space-y-2 my-2">
                          <label>Local training target
                            <select className="wb-input w-full text-xs" value={trainTarget} disabled={busy} onChange={(e) => setTrainTarget(e.target.value)}>
                              <option value="">Select a project agent</option>
                              {activeProject.selected_roster_ids.map((id) => <option key={id}>{id}</option>)}
                            </select>
                          </label>
                          <p>CPU training learns to choose among approved responses. Use distinct source threads, at least two training responses and a separate held-out example. No cloud calls or changes to your LLM.</p>
                        </div>
                      )}
                      {forgeInfo.manifests.map((mf) => (
                        <div key={mf.dataset_id} className="p-2 rounded border text-[11px] flex flex-wrap justify-between gap-2">
                          <span><code>{mf.dataset_id}</code> · {mf.row_counts.total} rows · SHA {mf.dataset_digest.slice(0, 12)}</span>
                          {!mf.available && <span>Dataset unavailable. Review current sources and compile a new dataset.</span>}
                          <button type="button" className="wb-btn text-xs" disabled={busy || !mf.available} onClick={() => void handleExport(mf)}>Export private archive</button>
                          {activeProject.status === 'active' && forgeInfo.hardware?.supportedBackends.includes('cpu_sft') &&
                            <button type="button" className="wb-btn text-xs" disabled={busy || !mf.available || !trainTarget || mf.split_counts.train < 2 || !mf.split_counts.held_out}
                              onClick={() => void runForgeAction({ kind: 'train', dataset: mf })}>Train locally</button>}
                          <span>train={mf.split_counts.train} / held_out={mf.split_counts.held_out}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  {forgeInfo.generations.length > 0 && (
                    <div className="space-y-1 pt-1">
                      <div className="font-semibold">Local Model Generations ({forgeInfo.generations.length})</div>
                      {forgeInfo.generations.map((g) => (
                        <div key={g.generation_id} className="p-2 rounded border text-[11px] flex flex-wrap items-center justify-between gap-2">
                          <span>
                            <code>{g.generation_id}</code> ({g.agent_id}) · {g.status} · [{g.evidence_class}] · held_out {g.held_out_score} vs {g.baseline_score}
                          </span>
                          {g.backend === 'cpu_sft' && (
                            <p>Held-out gate {g.eval_gate_passed ? 'passed' : 'blocked'} · Safety gate {g.redteam_gate_passed ? 'passed' : 'blocked'}</p>
                          )}
                          {g.backend === 'cpu_sft' && g.status === 'candidate' && activeProject.status === 'active' &&
                            <button type="button" className="wb-btn text-xs" disabled={busy || !g.eval_gate_passed || !g.redteam_gate_passed}
                              onClick={() => void runForgeAction({ kind: 'activate', generation: g })}>Activate classifier</button>}
                          {g.backend === 'cpu_sft' && g.status === 'active' && activeProject.status === 'active' && (
                            <form className="w-full space-y-2" onSubmit={(e) => {
                              e.preventDefault();
                              void runForgeAction({ kind: 'predict', generation: g, prompt: String(new FormData(e.currentTarget).get('query') ?? '') });
                            }}>
                              <input className="wb-input w-full" aria-label="Local classifier input" name="query" maxLength={4096} required placeholder="Try a question" />
                              <button className="wb-btn text-xs" type="submit" disabled={busy}>Test locally</button>
                              {prediction?.generation === g.generation_id && <p role="status">{prediction.text}</p>}
                            </form>
                          )}
                          {g.status === 'rolled_back' && g.eval_gate_passed && g.redteam_gate_passed && activeProject.status === 'active' && (
                            <button type="button" disabled={busy} className="wb-btn text-xs" onClick={() => void handleForgeRollback(g.agent_id, g.generation_id)}>
                              Restore this generation
                            </button>
                          )}
                          {g.status === 'active' && (
                            <button type="button" disabled={busy} className="wb-btn text-xs" onClick={() => void handleForgeRollback(g.agent_id)}>
                              <RotateCcw size={11} aria-hidden="true" /> Rollback to Baseline
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {subTab === 'requests' && (
              <div className="space-y-2">
                {board.requests.length === 0 ? (
                  <p className="text-xs opacity-70">No scoped requests pending. Human-only actions escalate here with single-use DecisionReceipts.</p>
                ) : (
                  board.requests.map((r) => (
                    <div key={r.request_id} className="wb-panel border rounded-xl p-3 space-y-1 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <strong>{r.title}</strong>
                        <span className="wb-badge">{r.category} · {r.status}</span>
                      </div>
                      <p className="opacity-80">{r.description}</p>
                      <p>Agent {r.agent_id} · Request {r.request_id}</p>
                      <div className="text-[10px] opacity-70">Terms digest: {r.terms_digest}</div>
                      {['pending', 'deferred'].includes(r.status) && activeProject.status !== 'archived' && (
                        <details>
                          <summary>Review this decision</summary>
                          <form onSubmit={(e) => void decideRequest(e, r.request_id)} className="space-y-2">
                            <p>Restricted decisions require a signed DecisionReceipt for this request. Never paste a private key.</p>
                            <label>Signed DecisionReceipt JSON
                              <textarea className="wb-input w-full" autoComplete="off" spellCheck={false} rows={3} name="receipt" maxLength={32768} />
                            </label>
                            <div className="flex flex-wrap gap-2">
                              <button className="wb-btn" type="submit" value="deferred" disabled={busy}>Defer</button>
                              <button className="wb-btn" type="submit" value="rejected" disabled={busy}>Reject</button>
                              <button className="wb-btn" type="submit" value="approved" disabled={busy}>Approve this request</button>
                            </div>
                          </form>
                        </details>
                      )}
                    </div>
                  ))
                )}
              </div>
            )}
            </div>
          </>
        )}
      </section>
    </div>
      )}
    </div>
  );
}
