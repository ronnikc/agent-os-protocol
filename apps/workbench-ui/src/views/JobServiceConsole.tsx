// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createJobServiceComparison,
  createJobServiceGrant,
  createJobServiceInvitation,
  extractErrorMessage,
  getJobServiceCallerConfig,
  getJobServiceDetail,
  getJobServiceMetrics,
  invokeJobService,
  listJobServiceComparisons,
  listJobServiceGrants,
  listJobServiceInvitations,
  listJobServiceInvocations,
  listJobServices,
  pauseJobService,
  promoteJobService,
  promoteJobServiceRevision,
  resolveJobServiceInvocation,
  resumeJobService,
  revokeJobServiceGrant,
  revokeJobServiceInvitation,
  rollbackJobService,
  rotateJobServiceGrant,
  saveJobServiceCallerConfig,
  stageJobServiceRevision,
  validateJobService,
  validateJobServiceRevision,
  type JobServiceCallerOriginConfigView,
  type JobServiceComparisonView,
  type JobServiceDetailView,
  type JobServiceFormFieldView,
  type JobServiceGrantView,
  type JobServiceInvitationView,
  type JobServiceInvocationView,
  type JobServiceMetricsView,
  type JobServiceSummaryView,
} from '../api';

interface JobServiceConsoleProps {
  onStatus?: (msg: string) => void;
  onError?: (msg: string | null) => void;
}

function parseFieldValue(field: JobServiceFormFieldView, raw: string): unknown {
  if (raw.trim() === '' && field.nullable) return null;
  switch (field.type) {
    case 'integer': {
      return raw.trim() ? Number(raw) : raw;
    }
    case 'number': {
      return raw.trim() ? Number(raw) : raw;
    }
    case 'boolean':
      return raw === 'true' ? true : raw === 'false' ? false : raw;
    case 'array':
    case 'object':
      return JSON.parse(raw);
    default:
      return raw;
  }
}

function formatFieldValue(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value, null, 2);
}

