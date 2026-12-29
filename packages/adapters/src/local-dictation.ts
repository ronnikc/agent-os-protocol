// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 54 / Sprint 54.0.2 (`P25`) — Fast Local-First Dictation & Optional Hideable Quick-Dictate Widget.
 *
 * Non-negotiable privacy, safety & honesty invariants:
 * 1. `localOnlyAsr: true` (the default) strictly blocks cloud audio uploads with
 *    `403 LOCAL_ONLY_ASR_CLOUD_BLOCKED` and `bytesSentOffDevice: 0`, allowing only
 *    loopback (`127.0.0.1` / `localhost` / `[::1]`) local ASR servers or browser Web Speech.
 * 2. Optional non-blocking text cleanup (`cleanupEnabled`) runs strictly locally and NEVER
 *    masks privileged verbs: `draftTaskFromVoiceTranscript` is evaluated against BOTH the raw
 *    transcript and the cleaned transcript, taking the stricter fail-closed intent (`VOICE_CANNOT_SIGN`).
 * 3. The Desktop Quick-Dictate widget and global hotkey default strictly OFF (`enabled: false`,
 *    `visible: false`, `globalHotkeyEnabled: false`), can be hidden at any time, preserve unsent
 *    composer drafts byte-for-byte on cancel, and NEVER sign or auto-commit approvals (`canSign: false`).
 * 4. Latency telemetry publishes exact host-measured `elapsedMs` (`measuredOnHost: true`,
 *    `noUniversalLatencyClaim: true`) — zero fabricated hardware speed claims.
 */

import { performance } from 'node:perf_hooks';
import {
  assertNotVoiceSigned,
  draftTaskFromVoiceTranscript,
  validateLocalVoiceEndpoint,
  type VoiceDraftAction,
} from './voice-provider.js';

export const LOCAL_DICTATION_SCHEMA_VERSION = 'agent-os/local-dictation/v1' as const;

export type LocalDictationBackendId =
  | 'local-whisper-http'
  | 'local-faster-whisper-http'
  | 'browser-web-speech'
  | 'cloud-byok';

export type LocalDictationErrorCode =
  | 'LOCAL_ONLY_ASR_CLOUD_BLOCKED'
  | 'LOCAL_VOICE_LOOPBACK_ONLY'
  | 'INVALID_DICTATION_INPUT'
  | 'HOTKEY_OPT_IN_REQUIRED'
  | 'LOCAL_ASR_UNAVAILABLE'
  | 'VOICE_CANNOT_SIGN';

export class LocalDictationError extends Error {
  constructor(
    public readonly code: LocalDictationErrorCode,
    message: string,
    public readonly status: number = 400,
    public readonly details?: Record<string, unknown>,
  ) {
    super(`${code}: ${message}`);
    this.name = 'LocalDictationError';
  }
}

export interface LocalDictationConfig {
  backend: LocalDictationBackendId;
  /** Default true: strictly refuses any off-device cloud audio transfer (0 bytes sent). */
  localOnlyAsr: boolean;
  /** Loopback HTTP endpoint for whisper.cpp / faster-whisper server (e.g. http://127.0.0.1:8080/inference). */
  localServerUrl?: string;
  /** Optional cloud endpoint ONLY allowed when localOnlyAsr === false AND optInCloudAudio === true. */
  cloudEndpointUrl?: string;
  cloudApiKey?: string;
  optInCloudAudio?: boolean;
  /** Optional non-blocking local text cleanup toggle (default false). */
  cleanupEnabled?: boolean;
  /** Injectable fetch for local loopback tests. */
  multipart?: boolean;
  fetchFn?: typeof fetch;
}

export interface LocalDictationResult {
  schemaVersion: typeof LOCAL_DICTATION_SCHEMA_VERSION;
  ok: true;
  backend: LocalDictationBackendId;
  localOnlyAsr: boolean;
  bytesSentOffDevice: number;
  rawTranscript: string;
  cleanedTranscript: string;
  cleanupApplied: boolean;
  draft: VoiceDraftAction;
  canSign: false;
  requiresVisualConfirmation: true;
  latency: {
    elapsedMs: number;
    measuredOnHost: true;
    noUniversalLatencyClaim: true;
  };
}

export interface QuickDictateWidgetState {
  schemaVersion: typeof LOCAL_DICTATION_SCHEMA_VERSION;
  enabled: boolean;
  visible: boolean;
  globalHotkeyEnabled: boolean;
  hotkeyCombo: string | null;
  localOnlyAsr: boolean;
  cleanupEnabled: boolean;
  canSign: false;
  requiresVisualConfirmation: true;
}

