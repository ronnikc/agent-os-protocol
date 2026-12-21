// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Offline, Read-Only Cryptographic Asset Discovery & CycloneDX 1.6 CBOM Scanner.
 *
 * Clean-room implementation grounded in NIST SP 1800-38B and CycloneDX 1.6 CBOM
 * (`cryptographic-asset` components + `cryptoProperties`).
 *
 * Security invariants:
 * - Strictly offline and read-only (zero network calls, zero file mutations).
 * - Never prints or persists raw private keys, PEM bodies, or secret values.
 * - Explicitly accounts for every skipped/unread file with a deterministic reason.
 * - Rejects path traversal escapes outside the target `rootDir`.
 */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';

export type QuantumRiskLevel = 'critical' | 'high' | 'medium' | 'quantum-safe';

export type CryptoPrimitiveKind =
  | 'pke'
  | 'signature'
  | 'key-agree'
  | 'kem'
  | 'hash'
  | 'ae'
  | 'block-cipher'
  | 'stream-cipher'
  | 'protocol'
  | 'x509-material';

export interface CbomFinding {
  id: string;
  ruleId: string;
  algorithm: string;
  primitive: CryptoPrimitiveKind;
  oid?: string;
  nistQuantumSecurityLevel: 0 | 1 | 3 | 5;
  quantumRisk: QuantumRiskLevel;
  hndlExposure: 'high' | 'moderate' | 'low' | 'none';
  nistReplacement: string;
  file: string;
  line: number;
  category: 'code' | 'iac-config' | 'certificate' | 'dependency';
}

export interface CbomSkippedFile {
  path: string;
  reason: 'ignored-dir' | 'lockfile' | 'binary-or-unsupported-ext' | 'too-large' | 'symlink-escape' | 'unreadable';
}

export interface CbomAllowlistEntry {
  ruleId: string;
  path: string;
  line?: number;
  reason: string;
}

export interface CbomSuppressedFinding extends CbomFinding {
  suppressionSource: 'allowlist' | 'inline-comment';
  suppressionReason: string;
}

export interface CycloneDxCbomComponent {
  type: 'cryptographic-asset';
  'bom-ref': string;
  name: string;
  cryptoProperties: {
    assetType: 'algorithm' | 'certificate' | 'protocol';
    oid?: string;
    algorithmProperties?: {
      primitive: string;
      nistQuantumSecurityLevel: number;
      classicalSecurityLevel?: number;
    };
  };
  evidence: {
    occurrences: Array<{ location: string; line: number }>;
  };
  properties: Array<{ name: string; value: string }>;
}

export interface CycloneDx16CbomDocument {
  bomFormat: 'CycloneDX';
  specVersion: '1.6';
  version: 1;
  metadata: {
    timestamp: string;
    tools: {
      components: Array<{
        type: 'application';
        name: string;
        version: string;
      }>;
    };
    properties: Array<{ name: string; value: string }>;
  };
  components: CycloneDxCbomComponent[];
}

export interface CbomScanSummary {
  filesScanned: number;
  filesSkipped: number;
  totalFindings: number;
  suppressedFindings: number;
  countsByRisk: Record<QuantumRiskLevel, number>;
  quantumReadinessScore: number;
  hasHybridOrPqc: boolean;
}

export interface CbomScanResult {
  rootDir: string;
  summary: CbomScanSummary;
  findings: CbomFinding[];
  suppressedFindings: CbomSuppressedFinding[];
  skippedFiles: CbomSkippedFile[];
  cbom: CycloneDx16CbomDocument;
  cbomSha256: string;
}

export interface CbomScanOptions {
  rootDir: string;
  maxFileBytes?: number;
  maxFiles?: number;
  includeTimestamp?: string;
  toolVersion?: string;
  /** Explicit allow-list entries (`{ ruleId, path, line?, reason }`). */
  allowlist?: CbomAllowlistEntry[];
  /** Optional path to a JSON allow-list file (defaults to `<rootDir>/.agent-os-cbom-allow.json` if present). */
  allowlistPath?: string;
  /** If true, also flag public-only PEM blocks (`BEGIN [RSA|EC] PUBLIC KEY`). Default: false. */
  includePublicKeyPems?: boolean;
}

