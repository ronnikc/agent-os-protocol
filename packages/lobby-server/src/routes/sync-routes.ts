// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Ciphertext-Only Zero-Knowledge E2EE Sync Routes (`@agent-os/lobby-server` — Phase 19 / AO-19C).
 *
 * Endpoints:
 *   - `GET /api/v1/sync`               — list synced namespace versions for `ownerDid`
 *   - `GET /api/v1/sync/:namespace`    — fetch latest opaque AES-256-GCM ciphertext blob
 *   - `PUT /api/v1/sync/:namespace`    — store opaque ciphertext blob with OCC (`409 OCC_VERSION_CONFLICT`)
 *
 * Server Blindness Guarantee:
 *   - Rejects any non-allowlisted namespace with `403 SYNC_SCOPE_FORBIDDEN`.
 *   - Rejects any request carrying plaintext fields (`payload`, `data`, `plaintext`, `files`, `secrets`)
 *     with `400 CIPHERTEXT_ONLY_REQUIRED`.
 *   - Stores ONLY `{ ownerDid, namespace, version, algorithm, kdf, nonceB64, ciphertextB64, authTagB64, updatedAt, deviceId }`.
 */

import type { IncomingMessage } from 'node:http';
import {
  isAllowedSyncNamespace,
  OCC_VERSION_CONFLICT_CODE,
  SYNC_SCOPE_FORBIDDEN_CODE,
  type E2eeSyncCiphertextBlob,
  type SyncNamespace,
} from '@agent-os-protocol/protocol-core';

const FORBIDDEN_PLAINTEXT_KEYS = new Set([
  'payload',
  'data',
  'plaintext',
  'files',
  'secrets',
  'content',
  'entries',
  'skills',
  'policies',
]);

const BASE64_RE = /^[A-Za-z0-9+/]+=*$/;

export interface SyncPutResult {
  status: number;
  ok: boolean;
  code: string;
  blob?: E2eeSyncCiphertextBlob;
  currentVersion?: number;
  expectedVersion?: number;
  error?: string;
}

export class E2eeSyncBlobStore {
  private readonly blobs = new Map<string, E2eeSyncCiphertextBlob>();

  private keyFor(ownerDid: string, namespace: SyncNamespace): string {
    return `${ownerDid.trim()}::${namespace}`;
  }

  get(ownerDid: string, namespace: SyncNamespace): E2eeSyncCiphertextBlob | undefined {
    const found = this.blobs.get(this.keyFor(ownerDid, namespace));
    return found ? { ...found } : undefined;
  }

  listForOwner(ownerDid: string): Array<{ namespace: SyncNamespace; version: number; updatedAt: string; deviceId?: string }> {
    const prefix = `${ownerDid.trim()}::`;
    const items: Array<{ namespace: SyncNamespace; version: number; updatedAt: string; deviceId?: string }> = [];
    for (const [k, blob] of this.blobs.entries()) {
      if (k.startsWith(prefix)) {
        items.push({
          namespace: blob.namespace,
          version: blob.version,
          updatedAt: blob.updatedAt,
          ...(blob.deviceId ? { deviceId: blob.deviceId } : {}),
        });
      }
    }
    return items.sort((a, b) => a.namespace.localeCompare(b.namespace));
  }

  /**
   * Atomically stores an opaque ciphertext blob with Optimistic Concurrency Control (OCC).
   */
  put(params: {
    ownerDid: string;
    namespace: string;
    expectedVersion: number;
    blob: unknown;
    rawBodyKeys?: string[];
  }): SyncPutResult {
    const ownerDid = params.ownerDid.trim();
    if (!ownerDid) {
      return { status: 401, ok: false, code: 'OWNER_DID_REQUIRED', error: 'X-Agent-OS-Owner-Did header is required.' };
    }

    if (!isAllowedSyncNamespace(params.namespace)) {
      return {
        status: 403,
        ok: false,
        code: SYNC_SCOPE_FORBIDDEN_CODE,
        error: `Namespace '${params.namespace}' is outside the 4-namespace zero-knowledge E2EE sync allowlist.`,
      };
    }

    // Reject plaintext fields at top-level or inside blob
    for (const topKey of params.rawBodyKeys ?? []) {
      if (FORBIDDEN_PLAINTEXT_KEYS.has(topKey)) {
        return {
          status: 400,
          ok: false,
          code: 'CIPHERTEXT_ONLY_REQUIRED',
          error: `Plaintext field '${topKey}' is rejected. Sync server stores client-encrypted ciphertext blobs only.`,
        };
      }
    }

    if (!params.blob || typeof params.blob !== 'object' || Array.isArray(params.blob)) {
      return { status: 400, ok: false, code: 'INVALID_CIPHERTEXT_BLOB', error: 'blob object is required.' };
    }

    const rawBlob = params.blob as Record<string, unknown>;
    for (const blobKey of Object.keys(rawBlob)) {
      if (FORBIDDEN_PLAINTEXT_KEYS.has(blobKey)) {
        return {
          status: 400,
          ok: false,
          code: 'CIPHERTEXT_ONLY_REQUIRED',
          error: `Plaintext field 'blob.${blobKey}' is rejected. Sync server stores ciphertext only.`,
        };
      }
    }

    const nonceB64 = typeof rawBlob.nonceB64 === 'string' ? rawBlob.nonceB64.trim() : '';
    const ciphertextB64 = typeof rawBlob.ciphertextB64 === 'string' ? rawBlob.ciphertextB64.trim() : '';
    const authTagB64 = typeof rawBlob.authTagB64 === 'string' ? rawBlob.authTagB64.trim() : '';
    if (!nonceB64 || !ciphertextB64 || !authTagB64 || !BASE64_RE.test(nonceB64) || !BASE64_RE.test(ciphertextB64) || !BASE64_RE.test(authTagB64)) {
      return {
        status: 400,
        ok: false,
        code: 'INVALID_CIPHERTEXT_BLOB',
        error: 'nonceB64, ciphertextB64, and authTagB64 must be non-empty base64 strings.',
      };
    }

    const expectedVersion = Number(params.expectedVersion);
    if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
      return {
        status: 400,
        ok: false,
        code: 'INVALID_EXPECTED_VERSION',
        error: 'expectedVersion must be a non-negative integer.',
      };
    }

