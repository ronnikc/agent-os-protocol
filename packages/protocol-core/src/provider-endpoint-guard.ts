// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Provider endpoint guard (Sprint 37.4.0 fix wave).
 *
 * Fail-closed destination checks for BYOK provider keys. The xAI key may only ever be sent to the
 * official `https://api.x.ai` origin (port 443, no userinfo). A custom xAI base URL (an enterprise
 * gateway, for example) is accepted ONLY when the operator opts in with
 * `XAI_ALLOW_CUSTOM_BASE_URL=1`, the URL is `https:`, carries no userinfo/query/fragment, and its
 * host is neither a loopback / private / link-local / metadata IP literal nor a local-only name.
 * Custom hostnames are additionally resolved and refused when any resolved address is non-public
 * (see {@link resolveXaiBaseUrlSafely}).
 *
 * The same IP classifier backs `testProviderConnection` (machine-setup.ts), so every place that
 * can send a provider key applies one SSRF rule.
 */

import { BlockList, isIP, type LookupFunction } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';

export const XAI_OFFICIAL_ORIGIN = 'https://api.x.ai' as const;
export const XAI_OFFICIAL_HOST = 'api.x.ai' as const;
export const XAI_DEFAULT_BASE_URL = 'https://api.x.ai/v1' as const;
/** Env opt-in that permits a non-official xAI base URL (still https + public only). */
export const XAI_ALLOW_CUSTOM_BASE_URL_ENV = 'XAI_ALLOW_CUSTOM_BASE_URL' as const;
/** Stable refusal code for every xAI base-URL guard failure. */
export const XAI_BASE_URL_REFUSED_CODE = 'XAI_BASE_URL_REFUSED' as const;

export const META_MUSE_OFFICIAL_ORIGIN = 'https://api.meta.ai' as const;
export const META_MUSE_OFFICIAL_HOST = 'api.meta.ai' as const;
export const META_MUSE_DEFAULT_BASE_URL = 'https://api.meta.ai/v1' as const;
/** Env opt-in that permits a non-official Meta Muse Standard base URL (still https + public only). */
export const META_ALLOW_CUSTOM_BASE_URL_ENV = 'META_ALLOW_CUSTOM_BASE_URL' as const;
/** Stable refusal code for every Meta Muse base-URL guard failure. */
export const META_BASE_URL_REFUSED_CODE = 'META_BASE_URL_REFUSED' as const;

export const PROVIDER_TRANSPARENCY_SCHEMA_VERSION = 'phase44.provider.v1' as const;

export type ProviderRuntimeKind =
  | 'local-acp'
  | 'local-cli'
  | 'local-cli-legacy'
  | 'api'
  | 'local-offline';

export type ProviderAuthMode =
  | 'byok-api-key (metered)'
  | 'antigravity-account (entitled-plan)'
  | 'cli-account-session (plan-managed)'
  | 'host-managed'
  | 'local-offline ($0)'
  | 'unavailable (not configured)';

export type ProviderDiscoverySource =
  | 'live'
  | 'simulated-fixture'
  | 'curated-fallback'
  | 'local-probe';

export type ProviderQuotaStatus =
  | 'ready'
  | `rate-limited (retry at ${string})`
  | 'budget-capped'
  | 'entitlement-required'
  | 'auth-required'
  | 'unavailable';

/** Mandatory structured provider/runtime transparency fields across Desktop & Hosted surfaces. */
export interface ProviderTransparencyMetadata {
  schemaVersion: typeof PROVIDER_TRANSPARENCY_SCHEMA_VERSION;
  provider_id: string;
  runtime_kind: ProviderRuntimeKind;
  auth_mode: ProviderAuthMode;
  billing_mode: string;
  model_id: string;
  discovery_source: ProviderDiscoverySource;
  data_boundary: 'local-device-only' | `external-provider-api (${string})` | 'hosted-workspace-cloud';
  quota_status: ProviderQuotaStatus;
  hosted_supported: boolean;
  desktop_supported: boolean;
  zero_silent_billing_switch: true;
}

/**
 * Pattern identifying retired Muse Contributor preview IDs that must never be shipped,
 * curated, or returned by Meta Muse Standard integration.
 */
