// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { verifyAnyAuditArtifactWebCrypto } from './verifier.mjs';

const dropZone = document.getElementById('drop-zone');
const fileInput = document.getElementById('file-input');
const jsonInput = document.getElementById('json-input');
const btnVerify = document.getElementById('btn-verify');
const btnClear = document.getElementById('btn-clear');
const btnPrint = document.getElementById('btn-print-report');
const reportSection = document.getElementById('report-section');
const reportTitle = document.getElementById('report-title');
const reportMeta = document.getElementById('report-meta');
const reportBadge = document.getElementById('report-badge');
const reportSummary = document.getElementById('report-summary');
const reportErrors = document.getElementById('report-errors');
const reportDetails = document.getElementById('report-details');

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function runVerification(rawText, sourceLabel = 'Pasted JSON') {
  reportSection.classList.remove('hidden');
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    renderResult(
      { valid: false, artifactKind: 'invalid-json', errors: [`JSON parse error: ${err.message}`], summary: {} },
      sourceLabel,
    );
    return;
  }
  const result = await verifyAnyAuditArtifactWebCrypto(parsed);
  renderResult(result, sourceLabel);
}

function renderResult(result, sourceLabel) {
  reportTitle.textContent = `Executive Audit Report — ${result.artifactKind}`;
  reportMeta.textContent = `Source: ${sourceLabel} · Verified locally at ${new Date().toISOString()}`;
  reportBadge.textContent = result.valid ? 'CRYPTOGRAPHICALLY VERIFIED' : 'VERIFICATION FAILED';
  reportBadge.className = `badge ${result.valid ? 'badge-pass' : 'badge-fail'}`;
  btnPrint.disabled = false;

  const summary = result.summary || {};
  reportSummary.innerHTML = Object.entries(summary)
    .map(
      ([k, v]) => `
        <div class="stat-box">
          <div class="stat-label">${escapeHtml(k)}</div>
          <div class="stat-value">${escapeHtml(v)}</div>
        </div>`,
    )
    .join('');

  if (result.errors && result.errors.length > 0) {
    reportErrors.classList.remove('hidden');
    reportErrors.innerHTML = `<strong>Verification Errors (${result.errors.length})</strong><ul>${result.errors
      .map((e) => `<li>${escapeHtml(e)}</li>`)
      .join('')}</ul>`;
  } else {
    reportErrors.classList.add('hidden');
    reportErrors.innerHTML = '';
  }

  let detailsHtml = '';
  if (result.disclaimer) {
    detailsHtml += `<p class="hint"><strong>Scope Disclaimer:</strong> ${escapeHtml(result.disclaimer)}</p>`;
  }
  if (Array.isArray(result.controls) && result.controls.length > 0) {
    detailsHtml += `<h3>Compliance Control Matrix</h3><table><thead><tr><th>Framework</th><th>Control</th><th>Status</th><th>Evidence</th><th>Notes</th></tr></thead><tbody>${result.controls
      .map(
        (c) =>
          `<tr><td>${escapeHtml(c.framework)}</td><td><code>${escapeHtml(c.controlId)}</code> — ${escapeHtml(c.title)}</td><td>${escapeHtml(c.status)}</td><td>${Number(c.evidenceCount || 0)}</td><td>${escapeHtml(c.notes)}</td></tr>`,
      )
      .join('')}</tbody></table>`;
  }
  if (Array.isArray(result.chain) && result.chain.length > 0) {
    detailsHtml += `<h3>Tamper-Evident Hash Chain (${result.chain.length} entries)</h3><table><thead><tr><th>#</th><th>Kind</th><th>ID</th><th>Summary</th><th>Entry Hash</th></tr></thead><tbody>${result.chain
      .map(
        (e) =>
          `<tr><td>${Number(e.index)}</td><td>${escapeHtml(e.kind)}</td><td><code>${escapeHtml(e.id)}</code></td><td>${escapeHtml(e.summary)}</td><td><code>${escapeHtml(String(e.entryHash || '').slice(0, 16))}…</code></td></tr>`,
      )
      .join('')}</tbody></table>`;
  }
  reportDetails.innerHTML = detailsHtml;
}

dropZone?.addEventListener('click', () => fileInput?.click());
dropZone?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') fileInput?.click();
});
dropZone?.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropZone.classList.add('drag-over');
});
dropZone?.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
dropZone?.addEventListener('drop', async (e) => {
  e.preventDefault();
  dropZone.classList.remove('drag-over');
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  const text = await file.text();
  jsonInput.value = text;
  await runVerification(text, file.name);
});

fileInput?.addEventListener('change', async () => {
  const file = fileInput.files?.[0];
  if (!file) return;
  const text = await file.text();
  jsonInput.value = text;
  await runVerification(text, file.name);
});

btnVerify?.addEventListener('click', () => {
  void runVerification(jsonInput.value || '', 'Pasted JSON');
});

btnClear?.addEventListener('click', () => {
  jsonInput.value = '';
  reportSection.classList.add('hidden');
  btnPrint.disabled = true;
});

btnPrint?.addEventListener('click', () => window.print());
