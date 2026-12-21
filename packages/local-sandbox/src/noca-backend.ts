// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * NVIDIA NOCA / OpenShell as a terminal-controller target backend (Sprint 37.4.0 fix wave, M15).
 *
 * Opt-in only (`AGENT_OS_CONTROLLER_NOCA_ENDPOINT`). Unset or invalid → no backend, so
 * `noca-openshell` sessions keep refusing with `501 CONTROLLER_BACKEND_UNAVAILABLE`; nothing ever
 * falls back to the host. The endpoint goes through {@link validateNocaEndpointUrl}: https with
 * verified TLS (optional mTLS), connect-time SSRF guard, no redirects; loopback only with
 * `AGENT_OS_CONTROLLER_NOCA_ALLOW_LOOPBACK=1` (plain http is then allowed for loopback only),
 * private networks only with `AGENT_OS_CONTROLLER_NOCA_ALLOW_PRIVATE=1`.
 *
 * Zero credentials: only `{ command, args, cwd, timeoutMs }` is sent — never the env, the proxy
 * token or host paths. Receipts and Lite confirmations are enforced by the controller manager on
 * the full action binding before the backend is called; the adapter keeps its own grant per
 * controller session, pauses on any transport failure (the session is then paused too:
 * `backendPaused`) and only resumes with a fresh grant after an explicit hand back.
 */

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { lookup as dnsLookup } from 'node:dns';
import {
  NOCA_DISCONNECTED_PAUSED_CODE,
  NOCA_STALE_RESPONSE_DISCARDED_CODE,
  NocaAdapterError,
  NocaOpenShellAdapter,
  validateNocaEndpointUrl,
  type NocaMtlsConfig,
  type NocaTransportFn,
} from './noca-adapter.js';

const MAX_OUTPUT_CHARS = 128 * 1024;
const NOCA_EXIT_STATUSES = new Set(['exited', 'signalled', 'timed_out', 'aborted', 'spawn_error']);

/** Structural copy of `TerminalExecRequest` (`@agent-os/browser-tools`). */
export interface NocaTerminalExecRequest {
  sessionId: string;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  signal: AbortSignal;
}

/** Structural copy of `TerminalExecResult` (`@agent-os/browser-tools`). */
export interface NocaTerminalExecResult {
  exitCode: number | null;
  signal: string | null;
  exitStatus: 'exited' | 'signalled' | 'timed_out' | 'aborted' | 'spawn_error';
  timedOut: boolean;
  stdout: string;
  stderr: string;
  backendPaused?: boolean;
}

/** Structurally compatible with `TargetBackendDriver` (`@agent-os/browser-tools`). */
export interface NocaTargetBackend {
  terminalExecutor: (req: NocaTerminalExecRequest) => Promise<NocaTerminalExecResult>;
  remoteKill: (sessionId: string, localSuspendedAt: string) => Promise<boolean>;
  onFreshGrant: (sessionId: string) => void;
  readonly endpointOrigin: string;
}

export interface NocaBackendOptions {
  onConfigError?: (message: string) => void;
  /** Test seams (default: the guarded HTTPS transport and `dns.lookup`). */
  transportImpl?: NocaTransportFn;
  lookupImpl?: typeof dnsLookup;
  readFile?: (path: string) => string;
}

function freshGrant(): string {
  return `ncg_${randomBytes(16).toString('hex')}`;
}

