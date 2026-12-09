// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Self-hosted Concordium x402 facilitator CLI (`agent-os facilitator`).
 *
 * Allows any developer or fork of Agent OS Protocol to run their own
 * sponsored CCD + Protocol-Level Token (PLT) x402 facilitator with daily
 * quotas, seller allow-lists, energy/payload caps, and pre-sponsor PLT checks.
 *
 * Configuration can be passed via `--config <json-file>` and/or environment
 * variables:
 *   CCD_FACILITATOR_NETWORK          mainnet | testnet (default: testnet)
 *   CCD_FACILITATOR_ADDRESS          Sponsor Concordium base58 address
 *   CCD_FACILITATOR_PRIVATE_KEY      Hex-encoded 32-byte sponsor signing key (or pipe via stdin)
 *   CCD_FACILITATOR_ASSETS           Comma-separated assets (default: CCD; e.g. CCD,EURR,USDR)
 *   CCD_FACILITATOR_ALLOWED_SELLERS  Optional comma-separated payTo allow-list
 *   CCD_FACILITATOR_DAILY_LIMIT      Global UTC daily cap (default: 50)
 *   CCD_FACILITATOR_SELLER_LIMIT     Per-seller UTC daily cap (default: 10)
 *   CCD_FACILITATOR_TOKEN            Optional bearer token for POST /verify and /settle
 *   CCD_FACILITATOR_STATE_FILE       Optional JSON state file for quota persistence
 *   CCD_FACILITATOR_HOST             Bind host (default: 127.0.0.1)
 *   CCD_FACILITATOR_PORT             Bind port (default: 4739)
 */

import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import {
  AccountAddress,
  BlockItemStatus,
  TransactionHash,
  buildAccountSigner,
  signMessage,
  verifyMessageSignature,
  type BlockItemSummary,
} from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import { credentials } from '@grpc/grpc-js';
import {
  CONCORDIUM_MAINNET_CAIP2,
  CONCORDIUM_TESTNET_CAIP2,
  getConcordiumGrpcUrl,
  parseGrpcUrl,
  toConcordiumFacilitatorSigner,
} from '@x402/concordium';
import { ExactConcordiumScheme } from '@x402/concordium/exact/facilitator';
import {
  createCounterpartyPolicyHook,
  createFacilitatorHttpHandler,
  createSelfHostedFacilitator,
  inspectSellerIdentity,
  type ConcordiumCaip2Network,
  type SellerPolicyMode,
} from '@agent-os-protocol/concordium-commerce';

interface FacilitatorFileConfig {
  network?: 'mainnet' | 'testnet' | ConcordiumCaip2Network;
  sponsorAddress?: string;
  allowedAssets?: string[];
  allowedSellers?: string[];
  dailyLimit?: number;
  perSellerDailyLimit?: number;
  maxExpiryOffsetSeconds?: number;
  maxMemoBytes?: number;
  stateFile?: string;
  sellerPolicy?: SellerPolicyMode;
  bearerToken?: string;
  protectReadRoutes?: boolean;
  host?: string;
  port?: number;
}

function parseFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

