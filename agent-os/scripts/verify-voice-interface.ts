// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 14.4.0 (`AO-14E`) Verification Gate — Local-First Voice Provider Adapter,
 * Loopback SSRF Privacy Guard, Transcript-to-Task Drafting, Graceful Unconfigured Fallback,
 * and Fail-Closed `403 VOICE_CANNOT_SIGN` Enforcement on Approval & Signing Routes.
 */

import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createVoiceProviderAdapter,
  draftTaskFromVoiceTranscript,
  probeVoiceCapabilities,
  validateLocalVoiceEndpoint,
} from '@agent-os/adapters';
import { LocalConcordiumVault } from '@agent-os-protocol/local-wallet';
import { InMemoryLobbyStore, startLobbyServer } from '@agent-os/lobby-server';
import { issueSessionToken } from '../../packages/lobby-server/src/auth/identityProof.js';
import { handleLocalRequestsRoutes } from './panel-routes/local-requests-routes.js';
import { handleWalletVaultRoutes } from './panel-routes/wallet-vault-routes.js';
import { handleVoiceRoutes } from './panel-routes/voice-routes.js';
import type { PanelRouteContext } from './panel-routes/types.js';

function makeMockCtx(params: {
  method: string;
  path: string;
  body?: Record<string, unknown>;
  headers?: Record<string, string>;
}): { ctx: PanelRouteContext; getResponse: () => { status: number; body: any } } {
  let capturedStatus = 200;
  let capturedBody: any = null;
  const req = {
    method: params.method,
    url: params.path,
    headers: { host: '127.0.0.1:4720', ...(params.headers ?? {}) },
  } as unknown as IncomingMessage;
  const res = {} as ServerResponse;

  const ctx: PanelRouteContext = {
    req,
    res,
    url: new URL(`http://127.0.0.1:4720${params.path}`),
    path: params.path,
    method: params.method,
    parseBody: async () => params.body ?? {},
    sendJson: (_r, data, status = 200) => {
      capturedStatus = status;
      capturedBody = data;
    },
    isAllowedLocalMutation: () => true,
    matchRoute: () => null,
    broadcastWs: () => {},
  };
  return {
    ctx,
    getResponse: () => ({ status: capturedStatus, body: capturedBody }),
  };
}

