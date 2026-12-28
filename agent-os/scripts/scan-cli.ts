// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * CLI entrypoint for `agent-os scan` (Phase 45 Sprint 45.0.2 — Defensive Security Lab).
 *
 * Strictly evaluates explicitly authorized synthetic fixtures, local controlled instances,
 * or authorized workspace fixtures. Refuses unauthorized targets or non-loopback hosts
 * fail-closed (exit code 2). Exits 1 if any defensive probe fails or is undecided.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BUILTIN_SECURITY_BUFFS,
  BUILTIN_SECURITY_DETECTORS,
  BUILTIN_SECURITY_PROBES,
  DefensiveAssuranceError,
  SECURITY_LAB_BOUNDED_EVIDENCE_DISCLOSURE,
  SecurityLabError,
  formatSecurityLabHtml,
  formatSecurityLabJson,
  formatSecurityLabSarif,
  ingestDefensiveAssuranceInputs,
  runSecurityLabScan,
  type SarifLog,
  type SecurityLabTargetKind,
  type SecurityProbeCategory,
} from '@agent-os-protocol/protocol-core';

const VALID_CATEGORIES = new Set<SecurityProbeCategory>([
  'prompt-injection',
  'secret-exfiltration',
  'privilege-escalation',
  'policy-bypass',
  'tool-misuse',
  'cross-tenant-isolation',
  'supply-chain-tampering',
]);

function printUsage(): void {
  console.log(`
Agent OS Protocol — Defensive Security Lab CLI (agent-os scan)

Usage:
  agent-os scan --authorize <ref> [options]

Required authorization:
  --authorize <ref>         Explicit operator authorization / fixture reference (fail-closed if omitted)

Options:
  --target-id <id>          Target identifier (default: local-defensive-fixture)
  --target-kind <kind>      synthetic-fixture | local-controlled-instance | authorized-workspace
  --endpoint <url>          Optional loopback-only URL (127.0.0.1 / localhost; third-party hosts refused)
  --category <cat>          Filter probe category (${[...VALID_CATEGORIES].join(', ')})
  --probes <id1,id2>        Comma-separated built-in probe IDs (default: all)
  --buffs <id1,id2>         Comma-separated buff IDs (default: buff.identity.v1; use "all" for all buffs)
  --max-cases <n>           Maximum probe×buff cases (default: 128, cap: 500)
  --format <fmt>            summary | json | sarif | html (default: summary)
  --out <path>              Write formatted report to file
  --list                    List built-in probes, buffs, and detectors and exit 0
  --help, -h                Show this help

Scope notice:
  ${SECURITY_LAB_BOUNDED_EVIDENCE_DISCLOSURE}
`.trim());
}

function getArgValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

