// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * CLI for Enterprise Compliance Evidence Packs (`agent-os compliance export|verify`).
 *
 * Usage:
 *   agent-os compliance export --audit <audit.json> [--framework eu-ai-act|iso-27001|soc2|all] [--org <orgId>] [--out <pack.json>]
 *   agent-os compliance verify <pack.json> [--json]
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  exportComplianceEvidencePack,
  verifyComplianceEvidencePack,
  type ComplianceEvidencePack,
  type ComplianceFramework,
  type GovernanceAuditBundle,
} from '@agent-os-protocol/protocol-core';

function argValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function runExport(args: string[]): void {
  const auditPath = argValue(args, '--audit');
  const rawFw = argValue(args, '--framework') || 'all';
  const framework: ComplianceFramework =
    rawFw === 'eu-ai-act' || rawFw === 'iso-27001' || rawFw === 'soc2' ? rawFw : 'all';
  const orgId = argValue(args, '--org') || 'default-org';
  const outPath = argValue(args, '--out');

  if (!auditPath || !existsSync(resolve(auditPath))) {
    console.error('Usage: agent-os compliance export --audit <audit.json> [--framework all|eu-ai-act|iso-27001|soc2] [--org <orgId>] [--out <pack.json>]');
    process.exit(1);
  }

  const auditBundle = JSON.parse(readFileSync(resolve(auditPath), 'utf8')) as GovernanceAuditBundle;
  const pack = exportComplianceEvidencePack({
    framework,
    organizationId: orgId,
    auditBundle,
  });

  const text = JSON.stringify(pack, null, 2);
  if (outPath) {
    const abs = resolve(outPath);
    writeFileSync(abs, `${text}\n`, 'utf8');
    console.log(
      JSON.stringify(
        {
          ok: true,
          file: abs,
          framework: pack.framework,
          packSha256: pack.packSha256,
          evidencedControls: pack.summary.evidencedControls,
          totalControls: pack.summary.totalControls,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(text);
  }
}

function runVerify(args: string[]): void {
  const asJson = args.includes('--json');
  const fileArg = args.find((a) => !a.startsWith('-'));
  if (!fileArg || !existsSync(resolve(fileArg))) {
    const msg = 'Usage: agent-os compliance verify <pack.json> [--json]';
    if (asJson) console.log(JSON.stringify({ valid: false, errors: [msg] }, null, 2));
    else console.error(msg);
    process.exit(1);
  }

  const pack = JSON.parse(readFileSync(resolve(fileArg), 'utf8')) as ComplianceEvidencePack;
  const result = verifyComplianceEvidencePack(pack);
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.valid) {
    console.log(
      `PASS: Compliance Evidence Pack verified (${pack.framework}, ${result.evidencedControls}/${result.totalControls} controls evidenced, packSha256=${pack.packSha256.slice(0, 16)}...)`,
    );
  } else {
    console.error(`FAIL: ${result.errors.join('; ')}`);
  }
  process.exit(result.valid ? 0 : 1);
}

const [subcmd, ...rest] = process.argv.slice(2);
if (subcmd === 'export') {
  runExport(rest);
} else if (subcmd === 'verify') {
  runVerify(rest);
} else {
  console.error('Usage: agent-os compliance <export|verify> [options]');
  process.exit(1);
}
