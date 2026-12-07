// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Onboarding, Fresh-Machine Prerequisites Doctor, Live Provider Tool-Calling Probe,
 * Optional Remote Lobby Bridge & 1-Click Skill Packs Routes (`Sprint 11.3.0 / AO-11D`).
 */

import {
  inspectMachinePrerequisites,
  probeRemoteLobbyBridge,
  testProviderConnection,
} from '@agent-os/protocol-core';
import { discoverLocalModels } from '@agent-os/providers';
import type { PanelRouteContext } from './types.js';

export interface CuratedSkillPack {
  id: string;
  name: string;
  audience: 'non-developer' | 'developer' | 'security';
  description: string;
  recommendedAgents: string[];
  skillSlugs: string[];
}

export const CURATED_SKILL_PACKS: CuratedSkillPack[] = [
  {
    id: 'research-and-writing',
    name: 'Research & Writing Pack',
    audience: 'non-developer',
    description: 'Deep web/document research, structured briefs, and clear plain-language summaries.',
    recommendedAgents: ['boss-agent', 'research', 'planning'],
    skillSlugs: ['documentation-sync', 'architecture-decision-records', 'brainstorming'],
  },
  {
    id: 'local-ai-coding',
    name: 'Local AI Coding Pack',
    audience: 'developer',
    description: 'Clean TypeScript edits, TDD verification, systematic debugging, and PR readiness.',
    recommendedAgents: ['backend', 'frontend', 'code-review', 'debugging'],
    skillSlugs: ['systematic-debugging', 'test-driven-development', 'verification-before-completion'],
  },
  {
    id: 'qa-and-product',
    name: 'Product & QA Pack',
    audience: 'non-developer',
    description: 'UX polish, accessibility checks, acceptance testing, and structured issue triage.',
    recommendedAgents: ['product-qa', 'frontend', 'testing'],
    skillSlugs: ['webapp-testing', 'accessibility-wcag', 'code-review-excellence'],
  },
  {
    id: 'security-and-governance',
    name: 'Security & Governance Pack',
    audience: 'security',
    description: 'Signed approval receipts, secret hygiene, and tamper-evident audit bundles.',
    recommendedAgents: ['security', 'boss-agent'],
    skillSlugs: ['verifiable-decision-receipts', 'governance-audit-bundles', 'security-hardening'],
  },
];

export interface SetupRouteDeps {
  getLobbyUrl: () => string;
  getDefaultRuntime: () => string;
  getDefaultHarnessProfile: () => string;
  fetchFn?: typeof fetch;
}

export async function handleSetupRoutes(
  ctx: PanelRouteContext,
  deps: SetupRouteDeps,
): Promise<boolean> {
  const { req, res, path, method, parseBody, sendJson, isAllowedLocalMutation } = ctx;

  if (path === '/api/setup/doctor' && method === 'GET') {
    const machine = inspectMachinePrerequisites();
    const localModels = await discoverLocalModels({
      timeoutMs: 1_200,
      ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    }).catch(() => ({
      unsloth: { reachable: false, baseUrl: 'http://127.0.0.1:8888', models: [] as string[] },
      ollama: { reachable: false, baseUrl: 'http://127.0.0.1:11434/v1', models: [] as string[] },
      lmstudio: { reachable: false, baseUrl: 'http://127.0.0.1:1234/v1', models: [] as string[] },
      allModels: [] as Array<{ provider: string; model: string; baseUrl: string }>,
    }));
    const currentLobbyUrl = deps.getLobbyUrl();
    sendJson(
      res,
      {
        ok: true,
        machine,
        localModels,
        runtime: {
          defaultRuntime: deps.getDefaultRuntime(),
          defaultHarnessProfile: deps.getDefaultHarnessProfile(),
          lobbyMode: currentLobbyUrl ? 'swarm' : 'local',
          lobbyUrl: currentLobbyUrl || null,
          allowRemoteExecution: process.env.AGENT_OS_ALLOW_REMOTE_EXECUTION === '1',
          requireSignedApprovals: process.env.AGENT_OS_REQUIRE_SIGNED_APPROVALS === '1',
        },
        skillPacks: CURATED_SKILL_PACKS,
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/setup/skill-packs' && method === 'GET') {
    sendJson(res, { ok: true, packs: CURATED_SKILL_PACKS }, 200, req);
    return true;
  }

  if (path === '/api/providers/test-connection' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Forbidden origin' }, 403, req);
      return true;
    }
    const body = (await parseBody(req)) as Record<string, unknown>;
    const providerId = String(body.providerId ?? 'unsloth-local').trim();
    const baseUrl = typeof body.baseUrl === 'string' && body.baseUrl.trim() ? body.baseUrl.trim() : undefined;
    const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
    const authScheme =
      body.authScheme === 'bearer' || body.authScheme === 'x-api-key' || body.authScheme === 'none'
        ? body.authScheme
        : undefined;
    // Allow explicit one-shot test token in request body (never persisted or echoed) or env fallback
    const envFallbackKey =
      providerId === 'unsloth-local'
        ? process.env.UNSLOTH_AUTH_TOKEN || process.env.ANTHROPIC_AUTH_TOKEN
        : providerId === 'anthropic-compatible'
          ? process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN
          : providerId === 'openai-compatible'
            ? process.env.OPENAI_API_KEY
            : providerId === 'gemini-compatible'
              ? process.env.GEMINI_API_KEY
              : undefined;
    const apiKey =
      typeof body.apiKey === 'string' && body.apiKey.trim()
        ? body.apiKey.trim()
        : envFallbackKey;

    const result = await testProviderConnection({
      providerId,
      baseUrl,
      model,
      apiKey,
      authScheme,
      testToolCalling: body.testToolCalling !== false,
      ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    });
    sendJson(res, result, result.ok ? 200 : 400, req);
    return true;
  }

  if (path === '/api/setup/remote-lobby-bridge' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Forbidden origin' }, 403, req);
      return true;
    }
    const body = (await parseBody(req)) as Record<string, unknown>;
    const url = String(body.url ?? '').trim();
    const result = await probeRemoteLobbyBridge({
      url,
      ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    });
    sendJson(res, result, result.ok ? 200 : 400, req);
    return true;
  }

  return false;
}
