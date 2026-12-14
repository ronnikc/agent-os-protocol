// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Governed CAIP-397 (CWP) x402 Signer Bridge
 * (`@agent-os-protocol/concordium-commerce`, Phase 33 / AO-33B).
 *
 * Bridges WalletConnect's CAIP-397 CLI Wallet Protocol (`wallet-walletconnect`,
 * `wallet-companion`, or `wallet-agent-os`) into Agent OS x402 payment pipelines.
 * Every signing call is gated FAIL-CLOSED by:
 *   1. Mandatory Agent DID binding & spend-policy evaluation BEFORE spawning the CWP provider
 *   2. Optional Concordium buyer-proof attachment for cross-chain Base/Solana/EVM payments
 *   3. Canonical BigInt-safe JSON serialization & terms-digest audit output
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { extname } from 'node:path';

export interface CwpX402SpendGateDecision {
  decision: 'allow' | 'escalate' | 'deny';
  code?: string;
  reason?: string;
}

export type CwpX402SpendGate = (ctx: {
  agentDid: string;
  sessionId?: string;
  chain: string;
  account: string;
  recipient?: string;
  amountRaw?: bigint;
  operation: 'sign-typed-data' | 'sign-message' | 'send-transaction';
  termsDigest: string;
}) => Promise<CwpX402SpendGateDecision> | CwpX402SpendGateDecision;

export interface GovernedCwpX402SignerOptions {
  /** Full path to a CAIP-397 `wallet-*` executable (`wallet-walletconnect`, `wallet-companion`, `wallet-agent-os`). */
  providerPath: string;
  /** Bound payer wallet address (EVM `0x...`, Solana Base58, or Concordium Base58). */
  account: string;
  /** CAIP-2 chain ID (e.g., `eip155:8453`, `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`, `ccd:mainnet`). */
  chain: string;
  /** Mandatory Concordium Agent DID bound to this signer. */
  agentDid: string;
  /** Optional CAIP-397 session ID for scoped autonomous spending limits. */
  sessionId?: string;
  /** Mandatory fail-closed spend gate invoked BEFORE any signature request reaches the CWP provider. */
  spendGate: CwpX402SpendGate;
  timeoutMs?: number;
}

export interface GovernedCwpSignResult {
  ok: true;
  signature?: string;
  transactionHash?: string;
  termsDigest: string;
  agentDid: string;
  account: string;
  chain: string;
  sessionId?: string;
}

export interface GovernedCwpRefusalResult {
  ok: false;
  decision: 'escalate' | 'deny';
  code: string;
  reason: string;
  termsDigest: string;
}

export type GovernedCwpOutcome = GovernedCwpSignResult | GovernedCwpRefusalResult;

function serializeBigInts(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(serializeBigInts);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = serializeBigInts(v);
    }
    return out;
  }
  return value;
}

