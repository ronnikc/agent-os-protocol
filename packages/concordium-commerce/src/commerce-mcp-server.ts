// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 34 / AO-34B & AO-34C — Agent OS Commerce MCP Server (MCP 2025-03-26),
 * Dual-Rail Payment Policy Router (Fiat Tokenized Card / ChatGPT Wallet + Governed Crypto x402),
 * Live `x402-list.com` (`state-of-x402`) Directory Client, and 1-Click Claude `.mcpb` / Codex / ChatGPT Connectors.
 *
 * Security invariants (always fail-closed):
 *  - Zero private keys, zero API keys, and zero raw credit card PAN/CVV (`DUAL_RAIL_CARD_PAN_FORBIDDEN`).
 *  - All external discovery/storefront URLs strictly require public HTTPS (`COMMERCE_SSRF_BLOCKED`).
 *  - Spending limits (`maxPerPaymentUsd`, `maxPerDayUsd`, `autoApproveMaxUsd`, `frozen`) and
 *    `CHAT_NOTIFICATION_CANNOT_SIGN` are enforced identically across Claude, ChatGPT, Codex, and `/launch/`.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  normalizeMerchantChain,
  type X402ServiceListing,
} from './x402-service-merchant.js';
import {
  applySpotPricesToListing,
  getLiveX402SpotPrices,
} from './x402-spot-prices.js';
import type { AuthoritativeOrderEngine } from './order-engine.js';
import { LocalSpendControlAuthority, type SpendControlAuthority } from './spend-control-authority.js';
import type { ConcordiumAutonomousPayer } from './autonomous-payer.js';

export const X402_LIST_BASE_URL = 'https://x402-list.com';
export const X402_LIST_SERVICES_URL = `${X402_LIST_BASE_URL}/api/v1/services`;
export const X402_LIST_STATS_URL = `${X402_LIST_BASE_URL}/api/v1/stats`;
export const HOSTED_COMMERCE_MCP_URL = 'https://lobby.agent-os-protocol.com/mcp/commerce';

export const COMMERCE_MCP_ERROR_CODES = {
  DUAL_RAIL_CARD_PAN_FORBIDDEN: 'DUAL_RAIL_CARD_PAN_FORBIDDEN',
  COMMERCE_SSRF_BLOCKED: 'COMMERCE_SSRF_BLOCKED',
  AGENT_FROZEN: 'AGENT_FROZEN',
  READ_ONLY_AGENT: 'READ_ONLY_AGENT',
  OVER_PAYMENT_LIMIT: 'OVER_PAYMENT_LIMIT',
  OVER_DAY_LIMIT: 'OVER_DAY_LIMIT',
  APPROVAL_REQUIRED: 'APPROVAL_REQUIRED',
  NEW_MERCHANT_APPROVAL_REQUIRED: 'NEW_MERCHANT_APPROVAL_REQUIRED',
} as const;

const PRIVATE_HOST_RE = /^(?:10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.|127\.|0\.0\.0\.0|localhost$|::1$|metadata\.google\.internal)/i;
// Detects Luhn-like 13-19 digit card PAN sequences (with optional spaces/dashes)
const RAW_CARD_PAN_RE = /\b(?:\d[ -]*?){13,19}\b/;

export function assertSafeCommerceHttpsUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`${COMMERCE_MCP_ERROR_CODES.COMMERCE_SSRF_BLOCKED}: Invalid URL "${rawUrl}".`);
  }
  if (parsed.protocol !== 'https:' || PRIVATE_HOST_RE.test(parsed.hostname)) {
    throw new Error(`${COMMERCE_MCP_ERROR_CODES.COMMERCE_SSRF_BLOCKED}: Refused non-HTTPS or private/loopback URL "${rawUrl}".`);
  }
  return parsed.toString();
}

export interface X402ListService {
  slug: string;
  name: string;
  description: string;
  baseUrl: string;
  websiteUrl?: string;
  category: string;
  verified: boolean;
  paymentReady: boolean;
  minPriceUsd: number | null;
  networksCaip2: string[];
  networkNames: string[];
  uptime24h: number | null;
  avgResponseTimeMs: number | null;
}

export interface X402ListStats {
  computedAt: string;
  totalServices: number;
  totalEndpoints: number;
  totalNetworks: number;
  avgUptime24h: number;
  medianPriceUsd: number;
  sourceUrl: string;
  live: boolean;
}

export const X402_LIST_OFFLINE_FALLBACK_STATS: X402ListStats = {
  computedAt: '2026-12-15T15:00:00.000Z',
  totalServices: 1821,
  totalEndpoints: 15249,
  totalNetworks: 45,
  avgUptime24h: 93.1,
  medianPriceUsd: 0.01,
  sourceUrl: `${X402_LIST_BASE_URL}/state-of-x402`,
  live: false,
};

