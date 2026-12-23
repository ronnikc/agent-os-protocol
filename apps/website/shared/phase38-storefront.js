// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 38 Sprints 38.0.4, 38.0.5, 38.0.6 — Storefront UX & Safety Controllers
 * (`/launch/`, `/marketplace/`, `/services/`).
 *
 * Pure, CSP-safe ESM helpers with zero third-party imports:
 *  - 38.0.4 Launch: 4-tile task hub, Browse-Only `$0` default, 3-step owner->payer->confirm tracker, secret-free resume banner.
 *  - 38.0.5 Marketplace: 4 discovery tiles, editable example jobs, 4-step Creator wizard with strictly disconnected dry run, R-23 unwrap.
 *  - 38.0.6 Services: wallet-free Free Preview, unified Checkout Review (all 6 mandatory fields), double-tap idempotency guard,
 *    mobile draft preservation, Forge via Fizzl Pay (Pilot) card, R-23 unwrap.
 */

export const LAUNCH_TASK_TILES = Object.freeze([
  { id: 'try-service', title: 'Try a service', summary: 'Inspect a free sample before spending anything.', href: '/services/' },
  { id: 'create-agent', title: 'Create an agent', summary: 'Name your agent, set Browse-Only $0 limits, and connect safely.', href: '#step-1-identity' },
  { id: 'manage-wallet', title: 'Connect or manage wallet', summary: 'Open your isolated Agent Wallet or pair a dedicated payer.', href: 'https://wallet.agent-os-protocol.com/' },
  { id: 'explore-marketplace', title: 'Explore Marketplace', summary: 'Browse specialists, skill packs, or offer your own agent service.', href: '/marketplace/' },
]);

export const LAUNCH_RESUME_KEY = 'agent_os_launch_resume_v1';

export function saveLaunchResumeProgress(storage, { lastStep = 'connect', selectedTask = '', agentName = '' } = {}) {
  const safe = {
    schema: 'agent-os-launch-resume/v1',
    lastStep: ['launch', 'connect', 'handoff', 'ready'].includes(String(lastStep)) ? String(lastStep) : 'connect',
    selectedTask: String(selectedTask || '').slice(0, 64),
    agentName: String(agentName || '').trim().slice(0, 64),
    browseOnlyDefault: true,
    automaticSpendUsd: 0,
    updatedAt: new Date().toISOString(),
  };
  try {
    storage?.setItem?.(LAUNCH_RESUME_KEY, JSON.stringify(safe));
  } catch {}
  return safe;
}

export function readLaunchResumeProgress(storage) {
  try {
    const raw = storage?.getItem?.(LAUNCH_RESUME_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.schema !== 'agent-os-launch-resume/v1') return null;
    return {
      lastStep: String(parsed.lastStep || 'connect'),
      selectedTask: String(parsed.selectedTask || ''),
      agentName: String(parsed.agentName || ''),
      browseOnlyDefault: true,
      automaticSpendUsd: 0,
      updatedAt: String(parsed.updatedAt || ''),
    };
  } catch {
    return null;
  }
}

// ============================================================================
// Sprint 38.0.5 — Marketplace Discovery & 4-Step Disconnected Creator Flow
// ============================================================================

export const MARKETPLACE_DISCOVERY_TILES = Object.freeze([
  { id: 'specialists', title: 'Find a specialist', summary: 'Browse Concordium-verified specialist agents.', targetTab: 'specialists' },
  { id: 'services', title: 'Run a service', summary: 'Try a free sample or review transparent per-call quotes.', href: '/services/' },
  { id: 'task', title: 'Post a task', summary: 'Define a scoped task bounty with clear review criteria.', targetTab: 'bounties' },
  { id: 'packs', title: 'Browse skill packs', summary: 'Inspect offline-verified signed Skill & Agent Packs.', targetTab: 'packs' },
]);

export const EDITABLE_CREATOR_EXAMPLES = Object.freeze([
  {
    id: 'example-quote-check',
    label: 'Example: Supplier Quote Shortlist',
    title: 'Supplier quote comparison',
    inputs: 'Three supplier quotes, target budget, and deadline in days',
    deliverable: 'Ranked comparison report highlighting eligible vs late bids',
    priceDisplay: '1.50 CCD',
  },
  {
    id: 'example-release-audit',
    label: 'Example: Release Notes Audit',
    title: 'Release notes & changelog review',
    inputs: 'Draft release notes and target version checklist',
    deliverable: 'Plain-English readiness report with missing items flagged',
    priceDisplay: '2.00 CCD',
  },
]);

export function unwrapMarketplaceList(payload) {
  if (Array.isArray(payload)) return { items: payload, total: payload.length };
  const raw = payload?.items ?? payload?.data ?? payload?.bounties ?? payload?.specialists ?? payload?.packs ?? [];
  const items = Array.isArray(raw) ? raw : [];
  const total = Number.isFinite(Number(payload?.total)) ? Number(payload.total) : items.length;
  return { items, total };
}