function parseExecResponse(response: unknown): NocaTerminalExecResult | null {
  if (!response || typeof response !== 'object' || Array.isArray(response)) return null;
  const r = response as Record<string, unknown>;
  const exitCode = r.exitCode === null ? null : typeof r.exitCode === 'number' && Number.isInteger(r.exitCode) ? r.exitCode : undefined;
  if (exitCode === undefined) return null;
  const signal = r.signal === undefined || r.signal === null ? null : typeof r.signal === 'string' ? r.signal.slice(0, 32) : undefined;
  if (signal === undefined) return null;
  if ((r.stdout !== undefined && typeof r.stdout !== 'string') || (r.stderr !== undefined && typeof r.stderr !== 'string')) return null;
  let exitStatus: NocaTerminalExecResult['exitStatus'];
  if (r.exitStatus !== undefined) {
    if (typeof r.exitStatus !== 'string' || !NOCA_EXIT_STATUSES.has(r.exitStatus)) return null;
    exitStatus = r.exitStatus as NocaTerminalExecResult['exitStatus'];
  } else {
    exitStatus = signal ? 'signalled' : exitCode === null ? 'spawn_error' : 'exited';
  }
  if (exitStatus === 'exited' && exitCode === null) return null;
  return {
    exitCode,
    signal,
    exitStatus,
    timedOut: exitStatus === 'timed_out',
    stdout: String(r.stdout ?? '').slice(0, MAX_OUTPUT_CHARS),
    stderr: String(r.stderr ?? '').slice(0, MAX_OUTPUT_CHARS),
  };
}

/**
 * Builds the NOCA backend from env, or returns `undefined` (backend unavailable → 501) when it
 * is not configured or the configuration is refused (reason via `onConfigError`).
 */