const MAX_AUDIO_BYTES = 16 * 1024 * 1024; // 16 MiB bounded single utterance

/**
 * Deterministic, local, non-blocking transcript cleanup:
 * - Normalizes Unicode NFKC and collapses repeated whitespace.
 * - Trims common spoken hesitation fillers ("uh", "um") ONLY as standalone tokens.
 * - Capitalizes leading sentence character and preserves every actionable verb verbatim.
 */
export function cleanupDictatedText(raw: string): string {
  const normalized = String(raw ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  const withoutFillers = normalized
    .replace(/\b(?:uh+|um+|erm+)\b[,.]?\s*/gi, '')
    .replace(/\s+([.,!?;:])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (!withoutFillers) return normalized;
  return withoutFillers[0]!.toUpperCase() + withoutFillers.slice(1);
}

/**
 * Evaluates BOTH raw and cleaned transcripts through `draftTaskFromVoiceTranscript`
 * so text cleanup can NEVER downgrade or disguise a privileged verb (`VOICE_CANNOT_SIGN`).
 */
export function buildSafeVoiceDraftWithOptionalCleanup(
  rawTranscript: string,
  cleanupEnabled: boolean,
): {
  rawTranscript: string;
  cleanedTranscript: string;
  cleanupApplied: boolean;
  draft: VoiceDraftAction;
} {
  const rawClean = String(rawTranscript ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  const cleaned = cleanupEnabled ? cleanupDictatedText(rawClean) : rawClean;
  const rawDraft = draftTaskFromVoiceTranscript(rawClean);
  const cleanedDraft = draftTaskFromVoiceTranscript(cleaned);

  // Stricter authority guard wins: if EITHER raw or cleaned mentions a privileged verb,
  // ALWAYS downgrade to open_approval_modal with canSign: false.
  const effectiveDraft: VoiceDraftAction =
    rawDraft.intent === 'open_approval_modal'
      ? { ...rawDraft, prompt: cleaned || rawClean, canSign: false, requiresVisualConfirmation: true }
      : cleanedDraft.intent === 'open_approval_modal'
        ? { ...cleanedDraft, canSign: false, requiresVisualConfirmation: true }
        : { ...cleanedDraft, canSign: false, requiresVisualConfirmation: true };

  return {
    rawTranscript: rawClean,
    cleanedTranscript: cleaned,
    cleanupApplied: Boolean(cleanupEnabled && cleaned !== rawClean),
    draft: effectiveDraft,
  };
}

/**
 * Fail-closed guard validating that dictation respects `localOnlyAsr` and loopback-only ASR
 * before any audio byte is touched.
 */
export function assertDictationBackendAllowed(config: LocalDictationConfig): {
  targetUrl: string | null;
  offDevice: boolean;
} {
  const localOnly = config.localOnlyAsr !== false;
  if (config.backend === 'cloud-byok') {
    if (localOnly) {
      throw new LocalDictationError(
        'LOCAL_ONLY_ASR_CLOUD_BLOCKED',
        'Local-only ASR is enabled; outbound cloud audio upload is blocked (0 bytes sent).',
        403,
        { bytesSentOffDevice: 0 },
      );
    }
    if (config.optInCloudAudio !== true || !config.cloudApiKey?.trim()) {
      throw new LocalDictationError(
        'LOCAL_ONLY_ASR_CLOUD_BLOCKED',
        'Cloud BYOK ASR requires explicit optInCloudAudio=true and an operator API key.',
        403,
        { bytesSentOffDevice: 0 },
      );
    }
    const urlStr = String(config.cloudEndpointUrl || '').trim();
    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch {
      throw new LocalDictationError('INVALID_DICTATION_INPUT', 'Invalid cloud ASR endpoint URL.', 400);
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) {
      throw new LocalDictationError(
        'LOCAL_ONLY_ASR_CLOUD_BLOCKED',
        'Cloud BYOK ASR endpoint must use https://.',
        403,
        { bytesSentOffDevice: 0 },
      );
    }
    return { targetUrl: parsed.toString(), offDevice: true };
  }

  if (config.backend === 'browser-web-speech') {
    // A supplied transcript is text only. Web Speech recognition itself can use a remote service.
    if (localOnly || config.optInCloudAudio !== true) {
      throw new LocalDictationError('LOCAL_ONLY_ASR_CLOUD_BLOCKED',
        'Browser recognition cannot guarantee on-device processing.', 403, { bytesSentOffDevice: 0 });
    }
    return { targetUrl: null, offDevice: false };
  }

  if (config.backend === 'local-whisper-http' || config.backend === 'local-faster-whisper-http') {
    const rawUrl = String(config.localServerUrl || '').trim();
    const check = validateLocalVoiceEndpoint(rawUrl);
    if (!check.ok) {
      throw new LocalDictationError(
        localOnly ? 'LOCAL_ONLY_ASR_CLOUD_BLOCKED' : 'LOCAL_VOICE_LOOPBACK_ONLY',
        check.error,
        403,
        { bytesSentOffDevice: 0 },
      );
    }
    return { targetUrl: check.url.toString(), offDevice: false };
  }

  throw new LocalDictationError('INVALID_DICTATION_INPUT', `Unknown ASR backend "${String(config.backend)}".`, 400);
}

/**
 * Executes fast local-first speech dictation against a pluggable loopback local ASR server
 * (or browser Web Speech transcript) with strict cloud-upload refusal and `VOICE_CANNOT_SIGN`.
 */
export async function transcribeLocalFirstDictation(input: {
  config: LocalDictationConfig;
  audioBytes?: Uint8Array;
  mimeType?: string;
  browserTranscript?: string;
}): Promise<LocalDictationResult> {
  const started = performance.now();
  const cfg = structuredClone({
    backend: input.config.backend,
    localOnlyAsr: input.config.localOnlyAsr !== false,
    localServerUrl: input.config.localServerUrl,
    cloudEndpointUrl: input.config.cloudEndpointUrl,
    cloudApiKey: input.config.cloudApiKey,
    optInCloudAudio: input.config.optInCloudAudio,
    cleanupEnabled: Boolean(input.config.cleanupEnabled),
  });
  const fetchFn = input.config.fetchFn ?? fetch;

  const { targetUrl, offDevice } = assertDictationBackendAllowed(cfg);

  let rawTranscript = '';
  let bytesSentOffDevice = 0;

  if (cfg.backend === 'browser-web-speech') {
    rawTranscript = String(input.browserTranscript ?? '').trim();
    if (!rawTranscript) {
      throw new LocalDictationError('INVALID_DICTATION_INPUT', 'Empty browser speech transcript.', 400);
    }
  } else {
    const audio = input.audioBytes;
    if (!(audio instanceof Uint8Array) || audio.byteLength === 0 || audio.byteLength > MAX_AUDIO_BYTES) {
      throw new LocalDictationError(
        'INVALID_DICTATION_INPUT',
        `Audio buffer must be 1..${MAX_AUDIO_BYTES} bytes.`,
        400,
      );
    }
    const headers: Record<string, string> = {
      'Content-Type': input.mimeType || 'audio/wav',
      'X-Agent-OS-Input-Source': 'voice',
    };
    if (offDevice && cfg.cloudApiKey) {
      headers.Authorization = `Bearer ${cfg.cloudApiKey}`;
      bytesSentOffDevice = audio.byteLength;
    }
    let body: BodyInit = Buffer.from(audio);
    if (!offDevice && input.config.multipart) {
      const data = new FormData();
      data.append('file', new Blob([new Uint8Array(audio)], { type: 'audio/wav' }), 'dictation.wav');
      data.append('response_format', 'json');
      delete headers['Content-Type'];
      body = data;
    }
    let res: Response;
    try {
      res = await fetchFn(targetUrl!, {
        method: 'POST',
        headers,
        body,
        redirect: 'error', signal: AbortSignal.timeout(30_000), credentials: 'omit',
      });
    } catch {
      throw new LocalDictationError(
        'LOCAL_ASR_UNAVAILABLE',
        'ASR request failed or was redirected. Check the configured endpoint.',
        503,
      );
    }
    if (!res.ok) {
      throw new LocalDictationError('LOCAL_ASR_UNAVAILABLE', `ASR server returned HTTP ${res.status}.`, 502);
    }
    const reader = res.body?.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    if (reader) while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 256 * 1024) {
        await reader.cancel();
        throw new LocalDictationError('INVALID_DICTATION_INPUT', 'ASR response too large.', 502);
      }
      parts.push(part.value);
    }
    try {
      const data = JSON.parse(Buffer.concat(parts).toString('utf8'));
      const text = data?.text ?? data?.transcript;
      if (typeof text === 'string' && text.length <= 16_000) rawTranscript = text.trim();
    } catch {
      throw new LocalDictationError('INVALID_DICTATION_INPUT', 'Invalid ASR response.', 502);
    }
    if (!rawTranscript) {
      throw new LocalDictationError('INVALID_DICTATION_INPUT', 'ASR server returned an empty transcript.', 502);
    }
  }

  const safeDraft = buildSafeVoiceDraftWithOptionalCleanup(rawTranscript, cfg.cleanupEnabled);
  const elapsedMs = Math.max(0.01, Number((performance.now() - started).toFixed(2)));

  return {
    schemaVersion: LOCAL_DICTATION_SCHEMA_VERSION,
    ok: true,
    backend: cfg.backend,
    localOnlyAsr: cfg.localOnlyAsr,
    bytesSentOffDevice,
    rawTranscript: safeDraft.rawTranscript,
    cleanedTranscript: safeDraft.cleanedTranscript,
    cleanupApplied: safeDraft.cleanupApplied,
    draft: safeDraft.draft,
    canSign: false,
    requiresVisualConfirmation: true,
    latency: {
      elapsedMs,
      measuredOnHost: true,
      noUniversalLatencyClaim: true,
    },
  };
}

/**
 * Stateful, hideable Desktop Quick-Dictate Widget policy controller.
 * Defaults strictly OFF (`enabled: false`, `visible: false`, `globalHotkeyEnabled: false`).
 * Never signs approvals (`VOICE_CANNOT_SIGN`) and preserves existing composer drafts on cancel.
 */
export class QuickDictateWidgetController {
  private state: QuickDictateWidgetState = {
    schemaVersion: LOCAL_DICTATION_SCHEMA_VERSION,
    enabled: false,
    visible: false,
    globalHotkeyEnabled: false,
    hotkeyCombo: null,
    localOnlyAsr: true,
    cleanupEnabled: false,
    canSign: false,
    requiresVisualConfirmation: true,
  };

  getState(): QuickDictateWidgetState {
    return structuredClone(this.state);
  }

  configure(update: {
    enabled?: boolean;
    visible?: boolean;
    localOnlyAsr?: boolean;
    cleanupEnabled?: boolean;
    globalHotkeyEnabled?: boolean;
    hotkeyCombo?: string | null;
    operatorConfirmedHotkey?: boolean;
  }): QuickDictateWidgetState {
    for (const [key, value] of Object.entries(update)) {
      if (key !== 'hotkeyCombo' && value !== undefined && typeof value !== 'boolean') {
        throw new LocalDictationError('INVALID_DICTATION_INPUT', 'Widget flags must be booleans.', 400);
      }
    }
    if (update.globalHotkeyEnabled === true && update.operatorConfirmedHotkey !== true) {
      throw new LocalDictationError(
        'HOTKEY_OPT_IN_REQUIRED',
        'Enabling a global Desktop dictation hotkey requires explicit operator confirmation.',
        403,
      );
    }
    const next = structuredClone(this.state);
    if (update.enabled !== undefined) next.enabled = Boolean(update.enabled);
    if (update.visible !== undefined) next.visible = next.enabled ? Boolean(update.visible) : false;
    if (update.localOnlyAsr !== undefined) next.localOnlyAsr = Boolean(update.localOnlyAsr);
    if (update.cleanupEnabled !== undefined) next.cleanupEnabled = Boolean(update.cleanupEnabled);
    if (update.globalHotkeyEnabled !== undefined) {
      next.globalHotkeyEnabled = next.enabled && Boolean(update.globalHotkeyEnabled);
      next.hotkeyCombo = next.globalHotkeyEnabled
        ? String(update.hotkeyCombo || 'Alt+Shift+D').trim().slice(0, 40)
        : null;
    }
    if (!next.enabled) {
      next.visible = false;
      next.globalHotkeyEnabled = false;
      next.hotkeyCombo = null;
    }
    this.state = next;
    return this.getState();
  }

  show(): QuickDictateWidgetState {
    if (!this.state.enabled) this.state.enabled = true;
    this.state.visible = true;
    return this.getState();
  }

  hide(): QuickDictateWidgetState {
    this.state.visible = false;
    return this.getState();
  }

  /**
   * Cancelling dictation ALWAYS preserves the operator's existing unsent composer draft verbatim.
   */
  cancelPreservingDraft(existingComposerDraft: string): {
    cancelled: true;
    composerDraftPreserved: string;
    canSign: false;
  } {
    return {
      cancelled: true,
      composerDraftPreserved: String(existingComposerDraft ?? ''),
      canSign: false,
    };
  }

  /**
   * Guards any route claiming quick-dictate submission against signing/approving.
   */
  assertCannotSign(headers?: Record<string, string | string[] | undefined> | null): void {
    const check = assertNotVoiceSigned({
      body: { inputSource: 'voice' },
      headers: headers ?? { 'x-agent-os-input-source': 'voice' },
      actionDescription: 'quick-dictate approval or signing',
    });
    if (!check.allowed) {
      throw new LocalDictationError('VOICE_CANNOT_SIGN', check.error, 403);
    }
  }
}
