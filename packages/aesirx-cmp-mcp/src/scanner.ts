// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
//
// Phase 4 Sprint 4.2.0 — Read-only workspace framework detector & static privacy scanner.

import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { extname, join, relative } from 'node:path';
import {
  validateDisclosureManifest,
  type DisclosureManifest,
} from '@agent-os/consent-negotiation';

export type DetectedFramework =
  | 'nextjs-app'
  | 'nextjs-pages'
  | 'react-vite'
  | 'wordpress'
  | 'static-html'
  | 'unknown';

export interface TrackerFinding {
  file: string;
  vendor: string;
  pattern: string;
  severity: 'high' | 'medium';
  recommendation: string;
}

export interface PrivacyScanReport {
  workspaceDir: string;
  framework: DetectedFramework;
  filesScanned: number;
  manifestPath: string | null;
  manifestValid: boolean;
  manifestIssues: string[];
  gpcConfigured: boolean;
  trackerFindings: TrackerFinding[];
  compliantBaseline: boolean;
}

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', '.next', 'build', 'coverage', '.turbo']);
const SCANNABLE_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.html', '.htm', '.php']);

const TRACKER_SIGNATURES: Array<{ vendor: string; regex: RegExp; severity: 'high' | 'medium' }> = [
  { vendor: 'Google Tag Manager', regex: /googletagmanager\.com\/gtm\.js/i, severity: 'high' },
  { vendor: 'Google Analytics', regex: /google-analytics\.com|gtag\s*\(\s*['"]config['"]/i, severity: 'high' },
  { vendor: 'Meta Pixel', regex: /connect\.facebook\.net|fbq\s*\(\s*['"]init['"]/i, severity: 'high' },
  { vendor: 'DoubleClick / Google Ads', regex: /doubleclick\.net|googlesyndication\.com/i, severity: 'high' },
  { vendor: 'Hotjar', regex: /static\.hotjar\.com/i, severity: 'medium' },
  { vendor: 'Microsoft Clarity', regex: /clarity\.ms\/tag/i, severity: 'medium' },
  { vendor: 'Mixpanel', regex: /cdn\.mxpnl\.com|mixpanel\.init/i, severity: 'medium' },
  { vendor: 'Segment', regex: /cdn\.segment\.com\/analytics\.js/i, severity: 'high' },
  { vendor: 'TikTok Pixel', regex: /analytics\.tiktok\.com/i, severity: 'high' },
];

export async function detectSiteFramework(workspaceDir: string): Promise<DetectedFramework> {
  if (
    existsSync(join(workspaceDir, 'wp-content')) ||
    existsSync(join(workspaceDir, 'wp-config.php')) ||
    existsSync(join(workspaceDir, 'wp-includes'))
  ) {
    return 'wordpress';
  }

  const pkgPath = join(workspaceDir, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const deps = { ...pkg.dependencies, ...pkg.devDependencies };
      if (deps.next) {
        if (existsSync(join(workspaceDir, 'app')) || existsSync(join(workspaceDir, 'src', 'app'))) {
          return 'nextjs-app';
        }
        return 'nextjs-pages';
      }
      if (deps.react || deps.vite) {
        return 'react-vite';
      }
    } catch {
      // fall through
    }
  }

  if (existsSync(join(workspaceDir, 'index.html')) || existsSync(join(workspaceDir, 'public', 'index.html'))) {
    return 'static-html';
  }
  return 'unknown';
}

async function collectFiles(root: string, current = root, out: string[] = []): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(current, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = join(current, entry.name);
    if (entry.isDirectory()) {
      await collectFiles(root, full, out);
    } else if (entry.isFile() && SCANNABLE_EXTS.has(extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

export async function scanWorkspacePrivacy(workspaceDir: string): Promise<PrivacyScanReport> {
  const framework = await detectSiteFramework(workspaceDir);
  const files = await collectFiles(workspaceDir);
  const trackerFindings: TrackerFinding[] = [];
  let gpcConfigured = false;

  for (const file of files) {
    const content = await readFile(file, 'utf8');
    if (/globalPrivacyControl|Sec-GPC|gpcEnforced/i.test(content)) {
      gpcConfigured = true;
    }
    for (const sig of TRACKER_SIGNATURES) {
      if (sig.regex.test(content)) {
        trackerFindings.push({
          file: relative(workspaceDir, file).replace(/\\/g, '/'),
          vendor: sig.vendor,
          pattern: sig.regex.source,
          severity: sig.severity,
          recommendation: `Gate '${sig.vendor}' behind fail-closed ePD 5(3) consent and declare it in namedRecipients before loading.`,
        });
      }
    }
  }

  // Also check CMP config for gpcEnforced
  for (const cfgCandidate of [
    join(workspaceDir, 'aesirx-cmp.config.json'),
    join(workspaceDir, 'wp-content', 'plugins', 'aesirx-consent', 'aesirx-phase4-config.json'),
  ]) {
    if (existsSync(cfgCandidate)) {
      try {
        const cfg = JSON.parse(await readFile(cfgCandidate, 'utf8')) as { gpcEnforced?: boolean };
        if (cfg.gpcEnforced) gpcConfigured = true;
      } catch {
        // ignore invalid json here
      }
    }
  }

  // Locate and validate ePD 5(3) Disclosure Manifest
  const manifestCandidates = [
    join(workspaceDir, 'public', '.well-known', 'aesirx-disclosure-manifest.json'),
    join(workspaceDir, '.well-known', 'aesirx-disclosure-manifest.json'),
    join(workspaceDir, 'wp-content', 'plugins', 'aesirx-consent', 'aesirx-disclosure-manifest.json'),
  ];
  let manifestPath: string | null = null;
  let manifestValid = false;
  let manifestIssues: string[] = [];

  for (const candidate of manifestCandidates) {
    if (existsSync(candidate)) {
      manifestPath = relative(workspaceDir, candidate).replace(/\\/g, '/');
      try {
        const parsed = JSON.parse(await readFile(candidate, 'utf8')) as DisclosureManifest;
        const check = validateDisclosureManifest(parsed);
        manifestValid = check.valid;
        manifestIssues = check.issues.map((i) => `${i.code}: ${i.message}`);
      } catch (err) {
        manifestValid = false;
        manifestIssues = [`INVALID_JSON: ${err instanceof Error ? err.message : String(err)}`];
      }
      break;
    }
  }
  if (!manifestPath) {
    manifestIssues = ['MISSING_MANIFEST: No ePD 5(3) disclosure manifest found. Run cmp_configure_consent.'];
  }

  const compliantBaseline = manifestValid && gpcConfigured && trackerFindings.length === 0;

  return {
    workspaceDir,
    framework,
    filesScanned: files.length,
    manifestPath,
    manifestValid,
    manifestIssues,
    gpcConfigured,
    trackerFindings,
    compliantBaseline,
  };
}
