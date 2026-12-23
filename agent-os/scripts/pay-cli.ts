// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Governed Autonomous x402 Payment CLI
 * (`agent-os pay <slug-or-url|pair|setup|status|recover|resume|budget|migrate-ledger>`).
 *
 * Security invariants (v5.0.0):
 *  - Connects to ONE authoritative Spend Control ledger: either the remote Lobby authority via
 *    scoped paired device credentials (`~/.agent-os/paired-devices/<profile>.json`, mode `0o600`),
 *    or the shared local SQLite WAL / locked-file ledger (`~/.agent-os/spend-control-orders.sqlite`).
 *  - `pair` reads the 5-minute single-use pairing code ONLY via private stdin prompt (explicitly
 *    rejecting `--code` CLI args so codes never hit shell history or process lists!).
 *  - `setup` verifies a real finalized dedicated Concordium account on-chain (rejecting owner/aliases
 *    and synthetic preview addresses; zero hardcoded funding suggestions!).
 *  - `--dry-run` executes full read-only preflight (live balance + live network fee + Spend Control
 *    evaluation) with zero holds or signatures.
 *  - Redacts raw private delivery/access tokens from stdout: saves verified artifacts directly to
 *    disk with mode `0o600` and outputs only `{ orderId, status, txHash, savedPath, sha256, width, height }`.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  AuthoritativeOrderEngine,
  ConcordiumAutonomousPayer,
  FizzlPayAdapter,
  PreDispatchOrderJournal,
  isFizzlOrForgeUrl,
  LocalSpendControlAuthority,
  RemoteSpendControlAuthority,
  areSameAccountOrAlias,
  createConcordiumLivePayerTransport,
  decimalToBaseUnits,
  evaluateSpendControlDecision,
  fetchConcordiumSimpleTransferCost,
  fetchConcordiumSpendableBalance,
  generatePairedDeviceKeyPair,
  migrateOrderEngineLedger,
  resolvePayCliRoute,
  signDeviceProofOfPossession,
  validatePngImageBytes,
  verifyConcordiumAccountAndKey,
  type ExecuteAutonomousPurchaseResult,
  type SpendControlAuthority,
} from '../../packages/concordium-commerce/src/index.js';

interface StoredPairedProfile {
  schema: 'agent-os-paired-device/v1';
  profileName: string;
  lobbyOrigin: string;
  deviceId: string;
  deviceToken: string;
  deviceKeyPath?: string;
  devicePublicKeyHex?: string;
  ownerDid: string;
  agentDid: string;
  budgetId: string;
  network: string;
  fundingSource: 'dedicated_payer' | 'hosted_balance';
  payerAddress: string;
  pairedAt: string;
}

function parseFlags(args: string[]): { positionals: string[]; flags: Record<string, string | boolean> } {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const next = args[i + 1];
        if (next && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(a);
    }
  }
  return { positionals, flags };
}