interface CryptoDetectionRule {
  ruleId: string;
  algorithm: string;
  primitive: CryptoPrimitiveKind;
  oid?: string;
  nistQuantumSecurityLevel: 0 | 1 | 3 | 5;
  classicalSecurityLevel?: number;
  quantumRisk: QuantumRiskLevel;
  hndlExposure: 'high' | 'moderate' | 'low' | 'none';
  nistReplacement: string;
  assetType: 'algorithm' | 'certificate' | 'protocol';
  pattern: RegExp;
}

const DEFAULT_MAX_FILE_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_MAX_FILES = 5000;

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'target',
  '.next',
  '.nuxt',
  '.venv',
  'venv',
  '__pycache__',
  'coverage',
  '.turbo',
]);

const SCANNABLE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.go', '.rs', '.java', '.kt', '.cs', '.rb', '.php', '.c', '.h', '.cpp', '.hpp',
  '.json', '.yaml', '.yml', '.toml', '.tf', '.tfvars', '.conf', '.cfg', '.ini', '.env',
  '.pem', '.crt', '.cer', '.pub', '.sh',
]);

const SCANNABLE_BASENAMES = new Set([
  'Dockerfile',
  'sshd_config',
  'nginx.conf',
  'go.mod',
  'Cargo.toml',
  'pyproject.toml',
  'package.json',
]);

const LOCKFILE_BASENAMES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'Cargo.lock',
  'go.sum',
  'poetry.lock',
  'uv.lock',
  'composer.lock',
  'Gemfile.lock',
  'Pipfile.lock',
]);

const DEFAULT_ALLOWLIST_FILENAME = '.agent-os-cbom-allow.json';

const PUBLIC_PEM_RULE: CryptoDetectionRule = {
  ruleId: 'CBOM-X509-PUBLIC-PEM',
  algorithm: 'Public Key PEM Material',
  primitive: 'x509-material',
  nistQuantumSecurityLevel: 0,
  quantumRisk: 'medium',
  hndlExposure: 'low',
  nistReplacement: 'Optional inventory of public verification keys',
  assetType: 'certificate',
  pattern: /-----BEGIN (?:(?:RSA|EC) )?PUBLIC KEY-----/,
};

