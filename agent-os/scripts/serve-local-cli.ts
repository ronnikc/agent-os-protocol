// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 60 / Sprint 60.0.1 (`V9-18`) — `agent-os serve-local` CLI.
 *
 * Honors all documented `AGENT_OS_SERVE_LOCAL_*` environment variables and CLI flags:
 * - `--host <ip>` / `AGENT_OS_SERVE_LOCAL_HOST` (default `127.0.0.1`)
 * - `--port <num>` / `AGENT_OS_SERVE_LOCAL_PORT` (default `11435`)
 * - `--token <secret>` / `AGENT_OS_SERVE_LOCAL_TOKEN` (ephemeral CSPRNG default)
 * - `--state-dir <path>` / `AGENT_OS_SERVE_LOCAL_STATE_DIR`
 * - `--allowed-origins <csv>` / `AGENT_OS_SERVE_LOCAL_ALLOWED_ORIGINS`
 * - `--enrolled-engines <json>` / `AGENT_OS_SERVE_LOCAL_ENROLLED_ENGINES`
 * - `--lan-opt-in` / `AGENT_OS_SERVE_LOCAL_LAN_OPT_IN=1`
 * - `--tls-cert <path>` / `AGENT_OS_SERVE_LOCAL_TLS_CERT`
 * - `--tls-key <path>` / `AGENT_OS_SERVE_LOCAL_TLS_KEY`
 * - `--max-body-bytes <num>` / `AGENT_OS_SERVE_LOCAL_MAX_BODY_BYTES`
 * - `--rate-limit <num>` / `AGENT_OS_SERVE_LOCAL_RATE_LIMIT_PER_MIN`
 * - `--probe-only` (discover bounded allowlist engines, print telemetry JSON, exit 0)
 * - `--json` (machine-readable startup / probe output)
 */

import { resolve } from 'node:path';
import {
  LocalCompositorError,
  LocalInferenceCompositor,
  generateEphemeralCompositorToken,
  parseEnrolledEnginesEnv,
} from '@agent-os/providers';

function argValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function parseIntOpt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n)) {
    throw new LocalCompositorError('INVALID_CLI_OPTION', 400, `Expected integer, got '${raw}'.`);
  }
  return n;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(
      [
        'Usage: agent-os serve-local [options]',
        '',
        'Governed OpenAI-compatible loopback inference compositor (Phase 60 / V9-18).',
        '',
        'Options:',
        '  --host <host>              Bind host (default: 127.0.0.1; non-loopback fails closed)',
        '  --port <port>              Bind port (default: 11435)',
        '  --token <secret>           Client bearer token (or AGENT_OS_SERVE_LOCAL_TOKEN)',
        '  --state-dir <dir>          Out-of-checkout private state dir (or AGENT_OS_SERVE_LOCAL_STATE_DIR)',
        '  --allowed-origins <csv>    Exact browser Origin allowlist',
        '  --enrolled-engines <json>  JSON array of operator-authorized local engine descriptors',
        '  --lan-opt-in               Explicit LAN opt-in (requires --tls-cert, --tls-key, LAN client)',
        '  --tls-cert <path>          PEM TLS certificate path for LAN opt-in',
        '  --tls-key <path>           PEM TLS private key path for LAN opt-in',
        '  --max-body-bytes <bytes>   Max request body bytes (default: 1048576)',
        '  --rate-limit <perMin>      Per-client requests/minute (default: 120)',
        '  --probe-only               Run bounded loopback discovery, print JSON telemetry, exit',
        '  --json                     Print structured JSON startup metadata',
      ].join('\n'),
    );
    return;
  }

  const probeOnly = args.includes('--probe-only');
  const asJson = args.includes('--json');
  const bindHost = argValue(args, '--host') ?? process.env.AGENT_OS_SERVE_LOCAL_HOST ?? '127.0.0.1';
  const bindPort = parseIntOpt(argValue(args, '--port') ?? process.env.AGENT_OS_SERVE_LOCAL_PORT, 11435);
  const lanOptIn =
    args.includes('--lan-opt-in') ||
    ['1', 'true', 'yes'].includes(String(process.env.AGENT_OS_SERVE_LOCAL_LAN_OPT_IN ?? '').toLowerCase());
  const tlsCertPath = argValue(args, '--tls-cert') ?? process.env.AGENT_OS_SERVE_LOCAL_TLS_CERT;
  const tlsKeyPath = argValue(args, '--tls-key') ?? process.env.AGENT_OS_SERVE_LOCAL_TLS_KEY;
  const stateDir = argValue(args, '--state-dir') ?? process.env.AGENT_OS_SERVE_LOCAL_STATE_DIR;
  const allowedOriginsRaw =
    argValue(args, '--allowed-origins') ?? process.env.AGENT_OS_SERVE_LOCAL_ALLOWED_ORIGINS ?? '';
  const allowedOrigins = allowedOriginsRaw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const maxBodyBytes = parseIntOpt(
    argValue(args, '--max-body-bytes') ?? process.env.AGENT_OS_SERVE_LOCAL_MAX_BODY_BYTES,
    1_048_576,
  );
  const defaultRateLimitPerMin = parseIntOpt(
    argValue(args, '--rate-limit') ?? process.env.AGENT_OS_SERVE_LOCAL_RATE_LIMIT_PER_MIN,
    120,
  );

  const enrolledRaw =
    argValue(args, '--enrolled-engines') ?? process.env.AGENT_OS_SERVE_LOCAL_ENROLLED_ENGINES;
  const enrolledEngines = parseEnrolledEnginesEnv(enrolledRaw);

  const configuredToken = argValue(args, '--token') ?? process.env.AGENT_OS_SERVE_LOCAL_TOKEN;
  const tokenWasEphemeral = !configuredToken || !configuredToken.trim();
  const effectiveToken = tokenWasEphemeral ? generateEphemeralCompositorToken() : configuredToken.trim();

  const repoRoot = resolve(import.meta.dirname, '..', '..');
  const compositor = new LocalInferenceCompositor({
    bindHost,
    bindPort,
    lanOptIn,
    tlsCertPath,
    tlsKeyPath,
    stateDir,
    allowedOrigins,
    maxBodyBytes,
    defaultRateLimitPerMin,
    forbiddenCheckoutDirs: [repoRoot, process.cwd()],
    enrolledEngines,
    clients: [
      {
        clientId: 'cli-operator',
        token: effectiveToken,
        scopes: ['local:models', 'local:infer', 'local:telemetry', 'local:admin'],
        lanAllowed: lanOptIn,
        localOnly: !lanOptIn,
      },
    ],
  });

  if (probeOnly) {
    await compositor.discoverAllowlistedEngines();
    const snapshot = compositor.getTelemetrySnapshot();
    console.log(JSON.stringify({ ok: true, mode: 'probe-only', telemetry: snapshot }, null, 2));
    return;
  }

  const bound = await compositor.start();
  await compositor.discoverAllowlistedEngines();
  const snapshot = compositor.getTelemetrySnapshot();

  if (asJson) {
    // Emit startup metadata on stdout; include token ONLY when ephemeral or explicitly requested
    // so local CLI harness callers can authenticate without logging secrets to disk.
    console.log(
      JSON.stringify({
        ok: true,
        event: 'serve-local-ready',
        url: bound.url,
        host: bound.host,
        port: bound.port,
        protocol: bound.protocol,
        loopbackOnly: snapshot.loopbackOnly,
        lanExposureEnabled: snapshot.lanExposureEnabled,
        enrolledCount: snapshot.engines.filter((e) => e.authorizationState === 'enrolled_authorized').length,
        discoveredCount: snapshot.engines.filter((e) => e.health === 'healthy').length,
        tokenSource: tokenWasEphemeral ? 'ephemeral' : 'operator_env',
        ...(tokenWasEphemeral ? { ephemeralToken: effectiveToken } : {}),
      }),
    );
  } else {
    console.log(`Agent OS Local Inference Compositor listening on ${bound.url}`);
    console.log(`  Loopback-only:    ${snapshot.loopbackOnly ? 'YES (127.0.0.1)' : 'NO (LAN opt-in TLS)'}`);
    console.log(
      `  Enrolled engines: ${snapshot.engines.filter((e) => e.authorizationState === 'enrolled_authorized').length}`,
    );
    if (tokenWasEphemeral) {
      console.log(`  Session token:    ${effectiveToken}`);
    } else {
      console.log('  Session token:    <operator-provided via env/flag>');
    }
  }

  const shutdown = async () => {
    await compositor.stop();
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

main().catch((err) => {
  if (err instanceof LocalCompositorError) {
    console.error(JSON.stringify({ ok: false, code: err.code, status: err.status, error: err.message }));
    process.exit(1);
  }
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
