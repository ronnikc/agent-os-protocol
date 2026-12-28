// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 53 / Sprint 53.0.1 — Standalone Offline `agent-os verify-delivery` CLI.
 *
 * Strictly offline cross-organization Delivery Record v1.0 verifier:
 * - Zero code execution, zero network/provider calls.
 * - Refuses symlinks and hardlinks on envelope & trusted-key files.
 * - Prints all 4 separate verdicts (`integrity`, `coverage`, `freshness`, `reproduction`)
 *   and exits 0 iff `overall_acceptable === true`.
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  verifyDeliveryRecordCrossOrg,
  type CrossOrgDeliveryVerificationOptions,
} from '@agent-os-protocol/protocol-core';

function readRegularFileStrictly(filePath: string, label: string): string {
  const abs = resolve(filePath);
  const st = lstatSync(abs);
  if (st.isSymbolicLink()) {
    throw new Error(`SYMLINK_INPUT_FORBIDDEN: Refusing to read symlinked ${label} "${filePath}".`);
  }
  if (!st.isFile()) {
    throw new Error(`INVALID_FILE_TYPE: ${label} "${filePath}" is not a regular file.`);
  }
  if (st.nlink !== 1) {
    throw new Error(`HARDLINK_INPUT_FORBIDDEN: Refusing to read hardlinked ${label} "${filePath}" (nlink=${st.nlink}).`);
  }
  const fd = openSync(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const actual = fstatSync(fd);
    if (!actual.isFile() || actual.nlink !== 1 || actual.dev !== st.dev || actual.ino !== st.ino ||
        actual.size > 16 * 1024 * 1024) throw new Error('INPUT_CHANGED_OR_TOO_LARGE');
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function printUsage(): void {
  console.log(
    [
      'Usage: agent-os verify-delivery <envelope.json> --trusted-key <key.pem> [options]',
      '',
      'Options:',
      '  --trusted-key <path>               Pinned Ed25519 SPKI PEM or hex key file (repeatable)',
      '  --trusted-key-inline <hex-or-pem>  Pinned Ed25519 key literal (repeatable)',
      '  --now <iso-timestamp>              Override verification reference timestamp (ISO-8601 UTC)',
      '  --max-age-seconds <seconds>        Maximum acceptable check observation age (default: 86400)',
      '  --reproduced-artifact-sha256 <hex> Compare independently reproduced artifact digest',
      '  --json                             Emit structured JSON verdict report',
    ].join('\n'),
  );
}

function main(): void {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    printUsage();
    process.exit(0);
  }

  let envelopePath: string | null = null;
  const trustedKeys: string[] = [];
  let now: string | undefined;
  let maxCheckAgeSeconds: number | undefined;
  let reproducedArtifactSha256: string | undefined;
  let asJson = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--json') {
      asJson = true;
    } else if (arg === '--trusted-key') {
      const val = args[++i];
      if (!val) throw new Error('--trusted-key requires a file path.');
      trustedKeys.push(readRegularFileStrictly(val, 'trusted key').trim());
    } else if (arg === '--trusted-key-inline') {
      const val = args[++i];
      if (!val) throw new Error('--trusted-key-inline requires a key value.');
      trustedKeys.push(val.trim());
    } else if (arg === '--now') {
      const val = args[++i];
      if (!val || !Number.isFinite(Date.parse(val))) throw new Error('--now requires an ISO-8601 timestamp.');
      now = val;
    } else if (arg === '--max-age-seconds') {
      const val = args[++i];
      const parsed = Number(val);
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new Error('--max-age-seconds must be a non-negative finite number.');
      }
      maxCheckAgeSeconds = parsed;
    } else if (arg === '--reproduced-artifact-sha256') {
      const val = args[++i];
      if (!val || !/^[a-f0-9]{64}$/i.test(val)) throw new Error('--reproduced-artifact-sha256 requires a 64-char hex digest.');
      reproducedArtifactSha256 = val;
    } else if (!arg.startsWith('-') && !envelopePath) {
      envelopePath = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!envelopePath) {
    throw new Error('Missing <envelope.json> file path.');
  }

  const rawJson = readRegularFileStrictly(envelopePath, 'delivery envelope');
  const parsed = JSON.parse(rawJson) as unknown;

  const opts: CrossOrgDeliveryVerificationOptions = {
    trustedPublicKeys: trustedKeys,
    ...(now ? { now } : {}),
    ...(maxCheckAgeSeconds !== undefined ? { maxCheckAgeSeconds } : {}),
    ...(reproducedArtifactSha256 ? { reproducedArtifactSha256 } : {}),
  };

  const result = verifyDeliveryRecordCrossOrg(parsed, opts);
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Delivery Record v1.0 Offline Verification (0 code executed, 0 network calls)`);
    console.log(`  Overall Acceptable: ${result.overall_acceptable ? 'YES' : 'NO'}`);
    console.log(`  1. Integrity:       ${result.verdicts.integrity}`);
    console.log(`  2. Coverage:        ${result.verdicts.coverage}`);
    console.log(`  3. Freshness:       ${result.verdicts.freshness}`);
    console.log(`  4. Reproduction:    ${result.verdicts.reproduction}`);
    if (result.trusted_signer_id) console.log(`  Trusted Signer:     ${result.trusted_signer_id}`);
    if (result.reason_codes.length > 0) console.log(`  Reason Codes:       ${result.reason_codes.join(', ')}`);
    if (result.omissions.length > 0) console.log(`  Redacted Omissions: ${result.omissions.length}`);
    console.log(`  Live Lookup Needed: ${result.requires_live_lookup.join(', ')}`);
  }

  process.exit(result.overall_acceptable ? 0 : 1);
}

try {
  main();
} catch (err) {
  const message = err instanceof Error ? err.message : String(err);
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ overall_acceptable: false, error: message }, null, 2));
  } else {
    console.error(`[verify-delivery] ERROR: ${message}`);
  }
  process.exit(1);
}
