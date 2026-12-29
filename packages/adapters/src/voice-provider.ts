// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Local-First Voice Provider Adapter & Physical-Only Signing Guard
 * (`@agent-os/adapters` — Phase 14 / AO-14E).
 *
 * Privacy & Security Invariants:
 * - Default mode is 100% local/offline (`local-whisper-piper` strictly loopback-only
 *   `127.0.0.1` / `localhost` / `[::1]`, or `browser-web-speech`). Zero audio leaves the machine
 *   unless the operator explicitly enables `cloud-byok` with an HTTPS endpoint and user API key.
 * - `VOICE_CANNOT_SIGN`: Voice input is untrusted until visually reviewed and confirmed. Voice
 *   can draft tasks, brief the Boss Agent, query status summaries, or open an approval modal —
 *   NEVER commit `/decide`, `/api/wallet/sign/*`, minting, or spend actions.
 */

export type VoiceProviderId =
  | 'local-whisper-piper'
  | 'browser-web-speech'
  | 'cloud-byok'
  | 'disabled';

export type VoiceInputSource = 'voice' | 'physical_ui' | 'api';

export interface VoiceProviderConfig {
  provider: VoiceProviderId;
  /** Local Whisper STT loopback URL (e.g. `http://127.0.0.1:8080/inference`). */
  whisperUrl?: string;
  /** Local Piper TTS loopback URL (e.g. `http://127.0.0.1:5002/api/tts`). */
  piperUrl?: string;
  /** Optional cloud BYOK endpoint (strictly HTTPS + explicit optInCloudAudio=true). */
  cloudSttUrl?: string;
  cloudTtsUrl?: string;
  cloudApiKey?: string;
  optInCloudAudio?: boolean;
  /** Custom fetch for testing. */
  fetchFn?: typeof fetch;
}

export interface VoiceCapabilityProbe {
  provider: VoiceProviderId;
  configured: boolean;
  offline: boolean;
  recordingLeavesMachine: boolean;
  status: 'ready' | 'browser-fallback' | 'unconfigured' | 'blocked';
  guidance: string;
}

export interface VoiceTranscriptionResult {
  ok: boolean;
  transcript?: string;
  provider: VoiceProviderId;
  offline: boolean;
  inputSource: 'voice';
  code?: string;
  error?: string;
}

export interface VoiceSynthesisResult {
  ok: boolean;
  audioBase64?: string;
  mimeType?: string;
  clientSpeakText?: string;
  provider: VoiceProviderId;
  offline: boolean;
  code?: string;
  error?: string;
}

export type VoiceDraftIntent =
  | 'draft_task'
  | 'brief_boss'
  | 'status_summary'
  | 'navigate_view'
  | 'open_approval_modal';

export type VoiceAllowedNavigationView =
  | 'home'
  | 'projects'
  | 'threads'
  | 'review'
  | 'learning'
  | 'machines';

export const VOICE_ALLOWED_NAVIGATION_VIEWS: readonly VoiceAllowedNavigationView[] = Object.freeze([
  'home',
  'projects',
  'threads',
  'review',
  'learning',
  'machines',
]);

export interface VoiceDraftAction {
  inputSource: 'voice';
  intent: VoiceDraftIntent;
  title: string;
  prompt: string;
  /** Present only for allowlisted read-only UI navigation intents (`navigate_view`). */
  navigateTo?: VoiceAllowedNavigationView;
  requiresVisualConfirmation: true;
  /** Architectural invariant: voice drafts can NEVER sign or commit approvals. */
  canSign: false;
  notice?: string;
}

/**
 * Fail-closed guard ensuring voice navigation can ONLY target allowlisted read-only views
 * and can never invoke mutating endpoints, external URLs, or signing modals automatically.
 */
