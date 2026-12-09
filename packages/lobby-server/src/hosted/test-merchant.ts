// SPDX-License-Identifier: Apache-2.0
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AccountAddress, TransactionHash, buildAccountSigner, signMessage, verifyMessageSignature } from '@concordium/web-sdk';
import { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import { credentials } from '@grpc/grpc-js';
import { CONCORDIUM_MAINNET_CAIP2, CONCORDIUM_TESTNET_CAIP2, toConcordiumFacilitatorSigner } from '@x402/concordium';
import { ExactConcordiumScheme } from '@x402/concordium/exact/facilitator';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import { HTTPFacilitatorClient, type FacilitatorClient } from '@x402/core/server';
import type { PaymentRequirements, SettleResponse } from '@x402/core/types';
import { verifyFinalizedTransferSummary } from '@agent-os-protocol/concordium-commerce';

export const TEST_MERCHANT_PATH = '/api/v1/agent-lobby/x402/test-resource';
export const TESTNET_MERCHANT_PATH = '/api/v1/agent-lobby/x402/testnet-resource';
const network = CONCORDIUM_MAINNET_CAIP2;
const mainnetHost = 'grpc.mainnet.concordium.software';
const mainnetPort = 20000;
const digest = (value: string) => createHash('sha256').update(value).digest();

interface MerchantConfig {
  network?: 'mainnet' | 'testnet';
  resource: string;
  recipient: string;
  sponsor: string;
  /** Asset identifier: 'CCD' (default) or a Concordium PLT token ID such as 'EURR' / 'USDR'. */
  asset?: string;
  /** Amount in atomic units (takes precedence over amountMicroCcd when provided). */
  amount?: string;
  amountMicroCcd?: string;
  inviteToken?: string;
  publicAccess?: boolean;
}

type Attempt = { payer: string; receipt?: SettleResponse };

export function merchantAttempts(directory: string) {
  const path = (key: string) => join(directory, 'attempt-' + key + '.json');
  return {
    read(key: string): Attempt | undefined {
      try { return JSON.parse(readFileSync(path(key), 'utf8')) as Attempt; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    },
    reserve(key: string, value: Attempt) {
      try { writeFileSync(path(key), JSON.stringify(value), { flag: 'wx', mode: 0o600, flush: true }); return true; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw error;
      }
    },
    save(key: string, value: Attempt) {
      const temp = path(key) + '.tmp';
      writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flush: true });
      renameSync(temp, path(key));
    },
  };
}

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
      : item);
}

function json(res: ServerResponse, status: number, body: object, headers: Record<string, string> = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

function httpsUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.href !== value) {
    throw new Error('Expected a canonical HTTPS URL');
  }
  return url;
}