export function createNocaBackendFromEnv(env: NodeJS.ProcessEnv = process.env, options: NocaBackendOptions = {}): NocaTargetBackend | undefined {
  const endpoint = env.AGENT_OS_CONTROLLER_NOCA_ENDPOINT?.trim();
  if (!endpoint) return undefined;
  const refuse = (msg: string): undefined => {
    options.onConfigError?.(msg);
    return undefined;
  };
  const allowLoopback = env.AGENT_OS_CONTROLLER_NOCA_ALLOW_LOOPBACK?.trim() === '1';
  const allowPrivateNetwork = env.AGENT_OS_CONTROLLER_NOCA_ALLOW_PRIVATE?.trim() === '1';
  const netOptions = { allowLoopback, allowLoopbackHttp: allowLoopback, allowPrivateNetwork };
  let base: URL;
  try {
    base = validateNocaEndpointUrl(endpoint, netOptions);
  } catch (err) {
    return refuse(err instanceof Error ? err.message : String(err));
  }
  const read = options.readFile ?? ((p: string) => readFileSync(p, 'utf8'));
  let mtls: NocaMtlsConfig | undefined;
  const certFile = env.AGENT_OS_CONTROLLER_NOCA_MTLS_CERT_FILE?.trim();
  const keyFile = env.AGENT_OS_CONTROLLER_NOCA_MTLS_KEY_FILE?.trim();
  const caFile = env.AGENT_OS_CONTROLLER_NOCA_MTLS_CA_FILE?.trim();
  if (certFile || keyFile) {
    if (!certFile || !keyFile) return refuse('NOCA mTLS needs both AGENT_OS_CONTROLLER_NOCA_MTLS_CERT_FILE and AGENT_OS_CONTROLLER_NOCA_MTLS_KEY_FILE.');
    try {
      mtls = { clientCertPem: read(certFile), clientKeyPem: read(keyFile), ...(caFile ? { caCertPem: read(caFile) } : {}) };
    } catch {
      return refuse('NOCA mTLS certificate/key files could not be read.');
    }
  }
  const adapters = new Map<string, NocaOpenShellAdapter>();
  const adapterFor = (sessionId: string): NocaOpenShellAdapter => {
    let a = adapters.get(sessionId);
    if (!a) {
      a = new NocaOpenShellAdapter({
        endpointUrl: base.toString(),
        ...netOptions,
        ...(mtls ? { mtls } : {}),
        // Bounded by the terminal timeout locally; the adapter deadline only caps the HTTP exchange.
        timeoutMs: 610_000,
        initialGrantId: freshGrant(),
        initialGrantSessionId: sessionId,
        // The controller manager already verified receipts / Lite confirmations on the FULL binding.
        requiresReceipt: () => false,
        ...(options.transportImpl ? { transportImpl: options.transportImpl } : {}),
        ...(options.lookupImpl ? { lookupImpl: options.lookupImpl } : {}),
      });
      adapters.set(sessionId, a);
    }
    return a;
  };
  // Validate the full adapter config once at boot (mTLS PEMs, scheme) so a bad config is a 501, not a runtime failure.
  try {
    new NocaOpenShellAdapter({ endpointUrl: base.toString(), ...netOptions, ...(mtls ? { mtls } : {}) });
  } catch (err) {
    return refuse(err instanceof Error ? err.message : String(err));
  }

  const terminalExecutor = (req: NocaTerminalExecRequest): Promise<NocaTerminalExecResult> =>
    new Promise((resolveExec) => {
      const base0 = { stdout: '', stderr: '' };
      if (req.signal.aborted) {
        resolveExec({ exitCode: null, signal: null, exitStatus: 'aborted', timedOut: false, ...base0 });
        return;
      }
      const adapter = adapterFor(req.sessionId);
      const grant = adapter.getActiveGrantId();
      if (!grant || adapter.isPaused()) {
        resolveExec({
          exitCode: null,
          signal: null,
          exitStatus: 'spawn_error',
          timedOut: false,
          stdout: '',
          stderr: `${NOCA_DISCONNECTED_PAUSED_CODE}: the NOCA target is paused; hand back for a fresh grant.`,
          backendPaused: true,
        });
        return;
      }
      let settled = false;
      const settle = (r: NocaTerminalExecResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        req.signal.removeEventListener('abort', onAbort);
        resolveExec(r);
      };
      const onAbort = () => settle({ exitCode: null, signal: null, exitStatus: 'aborted', timedOut: false, stdout: '', stderr: 'Aborted locally; any late NOCA response is discarded.' });
      req.signal.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(
        () => settle({ exitCode: null, signal: null, exitStatus: 'timed_out', timedOut: true, stdout: '', stderr: `No NOCA result within ${req.timeoutMs} ms; the remote outcome is unknown.` }),
        req.timeoutMs + 5_000,
      );
      adapter
        .dispatchAction({
          sessionId: req.sessionId,
          grantId: grant,
          controller: 'terminal',
          action: 'exec',
          // Never the env, the token or host paths.
          payload: { command: req.command, args: [...req.args], cwd: req.cwd, timeoutMs: req.timeoutMs },
        })
        .then((res) => {
          const parsed = parseExecResponse(res.response);
          settle(
            parsed ?? {
              exitCode: null,
              signal: null,
              exitStatus: 'spawn_error',
              timedOut: false,
              stdout: '',
              stderr: 'Malformed NOCA terminal result (expected { exitCode, signal?, exitStatus?, stdout?, stderr? }); outcome unknown.',
            },
          );
        })
        .catch((err: unknown) => {
          const code = err instanceof NocaAdapterError ? err.code : 'NOCA_ERROR';
          const message = err instanceof Error ? err.message : String(err);
          if (code === NOCA_STALE_RESPONSE_DISCARDED_CODE) {
            settle({ exitCode: null, signal: null, exitStatus: 'aborted', timedOut: false, stdout: '', stderr: message });
            return;
          }
          settle({ exitCode: null, signal: null, exitStatus: 'spawn_error', timedOut: false, stdout: '', stderr: message, ...(adapter.isPaused() ? { backendPaused: true } : {}) });
        });
    });

  return {
    endpointOrigin: base.origin,
    terminalExecutor,
    async remoteKill(sessionId) {
      const r = await adapterFor(sessionId).killSession(sessionId);
      if (r.remoteAcknowledged === true) return true;
      throw new Error(`NOCA kill acknowledgement ${String(r.remoteAcknowledged)}`);
    },
    onFreshGrant(sessionId) {
      const a = adapters.get(sessionId);
      if (a && a.isPaused()) a.resumeWithFreshGrant(freshGrant(), sessionId);
    },
  };
}
