// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Shared SSRF guard for the zero-credential proxy and the NOCA / OpenShell adapter.
 *
 * - Real IP parsing (`node:net` `isIP` + `BlockList`), never string prefixes: `10.example.com`
 *   is a hostname, `[::ffff:169.254.169.254]` is the metadata IP.
 * - Hostnames are normalised through the WHATWG URL parser first, so decimal / hex / short IPv4
 *   forms (`2130706433`, `0x7f.1`) arrive here as dotted quads.
 * - IPv4-mapped / -compatible IPv6 addresses are unwrapped before classification.
 * - `createGuardedLookup` re-checks the RESOLVED address at connect time, so an allowlisted
 *   hostname that resolves (or rebinds) to a private / metadata address is refused.
 */

import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns';
import { BlockList, isIP, type LookupFunction } from 'node:net';

export type IpAddressClass =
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

const METADATA_IPS = new Set(['169.254.169.254', '169.254.170.2', '100.100.100.200', 'fd00:ec2:0:0:0:0:0:254']);

/** Hostnames that resolve to cloud instance-metadata services (compared after trailing-dot strip). */
export const METADATA_HOSTNAMES: ReadonlySet<string> = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  'instance-data.ec2.internal',
  'metadata.azure.com',
  'metadata.platformequinix.com',
]);

function v4(cidr: string, prefix: number): [string, number] {
  return [cidr, prefix];
}

const V4_RANGES: Record<Exclude<IpAddressClass, 'public' | 'metadata'>, Array<[string, number]>> = {
  loopback: [v4('127.0.0.0', 8)],
  private: [v4('10.0.0.0', 8), v4('172.16.0.0', 12), v4('192.168.0.0', 16)],
  'link-local': [v4('169.254.0.0', 16)],
  cgnat: [v4('100.64.0.0', 10)],
  'unique-local': [],
  unspecified: [v4('0.0.0.0', 8)],
  multicast: [v4('224.0.0.0', 4)],
  reserved: [v4('240.0.0.0', 4), v4('192.0.0.0', 24), v4('198.18.0.0', 15), v4('192.0.2.0', 24), v4('198.51.100.0', 24), v4('203.0.113.0', 24)],
};

const V6_RANGES: Record<Exclude<IpAddressClass, 'public' | 'metadata'>, Array<[string, number]>> = {
  loopback: [['::1', 128]],
  private: [],
  'link-local': [['fe80::', 10]],
  cgnat: [],
  'unique-local': [['fc00::', 7]],
  unspecified: [['::', 128]],
  multicast: [['ff00::', 8]],
  reserved: [['2001:db8::', 32], ['64:ff9b::', 96], ['100::', 64], ['2002::', 16], ['::ffff:0:0:0', 96]],
};

const BLOCKLISTS = new Map<IpAddressClass, BlockList>();
for (const cls of Object.keys(V4_RANGES) as Array<keyof typeof V4_RANGES>) {
  const list = new BlockList();
  for (const [net, prefix] of V4_RANGES[cls]) list.addSubnet(net, prefix, 'ipv4');
  for (const [net, prefix] of V6_RANGES[cls]) list.addSubnet(net, prefix, 'ipv6');
  BLOCKLISTS.set(cls, list);
}

/** Strips IPv6 brackets, a trailing root dot, and lower-cases. */
export function normalizeHostname(hostname: string): string {
  let h = String(hostname ?? '').trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  while (h.endsWith('.')) h = h.slice(0, -1);
  return h;
}

