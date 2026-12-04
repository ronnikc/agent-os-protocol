// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
//
// Phase 4 Sprint 4.0.0 — Frozen compliance contracts for:
//   - ePrivacy Directive Art. 5(3) & GDPR Arts. 4(11), 6, 7 Disclosure Manifests
//   - IEEE 7012-2025 ("MyTerms") machine-readable personal privacy agreements
//   - CCPA / CPRA, US state opt-out laws & W3C Global Privacy Control (GPC)
//   - Portable User Preference & Coarse Interest Profiles

import crypto from 'node:crypto';

export const CONSENT_NEGOTIATION_PROTOCOL_VERSION = '4.0.0';
export const MAX_COARSE_INTERESTS = 5;
export const MAX_RETENTION_DAYS = 3650;

export type PrivacyRegime = 'eu-opt-in' | 'us-opt-out';

export type ConsentPurposeCategory =
  | 'strictly-necessary'
  | 'first-party-analytics'
  | 'personalization'
  | 'marketing-advertising'
  | 'data-sale-sharing'
  | 'ai-model-training';

export type TerminalStorageKind = 'cookie' | 'localStorage' | 'sessionStorage' | 'indexedDB' | 'sdk-beacon' | 'device-read';

export interface TerminalStorageItem {
  name: string;
  kind: TerminalStorageKind;
  durationSeconds: number;
  strictlyNecessary: boolean;
}

export interface NamedRecipient {
  id: string;
  name: string;
  role: 'controller' | 'first-party-processor' | 'third-party-recipient' | 'joint-controller';
  country: string;
}

export interface DisclosurePurpose {
  id: ConsentPurposeCategory;
  legalBasis: 'consent' | 'strictly-necessary' | 'opt-out-permitted';
  description: string;
  dataCollected: string[];
  terminalStorageItems: TerminalStorageItem[];
  namedRecipients: NamedRecipient[];
  retentionDays: number;
  involvesSaleOrSharing?: boolean;
  involvesCrossSiteTracking?: boolean;
}

export type Ieee7012AgreementId =
  | 'IEEE-7012:SD-BASE'
  | 'IEEE-7012:FIRST-PARTY-ONLY'
  | 'IEEE-7012:INTENT-PERSONALIZATION'
  | 'IEEE-7012:NO-TRACKING-PAY';

export interface Ieee7012StandardTermDefinition {
  id: Ieee7012AgreementId;
  title: string;
  summary: string;
  allowsThirdPartyRecipients: boolean;
  allowsCrossSiteTracking: boolean;
  allowsSaleOrSharing: boolean;
  allowsCoarseInterestPersonalization: boolean;
  legalTextUri: string;
}

