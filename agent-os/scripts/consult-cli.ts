#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 49 / Sprint 49.0.2 (`P08`) — `agent-os consult --render` CLI.
 *
 * Strictly requires `--render` dry-run preview before any consultation execution,
 * enforcing single-hop non-recursion, `local_only` cloud refusal, secret redaction,
 * hard cost cap, and `advisory_only` isolation.
 */

import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import {
  ConsultError,
  DEFAULT_CONSULT_MAX_COST_USD,
  buildConsultPreview,
  recordConsultDecision,
  renderConsultPreviewText,
  type ConsultExcerptInput,
} from '@agent-os-protocol/protocol-core';

function readFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function readMultiFlag(args: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && i + 1 < args.length) {
      out.push(args[i + 1]!);
      i++;
    }
  }
  return out;
}

function usage(): void {
  console.log([
    'Usage: agent-os consult --render [options]',
    '',
    'Options:',
    '  --render                  Dry-run preview exact secret-redacted payload, destination, cost cap & digest (required)',
    '  --deny                    Record explicit denial against the rendered preview with zero side effects',
    '  --json                    Emit structured JSON output',
    '  --project <id>            Project ID (default: cli-project)',
    '  --question <text>         Question for second-opinion specialist (required)',
    '  --source-provider <id>    Current worker provider ID (default: claude-cli)',
    '  --source-model <model>    Current worker model ID',
    '  --target-provider <id>    Consulted provider ID (required)',
    '  --target-model <model>    Consulted model ID (required)',
    '  --target-local            Mark target as local-only (0 outbound bytes)',
    '  --local-only              Enforce Project local_only boundary (blocks cloud consultation)',
    '  --max-cost <usd>          Hard cost cap in USD (default: 0.25)',
    '  --estimated-cost <usd>    Estimated cost in USD (default: 0)',
    '  --depth <n>               Hop depth (must be 1; >1 fails closed CONSULT_RECURSION_FORBIDDEN)',
    '  --parent-consult <id>     Parent consult ID (fails closed CONSULT_RECURSION_FORBIDDEN)',
    '  --file <path>             Include file excerpt (repeatable)',
    '  --diff-file <path>        Include diff excerpt from file',
  ].join('\n'));
}

function main(): void {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h') || args.length === 0) {
    usage();
    process.exit(0);
  }

  const asJson = args.includes('--json');
  const isRender = args.includes('--render');
  const isDeny = args.includes('--deny');

  if (!isRender && !isDeny) {
    const errPayload = {
      ok: false,
      code: 'CONSULT_RENDER_PREVIEW_REQUIRED',
      error: 'Pass --render to inspect exact secret-redacted outbound payload, destination, cost cap, and previewDigest before authorizing consultation.',
    };
    if (asJson) console.error(JSON.stringify(errPayload, null, 2));
    else console.error(`ERROR [${errPayload.code}]: ${errPayload.error}`);
    process.exit(2);
  }

  try {
    const cwd = realpathSync(process.cwd());
    const readExcerpt = (path: string) => {
      const abs = realpathSync(resolve(cwd, path));
      const rel = relative(cwd, abs);
      const info = statSync(abs);
      if (!rel || isAbsolute(rel) || rel.startsWith('..' + sep) || !info.isFile() || info.size > 256 * 1024) {
        throw new ConsultError(400, 'CONSULT_INVALID_INPUT', 'Expected a workspace file of at most 256 KiB.');
      }
      return readFileSync(abs, 'utf8');
    };
    const filePaths = readMultiFlag(args, '--file');
    const fileExcerpts: ConsultExcerptInput[] = filePaths.map((p) => {
      const abs = resolve(cwd, p);
      return {
        relativePath: relative(cwd, abs).replace(/\\/g, '/') || p,
        excerpt: readExcerpt(abs),
      };
    });

    const diffFile = readFlag(args, '--diff-file');
    const diffExcerpt = diffFile ? readExcerpt(diffFile) : null;

    const depthRaw = readFlag(args, '--depth');
    const depth = depthRaw !== undefined ? Number(depthRaw) : 1;
    const maxCostRaw = readFlag(args, '--max-cost');
    const maxCostUsd = maxCostRaw !== undefined ? Number(maxCostRaw) : DEFAULT_CONSULT_MAX_COST_USD;
    const estCostRaw = readFlag(args, '--estimated-cost');
    const estimatedCostUsd = estCostRaw !== undefined ? Number(estCostRaw) : 0;

    const preview = buildConsultPreview({
      projectId: readFlag(args, '--project') ?? 'cli-project',
      workUnitId: readFlag(args, '--work-unit') ?? null,
      localOnly: args.includes('--local-only'),
      sourceProviderId: readFlag(args, '--source-provider') ?? 'claude-cli',
      sourceModel: readFlag(args, '--source-model') ?? null,
      target: {
        providerId: readFlag(args, '--target-provider') ?? '',
        model: readFlag(args, '--target-model') ?? '',
        isLocalOnly: args.includes('--target-local') && readFlag(args, '--target-provider') === 'local-ollama',
      },
      question: readFlag(args, '--question') ?? '',
      diffExcerpt,
      fileExcerpts,
      depth,
      parentConsultId: readFlag(args, '--parent-consult') ?? null,
      maxCostUsd,
      estimatedCostUsd,
    });

    if (isDeny) {
      const denied = recordConsultDecision(preview, {
        approved: false,
        previewDigest: preview.previewDigest,
        decidedBy: 'cli-operator',
        reason: 'operator_denied_via_cli',
      });
      if (asJson) console.log(JSON.stringify({ ok: true, preview, decision: denied }, null, 2));
      else console.log(`Consult denied (${denied.consultId}): sideEffects=${denied.sideEffects}, originalAttemptUntouched=${denied.originalAttemptUntouched}`);
      return;
    }

    if (asJson) {
      console.log(JSON.stringify({ ok: true, dryRun: true, preview }, null, 2));
    } else {
      console.log(renderConsultPreviewText(preview));
    }
  } catch (err) {
    const code = err instanceof ConsultError ? err.code : 'CONSULT_CLI_ERROR';
    const status = err instanceof ConsultError ? err.status : 1;
    const message = err instanceof Error ? err.message : String(err);
    if (asJson) {
      console.error(JSON.stringify({ ok: false, code, status, error: message }, null, 2));
    } else {
      console.error(`REFUSED [${code}]: ${message}`);
    }
    process.exit(1);
  }
}

main();
