// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * CLI entrypoint for `agent-os soc` — MSV-Gated SOC Triage, IOC Extraction & Detection-as-Code.
 *
 * Usage:
 *   agent-os soc iocs <log-file> [--json]
 *   agent-os soc triage <alert.json> [--json]
 *   agent-os soc validate-rule <rule-file> [--format elastic-json|sigma-yaml] [--json]
 *   agent-os soc msv <vector> [--check-child <child-vector>] [--json]
 *   agent-os soc --mcp [--msv <vector>]
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  DEFAULT_SOC_READONLY_MSV,
  assertMsvAttenuation,
  buildSocTriageCase,
  extractAndDefangIocs,
  parseMcpSkillVector,
  validateDetectionRule,
  type SocAlertInput,
} from '@agent-os-protocol/protocol-core';
import { SocMcpServer } from '@agent-os/adapters';

function main(): void {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');

  if (args.includes('--mcp')) {
    const msvIdx = args.indexOf('--msv');
    const msv = msvIdx >= 0 && args[msvIdx + 1] ? args[msvIdx + 1]! : DEFAULT_SOC_READONLY_MSV;
    const server = new SocMcpServer({ msv });
    server.serveStdio();
    return;
  }

  const sub = args[0];
  if (!sub || sub === '--help' || sub === '-h') {
    console.log(
      [
        'Usage:',
        '  agent-os soc iocs <log-file> [--json]',
        '  agent-os soc triage <alert.json> [--json]',
        '  agent-os soc validate-rule <rule-file> [--format elastic-json|sigma-yaml] [--json]',
        '  agent-os soc msv <vector> [--check-child <child-vector>] [--json]',
        '  agent-os soc --mcp [--msv <vector>]',
      ].join('\n'),
    );
    process.exit(0);
  }

  if (sub === 'iocs') {
    const file = args[1];
    if (!file) {
      console.error('Missing <log-file>.');
      process.exit(1);
    }
    const report = extractAndDefangIocs(readFileSync(resolve(file), 'utf8'));
    console.log(asJson ? JSON.stringify(report, null, 2) : `Extracted ${report.totalCount} IOC(s) (sha256=${report.reportSha256})`);
    return;
  }

  if (sub === 'triage') {
    const file = args[1];
    if (!file) {
      console.error('Missing <alert.json>.');
      process.exit(1);
    }
    const alert = JSON.parse(readFileSync(resolve(file), 'utf8')) as SocAlertInput;
    const result = buildSocTriageCase(alert);
    console.log(
      asJson
        ? JSON.stringify(result, null, 2)
        : `Case ${result.caseId} | tier=${result.assignedTier} | risk=${result.riskScore}/100 | disposition=${result.recommendedDisposition}`,
    );
    return;
  }

  if (sub === 'validate-rule') {
    const file = args[1];
    if (!file) {
      console.error('Missing <rule-file>.');
      process.exit(1);
    }
    const fmtIdx = args.indexOf('--format');
    const explicitFmt = fmtIdx >= 0 ? args[fmtIdx + 1] : undefined;
    const format: 'elastic-json' | 'sigma-yaml' =
      explicitFmt === 'sigma-yaml' || (!explicitFmt && /\.(ya?ml)$/i.test(file)) ? 'sigma-yaml' : 'elastic-json';
    const result = validateDetectionRule(readFileSync(resolve(file), 'utf8'), format);
    console.log(
      asJson
        ? JSON.stringify(result, null, 2)
        : `Rule ${result.ruleName ?? file} (${format}): valid=${result.valid} errors=${result.errors.length} warnings=${result.warnings.length}`,
    );
    if (!result.valid) process.exit(2);
    return;
  }

  if (sub === 'msv') {
    const vectorRaw = args[1] ?? DEFAULT_SOC_READONLY_MSV;
    const parsed = parseMcpSkillVector(vectorRaw);
    const childIdx = args.indexOf('--check-child');
    const childRaw = childIdx >= 0 ? args[childIdx + 1] : undefined;
    const attenuation = childRaw ? assertMsvAttenuation(parsed, childRaw) : undefined;
    const out = { parsed, ...(attenuation ? { attenuation } : {}) };
    console.log(asJson ? JSON.stringify(out, null, 2) : `MSV: ${parsed.canonical} (sha256=${parsed.sha256})`);
    if (attenuation && !attenuation.ok) process.exit(2);
    return;
  }

  console.error(`Unknown subcommand "${sub}". Run "agent-os soc --help".`);
  process.exit(1);
}

main();