export const IEEE_7012_STANDARD_TERMS: Readonly<Record<Ieee7012AgreementId, Ieee7012StandardTermDefinition>> =
  Object.freeze({
    'IEEE-7012:SD-BASE': {
      id: 'IEEE-7012:SD-BASE',
      title: 'Strictly Necessary Service Delivery Only',
      summary: 'Permits only strictly necessary service delivery with zero non-essential tracking, zero third-party sharing, and zero sale of personal data.',
      allowsThirdPartyRecipients: false,
      allowsCrossSiteTracking: false,
      allowsSaleOrSharing: false,
      allowsCoarseInterestPersonalization: false,
      legalTextUri: 'https://standards.ieee.org/ieee/7012/7192/#sd-base',
    },
    'IEEE-7012:FIRST-PARTY-ONLY': {
      id: 'IEEE-7012:FIRST-PARTY-ONLY',
      title: 'First-Party Analytics Only (No Third-Party Sharing)',
      summary: 'Permits strictly necessary delivery plus aggregated first-party measurement with zero third-party recipients and zero cross-site tracking.',
      allowsThirdPartyRecipients: false,
      allowsCrossSiteTracking: false,
      allowsSaleOrSharing: false,
      allowsCoarseInterestPersonalization: false,
      legalTextUri: 'https://standards.ieee.org/ieee/7012/7192/#first-party-only',
    },
    'IEEE-7012:INTENT-PERSONALIZATION': {
      id: 'IEEE-7012:INTENT-PERSONALIZATION',
      title: 'User-Asserted Intent & Coarse Interest Personalization',
      summary: 'Permits first-party personalization using only the user-provided coarse interest categories with zero cross-site tracking or data sale.',
      allowsThirdPartyRecipients: false,
      allowsCrossSiteTracking: false,
      allowsSaleOrSharing: false,
      allowsCoarseInterestPersonalization: true,
      legalTextUri: 'https://standards.ieee.org/ieee/7012/7192/#intent-personalization',
    },
    'IEEE-7012:NO-TRACKING-PAY': {
      id: 'IEEE-7012:NO-TRACKING-PAY',
      title: 'Paid Access Without Behavioral Tracking',
      summary: 'Pairs separate x402 paid content/API access with strictly necessary privacy terms and zero behavioral advertising or third-party tracking.',
      allowsThirdPartyRecipients: false,
      allowsCrossSiteTracking: false,
      allowsSaleOrSharing: false,
      allowsCoarseInterestPersonalization: false,
      legalTextUri: 'https://standards.ieee.org/ieee/7012/7192/#no-tracking-pay',
    },
  });

export interface DeferredWebsiteIdSlot {
  status: 'parked_pending_concordium_spec';
  note?: string;
}

export interface DisclosureManifestInput {
  schemaVersion: string;
  controllerName: string;
  controllerOrigin: string;
  controllerContact: string;
  policyVersion: string;
  policyUrl: string;
  supportedRegimes: PrivacyRegime[];
  supportedIeee7012Terms: Ieee7012AgreementId[];
  purposes: DisclosurePurpose[];
  websiteIdSlot?: DeferredWebsiteIdSlot;
}

export interface DisclosureManifest extends DisclosureManifestInput {
  disclosureHash: string;
}

export interface GlobalPrivacyControlSignal {
  secGpcHeader: boolean;
  navigatorGpc: boolean;
  agentAssertedGpc: boolean;
}

export interface UsOptOutPreferences {
  doNotSellOrShare: boolean;
  limitSensitivePersonalInfo: boolean;
  optOutTargetedAdvertising: boolean;
  optOutProfiling: boolean;
}

export const COARSE_INTEREST_TAXONOMY = Object.freeze([
  'developer-tools',
  'open-source-software',
  'privacy-security',
  'ai-research',
  'european-news',
  'global-news',
  'science-tech',
  'renewable-energy',
  'finance-economics',
  'design-architecture',
  'health-wellness',
  'education-learning',
  'sports-outdoors',
  'arts-culture',
  'food-cooking',
  'travel-mobility',
  'gaming-esports',
  'books-literature',
  'music-audio',
  'business-entrepreneurship',
] as const);

export type CoarseInterestCategory = (typeof COARSE_INTEREST_TAXONOMY)[number];

export interface PurposePolicyBound {
  mode: 'auto-reject' | 'bounded-auto-accept' | 'ask-human';
  maxRetentionDays: number;
  allowThirdPartyRecipients: boolean;
  allowedRecipientIds: string[];
  allowedControllerOrigins?: string[];
}

export interface PortablePreferenceProfile {
  profileVersion: string;
  principalId: string;
  defaultRegime: PrivacyRegime;
  defaultAction: 'reject-all' | 'negotiate-within-bounds';
  gpc: GlobalPrivacyControlSignal;
  usOptOut: UsOptOutPreferences;
  ieee7012AcceptedTerms: Ieee7012AgreementId[];
  purposeBounds: Partial<Record<ConsentPurposeCategory, PurposePolicyBound>>;
  coarseInterests: CoarseInterestCategory[];
  shareCoarseInterestsOnlyWithNoTrackingCommitment: boolean;
  x402SpendingPolicyRef?: string;
}

