// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Live factual USD spot-price oracle for x402 multi-chain payment rails
 * (CCD, ETH, BNB, SOL, POL, EURQ, USDC, USDT, USDR).
 *
 * Fetches real market spot prices from CoinGecko's public simple-price endpoint
 * with a 5-minute in-memory TTL cache so quotes, `/marketplace/`, `/launch/`, and
 * Claude/ChatGPT MCP (`discover_x402_services`) show factual USD equivalents instead
 * of stale hardcoded guesses. Fails gracefully if offline without fabricating prices.
 */

import type { X402PaymentRail, X402ServiceListing } from './x402-service-merchant.js';

export interface X402SpotPriceSnapshot {
  source: 'coingecko' | 'stablecoin-par-only';
  fetchedAt: string;
  pricesUsd: Record<string, number>;
}

const COINGECKO_SIMPLE_PRICE_URL =
  'https://api.coingecko.com/api/v3/simple/price?ids=concordium,ethereum,binancecoin,solana,matic-network,usd-coin,tether,euro-coin&vs_currencies=usd';

const CACHE_TTL_MS = 5 * 60 * 1000;

let cachedSnapshot: { expiresAt: number; data: X402SpotPriceSnapshot } | null = null;
let inflightFetch: Promise<X402SpotPriceSnapshot> | null = null;

function stablecoinParSnapshot(): X402SpotPriceSnapshot {
  return {
    source: 'stablecoin-par-only',
    fetchedAt: new Date().toISOString(),
    pricesUsd: {
      USDC: 1,
      USDT: 1,
      USDR: 1,
    },
  };
}

export async function getLiveX402SpotPrices(options: {
  fetchImpl?: typeof fetch;
  forceRefresh?: boolean;
  timeoutMs?: number;
} = {}): Promise<X402SpotPriceSnapshot> {
  const now = Date.now();
  if (!options.forceRefresh && !options.fetchImpl && cachedSnapshot && cachedSnapshot.expiresAt > now) {
    return cachedSnapshot.data;
  }
  if (!options.forceRefresh && !options.fetchImpl && inflightFetch) {
    return cachedSnapshot ? cachedSnapshot.data : inflightFetch;
  }

  const run = async (): Promise<X402SpotPriceSnapshot> => {
    const fetcher = options.fetchImpl ?? fetch;
    const timeoutMs = options.timeoutMs ?? 1500;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetcher(COINGECKO_SIMPLE_PRICE_URL, {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!res.ok) return cachedSnapshot?.data ?? stablecoinParSnapshot();
      const raw = (await res.json().catch(() => null)) as Record<string, { usd?: number }> | null;
      if (!raw || typeof raw !== 'object') return cachedSnapshot?.data ?? stablecoinParSnapshot();

      const pricesUsd: Record<string, number> = {
        USDC: Number(raw['usd-coin']?.usd) || 1,
        USDT: Number(raw.tether?.usd) || 1,
        USDR: 1,
      };
      if (Number.isFinite(raw.concordium?.usd) && Number(raw.concordium.usd) > 0) pricesUsd.CCD = Number(raw.concordium.usd);
      if (Number.isFinite(raw.ethereum?.usd) && Number(raw.ethereum.usd) > 0) pricesUsd.ETH = Number(raw.ethereum.usd);
      if (Number.isFinite(raw.binancecoin?.usd) && Number(raw.binancecoin.usd) > 0) pricesUsd.BNB = Number(raw.binancecoin.usd);
      if (Number.isFinite(raw.solana?.usd) && Number(raw.solana.usd) > 0) pricesUsd.SOL = Number(raw.solana.usd);
      if (Number.isFinite(raw['matic-network']?.usd) && Number(raw['matic-network'].usd) > 0) {
        pricesUsd.POL = Number(raw['matic-network'].usd);
        pricesUsd.MATIC = Number(raw['matic-network'].usd);
      }
      if (Number.isFinite(raw['euro-coin']?.usd) && Number(raw['euro-coin'].usd) > 0) {
        pricesUsd.EURQ = Number(raw['euro-coin'].usd);
        pricesUsd.EURC = Number(raw['euro-coin'].usd);
      }

      const snapshot: X402SpotPriceSnapshot = {
        source: 'coingecko',
        fetchedAt: new Date().toISOString(),
        pricesUsd,
      };
      if (!options.fetchImpl) {
        cachedSnapshot = { expiresAt: Date.now() + CACHE_TTL_MS, data: snapshot };
      }
      return snapshot;
    } catch {
      return cachedSnapshot?.data ?? stablecoinParSnapshot();
    } finally {
      clearTimeout(timer);
      if (!options.fetchImpl) inflightFetch = null;
    }
  };

  if (!options.fetchImpl) {
    inflightFetch = run();
    // Stale-while-revalidate: if we already have a previous snapshot, return it immediately
    // in 0ms while CoinGecko refreshes asynchronously in the background.
    if (!options.forceRefresh && cachedSnapshot) {
      void inflightFetch.catch(() => {});
      return cachedSnapshot.data;
    }
    return inflightFetch;
  }
  return run();
}

export function computeFactualUsdEstimate(
  amountDisplay: string,
  asset: string,
  spot: X402SpotPriceSnapshot,
): { amountUsdEstimate: number | null; unitPriceUsd: number | null } {
  const num = Number(amountDisplay);
  const unit = spot.pricesUsd[String(asset || '').toUpperCase()];
  if (!Number.isFinite(num) || num <= 0 || !Number.isFinite(unit) || unit <= 0) {
    return { amountUsdEstimate: null, unitPriceUsd: null };
  }
  const usd = num * unit;
  const rounded = usd < 0.1 ? Number(usd.toFixed(6)) : Number(usd.toFixed(4));
  return { amountUsdEstimate: rounded, unitPriceUsd: unit };
}

export function applySpotPricesToRails(
  rails: X402PaymentRail[],
  spot: X402SpotPriceSnapshot,
): Array<X402PaymentRail & { unitPriceUsd?: number; usdPriceSource?: string; usdPriceUpdatedAt?: string }> {
  return rails.map((r) => {
    const { amountUsdEstimate, unitPriceUsd } = computeFactualUsdEstimate(r.amountDisplay, r.asset, spot);
    if (amountUsdEstimate !== null && unitPriceUsd !== null) {
      return {
        ...r,
        amountUsdEstimate,
        unitPriceUsd,
        usdPriceSource: spot.source,
        usdPriceUpdatedAt: spot.fetchedAt,
      };
    }
    return { ...r };
  });
}

export function applySpotPricesToListing(
  svc: X402ServiceListing,
  spot: X402SpotPriceSnapshot,
): X402ServiceListing {
  return {
    ...svc,
    paymentRails: applySpotPricesToRails(svc.paymentRails, spot),
  };
}
