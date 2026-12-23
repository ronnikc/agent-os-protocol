// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Ed25519-Verified Desktop Auto-Updater Checker (`@agent-os-protocol/protocol-core`, Sprint 13.4.0 / AO-13E).
 *
 * Fetches `latest.json` from GitHub Releases, verifies the Ed25519 signature over the
 * canonical sorted-key payload (`scripts/generate-desktop-release-manifests.mjs`),
 * rejects downgrades and tampered/unsigned manifests fail-closed, and returns a clean
 * update status for the Desktop UI banner.
 */

import { verify as cryptoVerify } from 'node:crypto';

export const DEFAULT_UPDATE_FEED_URL =
  'https://github.com/ronnikc/agent-os-protocol/releases/latest/download/latest.json';

export interface DesktopUpdateManifest {
  version: string;
  notes?: string;
  pub_date?: string;
  platforms?: Record<string, { url: string; sha256?: string; signature?: string }>;
  ed25519_signature?: string;
  [key: string]: unknown;
}

export interface DesktopUpdateCheckResult {
  ok: boolean;
  updateAvailable: boolean;
  currentVersion: string;
  latestVersion?: string;
  signatureVerified: boolean;
  downloadUrl?: string;
  sha256?: string;
  releaseNotes?: string;
  error?: string;
}

function canonicalSort(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalSort);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = canonicalSort((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

/**
 * Compares two semver strings (`v2.1.0` vs `2.0.0`). Returns `1` if `a > b`, `-1` if `a < b`, `0` if equal.
 */
export function compareSemver(a: string, b: string): number {
  const parse = (s: string) =>
    String(s || '0.0.0')
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

/**
 * Verifies the Ed25519 signature of a Desktop `latest.json` manifest (matching
 * `scripts/generate-desktop-release-manifests.mjs`).
 */
export function verifySignedUpdateManifest(
  manifest: DesktopUpdateManifest,
  publicKeyPem: string,
): boolean {
  try {
    const sig = String(manifest?.ed25519_signature ?? '').trim();
    if (!sig || !publicKeyPem) return false;
    const { ed25519_signature: _omit, ...payload } = manifest;
    // Support both canonical sorted JSON and direct JSON.stringify (generator uses direct keys)
    const directBytes = Buffer.from(JSON.stringify(payload), 'utf8');
    if (cryptoVerify(null, directBytes, publicKeyPem, Buffer.from(sig, 'base64'))) {
      return true;
    }
    const sortedBytes = Buffer.from(JSON.stringify(canonicalSort(payload)), 'utf8');
    return cryptoVerify(null, sortedBytes, publicKeyPem, Buffer.from(sig, 'base64'));
  } catch {
    return false;
  }
}

export function detectPlatformUpdateKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  if (platform === 'win32') return 'windows-x86_64';
  if (platform === 'darwin') return arch === 'arm64' ? 'darwin-aarch64' : 'darwin-x86_64';
  return 'linux-x86_64';
}

export async function checkForVerifiedDesktopUpdate(opts: {
  currentVersion: string;
  feedUrl?: string;
  publicKeyPem?: string;
  /** Defaults to true. False without a key permits version metadata only. */
  requireSignature?: boolean;
  platformKey?: string;
  fetchFn?: typeof fetch;
}): Promise<DesktopUpdateCheckResult> {
  if (!opts.publicKeyPem?.trim() && opts.requireSignature !== false) {
    return {
      ok: false, updateAvailable: false, currentVersion: opts.currentVersion, signatureVerified: false,
      error: 'SECURITY_ERROR: Configure the trusted updater public key before checking for signed updates.',
    };
  }
  const feedUrl = String(opts.feedUrl || DEFAULT_UPDATE_FEED_URL).trim();
  const fetchImpl = opts.fetchFn ?? fetch;

  try {
    const parsedUrl = new URL(feedUrl);
    const isLoopback =
      parsedUrl.hostname === '127.0.0.1' || parsedUrl.hostname === 'localhost' || parsedUrl.hostname === '::1';
    if (parsedUrl.protocol !== 'https:' && !(parsedUrl.protocol === 'http:' && isLoopback)) {
      return {
        ok: false,
        updateAvailable: false,
        currentVersion: opts.currentVersion,
        signatureVerified: false,
        error: 'Update feed URL must use HTTPS.',
      };
    }
  } catch {
    return {
      ok: false,
      updateAvailable: false,
      currentVersion: opts.currentVersion,
      signatureVerified: false,
      error: 'Invalid update feed URL.',
    };
  }

  try {
    const res = await fetchImpl(feedUrl, { headers: { Accept: 'application/json' } });
    if (!res.ok) {
      return {
        ok: false,
        updateAvailable: false,
        currentVersion: opts.currentVersion,
        signatureVerified: false,
        error: `Update feed returned HTTP ${res.status}.`,
      };
    }
    const manifest = (await res.json()) as DesktopUpdateManifest;
    const latestVersion = String(manifest?.version || '').trim();
    if (!latestVersion) {
      return {
        ok: false,
        updateAvailable: false,
        currentVersion: opts.currentVersion,
        signatureVerified: false,
        error: 'Update manifest missing version field.',
      };
    }

    let signatureVerified = false;
    if (opts.publicKeyPem) {
      signatureVerified = verifySignedUpdateManifest(manifest, opts.publicKeyPem);
      if (!signatureVerified) {
        return {
          ok: false,
          updateAvailable: false,
          currentVersion: opts.currentVersion,
          latestVersion,
          signatureVerified: false,
          error: 'SECURITY_ERROR: Update manifest Ed25519 signature verification failed (rejected fail-closed).',
        };
      }
    } else {
      return {
        ok: true, updateAvailable: false, currentVersion: opts.currentVersion,
        latestVersion, signatureVerified: false,
      };
    }

    const isNewer = compareSemver(latestVersion, opts.currentVersion) > 0;
    const pKey = opts.platformKey || detectPlatformUpdateKey();
    const asset = isNewer ? manifest.platforms?.[pKey] : undefined;
    if (asset && (!/^https:\/\//i.test(asset.url) || !/^[0-9a-f]{64}$/i.test(asset.sha256 ?? ''))) {
      return {
        ok: false, updateAvailable: false, currentVersion: opts.currentVersion,
        latestVersion, signatureVerified, error: 'Update asset requires HTTPS and a SHA-256 checksum.',
      };
    }

    return {
      ok: true,
      updateAvailable: isNewer,
      currentVersion: opts.currentVersion,
      latestVersion,
      signatureVerified,
      ...(asset?.url ? { downloadUrl: asset.url } : {}),
      ...(asset?.sha256 ? { sha256: asset.sha256 } : {}),
      ...(manifest.notes ? { releaseNotes: manifest.notes } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      updateAvailable: false,
      currentVersion: opts.currentVersion,
      signatureVerified: false,
      error: err instanceof Error ? err.message : 'Update check failed.',
    };
  }
}