const RETIRED_MUSE_CONTRIBUTOR_RE = /(?:^|[^a-z0-9])(contributor|muse[-_]contrib|preview[-_]contrib)(?:$|[^a-z0-9])/i;

export function isRetiredMuseContributorModelId(modelId: string): boolean {
  return RETIRED_MUSE_CONTRIBUTOR_RE.test(String(modelId ?? '').trim());
}

export type EndpointIpClass =
  | 'public'
  | 'loopback'
  | 'private'
  | 'link-local'
  | 'cgnat'
  | 'unique-local'
  | 'unspecified'
  | 'metadata'
  | 'multicast'
  | 'reserved';

const METADATA_IPS = new Set(['169.254.169.254', '169.254.170.2', '100.100.100.200', 'fd00:ec2::254']);

/** Hostnames that must never receive a provider key (local-only or cloud metadata names). */
const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
  'metadata.azure.com',
  'metadata.platformequinix.com',
]);
const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.lan', '.intranet', '.corp'];

const RANGES: Array<[Exclude<EndpointIpClass, 'public' | 'metadata'>, 'ipv4' | 'ipv6', string, number]> = [
  ['loopback', 'ipv4', '127.0.0.0', 8],
  ['private', 'ipv4', '10.0.0.0', 8],
  ['private', 'ipv4', '172.16.0.0', 12],
  ['private', 'ipv4', '192.168.0.0', 16],
  ['link-local', 'ipv4', '169.254.0.0', 16],
  ['cgnat', 'ipv4', '100.64.0.0', 10],
  ['unspecified', 'ipv4', '0.0.0.0', 8],
  ['multicast', 'ipv4', '224.0.0.0', 4],
  ['reserved', 'ipv4', '240.0.0.0', 4],
  ['reserved', 'ipv4', '192.0.0.0', 24],
  ['reserved', 'ipv4', '192.0.2.0', 24],
  ['reserved', 'ipv4', '198.18.0.0', 15],
  ['reserved', 'ipv4', '198.51.100.0', 24],
  ['reserved', 'ipv4', '203.0.113.0', 24],
  ['loopback', 'ipv6', '::1', 128],
  ['unspecified', 'ipv6', '::', 128],
  ['link-local', 'ipv6', 'fe80::', 10],
  ['unique-local', 'ipv6', 'fc00::', 7],
  ['reserved', 'ipv6', 'fec0::', 10],
  ['multicast', 'ipv6', 'ff00::', 8],
  ['reserved', 'ipv6', '2001:db8::', 32],
  ['reserved', 'ipv6', '100::', 64],
  ['reserved', 'ipv6', '2002::', 16],
  ['reserved', 'ipv6', '64:ff9b::', 96],
];

const BLOCKLISTS = new Map<EndpointIpClass, BlockList>();
for (const [cls, family, net, prefix] of RANGES) {
  let list = BLOCKLISTS.get(cls);
  if (!list) {
    list = new BlockList();
    BLOCKLISTS.set(cls, list);
  }
  list.addSubnet(net, prefix, family);
}

/** Strips IPv6 brackets and trailing root dots, lower-cases. */
export function normalizeEndpointHostname(hostname: string): string {
  let h = String(hostname ?? '').trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  while (h.endsWith('.')) h = h.slice(0, -1);
  return h;
}