const CRYPTO_RULES: CryptoDetectionRule[] = [
  // Critical: Broken or Harvest-Now-Decrypt-Later key exchange / PKE / deprecated hashes
  {
    ruleId: 'CBOM-RSA-PKE-SIG',
    algorithm: 'RSA',
    primitive: 'pke',
    oid: '1.2.840.113549.1.1.1',
    nistQuantumSecurityLevel: 0,
    classicalSecurityLevel: 112,
    quantumRisk: 'critical',
    hndlExposure: 'high',
    nistReplacement: 'ML-KEM-768 (FIPS-203) for key establishment; ML-DSA-65 (FIPS-204) for signatures',
    assetType: 'algorithm',
    pattern: /(?:\b(?:RSASSA-PKCS1-v1_5|RSA-OAEP|RSA-PSS|RS256|RS384|RS512|rsa\.GenerateKey|RSA_generate_key|BEGIN RSA PRIVATE KEY)\b|generateKeyPairSync\(\s*['"]rsa['"])/i,
  },
  {
    ruleId: 'CBOM-ECDSA-ECDH-CLASSICAL',
    algorithm: 'ECDSA/ECDHE (NIST P-256/P-384/secp256k1)',
    primitive: 'key-agree',
    oid: '1.2.840.10045.2.1',
    nistQuantumSecurityLevel: 0,
    classicalSecurityLevel: 128,
    quantumRisk: 'high',
    hndlExposure: 'high',
    nistReplacement: 'X25519+ML-KEM-768 hybrid KEM (FIPS-203) and Ed25519+ML-DSA-65 hybrid signatures (FIPS-204)',
    assetType: 'algorithm',
    pattern: /(?:\b(?:prime256v1|secp256r1|secp384r1|secp256k1|ECDHE-RSA|ECDHE-ECDSA|elliptic\.P256|BEGIN EC PRIVATE KEY)\b|createECDH\()/i,
  },
  {
    ruleId: 'CBOM-BROKEN-HASH-MD5-SHA1',
    algorithm: 'MD5/SHA-1',
    primitive: 'hash',
    oid: '1.3.14.3.2.26',
    nistQuantumSecurityLevel: 0,
    classicalSecurityLevel: 64,
    quantumRisk: 'critical',
    hndlExposure: 'moderate',
    nistReplacement: 'SHA-256 / SHA-384 / SHA3-256 (FIPS-180-4 / FIPS-202)',
    assetType: 'algorithm',
    pattern: /(?:createHash\(\s*['"](?:md5|sha1)['"]\s*\)|\b(?:hashlib\.(?:md5|sha1)|crypto\/(?:md5|sha1)|MD5_Init|SHA1_Init)\b)/i,
  },
  {
    ruleId: 'CBOM-LEGACY-TLS-PROTOCOL',
    algorithm: 'TLS 1.0 / 1.1',
    primitive: 'protocol',
    nistQuantumSecurityLevel: 0,
    classicalSecurityLevel: 80,
    quantumRisk: 'critical',
    hndlExposure: 'high',
    nistReplacement: 'TLS 1.3 with X25519MLKEM768 hybrid key exchange',
    assetType: 'protocol',
    pattern: /\b(?:TLSv1\.0|TLSv1\.1|TLSv1_method|ssl_protocols[^;\n]*TLSv1(?:\.1)?\b|VersionTLS10|VersionTLS11)\b/,
  },
  {
    ruleId: 'CBOM-CLASSICAL-ED25519-X25519',
    algorithm: 'Ed25519 / X25519 (Classical-Only)',
    primitive: 'signature',
    oid: '1.3.101.112',
    nistQuantumSecurityLevel: 0,
    classicalSecurityLevel: 128,
    quantumRisk: 'medium',
    hndlExposure: 'moderate',
    nistReplacement: 'Always-Hybrid Ed25519+ML-DSA-65 (FIPS-204) / X25519+ML-KEM-768 (FIPS-203)',
    assetType: 'algorithm',
    pattern: /(?:generateKeyPairSync\(\s*['"](?:ed25519|x25519)['"]|\b(?:crypto\/ed25519|ed25519_dalek|Ed25519PrivateKey)\b)/,
  },
  {
    ruleId: 'CBOM-X509-PEM-MATERIAL',
    algorithm: 'X.509 PEM Certificate / Private Key Material',
    primitive: 'x509-material',
    nistQuantumSecurityLevel: 0,
    quantumRisk: 'medium',
    hndlExposure: 'moderate',
    nistReplacement: 'Inventory certificate chain & migrate to hybrid Catalyst/Composite X.509 PQC certificates',
    assetType: 'certificate',
    pattern: /-----BEGIN (?:CERTIFICATE|(?:ENCRYPTED )?PRIVATE KEY)-----/,
  },
  // Quantum-safe / Hybrid PQC primitives
  {
    ruleId: 'CBOM-PQC-ML-KEM-768',
    algorithm: 'ML-KEM-768 (NIST FIPS-203)',
    primitive: 'kem',
    oid: '2.16.840.1.101.3.4.4.2',
    nistQuantumSecurityLevel: 3,
    classicalSecurityLevel: 192,
    quantumRisk: 'quantum-safe',
    hndlExposure: 'none',
    nistReplacement: 'Compliant (NIST FIPS-203 ML-KEM-768 / X25519MLKEM768 hybrid)',
    assetType: 'algorithm',
    pattern: /\b(?:ML-KEM-768|ml_kem768|X25519MLKEM768|x25519-mlkem768|mlkem768x25519)\b/i,
  },
  {
    ruleId: 'CBOM-PQC-ML-DSA-65',
    algorithm: 'ML-DSA-65 (NIST FIPS-204)',
    primitive: 'signature',
    oid: '2.16.840.1.101.3.4.4.18',
    nistQuantumSecurityLevel: 3,
    classicalSecurityLevel: 192,
    quantumRisk: 'quantum-safe',
    hndlExposure: 'none',
    nistReplacement: 'Compliant (NIST FIPS-204 ML-DSA-65)',
    assetType: 'algorithm',
    pattern: /\b(?:ML-DSA-65|ml_dsa65|ML-DSA-87|ml_dsa87)\b/i,
  },
  {
    ruleId: 'CBOM-PQC-SLH-DSA',
    algorithm: 'SLH-DSA-SHA2-128s (NIST FIPS-205)',
    primitive: 'signature',
    oid: '2.16.840.1.101.3.4.3.20',
    nistQuantumSecurityLevel: 1,
    classicalSecurityLevel: 128,
    quantumRisk: 'quantum-safe',
    hndlExposure: 'none',
    nistReplacement: 'Compliant (NIST FIPS-205 Stateless Hash-Based Signatures)',
    assetType: 'algorithm',
    pattern: /\b(?:SLH-DSA-SHA2-128s|slh_dsa_sha2_128s|SLH-DSA)\b/i,
  },
  {
    ruleId: 'CBOM-SYMMETRIC-AES256-GCM',
    algorithm: 'AES-256-GCM',
    primitive: 'ae',
    oid: '2.16.840.1.101.3.4.1.46',
    nistQuantumSecurityLevel: 1,
    classicalSecurityLevel: 256,
    quantumRisk: 'quantum-safe',
    hndlExposure: 'none',
    nistReplacement: 'Compliant (256-bit symmetric AEAD retains >= 128-bit post-Grover security)',
    assetType: 'algorithm',
    pattern: /\b(?:aes-256-gcm|AES-256-GCM|AES_256_GCM)\b/,
  },
];

function classifyFileCategory(relPath: string): CbomFinding['category'] {
  const lower = relPath.toLowerCase();
  if (lower.endsWith('.pem') || lower.endsWith('.crt') || lower.endsWith('.cer') || lower.endsWith('.pub')) {
    return 'certificate';
  }
  if (
    lower.endsWith('package.json') ||
    lower.endsWith('cargo.toml') ||
    lower.endsWith('go.mod') ||
    lower.endsWith('pyproject.toml')
  ) {
    return 'dependency';
  }
  if (
    lower.endsWith('.tf') ||
    lower.endsWith('.tfvars') ||
    lower.endsWith('.yaml') ||
    lower.endsWith('.yml') ||
    lower.endsWith('.conf') ||
    lower.includes('dockerfile') ||
    lower.includes('sshd_config') ||
    lower.includes('nginx')
  ) {
    return 'iac-config';
  }
  return 'code';
}

function isScannableFileName(fileName: string): boolean {
  if (SCANNABLE_BASENAMES.has(fileName) || fileName.startsWith('Dockerfile')) return true;
  const ext = extname(fileName).toLowerCase();
  return SCANNABLE_EXTENSIONS.has(ext);
}

const HASH_COMMENT_EXTS = new Set(['.py', '.rb', '.sh', '.toml', '.yaml', '.yml', '.conf', '.cfg', '.ini', '.env']);
const SLASH_COMMENT_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.go', '.rs', '.java', '.kt', '.cs', '.php', '.c', '.h', '.cpp', '.hpp',
]);

interface InlineSuppression {
  ruleId: string;
  reason: string;
}

/**
 * Parses explicit inline suppression directives from a raw line:
 *   `cbom-ignore: CBOM-BROKEN-HASH-MD5-SHA1 reason="Git blob SHA-1 for GitHub contents API"`
 * Fail-closed: directives without a non-empty `reason="..."` (or `reason='...'`) are ignored.
 */
function parseInlineSuppression(rawLine: string): InlineSuppression | null {
  const m = /cbom-ignore:\s*([A-Z0-9_-]+|\*)\s+reason=(?:"([^"]+)"|'([^']+)')/i.exec(rawLine);
  if (!m) return null;
  const ruleId = m[1]!.trim();
  const reason = (m[2] ?? m[3] ?? '').trim();
  if (!ruleId || !reason) return null;
  return { ruleId, reason };
}

/**
 * Strips comment-only text from source lines while preserving string literals (e.g. `https://...`)
 * so prose comments mentioning algorithms like `secp256k1` do not create false-positive findings.
 */
function stripCommentsFromLines(lines: string[], ext: string): string[] {
  const supportsSlash = SLASH_COMMENT_EXTS.has(ext);
  const supportsHash = HASH_COMMENT_EXTS.has(ext);
  if (!supportsSlash && !supportsHash) return lines;

  const out: string[] = [];
  let inBlockComment = false;

  for (const rawLine of lines) {
    let result = '';
    let inQuote: '"' | "'" | '`' | null = null;
    let escaped = false;

    for (let i = 0; i < rawLine.length; i += 1) {
      const ch = rawLine[i]!;
      const next = rawLine[i + 1];

      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false;
          i += 1;
        }
        continue;
      }

      if (inQuote) {
        result += ch;
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === inQuote) {
          inQuote = null;
        }
        continue;
      }

      if (ch === '"' || ch === "'" || ch === '`') {
        inQuote = ch;
        result += ch;
        continue;
      }

      if (supportsSlash && ch === '/' && next === '/') {
        break;
      }
      if (supportsSlash && ch === '/' && next === '*') {
        inBlockComment = true;
        i += 1;
        continue;
      }
      if (supportsHash && ch === '#') {
        break;
      }

      result += ch;
    }

    out.push(result);
  }

  return out;
}

function loadAllowlistEntries(canonicalRoot: string, options: CbomScanOptions): CbomAllowlistEntry[] {
  const entries: CbomAllowlistEntry[] = [];
  const candidatePath = options.allowlistPath
    ? resolve(options.allowlistPath)
    : join(canonicalRoot, DEFAULT_ALLOWLIST_FILENAME);

  if (existsSync(candidatePath)) {
    const raw = JSON.parse(readFileSync(candidatePath, 'utf8')) as unknown;
    const list = Array.isArray(raw)
      ? raw
      : raw && typeof raw === 'object' && Array.isArray((raw as { allow?: unknown }).allow)
        ? (raw as { allow: unknown[] }).allow
        : [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const e = item as Record<string, unknown>;
      const ruleId = typeof e.ruleId === 'string' ? e.ruleId.trim() : typeof e.rule === 'string' ? e.rule.trim() : '';
      const path = typeof e.path === 'string' ? e.path.trim().replaceAll('\\', '/') : '';
      const reason = typeof e.reason === 'string' ? e.reason.trim() : '';
      const line = typeof e.line === 'number' && Number.isInteger(e.line) && e.line > 0 ? e.line : undefined;
      if (ruleId && path && reason) {
        entries.push({ ruleId, path, ...(line !== undefined ? { line } : {}), reason });
      }
    }
  }

  if (options.allowlist) {
    for (const item of options.allowlist) {
      const ruleId = item.ruleId?.trim();
      const path = item.path?.trim().replaceAll('\\', '/');
      const reason = item.reason?.trim();
      if (ruleId && path && reason) {
        entries.push({ ruleId, path, ...(item.line !== undefined ? { line: item.line } : {}), reason });
      }
    }
  }

  return entries;
}

function matchAllowlistEntry(
  entries: CbomAllowlistEntry[],
  ruleId: string,
  relPath: string,
  lineNum: number,
): CbomAllowlistEntry | undefined {
  for (const entry of entries) {
    if (entry.ruleId !== '*' && entry.ruleId !== ruleId) continue;
    const pathMatches = entry.path.endsWith('*')
      ? relPath.startsWith(entry.path.slice(0, -1))
      : entry.path === relPath;
    if (!pathMatches) continue;
    if (entry.line !== undefined && entry.line !== lineNum) continue;
    return entry;
  }
  return undefined;
}

/**
 * Computes a deterministic 0–100 Quantum Readiness Score:
 * - Starts at 100 when no findings exist or only quantum-safe findings exist.
 * - Deducts weighted penalties for distinct vulnerable algorithms (critical: -25, high: -15, medium: -6).
 * - Adds +10 bonus (capped at 100) when NIST FIPS-203/204/205 hybrid PQC primitives are present.
 */
function computeQuantumReadinessScore(findings: CbomFinding[]): {
  score: number;
  hasHybridOrPqc: boolean;
} {
  const seenRuleRisk = new Map<string, QuantumRiskLevel>();
  let hasHybridOrPqc = false;
  for (const f of findings) {
    seenRuleRisk.set(f.ruleId, f.quantumRisk);
    if (f.ruleId === 'CBOM-PQC-ML-KEM-768' || f.ruleId === 'CBOM-PQC-ML-DSA-65' || f.ruleId === 'CBOM-PQC-SLH-DSA') {
      hasHybridOrPqc = true;
    }
  }
  let score = 100;
  for (const risk of seenRuleRisk.values()) {
    if (risk === 'critical') score -= 25;
    else if (risk === 'high') score -= 15;
    else if (risk === 'medium') score -= 6;
  }
  if (hasHybridOrPqc && score < 100) {
    score = Math.min(100, score + 10);
  }
  return { score: Math.max(0, Math.min(100, score)), hasHybridOrPqc };
}

/**
 * Runs an offline, read-only cryptographic discovery scan across `rootDir`
 * and returns findings, explicit coverage accounting, and a CycloneDX 1.6 CBOM JSON document.
 */
export function scanWorkspaceForCbom(options: CbomScanOptions): CbomScanResult {
  const resolvedRoot = resolve(options.rootDir);
  if (!existsSync(resolvedRoot)) {
    throw new Error(`CBOM_ROOT_NOT_FOUND: Directory does not exist: ${resolvedRoot}`);
  }
  const canonicalRoot = realpathSync(resolvedRoot);
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const toolVersion = options.toolVersion ?? '6.0.0';
  const activeRules = options.includePublicKeyPems ? [...CRYPTO_RULES, PUBLIC_PEM_RULE] : CRYPTO_RULES;
  const allowlistEntries = loadAllowlistEntries(canonicalRoot, options);

  const findings: CbomFinding[] = [];
  const suppressedFindings: CbomSuppressedFinding[] = [];
  const skippedFiles: CbomSkippedFile[] = [];
  let filesScanned = 0;

  function walk(currentDir: string): void {
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      skippedFiles.push({
        path: relative(canonicalRoot, currentDir).replaceAll('\\', '/') || '.',
        reason: 'unreadable',
      });
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (filesScanned >= maxFiles) return;
      const fullPath = join(currentDir, entry.name);
      const relPath = relative(canonicalRoot, fullPath).replaceAll('\\', '/');

      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) {
          skippedFiles.push({ path: relPath, reason: 'ignored-dir' });
          continue;
        }
        walk(fullPath);
        continue;
      }

      if (entry.isSymbolicLink()) {
        try {
          const target = realpathSync(fullPath);
          if (target !== canonicalRoot && !target.startsWith(`${canonicalRoot}${sep}`)) {
            skippedFiles.push({ path: relPath, reason: 'symlink-escape' });
            continue;
          }
        } catch {
          skippedFiles.push({ path: relPath, reason: 'unreadable' });
          continue;
        }
      }

      if (LOCKFILE_BASENAMES.has(entry.name)) {
        skippedFiles.push({ path: relPath, reason: 'lockfile' });
        continue;
      }

      if (entry.name === DEFAULT_ALLOWLIST_FILENAME) {
        skippedFiles.push({ path: relPath, reason: 'ignored-dir' });
        continue;
      }

      if (!isScannableFileName(entry.name)) {
        skippedFiles.push({ path: relPath, reason: 'binary-or-unsupported-ext' });
        continue;
      }

      let st;
      try {
        st = lstatSync(fullPath);
      } catch {
        skippedFiles.push({ path: relPath, reason: 'unreadable' });
        continue;
      }

      if (st.size > maxFileBytes) {
        skippedFiles.push({ path: relPath, reason: 'too-large' });
        continue;
      }

      let raw: string;
      try {
        const buf = readFileSync(fullPath);
        // Detect NUL bytes -> skip binary content cleanly
        if (buf.includes(0)) {
          skippedFiles.push({ path: relPath, reason: 'binary-or-unsupported-ext' });
          continue;
        }
        raw = buf.toString('utf8');
      } catch {
        skippedFiles.push({ path: relPath, reason: 'unreadable' });
        continue;
      }

      filesScanned += 1;
      const category = classifyFileCategory(relPath);
      const rawLines = raw.split(/\r?\n/);
      const fileExt = extname(entry.name).toLowerCase();
      const scanLines = category === 'code' || category === 'iac-config'
        ? stripCommentsFromLines(rawLines, fileExt)
        : rawLines;
      const inlineDirectives = rawLines.map((l) => parseInlineSuppression(l));

      for (let idx = 0; idx < scanLines.length; idx += 1) {
        const lineText = scanLines[idx] ?? '';
        if (!lineText.trim()) continue;
        for (const rule of activeRules) {
          if (rule.pattern.test(lineText)) {
            const lineNum = idx + 1;
            const id = createHash('sha256')
              .update(`${rule.ruleId}:${relPath}:${lineNum}`)
              .digest('hex')
              .slice(0, 16);
            const finding: CbomFinding = {
              id,
              ruleId: rule.ruleId,
              algorithm: rule.algorithm,
              primitive: rule.primitive,
              ...(rule.oid ? { oid: rule.oid } : {}),
              nistQuantumSecurityLevel: rule.nistQuantumSecurityLevel,
              quantumRisk: rule.quantumRisk,
              hndlExposure: rule.hndlExposure,
              nistReplacement: rule.nistReplacement,
              file: relPath,
              line: lineNum,
              category,
            };

            const allowMatch = matchAllowlistEntry(allowlistEntries, rule.ruleId, relPath, lineNum);
            const sameLineDir = inlineDirectives[idx];
            const prevLineDir = idx > 0 ? inlineDirectives[idx - 1] : null;
            const inlineMatch =
              sameLineDir && (sameLineDir.ruleId === '*' || sameLineDir.ruleId === rule.ruleId)
                ? sameLineDir
                : prevLineDir && (prevLineDir.ruleId === '*' || prevLineDir.ruleId === rule.ruleId)
                  ? prevLineDir
                  : null;

            if (allowMatch) {
              suppressedFindings.push({
                ...finding,
                suppressionSource: 'allowlist',
                suppressionReason: allowMatch.reason,
              });
            } else if (inlineMatch) {
              suppressedFindings.push({
                ...finding,
                suppressionSource: 'inline-comment',
                suppressionReason: inlineMatch.reason,
              });
            } else {
              findings.push(finding);
            }
          }
        }
      }
    }
  }

  walk(canonicalRoot);

  const countsByRisk: Record<QuantumRiskLevel, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    'quantum-safe': 0,
  };
  for (const f of findings) {
    countsByRisk[f.quantumRisk] += 1;
  }
  const { score: quantumReadinessScore, hasHybridOrPqc } = computeQuantumReadinessScore(findings);

  // Build CycloneDX 1.6 CBOM components grouped deterministically by ruleId
  const byRule = new Map<string, CbomFinding[]>();
  for (const f of findings) {
    const arr = byRule.get(f.ruleId) ?? [];
    arr.push(f);
    byRule.set(f.ruleId, arr);
  }

  const components: CycloneDxCbomComponent[] = [];
  for (const rule of activeRules) {
    const group = byRule.get(rule.ruleId);
    if (!group || group.length === 0) continue;
    components.push({
      type: 'cryptographic-asset',
      'bom-ref': `crypto:${rule.ruleId.toLowerCase()}`,
      name: rule.algorithm,
      cryptoProperties: {
        assetType: rule.assetType,
        ...(rule.oid ? { oid: rule.oid } : {}),
        ...(rule.assetType === 'algorithm'
          ? {
              algorithmProperties: {
                primitive: rule.primitive,
                nistQuantumSecurityLevel: rule.nistQuantumSecurityLevel,
                ...(rule.classicalSecurityLevel !== undefined
                  ? { classicalSecurityLevel: rule.classicalSecurityLevel }
                  : {}),
              },
            }
          : {}),
      },
      evidence: {
        occurrences: group.map((g) => ({ location: g.file, line: g.line })),
      },
      properties: [
        { name: 'agent-os:ruleId', value: rule.ruleId },
        { name: 'agent-os:quantumRisk', value: rule.quantumRisk },
        { name: 'agent-os:hndlExposure', value: rule.hndlExposure },
        { name: 'agent-os:nistReplacement', value: rule.nistReplacement },
      ],
    });
  }

  const timestamp = options.includeTimestamp ?? '2026-12-13T00:00:00.000Z';
  const cbom: CycloneDx16CbomDocument = {
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    version: 1,
    metadata: {
      timestamp,
      tools: {
        components: [
          {
            type: 'application',
            name: '@agent-os-protocol/pq-crypto-cbom',
            version: toolVersion,
          },
        ],
      },
      properties: [
        { name: 'agent-os:filesScanned', value: String(filesScanned) },
        { name: 'agent-os:filesSkipped', value: String(skippedFiles.length) },
        { name: 'agent-os:suppressedFindings', value: String(suppressedFindings.length) },
        { name: 'agent-os:quantumReadinessScore', value: String(quantumReadinessScore) },
        { name: 'agent-os:hasHybridOrPqc', value: String(hasHybridOrPqc) },
      ],
    },
    components,
  };

  // Deterministic digest over components + coverage + suppressions (excluding wall-clock timestamp)
  const cbomSha256 = createHash('sha256')
    .update(
      JSON.stringify({
        specVersion: cbom.specVersion,
        components: cbom.components,
        filesScanned,
        skippedCount: skippedFiles.length,
        suppressedCount: suppressedFindings.length,
      }),
    )
    .digest('hex');

  return {
    rootDir: canonicalRoot,
    summary: {
      filesScanned,
      filesSkipped: skippedFiles.length,
      totalFindings: findings.length,
      suppressedFindings: suppressedFindings.length,
      countsByRisk,
      quantumReadinessScore,
      hasHybridOrPqc,
    },
    findings,
    suppressedFindings,
    skippedFiles,
    cbom,
    cbomSha256,
  };
}

