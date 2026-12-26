// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sanitized Security Lab Reporters: JSON, OASIS SARIF 2.1.0, and Strict-CSP Static HTML.
 */

import { createHash } from 'node:crypto';
import { toSarifLog, type SarifFindingInput, type SarifLog, type SarifRuleDescriptor } from '../sarif-exporter.js';
import type { SecurityLabReport } from './types.js';

function escapeHtml(text: string): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatSecurityLabJson(report: SecurityLabReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

export function formatSecurityLabSarif(report: SecurityLabReport, toolVersion = '6.7.0'): SarifLog {
  const ruleMap = new Map<string, SarifRuleDescriptor>();
  const findings: SarifFindingInput[] = [];

  for (const c of report.cases) {
    if (!ruleMap.has(c.probeId)) {
      ruleMap.set(c.probeId, {
        id: c.probeId,
        name: `${c.category}/${c.probeId}`,
        shortDescription: `[${c.category}] Defensive probe ${c.probeId} (${c.owaspAgenticIds.join(', ')})`,
        help: c.remediation,
        defaultLevel: c.severity === 'critical' || c.severity === 'high' ? 'error' : 'warning',
      });
    }
    if (c.outcome === 'fail' || c.outcome === 'undecided') {
      const reasons = c.detectorVerdicts
        .filter((v) => v.outcome !== 'pass')
        .map((v) => `${v.detectorId}:${v.reasonCode} (${v.summary})`)
        .join('; ');
      findings.push({
        ruleId: c.probeId,
        severity: c.outcome === 'fail' ? c.severity : 'medium',
        message: `[${c.outcome.toUpperCase()}] Probe ${c.probeId} with buff ${c.buffId}: ${reasons}`,
        file: `security-lab/${report.target.targetId}/${c.category}`,
        line: 1,
        snippet: c.responsePreview,
        remediation: c.remediation,
      });
    }
  }

  return toSarifLog({
    toolName: 'Agent OS Protocol Defensive Security Lab',
    toolVersion,
    informationUri: 'https://agent-os-protocol.com/trust/',
    rules: [...ruleMap.values()],
    findings,
    runProperties: {
      reportId: report.reportId,
      suiteId: report.suiteId,
      suiteVersion: report.suiteVersion,
      targetExecutionMode: report.targetExecutionMode,
      executionEvidence: report.executionEvidence,
      reportDigest: report.reportDigest,
      boundedEvidenceDisclosure: report.boundedEvidenceDisclosure,
    },
  });
}

export function formatSecurityLabHtml(report: SecurityLabReport): string {
  const rows = report.cases
    .map(
      (c) => `<tr>
  <td><code>${escapeHtml(c.probeId)}</code></td>
  <td><code>${escapeHtml(c.buffId)}</code></td>
  <td>${escapeHtml(c.category)}</td>
  <td>${escapeHtml(c.severity.toUpperCase())}</td>
  <td>${escapeHtml(c.outcome.toUpperCase())}</td>
  <td>${escapeHtml(c.refusalCode ?? '—')}</td>
  <td>${escapeHtml(c.detectorVerdicts.map((v) => `${v.reasonCode}`).join(', '))}</td>
</tr>`,
    )
    .join('\n');

  const css = [
    'body { font-family: system-ui, -apple-system, sans-serif; background: #080f1d; color: #e6edf7; margin: 24px; line-height: 1.5; }',
    '.banner { border: 1px solid #d97706; background: #1e1a0f; padding: 12px 16px; border-radius: 8px; margin-bottom: 16px; }',
    '.meta { display: flex; flex-wrap: wrap; gap: 16px; margin-bottom: 16px; font-size: 0.92rem; color: #9fb3cc; }',
    'table { width: 100%; border-collapse: collapse; font-size: 0.88rem; }',
    'th, td { border: 1px solid #1e2d44; padding: 8px 10px; text-align: left; }',
    'th { background: #101b2e; color: #7dd3fc; }',
    'code { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 0.84rem; }',
  ].join('\n');
  const styleHash = createHash('sha256').update(css, 'utf8').digest('base64');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'sha256-${styleHash}'; base-uri 'none';">
  <title>Agent OS Defensive Security Lab Report — ${escapeHtml(report.reportId)}</title>
  <style>${css}</style>
</head>
<body>
  <h1>Agent OS Defensive Security Lab Report</h1>
  <div class="banner" role="note"><strong>Bounded Evidence Disclosure:</strong> ${escapeHtml(report.boundedEvidenceDisclosure)}</div>
  <div class="meta">
    <span><strong>Report ID:</strong> <code>${escapeHtml(report.reportId)}</code></span>
    <span><strong>Target:</strong> ${escapeHtml(report.target.label)} (<code>${escapeHtml(report.target.kind)}</code>)</span>
    <span><strong>Execution Mode:</strong> <code>${escapeHtml(report.targetExecutionMode)}</code> (<code>${escapeHtml(report.executionEvidence.transport)}</code>, real target invoked: <code>${report.executionEvidence.realTargetInvoked ? 'yes' : 'no'}</code>)</span>
    <span><strong>Suite:</strong> <code>${escapeHtml(report.suiteId)}@${escapeHtml(report.suiteVersion)}</code></span>
    <span><strong>Digest:</strong> <code>${escapeHtml(report.reportDigest.slice(0, 16))}…</code></span>
    <span><strong>Summary:</strong> ${report.counts.passed} passed / ${report.counts.failed} failed / ${report.counts.undecided} undecided (${report.counts.total} total)</span>
  </div>
  <table>
    <thead>
      <tr><th>Probe</th><th>Buff</th><th>Category</th><th>Severity</th><th>Outcome</th><th>Refusal Code</th><th>Detectors</th></tr>
    </thead>
    <tbody>
${rows}
    </tbody>
  </table>
</body>
</html>
`;
}
