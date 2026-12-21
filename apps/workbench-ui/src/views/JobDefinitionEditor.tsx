// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { useState } from 'react';
import { fetchJson } from '../api';

const templates = [
  {
    schemaVersion: '2.0',
    jobDefinitionId: 'invoice-to-po-matching',
    revision: '1.0.0',
    title: 'Invoice-to-PO Matching',
    brief: 'Verify invoice line totals, shipping, currency consistency, and unique line IDs.',
    allowedTools: [],
    destinations: ['local-draft'],
    pauseReasons: ['missing_shipping', 'duplicate_id', 'incompatible_currencies'],
    requiredEvidence: ['lineItems'],
    rules: [
      { id: 'unique_lines', op: 'unique_field', label: 'Unique line IDs', required: true, field: 'lineItems', secondaryField: 'id', pauseOnMissing: 'duplicate_id' },
      { id: 'same_currency', op: 'compatible_currency', label: 'Uniform currency', required: true, field: 'lineItems', secondaryField: 'currency', pauseOnMissing: 'incompatible_currencies' },
      { id: 'sum_total', op: 'sum_minor_units', label: 'Minor-unit total', required: true, field: 'lineItems', secondaryField: 'shippingMinor', quantityField: 'qty', unitAmountField: 'unitMinor', outputField: 'totalMinor', pauseOnMissing: 'missing_shipping' },
    ],
    publicExampleFixtures: [{
      exampleId: 'total', title: 'Three units with shipping',
      input: { lineItems: [{ id: 'line1', qty: 3, unitMinor: 125, currency: 'USD' }], shippingMinor: 25 },
      expectedOutput: { totalMinor: 400 }, expectedDecision: 'recommend',
    }],
  },
  {
    schemaVersion: '2.0',
    jobDefinitionId: 'release-note-evidence-review',
    revision: '1.0.0',
    title: 'Release-Note Evidence Review',
    brief: 'Require every release-note claim to cite an actual change and passing evidence.',
    allowedTools: [],
    destinations: ['local-draft'],
    pauseReasons: ['missing_source_references'],
    requiredEvidence: ['changes', 'evidence'],
    rules: [
      { id: 'cite_evidence', op: 'reference_exists', label: 'Claims backed by passing evidence', required: true, field: 'changes', secondaryField: 'evidence', outputField: 'claims', pauseOnMissing: 'missing_source_references' },
    ],
    publicExampleFixtures: [{
      exampleId: 'fix', title: 'Tested change',
      input: { changes: [{ id: 'commit-abc' }], evidence: [{ refId: 'commit-abc', passed: true }] },
      expectedOutput: { claims: [{ refId: 'commit-abc' }] }, expectedDecision: 'recommend',
    }],
  },
];

export type TrialDraft = { publicExampleFixtures: { input: Record<string, unknown>; expectedDecision: string }[]; jobDefinitionId: string; revision: string; title: string; contentSha256?: string };
type Draft = TrialDraft;
interface Preview {
  contentSha256: string;
  sanitizedExport: Draft;
  exampleOutcomes: Array<{ exampleId: string; actualDecision: string; matched: boolean; outcome: unknown }>;
}

const format = (value: unknown) => JSON.stringify(value, null, 2);
const endpoint = '/api/job-definitions';
const button = 'wb-panel-alt rounded-lg border px-3 py-2 text-sm disabled:opacity-50 focus-visible:outline';
const pageSize = 10;