export function createTestMerchant(config: MerchantConfig, services: {
  facilitator: Pick<FacilitatorClient, 'getSupported' | 'verify' | 'settle'>;
  verifyFinalized: (receipt: SettleResponse, payer: string, quote: PaymentRequirements) => Promise<boolean>;
  recordReceipt: (receipt: SettleResponse) => boolean;
  attempts?: ReturnType<typeof merchantAttempts>;
}) {
  const url = httpsUrl(config.resource);
  const testnet = config.network === 'testnet';
  const label = testnet ? 'Testnet' : 'Mainnet';
  const network = testnet ? CONCORDIUM_TESTNET_CAIP2 : CONCORDIUM_MAINNET_CAIP2;
  const route = testnet ? TESTNET_MERCHANT_PATH : TEST_MERCHANT_PATH;
  const asset = (config.asset ?? 'CCD').trim();
  const amount = (config.amount ?? config.amountMicroCcd ?? '').trim();
  const validAsset = /^[A-Z][A-Z0-9]{0,31}$/.test(asset);
  const validAmount = asset === 'CCD'
    ? ['1000000', '10000000'].includes(amount)
    : /^[1-9][0-9]{0,19}$/.test(amount);
  if (url.pathname !== route ||
      !validAsset || !validAmount ||
      (testnet ? !services.attempts : config.publicAccess === true || !config.inviteToken || config.inviteToken.length < 32)) {
    throw new Error('Invalid x402 test merchant configuration');
  }
  const recipient = AccountAddress.fromBase58(config.recipient);
  const sponsor = AccountAddress.fromBase58(config.sponsor);
  if (AccountAddress.isAlias(recipient, sponsor)) throw new Error('Use distinct merchant and sponsor accounts');
  const invite = testnet ? undefined : digest('Bearer ' + config.inviteToken);
  const resource = { url: url.href, description: `Agent OS x402 ${label} demo receipt`, mimeType: 'application/json' };
  const quote: PaymentRequirements = {
    scheme: 'exact', network, asset, payTo: recipient.address,
    amount, maxTimeoutSeconds: 120, extra: { feePayer: sponsor.address },
  };
  let supportedUntil = 0;
  let checkingSupport: Promise<void> | undefined;
  const inFlight = new Set<string>();
  const required = encodePaymentRequiredHeader({ x402Version: 2, resource, accepts: [quote] });

  async function ensureSupported() {
    if (supportedUntil > Date.now()) return;
    checkingSupport ??= services.facilitator.getSupported().then(supported => {
      if (!supported.kinds.some(kind => kind.x402Version === 2 && kind.scheme === 'exact' &&
          kind.network === network && kind.extra?.feePayer === sponsor.address)) {
        throw new Error('Facilitator does not advertise the pinned sponsor');
      }
      supportedUntil = Date.now() + 30_000;
    }).finally(() => { checkingSupport = undefined; });
    await checkingSupport;
  }

  return async (req: IncomingMessage, res: ServerResponse) => {
    if (testnet) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Expose-Headers', 'PAYMENT-REQUIRED, PAYMENT-RESPONSE');
      if (req.method === 'OPTIONS' && req.url === route) {
        res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'PAYMENT-SIGNATURE' });
        return void res.end();
      }
    }
    if (req.method !== 'GET' || req.url !== route) return json(res, 404, { error: 'Resource not found' });
    if (invite && !timingSafeEqual(invite, digest(req.headers.authorization ?? ''))) {
      return json(res, 401, { error: 'An invitation is required for this Mainnet pilot' });
    }
    const header = req.headers['payment-signature'];
    let payment;
    if (header !== undefined) {
      try {
        if (typeof header !== 'string' || header.length > 12_288) throw new Error('Invalid header');
        payment = decodePaymentSignatureHeader(header);
        if (payment.x402Version !== 2 || payment.resource?.url !== resource.url ||
            !isDeepStrictEqual(payment.accepted, quote)) throw new Error('Quote mismatch');
      } catch {
        return json(res, 400, { error: `Payment does not match the current ${label} quote` });
      }
    }
    const unavailable = () => json(res, 503, { error: `${label} settlement is currently unavailable` });
    if (!payment) {
      try { await ensureSupported(); } catch { return unavailable(); }
      return json(res, 402, {
        message: `This demo transfers ${label} ${quote.asset} to the merchant.`,
        asset: quote.asset, amount: quote.amount,
        ...(quote.asset === 'CCD' ? { amountMicroCcd: quote.amount } : {}),
        recipient: quote.payTo, sponsor: sponsor.address,
      }, { 'PAYMENT-REQUIRED': required });
    }

    // Concordium's account nonce prevents duplicate debits on-chain. Bound work in this process
    // and reject simultaneous retries before sending them to the facilitator.
    const fingerprint = digest(stableJson([resource.url, quote, payment.payload])).toString('hex');
    if (inFlight.has(fingerprint)) return json(res, 409, { error: 'This payment is already being processed' });
    if (inFlight.size >= 4) return json(res, 429, { error: 'The demo is busy' });
    inFlight.add(fingerprint);
    let submitted = false;
    try {
      const previous = testnet ? services.attempts?.read(fingerprint) : undefined;
      let payerAddress: string;
      let receipt: SettleResponse;
      if (previous) {
        submitted = true;
        if (!previous.receipt) throw new Error('Prior settlement has no known transaction hash');
        payerAddress = previous.payer;
        receipt = previous.receipt;
      } else {
        try { await ensureSupported(); } catch { return unavailable(); }
        const verification = await services.facilitator.verify(payment, quote);
        if (!verification.isValid || !verification.payer) {
          return json(res, 402, { error: 'The facilitator rejected the payment' }, { 'PAYMENT-REQUIRED': required });
        }
        const payer = AccountAddress.fromBase58(verification.payer);
        if (AccountAddress.isAlias(payer, recipient) || AccountAddress.isAlias(payer, sponsor)) {
          return json(res, 402, { error: 'The demo requires a separate payer account' });
        }
        payerAddress = payer.address;
        if (testnet && !services.attempts!.reserve(fingerprint, { payer: payerAddress })) {
          return json(res, 409, { error: 'This payment was already submitted. Retry with the same signed payment.' });
        }
        submitted = true;
        receipt = await services.facilitator.settle(payment, quote);
        if (testnet && receipt.success && receipt.network === network && /^[a-f0-9]{64}$/i.test(receipt.transaction)) {
          services.attempts!.save(fingerprint, { payer: payerAddress, receipt });
        }
      }
      if (!receipt.success || receipt.network !== network || !/^[a-f0-9]{64}$/i.test(receipt.transaction) ||
          !await services.verifyFinalized(receipt, payerAddress, quote)) {
        throw new Error('Settlement could not be verified');
      }
      if (!services.recordReceipt(receipt) && !testnet) return json(res, 409, { error: 'This finalized payment was already redeemed' });
      const publicReceipt = { success: true, transaction: receipt.transaction, network, payer: payerAddress };
      return json(res, 200, {
        message: `Agent OS ${label} test payment finalized`,
        asset: quote.asset, amount: quote.amount,
        ...(quote.asset === 'CCD' ? { amountMicroCcd: quote.amount } : {}),
        transaction: receipt.transaction, network,
        payer: payerAddress, recipient: quote.payTo, sponsor: sponsor.address,
        explorer: `https://ccdexplorer.io/${testnet ? 'testnet' : 'mainnet'}/transaction/` + receipt.transaction,
      }, { 'PAYMENT-RESPONSE': encodePaymentResponseHeader(publicReceipt) });
    } catch {
      return json(res, 502, {
        error: submitted ? 'Settlement unconfirmed. Retry with the same signed payment and check the chain before signing another.' : 'Payment verification is unavailable.',
      });
    } finally {
      inFlight.delete(fingerprint);
    }
  };
}