export const X402_LIST_OFFLINE_FALLBACK_SERVICES: X402ListService[] = [
  {
    slug: 'fizzl-x402-doctor',
    name: 'Fizzl x402 Doctor & Verifier',
    description: 'Preflight x402 payment rails, verify Concordium buyer proofs, and inspect Solana upgrade-key posture.',
    baseUrl: 'https://x402-doctor.fizzl.eu',
    websiteUrl: 'https://x402-doctor.fizzl.eu',
    category: 'Infrastructure',
    verified: true,
    paymentReady: true,
    minPriceUsd: 0.01,
    networksCaip2: ['ccd:mainnet', 'eip155:8453', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'],
    networkNames: ['Concordium', 'Base', 'Solana'],
    uptime24h: 99.8,
    avgResponseTimeMs: 180,
  },
  {
    slug: 'logolark-api-by-cybermax',
    name: 'Logolark Brand & Logo API',
    description: 'Verified company logos, icons, and brand colors per domain via pay-per-call x402 USDC on Base.',
    baseUrl: 'https://logolark.cybermaxtools.com',
    websiteUrl: 'https://logolark.cybermaxtools.com',
    category: 'Data',
    verified: true,
    paymentReady: true,
    minPriceUsd: 0.012,
    networksCaip2: ['eip155:8453'],
    networkNames: ['Base'],
    uptime24h: 99.1,
    avgResponseTimeMs: 310,
  },
  {
    slug: 'x402-endpoint-preflight',
    name: 'x402 Endpoint Preflight',
    description: 'Inspect HTTP 402 liveness, advertised accepts (price/asset/payTo), and safe-to-pay verdicts before settling.',
    baseUrl: 'https://data-bot.my.id',
    websiteUrl: 'https://data-bot.my.id',
    category: 'Data',
    verified: true,
    paymentReady: true,
    minPriceUsd: 0.003,
    networksCaip2: ['eip155:8453'],
    networkNames: ['Base'],
    uptime24h: 98.4,
    avgResponseTimeMs: 240,
  },
  {
    slug: 'sol-market-signals',
    name: 'Solana & Multi-Chain Price Feed',
    description: 'Real-time token prices and liquidity quotes settled per query in USDC on Solana or Base.',
    baseUrl: 'https://x402-list.com/state-of-x402',
    websiteUrl: 'https://x402-list.com/state-of-x402',
    category: 'Crypto',
    verified: true,
    paymentReady: true,
    minPriceUsd: 0.02,
    networksCaip2: ['solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', 'eip155:8453'],
    networkNames: ['Solana', 'Base'],
    uptime24h: 97.5,
    avgResponseTimeMs: 295,
  },
];

function normalizeX402ListService(raw: Record<string, unknown>): X402ListService | null {
  const baseUrl = typeof raw.base_url === 'string' ? raw.base_url.trim() : '';
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!baseUrl || !name) return null;
  try {
    assertSafeCommerceHttpsUrl(baseUrl);
  } catch {
    return null;
  }
  return {
    slug: typeof raw.slug === 'string' ? raw.slug : name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    name,
    description: typeof raw.description === 'string' ? raw.description : '',
    baseUrl,
    ...(typeof raw.website_url === 'string' && raw.website_url.startsWith('https://') ? { websiteUrl: raw.website_url } : {}),
    category: typeof raw.category === 'string' ? raw.category : 'General',
    verified: Boolean(raw.verified),
    paymentReady: Boolean(raw.payment_ready),
    minPriceUsd: typeof raw.min_price_usd === 'number' && Number.isFinite(raw.min_price_usd) ? raw.min_price_usd : null,
    networksCaip2: Array.isArray(raw.networks_caip2) ? raw.networks_caip2.map(String) : [],
    networkNames: Array.isArray(raw.network_names) ? raw.network_names.map(String) : [],
    uptime24h: typeof raw.uptime_24h === 'number' && Number.isFinite(raw.uptime_24h) ? raw.uptime_24h : null,
    avgResponseTimeMs: typeof raw.avg_response_time_ms === 'number' && Number.isFinite(raw.avg_response_time_ms) ? raw.avg_response_time_ms : null,
  };
}

export interface DiscoverX402Options {
  query?: string;
  category?: string;
  networksCaip2?: string[];
  maxPriceUsd?: number;
  paymentReadyOnly?: boolean;
  limit?: number;
  fetchImpl?: typeof fetch;
  allowFallback?: boolean;
}

