// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Modular provider model discovery route — `GET /api/v1/agent-lobby/lobbies/:id/providers/:provider/models`.
 * Supports OpenAI, Anthropic, Google Gemini (`x-goog-api-key`), xAI / Grok (api.x.ai guard), and OpenAI-compatible gateways.
 */

import type { IncomingMessage } from 'node:http';
import type { LobbyStore } from '../store.js';
import { resolveProviderKey } from '../providers/key-custody.js';
import { authorizeLobbyManager } from '../auth/lobbyAuthz.js';
import { isMetaMuseProviderId, isXaiProviderId } from '@agent-os-protocol/protocol-core';
import { listMetaMuseModels, listXaiModels } from '@agent-os/providers';

export interface ProviderModelsRouteContext {
  path: string;
  req: IncomingMessage;
  store: LobbyStore;
  sessionIdentity: (lobbyId: string) => string | null;
  json: (data: unknown, status?: number) => void;
  fetchFn?: typeof fetch;
}

/** Returns true if the route was handled. */
export async function handleProviderModelsRoute(ctx: ProviderModelsRouteContext): Promise<boolean> {
  const { path, req, store, sessionIdentity, json } = ctx;
  const fetchFn = ctx.fetchFn ?? globalThis.fetch;
  const providerModelsMatch = path.match(/^\/api\/v1\/agent-lobby\/lobbies\/([^/]+)\/providers\/([^/]+)\/models$/);
  if (!providerModelsMatch || req.method !== 'GET') return false;

  const lobbyId = providerModelsMatch[1];
  const provider = providerModelsMatch[2];
  const identityRef = sessionIdentity(lobbyId);
  if (!identityRef) { json({ error: 'authentication required' }, 401); return true; }
  if (!(await authorizeLobbyManager(store, lobbyId, identityRef))) {
    json({ error: 'not authorized to manage this lobby' }, 403);
    return true;
  }

  const resolved = await resolveProviderKey(store, lobbyId, provider).catch(() => null);
  if (!resolved || !resolved.apiKey) {
    json({ error: 'provider key not configured' }, 400);
    return true;
  }

  try {
    if (isXaiProviderId(provider)) {
      // xAI key only ever goes to https://api.x.ai (or an opted-in public https gateway): the
      // guard, timeout, size/entry caps and fallback live in listXaiModels. Never falls through
      // to the generic OpenAI branch below (which would send the xAI key to api.openai.com).
      const result = await listXaiModels({
        apiKey: resolved.apiKey,
        ...(resolved.baseUrl ? { baseUrl: resolved.baseUrl } : {}),
        fetchFn,
        bypassCache: true,
      });
      json({
        models: [...result.models].sort(),
        source: result.source,
        discovery_source: result.discoverySource ?? (result.source === 'live' ? 'live' : 'curated-fallback'),
        data_boundary: 'external-provider-api (api.x.ai)',
        ...(result.rateLimit ? { quota_status: result.rateLimit.quotaStatus } : {}),
        ...(result.code ? { code: result.code } : {}),
        ...(result.warning ? { warning: result.warning } : {}),
      });
      return true;
    }
    if (isMetaMuseProviderId(provider)) {
      // Meta Muse Standard key only ever goes to https://api.meta.ai (or an opted-in public https gateway).
      const result = await listMetaMuseModels({
        apiKey: resolved.apiKey,
        ...(resolved.baseUrl ? { baseUrl: resolved.baseUrl } : {}),
        fetchFn,
        bypassCache: true,
      });
      json({
        models: [...result.models].sort(),
        source: result.source,
        discovery_source: result.discoverySource,
        data_boundary: 'external-provider-api (api.meta.ai)',
        ...(result.rateLimit ? { quota_status: result.rateLimit.quotaStatus } : {}),
        ...(result.code ? { code: result.code } : {}),
        ...(result.warning ? { warning: result.warning } : {}),
      });
      return true;
    }
    if (provider === 'openai') {
      const resModels = await fetchFn('https://api.openai.com/v1/models', {
        headers: { Authorization: `Bearer ${resolved.apiKey}` },
      });
      if (!resModels.ok) throw new Error(`OpenAI API returned status ${resModels.status}: ${resModels.statusText}`);
      const data = (await resModels.json()) as { data?: Array<{ id: string }> };
      json({ models: (data.data || []).map(m => m.id).sort() });
      return true;
    }
    if (provider === 'anthropic') {
      const resModels = await fetchFn('https://api.anthropic.com/v1/models', {
        headers: { 'x-api-key': resolved.apiKey, 'anthropic-version': '2023-06-01' },
      });
      if (!resModels.ok) throw new Error(`Anthropic API returned status ${resModels.status}: ${resModels.statusText}`);
      const data = (await resModels.json()) as { data?: Array<{ id: string }> };
      json({ models: (data.data || []).map(m => m.id) });
      return true;
    }
    if (provider === 'gemini') {
      const base = (resolved.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, '');
      const resModels = await fetchFn(`${base}/models`, {
        headers: { 'x-goog-api-key': resolved.apiKey },
      });
      if (!resModels.ok) throw new Error(`Gemini API returned status ${resModels.status}: ${resModels.statusText}`);
      const data = (await resModels.json()) as { models?: Array<{ name?: string; supportedGenerationMethods?: string[] }> };
      const models = (data.models || [])
        .filter(m => !Array.isArray(m.supportedGenerationMethods) || m.supportedGenerationMethods.includes('generateContent'))
        .map(m => String(m.name || '').replace(/^models\//, ''))
        .filter(Boolean)
        .sort();
      json({ models });
      return true;
    }
    const url = resolved.baseUrl ? `${resolved.baseUrl.replace(/\/$/, '')}/models` : 'https://api.openai.com/v1/models';
    const resModels = await fetchFn(url, {
      headers: { Authorization: `Bearer ${resolved.apiKey}` },
    });
    if (!resModels.ok) throw new Error(`Provider API returned status ${resModels.status}: ${resModels.statusText}`);
    const data = (await resModels.json()) as { data?: Array<{ id: string }> };
    json({ models: (data.data || []).map(m => m.id).sort() });
    return true;
  } catch (err: any) {
    json({ error: err?.message ?? String(err) }, 500);
    return true;
  }
}