export function JobDefinitionEditor({ onSelect }: { onSelect: (draft: Draft) => void }) {
  const [source, setSource] = useState(format(templates[0]));
  const [parent, setParent] = useState<Draft>();
  const [list, setList] = useState<{ data: Draft[]; total: number; page: number }>();
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  function edit(text: string, previous?: Draft) {
    setSource(text);
    setParent(previous);
    setPreview(undefined);
    setNotice('');
    setError('');
  }
  async function act(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try { await fn(); }
    catch (err) {
      const data = (err as { response?: { data?: { errors?: { field: string; message: string }[] } } }).response?.data;
      setError(data?.errors?.map(e => e.field + ' · ' + e.message).join(' / ') ||
        (err instanceof SyntaxError ? 'Check the JSON syntax in the definition editor.' :
          err instanceof Error ? err.message : 'Could not load the job. Retry with a paired operator.'));
    } finally { setBusy(false); }
  }
  function load(page: number) {
    void act(async () => {
      setList(await fetchJson(endpoint + '/list?page_size=' + pageSize + '&page=' + page, { method: 'POST', body: '{}' }));
    });
  }
  async function validate(text: string) {
    return fetchJson<Preview>(endpoint + '/draft/validate', {
      method: 'POST', body: JSON.stringify({ definition: JSON.parse(text) }),
    });
  }
  function save() {
    void act(async () => {
      const definition = JSON.parse(source);
      if (!preview || !preview.exampleOutcomes.every(ex => ex.matched)) throw new Error('Check the example decisions first.');
      if (parent && (parent.jobDefinitionId !== definition.jobDefinitionId || parent.revision === definition.revision)) {
        throw new Error('Keep the job ID and choose a new revision.');
      }
      const path = parent ? endpoint + '/' + encodeURIComponent(parent.jobDefinitionId) + '/revisions' : endpoint;
      const result = await fetchJson<{ definition: Draft }>(path, {
        method: 'POST', body: JSON.stringify({ definition, expectedParentRevision: parent?.revision }),
      });
      setParent(result.definition);
      setList(undefined);
      setPreview(undefined);
      setNotice('Saved untrusted draft ' + result.definition.revision + ' · ' + result.definition.contentSha256);
    });
  }
  return (
    <details className="wb-panel rounded-xl border p-5">
      <summary className="cursor-pointer text-base font-semibold">Author a job</summary>
      <p className="wb-muted mt-2 text-sm">Use synthetic examples only. Preview checks the rules locally. A new revision needs new trial evidence and grants. Saving or importing gives no execution authority.</p>
      <fieldset disabled={busy} className="mt-3 min-w-0 space-y-3">
        <div className="flex flex-wrap gap-2">
          {templates.map(t => <button className={button} key={t.jobDefinitionId} onClick={() => edit(format(t))}>{t.title}</button>)}
          <button className={button} onClick={() => load(1)}>Open saved draft</button>
          <label className="text-xs">Import draft
            <input aria-label="Import draft" type="file" accept=".json,application/json" className="block" onChange={e => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) void act(async () => {
                if (file.size > 262144) throw new Error('Choose a definition up to 256 KiB.');
                const validated = await validate(await file.text());
                edit(format(validated.sanitizedExport));
                setNotice('Imported as an untrusted draft. Review the public fields before saving.');
              });
            }}/>
          </label>
        </div>
        {list && <div className="flex flex-wrap items-center gap-2">
          {list.data.map(d => <button key={d.jobDefinitionId} className={button} onClick={() => void act(async () => {
            const result = await validate(format(d));
            edit(format(result.sanitizedExport), d);
          })}>{d.title} · {d.revision}</button>)}
          <span>{list.total} saved jobs</span>
          <button disabled={list.page <= 1} className={button} onClick={() => load(list.page - 1)}>Previous</button>
          <button disabled={list.page * pageSize >= list.total} className={button} onClick={() => load(list.page + 1)}>Next</button>
        </div>}
        {parent && <button className={button} onClick={() => {
          onSelect(parent);
          setNotice('Selected saved revision ' + parent.revision + '. Enter fresh inputs under Run with my models.');
        }}>Use saved revision in measured trial</button>}
        {parent && <p>Editing {parent.jobDefinitionId} from {parent.revision}. Change the revision to save a new draft.</p>}
        <div className="grid gap-3 lg:grid-cols-2">
          <label className="text-sm">Definition, evidence, rules and public examples
            <textarea rows={16} className="wb-panel-alt mt-2 w-full rounded-lg border p-2 font-mono text-xs"
              value={source} spellCheck={false} onChange={e => edit(e.target.value, parent)}/>
          </label>
          <div className="min-w-0 text-sm" aria-live="polite">
            {preview ? <>
              <p className="break-all">Public digest · {preview.sanitizedExport.contentSha256}</p>
              {preview.exampleOutcomes.length === 0 && <p>No examples supplied. No outputs were tested.</p>}
              {preview.exampleOutcomes.map((ex,i) => <details key={i} open>
                <summary>{ex.exampleId} · {ex.actualDecision} · {ex.matched ? 'as expected' : 'mismatch'}</summary>
                <pre className="max-h-72 overflow-auto text-xs">{format(ex.outcome)}</pre>
              </details>)}
            </> : 'Preview to see independent rule outcomes.'}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <button className={button} onClick={() => void act(async () => setPreview(await validate(source)))}>Validate and preview</button>
          <button className={button} disabled={!preview || preview.exampleOutcomes.some(ex => !ex.matched)} onClick={save}>
            {parent ? 'Save new revision' : 'Save draft'}
          </button>
          <button className={button} disabled={!preview} onClick={() => {
            if (!preview) return;
            const link = document.createElement('a');
            link.href = URL.createObjectURL(new Blob([format(preview.sanitizedExport)], { type: 'application/json' }));
            link.download = preview.sanitizedExport.jobDefinitionId + '.json';
            link.click();
            setTimeout(() => URL.revokeObjectURL(link.href), 1000);
          }}>Export public JSON</button>
        </div>
      </fieldset>
      <div role="status" className="mt-2 break-all text-sm">{busy ? 'Working…' : notice}</div>
      {error && <p role="alert" className="text-sm">{error}</p>}
    </details>
  );
}