export function JobServiceConsole({ onStatus, onError }: JobServiceConsoleProps) {
  const [services, setServices] = useState<JobServiceSummaryView[]>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const selected = useRef(selectedId);
  selected.current = selectedId;
  const [detail, setDetail] = useState<JobServiceDetailView | null>(null);
  const [grants, setGrants] = useState<JobServiceGrantView[]>([]);
  const [invocations, setInvocations] = useState<JobServiceInvocationView[]>([]);
  const [comparisons, setComparisons] = useState<JobServiceComparisonView[]>([]);
  const [metrics, setMetrics] = useState<JobServiceMetricsView | null>(null);
  const [stageTrialId, setStageTrialId] = useState('');
  const [busy, setBusy] = useState(false);

  // Grant & scoped invitation state (37.7.0)
  const [newCallerId, setNewCallerId] = useState('');
  const [newCallerLabel, setNewCallerLabel] = useState('');
  const [issuedToken, setIssuedToken] = useState<string | null>(null);
  const [callerConfig, setCallerConfig] = useState<JobServiceCallerOriginConfigView | null>(null);
  const [tlsConfirmed, setTlsConfirmed] = useState(false);
  const [callerOriginDraft, setCallerOriginDraft] = useState('');
  const [invitations, setInvitations] = useState<JobServiceInvitationView[]>([]);
  const [invTotal, setInvTotal] = useState(0);
  const [invPage, setInvPage] = useState(1);
  const [invAudience, setInvAudience] = useState('second-machine');
  const [invMaxCalls, setInvMaxCalls] = useState('25');
  const [invHours, setInvHours] = useState('24');
  const [issuedInviteCode, setIssuedInviteCode] = useState<string | null>(null);
  const [confirmRevokeGrantId, setConfirmRevokeGrantId] = useState<string | null>(null);
  const [liveMsg, setLiveMsg] = useState('');

  // Generic schema-driven submission form state (no job-specific branching)
  const [callerAudience, setCallerAudience] = useState('');
  const [callerToken, setCallerToken] = useState('');
  const [idempotencyKey, setIdempotencyKey] = useState(`form-${crypto.randomUUID()}`);
  const [formValues, setFormValues] = useState<Record<string, string>>({});
  const [lastResult, setLastResult] = useState<JobServiceInvocationView | null>(null);

  // Interactive Decision Report comparison state
  const [baselineInvId, setBaselineInvId] = useState('');
  const [revisedInvId, setRevisedInvId] = useState('');
  const [assumptionNote, setAssumptionNote] = useState('');

  const loadServices = useCallback(async () => {
    try {
      const res = await listJobServices();
      setServices(res.data ?? []);
      if (!selectedId && res.data?.[0]?.serviceId) {
        setSelectedId(res.data[0].serviceId);
      }
    } catch (err) {
      onError?.(`Failed to load shared services: ${extractErrorMessage(err)}`);
    }
  }, [onError, selectedId]);

  const loadDetail = useCallback(async (id: string) => {
    if (!id) {
      setDetail(null);
      return;
    }
    try {
      const [d, g, inv, cmp, m, ivs, cfg] = await Promise.all([
        getJobServiceDetail(id),
        listJobServiceGrants(id),
        listJobServiceInvocations(id),
        listJobServiceComparisons(id),
        getJobServiceMetrics(id),
        listJobServiceInvitations(id, invPage, 10),
        getJobServiceCallerConfig().catch(() => ({ ok: true as const, config: null, loopbackCallerOrigin: null })),
      ]);
      if (selected.current !== id) return;
      setDetail(d);
      setGrants(g.data ?? []);
      setInvocations(inv.data ?? []);
      setComparisons(cmp.data ?? []);
      setMetrics(m.metrics ?? null);
      setInvitations(ivs.data ?? []);
      setInvTotal(ivs.total ?? 0);
      setCallerConfig(cfg.config);
      if (cfg.config?.callerOrigin) setCallerOriginDraft((prev) => prev || cfg.config!.callerOrigin);
      const exampleInput = d.descriptor?.publicExampleFixtures?.[0]?.input;
      if (d.formSchema?.fields && exampleInput) {
        const nextVals: Record<string, string> = {};
        for (const f of d.formSchema.fields) {
          nextVals[f.name] = formatFieldValue(exampleInput[f.name]);
        }
        setFormValues(nextVals);
      }
    } catch (err) {
      onError?.(`Failed to load service detail: ${extractErrorMessage(err)}`);
    }
  }, [onError, invPage]);

  useEffect(() => {
    void loadServices();
  }, [loadServices]);

  useEffect(() => {
    setIssuedToken(null);
    setIssuedInviteCode(null);
    setCallerToken('');
    setCallerAudience('');
    setLastResult(null);
    setDetail(null);
    setBaselineInvId('');
    setRevisedInvId('');
    if (selectedId) void loadDetail(selectedId);
  }, [selectedId, loadDetail]);

  const handleValidate = async (revisionId?: string) => {
    if (!selectedId) return;
    setBusy(true);
    try {
      const res = await validateJobService(selectedId, revisionId);
      onStatus?.(
        res.ok
          ? `Target probe passed (${res.validationReport.checksPassed}/${res.validationReport.checksTotal} checks).`
          : `Target probe failed: ${res.validationReport.failureDetail || res.validationReport.failureCode}`,
      );
      await loadDetail(selectedId);
    } catch (err) {
      onError?.(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handlePromote = async (revisionId: string) => {
    if (!selectedId) return;
    setBusy(true);
    try {
      await promoteJobService(selectedId, revisionId);
      onStatus?.(`Promoted revision ${revisionId}.`);
      await loadServices();
      await loadDetail(selectedId);
    } catch (err) {
      onError?.(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handlePause = async () => {
    if (!selectedId) return;
    setBusy(true);
    try {
      await pauseJobService(selectedId);
      onStatus?.('Service paused. New invocations are blocked immediately.');
      await loadServices();
      await loadDetail(selectedId);
    } catch (err) {
      onError?.(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleResume = async () => {
    if (!selectedId) return;
    setBusy(true);
    try {
      await resumeJobService(selectedId);
      onStatus?.('Service resumed.');
      await loadServices();
      await loadDetail(selectedId);
    } catch (err) {
      onError?.(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRollback = async (targetRevisionId?: string) => {
    if (!selectedId) return;
    setBusy(true);
    try {
      const res = await rollbackJobService(selectedId, targetRevisionId);
      onStatus?.(`Rolled back new requests to ${res.activeRevision.revisionId}. In-flight requests stay pinned.`);
      await loadServices();
      await loadDetail(selectedId);
    } catch (err) {
      onError?.(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStageUpdate = async () => {
    if (!selectedId || !stageTrialId.trim()) return;
    setBusy(true);
    try {
      const res = await stageJobServiceRevision(selectedId, { sourceTrialId: stageTrialId.trim() });
      setStageTrialId('');
      onStatus?.(`Staged candidate revision ${res.revision.revisionId} (active revision unchanged).`);
      await loadDetail(selectedId);
    } catch (err) {
      onError?.(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleResolveInv = async (invocationId: string) => {
    if (!selectedId) return;
    setBusy(true);
    try {
      await resolveJobServiceInvocation(selectedId, invocationId, {
        resolution: 'mark_failed',
        note: 'Reconciled from Workbench Shared Services console',
      });
      onStatus?.(`Resolved interrupted invocation ${invocationId}.`);
      await loadDetail(selectedId);
    } catch (err) {
      onError?.(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateGrant = async () => {
    if (!selectedId || !newCallerId.trim()) return;
    setBusy(true);
    try {
      const issued = await createJobServiceGrant(selectedId, {
        callerId: newCallerId.trim(),
        callerLabel: newCallerLabel.trim() || undefined,
        scopes: ['form', 'mcp'],
      });
      if (selected.current !== selectedId) return;
      setIssuedToken(issued.bearerToken);
      setCallerToken(issued.bearerToken);
      setCallerAudience('');
      setNewCallerId('');
      setNewCallerLabel('');
      onStatus?.(`Granted access to ${issued.grant.callerId}. Copy the bearer token now (shown once).`);
      await loadDetail(selectedId);
    } catch (err) {
      onError?.(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeGrant = async (grantId: string) => {
    if (!selectedId) return;
    setBusy(true);
    try {
      await revokeJobServiceGrant(selectedId, grantId);
      setConfirmRevokeGrantId(null);
      setLiveMsg(`Revoked grant ${grantId}. Cached result reads are now blocked.`);
      onStatus?.(`Revoked grant ${grantId}.`);
      await loadDetail(selectedId);
    } catch (err) {
      onError?.(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRotateGrant = async (grantId: string) => {
    if (!selectedId) return;
    setBusy(true);
    try {
      const rotated = await rotateJobServiceGrant(selectedId, grantId);
      if (selected.current !== selectedId) return;
      setIssuedToken(rotated.bearerToken);
      setCallerToken(rotated.bearerToken);
      setCallerAudience(rotated.grant.audience ?? '');
      setLiveMsg(`Rotated grant ${grantId} to ${rotated.grant.grantId}. Prior token revoked immediately.`);
      onStatus?.(`Rotated grant ${grantId}. Copy the new bearer token now (shown once).`);
      await loadDetail(selectedId);
    } catch (err) {
      onError?.(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveCallerOrigin = async () => {
    if (!callerOriginDraft.trim()) return;
    setBusy(true);
    try {
      const saved = await saveJobServiceCallerConfig({
        callerOrigin: callerOriginDraft.trim(),
        tlsVerified: tlsConfirmed && callerOriginDraft.trim().startsWith('https://'),
      });
      setCallerConfig(saved.config);
      setLiveMsg(`Saved caller origin ${saved.config.callerOrigin}.`);
      onStatus?.(`Saved caller origin ${saved.config.callerOrigin}.`);
    } catch (err) {
      onError?.(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCreateInvitation = async () => {
    if (!selectedId || !newCallerId.trim() || !invAudience.trim()) return;
    setBusy(true);
    try {
      const hours = Number(invHours);
      const maxInv = Number(invMaxCalls);
      if (!Number.isSafeInteger(hours) || hours < 1 || !Number.isInteger(maxInv) || maxInv < 1 || maxInv > 10_000)
        throw new Error('Enter whole hours above zero and a call quota between 1 and 10000.');
      const expiresAt = new Date(Date.now() + hours * 3600_000).toISOString();
      const created = await createJobServiceInvitation(selectedId, {
        callerId: newCallerId.trim(),
        callerLabel: newCallerLabel.trim() || undefined,
        audience: invAudience.trim(),
        expiresAt,
        maxInvocations: maxInv,
        actions: ['form', 'mcp', 'read', 'compare'],
      });
      if (selected.current !== selectedId) return;
      setIssuedInviteCode(created.invitationCode);
      setLiveMsg(`Created scoped invitation for ${created.invitation.callerId}. Share code out-of-band (never in URLs).`);
      onStatus?.(`Created invitation ${created.invitation.invitationId}.`);
      await loadDetail(selectedId);
    } catch (err) {
      onError?.(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeInvitation = async (invitationId: string) => {
    if (!selectedId) return;
    setBusy(true);
    try {
      await revokeJobServiceInvitation(selectedId, invitationId);
      setLiveMsg(`Revoked invitation ${invitationId} and any exchanged grant.`);
      await loadDetail(selectedId);
    } catch (err) {
      onError?.(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleInvokeForm = async () => {
    if (!selectedId || !detail?.formSchema) return;
    setBusy(true);
    onError?.(null);
    try {
      const payload: Record<string, unknown> = {};
      for (const f of detail.formSchema.fields) {
        payload[f.name] = parseFieldValue(f, formValues[f.name] ?? '');
      }
      const res = await invokeJobService(selectedId, callerToken.trim(), {
        audience: callerAudience.trim(),
        idempotencyKey: idempotencyKey.trim(),
        input: payload,
      });
      if (selected.current !== selectedId) return;
      setLastResult(res.invocation);
      setIdempotencyKey(`form-${crypto.randomUUID()}`);
      onStatus?.(
        res.idempotentReplay
          ? `Idempotent replay of ${res.invocation.invocationId} (pinned to ${res.invocation.pinnedRevisionId}).`
          : `Completed ${res.invocation.status} (${res.invocation.checksPassed}/${res.invocation.checksTotal} checks).`,
      );
      await loadDetail(selectedId);
    } catch (err) {
      onError?.(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCompare = async () => {
    if (!selectedId || !baselineInvId || !revisedInvId) return;
    setBusy(true);
    try {
      await createJobServiceComparison(selectedId, {
        baselineInvocationId: baselineInvId,
        revisedInvocationId: revisedInvId,
        assumptionSummary: assumptionNote.trim() || 'Assumption updated',
      });
      setAssumptionNote('');
      onStatus?.('Saved Interactive Decision Report comparison.');
      await loadDetail(selectedId);
    } catch (err) {
      onError?.(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <section className="wb-panel rounded-xl border p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold">Shared Services (Private · Zero Buyer Payment)</h3>
            <p className="wb-muted mt-0.5 text-xs">
              Turn a passing Job Trial into a private, revision-pinned form and authenticated MCP tool. Sharing grants no spending authority, public listing, reputation credit, or training right.
            </p>
          </div>
          <button type="button" className="wb-btn" onClick={() => void loadServices()} disabled={busy}>
            Refresh
          </button>
        </div>

        {services.length === 0 ? (
          <p className="wb-muted mt-4 rounded-lg border p-4 text-center text-xs">
            No shared services yet. Open <strong>Test this job</strong> and click <strong>Share as a service</strong> on a passing measured trial.
          </p>
        ) : (
          <div className="mt-3 flex flex-wrap gap-2">
            {services.map((s) => (
              <button
                key={s.serviceId}
                type="button"
                className="wb-btn text-xs"
                style={selectedId === s.serviceId ? { borderColor: 'var(--wb-accent)', color: 'var(--wb-accent)' } : undefined}
                onClick={() => setSelectedId(s.serviceId)}
              >
                {s.title} ({s.paused ? 'paused' : s.activeRevisionId ? 'active' : 'draft'})
              </button>
            ))}
          </div>
        )}
      </section>

      {detail && (
        <>
          <section className="wb-panel rounded-xl border p-5 space-y-3 text-xs">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h4 className="text-sm font-semibold">{detail.service.title}</h4>
                <p className="wb-muted mt-0.5">{detail.service.description}</p>
                <div className="wb-muted mt-1 font-mono text-[11px]">
                  {detail.service.serviceId} · dest: {detail.service.dataDestinationLabel} · status:{' '}
                  {detail.paused ? 'paused' : detail.service.activeRevisionId ? 'active' : 'staged'}
                </div>
                <div className="wb-muted mt-1 text-[11px]">
                  {detail.descriptor?.payerDisclosure ??
                    `Inference paid by service owner (cap $${detail.service.payerPolicy.spendCapPerCallUsd.toFixed(2)}/call, $${detail.service.payerPolicy.spendCapDailyUsd.toFixed(2)}/day). No buyer payment required.`}
                </div>
                {detail.descriptor?.mutableAliasDisclosed && (
                  <div className="mt-1 rounded border p-2 text-[11px]" style={{ borderColor: 'var(--wb-warn)', background: 'var(--wb-warn-bg)' }}>
                    {detail.descriptor.aliasDisclosureNote}
                  </div>
                )}
              </div>
              <div className="flex flex-wrap gap-2">
                {detail.revisions[0] && ['staged', 'validation_failed'].includes(detail.revisions[0].status) && (
                  <button type="button" className="wb-btn" disabled={busy} onClick={() => void handleValidate(detail.revisions[0].revisionId)}>
                    Validate latest
                  </button>
                )}
                {detail.revisions.find((r) => r.status === 'validated') && (
                  <button
                    type="button"
                    className="wb-btn wb-btn-accent"
                    disabled={busy}
                    onClick={() => void handlePromote(detail.revisions.find((r) => r.status === 'validated')!.revisionId)}
                  >
                    Promote validated
                  </button>
                )}
                {detail.paused ? (
                  <button type="button" className="wb-btn wb-btn-accent" disabled={busy} onClick={() => void handleResume()}>
                    Resume service
                  </button>
                ) : (
                  <button type="button" className="wb-btn" disabled={busy} onClick={() => void handlePause()}>
                    Pause service
                  </button>
                )}
                <button type="button" className="wb-btn" disabled={busy} onClick={() => void handleRollback()}>
                  Rollback
                </button>
              </div>
            </div>

            {metrics && (
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <div className="wb-panel-alt rounded-lg border p-2">
                  <div className="wb-muted text-[10px]">External uses</div>
                  <div className="font-mono text-xs font-semibold">{metrics.totalExternalInvocations} ({metrics.distinctInputCount} distinct)</div>
                </div>
                <div className="wb-panel-alt rounded-lg border p-2">
                  <div className="wb-muted text-[10px]">Repeat uses / Fails</div>
                  <div className="font-mono text-xs font-semibold">{metrics.repeatUseCount} / {metrics.failedCount}</div>
                </div>
                <div className="wb-panel-alt rounded-lg border p-2">
                  <div className="wb-muted text-[10px]">Reconcile / Interventions</div>
                  <div className="font-mono text-xs font-semibold">{metrics.reconciliationRequiredCount} / {metrics.creatorInterventions}</div>
                </div>
                <div className="wb-panel-alt rounded-lg border p-2">
                  <div className="wb-muted text-[10px]">Today spent or reserved</div>
                  <div className="font-mono text-xs font-semibold">${metrics.dailySpendUsd.toFixed(4)}</div>
                </div>
              </div>
            )}

            {/* Version History & Controlled Updates */}
            <div className="wb-panel-alt rounded-lg border p-3 space-y-2">
              <div className="font-semibold">Version History &amp; Staged Updates</div>
              <div className="flex flex-wrap items-end gap-2">
                <input
                  type="text"
                  value={stageTrialId}
                  onChange={(e) => setStageTrialId(e.target.value)}
                  placeholder="Passing trial ID for this job"
                  className="wb-panel rounded border px-2 py-1 font-mono text-xs"
                />
                <button type="button" className="wb-btn" disabled={busy || !stageTrialId.trim()} onClick={() => void handleStageUpdate()}>
                  Stage update
                </button>
              </div>
              <div className="space-y-1">
                {detail.revisions.map((r) => (
                  <div key={r.revisionId} className="wb-panel flex flex-wrap items-center justify-between gap-2 rounded border px-2.5 py-1.5">
                    <div>
                      <span className="font-mono font-semibold">v{r.revisionNumber}</span> ({r.status}) ·{' '}
                      <span className="wb-muted font-mono text-[10px]">{r.modelSpec.provider}:{r.modelSpec.model} · {r.revisionId}</span>
                      {r.validationReport && (
                        <div className="wb-muted text-[10px]">
                          probe: {r.validationReport.infraOk && r.validationReport.comparatorPassed ? 'PASS' : `FAIL (${r.validationReport.failureCode})`} · {r.validationReport.checksPassed}/{r.validationReport.checksTotal} checks
                        </div>
                      )}
                    </div>
                    <div className="flex gap-1.5">
                      <button type="button" className="wb-btn px-2 py-0.5 text-[11px]" disabled={busy || !['staged', 'validation_failed'].includes(r.status)} onClick={() => void validateJobServiceRevision(selectedId, r.revisionId).then(() => loadDetail(selectedId)).catch((e) => onError?.(extractErrorMessage(e)))}>
                        Validate
                      </button>
                      {(r.status === 'validated' || r.status === 'rolled_back') && (
                        <button type="button" className="wb-btn px-2 py-0.5 text-[11px]" disabled={busy} onClick={() => void (r.status === 'rolled_back' ? rollbackJobService(selectedId, r.revisionId) : promoteJobServiceRevision(selectedId, r.revisionId)).then(() => loadDetail(selectedId)).catch((e) => onError?.(extractErrorMessage(e)))}>
                          {r.status === 'rolled_back' ? 'Roll back here' : 'Promote'}
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {invocations.some((i) => i.status === 'reconciliation_required' || i.status === 'in_flight') && (
              <div className="rounded-lg border p-2.5 space-y-1.5" style={{ borderColor: 'var(--wb-warn)', background: 'var(--wb-warn-bg)' }}>
                <div className="font-semibold" style={{ color: 'var(--wb-warn)' }}>Interrupted invocations needing reconciliation</div>
                {invocations
                  .filter((i) => i.status === 'reconciliation_required' || i.status === 'in_flight')
                  .map((i) => (
                    <div key={i.invocationId} className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="font-mono">{i.invocationId} ({i.status}) · {i.failureCode ?? 'pending'}</span>
                      <button type="button" className="wb-btn px-2 py-0.5 text-[11px]" disabled={busy} onClick={() => void handleResolveInv(i.invocationId)}>
                        Mark failed
                      </button>
                    </div>
                  ))}
              </div>
            )}

            {detail.mcpTool && (
              <div className="wb-panel-alt rounded-lg border p-3 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-semibold">Authenticated MCP Tool &amp; Second-Machine Caller Origin</div>
                  <span className="wb-muted font-mono text-[10px]">
                    {callerConfig?.tlsVerified ? 'HTTPS confirmed by operator' : detail.callerOrigin ? 'Loopback only' : 'Caller port off'}
                    {' · '}in-flight: {invocations.filter((i) => i.status === 'in_flight' || i.status === 'reconciliation_required').length}
                  </span>
                </div>
                <div className="wb-muted font-mono text-[11px]">
                  {callerConfig?.callerOrigin || detail.callerOrigin
                    ? `Caller form: ${callerConfig?.callerOrigin || detail.callerOrigin}/ · MCP: ${callerConfig?.callerOrigin || detail.callerOrigin}/mcp/job-services`
                    : 'Caller port off. Set AGENT_OS_JOB_SERVICES_PORT=0 and restart for private loopback access.'} · tool: <strong>{detail.mcpTool.name}</strong> · Auth: Bearer &lt;grant-token&gt; (never in URLs)
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <label className="sr-only" htmlFor="jsvc-caller-origin">Self-hosted caller origin URL</label>
                  <input
                    id="jsvc-caller-origin"
                    type="url"
                    value={callerOriginDraft}
                    onChange={(e) => { setCallerOriginDraft(e.target.value); setTlsConfirmed(false); }}
                    placeholder="https://services.example.internal"
                    className="wb-panel min-w-[220px] flex-1 rounded border px-2 py-1 font-mono text-xs"
                  />
                  {callerOriginDraft.trim().startsWith('https://') && <label>
                    <input type="checkbox" checked={tlsConfirmed} onChange={e => setTlsConfirmed(e.target.checked)} />
                    I verified the certificate and caller-only proxy. Enable HTTPS access.
                  </label>}
                  <button type="button" className="wb-btn px-2 py-1 text-[11px]" disabled={busy || !callerOriginDraft.trim()} onClick={() => void handleSaveCallerOrigin()}>
                    Save caller origin
                  </button>
                </div>
                <p className="sr-only" role="status" aria-live="polite">{liveMsg}</p>
              </div>
            )}

            {/* Caller Grants & Scoped Invitations */}
            <div className="wb-panel-alt rounded-lg border p-3 space-y-2">
              <div className="font-semibold">Private Caller Grants &amp; Scoped Invitations</div>
              <div className="flex flex-wrap items-end gap-2">
                <label className="flex flex-col gap-0.5">
                  <span className="wb-muted text-[10px]">Recipient caller ID</span>
                  <input
                    type="text"
                    value={newCallerId}
                    onChange={(e) => setNewCallerId(e.target.value)}
                    placeholder="colleague-did"
                    className="wb-panel rounded border px-2 py-1 font-mono text-xs"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="wb-muted text-[10px]">Display label</span>
                  <input
                    type="text"
                    value={newCallerLabel}
                    onChange={(e) => setNewCallerLabel(e.target.value)}
                    placeholder="Optional label"
                    className="wb-panel rounded border px-2 py-1 text-xs"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="wb-muted text-[10px]">Audience</span>
                  <input
                    type="text"
                    value={invAudience}
                    onChange={(e) => setInvAudience(e.target.value)}
                    className="wb-panel w-32 rounded border px-2 py-1 font-mono text-xs"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="wb-muted text-[10px]">Max calls</span>
                  <input
                    type="number"
                    min={1}
                    max={10000}
                    value={invMaxCalls}
                    onChange={(e) => setInvMaxCalls(e.target.value)}
                    className="wb-panel w-20 rounded border px-2 py-1 font-mono text-xs"
                  />
                </label>
                <label className="flex flex-col gap-0.5">
                  <span className="wb-muted text-[10px]">Expiry (hrs)</span>
                  <input
                    type="number"
                    min={1}
                    value={invHours}
                    onChange={(e) => setInvHours(e.target.value)}
                    className="wb-panel w-20 rounded border px-2 py-1 font-mono text-xs"
                  />
                </label>
                <button type="button" className="wb-btn" disabled={busy || !newCallerId.trim()} onClick={() => void handleCreateGrant()}>
                  Issue grant
                </button>
                <button type="button" className="wb-btn" disabled={busy || !newCallerId.trim() || !invAudience.trim()} onClick={() => void handleCreateInvitation()}>
                  Create invitation
                </button>
              </div>
              {issuedToken && (
                <div className="rounded border p-2 font-mono text-[11px]" style={{ borderColor: 'var(--wb-success)', background: 'var(--wb-success-bg)' }}>
                  Grant bearer token (shown once — never put in URLs): {issuedToken}
                </div>
              )}
              {issuedInviteCode && (
                <div className="rounded border p-2 font-mono text-[11px]" style={{ borderColor: 'var(--wb-accent)', background: 'var(--wb-panel)' }}>
                  One-time invitation code (exchange via POST body, never query string): {issuedInviteCode}
                </div>
              )}
              {invitations.length > 0 && (
                <div className="space-y-1">
                  <div className="wb-muted flex items-center justify-between text-[10px]">
                    <span>Scoped Invitations ({invTotal} total · page {invPage})</span>
                    <span className="flex gap-1">
                      <button type="button" className="wb-btn px-1.5 py-0.5 text-[10px]" disabled={busy || invPage <= 1} onClick={() => setInvPage((p) => Math.max(1, p - 1))}>Prev</button>
                      <button type="button" className="wb-btn px-1.5 py-0.5 text-[10px]" disabled={busy || invPage * 10 >= invTotal} onClick={() => setInvPage((p) => p + 1)}>Next</button>
                    </span>
                  </div>
                  {invitations.map((iv) => (
                    <div key={iv.invitationId} className="wb-panel flex flex-wrap items-center justify-between gap-2 rounded border px-2.5 py-1.5">
                      <span>
                        <strong>{iv.callerLabel}</strong>{' '}
                        <span className="wb-muted font-mono text-[10px]">
                          ({iv.callerId} · aud:{iv.audience} · {iv.actions.join(',')} · max:{iv.maxInvocations} · {iv.status} · exp:{iv.expiresAt.slice(0, 10)})
                        </span>
                      </span>
                      <button type="button" className="wb-btn px-2 py-0.5 text-[11px]" disabled={busy || iv.status === 'revoked'} onClick={() => void handleRevokeInvitation(iv.invitationId)}>
                        {iv.status === 'revoked' ? 'Revoked' : 'Revoke'}
                      </button>
                    </div>
                  ))}
                </div>
              )}
              {grants.length > 0 && (
                <div className="space-y-1">
                  {grants.map((g) => (
                    <div key={g.grantId} className="wb-panel flex flex-wrap items-center justify-between gap-2 rounded border px-2.5 py-1.5">
                      <span>
                        <strong>{g.callerLabel}</strong>{' '}
                        <span className="wb-muted font-mono text-[10px]">
                          ({g.callerId} · {(g.actions ?? g.scopes).join(', ')}
                          {g.audience ? ` · aud:${g.audience}` : ''}
                          {typeof g.maxInvocations === 'number' ? ` · ${g.invocationsUsed ?? 0}/${g.maxInvocations}` : ''}
                          {g.expiresAt ? ` · exp:${g.expiresAt.slice(0, 10)}` : ''})
                        </span>
                      </span>
                      <span className="flex gap-1.5">
                        {!g.revoked && (
                          <button type="button" className="wb-btn px-2 py-0.5 text-[11px]" disabled={busy} onClick={() => void handleRotateGrant(g.grantId)}>
                            Rotate
                          </button>
                        )}
                        {confirmRevokeGrantId === g.grantId && !g.revoked ? (
                          <>
                            <button type="button" className="wb-btn px-2 py-0.5 text-[11px]" disabled={busy} onClick={() => void handleRevokeGrant(g.grantId)}>
                              Confirm revoke
                            </button>
                            <button type="button" className="wb-btn px-2 py-0.5 text-[11px]" disabled={busy} onClick={() => setConfirmRevokeGrantId(null)}>
                              Cancel
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="wb-btn px-2 py-0.5 text-[11px]"
                            disabled={busy || g.revoked}
                            onClick={() => setConfirmRevokeGrantId(g.grantId)}
                          >
                            {g.revoked ? 'Revoked' : 'Revoke'}
                          </button>
                        )}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>

          {/* Generic Schema-Driven Submission Form (same machinery for every job) */}
          {detail.formSchema && detail.descriptor && (
            <section className="wb-panel rounded-xl border p-5 space-y-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h4 className="text-sm font-semibold">Constrained Submission Form</h4>
                  <p className="wb-muted mt-0.5 text-[11px]">
                    Generated dynamically from <code>{detail.descriptor.jobDefinitionId}@{detail.descriptor.jobRevision}</code> (<code>sha256:{detail.descriptor.jobDefinitionSha256.slice(0, 12)}</code>).
                  </p>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {detail.descriptor.publicExampleFixtures.map((ex) => (
                    <button
                      key={ex.exampleId}
                      type="button"
                      className="wb-btn px-2 py-1 text-[11px]"
                      onClick={() => {
                        const next: Record<string, string> = {};
                        for (const f of detail.formSchema!.fields) {
                          next[f.name] = formatFieldValue(ex.input[f.name]);
                        }
                        setFormValues(next);
                      }}
                    >
                      Load: {ex.title}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid gap-2 sm:grid-cols-2">
                <label className="flex flex-col gap-1">
                  <span className="wb-muted text-[10px]">Caller bearer grant token</span>
                  <input
                    type="password"
                    value={callerToken}
                    onChange={(e) => setCallerToken(e.target.value)}
                    placeholder="jsvt_…"
                    className="wb-panel-alt rounded border px-2 py-1 font-mono text-xs"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="wb-muted text-[10px]">Grant audience (if scoped)</span>
                  <input value={callerAudience} onChange={e => setCallerAudience(e.target.value)}
                    className="wb-panel-alt rounded border px-2 py-1 font-mono text-xs" />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="wb-muted text-[10px]">Idempotency key</span>
                  <input
                    type="text"
                    value={idempotencyKey}
                    onChange={(e) => setIdempotencyKey(e.target.value)}
                    className="wb-panel-alt rounded border px-2 py-1 font-mono text-xs"
                  />
                </label>
              </div>

              <div className="space-y-2">
                {detail.formSchema.fields.map((field) => (
                  <label key={field.name} className="flex flex-col gap-1">
                    <span className="text-[11px] font-medium">
                      {field.label} ({field.type}{field.required ? ', required' : ''})
                    </span>
                    {field.type === 'array' || field.type === 'object' ? (
                      <textarea
                        rows={4}
                        value={formValues[field.name] ?? ''}
                        onChange={(e) => setFormValues((prev) => ({ ...prev, [field.name]: e.target.value }))}
                        className="wb-panel-alt rounded border p-2 font-mono text-[11px]"
                      />
                    ) : field.type === 'boolean' ? (
                      <select
                        value={formValues[field.name] ?? 'false'}
                        onChange={(e) => setFormValues((prev) => ({ ...prev, [field.name]: e.target.value }))}
                        className="wb-panel-alt w-32 rounded border px-2 py-1 text-xs"
                      >
                        <option value="true">true</option>
                        <option value="false">false</option>
                      </select>
                    ) : (
                      <input
                        type="text"
                        value={formValues[field.name] ?? ''}
                        onChange={(e) => setFormValues((prev) => ({ ...prev, [field.name]: e.target.value }))}
                        className="wb-panel-alt rounded border px-2 py-1 font-mono text-xs"
                      />
                    )}
                  </label>
                ))}
              </div>

              <button type="button" className="wb-btn wb-btn-accent" disabled={busy || !callerToken.trim() || !idempotencyKey.trim()} onClick={() => void handleInvokeForm()}>
                Invoke service
              </button>

              {lastResult && (
                <div className="wb-panel-alt rounded-lg border p-3 space-y-1">
                  <div className="font-semibold">
                    Result: {lastResult.status} · {lastResult.checksPassed}/{lastResult.checksTotal} checks · pinned {lastResult.pinnedRevisionId} · ${lastResult.costUsd.toFixed(4)} ({lastResult.costSource})
                  </div>
                  <pre className="max-h-56 overflow-auto font-mono text-[11px]">{JSON.stringify(lastResult.redactedOutput, null, 2)}</pre>
                </div>
              )}
            </section>
          )}

          {/* Interactive Decision Report Comparison */}
          <section className="wb-panel rounded-xl border p-5 space-y-3 text-xs">
            <div>
              <h4 className="text-sm font-semibold">Interactive Decision Report Comparison</h4>
              <p className="wb-muted mt-0.5 text-[11px]">
                Compare two invocations side-by-side to see how changing an assumption alters the verified recommendation.
              </p>
            </div>
            <div className="flex flex-wrap items-end gap-2">
              <select
                value={baselineInvId}
                onChange={(e) => setBaselineInvId(e.target.value)}
                className="wb-panel-alt rounded border px-2 py-1 font-mono text-xs"
              >
                <option value="">Baseline invocation…</option>
                {invocations.map((i) => (
                  <option key={i.invocationId} value={i.invocationId}>{i.invocationId} ({i.status})</option>
                ))}
              </select>
              <select
                value={revisedInvId}
                onChange={(e) => setRevisedInvId(e.target.value)}
                className="wb-panel-alt rounded border px-2 py-1 font-mono text-xs"
              >
                <option value="">Revised invocation…</option>
                {invocations.map((i) => (
                  <option key={i.invocationId} value={i.invocationId}>{i.invocationId} ({i.status})</option>
                ))}
              </select>
              <input
                type="text"
                value={assumptionNote}
                onChange={(e) => setAssumptionNote(e.target.value)}
                placeholder="What assumption changed?"
                className="wb-panel-alt min-w-[200px] flex-1 rounded border px-2 py-1 text-xs"
              />
              <button type="button" className="wb-btn" disabled={busy || !baselineInvId || !revisedInvId} onClick={() => void handleCompare()}>
                Compare
              </button>
            </div>
            {comparisons.length > 0 && (
              <div className="space-y-2">
                {comparisons.map((c) => (
                  <div key={c.comparisonId} className="wb-panel-alt rounded-lg border p-2.5">
                    <div className="font-semibold">
                      {c.assumptionSummary} · winnerChanged: {String(c.winnerChanged)}
                    </div>
                    <div className="wb-muted text-[11px]">
                      Before: {c.baselineSummary} → After: {c.revisedSummary} ({c.deltaFields.length} changed field{c.deltaFields.length === 1 ? '' : 's'})
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
