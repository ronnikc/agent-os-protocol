// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * CLI runner for `agent-os doctor --x402 <url> [--facilitator <url>] [--json]`.
 *
 * Safely inspects a paid x402/x401 endpoint before an agent authorizes any spend,
 * verifying quote syntax, facilitator `/supported` alignment, Concordium account
 * credentials, and PLT allow/deny/pause eligibility.
 */

import { ConcordiumGRPCNodeClient } from '@concordium/web-sdk/nodejs';
import { credentials } from '@grpc/grpc-js';
import {
  CONCORDIUM_MAINNET_CAIP2,
  CONCORDIUM_TESTNET_CAIP2,
  getConcordiumGrpcUrl,
  parseGrpcUrl,
} from '@x402/concordium';
import {
  BUILTIN_FACILITATOR_PRESETS,
  buildPayOnceAcknowledgePayeeUpdate,
  buildPayOncePayCcdUpdate,
  createHttpPayeeVerificationProvider,
  createPayOnceVopProvider,
  evaluatePayeeVerificationGate,
  inspectX402Endpoint,
  probeConcordiumAgentBadge,
  probeFacilitatorSupported,
  probePayOnceConfig,
  probePayOnceMainnetBook,
  probePayOnceRelayConfig,
  probePayOnceVop,
  probeX402DoctorBadge,
  probeX402DoctorSeller,
  resolveFacilitatorSelection,
} from '@agent-os-protocol/concordium-commerce';

function parseFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--list-facilitators')) {
    if (args.includes('--json')) {
      console.log(JSON.stringify({ presets: BUILTIN_FACILITATOR_PRESETS }, null, 2));
    } else {
      console.log('Agent OS Protocol — x402 Facilitator Presets\n');
      for (const p of BUILTIN_FACILITATOR_PRESETS) {
        console.log(`  - ${p.id} [${p.trustTier}]${p.baseUrl ? ` -> ${p.baseUrl}` : ''}`);
        console.log(`      ${p.description}`);
      }
    }
    return;
  }

  const url = parseFlag(args, '--x402');
  const facilitatorArg = parseFlag(args, '--facilitator');
  const badgeToken = parseFlag(args, '--badge');
  const badgeBaseUrl = parseFlag(args, '--badge-url');
  const fizzlBadge = parseFlag(args, '--fizzl-badge');
  const fizzlSeller = parseFlag(args, '--fizzl-seller');
  const doctorUrl = parseFlag(args, '--doctor-url');
  const payonceVop = parseFlag(args, '--payonce-vop');
  const payonceBook = args.includes('--payonce-book');
  const payoncePrepareAck = parseFlag(args, '--payonce-prepare-ack');
  const payoncePreparePay = parseFlag(args, '--payonce-prepare-pay');
  const payonceUrl = parseFlag(args, '--payonce-url');
  const sellerFlag = parseFlag(args, '--seller');
  const payableIdFlag = parseFlag(args, '--payable-id');
  const amountMicroFlag = parseFlag(args, '--amount-micro-ccd');
  const checkPayee = parseFlag(args, '--check-payee');
  const payeeName = parseFlag(args, '--payee-name');
  const vopUrl = parseFlag(args, '--vop-url');
  const asJson = args.includes('--json');
  const allowLoopback = args.includes('--allow-loopback');
  const skipChain = args.includes('--offline') || args.includes('--skip-chain');
  const networkFlag = parseFlag(args, '--network');

  if (payonceBook) {
    const [cfg, mainnetBook, relayCfg] = await Promise.all([
      probePayOnceConfig({ ...(payonceUrl ? { baseUrl: payonceUrl } : {}), allowLoopback }),
      probePayOnceMainnetBook({ ...(payonceUrl ? { baseUrl: payonceUrl } : {}), allowLoopback }),
      probePayOnceRelayConfig({ ...(payonceUrl ? { baseUrl: payonceUrl } : {}), allowLoopback }),
    ]);
    const summary = { config: cfg, mainnetBook, relayConfig: relayCfg };
    if (asJson) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log('PayOnce Payee Book v3 Live Status (payable_registry_v3)\n');
      console.log(`  Testnet Contract:  ${cfg.contractAddress ?? 'unavailable'} (${cfg.contractName ?? 'unknown'}, coolingOff=${cfg.coolingOffSecs ?? '?'}s)`);
      console.log(`  Mainnet Book:      ${mainnetBook.contract ?? 'unavailable'} (agentToken=#${mainnetBook.agentToken ?? '?'}, version=${mainnetBook.payeeVersion ?? '?'})`);
      if (mainnetBook.payee) console.log(`  Mainnet Payee:     ${mainnetBook.payee}`);
      if (relayCfg.sponsor) console.log(`  Testnet Sponsor:   ${relayCfg.sponsor} (${relayCfg.entrypoints.length} entrypoints)`);
      if (!cfg.ok && cfg.error) console.log(`  config error:      ${cfg.error}`);
      if (!mainnetBook.ok && mainnetBook.error) console.log(`  mainnet error:     ${mainnetBook.error}`);
    }
    if (!cfg.ok || !mainnetBook.ok) process.exitCode = 1;
    return;
  }

  if (payonceVop && payeeName) {
    const net = networkFlag === 'testnet' ? 'testnet' : 'mainnet';
    const [probed, gate] = await Promise.all([
      probePayOnceVop({
        payee: payonceVop,
        name: payeeName,
        seller: sellerFlag,
        network: net,
        ...(payonceUrl ? { baseUrl: payonceUrl } : {}),
        allowLoopback,
      }),
      evaluatePayeeVerificationGate({
        request: {
          payTo: payonceVop,
          expectedLegalName: payeeName,
          network: net === 'testnet' ? 'ccd:testnet' : 'ccd:mainnet',
        },
        provider: createPayOnceVopProvider({
          ...(payonceUrl ? { baseUrl: payonceUrl } : {}),
          seller: sellerFlag,
          allowLoopback,
        }),
      }),
    ]);
    if (asJson) {
      console.log(JSON.stringify({ probe: probed, gate }, null, 2));
    } else {
      console.log(`PayOnce VoP Preflight (${net}): ${probed.verdict} (payable=${probed.payable})`);
      if (probed.book) console.log(`  contractBook:  ${probed.book} (status=${probed.bookStatus ?? 'unknown'}, version=${probed.bookVersion ?? '?'})`);
      if (probed.verifiedName) console.log(`  verifiedName:  ${probed.verifiedName}`);
      if (probed.evidenceHash) console.log(`  evidenceHash:  ${probed.evidenceHash}`);
      if (probed.checks.length > 0) {
        const passed = probed.checks.filter((c) => c.ok).length;
        console.log(`  checks:        ${passed}/${probed.checks.length} passed`);
      }
      console.log(`  agentOsGate:   ${gate.allowed ? 'ALLOWED' : `BLOCKED (${gate.code})`}`);
      if (probed.reasons.length > 0) console.log(`  reasons:       ${probed.reasons.join('; ')}`);
      if (probed.error) console.log(`  error:         ${probed.error}`);
    }
    if (!gate.allowed) process.exitCode = 1;
    return;
  }

  if (payoncePrepareAck && payeeName) {
    const net = networkFlag === 'testnet' ? 'testnet' : 'mainnet';
    const probed = await probePayOnceVop({
      payee: payoncePrepareAck,
      name: payeeName,
      seller: sellerFlag,
      network: net,
      ...(payonceUrl ? { baseUrl: payonceUrl } : {}),
      allowLoopback,
    });
    const built = buildPayOnceAcknowledgePayeeUpdate({
      vop: probed,
      seller: sellerFlag,
    });
    if (asJson) {
      console.log(JSON.stringify({ probe: probed, result: built }, null, 2));
    } else if (built.allowed && built.update) {
      console.log(`PayOnce Non-Custodial Update Ready: ${built.update.receiveName} on ${built.update.contractAddress.formatted}`);
      console.log(`  signingMode:    ${built.update.signingMode}`);
      console.log(`  parameterBytes: ${built.update.parameterByteLength}`);
      console.log(`  parameterHex:   ${built.update.parameterHex}`);
    } else {
      console.log(`PayOnce acknowledge_payee BLOCKED (${built.code ?? 'DENIED'}): ${built.error ?? 'not allowed'}`);
      if (built.termsDigest) console.log(`  termsDigest: ${built.termsDigest}`);
    }
    if (!built.allowed) process.exitCode = 1;
    return;
  }

  if (payoncePreparePay && payeeName && payableIdFlag && amountMicroFlag) {
    const net = networkFlag === 'testnet' ? 'testnet' : 'mainnet';
    const probed = await probePayOnceVop({
      payee: payoncePreparePay,
      name: payeeName,
      seller: sellerFlag,
      network: net,
      ...(payonceUrl ? { baseUrl: payonceUrl } : {}),
      allowLoopback,
    });
    const built = buildPayOncePayCcdUpdate({
      vop: probed,
      seller: sellerFlag,
      payableId: payableIdFlag,
      amountMicroCcd: amountMicroFlag,
    });
    if (asJson) {
      console.log(JSON.stringify({ probe: probed, result: built }, null, 2));
    } else if (built.allowed && built.update) {
      console.log(`PayOnce Non-Custodial Update Ready: ${built.update.receiveName} on ${built.update.contractAddress.formatted}`);
      console.log(`  signingMode:    ${built.update.signingMode}`);
      console.log(`  amountMicroCcd: ${built.update.amountMicroCcd}`);
      console.log(`  parameterBytes: ${built.update.parameterByteLength}`);
      console.log(`  parameterHex:   ${built.update.parameterHex}`);
    } else {
      console.log(`PayOnce pay_ccd BLOCKED (${built.code ?? 'DENIED'}): ${built.error ?? 'not allowed'}`);
      if (built.termsDigest) console.log(`  termsDigest: ${built.termsDigest}`);
    }
    if (!built.allowed) process.exitCode = 1;
    return;
  }

  if (fizzlBadge) {
    const res = await probeX402DoctorBadge({
      badge: fizzlBadge,
      ...(doctorUrl ? { baseUrl: doctorUrl } : {}),
      allowLoopback,
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Fizzl x402 Doctor Badge Check: ${res.valid ? 'VALID' : 'INVALID'}`);
      if (res.network) console.log(`  network:      ${res.network}${res.chain ? ` (${res.chain})` : ''}`);
      if (res.agentWallet) console.log(`  agentWallet:  ${res.agentWallet}`);
      if (res.owner) console.log(`  owner:        ${res.owner}`);
      if (res.card) console.log(`  card:         ${res.card}`);
      if (res.externalKey?.address) {
        console.log(`  externalKey:  ${res.externalKey.address} (still_bound=${res.externalKey.stillBound})`);
      }
      if (res.issues.length > 0) console.log(`  issues:       ${res.issues.join('; ')}`);
      if (res.error) console.log(`  error:        ${res.error}`);
    }
    if (!res.ok || !res.valid) process.exitCode = 1;
    return;
  }

  if (fizzlSeller) {
    const res = await probeX402DoctorSeller({
      url: fizzlSeller,
      ...(doctorUrl ? { baseUrl: doctorUrl } : {}),
      allowLoopback,
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Fizzl x402 Doctor Seller Check: ${res.verdict.toUpperCase()}`);
      console.log(`  sellerUrl:       ${res.sellerUrl}`);
      console.log(`  verifiedPayees:  ${res.verifiedPayees.length}/${res.payees.length}`);
      if (res.agent?.tokenAddress) console.log(`  badge:           ${res.agent.tokenAddress} (${res.agent.network ?? 'unknown'})`);
      if (res.summary) console.log(`  summary:         ${res.summary}`);
      if (res.error) console.log(`  error:           ${res.error}`);
    }
    if (!res.ok || (res.verdict !== 'verified' && res.verdict !== 'partial')) process.exitCode = 1;
    return;
  }

  if (badgeToken) {
    const net = networkFlag === 'testnet' ? 'testnet' : 'mainnet';
    const res = await probeConcordiumAgentBadge({
      token: badgeToken,
      network: net,
      ...(badgeBaseUrl ? { baseUrl: badgeBaseUrl } : {}),
      allowLoopback,
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Concordium CIS-8004 Badge Check (${net}): ${res.badgeValid ? 'VALID' : 'INVALID'}`);
      if (res.payTo) console.log(`  payTo: ${res.payTo}`);
      if (res.error) console.log(`  error: ${res.error}`);
    }
    if (!res.ok || !res.badgeValid) process.exitCode = 1;
    return;
  }

  if (checkPayee && payeeName && vopUrl) {
    const provider = createHttpPayeeVerificationProvider({
      endpointUrl: vopUrl,
      allowLoopback,
    });
    const gate = await evaluatePayeeVerificationGate({
      request: {
        payTo: checkPayee,
        expectedLegalName: payeeName,
        network: networkFlag === 'testnet' ? 'ccd:testnet' : 'ccd:mainnet',
      },
      provider,
    });
    if (asJson) {
      console.log(JSON.stringify(gate, null, 2));
    } else {
      console.log(`Verification of Payee (${gate.verdict}): ${gate.allowed ? 'ALLOWED' : `BLOCKED (${gate.code})`}`);
      if (gate.error) console.log(`  detail: ${gate.error}`);
    }
    if (!gate.allowed) process.exitCode = 1;
    return;
  }

  let facilitatorUrl: string | undefined = facilitatorArg;
  let resolvedPresetLabel: string | undefined;
  if (facilitatorArg) {
    const resolved = resolveFacilitatorSelection(facilitatorArg, { allowLoopback });
    if (!resolved.ok) {
      console.error(`Invalid facilitator selection: ${resolved.error}`);
      process.exitCode = 1;
      return;
    }
    facilitatorUrl = resolved.baseUrl;
    resolvedPresetLabel = `${resolved.presetId} (${resolved.trustTier})`;
    if (!url && resolved.baseUrl) {
      const probe = await probeFacilitatorSupported(resolved.baseUrl, { allowLoopback });
      if (asJson) {
        console.log(JSON.stringify({ selection: resolved, probe }, null, 2));
      } else {
        console.log(`Agent OS Protocol — Facilitator Probe (${resolvedPresetLabel})\n`);
        console.log(`  Supported URL: ${probe.supportedUrl}`);
        console.log(`  Status:        ${probe.ok ? 'OK' : `FAILED (${probe.error})`}`);
        if (probe.operator) {
          console.log(`  Operator:      ${probe.operator.name}`);
          if (probe.operator.transactionsUrl) console.log(`  Transactions:  ${probe.operator.transactionsUrl}`);
          if (probe.operator.sponsorshipCaps?.feesUrl) console.log(`  Seller Fees:   ${probe.operator.sponsorshipCaps.feesUrl}`);
        }
      }
      if (!probe.ok) process.exitCode = 1;
      return;
    }
  }

  if (!url) {
    console.error('Usage: agent-os doctor --x402 <https-url> [--facilitator self-hosted|fizzl-mainnet-sponsored|fizzl-testnet-sponsored|<url>] [--fizzl-badge <id>] [--fizzl-seller <https-url>] [--payonce-book] [--payonce-vop <payee> --payee-name <name>] [--payonce-prepare-ack <payee> --payee-name <name>] [--payonce-prepare-pay <payee> --payee-name <name> --payable-id <id> --amount-micro-ccd <micro>] [--badge <token>] [--check-payee <payTo> --payee-name <name> --vop-url <url>] [--list-facilitators] [--network mainnet|testnet] [--skip-chain] [--json]');
    process.exitCode = 1;
    return;
  }

  let node: ConcordiumGRPCNodeClient | undefined;
  if (!skipChain) {
    const net = networkFlag === 'mainnet' ? CONCORDIUM_MAINNET_CAIP2 : CONCORDIUM_TESTNET_CAIP2;
    const [host, port] = parseGrpcUrl(getConcordiumGrpcUrl(net));
    node = new ConcordiumGRPCNodeClient(host, port, credentials.createSsl(), { timeout: 8_000 });
  }

  const report = await inspectX402Endpoint(url, {
    facilitatorUrl,
    node,
    allowLoopbackHttp: allowLoopback,
  });

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    if (!report.safeToPay) process.exitCode = 1;
    return;
  }

  console.log(`Agent OS Protocol — x402 Preflight Doctor\n`);
  console.log(`  URL:          ${report.url}`);
  console.log(`  HTTP Status:  ${report.httpStatus}`);
  console.log(`  x401 Gate:    ${report.x401Required ? 'required' : 'none'}`);
  console.log(`  x402 Quote:   ${report.x402Required ? `${report.quotes.length} option(s)` : 'none'}`);
  console.log(`  Safe to Pay:  ${report.safeToPay ? 'YES' : 'NO'}`);

  for (const [idx, q] of report.quotes.entries()) {
    console.log(`\n  Quote #${idx + 1} (${q.valid ? 'VALID' : 'INVALID'}):`);
    console.log(`    Network:   ${q.network}`);
    console.log(`    Asset:     ${q.asset} (amount: ${q.amount} atomic units)`);
    console.log(`    PayTo:     ${q.payTo}`);
    console.log(`    FeePayer:  ${q.feePayer ?? 'missing'}`);
    if (q.sellerIdentity) {
      console.log(`    Seller ID: ${q.sellerIdentity.status}${q.sellerIdentity.validTo ? ` (validTo ${q.sellerIdentity.validTo})` : ''}`);
    }
    if (q.pltEligibility) {
      console.log(`    PLT Check: ${q.pltEligibility.eligible ? 'eligible' : `blocked (${q.pltEligibility.reason})`}`);
    }
    if (q.buyerProofRequired.length > 0) {
      console.log(`    Buyer ZK:  requires [${q.buyerProofRequired.join(', ')}]`);
    }
    for (const issue of q.issues) console.log(`    [ERROR]    ${issue}`);
    for (const warn of q.warnings) console.log(`    [WARN]     ${warn}`);
  }

  for (const issue of report.issues) console.log(`\n  [ERROR] ${issue}`);
  for (const warn of report.warnings) console.log(`  [WARN]  ${warn}`);

  if (!report.safeToPay) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`x402 preflight failed: ${(err as Error).message}`);
  process.exitCode = 1;
});
