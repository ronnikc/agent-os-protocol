// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * CLI entrypoint for `agent-os cbom` — Offline Cryptographic Asset Discovery & CycloneDX 1.6 CBOM Scanner.
 *
 * Usage:
 *   agent-os cbom [dir] [--json] [--sarif] [--out <file>] [--fail-on-critical] [--mcp]
 */

import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { CbomMcpServer, renderCbomSarif, scanWorkspaceForCbom } from '@agent-os-protocol/pq-crypto';

function main(): void {
  const args = process.argv.slice(2);
  let targetDir = process.cwd();
  let asJson = false;
  let asSarif = false;
  let asMcp = false;
  let failOnCritical = false;
  let includePublicKeyPems = false;
  let outFile: string | null = null;
  let allowlistPath: string | null = null;

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--json') asJson = true;
    else if (a === '--sarif') asSarif = true;
    else if (a === '--mcp') asMcp = true;
    else if (a === '--fail-on-critical') failOnCritical = true;
    else if (a === '--include-public-pems') includePublicKeyPems = true;
    else if (a === '--allowlist' && args[i + 1]) {
      allowlistPath = resolve(args[i + 1]!);
      i += 1;
    } else if (a === '--out' && args[i + 1]) {
      outFile = resolve(args[i + 1]!);
      i += 1;
    } else if (a === '--help' || a === '-h') {
      console.log('Usage: agent-os cbom [dir] [--json] [--sarif] [--allowlist <file>] [--include-public-pems] [--out <file>] [--fail-on-critical] [--mcp]');
      process.exit(0);
    } else if (!a.startsWith('-')) {
      targetDir = resolve(a);
    }
  }

  if (asMcp) {
    const server = new CbomMcpServer(targetDir);
    server.serveStdio();
    return;
  }

  const result = scanWorkspaceForCbom({
    rootDir: targetDir,
    ...(allowlistPath ? { allowlistPath } : {}),
    ...(includePublicKeyPems ? { includePublicKeyPems: true } : {}),
  });

  if (asSarif) {
    const sarif = JSON.stringify(renderCbomSarif(result), null, 2);
    if (outFile) writeFileSync(outFile, sarif, 'utf8');
    else console.log(sarif);
  } else if (asJson) {
    const payload = JSON.stringify(
      {
        cbomSha256: result.cbomSha256,
        summary: result.summary,
        cbom: result.cbom,
        suppressedFindings: result.suppressedFindings,
        skippedFiles: result.skippedFiles,
      },
      null,
      2,
    );
    if (outFile) writeFileSync(outFile, payload, 'utf8');
    else console.log(payload);
  } else {
    const { summary } = result;
    console.log('\nAgent OS Protocol — Offline CycloneDX 1.6 CBOM & Quantum Risk Report\n');
    console.log(`  Target:                 ${result.rootDir}`);
    console.log(`  Files scanned:          ${summary.filesScanned} (skipped: ${summary.filesSkipped})`);
    console.log(`  Quantum readiness:      ${summary.quantumReadinessScore}/100 (hybrid/PQC present: ${summary.hasHybridOrPqc})`);
    console.log(
      `  Findings:               ${summary.totalFindings} (critical=${summary.countsByRisk.critical}, high=${summary.countsByRisk.high}, medium=${summary.countsByRisk.medium}, quantum-safe=${summary.countsByRisk['quantum-safe']}, suppressed=${summary.suppressedFindings})`,
    );
    console.log(`  Deterministic CBOM SHA: ${result.cbomSha256}\n`);
    if (outFile) {
      writeFileSync(outFile, JSON.stringify(result.cbom, null, 2), 'utf8');
      console.log(`  Wrote CycloneDX 1.6 CBOM JSON -> ${outFile}\n`);
    }
  }

  if (failOnCritical && result.summary.countsByRisk.critical > 0) {
    process.exit(2);
  }
}

main();