function expandIpv6(ip: string): number[] | null {
  let s = ip.split('%')[0]!;
  const dotted = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (dotted) {
    const o = dotted[1]!.split('.').map(Number);
    if (o.some((x) => x > 255)) return null;
    s = `${s.slice(0, -dotted[1]!.length)}${((o[0]! << 8) | o[1]!).toString(16)}:${((o[2]! << 8) | o[3]!).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null;
  const parts = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  const out = parts.map((p) => (/^[0-9a-f]{1,4}$/i.test(p) ? parseInt(p, 16) : NaN));
  return out.some((n) => Number.isNaN(n)) ? null : out;
}

/** Unwraps IPv4-mapped / IPv4-compatible IPv6 literals to dotted IPv4. */
function unwrapMapped(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const h = expandIpv6(ip);
  if (!h) return ip;
  const zero5 = h.slice(0, 5).every((x) => x === 0);
  if (zero5 && (h[5] === 0xffff || (h[5] === 0 && (h[6] !== 0 || h[7]! > 1)))) {
    return `${h[6]! >> 8}.${h[6]! & 0xff}.${h[7]! >> 8}.${h[7]! & 0xff}`;
  }
  return ip;
}

/** Classifies an IP literal; returns `null` when `host` is not an IP literal. */
export function classifyEndpointIp(host: string): EndpointIpClass | null {
  const addr = unwrapMapped(normalizeEndpointHostname(host));
  const family = isIP(addr);
  if (family === 0) return null;
  const canonical = family === 6 ? (expandIpv6(addr)?.map((x) => x.toString(16)).join(':') ?? addr) : addr;
  if (METADATA_IPS.has(addr) || METADATA_IPS.has(canonical) || canonical === 'fd00:ec2:0:0:0:0:0:254') return 'metadata';
  const type = family === 4 ? 'ipv4' : 'ipv6';
  for (const [cls, list] of BLOCKLISTS) {
    if (list.check(addr, type)) return cls;
  }
  return 'public';
}

/** True for metadata hostnames/IPs (never a valid provider destination). */
export function isMetadataEndpointHost(host: string): boolean {
  const h = normalizeEndpointHostname(host);
  if (h === 'localhost') return false;
  return BLOCKED_HOSTNAMES.has(h) || classifyEndpointIp(h) === 'metadata';
}

/**
 * True when `host` must never receive a remote provider key: a non-public IP literal, a
 * local-only name (`localhost`, `*.local`, `*.internal`, …) or a metadata name.
 */
export function isNonPublicEndpointHost(host: string): boolean {
  const h = normalizeEndpointHostname(host);
  if (!h) return true;
  const cls = classifyEndpointIp(h);
  if (cls !== null) return cls !== 'public';
  if (BLOCKED_HOSTNAMES.has(h)) return true;
  if (BLOCKED_HOST_SUFFIXES.some((s) => h.endsWith(s))) return true;
  // Single-label names resolve via local search domains — never a public provider.
  if (!h.includes('.')) return true;
  return false;
}

export interface ResolvedPublicAddress {
  address: string;
  family: 4 | 6;
}

export type XaiBaseUrlCheck =
  | { ok: true; baseUrl: string; official: boolean; host: string; resolvedAddresses?: ResolvedPublicAddress[] }
  | { ok: false; code: typeof XAI_BASE_URL_REFUSED_CODE; reason: string };

function truthyEnv(v: string | undefined): boolean {
  return /^(?:1|true|yes|on)$/i.test(String(v ?? '').trim());
}

function refuse(reason: string): XaiBaseUrlCheck {
  return { ok: false, code: XAI_BASE_URL_REFUSED_CODE, reason };
}

/**
 * Synchronous xAI base-URL policy. `raw` empty ⇒ the official default. The returned reason never
 * echoes the URL's userinfo, query or fragment (which could carry a secret).
 */
export function checkXaiBaseUrl(
  raw: string | undefined | null,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): XaiBaseUrlCheck {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return { ok: true, baseUrl: XAI_DEFAULT_BASE_URL, official: true, host: XAI_OFFICIAL_HOST };
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return refuse('xAI base URL is not a valid absolute URL.');
  }
  if (u.protocol !== 'https:') return refuse(`xAI base URL must use https: (got ${u.protocol}).`);
  if (u.username || u.password) return refuse('xAI base URL must not contain userinfo credentials.');
  if (u.search || u.hash) return refuse('xAI base URL must not contain a query string or fragment.');
  const host = normalizeEndpointHostname(u.hostname);
  const path = u.pathname.replace(/\/+$/, '');
  const official = host === XAI_OFFICIAL_HOST && (u.port === '' || u.port === '443');
  if (official) {
    return { ok: true, baseUrl: `${XAI_OFFICIAL_ORIGIN}${path}`, official: true, host };
  }
  if (host === XAI_OFFICIAL_HOST) return refuse('xAI official host is only reachable on port 443.');
  if (!truthyEnv(env[XAI_ALLOW_CUSTOM_BASE_URL_ENV])) {
    return refuse(
      `xAI keys are only sent to ${XAI_OFFICIAL_ORIGIN}; set ${XAI_ALLOW_CUSTOM_BASE_URL_ENV}=1 to permit a custom https gateway.`,
    );
  }
  if (isNonPublicEndpointHost(host)) {
    return refuse(`xAI custom base URL host ${host} is loopback, private, link-local, metadata or local-only.`);
  }
  const portPart = u.port ? `:${u.port}` : '';
  return { ok: true, baseUrl: `https://${u.hostname}${portPart}${path}`, official: false, host };
}

export type EndpointLookup = (hostname: string) => Promise<Array<{ address: string; family?: number }>>;

const defaultLookup: EndpointLookup = async (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

/**
 * Async xAI base-URL policy: {@link checkXaiBaseUrl} plus, for a custom (opted-in) hostname, a DNS
 * resolution check that refuses when any resolved address is non-public. The official host is not
 * re-resolved (it is pinned by name and TLS). Connect-time rebinding remains bounded by TLS: the
 * gateway must still present a valid certificate for the opted-in hostname.
 */
export async function resolveXaiBaseUrlSafely(
  raw: string | undefined | null,
  options: { env?: NodeJS.ProcessEnv | Record<string, string | undefined>; lookup?: EndpointLookup } = {},
): Promise<XaiBaseUrlCheck> {
  const checked = checkXaiBaseUrl(raw, options.env ?? process.env);
  if (!checked.ok || checked.official || classifyEndpointIp(checked.host) !== null) return checked;
  let addrs: Array<{ address: string }>;
  try {
    addrs = await (options.lookup ?? defaultLookup)(checked.host);
  } catch {
    return refuse(`xAI custom base URL host ${checked.host} could not be resolved.`);
  }
  if (!Array.isArray(addrs) || addrs.length === 0) {
    return refuse(`xAI custom base URL host ${checked.host} resolved to no addresses.`);
  }
  const validated: ResolvedPublicAddress[] = [];
  for (const a of addrs) {
    const addr = String(a?.address ?? '');
    if (classifyEndpointIp(addr) !== 'public') {
      return refuse(`xAI custom base URL host ${checked.host} resolves to a non-public address.`);
    }
    const fam = isIP(addr);
    if (fam === 4 || fam === 6) validated.push({ address: addr, family: fam });
  }
  return { ...checked, resolvedAddresses: validated };
}

/**
 * True for the xAI provider id and its aliases: exactly `xai-compatible`, `xai`, `grok`, or an
 * `xai-` / `grok-` prefixed id. Substring matches (`maxai-…`, `my-grokker`) are NOT xAI.
 */
export function isXaiProviderId(providerId: string): boolean {
  const id = String(providerId ?? '').trim().toLowerCase();
  return id === 'xai' || id === 'grok' || id.startsWith('xai-') || id.startsWith('grok-');
}

export type MetaMuseBaseUrlCheck =
  | { ok: true; baseUrl: string; official: boolean; host: string; resolvedAddresses?: ResolvedPublicAddress[] }
  | { ok: false; code: typeof META_BASE_URL_REFUSED_CODE; reason: string };

function refuseMeta(reason: string): MetaMuseBaseUrlCheck {
  return { ok: false, code: META_BASE_URL_REFUSED_CODE, reason };
}

/**
 * Synchronous Meta Muse Standard base-URL policy. Empty ⇒ official `https://api.meta.ai/v1`.
 * Keys only transmit to `https://api.meta.ai` (port 443, no userinfo) unless
 * `META_ALLOW_CUSTOM_BASE_URL=1` AND https AND a verified public host.
 */
export function checkMetaMuseBaseUrl(
  raw: string | undefined | null,
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): MetaMuseBaseUrlCheck {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    return { ok: true, baseUrl: META_MUSE_DEFAULT_BASE_URL, official: true, host: META_MUSE_OFFICIAL_HOST };
  }
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return refuseMeta('Meta Muse base URL is not a valid absolute URL.');
  }
  if (u.protocol !== 'https:') return refuseMeta(`Meta Muse base URL must use https: (got ${u.protocol}).`);
  if (u.username || u.password) return refuseMeta('Meta Muse base URL must not contain userinfo credentials.');
  if (u.search || u.hash) return refuseMeta('Meta Muse base URL must not contain a query string or fragment.');
  const host = normalizeEndpointHostname(u.hostname);
  const path = u.pathname.replace(/\/+$/, '');
  const official = host === META_MUSE_OFFICIAL_HOST && (u.port === '' || u.port === '443');
  if (official) {
    return { ok: true, baseUrl: `${META_MUSE_OFFICIAL_ORIGIN}${path || '/v1'}`, official: true, host };
  }
  if (host === META_MUSE_OFFICIAL_HOST) return refuseMeta('Meta Muse official host is only reachable on port 443.');
  if (!truthyEnv(env[META_ALLOW_CUSTOM_BASE_URL_ENV])) {
    return refuseMeta(
      `Meta Muse keys are only sent to ${META_MUSE_OFFICIAL_ORIGIN}; set ${META_ALLOW_CUSTOM_BASE_URL_ENV}=1 to permit a custom https gateway.`,
    );
  }
  if (isNonPublicEndpointHost(host)) {
    return refuseMeta(`Meta Muse custom base URL host ${host} is loopback, private, link-local, metadata or local-only.`);
  }
  const portPart = u.port ? `:${u.port}` : '';
  return { ok: true, baseUrl: `https://${u.hostname}${portPart}${path}`, official: false, host };
}