export function assertVoiceNavigationAllowed(target: string):
  | { allowed: true; view: VoiceAllowedNavigationView }
  | { allowed: false; status: 403; code: 'VOICE_CANNOT_SIGN' | 'VOICE_NAVIGATION_FORBIDDEN'; error: string } {
  const normalized = String(target ?? '').trim().toLowerCase();
  if (/(approve|sign|decide|wallet|pay|merge|release|publish|delete|revoke|export)/.test(normalized)) {
    return {
      allowed: false,
      status: 403,
      code: 'VOICE_CANNOT_SIGN',
      error: `Voice navigation cannot target privileged action "${target}" (VOICE_CANNOT_SIGN).`,
    };
  }
  if ((VOICE_ALLOWED_NAVIGATION_VIEWS as readonly string[]).includes(normalized)) {
    return { allowed: true, view: normalized as VoiceAllowedNavigationView };
  }
  return {
    allowed: false,
    status: 403,
    code: 'VOICE_NAVIGATION_FORBIDDEN',
    error: `Voice navigation target "${target}" is not in the allowlisted read views (${VOICE_ALLOWED_NAVIGATION_VIEWS.join(', ')}).`,
  };
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Validate that a `local-whisper-piper` endpoint is strictly loopback (`127.0.0.1` / `localhost` / `[::1]`)
 * so local audio can never be exfiltrated to remote or LAN hosts.
 */
export function validateLocalVoiceEndpoint(
  rawUrl: string,
): { ok: true; url: URL } | { ok: false; code: 'LOCAL_VOICE_LOOPBACK_ONLY' | 'INVALID_VOICE_URL'; error: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, code: 'INVALID_VOICE_URL', error: 'Voice endpoint URL must not be empty.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, code: 'INVALID_VOICE_URL', error: `Invalid voice endpoint URL: ${trimmed}` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, code: 'INVALID_VOICE_URL', error: 'Voice endpoint URL must use http:// or https://.' };
  }
  const host = parsed.hostname.toLowerCase();
  // URL canonicalizes numeric IPv4 octets. A DNS name beginning with "127." is not loopback.
  if (parsed.username || parsed.password || parsed.hash ||
      (!LOOPBACK_HOSTS.has(host) && !/^127(?:\.\d{1,3}){3}$/.test(host))) {
    return {
      ok: false,
      code: 'LOCAL_VOICE_LOOPBACK_ONLY',
      error: `Local Whisper/Piper voice endpoint "${parsed.origin}" is blocked (SSRF/privacy guard: 127.0.0.1/localhost only).`,
    };
  }
  if (host === 'localhost') parsed.hostname = '127.0.0.1';
  return { ok: true, url: parsed };
}

/**
 * Inspect headers + JSON body to determine whether a request originated from voice input.
 */
export function isVoiceOriginatedRequest(input: {
  body?: Record<string, unknown> | null;
  headers?: Record<string, string | string[] | undefined> | null;
}): boolean {
  const indicatesVoice = (value: unknown): boolean => Array.isArray(value)
    ? value.some(indicatesVoice)
    : typeof value === 'string' && value.split(',').some(part => part.trim().toLowerCase() === 'voice');
  return indicatesVoice(input.body?.inputSource) || indicatesVoice(input.body?.input_source) ||
    Object.entries(input.headers ?? {}).some(([name, value]) =>
      name.toLowerCase() === 'x-agent-os-input-source' && indicatesVoice(value));
}

/**
 * Fail-closed `VOICE_CANNOT_SIGN` security guard for all approval, signing, minting, and spend routes.
 */
export function assertNotVoiceSigned(input: {
  body?: Record<string, unknown> | null;
  headers?: Record<string, string | string[] | undefined> | null;
  actionDescription?: string;
}):
  | { allowed: true }
  | { allowed: false; status: 403; code: 'VOICE_CANNOT_SIGN'; error: string } {
  if (isVoiceOriginatedRequest(input)) {
    const label = input.actionDescription || 'cryptographic signing or approval commit';
    return {
      allowed: false,
      status: 403,
      code: 'VOICE_CANNOT_SIGN',
      error:
        `Voice input cannot perform ${label} (VOICE_CANNOT_SIGN). ` +
        'Voice can only draft tasks or open the approval modal; physical click + Passkey/Wallet confirmation is required.',
    };
  }
  return { allowed: true };
}

/**
 * Convert a voice transcript into a safe, editable draft action.
 * Even explicit spoken phrases like "approve payment and sign" are downgraded strictly to
 * `open_approval_modal` with `canSign: false` and `requiresVisualConfirmation: true`.
 */
