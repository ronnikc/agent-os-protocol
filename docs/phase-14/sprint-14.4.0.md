<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 14.4.0 — Local-First Voice Interface & Physical-Only Signing Guard (`AO-14E`)

## Goal
Add a privacy-first Push-to-Talk & spoken-summary voice experience for briefing agents and reviewing progress hands-free — running 100% offline with local Whisper/Piper (or optional BYOK cloud) while guaranteeing voice can **never** bypass cryptographic Passkey/Wallet signing.

## Deliverables
1. **Pluggable Voice Provider Contract (`packages/adapters/src/voice-provider.ts`):**
   - `VoiceProviderAdapter` supporting:
     - `local-whisper-piper`: loopback-guarded local Whisper STT + Piper TTS (`127.0.0.1` only, zero audio leaves the laptop).
     - `browser-web-speech`: zero-install browser SpeechRecognition / SpeechSynthesis fallback.
     - `cloud-byok`: strictly opt-in user-configured OpenAI / Gemini audio API key (stored in OS Keychain, clear live recording badge).
2. **Panel & Desktop Voice Control Bar (`agent-os-panel/tabs/voice-bar.js`):**
   - Compact Push-to-Talk microphone button, live transcript preview (editable before send), spoken Boss Agent status summaries, and graceful hidden/unconfigured state when no voice engine is enabled.
3. **Fail-Closed `VOICE_CANNOT_SIGN` Security Guard (`agent-os/scripts/panel-routes/`):**
   - Tag all voice-originated requests with `inputSource: 'voice'`.
   - Voice can draft tasks, brief the Boss Agent, query read-only status, or open an approval modal — any call to `/decide`, `/api/wallet/sign/*`, or mint/spend routes carrying `inputSource: 'voice'` fails closed (`403 VOICE_CANNOT_SIGN`) and requires physical click + Passkey/Wallet confirmation.
4. **Verification (`agent-os/scripts/verify-voice-interface.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Proves local Whisper/Piper loopback SSRF guard, transcript-to-task drafting, graceful unconfigured fallback, and fail-closed `403 VOICE_CANNOT_SIGN` enforcement on approval and signing endpoints.