function promptPrivateInput(promptText: string): Promise<string> {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.once('line', (line) => {
        rl.close();
        resolve(line.trim());
      });
      return;
    }
    process.stderr.write(promptText);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (ch: string) => {
      if (ch === '\r' || ch === '\n' || ch === '\u0004') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        process.stderr.write('\n');
        resolve(value.trim());
      } else if (ch === '\u0003') {
        stdin.setRawMode(false);
        process.exit(130);
      } else if (ch === '\u007f' || ch === '\b') {
        value = value.slice(0, -1);
      } else {
        value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

function loadPairedProfile(flags: Record<string, string | boolean>): { profile: StoredPairedProfile; devicePrivateKeyHex?: string } | null {
  const explicitPath =
    (typeof flags['profile-path'] === 'string' && flags['profile-path']) ||
    (process.env.AGENT_OS_PAIRED_PROFILE_PATH || '').trim();
  const profileName =
    (typeof flags.profile === 'string' && flags.profile) ||
    (process.env.AGENT_OS_PAIRED_PROFILE || '').trim();
  const target =
    explicitPath || (profileName ? join(homedir(), '.agent-os', 'paired-devices', `${profileName}.json`) : '');
  if (!target || !existsSync(target)) return null;
  const parsed = JSON.parse(readFileSync(target, 'utf8')) as StoredPairedProfile;
  if (parsed?.schema === 'agent-os-paired-device/v1' && parsed.budgetId && parsed.deviceToken && parsed.lobbyOrigin) {
    const keyPath = parsed.deviceKeyPath || target.replace(/\.json$/i, '.key');
    const devicePrivateKeyHex = existsSync(keyPath) ? readFileSync(keyPath, 'utf8').trim() || undefined : undefined;
    return { profile: parsed, devicePrivateKeyHex };
  }
  return null;
}

async function persistPrivateDeliverableAndRedact(
  res: ExecuteAutonomousPurchaseResult,
  outPathFlag?: string,
): Promise<Record<string, unknown>> {
  if (res.status !== 'delivered') {
    return res as unknown as Record<string, unknown>;
  }
  let savedPath: string | undefined;
  let pngMeta: { width?: number; height?: number } | undefined;

  if (res.artifactUrl && res.privateAccessToken) {
    const artRes = await fetch(res.artifactUrl, {
      headers: { Authorization: `Bearer ${res.privateAccessToken}` },
    });
    if (artRes.ok) {
      const bytes = Buffer.from(await artRes.arrayBuffer());
      const contentType = res.order.delivery?.contentType || artRes.headers.get('content-type') || 'application/octet-stream';
      if (contentType === 'image/png') {
        const v = validatePngImageBytes(bytes);
        if (!v.valid) {
          throw new Error(`Downloaded private PNG failed decode validation: ${v.error}`);
        }
        pngMeta = { width: v.width, height: v.height };
      }
      const ext = contentType === 'image/png' ? 'png' : contentType.includes('svg') ? 'svg' : 'bin';
      const dest = outPathFlag || join(homedir(), '.agent-os', 'deliveries', `${res.order.orderId}.${ext}`);
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      writeFileSync(dest, bytes, { mode: 0o600 });
      try {
        chmodSync(dest, 0o600);
      } catch {
        // Windows fallback
      }
      savedPath = dest;
    }
  }

  // NEVER print privateAccessToken, privateRetrievalToken, or ?token= URLs to stdout!
  return {
    ok: true,
    status: 'delivered',
    orderId: res.order.orderId,
    budgetId: res.order.budgetId,
    txHash: res.txHash,
    fundingSource: res.order.fundingSource,
    savedPath,
    sha256: res.order.delivery?.artifactSha256,
    contentType: res.order.delivery?.contentType,
    byteLength: res.order.delivery?.byteLength,
    ...(pngMeta ? { dimensions: pngMeta } : {}),
    deliveryReceipt: res.deliveryReceipt,
  };
}

function printUsage(): void {
  console.log(`Agent OS Protocol — Governed Autonomous x402 Pay CLI (v5.0.0)

Usage:
  agent-os pay pair [--profile <name>] [--lobby <url>] [--label <label>]
  agent-os pay setup --network <ccd:mainnet|ccd:testnet> --payer <ccdAddr> --pubkey <hex> --owner <ownerCcdAddr> [--item-price-atomic <microCcd>]
  agent-os pay <slug-or-url> --chain <caip2> --asset <symbol> [--profile <name> | --budget <budgetId>] [options]
  agent-os pay status <orderId> [--profile <name>] [--json]
  agent-os pay fizzl-testnet quote | run --approve-1000-microccd | recover (isolated Testnet QA only)
  agent-os pay <forge-url> --adapter fizzl-pay --dry-run
  agent-os pay <status|resume|recover> <orderRef> --adapter fizzl-pay (read-only local receipt)
  agent-os pay resume <orderId> [--profile <name>] [--out <file>] [--json]
  agent-os pay recover <orderId> [--profile <name>] [--out <file>] [--json]
  agent-os pay budget <budgetId> [--profile <name>] [--json]
  agent-os pay migrate-ledger --source <path> --target <path> [--backup-dir <dir>] [--dry-run] [--overwrite] [--json]

Options:
  --profile <name>      Paired device profile name (stored in ~/.agent-os/paired-devices/<name>.json, mode 0600)
  --budget <id>         Authoritative Spend Control budgetId (or AGENT_OS_BUDGET_ID)
  --chain <caip2>       Exact CAIP-2 network (e.g. ccd:mainnet, ccd:testnet)
  --asset <symbol>      Exact payment asset (e.g. CCD, EURQ, USDC)
  --lobby <url>         Lobby/merchant origin (default: https://lobby.agent-os-protocol.com)
  --prompt <text>       Request brief for the specialist service agent
  --agent-name <name>   Agent name / subject input field
  --style <style>       Optional visual style (e.g. nordic, cyberpunk)
  --intent-id <id>      Optional durable purchase intent ID (reuse to recover the same intent; omit for fresh purchase)
  --out <path>          Output file path for delivered private artifact (default: ~/.agent-os/deliveries/<orderId>.png, mode 0600)
  --dry-run             Inspect live quote, live balance & network fee, and evaluate Spend Control without holding or spending
  --json                Output machine-readable JSON
`);
}

async function main(): Promise<void> {
  // Separate single-use QA wallet and ledger. Never route Fizzl Pay URLs into the Testnet demo.
  if (process.argv[2] === 'fizzl-testnet') {
    const { fizzlTestnet } = await import('./fizzl-testnet-cli.js');
    console.log(JSON.stringify(await fizzlTestnet(process.argv.slice(3))));
    return;
  }
  const { positionals, flags } = parseFlags(process.argv.slice(2));
  const sub = positionals[0];
  const asJson = Boolean(flags.json);
  const defaultLobby = (typeof flags.lobby === 'string' ? flags.lobby : process.env.AGENT_OS_LOBBY_URL || 'https://lobby.agent-os-protocol.com').replace(/\/+$/, '');

  if (!sub || sub === 'help' || flags.help) {
    printUsage();
    return;
  }

  // Pilot recovery is a local read. Never pass external orders to the native payer
  // or retry an uncertain leg while provider recovery semantics are unconfirmed.
  const history = ['status', 'resume', 'recover'].includes(sub);
  const service = history && typeof flags.service === 'string' ? flags.service : sub;
  const external = String(flags.adapter || '').toLowerCase() === 'fizzl-pay' || isFizzlOrForgeUrl(service);
  if (history && external) {
    const ref = positionals[1] || '';
    if (!/^ord_[0-9a-f]{16}$/.test(ref)) throw new Error('FIZZL_ORDER_REFERENCE_REQUIRED');
    const row = PreDispatchOrderJournal.fizzlPay().get(ref);
    if (!row) throw new Error('FIZZL_ORDER_NOT_FOUND: Check the original device. Do not resend.');
    console.log(JSON.stringify({ adapter: 'fizzl-pay', orderRef: ref, readOnly: true,
      paymentStatus: row.paymentStatus, deliveryStatus: row.deliveryStatus,
      recoveryStatus: row.recoveryStatus, supportReference: row.supportReference,
      leg1TxHash: row.localTxHash, leg2TxHash: row.leg2TxHash, resubmitted: false,
      next: 'Keep the original reference. Live partner recovery requires the confirmed provider schema.' }, null, 2));
    return;
  }
  if (external && !flags['dry-run']) {
    throw new Error('FIZZL_PILOT_QUOTE_ONLY: Live partner settlement is unavailable. Use --dry-run.');
  }

  if (sub === 'migrate-ledger') {
    const sourcePath = typeof flags.source === 'string' ? flags.source : positionals[1] || '';
    const targetPath = typeof flags.target === 'string' ? flags.target : positionals[2] || '';
    if (!sourcePath || !targetPath) {
      console.error('Error: migrate-ledger requires --source <path> --target <path>.');
      process.exit(1);
    }
    const report = migrateOrderEngineLedger({
      sourcePath,
      targetPath,
      backupDir: typeof flags['backup-dir'] === 'string' ? flags['backup-dir'] : undefined,
      dryRun: Boolean(flags['dry-run']),
      overwriteTarget: Boolean(flags.overwrite),
    });
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  // 1. Single-Use 5-Minute Device Pairing (`agent-os pay pair`) — private stdin ONLY, never CLI args!
  if (sub === 'pair') {
    if (flags.code !== undefined) {
      console.error('Error: Refusing --code CLI flag so single-use pairing codes never enter shell history or process lists. Enter the code at the private stdin prompt.');
      process.exit(1);
    }
    const profileName = (typeof flags.profile === 'string' && flags.profile.trim()) || 'default';
    const label = (typeof flags.label === 'string' && flags.label.trim()) || `Agent OS CLI (${profileName})`;
    const code = await promptPrivateInput('Enter 5-minute single-use pairing code from /launch/ (AOSP-...): ');
    if (!code) {
      console.error('Error: Pairing code is required.');
      process.exit(1);
    }
    const deviceKp = generatePairedDeviceKeyPair();
    const devicePublicKeyHex = deviceKp.publicKeyHex;

    const claimRes = await fetch(`${defaultLobby}/api/v1/spend-control/pair/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, devicePublicKeyHex, label }),
    });
    const claimJson = (await claimRes.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: string;
      deviceToken?: string;
      device?: {
        deviceId: string;
        ownerDid: string;
        agentDid: string;
        budgetId: string;
        network: string;
        fundingSource: 'dedicated_payer' | 'hosted_balance';
        payerAddress: string;
        pairedAt: string;
      };
    };
    if (!claimRes.ok || !claimJson.ok || !claimJson.device || !claimJson.deviceToken) {
      console.error(`Error: Pairing failed — ${claimJson.error || `HTTP ${claimRes.status}`}`);
      process.exit(1);
    }

    const profilePath = join(homedir(), '.agent-os', 'paired-devices', `${profileName}.json`);
    const deviceKeyPath = join(homedir(), '.agent-os', 'paired-devices', `${profileName}.key`);
    mkdirSync(dirname(profilePath), { recursive: true, mode: 0o700 });
    // Persist the device Ed25519 private key in mode 0o600 so EVERY request proves cryptographic possession!
    writeFileSync(deviceKeyPath, deviceKp.privateKeyHex + '\n', { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(deviceKeyPath, 0o600);
    } catch {
      // Windows fallback
    }
    const stored: StoredPairedProfile = {
      schema: 'agent-os-paired-device/v1',
      profileName,
      lobbyOrigin: defaultLobby,
      deviceId: claimJson.device.deviceId,
      deviceToken: claimJson.deviceToken,
      deviceKeyPath,
      devicePublicKeyHex,
      ownerDid: claimJson.device.ownerDid,
      agentDid: claimJson.device.agentDid,
      budgetId: claimJson.device.budgetId,
      network: claimJson.device.network,
      fundingSource: claimJson.device.fundingSource,
      payerAddress: claimJson.device.payerAddress,
      pairedAt: claimJson.device.pairedAt,
    };
    writeFileSync(profilePath, JSON.stringify(stored, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(profilePath, 0o600);
    } catch {
      // Windows fallback
    }

    // Copyable MCP config contains ONLY the profile reference — ZERO keys, ZERO tokens!
    const safeMcpSnippet = {
      mcpServers: {
        'agent-os-commerce': {
          command: 'npx',
          args: ['-y', '@agent-os-protocol/cli', 'commerce', 'mcp'],
          env: {
            AGENT_OS_PAIRED_PROFILE: profileName,
          },
        },
      },
    };
    console.log(
      JSON.stringify(
        {
          ok: true,
          profileName,
          profilePath,
          deviceId: stored.deviceId,
          budgetId: stored.budgetId,
          network: stored.network,
          fundingSource: stored.fundingSource,
          payerAddress: stored.payerAddress,
          mcpConfigSnippet: safeMcpSnippet,
          note: 'Paired credential saved with mode 0600. Copy mcpConfigSnippet into Claude Desktop or Codex (contains zero secrets).',
        },
        null,
        2,
      ),
    );
    return;
  }

  // 2. Verified Dedicated Concordium Account Setup (`agent-os pay setup`) — zero preview addresses, zero funding suggestions!
  if (sub === 'setup') {
    const network = typeof flags.network === 'string' ? flags.network : 'ccd:mainnet';
    const payerAddr = typeof flags.payer === 'string' ? flags.payer.trim() : '';
    const pubKeyHex = typeof flags.pubkey === 'string' ? flags.pubkey.trim() : '';
    const ownerAddr = typeof flags.owner === 'string' ? flags.owner.trim() : '';
    const itemPriceAtomic = typeof flags['item-price-atomic'] === 'string' && /^\d+$/.test(flags['item-price-atomic'])
      ? BigInt(flags['item-price-atomic'])
      : null;

    if (!payerAddr || !pubKeyHex || !ownerAddr) {
      console.error('Error: setup requires --network <ccd:mainnet|ccd:testnet> --payer <ccdAddr> --pubkey <64-hex> --owner <ownerCcdAddr>.');
      process.exit(1);
    }
    if (areSameAccountOrAlias(network, ownerAddr, payerAddr)) {
      console.error('Error: Dedicated payer account MUST differ from owner account and all of its 29-byte Concordium aliases.');
      process.exit(1);
    }
    const [keyCheck, bal, fee] = await Promise.all([
      verifyConcordiumAccountAndKey(network, payerAddr, pubKeyHex),
      fetchConcordiumSpendableBalance(network, payerAddr),
      fetchConcordiumSimpleTransferCost(network),
    ]);
    if (!keyCheck.verified || !keyCheck.singleKeySufficient) {
      console.log(JSON.stringify({ ok: false, keyCheck }, null, 2));
      process.exit(1);
    }
    const requiredTotal = itemPriceAtomic !== null ? itemPriceAtomic + fee.costAtomic : null;
    const shortfall =
      requiredTotal !== null
        ? requiredTotal > bal.spendableAtDisposalAtomic
          ? requiredTotal - bal.spendableAtDisposalAtomic
          : 0n
        : null;

    console.log(
      JSON.stringify(
        {
          ok: true,
          verifiedOnChain: true,
          network: bal.network,
          payerAddress: bal.address,
          accountThreshold: keyCheck.accountThreshold,
          credentialThreshold: keyCheck.credentialThreshold,
          matchedCredentialIndex: keyCheck.matchedCredentialIndex,
          matchedKeyIndex: keyCheck.matchedKeyIndex,
          spendableAtDisposalAtomic: bal.spendableAtDisposalAtomic.toString(),
          liveSimpleTransferFeeAtomic: fee.costAtomic.toString(),
          feeQuotedAt: fee.queriedAt,
          ...(itemPriceAtomic !== null
            ? {
                itemPriceAtomic: itemPriceAtomic.toString(),
                requiredTotalAtomic: requiredTotal!.toString(),
                shortfallAtomic: shortfall!.toString(),
              }
            : {}),
        },
        null,
        2,
      ),
    );
    return;
  }

  const loadedPaired = loadPairedProfile(flags);
  const pairedProfile = loadedPaired?.profile ?? null;
  const devicePrivateKeyHex = loadedPaired?.devicePrivateKeyHex;
  const persistPath =
    (typeof flags['state-file'] === 'string' && flags['state-file']) ||
    process.env.AGENT_OS_ORDER_ENGINE_PATH ||
    join(homedir(), '.agent-os', 'spend-control-orders.sqlite');

  let localEngine: AuthoritativeOrderEngine | undefined;
  let remoteAuthority: RemoteSpendControlAuthority | undefined;
  let authority: SpendControlAuthority;
  if (pairedProfile) {
    remoteAuthority = new RemoteSpendControlAuthority({
      lobbyOrigin: pairedProfile.lobbyOrigin,
      bearerToken: pairedProfile.deviceToken,
      devicePrivateKeyHex,
    });
    authority = remoteAuthority;
  } else {
    localEngine = new AuthoritativeOrderEngine({ persistPath });
    authority = new LocalSpendControlAuthority(localEngine);
  }

  try {
    if (sub === 'budget') {
      const budgetId =
        positionals[1] ||
        (typeof flags.budget === 'string' ? flags.budget : pairedProfile?.budgetId || process.env.AGENT_OS_BUDGET_ID || '');
      if (!budgetId) {
        console.error('Error: budgetId is required (`agent-os pay budget <budgetId>`).');
        process.exit(1);
      }
      const summary = await authority.getBudgetSummary(budgetId);
      if (!summary) {
        const msg = { ok: false, code: 'ORDER_BUDGET_NOT_REGISTERED', budgetId };
        console.log(asJson ? JSON.stringify(msg, null, 2) : `Budget "${budgetId}" is not registered.`);
        process.exit(1);
      }
      console.log(JSON.stringify({ ok: true, ...summary }, null, 2));
      return;
    }

    if (sub === 'status') {
      const orderId = positionals[1] || '';
      if (!orderId) {
        console.error('Error: orderId is required (`agent-os pay status <orderId>`).');
        process.exit(1);
      }
      const order = await authority.getOrderStatus(orderId);
      if (!order) {
        console.log(JSON.stringify({ ok: false, code: 'ORDER_NOT_FOUND', orderId }, null, 2));
        process.exit(1);
      }
      console.log(JSON.stringify({ ok: true, order }, null, 2));
      return;
    }

    const lobbyOrigin = (pairedProfile?.lobbyOrigin || defaultLobby).replace(/\/+$/, '');
    const payerKey = (process.env.AGENT_OS_DEDICATED_PAYER_KEY_HEX || '').trim();
    const outPathFlag = typeof flags.out === 'string' ? flags.out : undefined;

    if (sub === 'resume') {
      const orderId = positionals[1] || '';
      if (!orderId) {
        console.error('Error: resume requires <orderId>.');
        process.exit(1);
      }
      const order = await authority.getOrderStatus(orderId);
      if (!order) {
        console.log(JSON.stringify({ ok: false, code: 'ORDER_NOT_FOUND', orderId }, null, 2));
        process.exit(1);
      }
      if (order.fundingSource === 'hosted_balance') {
        if (!remoteAuthority) {
          console.error('Error: Resuming a hosted_balance order requires a paired remote profile (`agent-os pay pair`).');
          process.exit(1);
        }
        const hostedRes = await remoteAuthority.executeHostedOrder({
          budgetId: order.budgetId,
          serviceSlug: order.quote.serviceSlug,
          prompt: typeof flags.prompt === 'string' ? flags.prompt : '',
          intentId: order.intentId,
        });
        console.log(JSON.stringify({ ok: Boolean(hostedRes.data?.ok), fundingSource: 'hosted_balance', customerKeyUsed: false, ...hostedRes.data }, null, 2));
        process.exit(hostedRes.data?.ok ? 0 : 1);
      }
      if (!payerKey) {
        console.error('Error: Dedicated payer key (AGENT_OS_DEDICATED_PAYER_KEY_HEX or local vault) is required to execute a dedicated_payer order.');
        process.exit(1);
      }
      const service = typeof flags.service === 'string' ? flags.service : '';
      const adapterFlag = typeof flags.adapter === 'string' ? flags.adapter : undefined;
      const invokeUrl = service
        ? resolvePayCliRoute({ serviceSlugOrUrl: service, lobbyOrigin, adapterFlag }).invokeEndpoint
        : order.executionContext?.invokeUrl;
      const paymentId = (typeof flags['payment-id'] === 'string' ? flags['payment-id'] : '') || order.executionContext?.paymentId;
      const amountDisplay = (typeof flags.amount === 'string' ? flags.amount : '') || order.executionContext?.amountDisplay;
      if (!invokeUrl || !paymentId || !amountDisplay) {
        console.error('Error: order has no stored executionContext; pass --service, --payment-id, and --amount.');
        process.exit(1);
      }
      const transport = createConcordiumLivePayerTransport({ payerPrivateKeyHex: payerKey });
      const payer = new ConcordiumAutonomousPayer({ authority, transport, defaultLobbyOrigin: lobbyOrigin });
      const res = await payer.executeReservedOrder({
        order,
        invokeUrl,
        paymentId,
        amountDisplay,
        input: order.executionContext?.input ?? {
          agentName: typeof flags['agent-name'] === 'string' ? flags['agent-name'] : 'Agent OS CLI',
          prompt: typeof flags.prompt === 'string' ? flags.prompt : '',
          style: typeof flags.style === 'string' ? flags.style : 'nordic',
        },
      });
      console.log(JSON.stringify(await persistPrivateDeliverableAndRedact(res, outPathFlag), null, 2));
      process.exit(res.ok ? 0 : 1);
    }

    if (sub === 'recover') {
      const orderId = positionals[1] || '';
      if (!orderId) {
        console.error('Error: recover requires <orderId>.');
        process.exit(1);
      }
      const order = await authority.getOrderStatus(orderId);
      const service = typeof flags.service === 'string' ? flags.service : '';
      const adapterFlag = typeof flags.adapter === 'string' ? flags.adapter : undefined;
      const invokeUrl = service
        ? resolvePayCliRoute({ serviceSlugOrUrl: service, lobbyOrigin, adapterFlag }).invokeEndpoint
        : order?.executionContext?.invokeUrl;
      const paymentId = (typeof flags['payment-id'] === 'string' ? flags['payment-id'] : '') || order?.executionContext?.paymentId;
      const amountDisplay = (typeof flags.amount === 'string' ? flags.amount : '') || order?.executionContext?.amountDisplay;
      const transport = createConcordiumLivePayerTransport({ payerPrivateKeyHex: payerKey || '0'.repeat(64) });
      const payer = new ConcordiumAutonomousPayer({ authority, transport, defaultLobbyOrigin: lobbyOrigin });
      const res = await payer.recoverOrder({
        orderId,
        invokeUrl,
        paymentId,
        amountDisplay,
        input:
          order?.executionContext?.input ??
          (flags.prompt
            ? {
                agentName: typeof flags['agent-name'] === 'string' ? flags['agent-name'] : 'Agent OS CLI',
                prompt: typeof flags.prompt === 'string' ? flags.prompt : '',
                style: typeof flags.style === 'string' ? flags.style : 'nordic',
              }
            : undefined),
      });
      console.log(JSON.stringify(await persistPrivateDeliverableAndRedact(res, outPathFlag), null, 2));
      process.exit(res.ok ? 0 : 1);
    }

    // Main flow: `agent-os pay <slug-or-url>`
    const budgetId =
      (typeof flags.budget === 'string' ? flags.budget : '') ||
      pairedProfile?.budgetId ||
      process.env.AGENT_OS_BUDGET_ID ||
      '';
    const chain = (typeof flags.chain === 'string' ? flags.chain : '') || pairedProfile?.network || '';
    const asset = typeof flags.asset === 'string' ? flags.asset : '';

    if (flags['dry-run']) {
      const adapterFlag = typeof flags.adapter === 'string' ? flags.adapter : undefined;
      const resolvedRoute = resolvePayCliRoute({
        serviceSlugOrUrl: sub,
        lobbyOrigin,
        adapterFlag,
        targetMethod: typeof flags.method === 'string' && flags.method.toUpperCase() === 'GET' ? 'GET' : 'POST',
      });
      if (resolvedRoute.mode === 'fizzl-pay-adapter') {
        const fizzlAdapter = new FizzlPayAdapter({
          fetchImpl: (url, init) => fetch(url, { ...init, redirect: 'error' }),
        });
        const quote = await fizzlAdapter.requestQuote({
          targetUrl: resolvedRoute.targetUrl!,
          method: resolvedRoute.targetMethod ?? 'POST',
          requestBody: typeof flags.prompt === 'string' ? { prompt: flags.prompt } : {},
        });
        console.log(
          JSON.stringify(
            {
              ok: true,
              dryRun: true,
              adapter: 'fizzl-pay',
              endpoint: resolvedRoute.quoteEndpoint,
              targetUrl: resolvedRoute.targetUrl,
              method: resolvedRoute.targetMethod,
              quote,
            },
            null,
            2,
          ),
        );
        return;
      }
      const quoteUrl = resolvedRoute.quoteEndpoint;
      const res = await fetch(quoteUrl, { headers: { Accept: 'application/json' } });
      const quote = (await res.json().catch(() => ({}))) as {
        paymentId?: string;
        expiresAt?: string;
        service?: { slug?: string; publisherDid?: string; agentDid?: string; backendReady?: boolean };
        accepts?: Array<{ network: string; asset: string; amountDisplay: string; payTo: string; decimals?: number }>;
      };
      const budget = budgetId ? await authority.getBudgetSummary(budgetId) : null;
      let policyPreview: Record<string, unknown> | null = null;
      if (budget && chain && asset && Array.isArray(quote.accepts)) {
        const matched = quote.accepts.find(
          (r) => r.network.toLowerCase() === chain.toLowerCase() && r.asset.toUpperCase() === asset.toUpperCase(),
        );
        if (matched) {
          const dec = matched.decimals ?? budget.budget.policy.asset.decimals;
          const purchaseAtomic = decimalToBaseUnits(matched.amountDisplay, dec).toString();
          const origin = new URL(quoteUrl).origin;

          // Read live balance & live network fee for honest read-only preflight (zero holds/signatures!)
          let availAsset: bigint | null = null;
          let availFee: bigint | null = null;
          let estFeeAtomic = '0';
          if (budget.budget.policy.network.startsWith('ccd:')) {
            try {
              const [bal, fee] = await Promise.all([
                fetchConcordiumSpendableBalance(budget.budget.policy.network, budget.budget.policy.payerAddress),
                fetchConcordiumSimpleTransferCost(budget.budget.policy.network),
              ]);
              estFeeAtomic = fee.costAtomic.toString();
              if (budget.budget.policy.asset.assetId === 'CCD') availAsset = bal.spendableAtDisposalAtomic;
              if (budget.budget.policy.feeAsset.assetId === 'CCD') availFee = bal.spendableAtDisposalAtomic;
            } catch {
              // Fail closed cleanly via null available balances
            }
          }

          const evalOutcome = evaluateSpendControlDecision({
            policy: budget.budget.policy,
            policyFrozen: budget.budget.frozen,
            policyRevoked: budget.budget.revoked,
            quote: {
              orderId: 'dry_run_preview',
              network: matched.network,
              assetId: matched.asset.toUpperCase() === 'CCD' ? 'CCD' : matched.asset,
              purchaseAtomic,
              feeAssetId: budget.budget.policy.feeAsset.assetId,
              buyerFeeAtomic: estFeeAtomic,
              sellerDid: quote.service?.publisherDid || quote.service?.agentDid || `did:web:${new URL(origin).hostname}`,
              sellerOrigin: origin,
              serviceSlug: quote.service?.slug || sub,
              payeeAddress: matched.payTo,
              operation: 'x402-pay',
              quoteExpiresAt: quote.expiresAt || new Date(Date.now() + 300_000).toISOString(),
            },
            usage: {
              dailyWindowKey: budget.budget.dailyWindowKey,
              dailyCommittedAtomic: BigInt(budget.budget.dailyCommittedAtomic),
              openHoldPurchaseAtomic: BigInt(budget.openHolds.purchaseAtomic),
              totalCommittedAtomic: BigInt(budget.budget.totalCommittedAtomic),
              distinctOrderCount: budget.budget.distinctCommittedOrders + budget.openHolds.orderCount,
              dailyCommittedAndHeldUsdMicros: BigInt(budget.budget.dailyCommittedUsdMicros) + BigInt(budget.openHolds.usdMicros),
              payerAvailableAssetAtomic: availAsset,
              payerAvailableFeeAtomic: availFee,
            },
          });
          policyPreview = {
            decision: evalOutcome.decision,
            code: 'code' in evalOutcome ? evalOutcome.code : undefined,
            reason: evalOutcome.reason,
            purchaseAtomic,
            liveEstimatedFeeAtomic: estFeeAtomic,
            liveAvailableAssetAtomic: availAsset?.toString() ?? null,
            liveAvailableFeeAtomic: availFee?.toString() ?? null,
            network: matched.network,
            asset: matched.asset,
            note: 'Read-only dry-run preflight — zero holds created and zero funds spent.',
          };
        }
      }
      console.log(JSON.stringify({ ok: res.ok, dryRun: true, quoteUrl, quote, budgetLoaded: Boolean(budget), policyPreview }, null, 2));
      return;
    }

    if (!budgetId || !chain || !asset) {
      console.error('Error: Live purchase requires --budget <id> (or --profile <name>) --chain <caip2> --asset <symbol> (or use --dry-run).');
      process.exit(1);
    }

    // Hosted Mainnet Balance route: execute directly on the remote authority with ZERO dedicated customer payer key!
    const liveBudget = await authority.getBudgetSummary(budgetId);
    const activeFundingSource =
      liveBudget?.budget.policy.fundingSource ?? pairedProfile?.fundingSource ?? 'dedicated_payer';
    if (activeFundingSource === 'hosted_balance') {
      if (!remoteAuthority) {
        console.error('Error: Hosted Mainnet Balance purchases require a paired remote profile (`agent-os pay pair`).');
        process.exit(1);
      }
      const hostedRes = await remoteAuthority.executeHostedOrder({
        budgetId,
        serviceSlug: sub,
        prompt: typeof flags.prompt === 'string' ? flags.prompt : '',
        agentName: typeof flags['agent-name'] === 'string' ? flags['agent-name'] : 'Agent OS CLI',
        style: typeof flags.style === 'string' ? flags.style : 'Nordic Geometric Crest',
        intentId: typeof flags['intent-id'] === 'string' ? flags['intent-id'] : undefined,
      });
      const task = hostedRes.data?.task;
      let savedPath: string | undefined;
      let pngMeta: { width?: number; height?: number } | undefined;
      if (task?.status === 'delivered' && hostedRes.data?.artifactEndpoint && pairedProfile && devicePrivateKeyHex) {
        const artPath = String(hostedRes.data.artifactEndpoint);
        const pop = signDeviceProofOfPossession({
          method: 'GET',
          path: artPath,
          rawBody: '',
          devicePrivateKeyHex,
        });
        const artRes = await fetch(`${pairedProfile.lobbyOrigin}${artPath}`, {
          headers: {
            Authorization: `Bearer ${pairedProfile.deviceToken}`,
            'x-agentos-device-timestamp': String(pop.timestampSec),
            'x-agentos-device-nonce': pop.nonce,
            'x-agentos-device-signature': pop.signatureHex,
          },
        });
        if (artRes.ok) {
          const bytes = Buffer.from(await artRes.arrayBuffer());
          const ct = artRes.headers.get('content-type') || '';
          if (ct.includes('image/png')) {
            const v = validatePngImageBytes(bytes);
            if (!v.valid) throw new Error(`Delivered PNG failed validation: ${v.error || 'corrupt PNG'}`);
            pngMeta = { width: v.width, height: v.height };
          }
          const dest = outPathFlag || join(homedir(), '.agent-os', 'deliverables', `${task.orderId || task.taskId}.${ct.includes('png') ? 'png' : 'bin'}`);
          mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
          writeFileSync(dest, bytes, { mode: 0o600 });
          savedPath = dest;
        }
      }
      console.log(
        JSON.stringify(
          {
            ok: Boolean(hostedRes.data?.ok),
            fundingSource: 'hosted_balance',
            customerKeyUsed: false,
            taskId: task?.taskId,
            orderId: task?.orderId,
            status: task?.status,
            settlementRoute: task?.settlementRoute,
            txHash: task?.payoutTxHash,
            internalPaymentId: task?.internalPaymentId,
            actualChargeAtomic: task?.actualChargeAtomic,
            actualFeeAtomic: task?.actualFeeAtomic,
            savedPath,
            ...(pngMeta ?? {}),
            error: hostedRes.data?.error,
          },
          null,
          2,
        ),
      );
      process.exit(hostedRes.data?.ok ? 0 : 1);
    }

    if (!payerKey) {
      console.error('Error: Dedicated payer signing key is required for dedicated_payer budgets (use local vault or AGENT_OS_DEDICATED_PAYER_KEY_HEX).');
      process.exit(1);
    }

    const transport = createConcordiumLivePayerTransport({ payerPrivateKeyHex: payerKey });
    const payer = new ConcordiumAutonomousPayer({
      authority,
      transport,
      defaultLobbyOrigin: lobbyOrigin,
    });
    const result = await payer.executePurchase({
      budgetId,
      serviceSlugOrUrl: sub,
      lobbyOrigin,
      selectedNetwork: chain,
      selectedAsset: asset,
      intentId: typeof flags['intent-id'] === 'string' ? flags['intent-id'] : undefined,
      idempotencyKey: typeof flags.idempotency === 'string' ? flags.idempotency : undefined,
      connectorId: pairedProfile ? `paired:${pairedProfile.deviceId}` : 'agent-os-pay-cli',
      input: {
        agentName: typeof flags['agent-name'] === 'string' ? flags['agent-name'] : 'Agent OS CLI',
        prompt: typeof flags.prompt === 'string' ? flags.prompt : '',
        style: typeof flags.style === 'string' ? flags.style : 'nordic',
      },
    });
    console.log(JSON.stringify(await persistPrivateDeliverableAndRedact(result, outPathFlag), null, 2));
    process.exit(result.ok ? 0 : 1);
  } finally {
    localEngine?.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