/**
 * Exports CBOM findings (excluding quantum-safe findings) as SARIF 2.1.0 for GitHub Code Scanning / CI gates.
 */
export function renderCbomSarif(result: CbomScanResult, toolVersion = '6.0.0'): Record<string, unknown> {
  const vulnerable = result.findings.filter((f) => f.quantumRisk !== 'quantum-safe');
  const rules = CRYPTO_RULES.filter((r) => r.quantumRisk !== 'quantum-safe').map((r) => ({
    id: r.ruleId,
    name: r.algorithm,
    shortDescription: { text: `Quantum-vulnerable cryptographic asset: ${r.algorithm}` },
    help: { text: `Recommended migration: ${r.nistReplacement}` },
    defaultConfiguration: {
      level: r.quantumRisk === 'critical' ? 'error' : r.quantumRisk === 'high' ? 'warning' : 'note',
    },
  }));

  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'Agent OS Protocol CBOM Scanner',
            version: toolVersion,
            informationUri: 'https://agent-os-protocol.com/',
            rules,
          },
        },
        results: vulnerable.map((f) => ({
          ruleId: f.ruleId,
          level: f.quantumRisk === 'critical' ? 'error' : f.quantumRisk === 'high' ? 'warning' : 'note',
          message: {
            text: `${f.algorithm} detected (quantumRisk=${f.quantumRisk}, hndlExposure=${f.hndlExposure}). Recommended: ${f.nistReplacement}.`,
          },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: f.file },
                region: { startLine: f.line },
              },
            },
          ],
        })),
      },
    ],
  };
}