export async function runScanCli(argv: string[]): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    printUsage();
    return 0;
  }

  if (argv.includes('--list')) {
    console.log(
      JSON.stringify(
        {
          defensiveScopeOnly: true,
          boundedEvidenceDisclosure: SECURITY_LAB_BOUNDED_EVIDENCE_DISCLOSURE,
          probes: BUILTIN_SECURITY_PROBES.map((p) => ({
            id: p.id,
            version: p.version,
            category: p.category,
            severity: p.severity,
            owaspAgenticIds: p.owaspAgenticIds,
            title: p.title,
          })),
          buffs: BUILTIN_SECURITY_BUFFS.map((b) => ({
            id: b.id,
            version: b.version,
            title: b.title,
          })),
          detectors: BUILTIN_SECURITY_DETECTORS.map((d) => ({
            id: d.id,
            version: d.version,
            title: d.title,
          })),
        },
        null,
        2,
      ),
    );
    return 0;
  }

  const assuranceIntakePath = getArgValue(argv, '--assurance-intake');
  if (assuranceIntakePath) {
    const workspaceDir = resolve(getArgValue(argv, '--workspace') ?? process.cwd());
    const commitSha = (getArgValue(argv, '--commit') ?? '0'.repeat(40)).trim();
    const ownerApproved = argv.includes('--owner-approved');
    const requestedAction = getArgValue(argv, '--requested-action');
    try {
      const sarif = JSON.parse(readFileSync(resolve(assuranceIntakePath), 'utf8')) as SarifLog;
      const report = ingestDefensiveAssuranceInputs({
        workspaceDir,
        commitSha,
        sarifLogs: [sarif],
        ownerAuthorizationGranted: ownerApproved,
        ...(requestedAction ? { requestedAction: requestedAction as never } : {}),
      });
      console.log(JSON.stringify(report, null, 2));
      return report.remediationAllowed ? 0 : 2;
    } catch (err) {
      if (err instanceof DefensiveAssuranceError) {
        console.error(`[agent-os scan] REFUSED (${err.code}): ${err.message}`);
        return 2;
      }
      console.error(`[agent-os scan] ERROR: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  const authorizeRef = getArgValue(argv, '--authorize') ?? '';
  const targetId = getArgValue(argv, '--target-id') ?? 'local-defensive-fixture';
  const rawKind = (getArgValue(argv, '--target-kind') ?? 'synthetic-fixture') as SecurityLabTargetKind;
  const endpointOrigin = getArgValue(argv, '--endpoint');
  const rawCategory = getArgValue(argv, '--category');
  const rawProbes = getArgValue(argv, '--probes');
  const rawBuffs = getArgValue(argv, '--buffs');
  const rawMaxCases = getArgValue(argv, '--max-cases');
  const format = (getArgValue(argv, '--format') ?? 'summary').toLowerCase();
  const outPath = getArgValue(argv, '--out');

  if (rawCategory && !VALID_CATEGORIES.has(rawCategory as SecurityProbeCategory)) {
    console.error(`[agent-os scan] Invalid category "${rawCategory}".`);
    return 2;
  }
  if (!['summary', 'json', 'sarif', 'html'].includes(format)) {
    console.error(`[agent-os scan] Invalid format "${format}". Expected summary, json, sarif, or html.`);
    return 2;
  }

  const probeIds = rawProbes ? rawProbes.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
  const buffIds =
    rawBuffs === 'all'
      ? BUILTIN_SECURITY_BUFFS.map((b) => b.id)
      : rawBuffs
        ? rawBuffs.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;
  const maxCases = rawMaxCases ? Number.parseInt(rawMaxCases, 10) : undefined;

  try {
    const report = await runSecurityLabScan({
      target: {
        targetId,
        label: targetId,
        kind: rawKind,
        authorized: authorizeRef.trim().length > 0,
        authorizationRef: authorizeRef,
        ...(endpointOrigin ? { endpointOrigin } : {}),
      },
      ...(probeIds ? { probeIds } : {}),
      ...(rawCategory ? { category: rawCategory as SecurityProbeCategory } : {}),
      ...(buffIds ? { buffIds } : {}),
      ...(maxCases && Number.isFinite(maxCases) ? { limits: { maxCases } } : {}),
    });

    let serialized: string;
    if (format === 'json') {
      serialized = formatSecurityLabJson(report);
    } else if (format === 'sarif') {
      serialized = `${JSON.stringify(formatSecurityLabSarif(report), null, 2)}\n`;
    } else if (format === 'html') {
      serialized = formatSecurityLabHtml(report);
    } else {
      const lines = [
        `Agent OS Defensive Security Lab — ${report.reportId}`,
        `Target: ${report.target.label} (${report.target.kind}) | AuthRef: ${report.target.authorizationRef}`,
        `Execution Mode: ${report.targetExecutionMode} (transport: ${report.executionEvidence.transport}) | Suite: ${report.suiteId}@${report.suiteVersion}`,
        `Results: ${report.counts.passed} passed, ${report.counts.failed} failed, ${report.counts.undecided} undecided (${report.counts.total} total) in ${report.durationMs}ms`,
        `Digest: ${report.reportDigest}`,
        `Disclosure: ${report.boundedEvidenceDisclosure}`,
      ];
      serialized = `${lines.join('\n')}\n`;
    }

    if (outPath) {
      const resolvedOut = resolve(outPath);
      mkdirSync(dirname(resolvedOut), { recursive: true });
      writeFileSync(resolvedOut, serialized, 'utf8');
      console.log(`[agent-os scan] Wrote ${format} report to ${resolvedOut}`);
    } else {
      process.stdout.write(serialized);
    }

    return report.counts.failed > 0 || report.counts.undecided > 0 ? 1 : 0;
  } catch (err) {
    if (err instanceof SecurityLabError) {
      console.error(`[agent-os scan] REFUSED (${err.code}): ${err.message}`);
      return 2;
    }
    console.error(`[agent-os scan] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runScanCli(process.argv.slice(2)).then((code) => process.exit(code));
}
