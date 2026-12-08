// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local Panel HTTP routes for Local-First Voice Control (Sprint 14.4.0 / AO-14E):
 *
 *   GET  /api/voice/status  — Probe configured voice engine (never breaks if unconfigured)
 *   POST /api/voice/draft   — Parse voice transcript into an editable, non-signing draft action
 *   POST /api/voice/summary — Synthesize a Boss Agent spoken status summary
 */

import {
  createVoiceProviderAdapter,
  draftTaskFromVoiceTranscript,
  probeVoiceCapabilities,
  type VoiceProviderConfig,
  type VoiceProviderId,
} from '@agent-os/adapters';
import type { PanelRouteContext } from './types.js';

export interface VoiceRouteDeps {
  getConfig?: () => VoiceProviderConfig;
  getStatusSummaryText?: () => string;
}

function defaultVoiceConfigFromEnv(): VoiceProviderConfig {
  const whisperUrl = process.env.AGENT_OS_LOCAL_WHISPER_URL?.trim();
  const piperUrl = process.env.AGENT_OS_LOCAL_PIPER_URL?.trim();
  const rawProvider = process.env.AGENT_OS_VOICE_PROVIDER?.trim() as VoiceProviderId | undefined;
  const provider: VoiceProviderId =
    rawProvider || (whisperUrl || piperUrl ? 'local-whisper-piper' : 'browser-web-speech');
  return {
    provider,
    whisperUrl,
    piperUrl,
    optInCloudAudio: process.env.AGENT_OS_CLOUD_AUDIO_OPT_IN === '1',
    cloudSttUrl: process.env.AGENT_OS_CLOUD_STT_URL?.trim(),
    cloudTtsUrl: process.env.AGENT_OS_CLOUD_TTS_URL?.trim(),
    cloudApiKey: process.env.AGENT_OS_CLOUD_AUDIO_API_KEY?.trim(),
  };
}

export async function handleVoiceRoutes(
  ctx: PanelRouteContext,
  deps: VoiceRouteDeps = {},
): Promise<boolean> {
  const { req, res, path, method, parseBody, sendJson } = ctx;
  if (!path.startsWith('/api/voice/')) return false;

  const config = deps.getConfig ? deps.getConfig() : defaultVoiceConfigFromEnv();

  if (path === '/api/voice/status' && method === 'GET') {
    const capability = probeVoiceCapabilities(config);
    sendJson(
      res,
      {
        ok: true,
        capability,
        signingPolicy: 'VOICE_CANNOT_SIGN',
      },
      200,
      req,
    );
    return true;
  }

  if (path === '/api/voice/draft' && method === 'POST') {
    const body = (await parseBody(req)) as Record<string, unknown>;
    const transcript = typeof body.transcript === 'string' ? body.transcript : '';
    if (!transcript.trim()) {
      sendJson(res, { ok: false, error: 'transcript is required' }, 400, req);
      return true;
    }
    const draft = draftTaskFromVoiceTranscript(transcript);
    sendJson(res, { ok: true, draft }, 200, req);
    return true;
  }

  if (path === '/api/voice/summary' && method === 'POST') {
    const body = (await parseBody(req)) as Record<string, unknown>;
    const text =
      typeof body.text === 'string' && body.text.trim()
        ? body.text.trim()
        : deps.getStatusSummaryText?.() || 'All agents are standing by with no critical blockers.';
    const adapter = createVoiceProviderAdapter(config);
    const result = await adapter.synthesize(text);
    sendJson(res, { ok: result.ok, summaryText: text, synthesis: result }, result.ok ? 200 : 400, req);
    return true;
  }

  sendJson(res, { ok: false, error: 'Unknown voice route' }, 404, req);
  return true;
}
