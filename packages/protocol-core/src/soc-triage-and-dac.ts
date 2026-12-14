// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Offline SOC Alert Triage, IOC Extraction & Detection-as-Code Engine.
 *
 * Zero external dependencies, vendor-neutral (works with Sigma YAML, Elastic Security JSON,
 * Splunk/KQL/EQL/ES|QL alerts, and any SIEM via MCP), with fail-closed containment gates:
 *  - Deterministic IOC extraction & defanging (`hxxp://`, `[.]`) + RFC1918/loopback classification
 *  - Structured SOC1/SOC2 triage cases + "Is this you?" human-confirmation challenge cards
 *  - Offline Detection-as-Code validation (Sigma YAML & Elastic JSON) + MITRE ATT&CK checking
 *  - Exact JSON exception diffing for rule fine-tuning (never mutates files without a DecisionReceipt)
 *  - Visibility-gap & Runbook-gap detection feeding Skill Studio Test-Before-Admit proposals
 */

import { createHash } from 'node:crypto';
import { redactSensitiveText } from './guardrails.js';
import { SOC_CONTAINMENT_RECEIPT_REQUIRED_CODE } from './mcp-skill-vector.js';

// ---------------------------------------------------------------------------
// 1. Deterministic IOC Extraction & Defanging
// ---------------------------------------------------------------------------

export interface ExtractedIpv4 {
  value: string;
  defanged: string;
  scope: 'loopback' | 'private_rfc1918' | 'link_local' | 'public';
}

export interface ExtractedIocReport {
  ipv4: ExtractedIpv4[];
  domains: Array<{ value: string; defanged: string }>;
  urls: Array<{ value: string; defanged: string }>;
  sha256: string[];
  sha1: string[];
  md5: string[];
  cves: string[];
  emails: string[];
  totalCount: number;
  reportSha256: string;
}

function classifyIpv4(ip: string): ExtractedIpv4['scope'] | null {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  const [a, b] = parts as [number, number, number, number];
  if (a === 127) return 'loopback';
  if (a === 10) return 'private_rfc1918';
  if (a === 172 && b >= 16 && b <= 31) return 'private_rfc1918';
  if (a === 192 && b === 168) return 'private_rfc1918';
  if (a === 169 && b === 254) return 'link_local';
  return 'public';
}