/** Expands an IPv6 literal (incl. embedded dotted IPv4 tail and zone ids) to 8 hextets, or null. */
function expandIpv6(ip: string): number[] | null {
  let s = ip.split('%')[0]!;
  const dottedTail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (dottedTail) {
    const octets = dottedTail[1]!.split('.').map(Number);
    if (octets.some((o) => o > 255)) return null;
    s = s.slice(0, -dottedTail[1]!.length) + `${((octets[0]! << 8) | octets[1]!).toString(16)}:${((octets[2]! << 8) | octets[3]!).toString(16)}`;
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

/** Unwraps IPv4-mapped (`::ffff:a.b.c.d`, `::ffff:7f00:1`) and IPv4-compatible (`::a.b.c.d`) IPv6 addresses. */
export function unwrapMappedIpv4(ip: string): string {
  const lower = normalizeHostname(ip);
  if (isIP(lower) !== 6) return lower;
  const h = expandIpv6(lower);
  if (!h) return lower;
  const firstFiveZero = h.slice(0, 5).every((x) => x === 0);
  const mapped = firstFiveZero && h[5] === 0xffff;
  const compatible = firstFiveZero && h[5] === 0 && (h[6] !== 0 || h[7]! > 1);
  if (mapped || compatible) {
    return `${h[6]! >> 8}.${h[6]! & 0xff}.${h[7]! >> 8}.${h[7]! & 0xff}`;
  }
  return lower;
}

/** Classifies a literal IP address. Returns `null` when `ip` is not an IP literal. */
export function classifyIpAddress(ip: string): IpAddressClass | null {
  const addr = unwrapMappedIpv4(ip);
  const family = isIP(addr);
  if (family === 0) return null;
  const canonical = family === 6 ? (expandIpv6(addr)?.map((x) => x.toString(16)).join(':') ?? addr) : addr;
  if (METADATA_IPS.has(canonical)) return 'metadata';
  const type = family === 4 ? 'ipv4' : 'ipv6';
  for (const [cls, list] of BLOCKLISTS) {
    if (list.check(addr, type)) return cls;
  }
  return 'public';
}

export interface NetGuardPolicy {
  /** Permit loopback addresses (127/8, ::1). Default false. */
  allowLoopback?: boolean;
  /** Permit RFC 1918 / CGNAT / ULA / link-local (never metadata). Default false. */
  allowPrivate?: boolean;
}

/** True when a literal IP address is permitted by the policy. Metadata / unspecified / multicast are never permitted. */
export function isIpAllowedByPolicy(ip: string, policy: NetGuardPolicy = {}): boolean {
  const cls = classifyIpAddress(ip);
  if (cls === null) return false;
  if (cls === 'public') return true;
  if (cls === 'loopback') return Boolean(policy.allowLoopback);
  if (cls === 'private' || cls === 'cgnat' || cls === 'unique-local' || cls === 'link-local') return Boolean(policy.allowPrivate);
  return false;
}

export function isMetadataHostname(hostname: string): boolean {
  const h = normalizeHostname(hostname);
  return METADATA_HOSTNAMES.has(h) || classifyIpAddress(h) === 'metadata';
}

export function isLoopbackHostname(hostname: string): boolean {
  const h = normalizeHostname(hostname);
  return h === 'localhost' || h.endsWith('.localhost') || classifyIpAddress(h) === 'loopback';
}

export class NetGuardError extends Error {
  constructor(public readonly address: string, public readonly addressClass: IpAddressClass | null) {
    super(`Resolved address class '${addressClass ?? 'invalid'}' is blocked by SSRF policy.`);
    this.name = 'NetGuardError';
  }
}

/**
 * `lookup` for `http(s).request` / `net.connect` that refuses to connect to any resolved
 * address the policy forbids (DNS rebinding / private-resolving allowlisted names).
 */
export function createGuardedLookup(policy: NetGuardPolicy = {}, resolver: typeof dnsLookup = dnsLookup): LookupFunction {
  const guarded = (
    hostname: string,
    options: LookupOptions,
    callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
  ): void => {
    resolver(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) {
        callback(err, '', 0);
        return;
      }
      const list = (addresses as LookupAddress[]) ?? [];
      if (list.length === 0) {
        callback(Object.assign(new Error(`No addresses for ${hostname}`), { code: 'ENOTFOUND' }) as NodeJS.ErrnoException, '', 0);
        return;
      }
      for (const entry of list) {
        if (!isIpAllowedByPolicy(entry.address, policy)) {
          callback(new NetGuardError(entry.address, classifyIpAddress(entry.address)) as unknown as NodeJS.ErrnoException, '', 0);
          return;
        }
      }
      if (options.all) callback(null, list);
      else callback(null, list[0]!.address, list[0]!.family);
    });
  };
  return guarded as unknown as LookupFunction;
}
