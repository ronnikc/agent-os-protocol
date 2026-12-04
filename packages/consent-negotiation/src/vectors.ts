// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
//
// Sprint 4.0.0 — Executable compliance test vectors covering ePD Art. 5(3),
// GDPR Art. 4(11)/7, IEEE 7012-2025 ("MyTerms"), CCPA/CPRA, W3C GPC, and
// Portable Coarse Interest Profile anti-fingerprinting constraints.

import assert from 'node:assert/strict';
import {
  CONSENT_NEGOTIATION_PROTOCOL_VERSION,
  computeDisclosureHash,
  createSignedDisclosureManifest,
  evaluateGpcPrecedence,
  hasActiveUsOptOut,
  isGpcActive,
  isKnownIeee7012Agreement,
  validateDisclosureManifest,
  validatePreferenceProfile,
  type CoarseInterestCategory,
  type DisclosureManifestInput,
  type PortablePreferenceProfile,
} from './contracts.js';

export interface ComplianceVectorResult {
  id: string;
  description: string;
  passed: boolean;
}

export function buildValidFirstPartyManifestInput(): DisclosureManifestInput {
  return {
    schemaVersion: CONSENT_NEGOTIATION_PROTOCOL_VERSION,
    controllerName: 'Nordic News Cooperative ApS',
    controllerOrigin: 'https://news.example',
    controllerContact: 'privacy@news.example',
    policyVersion: '2026-12-v1',
    policyUrl: 'https://news.example/privacy',
    supportedRegimes: ['eu-opt-in', 'us-opt-out'],
    supportedIeee7012Terms: ['IEEE-7012:SD-BASE', 'IEEE-7012:FIRST-PARTY-ONLY', 'IEEE-7012:INTENT-PERSONALIZATION'],
    websiteIdSlot: {
      status: 'parked_pending_concordium_spec',
      note: 'Reserved for official Concordium Website ID integration (Sprint 4.4.0)',
    },
    purposes: [
      {
        id: 'strictly-necessary',
        legalBasis: 'strictly-necessary',
        description: 'Session security token and consent receipt storage strictly necessary to serve requested pages.',
        dataCollected: ['session-csrf-token', 'consent-receipt-id'],
        terminalStorageItems: [
          { name: '__Host-session', kind: 'cookie', durationSeconds: 3600, strictlyNecessary: true },
        ],
        namedRecipients: [],
        retentionDays: 1,
      },
      {
        id: 'first-party-analytics',
        legalBasis: 'consent',
        description: 'Aggregated first-party pageview measurement hosted on controller infrastructure with no third-party sharing.',
        dataCollected: ['page-path', 'referrer-domain', 'viewport-bucket'],
        terminalStorageItems: [
          { name: 'aesirx_fp_analytics', kind: 'localStorage', durationSeconds: 86400 * 30, strictlyNecessary: false },
        ],
        namedRecipients: [],
        retentionDays: 30,
        involvesSaleOrSharing: false,
        involvesCrossSiteTracking: false,
      },
      {
        id: 'personalization',
        legalBasis: 'consent',
        description: 'Article topic ordering based exclusively on user-supplied coarse interest categories without cross-site tracking.',
        dataCollected: ['user-coarse-interest-categories'],
        terminalStorageItems: [
          { name: 'aesirx_topic_prefs', kind: 'localStorage', durationSeconds: 86400 * 14, strictlyNecessary: false },
        ],
        namedRecipients: [],
        retentionDays: 14,
        involvesSaleOrSharing: false,
        involvesCrossSiteTracking: false,
      },
    ],
  };
}

export function buildValidPreferenceProfile(): PortablePreferenceProfile {
  return {
    profileVersion: CONSENT_NEGOTIATION_PROTOCOL_VERSION,
    principalId: 'did:ccd:testnet:user-alice',
    defaultRegime: 'eu-opt-in',
    defaultAction: 'negotiate-within-bounds',
    gpc: { secGpcHeader: true, navigatorGpc: true, agentAssertedGpc: true },
    usOptOut: {
      doNotSellOrShare: true,
      limitSensitivePersonalInfo: true,
      optOutTargetedAdvertising: true,
      optOutProfiling: true,
    },
    ieee7012AcceptedTerms: ['IEEE-7012:SD-BASE', 'IEEE-7012:FIRST-PARTY-ONLY', 'IEEE-7012:INTENT-PERSONALIZATION'],
    purposeBounds: {
      'first-party-analytics': {
        mode: 'bounded-auto-accept',
        maxRetentionDays: 30,
        allowThirdPartyRecipients: false,
        allowedRecipientIds: [],
      },
      'marketing-advertising': {
        mode: 'auto-reject',
        maxRetentionDays: 0,
        allowThirdPartyRecipients: false,
        allowedRecipientIds: [],
      },
    },
    coarseInterests: ['developer-tools', 'privacy-security', 'european-news'],
    shareCoarseInterestsOnlyWithNoTrackingCommitment: true,
    x402SpendingPolicyRef: 'spend-policy-default-v1',
  };
}

