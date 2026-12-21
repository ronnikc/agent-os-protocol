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

function NewJob({ onCreate }: { onCreate: (text: string) => void }) {
  const [name, setName] = useState('');
  const [id, setId] = useState('');
  const [brief, setBrief] = useState('');
  const [fields, setFields] = useState([{ input: '', output: '', example: '', type: 'text', marker: '' }]);
  const [notice, setNotice] = useState('');
  const control = 'wb-panel-alt mt-1 block w-full rounded border p-2 text-sm';
  const build = () => {
    const names = (key: 'input' | 'output') => new Set(fields.map(f => f[key].trim()));
    if (!name.trim() || !brief.trim() || !/^[a-z0-9][a-z0-9-]{2,63}$/.test(id)) {
      setNotice('Give your job a name, a brief and an ID of 3 to 64 lowercase letters, digits or hyphens.');
      return;
    }
    for (const source of names('input')) {
      const group = fields.filter(f => f.input === source);
      const labels = new Set(group.map(f => f.marker.trim().toLowerCase()));
      if (group.length > 1 && (group.some(f => f.type !== 'extract') || labels.size !== group.length)) {
        setNotice('To reuse a source field, choose labelled text for every value and give each a distinct label.');
        return;
      }
    }
    if (names('output').size !== fields.length || fields.some(f =>
      (f.type === 'extract' && (!f.marker.trim() || f.marker.includes(':'))) ||
      [f.input, f.output].some(k => !/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(k) || Object.hasOwn(Object.prototype, k)) ||
      !f.example.trim() || (f.type === 'integer' && (!/^-?[0-9]+$/.test(f.example) || !Number.isSafeInteger(Number(f.example)))) ||
      (f.type === 'boolean' && !['true','false'].includes(f.example)))) {
      setNotice('Use distinct output names. Start field names with a letter and use letters, numbers or underscores. Include a value of the selected type and any source label without its colon.');
      return;
    }
    const input = new Map<string, string | number | boolean>();
    const expectedOutput = Object.fromEntries(fields.map(f => {
      const value = f.type === 'integer' ? Number(f.example) : f.type === 'boolean' ? f.example === 'true' : f.example.trim();
      const line = f.marker.trim() + ': ' + f.example.trim();
      input.set(f.input, f.type !== 'extract' ? value : input.has(f.input) ? input.get(f.input) + '\n' + line : line);
      return [f.output, value];
    }));
    onCreate(format({
      schemaVersion: '2.0', jobDefinitionId: id, title: name.trim(), brief: brief.trim(), revision: '1',
      allowedTools: [], destinations: ['local-draft'], pauseReasons: ['missing_source_value'], requiredEvidence: [...names('input')],
      rules: fields.map((f,i) => ({ id: 'source_' + (i+1), ...(f.type === 'extract' ? { op: 'extract_labelled_value', secondaryField: f.marker.trim() } : { op: 'matches_input' }),
        label: 'Verify ' + f.output,
        field: f.input, outputField: f.output, required: true, pauseOnMissing: 'missing_source_value' })),
      publicExampleFixtures: [{ exampleId: 'sample', title: 'Synthetic input', input: Object.fromEntries(input),
        expectedOutput, expectedDecision: 'recommend' }],
    }));
    setNotice('Your job is in the editor below. Check the preview before saving.');
  };
  return <div className="space-y-2 rounded-lg border p-3 text-sm">
    <h4 className="font-semibold">Create your own job</h4>
    <p>Describe your agent’s task. Define which facts the draft must reproduce from a source. You can add other checks in the rule editor.</p>
    <div className="grid gap-2 md:grid-cols-2">
      <label>Job name<input className={control} value={name} maxLength={160} onChange={e => setName(e.target.value)}/></label>
      <label>Job ID<input className={control} value={id} maxLength={64} onChange={e => setId(e.target.value)} placeholder="your-job-id"/></label>
    </div>
    <label className="block">What should the agent do?<textarea className={control} value={brief} maxLength={1000} onChange={e => setBrief(e.target.value)}/></label>
    {fields.some(f => f.type === 'extract') && <p>For a line such as “Order number: A17”, use “Order number” as the label and “A17” as the synthetic value. Reuse the source field for other labels in that document. Missing or repeated labels pause for review.</p>}
    {fields.map((f,i) => {
      const update = (key: keyof typeof f, value: string) => setFields(fields.map((v,j) => i === j ? {...v, [key]: value} : v));
      return <div className="grid gap-2 md:grid-cols-5" key={i}>
        <label>Source field {i+1}<input className={control} value={f.input} onChange={e => update('input',e.target.value)}/></label>
        <label>Output field {i+1}<input className={control} value={f.output} onChange={e => update('output',e.target.value)}/></label>
        <label>Value type {i+1}<select className={control} value={f.type} onChange={e => update('type',e.target.value)}>
          <option value="text">Text</option><option value="extract">Labelled text</option><option value="integer">Integer</option><option value="boolean">true / false</option>
        </select></label>
        {f.type === 'extract' && <label>Source label {i+1}<input className={control} value={f.marker} maxLength={80} placeholder="Order number" onChange={e => update('marker',e.target.value)}/></label>}
        <label>Synthetic value {i+1}<input className={control} value={f.example} onChange={e => update('example',e.target.value)}/></label>
        <button className={button} disabled={fields.length === 1} onClick={() => setFields(fields.filter((_,j) => i !== j))}>Remove field {i+1}</button>
      </div>;
    })}
    <div className="flex flex-wrap gap-2">
      <button className={button} disabled={fields.length >= 64} onClick={() => setFields([...fields,{input:'',output:'',example:'',type:'text',marker:''}])}>Add field</button>
      <button className={button} onClick={build}>Build my draft</button>
    </div>
    <p role="status">{notice}</p>
  </div>;
}

export function JobDefinitionEditor({ onSelect }: { onSelect: (draft: Draft) => void }) {
  const [source, setSource] = useState('');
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
        <NewJob onCreate={edit} />
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm">Start from an example</span>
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
            <textarea placeholder="Build a draft above, use an example or import a definition." rows={16} className="wb-panel-alt mt-2 w-full rounded-lg border p-2 font-mono text-xs"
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
          <button className={button} disabled={!source.trim()} onClick={() => void act(async () => setPreview(await validate(source)))}>Validate and preview</button>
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