export function draftTaskFromVoiceTranscript(rawTranscript: string): VoiceDraftAction {
  const cleaned = String(rawTranscript ?? '').replace(/\s+/g, ' ').trim();
  const lower = cleaned.normalize('NFKC').toLowerCase();

  // Fail-closed authority guard FIRST: any spoken approval, signing, merge, release action, payment,
  // export, delete, or revoke verb ALWAYS downgrades to open_approval_modal with canSign: false.
  // (Allows benign noun phrases like "release notes" to stay editable drafts with canSign: false.)
  const hasPrivilegedVerb =
    /\b(approve|sign|confirm|pay|mint|deploy|transfer|spend|merge|publish|export|revoke|delete|authorize|authorise|grant|withdraw|purchase|send|reject|execute)\b/.test(lower) ||
    /\brelease\b(?!\s+(?:notes?|checklist|plan|summary|doc|docs|history)\b)/.test(lower);
  if (hasPrivilegedVerb) {
    return {
      inputSource: 'voice',
      intent: 'open_approval_modal',
      title: 'Review Pending Approval (Physical Confirmation Required)',
      prompt: cleaned,
      requiresVisualConfirmation: true,
      canSign: false,
      notice:
        'VOICE_CANNOT_SIGN: Opening approval modal for visual review. Physical click + Passkey/Wallet confirmation is required.',
    };
  }

  // Allowlisted read-only UI view navigation (`navigate_view`)
  const navMatch = lower.match(/^(?:please\s+)?(?:open|go to|show|switch to|navigate to)\s+(home|projects|threads|review|learning|machines)[.!?]?$/);
  if (navMatch) {
    const view = navMatch[1] as VoiceAllowedNavigationView;
    return {
      inputSource: 'voice',
      intent: 'navigate_view',
      title: `Navigate to ${view[0]!.toUpperCase() + view.slice(1)} View`,
      prompt: cleaned,
      navigateTo: view,
      requiresVisualConfirmation: true,
      canSign: false,
    };
  }

  if (/\b(status|summary|briefing|report|what happened|progress)\b/.test(lower)) {
    return {
      inputSource: 'voice',
      intent: 'status_summary',
      title: 'Boss Agent Status Summary',
      prompt: cleaned || 'Summarize active swarm tasks and pending approvals.',
      requiresVisualConfirmation: true,
      canSign: false,
    };
  }

  if (/\b(boss|tell the team|coordinate|plan)\b/.test(lower)) {
    return {
      inputSource: 'voice',
      intent: 'brief_boss',
      title: 'Brief Boss Agent',
      prompt: cleaned,
      requiresVisualConfirmation: true,
      canSign: false,
    };
  }

  return {
    inputSource: 'voice',
    intent: 'draft_task',
    title: cleaned.slice(0, 80) || 'Voice Draft Task',
    prompt: cleaned,
    requiresVisualConfirmation: true,
    canSign: false,
  };
}

export function probeVoiceCapabilities(config: Partial<VoiceProviderConfig> = {}): VoiceCapabilityProbe {
  const provider = config.provider ?? 'disabled';

  if (provider === 'local-whisper-piper') {
    const hasEndpoint = Boolean(config.whisperUrl?.trim() || config.piperUrl?.trim());
    if (!hasEndpoint) {
      return {
        provider,
        configured: false,
        offline: true,
        recordingLeavesMachine: false,
        status: 'unconfigured',
        guidance: 'Start local whisper.cpp (127.0.0.1:8080) and/or Piper TTS (127.0.0.1:5002), or switch to Browser Web Speech.',
      };
    }
    if (config.whisperUrl?.trim()) {
      const check = validateLocalVoiceEndpoint(config.whisperUrl);
      if (!check.ok) {
        return {
          provider,
          configured: false,
          offline: true,
          recordingLeavesMachine: false,
          status: 'blocked',
          guidance: check.error,
        };
      }
    }
    if (config.piperUrl?.trim()) {
      const check = validateLocalVoiceEndpoint(config.piperUrl);
      if (!check.ok) {
        return {
          provider,
          configured: false,
          offline: true,
          recordingLeavesMachine: false,
          status: 'blocked',
          guidance: check.error,
        };
      }
    }
    return {
      provider,
      configured: true,
      offline: true,
      recordingLeavesMachine: false,
      status: 'ready',
      guidance: '100% offline local Whisper STT + Piper TTS active on loopback (zero audio leaves this machine).',
    };
  }

  if (provider === 'browser-web-speech') {
    return {
      provider,
      configured: true,
      offline: true,
      recordingLeavesMachine: false,
      status: 'browser-fallback',
      guidance: 'Using zero-install Browser Web Speech API fallback (Push-to-Talk & spoken summaries).',
    };
  }

  if (provider === 'cloud-byok') {
    const valid = Boolean(
      config.optInCloudAudio === true &&
        config.cloudApiKey?.trim() &&
        config.cloudSttUrl?.trim().startsWith('https://'),
    );
    return {
      provider,
      configured: valid,
      offline: false,
      recordingLeavesMachine: true,
      status: valid ? 'ready' : 'unconfigured',
      guidance: valid
        ? 'BYOK cloud audio active (opt-in enabled; recording badge shown while listening).'
        : 'BYOK cloud audio requires explicit optInCloudAudio=true, an HTTPS endpoint, and an OS Keychain API key.',
    };
  }

  return {
    provider: 'disabled',
    configured: false,
    offline: true,
    recordingLeavesMachine: false,
    status: 'unconfigured',
    guidance: 'Voice control is optional and currently disabled. Configure Local Whisper/Piper or Browser Web Speech to enable.',
  };
}