export function defangIndicator(value: string): string {
  return value
    .replace(/^https:\/\//i, 'hxxps://')
    .replace(/^http:\/\//i, 'hxxp://')
    .replace(/\./g, '[.]');
}

const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const URL_RE = /\bhttps?:\/\/[a-z0-9.-]+(?::\d{1,5})?(?:\/[^\s"'<>)\]]*)?/gi;
const EMAIL_RE = /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,24}\b/gi;
const DOMAIN_RE = /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|net|org|io|dev|eu|dk|gov|edu|co|ai|xyz|top|ru|cn|info|biz|cloud|app|security|local|internal)\b/gi;
const SHA256_RE = /\b[a-f0-9]{64}\b/gi;
const SHA1_RE = /\b[a-f0-9]{40}\b/gi;
const MD5_RE = /\b[a-f0-9]{32}\b/gi;
const CVE_RE = /\bCVE-\d{4}-\d{4,7}\b/gi;

export function extractAndDefangIocs(rawText: string): ExtractedIocReport {
  const safeText = redactSensitiveText(String(rawText ?? '')).text;

  const ipMap = new Map<string, ExtractedIpv4>();
  for (const match of safeText.match(IPV4_RE) ?? []) {
    const scope = classifyIpv4(match);
    if (!scope || ipMap.has(match)) continue;
    ipMap.set(match, { value: match, defanged: defangIndicator(match), scope });
  }

  const urlSet = new Set<string>();
  for (const match of safeText.match(URL_RE) ?? []) {
    urlSet.add(match.replace(/[.,;]+$/, ''));
  }

  const emailSet = new Set<string>();
  for (const match of safeText.match(EMAIL_RE) ?? []) {
    emailSet.add(match.toLowerCase());
  }

  const domainSet = new Set<string>();
  for (const match of safeText.match(DOMAIN_RE) ?? []) {
    const lower = match.toLowerCase();
    // Skip domains that are only part of email usernames or already captured cleanly
    if (!lower.includes('..')) domainSet.add(lower);
  }

  const sha256Set = new Set<string>((safeText.match(SHA256_RE) ?? []).map((h) => h.toLowerCase()));
  const sha1Set = new Set<string>(
    (safeText.match(SHA1_RE) ?? [])
      .map((h) => h.toLowerCase())
      .filter((h) => ![...sha256Set].some((s) => s.includes(h))),
  );
  const md5Set = new Set<string>(
    (safeText.match(MD5_RE) ?? [])
      .map((h) => h.toLowerCase())
      .filter((h) => ![...sha256Set].some((s) => s.includes(h)) && ![...sha1Set].some((s) => s.includes(h))),
  );
  const cveSet = new Set<string>((safeText.match(CVE_RE) ?? []).map((c) => c.toUpperCase()));

  const ipv4 = [...ipMap.values()].sort((a, b) => a.value.localeCompare(b.value));
  const urls = [...urlSet].sort().map((value) => ({ value, defanged: defangIndicator(value) }));
  const domains = [...domainSet].sort().map((value) => ({ value, defanged: defangIndicator(value) }));
  const sha256 = [...sha256Set].sort();
  const sha1 = [...sha1Set].sort();
  const md5 = [...md5Set].sort();
  const cves = [...cveSet].sort();
  const emails = [...emailSet].sort();

  const totalCount =
    ipv4.length + domains.length + urls.length + sha256.length + sha1.length + md5.length + cves.length + emails.length;

  const body = { ipv4, domains, urls, sha256, sha1, md5, cves, emails, totalCount };
  const reportSha256 = createHash('sha256').update(JSON.stringify(body), 'utf8').digest('hex');
  return { ...body, reportSha256 };
}

// ---------------------------------------------------------------------------
// 2. Structured SOC1/SOC2 Alert Triage & "Is This You?" Verification Card
// ---------------------------------------------------------------------------

export interface SocAlertInput {
  alertId: string;
  title: string;
  ruleName?: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  timestamp?: string;
  user?: string;
  host?: string;
  sourceIp?: string;
  mitreTechniques?: string[];
  rawLog: string;
  suspiciousLogin?: boolean;
}

export interface IsThisYouVerificationCard {
  challengeId: string;
  alertId: string;
  targetUser: string;
  host?: string;
  sourceIpDefanged?: string;
  timestamp: string;
  question: string;
  onUserConfirmedYes: 'close_as_benign_true_positive_with_receipt';
  onUserConfirmedNo: 'escalate_to_soc2_and_queue_receipt_gated_containment';
}

export interface SocTriageCase {
  caseId: string;
  alertId: string;
  title: string;
  assignedTier: 'soc1' | 'soc2';
  severity: SocAlertInput['severity'];
  riskScore: number;
  recommendedDisposition: 'close_false_positive_candidate' | 'request_user_verification' | 'escalate_soc2_investigation';
  mitreTechniques: string[];
  iocs: ExtractedIocReport;
  isThisYouCard?: IsThisYouVerificationCard;
  pendingContainmentActions: Array<{
    action: 'isolate_endpoint' | 'disable_user' | 'kill_process' | 'close_alert';
    target: string;
    requiresDecisionReceipt: true;
    blockCode: typeof SOC_CONTAINMENT_RECEIPT_REQUIRED_CODE;
  }>;
  triageSha256: string;
}

export function buildSocTriageCase(alert: SocAlertInput): SocTriageCase {
  const combinedText = [alert.title, alert.ruleName ?? '', alert.sourceIp ?? '', alert.rawLog].join('\n');
  const iocs = extractAndDefangIocs(combinedText);

  const sevScore: Record<SocAlertInput['severity'], number> = {
    low: 20,
    medium: 45,
    high: 75,
    critical: 92,
  };
  let riskScore = sevScore[alert.severity];
  const publicIps = iocs.ipv4.filter((i) => i.scope === 'public');
  if (publicIps.length > 0) riskScore += 5;
  if (iocs.sha256.length > 0 || iocs.cves.length > 0) riskScore += 5;
  riskScore = Math.min(100, riskScore);

  const isLoginAlert =
    Boolean(alert.suspiciousLogin) ||
    /\b(login|sign[- ]?in|mfa|impossible travel|credential|ssh auth|oauth)\b/i.test(`${alert.title} ${alert.ruleName ?? ''}`);

  const assignedTier: 'soc1' | 'soc2' = riskScore >= 75 ? 'soc2' : 'soc1';
  const recommendedDisposition: SocTriageCase['recommendedDisposition'] =
    isLoginAlert && alert.user && alert.severity !== 'critical'
      ? 'request_user_verification'
      : riskScore >= 70
        ? 'escalate_soc2_investigation'
        : 'close_false_positive_candidate';

  const timestamp = alert.timestamp ?? new Date().toISOString();
  const isThisYouCard: IsThisYouVerificationCard | undefined =
    isLoginAlert && alert.user
      ? {
          challengeId: `ity_${createHash('sha256').update(`${alert.alertId}|${alert.user}|${timestamp}`).digest('hex').slice(0, 12)}`,
          alertId: alert.alertId,
          targetUser: alert.user,
          ...(alert.host ? { host: alert.host } : {}),
          ...(alert.sourceIp ? { sourceIpDefanged: defangIndicator(alert.sourceIp) } : {}),
          timestamp,
          question: `Did you perform "${alert.title}" on ${alert.host ?? 'your account'} at ${timestamp}${alert.sourceIp ? ` from ${defangIndicator(alert.sourceIp)}` : ''}?`,
          onUserConfirmedYes: 'close_as_benign_true_positive_with_receipt',
          onUserConfirmedNo: 'escalate_to_soc2_and_queue_receipt_gated_containment',
        }
      : undefined;

  const pendingContainmentActions: SocTriageCase['pendingContainmentActions'] = [];
  if (assignedTier === 'soc2' && alert.host) {
    pendingContainmentActions.push({
      action: 'isolate_endpoint',
      target: alert.host,
      requiresDecisionReceipt: true,
      blockCode: SOC_CONTAINMENT_RECEIPT_REQUIRED_CODE,
    });
  }
  if (isLoginAlert && alert.user && assignedTier === 'soc2') {
    pendingContainmentActions.push({
      action: 'disable_user',
      target: alert.user,
      requiresDecisionReceipt: true,
      blockCode: SOC_CONTAINMENT_RECEIPT_REQUIRED_CODE,
    });
  }

  const caseId = `soc_${createHash('sha256').update(`${alert.alertId}|${alert.title}`).digest('hex').slice(0, 12)}`;
  const body = {
    caseId,
    alertId: alert.alertId,
    title: alert.title,
    assignedTier,
    severity: alert.severity,
    riskScore,
    recommendedDisposition,
    mitreTechniques: [...new Set((alert.mitreTechniques ?? []).map((t) => t.toUpperCase()))].sort(),
    iocs,
    ...(isThisYouCard ? { isThisYouCard } : {}),
    pendingContainmentActions,
  };
  const triageSha256 = createHash('sha256').update(JSON.stringify(body), 'utf8').digest('hex');
  return { ...body, triageSha256 };
}

// ---------------------------------------------------------------------------
// 3. Offline Detection-as-Code Validator (Sigma YAML & Elastic JSON)
// ---------------------------------------------------------------------------

export interface DetectionRuleValidationResult {
  valid: boolean;
  format: 'elastic-json' | 'sigma-yaml';
  ruleId?: string;
  ruleName?: string;
  severity?: string;
  mitreTechniques: string[];
  errors: string[];
  warnings: string[];
  ruleSha256: string;
}

const MITRE_TECH_RE = /\bT\d{4}(?:\.\d{3})?\b/gi;
const OVERLY_BROAD_QUERY_RE = /^\s*(?:\*|\*:\*|event\.action\s*:\s*\*|process\.name\s*:\s*\*)\s*$/i;

export function validateDetectionRule(
  content: string,
  format: 'elastic-json' | 'sigma-yaml',
): DetectionRuleValidationResult {
  const raw = String(content ?? '');
  const ruleSha256 = createHash('sha256').update(raw, 'utf8').digest('hex');
  const errors: string[] = [];
  const warnings: string[] = [];
  const mitreSet = new Set<string>((raw.match(MITRE_TECH_RE) ?? []).map((t) => t.toUpperCase()));

  if (!raw.trim()) {
    return {
      valid: false,
      format,
      mitreTechniques: [],
      errors: ['Rule content is empty.'],
      warnings: [],
      ruleSha256,
    };
  }

  if (format === 'elastic-json') {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch (err) {
      return {
        valid: false,
        format,
        mitreTechniques: [...mitreSet].sort(),
        errors: [`Invalid Elastic JSON: ${err instanceof Error ? err.message : String(err)}`],
        warnings: [],
        ruleSha256,
      };
    }

    const ruleId = typeof parsed.rule_id === 'string' ? parsed.rule_id : typeof parsed.id === 'string' ? parsed.id : undefined;
    const ruleName = typeof parsed.name === 'string' ? parsed.name : undefined;
    const severity = typeof parsed.severity === 'string' ? parsed.severity : undefined;
    const query = typeof parsed.query === 'string' ? parsed.query : '';

    if (!ruleId) errors.push('Missing required field "rule_id" (or "id").');
    if (!ruleName) errors.push('Missing required field "name".');
    if (!parsed.description || typeof parsed.description !== 'string') errors.push('Missing required field "description".');
    if (!severity || !['low', 'medium', 'high', 'critical'].includes(severity.toLowerCase())) {
      errors.push('Field "severity" must be one of low | medium | high | critical.');
    }
    if (!query.trim()) {
      errors.push('Missing required detection "query".');
    } else if (OVERLY_BROAD_QUERY_RE.test(query)) {
      errors.push('Overly broad wildcard-only detection query rejected (would flood SOC alert queue).');
    }
    if (mitreSet.size === 0) warnings.push('No MITRE ATT&CK technique ID (e.g. T1059.001) referenced in rule.');

    return {
      valid: errors.length === 0,
      format,
      ...(ruleId ? { ruleId } : {}),
      ...(ruleName ? { ruleName } : {}),
      ...(severity ? { severity } : {}),
      mitreTechniques: [...mitreSet].sort(),
      errors,
      warnings,
      ruleSha256,
    };
  }

  // Lightweight zero-dep Sigma YAML structural validation
  const titleMatch = raw.match(/^\s*title:\s*(.+)$/m);
  const idMatch = raw.match(/^\s*id:\s*(.+)$/m);
  const levelMatch = raw.match(/^\s*level:\s*(.+)$/m);
  const hasLogsource = /^\s*logsource:\s*$/m.test(raw);
  const hasDetection = /^\s*detection:\s*$/m.test(raw);
  const hasCondition = /^\s+condition:\s*.+$/m.test(raw);

  const ruleName = titleMatch?.[1]?.trim().replace(/^["']|["']$/g, '');
  const ruleId = idMatch?.[1]?.trim().replace(/^["']|["']$/g, '');
  const severity = levelMatch?.[1]?.trim().replace(/^["']|["']$/g, '');

  if (!ruleName) errors.push('Sigma rule missing required "title:".');
  if (!ruleId) errors.push('Sigma rule missing required "id:".');
  if (!hasLogsource) errors.push('Sigma rule missing required "logsource:" section.');
  if (!hasDetection || !hasCondition) errors.push('Sigma rule missing required "detection:" with "condition:".');
  if (!severity || !['informational', 'low', 'medium', 'high', 'critical'].includes(severity.toLowerCase())) {
    errors.push('Sigma "level:" must be informational | low | medium | high | critical.');
  }
  if (/^\s+selection:\s*\*\s*$/m.test(raw)) {
    errors.push('Overly broad wildcard-only Sigma selection rejected.');
  }
  if (mitreSet.size === 0) warnings.push('Sigma rule has no MITRE ATT&CK technique tag (attack.tXXXX).');

  return {
    valid: errors.length === 0,
    format,
    ...(ruleId ? { ruleId } : {}),
    ...(ruleName ? { ruleName } : {}),
    ...(severity ? { severity } : {}),
    mitreTechniques: [...mitreSet].sort(),
    errors,
    warnings,
    ruleSha256,
  };
}

// ---------------------------------------------------------------------------
// 4. Detection-as-Code Exception Diff Builder (Non-Mutating Review Preview)
// ---------------------------------------------------------------------------

export interface DetectionExceptionEntry {
  id: string;
  name: string;
  description: string;
  field: string;
  operator: 'included' | 'excluded';
  value: string | string[];
}

export interface DetectionExceptionDiff {
  ruleId: string;
  beforeSha256: string;
  afterSha256: string;
  addedException: DetectionExceptionEntry;
  proposedRuleJson: string;
  requiresDecisionReceiptToApply: true;
  applyBlockCode: typeof SOC_CONTAINMENT_RECEIPT_REQUIRED_CODE;
}

export function buildDetectionExceptionDiff(
  ruleJsonRaw: string,
  exception: DetectionExceptionEntry,
): DetectionExceptionDiff {
  const parsed = JSON.parse(ruleJsonRaw) as Record<string, unknown>;
  const ruleId = String(parsed.rule_id ?? parsed.id ?? 'unknown-rule');
  const beforeSha256 = createHash('sha256').update(JSON.stringify(parsed, null, 2), 'utf8').digest('hex');

  const existing = Array.isArray(parsed.exceptions_list) ? [...parsed.exceptions_list] : [];
  existing.push({
    id: exception.id,
    name: exception.name,
    description: exception.description,
    entries: [{ field: exception.field, operator: exception.operator, value: exception.value }],
  });
  const next = { ...parsed, exceptions_list: existing };
  const proposedRuleJson = JSON.stringify(next, null, 2);
  const afterSha256 = createHash('sha256').update(proposedRuleJson, 'utf8').digest('hex');

  return {
    ruleId,
    beforeSha256,
    afterSha256,
    addedException: { ...exception },
    proposedRuleJson,
    requiresDecisionReceiptToApply: true,
    applyBlockCode: SOC_CONTAINMENT_RECEIPT_REQUIRED_CODE,
  };
}

// ---------------------------------------------------------------------------
// 5. Visibility-Gap & Runbook-Gap Analyzer
// ---------------------------------------------------------------------------

export interface CoverageGapReport {
  alertType: string;
  visibilityGapDetected: boolean;
  uncoveredMitreTechniques: string[];
  runbookGapDetected: boolean;
  matchedSkills: string[];
  suggestedSkillProposal?: {
    slug: string;
    title: string;
    targetTier: 'soc1' | 'soc2';
    requiresTestBeforeAdmit: true;
  };
}

export function detectCoverageAndRunbookGaps(input: {
  alertType: string;
  mitreTechniques: string[];
  existingRuleMitreTechniques: string[];
  existingSkillSlugs: string[];
}): CoverageGapReport {
  const coveredTechs = new Set(input.existingRuleMitreTechniques.map((t) => t.toUpperCase()));
  const uncoveredMitreTechniques = [...new Set(input.mitreTechniques.map((t) => t.toUpperCase()))]
    .filter((t) => !coveredTechs.has(t))
    .sort();

  const normalizedType = input.alertType.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const tokens = normalizedType.split('-').filter((t) => t.length >= 3);
  const matchedSkills = input.existingSkillSlugs.filter((slug) => {
    const lower = slug.toLowerCase();
    return tokens.some((tok) => lower.includes(tok));
  });

  const runbookGapDetected = matchedSkills.length === 0;
  return {
    alertType: input.alertType,
    visibilityGapDetected: uncoveredMitreTechniques.length > 0,
    uncoveredMitreTechniques,
    runbookGapDetected,
    matchedSkills,
    ...(runbookGapDetected
      ? {
          suggestedSkillProposal: {
            slug: `soc-playbook-${normalizedType.slice(0, 36) || 'incident'}`,
            title: `SOC Playbook: ${input.alertType}`,
            targetTier: uncoveredMitreTechniques.length > 0 ? 'soc2' : 'soc1',
            requiresTestBeforeAdmit: true,
          },
        }
      : {}),
  };
}