interface HostedMerchantConfig extends MerchantConfig {
  facilitatorUrl?: string;
  facilitatorToken?: string;
  receiptDirectory: string;
  pilotSponsorKeyFile?: string;
  pilotPayer?: string;
  facilitatorOverSsh?: boolean;
}

export function createPilotFacilitator(
  config: HostedMerchantConfig, node: ConcordiumGRPCNodeClient, key: string,
): FacilitatorClient {
  if (!config.pilotPayer || config.publicAccess === true || config.amountMicroCcd !== '1000000' ||
      config.facilitatorUrl || !isAbsolute(config.receiptDirectory)) {
    throw new Error('Self-hosted sponsorship requires a single invite-only 1 CCD pilot');
  }
  const payer = AccountAddress.fromBase58(config.pilotPayer);
  const sponsor = AccountAddress.fromBase58(config.sponsor);
  if (AccountAddress.isAlias(payer, sponsor) || AccountAddress.isAlias(payer, AccountAddress.fromBase58(config.recipient))) {
    throw new Error('The pilot payer must be distinct from the sponsor and recipient');
  }
  if (!/^[0-9a-f]{64}$/i.test(key)) throw new Error('Invalid pilot sponsor key file');
  const signer = buildAccountSigner(key);
  const scheme = new ExactConcordiumScheme({
    signer: toConcordiumFacilitatorSigner(sponsor.address, signer, { host: mainnetHost, port: mainnetPort, useTls: true }),
    requireFinalization: true, maxExpiryOffsetSeconds: 120,
  });
  const reservation = join(config.receiptDirectory, 'self-hosted-pilot-attempt.json');
  const expected: PaymentRequirements = {
    scheme: 'exact', network, asset: 'CCD', amount: '1000000', maxTimeoutSeconds: 120,
    payTo: AccountAddress.fromBase58(config.recipient).address, extra: { feePayer: sponsor.address },
  };
  return {
    async getSupported() {
      if (existsSync(reservation)) throw new Error('The single pilot attempt has been reserved');
      const info = await node.getAccountInfo(sponsor);
      const message = 'Agent OS hosted x402 pilot sponsor readiness';
      const signature = await signMessage(sponsor, message, signer);
      if (!await verifyMessageSignature(message, signature, info) ||
          info.accountAvailableBalance.microCcdAmount <= 0n) {
        throw new Error('Sponsor credentials or balance unavailable');
      }
      return {
        kinds: [{ x402Version: 2, scheme: 'exact', network, extra: scheme.getExtra(network) }],
        extensions: [], signers: { [network]: [sponsor.address] },
      };
    },
    async verify(payment, quote) {
      if (!isDeepStrictEqual(quote, expected) || !isDeepStrictEqual(payment.accepted, expected) ||
          payment.x402Version !== 2 || payment.resource?.url !== config.resource) {
        return { isValid: false, invalidReason: 'pilot_quote_mismatch' };
      }
      if (existsSync(reservation)) return { isValid: false, invalidReason: 'pilot_attempt_already_reserved' };
      const verified = await scheme.verify(payment, quote);
      if (!verified.isValid || verified.payer !== payer.address) {
        return { isValid: false, invalidReason: 'pilot_payer_not_authorized' };
      }
      return verified;
    },
    async settle(payment, quote) {
      if (!(await this.verify(payment, quote)).isValid) throw new Error('Pilot payment failed verification');
      // Reserve before signing or submitting. Preserve the reservation if the outcome is uncertain.
      writeFileSync(reservation, JSON.stringify({ payer: payer.address, reservedAt: new Date().toISOString() }), {
        flag: 'wx', mode: 0o600,
      });
      return scheme.settle(payment, quote);
    },
  };
}