export interface ValidationIssue {
  code: string;
  field: string;
  message: string;
}

export interface ValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
}

const VAGUE_RECIPIENT_PATTERNS = [
  /^partners?$/i,
  /^third[- ]?part(y|ies)$/i,
  /^various/i,
  /^affiliates?$/i,
  /^vendors?$/i,
  /^advertisers?$/i,
  /^selected partners/i,
  /^trusted partners/i,
  /^others?$/i,
];

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}';
}

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

export function computeDisclosureHash(manifest: DisclosureManifestInput): string {
  const normalized: DisclosureManifestInput = {
    schemaVersion: manifest.schemaVersion,
    controllerName: manifest.controllerName,
    controllerOrigin: manifest.controllerOrigin,
    controllerContact: manifest.controllerContact,
    policyVersion: manifest.policyVersion,
    policyUrl: manifest.policyUrl,
    supportedRegimes: [...manifest.supportedRegimes].sort(),
    supportedIeee7012Terms: [...manifest.supportedIeee7012Terms].sort(),
    purposes: [...manifest.purposes]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((p) => ({
        ...p,
        dataCollected: [...p.dataCollected].sort(),
        terminalStorageItems: [...p.terminalStorageItems].sort((a, b) => a.name.localeCompare(b.name)),
        namedRecipients: [...p.namedRecipients].sort((a, b) => a.id.localeCompare(b.id)),
      })),
    ...(manifest.websiteIdSlot ? { websiteIdSlot: manifest.websiteIdSlot } : {}),
  };
  return sha256Hex(`epd53-disclosure-v1:${canonicalJson(normalized)}`);
}

export function createSignedDisclosureManifest(input: DisclosureManifestInput): DisclosureManifest {
  return {
    ...input,
    disclosureHash: computeDisclosureHash(input),
  };
}

export function isKnownIeee7012Agreement(id: string): id is Ieee7012AgreementId {
  return Object.prototype.hasOwnProperty.call(IEEE_7012_STANDARD_TERMS, id);
}

