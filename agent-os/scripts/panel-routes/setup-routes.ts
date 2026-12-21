// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Onboarding, Fresh-Machine Prerequisites Doctor, Live Provider Tool-Calling Probe,
 * Optional Remote Lobby Bridge & 1-Click Skill Packs Routes (`Sprint 11.3.0 / AO-11D`).
 */

import {
  EXPLORE_DEMO_WORKSPACE_SNAPSHOT,
  checkForVerifiedDesktopUpdate,
  exportSetupBlueprint,
  inspectMachinePrerequisites,
  isXaiProviderId,
  probeRemoteLobbyBridge,
  testProviderConnection,
  providerEnvKeyAllowedFor,
  validateAndParseSetupBlueprint,
} from '@agent-os-protocol/protocol-core';
import { discoverLocalModels } from '@agent-os/providers';
import { getRuntimeVersion } from '../runtime-version.js';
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
  getCurrentVersion?: () => string;
  updaterPublicKeyPem?: string;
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

  if (path === '/api/setup/demo-mode' && method === 'GET') {
    sendJson(res, { ok: true, readOnly: true, demo: EXPLORE_DEMO_WORKSPACE_SNAPSHOT }, 200, req);
    return true;
  }

  if (path === '/api/setup/blueprint/export' && method === 'GET') {
    const rt = deps.getDefaultRuntime();
    const hp = deps.getDefaultHarnessProfile();
    const blueprint = exportSetupBlueprint({
      name: ctx.url.searchParams.get('name') || 'Agent OS Workstation Blueprint',
      runtime: rt === 'claude-cli' || rt === 'codex-cli' || rt === 'gemini-cli' ? rt : 'api',
      harnessProfile: hp === 'structured' || hp === 'minimal-shell' ? hp : 'auto',
      providerPreset: ctx.url.searchParams.get('providerPreset') || 'unsloth-local',
    });
    sendJson(res, { ok: true, blueprint }, 200, req);
    return true;
  }

  if (path === '/api/setup/blueprint/import' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Forbidden origin' }, 403, req);
      return true;
    }
    const body = (await parseBody(req)) as Record<string, unknown>;
    const checked = validateAndParseSetupBlueprint(body.blueprint ?? body);
    if (!checked.valid || !checked.blueprint) {
      sendJson(res, { ok: false, errors: checked.errors, error: checked.errors[0] || 'Invalid setup blueprint' }, 400, req);
      return true;
    }
    sendJson(res, { ok: true, applied: true, blueprint: checked.blueprint }, 200, req);
    return true;
  }

  if (path === '/api/setup/update-check' && method === 'GET') {
    const currentVersion = deps.getCurrentVersion?.() || getRuntimeVersion();
    if (ctx.url.searchParams.has('feedUrl')) {
      sendJson(res, { ok: false, updateAvailable: false, error: 'The Panel uses the project release feed.' }, 400, req);
      return true;
    }
    const publicKeyPem = deps.updaterPublicKeyPem ?? process.env.AGENT_OS_UPDATER_ED25519_PUBLIC_KEY_PEM;
    const result = await checkForVerifiedDesktopUpdate({
      currentVersion,
      requireSignature: true,
      ...(publicKeyPem ? { publicKeyPem } : {}),
      ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
    });
    sendJson(res, result, result.ok ? 200 : 400, req);
    return true;
  }

  if (path === '/api/providers/test-connection' && method === 'POST') {
    if (!isAllowedLocalMutation(req)) {
      sendJson(res, { ok: false, error: 'Forbidden origin' }, 403, req);
      return true;
    }
    const body = (await parseBody(req)) as Record<string, unknown>;
    if (body && (body as { __invalid_json?: boolean }).__invalid_json) {
      sendJson(res, { ok: false, error: 'Invalid JSON body', code: 'INVALID_JSON' }, 400, req);
      return true;
    }
    if (body && (body as { __body_too_large?: boolean }).__body_too_large) {
      sendJson(res, { ok: false, error: 'Request body too large', code: 'BODY_TOO_LARGE' }, 413, req);
      return true;
    }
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
              : isXaiProviderId(providerId)
                ? process.env.XAI_API_KEY
                : undefined;
    const explicitKey = typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : undefined;
    // An env BYOK key is only released to the provider's own origin or the operator's configured
    // <PROVIDER>_BASE_URL (local presets: their default loopback port or configured base URL, never
    // an arbitrary loopback port). A caller-chosen baseUrl must bring its own one-shot key,
    // otherwise the test would hand the env key to that server.
    if (!explicitKey && envFallbackKey && !providerEnvKeyAllowedFor(providerId, baseUrl)) {
      sendJson(
        res,
        {
          ok: false,
          providerId,
          error: 'The configured API key is only sent to the provider\'s own endpoint. Paste a key to test a custom base URL.',
          code: 'PROVIDER_ENV_KEY_DESTINATION_DENIED',
        },
        400,
        req,
      );
      return true;
    }
    const apiKey = explicitKey ?? envFallbackKey;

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