export function runComplianceVectorSuite(): ComplianceVectorResult[] {
  const results: ComplianceVectorResult[] = [];
  const check = (id: string, description: string, fn: () => void) => {
    fn();
    results.push({ id, description, passed: true });
  };

  check('V4-01', 'Valid ePD 5(3) Disclosure Manifest passes validation cleanly', () => {
    const m = createSignedDisclosureManifest(buildValidFirstPartyManifestInput());
    const res = validateDisclosureManifest(m);
    assert.equal(res.valid, true, JSON.stringify(res.issues));
  });

  check('V4-02', 'Canonical disclosureHash is deterministic across array/key orderings', () => {
    const a = buildValidFirstPartyManifestInput();
    const b: DisclosureManifestInput = {
      ...a,
      supportedRegimes: [...a.supportedRegimes].reverse(),
      supportedIeee7012Terms: [...a.supportedIeee7012Terms].reverse(),
      purposes: [...a.purposes].reverse(),
    };
    assert.equal(computeDisclosureHash(a), computeDisclosureHash(b));
  });

  check('V4-03', 'Tampered disclosureHash is rejected fail-closed', () => {
    const m = createSignedDisclosureManifest(buildValidFirstPartyManifestInput());
    const tampered = { ...m, policyVersion: '2026-12-v2' };
    const res = validateDisclosureManifest(tampered);
    assert.equal(res.valid, false);
    assert.ok(res.issues.some((i) => i.code === 'EPD53_DISCLOSURE_HASH_MISMATCH'));
  });

  check('V4-04', 'Missing controllerName rejected under ePD 5(3) / GDPR Art. 13', () => {
    const input = { ...buildValidFirstPartyManifestInput(), controllerName: '' };
    const res = validateDisclosureManifest(createSignedDisclosureManifest(input));
    assert.equal(res.valid, false);
    assert.ok(res.issues.some((i) => i.code === 'EPD53_MISSING_CONTROLLER'));
  });

  check('V4-05', 'Non-HTTPS remote controllerOrigin rejected', () => {
    const input = { ...buildValidFirstPartyManifestInput(), controllerOrigin: 'http://untrusted.example' };
    const res = validateDisclosureManifest(createSignedDisclosureManifest(input));
    assert.equal(res.valid, false);
    assert.ok(res.issues.some((i) => i.code === 'EPD53_INVALID_ORIGIN'));
  });

  check('V4-06', 'Vague recipient catch-all ("Trusted Partners") rejected', () => {
    const input = buildValidFirstPartyManifestInput();
    input.purposes[1].namedRecipients = [
      { id: 'vague-1', name: 'Trusted Partners', role: 'third-party-recipient', country: 'US' },
    ];
    const res = validateDisclosureManifest(createSignedDisclosureManifest(input));
    assert.equal(res.valid, false);
    assert.ok(res.issues.some((i) => i.code === 'EPD53_VAGUE_RECIPIENT'));
  });

  check('V4-07', 'Non-essential purpose without terminalStorageItems rejected under ePD 5(3)', () => {
    const input = buildValidFirstPartyManifestInput();
    input.purposes[1].terminalStorageItems = [];
    const res = validateDisclosureManifest(createSignedDisclosureManifest(input));
    assert.equal(res.valid, false);
    assert.ok(res.issues.some((i) => i.code === 'EPD53_MISSING_STORAGE_ITEMS'));
  });

  check('V4-08', 'Empty dataCollected rejected', () => {
    const input = buildValidFirstPartyManifestInput();
    input.purposes[1].dataCollected = [];
    const res = validateDisclosureManifest(createSignedDisclosureManifest(input));
    assert.equal(res.valid, false);
    assert.ok(res.issues.some((i) => i.code === 'EPD53_MISSING_DATA_COLLECTED'));
  });

  check('V4-09', 'Unbounded or zero retentionDays rejected', () => {
    const input = buildValidFirstPartyManifestInput();
    input.purposes[1].retentionDays = 99999;
    const res = validateDisclosureManifest(createSignedDisclosureManifest(input));
    assert.equal(res.valid, false);
    assert.ok(res.issues.some((i) => i.code === 'EPD53_INVALID_RETENTION'));
  });

  check('V4-10', 'Unknown IEEE 7012 agreement ID rejected', () => {
    assert.equal(isKnownIeee7012Agreement('IEEE-7012:SD-BASE'), true);
    assert.equal(isKnownIeee7012Agreement('IEEE-7012:FAKE-TERMS'), false);
  });

  check('V4-11', 'Active Sec-GPC: 1 blocks automated data sale/sharing and targeted ads', () => {
    const gpc = { secGpcHeader: true, navigatorGpc: false, agentAssertedGpc: false };
    const usOptOut = {
      doNotSellOrShare: false,
      limitSensitivePersonalInfo: false,
      optOutTargetedAdvertising: false,
      optOutProfiling: false,
    };
    assert.equal(isGpcActive(gpc), true);
    assert.equal(hasActiveUsOptOut(gpc, usOptOut), true);

    const adCheck = evaluateGpcPrecedence({
      gpc,
      usOptOut,
      purpose: {
        id: 'marketing-advertising',
        legalBasis: 'consent',
        description: 'Cross-site behavioral ad targeting across ad networks.',
        dataCollected: ['ad-id'],
        terminalStorageItems: [{ name: '_ad', kind: 'cookie', durationSeconds: 86400, strictlyNecessary: false }],
        namedRecipients: [{ id: 'adco', name: 'AdCo GmbH', role: 'third-party-recipient', country: 'DE' }],
        retentionDays: 90,
        involvesCrossSiteTracking: true,
      },
    });
    assert.equal(adCheck.blockedByOptOut, true);
    assert.equal(adCheck.reason, 'GPC_TARGETED_AD_OPT_OUT');
  });

  check('V4-12', 'CCPA Do-Not-Sell-or-Share blocks data sale even without browser GPC header', () => {
    const gpc = { secGpcHeader: false, navigatorGpc: false, agentAssertedGpc: false };
    const usOptOut = {
      doNotSellOrShare: true,
      limitSensitivePersonalInfo: false,
      optOutTargetedAdvertising: false,
      optOutProfiling: false,
    };
    const saleCheck = evaluateGpcPrecedence({
      gpc,
      usOptOut,
      purpose: {
        id: 'data-sale-sharing',
        legalBasis: 'opt-out-permitted',
        description: 'Sharing audience segments with external data brokers.',
        dataCollected: ['hashed-email'],
        terminalStorageItems: [{ name: '_share', kind: 'cookie', durationSeconds: 86400, strictlyNecessary: false }],
        namedRecipients: [{ id: 'broker', name: 'Broker Corp', role: 'third-party-recipient', country: 'US' }],
        retentionDays: 90,
        involvesSaleOrSharing: true,
      },
    });
    assert.equal(saleCheck.blockedByOptOut, true);
    assert.equal(saleCheck.reason, 'CCPA_DO_NOT_SELL_OR_SHARE');
  });

  check('V4-13', 'Explicit site-specific human override permitted only when explicitly confirmed', () => {
    const gpc = { secGpcHeader: true, navigatorGpc: true, agentAssertedGpc: true };
    const usOptOut = {
      doNotSellOrShare: true,
      limitSensitivePersonalInfo: false,
      optOutTargetedAdvertising: true,
      optOutProfiling: false,
    };
    const overrideCheck = evaluateGpcPrecedence({
      gpc,
      usOptOut,
      purpose: {
        id: 'marketing-advertising',
        legalBasis: 'consent',
        description: 'Direct brand offers explicitly requested by the human visitor.',
        dataCollected: ['offer-click'],
        terminalStorageItems: [{ name: '_offer', kind: 'cookie', durationSeconds: 86400, strictlyNecessary: false }],
        namedRecipients: [],
        retentionDays: 14,
      },
      explicitHumanSiteOverride: true,
    });
    assert.equal(overrideCheck.blockedByOptOut, false);
  });

  check('V4-14', 'Valid Portable Preference & Coarse Interest Profile passes validation', () => {
    const res = validatePreferenceProfile(buildValidPreferenceProfile());
    assert.equal(res.valid, true, JSON.stringify(res.issues));
  });

  check('V4-15', 'Coarse interest profile rejects free-text PII / unknown categories', () => {
    const badProfile = {
      ...buildValidPreferenceProfile(),
      coarseInterests: ['alice@example.com' as unknown as CoarseInterestCategory],
    };
    const res = validatePreferenceProfile(badProfile);
    assert.equal(res.valid, false);
    assert.ok(res.issues.some((i) => i.code === 'PREF_UNKNOWN_OR_FREEFORM_INTEREST'));
  });

  check('V4-16', 'Coarse interest profile rejects >5 categories (anti-fingerprinting bound)', () => {
    const tooMany = {
      ...buildValidPreferenceProfile(),
      coarseInterests: [
        'developer-tools',
        'privacy-security',
        'european-news',
        'science-tech',
        'renewable-energy',
        'finance-economics',
      ] as CoarseInterestCategory[],
    };
    const res = validatePreferenceProfile(tooMany);
    assert.equal(res.valid, false);
    assert.ok(res.issues.some((i) => i.code === 'PREF_INTEREST_CARDINALITY_EXCEEDED'));
  });

  return results;
}