    const existing = this.blobs.get(this.keyFor(ownerDid, params.namespace));
    const currentVersion = existing?.version ?? 0;

    if (currentVersion !== expectedVersion) {
      return {
        status: 409,
        ok: false,
        code: OCC_VERSION_CONFLICT_CODE,
        currentVersion,
        expectedVersion,
        error: `OCC version conflict on '${params.namespace}': expected v${expectedVersion}, server is at v${currentVersion}.`,
      };
    }

    const nextVersion = currentVersion + 1;
    const blobVersion = typeof rawBlob.version === 'number' ? rawBlob.version : nextVersion;
    if (blobVersion !== nextVersion) {
      return {
        status: 400,
        ok: false,
        code: 'BLOB_VERSION_MISMATCH',
        error: `Encrypted blob version (${blobVersion}) must equal next OCC version (${nextVersion}) to match AAD.`,
      };
    }

    const stored: E2eeSyncCiphertextBlob = {
      ownerDid,
      namespace: params.namespace,
      version: nextVersion,
      algorithm: 'AES-256-GCM',
      kdf: 'HKDF-SHA256',
      nonceB64,
      ciphertextB64,
      authTagB64,
      updatedAt: typeof rawBlob.updatedAt === 'string' ? rawBlob.updatedAt : new Date().toISOString(),
      ...(typeof rawBlob.deviceId === 'string' && rawBlob.deviceId.trim()
        ? { deviceId: rawBlob.deviceId.trim().slice(0, 64) }
        : {}),
    };

    this.blobs.set(this.keyFor(ownerDid, params.namespace), stored);
    return { status: 200, ok: true, code: 'SYNC_STORED', blob: { ...stored } };
  }

  /** Returns a read-only raw JSON snapshot of stored blobs (used for server-blindness audits). */
  rawDump(): E2eeSyncCiphertextBlob[] {
    return [...this.blobs.values()].map((b) => ({ ...b }));
  }
}

export interface SyncRouteContext {
  path: string;
  url: URL;
  req: IncomingMessage;
  syncStore: E2eeSyncBlobStore;
  readBody: (req: IncomingMessage) => Promise<Record<string, any>>;
  json: (data: unknown, status?: number) => void;
}

/**
 * Handles `GET /api/v1/sync`, `GET /api/v1/sync/:namespace`, and `PUT /api/v1/sync/:namespace`.
 * Returns `true` if handled.
 */
export async function handleSyncRoutes(ctx: SyncRouteContext): Promise<boolean> {
  const { path, url, req, syncStore, readBody, json } = ctx;

  if (path === '/api/v1/sync' && req.method === 'GET') {
    const ownerDid = String(req.headers['x-agent-os-owner-did'] || url.searchParams.get('ownerDid') || '').trim();
    if (!ownerDid) {
      json({ ok: false, code: 'OWNER_DID_REQUIRED', error: 'X-Agent-OS-Owner-Did header is required.' }, 401);
      return true;
    }
    json({ ok: true, ownerDid, namespaces: syncStore.listForOwner(ownerDid) });
    return true;
  }

  const nsMatch = path.match(/^\/api\/v1\/sync\/([^/]+)$/);
  if (!nsMatch) return false;

  const namespace = decodeURIComponent(nsMatch[1]);
  const ownerDid = String(req.headers['x-agent-os-owner-did'] || url.searchParams.get('ownerDid') || '').trim();

  if (req.method === 'GET') {
    if (!ownerDid) {
      json({ ok: false, code: 'OWNER_DID_REQUIRED', error: 'X-Agent-OS-Owner-Did header is required.' }, 401);
      return true;
    }
    if (!isAllowedSyncNamespace(namespace)) {
      json(
        {
          ok: false,
          code: SYNC_SCOPE_FORBIDDEN_CODE,
          error: `Namespace '${namespace}' is not in the E2EE sync allowlist.`,
        },
        403,
      );
      return true;
    }
    const blob = syncStore.get(ownerDid, namespace);
    if (!blob) {
      json({ ok: false, code: 'SYNC_NAMESPACE_EMPTY', error: `No synced blob for '${namespace}'.` }, 404);
      return true;
    }
    json({ ok: true, blob });
    return true;
  }

  if (req.method === 'PUT') {
    const body = await readBody(req);
    if (body.__body_too_large) {
      json({ ok: false, code: 'PAYLOAD_TOO_LARGE', error: 'Sync blob exceeds size limit.' }, 413);
      return true;
    }
    const effectiveOwner = ownerDid || (typeof body.ownerDid === 'string' ? body.ownerDid.trim() : '');
    const result = syncStore.put({
      ownerDid: effectiveOwner,
      namespace,
      expectedVersion: typeof body.expectedVersion === 'number' ? body.expectedVersion : 0,
      blob: body.blob,
      rawBodyKeys: Object.keys(body),
    });
    json(result, result.status);
    return true;
  }

  return false;
}