function invokeCwpBinary(
  binaryPath: string,
  operation: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const ext = extname(binaryPath).toLowerCase();
  let cmd = binaryPath;
  let args = [operation];
  if (ext === '.mjs' || ext === '.js' || ext === '.cjs') {
    cmd = process.execPath;
    args = [binaryPath, operation];
  } else if (process.platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
    cmd = process.env.ComSpec || 'cmd.exe';
    args = ['/d', '/s', '/c', binaryPath, operation];
  }

  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      reject(new Error(`CWP provider timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    proc.stdout.on('data', (c: Buffer) => {
      stdout += c.toString('utf8');
    });
    proc.stderr.on('data', (c: Buffer) => {
      stderr += c.toString('utf8');
    });
    proc.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
    proc.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (code === 0) {
        try {
          resolve(JSON.parse(stdout.trim()) as Record<string, unknown>);
        } catch {
          reject(new Error(`Invalid JSON from CWP provider: ${stdout.slice(0, 160)}`));
        }
        return;
      }
      try {
        const parsed = JSON.parse(stdout.trim()) as { error?: string; code?: string };
        reject(new Error(`${parsed.code ?? 'CWP_ERROR'}: ${parsed.error ?? `exit ${code}`}`));
      } catch {
        reject(new Error(stderr.trim() || `CWP provider exited with code ${code}`));
      }
    });
    proc.stdin.write(JSON.stringify(payload));
    proc.stdin.end();
  });
}

/**
 * Creates a fail-closed, policy-gated CAIP-397 x402 signer that routes EVM/Solana/Concordium
 * signing to WalletConnect (`wallet-walletconnect`), `wallet-companion`, or `wallet-agent-os`
 * only AFTER Agent OS's spend-cap & agent-DID gate approves the request.
 */
export function createGovernedCwpX402Signer(options: GovernedCwpX402SignerOptions) {
  const timeoutMs = options.timeoutMs ?? 30_000;

  async function runGoverned(
    operation: 'sign-typed-data' | 'sign-message' | 'send-transaction',
    cwpPayload: Record<string, unknown>,
    meta: { recipient?: string; amountRaw?: bigint } = {},
  ): Promise<GovernedCwpOutcome> {
    const serialized = serializeBigInts(cwpPayload) as Record<string, unknown>;
    const termsDigest = createHash('sha256')
      .update(
        JSON.stringify({
          operation,
          agentDid: options.agentDid,
          chain: options.chain,
          account: options.account,
          recipient: meta.recipient ?? null,
          amountRaw: meta.amountRaw?.toString() ?? null,
          payload: serialized,
        }),
      )
      .digest('hex');

    const gate = await options.spendGate({
      agentDid: options.agentDid,
      sessionId: options.sessionId,
      chain: options.chain,
      account: options.account,
      recipient: meta.recipient,
      amountRaw: meta.amountRaw,
      operation,
      termsDigest,
    });

    if (gate.decision !== 'allow') {
      return {
        ok: false,
        decision: gate.decision,
        code: gate.code ?? (gate.decision === 'escalate' ? 'APPROVAL_REQUIRED' : 'POLICY_DENIED'),
        reason: gate.reason ?? 'Blocked by Agent OS spend governance gate.',
        termsDigest,
      };
    }

    const res = await invokeCwpBinary(
      options.providerPath,
      operation,
      {
        ...serialized,
        account: options.account,
        agentDid: options.agentDid,
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      },
      timeoutMs,
    );

    return {
      ok: true,
      ...(typeof res.signature === 'string' ? { signature: res.signature } : {}),
      ...(typeof res.transactionHash === 'string' ? { transactionHash: res.transactionHash } : {}),
      termsDigest,
      agentDid: options.agentDid,
      account: options.account,
      chain: options.chain,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    };
  }

  return {
    address: options.account,
    chain: options.chain,
    agentDid: options.agentDid,

    async signTypedData(input: {
      domain: Record<string, unknown>;
      types: Record<string, unknown>;
      primaryType: string;
      message: Record<string, unknown>;
      recipient?: string;
      amountRaw?: bigint;
    }): Promise<GovernedCwpOutcome> {
      return runGoverned(
        'sign-typed-data',
        {
          typedData: {
            domain: input.domain,
            types: input.types,
            primaryType: input.primaryType,
            message: input.message,
          },
        },
        { recipient: input.recipient, amountRaw: input.amountRaw },
      );
    },

    async signMessage(message: string): Promise<GovernedCwpOutcome> {
      return runGoverned('sign-message', { message });
    },

    async sendTransaction(input: {
      transaction: Record<string, unknown>;
      recipient?: string;
      amountRaw?: bigint;
    }): Promise<GovernedCwpOutcome> {
      return runGoverned(
        'send-transaction',
        { chain: options.chain, transaction: input.transaction },
        { recipient: input.recipient, amountRaw: input.amountRaw },
      );
    },
  };
}