export function loadTestMerchant(file: string | undefined, mode: 'mainnet' | 'testnet' = 'mainnet') {
  if (!file) return;
  if (!isAbsolute(file)) throw new Error('Expected an absolute merchant configuration path');
  const config = { ...JSON.parse(readFileSync(file, 'utf8')), network: mode } as HostedMerchantConfig;
  if (!isAbsolute(config.receiptDirectory)) throw new Error('Expected an absolute merchant receipt directory');
  if (mode === 'testnet' && (config.pilotSponsorKeyFile || config.facilitatorOverSsh)) {
    throw new Error('Testnet requires a separately configured HTTPS facilitator');
  }
  const nodeHost = mode === 'testnet' ? 'grpc.testnet.concordium.com' : mainnetHost;
  const receiptNetwork = mode === 'testnet' ? CONCORDIUM_TESTNET_CAIP2 : network;
  const node = new ConcordiumGRPCNodeClient(nodeHost, mainnetPort, credentials.createSsl(), { timeout: 12_000 });
  mkdirSync(config.receiptDirectory, { recursive: true, mode: 0o700 });
  if (config.pilotSponsorKeyFile && !isAbsolute(config.pilotSponsorKeyFile)) throw new Error('Expected an absolute sponsor key path');
  if (config.facilitatorOverSsh && (config.facilitatorUrl !== 'http://127.0.0.1:4739' ||
      config.publicAccess || config.amountMicroCcd !== '1000000' ||
      !config.facilitatorToken || config.facilitatorToken.length < 32 || config.pilotSponsorKeyFile)) {
    throw new Error('SSH facilitator requires the authenticated, invite-only loopback pilot');
  }
  const facilitator = config.pilotSponsorKeyFile
    ? createPilotFacilitator(config, node, readFileSync(config.pilotSponsorKeyFile, 'utf8').trim().replace(/^0x/i, ''))
    : new HTTPFacilitatorClient({
    url: config.facilitatorOverSsh ? 'http://127.0.0.1:4739' : httpsUrl(config.facilitatorUrl ?? '').href.replace(/\/$/, ''),
    timeoutMs: 90_000,
    createAuthHeaders: async () => {
      const auth: Record<string, string> = config.facilitatorToken ? { Authorization: 'Bearer ' + config.facilitatorToken } : {};
      return { supported: auth, verify: auth, settle: auth };
    },
  });
  return createTestMerchant(config, {
    facilitator,
    attempts: mode === 'testnet' ? merchantAttempts(config.receiptDirectory) : undefined,
    async verifyFinalized(receipt, payer, quote) {
      const { summary } = await node.waitForTransactionFinalization(TransactionHash.fromHexString(receipt.transaction), 45_000);
      return verifyFinalizedTransferSummary(summary, {
        payer,
        recipient: quote.payTo,
        sponsor: String(quote.extra?.feePayer ?? ''),
        asset: quote.asset,
        amount: quote.amount,
      });
    },
    recordReceipt(receipt) {
      try {
        const transaction = receipt.transaction.toLowerCase();
        writeFileSync(join(config.receiptDirectory, (mode === 'testnet' ? 'testnet-' : '') + transaction + '.json'),
          JSON.stringify({ transaction, network: receiptNetwork, recordedAt: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw error;
      }
    },
  });
}