export function isValidOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol === 'https:') return true;
    if (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function validateDisclosureManifest(manifest: DisclosureManifest): ValidationResult {
  const issues: ValidationIssue[] = [];

  if (!manifest.controllerName || manifest.controllerName.trim().length < 2) {
    issues.push({
      code: 'EPD53_MISSING_CONTROLLER',
      field: 'controllerName',
      message: 'Controller name is required for informed consent under GDPR Art. 13 and ePD Art. 5(3).',
    });
  }
  if (!isValidOrigin(manifest.controllerOrigin)) {
    issues.push({
      code: 'EPD53_INVALID_ORIGIN',
      field: 'controllerOrigin',
      message: 'controllerOrigin must be an https:// origin (or http://localhost for local dev).',
    });
  }
  if (!manifest.controllerContact || manifest.controllerContact.trim().length < 4) {
    issues.push({
      code: 'EPD53_MISSING_CONTACT',
      field: 'controllerContact',
      message: 'Controller contact email or privacy contact URI is required.',
    });
  }
  if (!manifest.policyVersion || !manifest.policyUrl || !isValidOrigin(manifest.policyUrl)) {
    issues.push({
      code: 'EPD53_INVALID_POLICY_REF',
      field: 'policyUrl',
      message: 'policyVersion and valid policyUrl are required.',
    });
  }
  if (!Array.isArray(manifest.purposes) || manifest.purposes.length === 0) {
    issues.push({
      code: 'EPD53_NO_PURPOSES',
      field: 'purposes',
      message: 'At least one declared purpose is required.',
    });
  }

  for (const termId of manifest.supportedIeee7012Terms ?? []) {
    if (!isKnownIeee7012Agreement(termId)) {
      issues.push({
        code: 'IEEE7012_UNKNOWN_TERM_ID',
        field: 'supportedIeee7012Terms',
        message: `Unrecognized IEEE 7012 standard agreement ID: ${termId}`,
      });
    }
  }

  for (const purpose of manifest.purposes ?? []) {
    if (!purpose.description || purpose.description.trim().length < 12) {
      issues.push({
        code: 'EPD53_VAGUE_PURPOSE',
        field: `purposes.${purpose.id}.description`,
        message: `Purpose '${purpose.id}' must include a specific plain-language description (>= 12 chars).`,
      });
    }
    if (!Array.isArray(purpose.dataCollected) || purpose.dataCollected.length === 0) {
      issues.push({
        code: 'EPD53_MISSING_DATA_COLLECTED',
        field: `purposes.${purpose.id}.dataCollected`,
        message: `Purpose '${purpose.id}' must enumerate exact data items collected.`,
      });
    }
    if (
      purpose.id !== 'strictly-necessary' &&
      (!Array.isArray(purpose.terminalStorageItems) || purpose.terminalStorageItems.length === 0)
    ) {
      issues.push({
        code: 'EPD53_MISSING_STORAGE_ITEMS',
        field: `purposes.${purpose.id}.terminalStorageItems`,
        message: `Non-essential purpose '${purpose.id}' must enumerate exact terminal storage/access items under ePD Art. 5(3).`,
      });
    }
    if (
      typeof purpose.retentionDays !== 'number' ||
      !Number.isFinite(purpose.retentionDays) ||
      purpose.retentionDays <= 0 ||
      purpose.retentionDays > MAX_RETENTION_DAYS
    ) {
      issues.push({
        code: 'EPD53_INVALID_RETENTION',
        field: `purposes.${purpose.id}.retentionDays`,
        message: `Purpose '${purpose.id}' must specify bounded retentionDays between 1 and ${MAX_RETENTION_DAYS}.`,
      });
    }
    if (!Array.isArray(purpose.namedRecipients)) {
      issues.push({
        code: 'EPD53_MISSING_RECIPIENTS_ARRAY',
        field: `purposes.${purpose.id}.namedRecipients`,
        message: `Purpose '${purpose.id}' must declare namedRecipients (empty array if first-party only).`,
      });
    } else {
      for (const rec of purpose.namedRecipients) {
        const trimmed = (rec.name ?? '').trim();
        if (!rec.id || trimmed.length < 2 || VAGUE_RECIPIENT_PATTERNS.some((re) => re.test(trimmed))) {
          issues.push({
            code: 'EPD53_VAGUE_RECIPIENT',
            field: `purposes.${purpose.id}.namedRecipients`,
            message: `Recipient '${trimmed}' is vague or unnamed; ePD 5(3) / GDPR requires exact named recipient identities.`,
          });
        }
        if (!rec.country || rec.country.trim().length < 2) {
          issues.push({
            code: 'EPD53_MISSING_RECIPIENT_COUNTRY',
            field: `purposes.${purpose.id}.namedRecipients`,
            message: `Recipient '${trimmed}' must declare its jurisdiction/country.`,
          });
        }
      }
    }
  }

  const expectedHash = computeDisclosureHash(manifest);
  if (manifest.disclosureHash !== expectedHash) {
    issues.push({
      code: 'EPD53_DISCLOSURE_HASH_MISMATCH',
      field: 'disclosureHash',
      message: 'Manifest disclosureHash does not match canonical payload digest.',
    });
  }

  return { valid: issues.length === 0, issues };
}

export function isGpcActive(gpc: GlobalPrivacyControlSignal): boolean {
  return Boolean(gpc.secGpcHeader || gpc.navigatorGpc || gpc.agentAssertedGpc);
}

export function hasActiveUsOptOut(gpc: GlobalPrivacyControlSignal, usOptOut: UsOptOutPreferences): boolean {
  return (
    isGpcActive(gpc) ||
    usOptOut.doNotSellOrShare ||
    usOptOut.limitSensitivePersonalInfo ||
    usOptOut.optOutTargetedAdvertising ||
    usOptOut.optOutProfiling
  );
}

export function evaluateGpcPrecedence(params: {
  gpc: GlobalPrivacyControlSignal;
  usOptOut: UsOptOutPreferences;
  purpose: DisclosurePurpose;
  explicitHumanSiteOverride?: boolean;
}): { blockedByOptOut: boolean; reason?: string } {
  const gpcOn = isGpcActive(params.gpc);
  const saleBlocked = gpcOn || params.usOptOut.doNotSellOrShare;
  const targetedAdBlocked = gpcOn || params.usOptOut.optOutTargetedAdvertising;

  if (params.explicitHumanSiteOverride) {
    return { blockedByOptOut: false };
  }

  if (saleBlocked && (params.purpose.id === 'data-sale-sharing' || params.purpose.involvesSaleOrSharing)) {
    return {
      blockedByOptOut: true,
      reason: gpcOn ? 'GPC_SALE_OR_SHARING_OPT_OUT' : 'CCPA_DO_NOT_SELL_OR_SHARE',
    };
  }
  if (
    targetedAdBlocked &&
    (params.purpose.id === 'marketing-advertising' || params.purpose.involvesCrossSiteTracking)
  ) {
    return {
      blockedByOptOut: true,
      reason: gpcOn ? 'GPC_TARGETED_AD_OPT_OUT' : 'US_TARGETED_AD_OPT_OUT',
    };
  }
  return { blockedByOptOut: false };
}

const TAXONOMY_SET = new Set<string>(COARSE_INTEREST_TAXONOMY);

export function validatePreferenceProfile(profile: PortablePreferenceProfile): ValidationResult {
  const issues: ValidationIssue[] = [];
  if (!profile.profileVersion) {
    issues.push({ code: 'PREF_MISSING_VERSION', field: 'profileVersion', message: 'profileVersion is required.' });
  }
  if (!profile.principalId || profile.principalId.trim().length < 2) {
    issues.push({ code: 'PREF_MISSING_PRINCIPAL', field: 'principalId', message: 'principalId is required.' });
  }
  if (!Array.isArray(profile.coarseInterests)) {
    issues.push({
      code: 'PREF_INVALID_INTERESTS',
      field: 'coarseInterests',
      message: 'coarseInterests must be an array.',
    });
  } else {
    if (profile.coarseInterests.length > MAX_COARSE_INTERESTS) {
      issues.push({
        code: 'PREF_INTEREST_CARDINALITY_EXCEEDED',
        field: 'coarseInterests',
        message: `At most ${MAX_COARSE_INTERESTS} coarse interests are allowed to prevent fingerprinting.`,
      });
    }
    const seen = new Set<string>();
    for (const topic of profile.coarseInterests) {
      if (!TAXONOMY_SET.has(topic)) {
        issues.push({
          code: 'PREF_UNKNOWN_OR_FREEFORM_INTEREST',
          field: 'coarseInterests',
          message: `Interest '${String(topic)}' is outside the fixed non-identifying taxonomy.`,
        });
      }
      if (seen.has(topic)) {
        issues.push({
          code: 'PREF_DUPLICATE_INTEREST',
          field: 'coarseInterests',
          message: `Duplicate coarse interest '${topic}'.`,
        });
      }
      seen.add(topic);
    }
  }
  for (const termId of profile.ieee7012AcceptedTerms ?? []) {
    if (!isKnownIeee7012Agreement(termId)) {
      issues.push({
        code: 'PREF_UNKNOWN_IEEE7012_TERM',
        field: 'ieee7012AcceptedTerms',
        message: `Unknown IEEE 7012 agreement ID: ${termId}`,
      });
    }
  }
  return { valid: issues.length === 0, issues };
}