export interface VoiceProviderAdapter {
  readonly provider: VoiceProviderId;
  probe(): VoiceCapabilityProbe;
  transcribe(audioBase64: string, mimeType?: string): Promise<VoiceTranscriptionResult>;
  synthesize(text: string): Promise<VoiceSynthesisResult>;
  draftFromTranscript(transcript: string): VoiceDraftAction;
}

export function createVoiceProviderAdapter(config: VoiceProviderConfig): VoiceProviderAdapter {
  const fetchFn = config.fetchFn ?? fetch;

  return {
    provider: config.provider,
    probe: () => probeVoiceCapabilities(config),
    draftFromTranscript: (transcript) => draftTaskFromVoiceTranscript(transcript),

    async transcribe(audioBase64: string, mimeType = 'audio/wav'): Promise<VoiceTranscriptionResult> {
      if (config.provider === 'disabled') {
        return {
          ok: false,
          provider: 'disabled',
          offline: true,
          inputSource: 'voice',
          code: 'VOICE_UNCONFIGURED',
          error: 'Voice provider is disabled.',
        };
      }
      if (config.provider === 'browser-web-speech') {
        return {
          ok: false,
          provider: 'browser-web-speech',
          offline: true,
          inputSource: 'voice',
          code: 'CLIENT_SPEECH_API_REQUIRED',
          error: 'browser-web-speech performs transcription in the browser Web Speech API.',
        };
      }
      if (config.provider === 'local-whisper-piper') {
        if (!config.whisperUrl?.trim()) {
          return {
            ok: false,
            provider: 'local-whisper-piper',
            offline: true,
            inputSource: 'voice',
            code: 'VOICE_UNCONFIGURED',
            error: 'Local Whisper URL is not configured.',
          };
        }
        const check = validateLocalVoiceEndpoint(config.whisperUrl);
        if (!check.ok) {
          return {
            ok: false,
            provider: 'local-whisper-piper',
            offline: true,
            inputSource: 'voice',
            code: check.code,
            error: check.error,
          };
        }
        try {
          const res = await fetchFn(check.url.toString(), {
            redirect: 'error', signal: AbortSignal.timeout(30_000),
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ audio_base64: audioBase64, mime_type: mimeType }),
          });
          if (!res.ok) {
            return {
              ok: false,
              provider: 'local-whisper-piper',
              offline: true,
              inputSource: 'voice',
              code: 'LOCAL_STT_ERROR',
              error: `Local Whisper returned HTTP ${res.status}`,
            };
          }
          const data = (await res.json()) as { text?: string; transcript?: string };
          return {
            ok: true,
            transcript: String(data.text ?? data.transcript ?? '').trim(),
            provider: 'local-whisper-piper',
            offline: true,
            inputSource: 'voice',
          };
        } catch (err: any) {
          return {
            ok: false,
            provider: 'local-whisper-piper',
            offline: true,
            inputSource: 'voice',
            code: 'LOCAL_STT_UNREACHABLE',
            error: err?.message ?? 'Local Whisper unreachable',
          };
        }
      }

      // cloud-byok
      if (config.optInCloudAudio !== true || !config.cloudApiKey?.trim() || !config.cloudSttUrl?.startsWith('https://')) {
        return {
          ok: false,
          provider: 'cloud-byok',
          offline: false,
          inputSource: 'voice',
          code: 'CLOUD_AUDIO_OPT_IN_REQUIRED',
          error: 'Cloud BYOK audio requires explicit optInCloudAudio=true, HTTPS endpoint, and user API key.',
        };
      }
      const res = await fetchFn(config.cloudSttUrl, {
        redirect: 'error', signal: AbortSignal.timeout(30_000),
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.cloudApiKey}`,
        },
        body: JSON.stringify({ audio_base64: audioBase64, mime_type: mimeType }),
      });
      if (!res.ok) {
        return {
          ok: false,
          provider: 'cloud-byok',
          offline: false,
          inputSource: 'voice',
          code: 'CLOUD_STT_ERROR',
          error: `Cloud STT returned HTTP ${res.status}`,
        };
      }
      const data = (await res.json()) as { text?: string; transcript?: string };
      return {
        ok: true,
        transcript: String(data.text ?? data.transcript ?? '').trim(),
        provider: 'cloud-byok',
        offline: false,
        inputSource: 'voice',
      };
    },

    async synthesize(text: string): Promise<VoiceSynthesisResult> {
      const cleanText = String(text ?? '').trim();
      if (config.provider === 'disabled') {
        return { ok: false, provider: 'disabled', offline: true, code: 'VOICE_UNCONFIGURED', error: 'Voice provider is disabled.' };
      }
      if (config.provider === 'browser-web-speech') {
        return {
          ok: true,
          clientSpeakText: cleanText,
          provider: 'browser-web-speech',
          offline: true,
        };
      }
      if (config.provider === 'local-whisper-piper') {
        if (!config.piperUrl?.trim()) {
          return { ok: false, provider: 'local-whisper-piper', offline: true, code: 'VOICE_UNCONFIGURED', error: 'Local Piper URL is not configured.' };
        }
        const check = validateLocalVoiceEndpoint(config.piperUrl);
        if (!check.ok) {
          return { ok: false, provider: 'local-whisper-piper', offline: true, code: check.code, error: check.error };
        }
        try {
          const res = await fetchFn(check.url.toString(), {
            redirect: 'error', signal: AbortSignal.timeout(30_000),
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: cleanText }),
          });
          if (!res.ok) {
            return { ok: false, provider: 'local-whisper-piper', offline: true, code: 'LOCAL_TTS_ERROR', error: `Local Piper returned HTTP ${res.status}` };
          }
          const data = (await res.json()) as { audio_base64?: string; mime_type?: string };
          return {
            ok: true,
            audioBase64: data.audio_base64 ?? '',
            mimeType: data.mime_type ?? 'audio/wav',
            provider: 'local-whisper-piper',
            offline: true,
          };
        } catch (err: any) {
          return { ok: false, provider: 'local-whisper-piper', offline: true, code: 'LOCAL_TTS_UNREACHABLE', error: err?.message ?? 'Local Piper unreachable' };
        }
      }
      if (config.optInCloudAudio !== true || !config.cloudApiKey?.trim() || !config.cloudTtsUrl?.startsWith('https://')) {
        return { ok: false, provider: 'cloud-byok', offline: false, code: 'CLOUD_AUDIO_OPT_IN_REQUIRED', error: 'Cloud BYOK TTS requires opt-in, HTTPS URL, and API key.' };
      }
      const res = await fetchFn(config.cloudTtsUrl, {
        redirect: 'error', signal: AbortSignal.timeout(30_000),
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.cloudApiKey}`,
        },
        body: JSON.stringify({ text: cleanText }),
      });
      if (!res.ok) {
        return { ok: false, provider: 'cloud-byok', offline: false, code: 'CLOUD_TTS_ERROR', error: `Cloud TTS returned HTTP ${res.status}` };
      }
      const data = (await res.json()) as { audio_base64?: string; mime_type?: string };
      return {
        ok: true,
        audioBase64: data.audio_base64 ?? '',
        mimeType: data.mime_type ?? 'audio/mpeg',
        provider: 'cloud-byok',
        offline: false,
      };
    },
  };
}