/** Async Meta Muse Standard base-URL policy including DNS check for opted-in custom hostnames. */
export async function resolveMetaMuseBaseUrlSafely(
  raw: string | undefined | null,
  options: { env?: NodeJS.ProcessEnv | Record<string, string | undefined>; lookup?: EndpointLookup } = {},
): Promise<MetaMuseBaseUrlCheck> {
  const checked = checkMetaMuseBaseUrl(raw, options.env ?? process.env);
  if (!checked.ok || checked.official || classifyEndpointIp(checked.host) !== null) return checked;
  let addrs: Array<{ address: string }>;
  try {
    addrs = await (options.lookup ?? defaultLookup)(checked.host);
  } catch {
    return refuseMeta(`Meta Muse custom base URL host ${checked.host} could not be resolved.`);
  }
  if (!Array.isArray(addrs) || addrs.length === 0) {
    return refuseMeta(`Meta Muse custom base URL host ${checked.host} resolved to no addresses.`);
  }
  const validated: ResolvedPublicAddress[] = [];
  for (const a of addrs) {
    const addr = String(a?.address ?? '');
    if (classifyEndpointIp(addr) !== 'public') {
      return refuseMeta(`Meta Muse custom base URL host ${checked.host} resolves to a non-public address.`);
    }
    const fam = isIP(addr);
    if (fam === 4 || fam === 6) validated.push({ address: addr, family: fam });
  }
  return { ...checked, resolvedAddresses: validated };
}