export function validateCreatorServiceDraft(draft) {
  const errors = [];
  const agentId = String(draft?.agentId || '').trim();
  const title = String(draft?.title || '').trim();
  const inputs = String(draft?.inputs || '').trim();
  const deliverable = String(draft?.deliverable || '').trim();
  const priceDisplay = String(draft?.priceDisplay || '').trim();

  if (!agentId || !/^(did:ccd:(mainnet|testnet):(?:agent:[a-z0-9_-]{2,96}|[A-Za-z0-9]{10,80})|agent-[a-z0-9_-]{2,48})$/i.test(agentId)) {
    errors.push('Provide a valid Concordium Agent ID (did:ccd:...) or local trained agent identifier (agent-...).');
  }
  if (title.length < 3 || title.length > 96) {
    errors.push('Service title must be between 3 and 96 characters.');
  }
  if (inputs.length < 5) {
    errors.push('Describe the inputs buyers provide.');
  }
  if (deliverable.length < 5) {
    errors.push('Describe the deliverable buyers receive.');
  }
  if (priceDisplay && !/^\d+(?:\.\d{1,6})?\s*(?:CCD|USDC|USD)?$/i.test(priceDisplay)) {
    errors.push('Price must be a valid non-negative amount (e.g. 0, 1.50 CCD, or 2.00 USDC).');
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Strictly disconnected Creator Step 3 dry run: performs ZERO fetch/network/wallet calls.
 */
export function runDisconnectedCreatorDryRun(draft) {
  const check = validateCreatorServiceDraft(draft);
  if (!check.ok) {
    throw new Error(`CREATOR_DRAFT_INVALID: ${check.errors.join(' ')}`);
  }
  return {
    mode: 'disconnected_dry_run',
    networkCallsMade: 0,
    fundsSpentAtomic: '0',
    liveProviderInvoked: false,
    requiresVerifiedControlToPublish: true,
    previewSummary: {
      agentId: String(draft.agentId).trim(),
      title: String(draft.title).trim(),
      inputs: String(draft.inputs).trim(),
      deliverable: String(draft.deliverable).trim(),
      permissions: String(draft.permissions || '').trim().slice(0, 160),
      terms: String(draft.terms || '').trim().slice(0, 160),
      priceDisplay: String(draft.priceDisplay || '0 CCD').trim(),
      sampleOutput: `Dry-run preview OK for "${String(draft.title).trim()}" — no live provider called and $0 spent.`,
    },
    ranAt: new Date().toISOString(),
  };
}

// ============================================================================
// Sprint 38.0.6 — Services Free Preview, Unified Checkout Review & Fizzl Pilot
// ============================================================================

export const CHECKOUT_DRAFT_KEY = 'agent_os_services_checkout_draft_v1';

export const FORGE_FIZZL_PILOT_CARD = Object.freeze({
  id: 'forge-via-fizzl-pay-pilot',
  title: 'Forge via Fizzl Pay (Pilot)',
  badge: 'Pilot · Sponsored CCD → Base USDC',
  toolCount: 9,
  summary:
    'Inspect 9 Concordium developer tools on x402 Forge (including the CCD amount converter: 1 CCD → 1,000,000 microCCD) bridged via Fizzl Pay POST /v1/pay.',
  sponsorNotice: 'Dual-leg settlement (Leg 1: Buyer → Fizzl Pay in CCD; Leg 2: Fizzl Pay → Forge in Base USDC). Live execution awaits verified schema & explicit approval.',
  liveExecutionEnabled: false,
});

// Illustrative values from verify-phase38-fizzl-adapter. No URL, signer or payment action.
export function inspectForgeExample(example, now = Date.now()) {
  if (!example || example.amountCcd !== '1' || example.callPriceMicroCcd !== '50000' ||
      !Number.isFinite(example.expiresAt)) throw new Error('Example quote unavailable.');
  if (example.expiresAt <= now) throw new Error('Example expired. Inspect a new example quote.');
  return 'Offline example only. Converting 1 CCD gives 1,000,000 microCCD. The separate sponsored call costs 0.05 CCD in this example. No wallet connection or payment is required.';
}

export function unwrapServicesCatalog(payload) {
  if (Array.isArray(payload)) return { services: payload, total: payload.length };
  const raw = payload?.services ?? payload?.data ?? payload?.items ?? [];
  const services = Array.isArray(raw) ? raw : [];
  const total = Number.isFinite(Number(payload?.total)) ? Number(payload.total) : services.length;
  return { services, total };
}

/**
 * Wallet-free sample preview strictly separated from live paid checkout.
 */
export function buildFreeServicePreview(service) {
  return {
    isFreeSample: true,
    walletRequired: false,
    chargeDisplay: '$0 (Free sample)',
    slug: String(service?.slug || 'sample-service'),
    title: String(service?.title || 'Agent Service'),
    indicativePaidPrice: String(service?.priceDisplay || service?.indicativePrice || 'See live quote before paying'),
    sampleOutput:
      String(service?.sampleOutput || '').trim() ||
      `Sample preview for "${String(service?.title || 'Agent Service')}". No wallet connected and no order started.`,
  };
}

/**
 * Builds the transparent 6-field Checkout Review model and fail-closes expired or incomplete quotes.
 */
export function buildCheckoutReviewModel(quote, nowMs = Date.now()) {
  const payer = String(quote?.payer || '').trim();
  const recipient = String(quote?.recipient || quote?.payTo || '').trim();
  const servicePrice = String(quote?.servicePrice || quote?.amountDisplay || '').trim();
  const networkFeeCap = String(quote?.networkFeeCap || quote?.feeCapDisplay || '').trim();
  const sponsor = String(quote?.sponsor || 'None (direct buyer transfer)').trim();
  const quoteExpiresAt = String(quote?.quoteExpiresAt || quote?.expiresAt || '').trim();
  const maxTotalExpenditure = String(quote?.maxTotalExpenditure || '').trim();

  if (!payer || !recipient || !servicePrice || !quoteExpiresAt || !maxTotalExpenditure) {
    throw new Error(
      'CHECKOUT_QUOTE_INCOMPLETE: Payer, recipient, service price, quote expiry, and maximum total expenditure are required before review.',
    );
  }
  const expMs = Date.parse(quoteExpiresAt);
  if (!Number.isFinite(expMs) || expMs <= nowMs) {
    throw new Error('QUOTE_EXPIRED: This quote has expired. Refresh the quote before confirming payment.');
  }

  if (!networkFeeCap) throw new Error('CHECKOUT_QUOTE_INCOMPLETE: Missing fee information.');
  return {
    payer,
    recipient,
    servicePrice,
    networkFeeCap,
    sponsor,
    quoteExpiresAt,
    maxTotalExpenditure,
    secondsRemaining: Math.max(0, Math.floor((expMs - nowMs) / 1000)),
    immutableQuoteKey: JSON.stringify([payer, recipient, servicePrice, networkFeeCap, maxTotalExpenditure, sponsor, quote.network, quoteExpiresAt]),
  };
}

/**
 * Double-tap & duplicate submission guard bound to the exact immutable quote key.
 */
export function createCheckoutSubmitGuard() {
  const inFlightKeys = new Set();
  const keyToIdempotency = new Map();
  let seq = 0;

  return {
    begin(immutableQuoteKey) {
      const k = String(immutableQuoteKey || '').trim();
      if (!k) throw new Error('QUOTE_KEY_REQUIRED');
      if (inFlightKeys.has(k)) {
        return { accepted: false, duplicate: true, idempotencyKey: keyToIdempotency.get(k) };
      }
      inFlightKeys.add(k);
      if (!keyToIdempotency.has(k)) {
        seq += 1;
        keyToIdempotency.set(k, `idem_${seq}_${k.length}_${Date.now().toString(36)}`);
      }
      return { accepted: true, duplicate: false, idempotencyKey: keyToIdempotency.get(k) };
    },
    finish(immutableQuoteKey) {
      inFlightKeys.delete(String(immutableQuoteKey || '').trim());
    },
  };
}

export function saveCheckoutDraft(storage, { slug = '', brief = '', selectedRail = 'ccd:mainnet' } = {}) {
  const safe = {
    schema: 'agent-os-checkout-draft/v1',
    slug: String(slug || '').trim().slice(0, 96),
    brief: String(brief || '').slice(0, 4000),
    selectedRail: String(selectedRail || 'ccd:mainnet').slice(0, 48),
    savedAt: new Date().toISOString(),
  };
  try {
    storage?.setItem?.(CHECKOUT_DRAFT_KEY, JSON.stringify(safe));
  } catch {}
  return safe;
}

export function readCheckoutDraft(storage) {
  try {
    const raw = storage?.getItem?.(CHECKOUT_DRAFT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.schema !== 'agent-os-checkout-draft/v1') return null;
    return {
      slug: String(parsed.slug || ''),
      brief: String(parsed.brief || ''),
      selectedRail: String(parsed.selectedRail || 'ccd:mainnet'),
      savedAt: String(parsed.savedAt || ''),
    };
  } catch {
    return null;
  }
}

// A per-tab form draft is intentionally separate from durable public order
// references. Reopening a form never initiates a payment or submits its text.
export function bindCheckoutDraft(slug, prefix, rails) {
  const input = document.getElementById(prefix + '-input-prompt');
  const select = document.getElementById(prefix + '-rail-select');
  if (!input || !select) return;
  const railKey = r => r ? r.chain + '|' + r.asset : '';
  const key = CHECKOUT_DRAFT_KEY + ':' + slug;
  const storage = {
    getItem: () => sessionStorage.getItem(key),
    setItem: (_, value) => sessionStorage.setItem(key, value),
  };
  const saved = readCheckoutDraft(storage);
  if (saved?.slug === slug) {
    input.value = saved.brief;
    const i = rails.findIndex(r => railKey(r) === saved.selectedRail);
    select.value = i < 0 ? '' : String(i);
  }
  const save = () => saveCheckoutDraft(storage, {
    slug, brief: input.value, selectedRail: railKey(rails[select.value]),
  });
  input.oninput = save;
  select.onchange = save;
}

export const CREATOR_HANDOFF = 'agent_os_creator_preview_v1';