export async function fetchX402ListStats(options?: { fetchImpl?: typeof fetch; allowFallback?: boolean }): Promise<X402ListStats> {
  const fetcher = options?.fetchImpl ?? fetch;
  try {
    const res = await fetcher(X402_LIST_STATS_URL, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { data?: Record<string, unknown> };
    const d = body?.data ?? {};
    const pricing = (d.pricing && typeof d.pricing === 'object' ? d.pricing : {}) as Record<string, unknown>;
    return {
      computedAt: typeof d.computed_at === 'string' ? d.computed_at : new Date().toISOString(),
      totalServices: Number(d.total_services ?? 0),
      totalEndpoints: Number(d.total_endpoints ?? 0),
      totalNetworks: Number(d.total_networks ?? 0),
      avgUptime24h: Number(d.avg_uptime_24h ?? 0),
      medianPriceUsd: Number(pricing.median_price_usd ?? 0.01),
      sourceUrl: `${X402_LIST_BASE_URL}/state-of-x402`,
      live: true,
    };
  } catch (err) {
    if (options?.allowFallback !== false) return { ...X402_LIST_OFFLINE_FALLBACK_STATS };
    throw err;
  }
}

export async function fetchX402ListServices(options: DiscoverX402Options = {}): Promise<{
  services: X402ListService[];
  live: boolean;
  sourceUrl: string;
}> {
  const limit = Math.max(1, Math.min(50, Number(options.limit ?? 20)));
  const fetcher = options.fetchImpl ?? fetch;
  const paymentReadyOnly = options.paymentReadyOnly !== false;
  let items: X402ListService[] = [];
  let live = false;

  try {
    const u = new URL(X402_LIST_SERVICES_URL);
    u.searchParams.set('limit', String(Math.min(50, Math.max(limit * 2, 24))));
    if (paymentReadyOnly) u.searchParams.set('payment_ready', 'true');
    if (options.category && options.category.toLowerCase() !== 'all') {
      u.searchParams.set('category', options.category);
    }
    const res = await fetcher(u.toString(), { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { data?: Array<Record<string, unknown>> };
    const rawList = Array.isArray(body?.data) ? body.data : [];
    items = rawList.map(normalizeX402ListService).filter((s): s is X402ListService => s !== null);
    live = true;
  } catch (err) {
    if (options.allowFallback === false) throw err;
    items = X402_LIST_OFFLINE_FALLBACK_SERVICES.slice();
    live = false;
  }

  const q = options.query?.trim().toLowerCase() || '';
  const cat = options.category?.trim().toLowerCase() || '';
  const allowedChains = Array.isArray(options.networksCaip2) && options.networksCaip2.length > 0
    ? new Set(options.networksCaip2.map((c) => c.toLowerCase()))
    : null;
  const maxPrice = typeof options.maxPriceUsd === 'number' && Number.isFinite(options.maxPriceUsd)
    ? options.maxPriceUsd
    : null;

  const filtered = items.filter((s) => {
    if (paymentReadyOnly && !s.paymentReady) return false;
    if (cat && cat !== 'all' && s.category.toLowerCase() !== cat) return false;
    if (maxPrice !== null && s.minPriceUsd !== null && s.minPriceUsd > maxPrice) return false;
    if (allowedChains) {
      const hasMatch = s.networksCaip2.some((c) => {
        const norm = c.toLowerCase();
        if (allowedChains.has(norm)) return true;
        if (norm.startsWith('solana:') && [...allowedChains].some((a) => a.startsWith('solana:'))) return true;
        return false;
      });
      if (!hasMatch) return false;
    }
    if (q) {
      const hay = `${s.name} ${s.description} ${s.category} ${s.baseUrl} ${s.networkNames.join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  return {
    services: filtered.slice(0, limit),
    live,
    sourceUrl: `${X402_LIST_BASE_URL}/state-of-x402`,
  };
}

// ---------------------------------------------------------------------------
// Dual-Rail Payment Policy Router (ChatGPT Wallet Fiat Token + Governed x402 Crypto)
// ---------------------------------------------------------------------------

export type PaymentRailKind = 'crypto-x402-governed' | 'fiat-tokenized-card' | 'human-takeover-web';

export interface DualRailPolicyConfig {
  agentDid: string;
  ownerDid: string;
  maxPerPaymentUsd: number;
  maxPerDayUsd: number;
  autoApproveMaxUsd: number;
  spentTodayUsd?: number;
  frozen?: boolean;
  allowedSellers?: string[];
  connectedChains?: string[];
  clientHost?: 'claude' | 'chatgpt' | 'codex' | 'browser' | 'desktop';
  fiatTokenizedWalletAvailable?: boolean;
}

export interface DualRailCheckoutRequest {
  merchantUrl: string;
  itemName: string;
  amountUsd: number;
  supportsX402?: boolean;
  preferredRail?: PaymentRailKind | 'auto';
  note?: string;
}

export interface DualRailCheckoutDecision {
  ok: boolean;
  decision: 'allow_autonomous' | 'require_human_approval' | 'deny';
  selectedRail: PaymentRailKind;
  code: string;
  reason: string;
  termsDigest: string;
  chatNotificationCannotSign: true;
  merchantHost: string;
  amountUsd: number;
  remainingDailyUsd: number;
  nextStepForUser: string;
}

export function routeDualRailCheckout(
  policy: DualRailPolicyConfig,
  req: DualRailCheckoutRequest,
): DualRailCheckoutDecision {
  // Never allow raw credit card PANs or CVVs anywhere in tool inputs
  const combinedInput = `${req.itemName || ''} ${req.note || ''} ${req.merchantUrl || ''}`;
  if (RAW_CARD_PAN_RE.test(combinedInput)) {
    throw new Error(`${COMMERCE_MCP_ERROR_CODES.DUAL_RAIL_CARD_PAN_FORBIDDEN}: Raw credit card numbers are strictly forbidden in agent tool inputs. Use ChatGPT Wallet tokenized cards or governed crypto x402 rails.`);
  }
  const safeUrl = assertSafeCommerceHttpsUrl(req.merchantUrl);
  const merchantHost = new URL(safeUrl).hostname.toLowerCase();
  const amountUsd = Number(req.amountUsd);
  const spentToday = Number(policy.spentTodayUsd ?? 0);
  const remainingDailyUsd = Math.max(0, Number((policy.maxPerDayUsd - spentToday).toFixed(4)));
  const termsDigest = createHash('sha256')
    .update(JSON.stringify({ agentDid: policy.agentDid, merchantHost, itemName: req.itemName, amountUsd }))
    .digest('hex');

  const selectedRail: PaymentRailKind = (() => {
    if (req.preferredRail && req.preferredRail !== 'auto') return req.preferredRail;
    if (req.supportsX402) return 'crypto-x402-governed';
    if (policy.fiatTokenizedWalletAvailable || policy.clientHost === 'chatgpt') return 'fiat-tokenized-card';
    return 'human-takeover-web';
  })();

  if (policy.frozen) {
    return {
      ok: false,
      decision: 'deny',
      selectedRail,
      code: COMMERCE_MCP_ERROR_CODES.AGENT_FROZEN,
      reason: 'Agent spending is currently frozen by the owner.',
      termsDigest,
      chatNotificationCannotSign: true,
      merchantHost,
      amountUsd,
      remainingDailyUsd,
      nextStepForUser: 'Unfreeze your agent in /launch/ or Agent OS Panel before retrying.',
    };
  }

  if (!Number.isFinite(amountUsd) || amountUsd <= 0) {
    return {
      ok: false,
      decision: 'deny',
      selectedRail,
      code: 'INVALID_AMOUNT',
      reason: 'Order amount must be a positive USD value.',
      termsDigest,
      chatNotificationCannotSign: true,
      merchantHost,
      amountUsd: 0,
      remainingDailyUsd,
      nextStepForUser: 'Inspect the merchant quote first to confirm the exact order price.',
    };
  }

  if (policy.maxPerPaymentUsd <= 0) {
    return {
      ok: false,
      decision: 'deny',
      selectedRail,
      code: COMMERCE_MCP_ERROR_CODES.READ_ONLY_AGENT,
      reason: 'This agent is configured in Read-Only mode ($0 spending cap).',
      termsDigest,
      chatNotificationCannotSign: true,
      merchantHost,
      amountUsd,
      remainingDailyUsd,
      nextStepForUser: 'Raise your per-order cap in Step 2 or complete checkout yourself.',
    };
  }

  if (amountUsd > policy.maxPerPaymentUsd) {
    return {
      ok: false,
      decision: 'deny',
      selectedRail,
      code: COMMERCE_MCP_ERROR_CODES.OVER_PAYMENT_LIMIT,
      reason: `$${amountUsd.toFixed(2)} exceeds your $${policy.maxPerPaymentUsd.toFixed(2)} per-order limit.`,
      termsDigest,
      chatNotificationCannotSign: true,
      merchantHost,
      amountUsd,
      remainingDailyUsd,
      nextStepForUser: 'Order blocked automatically by your hard per-order spending guardrail.',
    };
  }

  if (spentToday + amountUsd > policy.maxPerDayUsd) {
    return {
      ok: false,
      decision: 'deny',
      selectedRail,
      code: COMMERCE_MCP_ERROR_CODES.OVER_DAY_LIMIT,
      reason: `$${amountUsd.toFixed(2)} plus $${spentToday.toFixed(2)} spent today exceeds your $${policy.maxPerDayUsd.toFixed(2)} daily limit.`,
      termsDigest,
      chatNotificationCannotSign: true,
      merchantHost,
      amountUsd,
      remainingDailyUsd,
      nextStepForUser: 'Wait for the UTC daily cap reset or raise your daily limit.',
    };
  }

  // Fiat tokenized card (ChatGPT Wallet) and Web2 Human Takeover ALWAYS require explicit user confirmation
  if (selectedRail === 'fiat-tokenized-card') {
    return {
      ok: true,
      decision: 'require_human_approval',
      selectedRail,
      code: COMMERCE_MCP_ERROR_CODES.APPROVAL_REQUIRED,
      reason: `Within your $${policy.maxPerPaymentUsd} cap — hand off to tokenized card checkout (e.g., ChatGPT Wallet Face ID / biometric approval) so card details stay protected.`,
      termsDigest,
      chatNotificationCannotSign: true,
      merchantHost,
      amountUsd,
      remainingDailyUsd,
      nextStepForUser: 'Review items & total, then confirm with Face ID / biometric approval in your card wallet.',
    };
  }

  if (selectedRail === 'human-takeover-web') {
    return {
      ok: true,
      decision: 'require_human_approval',
      selectedRail,
      code: COMMERCE_MCP_ERROR_CODES.APPROVAL_REQUIRED,
      reason: `Standard Web2 storefront (${merchantHost}) — agent prepared the verified link and paused fail-closed before Place Order.`,
      termsDigest,
      chatNotificationCannotSign: true,
      merchantHost,
      amountUsd,
      remainingDailyUsd,
      nextStepForUser: `Open ${safeUrl} directly in your browser (or Agent OS Desktop Takeover) to complete payment safely.`,
    };
  }

  // Crypto x402 / WalletConnect CAIP-397 rail
  const allowlist = (policy.allowedSellers ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (allowlist.length > 0 && !allowlist.some((s) => merchantHost === s || merchantHost.endsWith(`.${s}`))) {
    return {
      ok: true,
      decision: 'require_human_approval',
      selectedRail,
      code: COMMERCE_MCP_ERROR_CODES.NEW_MERCHANT_APPROVAL_REQUIRED,
      reason: `Merchant "${merchantHost}" is not in your trusted allowlist yet — pausing for 5-minute human wallet approval.`,
      termsDigest,
      chatNotificationCannotSign: true,
      merchantHost,
      amountUsd,
      remainingDailyUsd,
      nextStepForUser: 'Approve & sign in your connected Concordium, MetaMask, or Solana wallet (chat alerts cannot sign).',
    };
  }

  if (amountUsd > policy.autoApproveMaxUsd) {
    return {
      ok: true,
      decision: 'require_human_approval',
      selectedRail,
      code: COMMERCE_MCP_ERROR_CODES.APPROVAL_REQUIRED,
      reason: `$${amountUsd.toFixed(2)} exceeds your $${policy.autoApproveMaxUsd.toFixed(2)} autonomous auto-approve threshold — 5-minute wallet approval required.`,
      termsDigest,
      chatNotificationCannotSign: true,
      merchantHost,
      amountUsd,
      remainingDailyUsd,
      nextStepForUser: 'Approve & sign in your connected wallet to release this payment.',
    };
  }

  return {
    ok: true,
    decision: 'allow_autonomous',
    selectedRail,
    code: 'UNDER_CAP_AUTONOMOUS_OK',
    reason: `$${amountUsd.toFixed(2)} at ${merchantHost} is within your autonomous cap ($${policy.autoApproveMaxUsd.toFixed(2)}) and daily budget.`,
    termsDigest,
    chatNotificationCannotSign: true,
    merchantHost,
    amountUsd,
    remainingDailyUsd,
    nextStepForUser: 'Ready for governed x402 / WalletConnect CAIP-397 settlement with signed DecisionReceipt.',
  };
}

// ---------------------------------------------------------------------------
// 1-Click Claude Desktop Extension (.mcpb) & ChatGPT / Codex Connector Builders
// ---------------------------------------------------------------------------

export interface CommerceConnectorConfig {
  agentName: string;
  agentSlug: string;
  agentDid: string;
  ownerDid: string;
  maxPerPaymentUsd: number;
  maxPerDayUsd: number;
  autoApproveMaxUsd: number;
  allowedSellers?: string[];
  connectedChains?: string[];
  hostedMcpUrl?: string;
}

export function buildClaudeMcpbManifest(cfg: CommerceConnectorConfig): Record<string, unknown> {
  const remoteUrl = buildHostedCommerceMcpUrl(cfg);
  return {
    dxt_version: '0.2',
    mcpb_version: '1.0',
    name: `agent-os-${cfg.agentSlug || 'shopping-agent'}`,
    display_name: `${cfg.agentName || 'Personal Shopping Agent'} (Agent OS Protocol)`,
    version: '6.6.0',
    description: `Non-custodial personal shopping & x402 commerce tools bound to ${cfg.agentDid} (max $${cfg.maxPerPaymentUsd}/order, $${cfg.maxPerDayUsd}/day, zero private keys stored).`,
    author: {
      name: 'Agent OS Protocol',
      url: 'https://agent-os-protocol.com/launch/',
    },
    license: 'Apache-2.0',
    server: {
      type: 'streamable-http',
      url: remoteUrl,
      stdio_fallback: {
        command: 'npx',
        args: ['-y', '@agent-os-protocol/concordium-commerce', 'commerce-mcp'],
        env: {
          AGENT_OS_AGENT_DID: cfg.agentDid,
          AGENT_OS_OWNER_DID: cfg.ownerDid,
          AGENT_OS_CONNECTED_CHAINS: (cfg.connectedChains ?? []).join(','),
          // Spend limits are NEVER embedded in downloadable manifests; Spend Control owns all live limits.
          AGENT_OS_CONNECTOR_MODE: 'read-only-discovery',
        },
      },
    },
    tools: [
      { name: 'discover_x402_services', description: 'Discover live verified x402-payable services filtered by connected wallet chains and spend caps.' },
      { name: 'get_state_of_x402', description: 'Read live x402 ecosystem health & pricing metrics from x402-list.com/state-of-x402.' },
      { name: 'inspect_storefront_quote', description: 'SSRF-guarded HTTPS product & HTTP 402 quote preflight.' },
      { name: 'evaluate_dual_rail_checkout', description: 'Evaluate spend caps and choose between tokenized fiat card (ChatGPT Wallet), governed x402 crypto, or Web2 Human Takeover.' },
      { name: 'check_spend_budget', description: 'Inspect current Agent ID, linked chains, remaining daily budget, and freeze state.' },
      { name: 'prove_buyer_eligibility', description: 'Check Concordium zero-knowledge buyer proof readiness (18+, EU residence, sanctions) with zero PII.' },
    ],
    security: {
      custodialKeys: false,
      embedsApiKeys: false,
      chatNotificationCannotSign: true,
    },
  };
}

export function buildHostedCommerceMcpUrl(cfg: CommerceConnectorConfig): string {
  const base = cfg.hostedMcpUrl || HOSTED_COMMERCE_MCP_URL;
  const u = new URL(base);
  u.searchParams.set('agentDid', cfg.agentDid);
  // URL query parameters carry discovery hints only — never live spending authority or secrets.
  if (cfg.connectedChains && cfg.connectedChains.length > 0) {
    u.searchParams.set('chains', cfg.connectedChains.join(','));
  }
  return u.toString();
}

export function buildClientConnectSnippets(cfg: CommerceConnectorConfig): {
  hostedMcpUrl: string;
  claudeCodeCommand: string;
  codexCliCommand: string;
  chatgptAppSteps: string[];
  claudeDesktopSteps: string[];
} {
  const hostedMcpUrl = buildHostedCommerceMcpUrl(cfg);
  return {
    hostedMcpUrl,
    claudeCodeCommand: `claude mcp add --transport http agent-os-shopping "${hostedMcpUrl}"`,
    codexCliCommand: `codex mcp add agent-os-shopping --url "${hostedMcpUrl}"`,
    chatgptAppSteps: [
      'Open ChatGPT → Settings → Apps (or Connectors) → Add Custom Connector.',
      `Paste the Agent OS Commerce MCP URL: ${hostedMcpUrl}`,
      'Save & start shopping — ChatGPT uses your Agent OS spend caps for x402 crypto services and ChatGPT Wallet for Visa/Mastercard checkouts.',
    ],
    claudeDesktopSteps: [
      'Click "Download Claude Desktop Extension (.mcpb.json)" in Step 4, or open Claude Desktop → Settings → Connectors → Add Custom Connector.',
      `Paste ${hostedMcpUrl} (zero API keys needed — uses your existing Claude subscription!).`,
      'Ask Claude: "Find verified x402 data services under $0.05 on Base and check my shopping budget."',
    ],
  };
}

// ---------------------------------------------------------------------------
// AgentOsCommerceMcpServer (MCP 2025-03-26 JSON-RPC 2.0 — stdio + Streamable HTTP)
// ---------------------------------------------------------------------------

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export class AgentOsCommerceMcpServer {
  private readonly policy: DualRailPolicyConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly sessionId: string;
  private readonly marketplaceServicesProvider?: () => X402ServiceListing[];
  private readonly marketplaceOrigin: string;
  private readonly authority?: SpendControlAuthority;
  private readonly autonomousPayer?: ConcordiumAutonomousPayer;
  private readonly hostedExecutor?: (input: {
    budgetId: string;
    serviceSlug: string;
    prompt: string;
    agentName?: string;
    style?: string;
    intentId?: string;
  }) => Promise<{ status: number; data: any }>;
  private readonly boundBudgetId?: string;
  private readonly connectorId: string;

  constructor(
    policy: DualRailPolicyConfig,
    options?: {
      fetchImpl?: typeof fetch;
      sessionId?: string;
      marketplaceServicesProvider?: () => X402ServiceListing[];
      marketplaceOrigin?: string;
      authority?: SpendControlAuthority;
      orderEngine?: AuthoritativeOrderEngine;
      autonomousPayer?: ConcordiumAutonomousPayer;
      hostedExecutor?: (input: {
        budgetId: string;
        serviceSlug: string;
        prompt: string;
        agentName?: string;
        style?: string;
        intentId?: string;
      }) => Promise<{ status: number; data: any }>;
      budgetId?: string;
      /** Alias accepted for backwards compatibility with callers passing boundBudgetId. */
      boundBudgetId?: string;
      connectorId?: string;
    },
  ) {
    this.policy = {
      ...policy,
      spentTodayUsd: Number(policy.spentTodayUsd ?? 0),
      allowedSellers: Array.isArray(policy.allowedSellers) ? [...policy.allowedSellers] : [],
      connectedChains: Array.isArray(policy.connectedChains) ? [...policy.connectedChains] : ['ccd:mainnet'],
    };
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.sessionId = options?.sessionId ?? `aos_cmcp_${randomUUID().slice(0, 12)}`;
    this.marketplaceServicesProvider = options?.marketplaceServicesProvider;
    this.marketplaceOrigin = (options?.marketplaceOrigin || 'https://lobby.agent-os-protocol.com').replace(/\/$/, '');
    this.authority = options?.authority ?? (options?.orderEngine ? new LocalSpendControlAuthority(options.orderEngine) : undefined);
    this.autonomousPayer = options?.autonomousPayer;
    this.hostedExecutor = options?.hostedExecutor;
    this.boundBudgetId = (options?.budgetId || options?.boundBudgetId || '').trim() || undefined;
    this.connectorId = options?.connectorId?.trim() || 'commerce-mcp-paired';
  }

  getSessionId(): string {
    return this.sessionId;
  }

  listTools() {
    return [
      {
        name: 'discover_x402_services',
        description: 'Discover live x402-payable AI services from the verified Agent OS Marketplace (Concordium Mainnet, ETH, BNB, Base, Solana) AND x402-list.com filtered by keyword, category, connected wallet chains, and your agent spend cap.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Optional keyword search (e.g. "avatar", "image", "cbom", "research", "logo", "solana")' },
            category: { type: 'string', description: 'Optional category filter (All, image-avatars, security-cbom, research, Data, AI, Crypto, Search)' },
            max_price_usd: { type: 'number', description: 'Maximum price per call in USD (defaults to agent maxPerPaymentUsd)' },
            match_connected_chains: { type: 'boolean', description: 'Filter to services supporting your connected wallet chains' },
            limit: { type: 'integer', description: 'Max services to return (1-25, default 10)' },
          },
        },
      },
      {
        name: 'get_state_of_x402',
        description: 'Return live ecosystem metrics (total services, endpoints, 24h uptime, median price) from x402-list.com/state-of-x402.',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'inspect_storefront_quote',
        description: 'SSRF-guarded read-only inspection of a public HTTPS storefront or x402 endpoint to check HTTP 402 payment quotes and buyer requirements.',
        inputSchema: {
          type: 'object',
          required: ['url'],
          properties: {
            url: { type: 'string', description: 'Public HTTPS URL of the merchant or x402 service' },
          },
        },
      },
      {
        name: 'evaluate_dual_rail_checkout',
        description: 'Evaluate a purchase against Agent OS spend caps and route cleanly between governed x402 crypto, tokenized fiat card (ChatGPT Wallet), or Web2 Human Takeover. Never accepts raw credit card numbers.',
        inputSchema: {
          type: 'object',
          required: ['merchant_url', 'item_name', 'amount_usd'],
          properties: {
            merchant_url: { type: 'string' },
            item_name: { type: 'string' },
            amount_usd: { type: 'number' },
            supports_x402: { type: 'boolean' },
            preferred_rail: { type: 'string', enum: ['auto', 'crypto-x402-governed', 'fiat-tokenized-card', 'human-takeover-web'] },
            note: { type: 'string' },
          },
        },
      },
      {
        name: 'check_spend_budget',
        description: 'Inspect this agent DID, connected multi-chain wallets, per-order/daily USD limits, auto-approve threshold, and freeze state.',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'prove_buyer_eligibility',
        description: 'Verify Concordium zero-knowledge buyer eligibility readiness for x402 buyer-requirements (adult, eu-residence, eu-nationality, id-document-valid, outside-embargo) with zero PII disclosure.',
        inputSchema: {
          type: 'object',
          properties: {
            required_facts: {
              type: 'array',
              items: { type: 'string', enum: ['adult', 'eu-residence', 'eu-nationality', 'id-document-valid', 'outside-embargo'] },
            },
          },
        },
      },
      ...(this.authority && this.boundBudgetId
        ? [
            {
              name: 'check_agent_allowance',
              description: 'Read-only inspection of the live Spend Control policy, open holds, settled spend, and remaining daily/total/order allowance for this paired agent budget.',
              inputSchema: {
                type: 'object',
                properties: {
                  budget_id: { type: 'string', description: 'Optional budget ID (defaults to bound paired budgetId)' },
                },
              },
            },
            {
              name: 'check_approval_status',
              description: 'Read-only status check on a pending out-of-band owner approval ticket.',
              inputSchema: {
                type: 'object',
                required: ['order_id'],
                properties: {
                  order_id: { type: 'string', description: 'Order ID returned when Spend Control required owner approval' },
                },
              },
            },
            {
              name: 'get_order_status',
              description: 'Read-only inspection of an order lifecycle state (quoted, approval_pending, reserved, submitted, recovery_pending, paid_delivery_pending, delivered) and private delivery metadata.',
              inputSchema: {
                type: 'object',
                required: ['order_id'],
                properties: {
                  order_id: { type: 'string', description: 'Authoritative order ID' },
                },
              },
            },
            ...(this.autonomousPayer || this.hostedExecutor
              ? [
                  {
                    name: 'pay_x402_service',
                    description: 'Execute a governed x402 purchase through the paired Spend Control authority (using your Hosted Mainnet Balance or paired Dedicated Payer). Never self-approves: returns approval_required with an out-of-band owner review URL whenever the signed Spend Control policy requires owner review.',
                    inputSchema: {
                      type: 'object',
                      required: ['service', 'network', 'asset'],
                      properties: {
                        service: { type: 'string', description: 'Service slug (e.g. "my-avatar-studio") or full HTTPS x402 service URL' },
                        network: { type: 'string', description: 'Exact CAIP-2 network (e.g. "ccd:mainnet" or "ccd:testnet")' },
                        asset: { type: 'string', description: 'Exact asset symbol (e.g. "CCD", "EURQ", "USDC")' },
                        input: { type: 'object', description: 'Service input brief (e.g. { agentName, prompt, style })' },
                        idempotency_key: { type: 'string', description: 'Optional caller idempotency key to prevent duplicate charges on retries' },
                      },
                    },
                  },
                ]
              : []),
          ]
        : []),
    ];
  }

  async handleRequest(req: JsonRpcRequest): Promise<JsonRpcResponse> {
    const id = req.id ?? null;
    try {
      if (req.method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: {
              name: 'agent-os-commerce-mcp',
              version: '6.6.0',
            },
          },
        };
      }
      if (req.method === 'notifications/initialized' || req.method === 'ping') {
        return { jsonrpc: '2.0', id, result: { ok: true } };
      }
      if (req.method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: this.listTools() } };
      }
      if (req.method === 'tools/call') {
        const params = req.params ?? {};
        const name = String(params.name ?? '');
        const args = (params.arguments && typeof params.arguments === 'object'
          ? params.arguments
          : {}) as Record<string, unknown>;
        const out = await this.callTool(name, args);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
            structuredContent: out,
          },
        };
      }
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${req.method}` } };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (name === 'discover_x402_services') {
      const matchChains = Boolean(args.match_connected_chains);
      const maxPriceUsd = typeof args.max_price_usd === 'number'
        ? args.max_price_usd
        : (this.policy.maxPerPaymentUsd > 0 ? this.policy.maxPerPaymentUsd : undefined);
      const limit = Math.max(1, Math.min(25, typeof args.limit === 'number' ? args.limit : 10));
      const q = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
      const cat = typeof args.category === 'string' ? args.category.trim().toLowerCase() : '';
      const allowedChains = matchChains && Array.isArray(this.policy.connectedChains) && this.policy.connectedChains.length > 0
        ? new Set(this.policy.connectedChains.map((c) => normalizeMerchantChain(c)))
        : null;

      // 1. Prioritize live verified Agent OS Marketplace x402 services (Concordium Mainnet, ETH, BNB, Base, Solana)
      const marketplaceMatches: X402ListService[] = [];
      if (this.marketplaceServicesProvider) {
        const spot = await getLiveX402SpotPrices({ fetchImpl: this.fetchImpl }).catch(() => null);
        const localSvcs = this.marketplaceServicesProvider()
          .filter((s) => s.status === 'active' && s.backendReady)
          .map((s) => (spot ? applySpotPricesToListing(s, spot) : s));
        for (const s of localSvcs) {
          const minUsd = Math.min(...s.paymentRails.map((r) => r.amountUsdEstimate));
          if (maxPriceUsd !== undefined && minUsd > maxPriceUsd) continue;
          if (cat && cat !== 'all' && !s.category.toLowerCase().includes(cat) && !(cat === 'ai' && (s.category === 'image-avatars' || s.category === 'research'))) {
            continue;
          }
          if (allowedChains) {
            const chainOk = s.paymentRails.some((r) => {
              const norm = normalizeMerchantChain(r.chain);
              if (allowedChains.has(norm)) return true;
              if (norm.startsWith('solana:') && [...allowedChains].some((c) => c.startsWith('solana:'))) return true;
              return false;
            });
            if (!chainOk) continue;
          }
          if (q) {
            const hay = `${s.slug} ${s.title} ${s.description} ${s.category} ${s.agentName} ${s.agentRoleId} image avatar ai png ${s.paymentRails.map((r) => `${r.networkName} ${r.asset} ${r.chain}`).join(' ')}`.toLowerCase();
            const tokens = q.split(/\s+/).filter(Boolean);
            const matchesQuery = hay.includes(q) || tokens.some((tok) => tok.length >= 3 && hay.includes(tok));
            if (!matchesQuery) continue;
          }
          const formatUsd = (v: number) => (v < 0.1 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`);
          marketplaceMatches.push({
            slug: s.slug,
            name: s.title,
            description: `${s.description} [Agent OS Verified Marketplace · ${s.paymentRails.map((r) => `${r.amountDisplay} ${r.asset} (~${formatUsd(r.amountUsdEstimate)}, ${r.networkName})`).join(', ')}]`,
            baseUrl: `${this.marketplaceOrigin}/x402/services/${encodeURIComponent(s.slug)}`,
            category: s.category,
            verified: s.verified,
            paymentReady: true,
            minPriceUsd: minUsd,
            networksCaip2: [...new Set(s.paymentRails.map((r) => r.chain))],
            networkNames: [...new Set(s.paymentRails.map((r) => r.networkName))],
            uptime24h: 100,
            avgResponseTimeMs: 120,
          });
        }
      }

      const res = await fetchX402ListServices({
        query: typeof args.query === 'string' ? args.query : undefined,
        category: typeof args.category === 'string' ? args.category : undefined,
        networksCaip2: matchChains ? this.policy.connectedChains : undefined,
        maxPriceUsd,
        paymentReadyOnly: true,
        limit,
        fetchImpl: this.fetchImpl,
        allowFallback: true,
      });

      const seenSlugs = new Set(marketplaceMatches.map((m) => m.slug));
      const merged = [
        ...marketplaceMatches,
        ...res.services.filter((s) => !seenSlugs.has(s.slug)),
      ].slice(0, limit);

      return {
        ok: true,
        live: res.live || marketplaceMatches.length > 0,
        source: marketplaceMatches.length > 0
          ? `Agent OS Verified x402 Services (https://agent-os-protocol.com/services/) + ${res.sourceUrl}`
          : res.sourceUrl,
        verifiedAgentOsCount: marketplaceMatches.length,
        count: merged.length,
        services: merged,
      };
    }

    if (name === 'get_state_of_x402') {
      const stats = await fetchX402ListStats({ fetchImpl: this.fetchImpl, allowFallback: true });
      return { ok: true, stats };
    }

    if (name === 'inspect_storefront_quote') {
      const safeUrl = assertSafeCommerceHttpsUrl(String(args.url ?? ''));
      const res = await this.fetchImpl(safeUrl, { headers: { Accept: 'application/json,text/html' } });
      if (res.status === 402) {
        const quote = await res.json().catch(() => ({}));
        return { ok: true, url: safeUrl, status: 402, protocol: 'x402', quote };
      }
      const text = (await res.text()).slice(0, 64_000);
      const title = text.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim() ?? '';
      return { ok: true, url: safeUrl, status: res.status, protocol: 'https', title };
    }

    if (name === 'evaluate_dual_rail_checkout') {
      const decision = routeDualRailCheckout(this.policy, {
        merchantUrl: String(args.merchant_url ?? ''),
        itemName: String(args.item_name ?? 'Order'),
        amountUsd: Number(args.amount_usd ?? 0),
        supportsX402: Boolean(args.supports_x402),
        preferredRail: (typeof args.preferred_rail === 'string' ? args.preferred_rail : 'auto') as PaymentRailKind | 'auto',
        note: typeof args.note === 'string' ? args.note : undefined,
      });
      return { ...decision };
    }

    if (name === 'check_spend_budget') {
      const spent = Number(this.policy.spentTodayUsd ?? 0);
      const allowlist = this.policy.allowedSellers ?? [];
      return {
        ok: true,
        authorityState: 'read_only_unapproved_draft',
        spendingAuthorized: false,
        agentDid: this.policy.agentDid,
        ownerDid: this.policy.ownerDid,
        frozen: Boolean(this.policy.frozen),
        maxPerPaymentUsd: this.policy.maxPerPaymentUsd,
        maxPerDayUsd: this.policy.maxPerDayUsd,
        autoApproveMaxUsd: this.policy.autoApproveMaxUsd,
        spentTodayUsd: spent,
        remainingDailyUsd: Math.max(0, Number((this.policy.maxPerDayUsd - spent).toFixed(4))),
        connectedChains: this.policy.connectedChains ?? [],
        allowedSellers: allowlist,
        sellerPolicy: allowlist.length > 0 ? 'allowlist_enforced' : 'explicit_seller_selection_required',
        sellerPolicyExplanation: allowlist.length > 0
          ? `Restricted strictly to ${allowlist.length} allowlisted seller domain(s) (read-only connector draft; live spending requires a signed Spend Control policy).`
          : 'No sellers authorized. A blank seller list never grants wildcard spending permission — configure and sign Spend Control first.',
        chatNotificationCannotSign: true,
      };
    }

    if (name === 'prove_buyer_eligibility') {
      const allowedFacts = new Set(['adult', 'eu-residence', 'eu-nationality', 'id-document-valid', 'outside-embargo']);
      const requested = Array.isArray(args.required_facts)
        ? args.required_facts.map(String).filter((f) => allowedFacts.has(f))
        : ['adult', 'outside-embargo'];
      const hasConcordium = (this.policy.connectedChains ?? []).some((c) => c.startsWith('ccd:')) || this.policy.ownerDid.startsWith('did:ccd:');
      return {
        ok: hasConcordium,
        zeroPiiDisclosed: true,
        ownerDid: this.policy.ownerDid,
        requestedFacts: requested,
        concordiumZkpReady: hasConcordium,
        message: hasConcordium
          ? `Concordium Web3 ID ready to generate zero-knowledge proofs for [${requested.join(', ')}] without revealing raw name or address.`
          : 'Connect a Concordium ID Wallet in https://agent-os-protocol.com/launch/ to prove age/residency/sanctions with zero PII.',
      };
    }

    if (name === 'check_agent_allowance') {
      if (!this.authority || !this.boundBudgetId) {
        return { ok: false, code: 'PAIRED_BUDGET_REQUIRED', reason: 'Read-only discovery connector has no paired Spend Control budget.' };
      }
      const targetBudgetId = typeof args.budget_id === 'string' && args.budget_id.trim() ? args.budget_id.trim() : this.boundBudgetId;
      if (targetBudgetId !== this.boundBudgetId) {
        return { ok: false, code: 'BUDGET_SCOPE_MISMATCH', reason: 'Connector is restricted strictly to its bound budgetId.' };
      }
      const summary = await this.authority.getBudgetSummary(targetBudgetId);
      if (!summary) {
        return { ok: false, code: 'ORDER_BUDGET_NOT_REGISTERED', reason: `Budget "${targetBudgetId}" not found.` };
      }
      return {
        ok: true,
        budgetId: summary.budget.budgetId,
        policyVersion: summary.budget.policy.version,
        policyDigest: summary.budget.policy.policyDigest,
        approvalMode: summary.budget.policy.approvalMode,
        network: summary.budget.policy.network,
        payerAddress: summary.budget.policy.payerAddress,
        asset: summary.budget.policy.asset,
        feeAsset: summary.budget.policy.feeAsset,
        frozen: summary.budget.frozen,
        revoked: summary.budget.revoked,
        dailyCommittedAtomic: summary.budget.dailyCommittedAtomic,
        totalCommittedAtomic: summary.budget.totalCommittedAtomic,
        distinctCommittedOrders: summary.budget.distinctCommittedOrders,
        openHolds: summary.openHolds,
        remainingDailyAtomic: summary.remainingDailyAtomic,
        remainingTotalAtomic: summary.remainingTotalAtomic,
        remainingOrderCount: summary.remainingOrderCount,
        limits: summary.budget.policy.limits,
      };
    }

    if (name === 'check_approval_status' || name === 'get_order_status') {
      if (!this.authority || !this.boundBudgetId) {
        return { ok: false, code: 'PAIRED_BUDGET_REQUIRED', reason: 'Read-only discovery connector has no paired Spend Control budget.' };
      }
      const orderId = String(args.order_id ?? '').trim();
      if (!orderId) return { ok: false, code: 'ORDER_ID_REQUIRED', reason: 'order_id is required.' };
      const order = await this.authority.getOrderStatus(orderId);
      if (!order || order.budgetId !== this.boundBudgetId) {
        return { ok: false, code: 'ORDER_NOT_FOUND', reason: `Order "${orderId}" not found in bound budget.` };
      }
      return {
        ok: true,
        orderId: order.orderId,
        status: order.status,
        decisionActor: order.decisionActor,
        decisionReason: order.decisionReason,
        serviceSlug: order.quote.serviceSlug,
        network: order.quote.network,
        assetId: order.quote.assetId,
        purchaseAtomic: order.quote.purchaseAtomic,
        buyerFeeAtomic: order.quote.buyerFeeAtomic,
        approvalChallenge: order.approvalChallenge
          ? {
              challengeId: order.approvalChallenge.challengeId,
              expiresAt: order.approvalChallenge.expiresAt,
              consumed: order.approvalChallenge.consumed,
            }
          : undefined,
        settlement: order.settlement,
        delivery: order.delivery
          ? {
              artifactSha256: order.delivery.artifactSha256,
              contentType: order.delivery.contentType,
              byteLength: order.delivery.byteLength,
              deliveredAt: order.delivery.deliveredAt,
              retrievalExpiresAt: order.delivery.retrievalExpiresAt,
              publicAgentCardOptIn: order.delivery.publicAgentCardOptIn,
            }
          : undefined,
        recoveryNote: order.recoveryNote,
      };
    }

    if (name === 'pay_x402_service') {
      if (!this.authority || !this.boundBudgetId || (!this.autonomousPayer && !this.hostedExecutor)) {
        return {
          ok: false,
          code: 'PAIRED_PAYER_REQUIRED',
          reason: 'Autonomous x402 payment requires a paired Spend Control profile (Hosted Mainnet Balance or Dedicated Payer). Unauthenticated hosted MCP is strictly read-only.',
        };
      }
      const service = String(args.service ?? '').trim();
      const network = String(args.network ?? '').trim();
      const asset = String(args.asset ?? '').trim();
      if (!service || !network || !asset) {
        return { ok: false, code: 'INVALID_INPUT', reason: 'service, network, and asset are all explicitly required.' };
      }

      // Route hosted_balance budgets straight to hosted execution with ZERO customer dedicated payer key!
      const summary = await this.authority.getBudgetSummary(this.boundBudgetId);
      const liveFundingSource = summary?.budget.policy.fundingSource ?? 'dedicated_payer';
      if (liveFundingSource === 'hosted_balance') {
        if (!this.hostedExecutor) {
          return {
            ok: false,
            code: 'HOSTED_EXECUTOR_UNAVAILABLE',
            reason: 'Active budget uses Hosted Mainnet Balance; pair this client with a hosted profile to execute without a local payer key.',
          };
        }
        const rawInput = (args.input && typeof args.input === 'object' ? args.input : {}) as Record<string, unknown>;
        const hostedRes = await this.hostedExecutor({
          budgetId: this.boundBudgetId,
          serviceSlug: service,
          prompt: String(rawInput.prompt ?? ''),
          agentName: typeof rawInput.agentName === 'string' ? rawInput.agentName : undefined,
          style: typeof rawInput.style === 'string' ? rawInput.style : undefined,
          intentId: typeof args.idempotency_key === 'string' ? args.idempotency_key : undefined,
        });
        const task = hostedRes.data?.task;
        const ord = hostedRes.data?.order;
        if (task?.status === 'delivered') {
          return {
            ok: true,
            status: 'delivered',
            fundingSource: 'hosted_balance',
            taskId: task.taskId,
            orderId: task.orderId ?? ord?.orderId,
            settlementRoute: task.settlementRoute,
            txHash: task.payoutTxHash,
            internalPaymentId: task.internalPaymentId,
            delivery: {
              isPrivate: true,
              artifactSha256: task.deliverySha256,
              contentType: task.deliveryContentType,
              byteLength: task.deliveryBytesLength,
              deliveredAt: task.completedAt,
              retrievalNote: 'Private deliverable stored securely for the owner in My orders (access credentials omitted from model context).',
            },
          };
        }
        if (task?.status === 'waiting_approval') {
          return {
            ok: true,
            status: 'approval_required',
            fundingSource: 'hosted_balance',
            taskId: task.taskId,
            orderId: task.orderId,
            reason: task.statusDetail,
            approvalUrl: `${this.marketplaceOrigin.replace('lobby.', '')}/launch/?approveOrder=${encodeURIComponent(task.orderId || '')}`,
          };
        }
        return {
          ok: Boolean(hostedRes.data?.ok),
          status: task?.status ?? 'failed',
          fundingSource: 'hosted_balance',
          taskId: task?.taskId,
          orderId: task?.orderId,
          code: hostedRes.data?.code,
          reason: task?.statusDetail ?? hostedRes.data?.error ?? 'Hosted order execution did not complete.',
        };
      }

      if (!this.autonomousPayer) {
        return {
          ok: false,
          code: 'DEDICATED_SIGNER_REQUIRED',
          reason: 'Active budget uses Dedicated Payer; unlock your local Concordium vault/signer to sign dedicated transfers.',
        };
      }
      const res = await this.autonomousPayer.executePurchase({
        budgetId: this.boundBudgetId,
        serviceSlugOrUrl: service,
        lobbyOrigin: this.marketplaceOrigin,
        selectedNetwork: network,
        selectedAsset: asset,
        input: (args.input && typeof args.input === 'object' ? args.input : {}) as Record<string, unknown>,
        connectorId: this.connectorId,
        idempotencyKey: typeof args.idempotency_key === 'string' ? args.idempotency_key : undefined,
      });
      // Blocker #8: Never expose raw private retrieval tokens, access tokens, or ?token= URLs to the model!
      if (res.status === 'delivered') {
        return {
          ok: true,
          status: 'delivered',
          orderId: res.order.orderId,
          txHash: res.txHash,
          delivery: {
            isPrivate: true,
            artifactId: res.artifactId,
            artifactSha256: res.order.delivery?.artifactSha256,
            contentType: res.order.delivery?.contentType,
            byteLength: res.order.delivery?.byteLength,
            deliveredAt: res.order.delivery?.deliveredAt,
            retrievalNote: 'Private deliverable stored securely for the owner (access credentials omitted from model context).',
          },
        };
      }
      if (res.status === 'approval_required') {
        return {
          ok: true,
          status: 'approval_required',
          code: res.code,
          reason: res.reason,
          orderId: res.order.orderId,
          approvalUrl: res.approvalUrl,
        };
      }
      return {
        ok: false,
        status: res.status,
        code: res.code,
        reason: res.reason,
        orderId: res.order?.orderId,
        txHash: res.txHash,
      };
    }

    throw new Error(`Unknown commerce MCP tool: "${name}"`);
  }
}