/**
 * Creates a `fetch`-compatible HTTPS requester whose connect-time socket `lookup` is strictly
 * pinned to the pre-validated public IP address(es) for `pinned.hostname` — preventing DNS
 * rebinding TOCTOU between resolution and TCP/TLS connect while preserving TLS SNI + certificate
 * verification (`servername: pinned.hostname`, `rejectUnauthorized: true`) and denying redirects.
 */
export function createPinnedHttpsFetch(pinned: {
  hostname: string;
  addresses: readonly ResolvedPublicAddress[];
}): typeof fetch {
  const expectedHost = normalizeEndpointHostname(pinned.hostname);
  if (!expectedHost || pinned.addresses.length === 0) {
    throw new Error('createPinnedHttpsFetch requires a non-empty hostname and at least one validated public IP.');
  }
  for (const a of pinned.addresses) {
    if (classifyEndpointIp(a.address) !== 'public') {
      throw new Error(`Refusing to pin non-public IP address ${a.address}.`);
    }
  }
  const primary = pinned.addresses[0]!;
  const pinnedLookup: LookupFunction = (hostname, opts, cb) => {
    const reqHost = normalizeEndpointHostname(hostname);
    if (reqHost !== expectedHost) {
      cb(new Error(`Pinned fetch host mismatch: expected "${expectedHost}", got "${reqHost}".`), '', 4);
      return;
    }
    if (opts && typeof opts === 'object' && opts.all) {
      cb(
        null,
        pinned.addresses.map((a) => ({ address: a.address, family: a.family })),
      );
      return;
    }
    cb(null, primary.address, primary.family);
  };

  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const u = new URL(urlStr);
    if (u.protocol !== 'https:') {
      throw new TypeError(`Pinned HTTPS fetch refused non-https protocol: ${u.protocol}`);
    }
    if (normalizeEndpointHostname(u.hostname) !== expectedHost) {
      throw new TypeError(`Pinned HTTPS fetch host mismatch: expected "${expectedHost}", got "${u.hostname}".`);
    }
    const method = (init?.method ?? 'GET').toUpperCase();
    const outHeaders: Record<string, string> = {};
    if (init?.headers) {
      const h = new Headers(init.headers);
      h.forEach((v, k) => {
        outHeaders[k] = v;
      });
    }
    let bodyBuf: Buffer | undefined;
    if (typeof init?.body === 'string') bodyBuf = Buffer.from(init.body, 'utf8');
    else if (init?.body instanceof Uint8Array) bodyBuf = Buffer.from(init.body);
    else if (init?.body instanceof ArrayBuffer) bodyBuf = Buffer.from(init.body);
    if (bodyBuf && !Object.keys(outHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      outHeaders['content-length'] = String(bodyBuf.byteLength);
    }

    return await new Promise<Response>((resolveRes, rejectRes) => {
      const req = httpsRequest(
        {
          protocol: 'https:',
          hostname: expectedHost,
          port: u.port ? Number(u.port) : 443,
          path: `${u.pathname}${u.search}`,
          method,
          headers: outHeaders,
          // Disable https.globalAgent socket pooling so every request dials through pinnedLookup
          // and cannot reuse an unpinned keep-alive socket across DNS rotations.
          agent: false,
          lookup: pinnedLookup,
          servername: expectedHost,
          rejectUnauthorized: true,
        },
        (res) => {
          const status = res.statusCode ?? 500;
          if (status >= 300 && status < 400) {
            res.resume();
            rejectRes(new TypeError(`Redirect refused by pinned HTTPS fetch (HTTP ${status}).`));
            return;
          }
          const respHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) respHeaders.append(k, item);
            } else if (typeof v === 'string') {
              respHeaders.set(k, v);
            }
          }
          const webBody = Readable.toWeb(res) as ReadableStream<Uint8Array>;
          resolveRes(new Response(webBody, { status, statusText: res.statusMessage ?? '', headers: respHeaders }));
        },
      );
      const onAbort = () => {
        const err = init?.signal?.reason instanceof Error ? init.signal.reason : new DOMException('Aborted', 'AbortError');
        req.destroy(err);
        rejectRes(err);
      };
      if (init?.signal?.aborted) {
        onAbort();
        return;
      }
      init?.signal?.addEventListener('abort', onAbort, { once: true });
      req.on('error', (err) => {
        init?.signal?.removeEventListener('abort', onAbort);
        rejectRes(err);
      });
      req.on('close', () => {
        init?.signal?.removeEventListener('abort', onAbort);
      });
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  }) as typeof fetch;
}

/**
 * True for the first-class Meta Muse Standard provider id and aliases:
 * `meta`, `muse`, `meta-muse`, `meta-muse-compatible`, or `meta-muse-*` / `muse-*` prefix.
 */
export function isMetaMuseProviderId(providerId: string): boolean {
  const id = String(providerId ?? '').trim().toLowerCase();
  return id === 'meta' || id === 'muse' || id === 'meta-muse' || id === 'meta-muse-compatible'
    || id.startsWith('meta-muse-') || id.startsWith('muse-');
}

/** Replaces every occurrence of `secret` (and generic key formats via the caller) with a marker. */
export function scrubSecretFromText(text: string, secret: string | undefined): string {
  if (!secret || secret.length < 4) return text;
  return text.split(secret).join('[REDACTED]');
}