function resolveNetwork(raw: string | undefined): ConcordiumCaip2Network {
  const value = (raw ?? 'testnet').trim();
  if (value === 'mainnet' || value === CONCORDIUM_MAINNET_CAIP2) return CONCORDIUM_MAINNET_CAIP2;
  if (value === 'testnet' || value === CONCORDIUM_TESTNET_CAIP2) return CONCORDIUM_TESTNET_CAIP2;
  throw new Error(`Unsupported Concordium network "${value}". Use "mainnet" or "testnet".`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(
      'Usage: agent-os facilitator [--config <path.json>] [--host 127.0.0.1] [--port 4739]\n' +
        'Env: CCD_FACILITATOR_NETWORK, CCD_FACILITATOR_ADDRESS, CCD_FACILITATOR_PRIVATE_KEY (or piped stdin),\n' +
        '     CCD_FACILITATOR_ASSETS, CCD_FACILITATOR_ALLOWED_SELLERS, CCD_FACILITATOR_DAILY_LIMIT,\n' +
        '     CCD_FACILITATOR_SELLER_LIMIT, CCD_FACILITATOR_TOKEN, CCD_FACILITATOR_STATE_FILE',
    );
    return;
  }

  const configPath = parseFlag(args, '--config');
  const fileConfig: FacilitatorFileConfig = configPath
    ? (JSON.parse(readFileSync(configPath, 'utf8')) as FacilitatorFileConfig)
    : {};

  const network = resolveNetwork(process.env.CCD_FACILITATOR_NETWORK ?? fileConfig.network);
  const sponsorAddress = (process.env.CCD_FACILITATOR_ADDRESS ?? fileConfig.sponsorAddress ?? '').trim();
  if (!sponsorAddress) {
    throw new Error('Sponsor address is required (CCD_FACILITATOR_ADDRESS or config.sponsorAddress).');
  }
  const sponsor = AccountAddress.fromBase58(sponsorAddress);

  const rawKey = (
    process.env.CCD_FACILITATOR_PRIVATE_KEY ??
    (!process.stdin.isTTY ? readFileSync(0, 'utf8') : '')
  )
    .trim()
    .replace(/^0x/i, '');
  if (!/^[0-9a-f]{64}$/i.test(rawKey)) {
    throw new Error('A 32-byte hex sponsor private key is required via CCD_FACILITATOR_PRIVATE_KEY or piped stdin.');
  }

  const allowedAssets = process.env.CCD_FACILITATOR_ASSETS
    ? process.env.CCD_FACILITATOR_ASSETS.split(',').map((s) => s.trim()).filter(Boolean)
    : fileConfig.allowedAssets ?? ['CCD'];

  const allowedSellers = process.env.CCD_FACILITATOR_ALLOWED_SELLERS
    ? process.env.CCD_FACILITATOR_ALLOWED_SELLERS.split(',').map((s) => s.trim()).filter(Boolean)
    : fileConfig.allowedSellers;

  const dailyLimit = Number(process.env.CCD_FACILITATOR_DAILY_LIMIT ?? fileConfig.dailyLimit ?? 50);
  const perSellerDailyLimit = Number(process.env.CCD_FACILITATOR_SELLER_LIMIT ?? fileConfig.perSellerDailyLimit ?? 10);
  const bearerToken = (process.env.CCD_FACILITATOR_TOKEN ?? fileConfig.bearerToken)?.trim() || undefined;
  const stateFile = (process.env.CCD_FACILITATOR_STATE_FILE ?? fileConfig.stateFile)?.trim() || undefined;
  const sellerPolicyRaw = (process.env.CCD_FACILITATOR_SELLER_POLICY ?? fileConfig.sellerPolicy ?? 'report').trim();
  const sellerPolicy: SellerPolicyMode = (['report', 'identity', 'verified-agent', 'proof'] as const).includes(
    sellerPolicyRaw as SellerPolicyMode,
  )
    ? (sellerPolicyRaw as SellerPolicyMode)
    : 'report';
  const host = parseFlag(args, '--host') ?? process.env.CCD_FACILITATOR_HOST ?? fileConfig.host ?? '127.0.0.1';
  const port = Number(parseFlag(args, '--port') ?? process.env.CCD_FACILITATOR_PORT ?? fileConfig.port ?? 4739);

  const [grpcHost, grpcPort] = parseGrpcUrl(getConcordiumGrpcUrl(network));
  const node = new ConcordiumGRPCNodeClient(grpcHost, grpcPort, credentials.createSsl(), { timeout: 12_000 });
  const accountSigner = buildAccountSigner(rawKey);

  // Verify sponsor credentials and available balance before accepting traffic.
  const accountInfo = await node.getAccountInfo(sponsor);
  const readinessMessage = 'Agent OS self-hosted x402 facilitator readiness';
  const signature = await signMessage(sponsor, readinessMessage, accountSigner);
  if (!(await verifyMessageSignature(readinessMessage, signature, accountInfo))) {
    throw new Error('Sponsor private key does not match on-chain credentials for sponsorAddress.');
  }
  if (accountInfo.accountAvailableBalance.microCcdAmount <= 0n) {
    throw new Error('Sponsor account has zero available CCD balance to pay transaction fees.');
  }

  const scheme = new ExactConcordiumScheme({
    signer: toConcordiumFacilitatorSigner(sponsor.address, accountSigner, {
      host: grpcHost,
      port: grpcPort,
      useTls: true,
      network,
    }),
    requireFinalization: true,
    maxExpiryOffsetSeconds: fileConfig.maxExpiryOffsetSeconds ?? 120,
  });

  const facilitator = createSelfHostedFacilitator(
    {
      network,
      sponsorAddress: sponsor.address,
      allowedAssets,
      allowedSellers,
      dailyLimit,
      perSellerDailyLimit,
      maxExpiryOffsetSeconds: fileConfig.maxExpiryOffsetSeconds,
      maxMemoBytes: fileConfig.maxMemoBytes,
      stateFile,
      policyHook: createCounterpartyPolicyHook({
        sellerPolicy,
        node,
      }),
    },
    { scheme, node },
  );

  const handler = createFacilitatorHttpHandler(facilitator, {
    bearerToken,
    protectReadRoutes: fileConfig.protectReadRoutes,
    resolvePayeeIdentity: (payTo) => inspectSellerIdentity(payTo, undefined, { node }),
    fetchTransactionSummary: async (txHash): Promise<BlockItemSummary | null | undefined> => {
      const status = await node.getBlockItemStatus(TransactionHash.fromHexString(txHash));
      if (status.status === BlockItemStatus.Finalized) {
        return status.outcome.summary;
      }
      return undefined;
    },
  });

  const server = createServer((req, res) => void handler(req, res));
  server.listen(port, host, () => {
    const health = facilitator.getHealth();
    console.log(
      `Agent OS x402 facilitator listening on http://${host}:${port}\n` +
        `  network: ${health.network}\n` +
        `  sponsor: ${health.sponsor}\n` +
        `  assets:  ${health.allowedAssets.join(', ')}\n` +
        `  quotas:  ${health.dailyLimit}/day global, ${health.perSellerDailyLimit}/day per seller\n` +
        `  auth:    ${bearerToken ? 'Bearer token required on POST /verify and /settle' : 'open (loopback recommended)'}`,
    );
  });
}

main().catch((err) => {
  console.error(`Facilitator startup failed: ${(err as Error).message}`);
  process.exitCode = 1;
});