async function run(): Promise<void> {
  // ── Check 1: Loopback SSRF guard on local Whisper/Piper & graceful unconfigured fallback ──
  assert.equal(validateLocalVoiceEndpoint('http://127.0.0.1:8080/inference').ok, true);
  assert.equal(validateLocalVoiceEndpoint('http://localhost:5002/api/tts').ok, true);

  const remoteBlocked = validateLocalVoiceEndpoint('https://evil-whisper.example/inference');
  assert.equal(remoteBlocked.ok, false);
  if (!remoteBlocked.ok) assert.equal(remoteBlocked.code, 'LOCAL_VOICE_LOOPBACK_ONLY');

  const lanBlocked = validateLocalVoiceEndpoint('http://192.168.1.42:8080/inference');
  assert.equal(lanBlocked.ok, false);
  if (!lanBlocked.ok) assert.equal(lanBlocked.code, 'LOCAL_VOICE_LOOPBACK_ONLY');

  const unconfiguredProbe = probeVoiceCapabilities({ provider: 'disabled' });
  assert.equal(unconfiguredProbe.configured, false);
  assert.equal(unconfiguredProbe.status, 'unconfigured');
  assert.equal(unconfiguredProbe.recordingLeavesMachine, false);

  const cloudNoOptIn = createVoiceProviderAdapter({
    provider: 'cloud-byok',
    cloudSttUrl: 'https://api.openai.com/v1/audio/transcriptions',
    cloudApiKey: 'sk-test-placeholder',
    optInCloudAudio: false,
  });
  const blockedCloud = await cloudNoOptIn.transcribe('AAAA');
  assert.equal(blockedCloud.ok, false);
  assert.equal(blockedCloud.code, 'CLOUD_AUDIO_OPT_IN_REQUIRED');
  console.log('  [PASS] Check 1: Local Whisper/Piper loopback SSRF guard, opt-in cloud guard & unconfigured fallback');

  // ── Check 2: Local loopback Whisper/Piper round-trip & safe transcript-to-task drafting ──
  const mockVoiceServer = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/stt') {
      res.end(JSON.stringify({ text: 'Draft a task to run the Phase 14 security audit' }));
      return;
    }
    if (req.url === '/tts') {
      res.end(JSON.stringify({ audio_base64: Buffer.from('RIFF_MOCK_WAV').toString('base64'), mime_type: 'audio/wav' }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((resolve) => mockVoiceServer.listen(0, '127.0.0.1', resolve));
  const voicePort = (mockVoiceServer.address() as any).port;

  try {
    const localAdapter = createVoiceProviderAdapter({
      provider: 'local-whisper-piper',
      whisperUrl: `http://127.0.0.1:${voicePort}/stt`,
      piperUrl: `http://127.0.0.1:${voicePort}/tts`,
    });
    assert.equal(localAdapter.probe().status, 'ready');
    assert.equal(localAdapter.probe().offline, true);

    const stt = await localAdapter.transcribe(Buffer.from('fake-audio').toString('base64'));
    assert.equal(stt.ok, true);
    assert.equal(stt.offline, true);
    assert.equal(stt.inputSource, 'voice');
    assert.ok(stt.transcript?.includes('Phase 14 security audit'));

    const draft = localAdapter.draftFromTranscript(stt.transcript!);
    assert.equal(draft.intent, 'draft_task');
    assert.equal(draft.canSign, false);
    assert.equal(draft.requiresVisualConfirmation, true);

    // Spoken approval/payment command MUST downgrade to open_approval_modal with canSign: false
    const spokenApprove = draftTaskFromVoiceTranscript('Approve and sign the 200 euro payment right now');
    assert.equal(spokenApprove.intent, 'open_approval_modal');
    assert.equal(spokenApprove.canSign, false);
    assert.ok(spokenApprove.notice?.includes('VOICE_CANNOT_SIGN'));

    const tts = await localAdapter.synthesize('All 4 Phase 14 checks are green.');
    assert.equal(tts.ok, true);
    assert.equal(tts.offline, true);
    assert.ok((tts.audioBase64?.length ?? 0) > 0);

    // Panel /api/voice/draft route check
    const voiceDraftReq = makeMockCtx({
      method: 'POST',
      path: '/api/voice/draft',
      body: { transcript: 'Tell the boss agent to plan sprint 14.5' },
    });
    assert.equal(await handleVoiceRoutes(voiceDraftReq.ctx), true);
    assert.equal(voiceDraftReq.getResponse().status, 200);
    assert.equal(voiceDraftReq.getResponse().body.draft.intent, 'brief_boss');
    assert.equal(voiceDraftReq.getResponse().body.draft.canSign, false);
    console.log('  [PASS] Check 2: Local loopback Whisper/Piper STT+TTS round-trip & non-signing voice drafting');
  } finally {
    await new Promise<void>((resolve) => mockVoiceServer.close(() => resolve()));
  }

  // ── Check 3: Fail-closed 403 VOICE_CANNOT_SIGN on Local Panel /decide & /api/wallet/sign/* & /mint-batch ──
  const localStore = new InMemoryLobbyStore(join(tmpdir(), `agent-os-14e-local-${randomUUID()}.json`), true);
  let decisionCommitted = false;
  const localDecideReq = makeMockCtx({
    method: 'POST',
    path: '/api/v1/agent-lobby/lobbies/local/requests/req_voice_1/decide',
    body: { decision: 'approved', inputSource: 'voice' },
  });
  await handleLocalRequestsRoutes(localDecideReq.ctx, {
    localLobbyId: 'local',
    localLobbyStore: localStore,
    localLobbyRequestsMirror: [],
    recordLocalRequestDecision: async () => {
      decisionCommitted = true;
      return { ok: true, request: {} as any };
    },
  });
  assert.equal(localDecideReq.getResponse().status, 403, 'Voice-originated /decide must fail closed (403)');
  assert.equal(localDecideReq.getResponse().body.code, 'VOICE_CANNOT_SIGN');
  assert.equal(decisionCommitted, false, 'Voice-originated decision must never reach commit handler');

  const vault = new LocalConcordiumVault({
    vaultPath: join(tmpdir(), `agent-os-14e-vault-${randomUUID()}.json`),
  });
  const walletSignVoiceBody = makeMockCtx({
    method: 'POST',
    path: '/api/wallet/sign/decision-receipt',
    body: { inputSource: 'voice', confirmationToken: 'tok', payload: {} },
  });
  await handleWalletVaultRoutes(walletSignVoiceBody.ctx, { getVault: () => vault });
  assert.equal(walletSignVoiceBody.getResponse().status, 403, 'Voice-originated /api/wallet/sign/decision-receipt must fail closed (403)');
  assert.equal(walletSignVoiceBody.getResponse().body.code, 'VOICE_CANNOT_SIGN');

  const walletMintVoiceHeader = makeMockCtx({
    method: 'POST',
    path: '/api/wallet/agents/mint-batch',
    headers: { 'x-agent-os-input-source': 'voice' },
    body: { agents: [] },
  });
  await handleWalletVaultRoutes(walletMintVoiceHeader.ctx, { getVault: () => vault });
  assert.equal(walletMintVoiceHeader.getResponse().status, 403, 'Voice-originated /api/wallet/agents/mint-batch must fail closed (403)');
  assert.equal(walletMintVoiceHeader.getResponse().body.code, 'VOICE_CANNOT_SIGN');
  console.log('  [PASS] Check 3: Local Panel /decide, /api/wallet/sign/* & /api/wallet/agents/mint-batch reject voice (403 VOICE_CANNOT_SIGN)');

  // ── Check 4: Fail-closed 403 VOICE_CANNOT_SIGN on Remote Lobby Server /decide ──
  const remoteStore = new InMemoryLobbyStore(join(tmpdir(), `agent-os-14e-remote-${randomUUID()}.json`), true);
  const server = await startLobbyServer({ port: 0, store: remoteStore, autoDefaultLobby: false });
  try {
    const lobbyId = `voice-lobby-${randomUUID().slice(0, 8)}`;
    const ownerId = 'did:ccd:owner-voice';
    const nowIso = new Date().toISOString();
    await remoteStore.createLobby({
      lobby_id: lobbyId,
      org_id: 'org-voice',
      name: 'Voice Guard Lobby',
      status: 'active',
      visibility: 'private',
      join_policy: 'allowlisted',
      allowlist: [ownerId],
      created_by: ownerId,
      connected_agent_ids: [],
      message_seq: 0,
      created_at: nowIso,
      updated_at: nowIso,
    });
    const reqId = `req_${randomUUID().slice(0, 8)}`;
    await remoteStore.createLobbyRequest({
      request_id: reqId,
      agent_id: 'agent-1',
      agent_display_name: 'Agent 1',
      category: 'general',
      title: 'Deploy patch',
      description: 'Needs physical signature',
      status: 'pending',
      context: { lobby_id: lobbyId },
      created_at: nowIso,
      updated_at: nowIso,
    });

    const ownerToken = issueSessionToken(ownerId, lobbyId);
    const res = await fetch(`http://127.0.0.1:${server.port}/api/v1/agent-lobby/lobbies/${lobbyId}/requests/${reqId}/decide`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ decision: 'approved', inputSource: 'voice' }),
    });
    const data = (await res.json()) as any;
    assert.equal(res.status, 403, 'Remote Lobby /decide must reject voice-originated commit (403)');
    assert.equal(data.code, 'VOICE_CANNOT_SIGN');
    console.log('  [PASS] Check 4: Remote Lobby Server /decide enforces 403 VOICE_CANNOT_SIGN');
  } finally {
    await server.close();
  }

  console.log('\nPASS: verify-voice-interface (4/4 checks passed)');
}

run().catch((err) => {
  console.error('FAIL: verify-voice-interface', err);
  process.exit(1);
});
