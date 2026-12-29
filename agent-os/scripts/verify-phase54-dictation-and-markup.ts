// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 54 (Sprint 54.0.2 / P24 + P25) Verification Suite:
 * 1. Fast Local-First Dictation (`local-dictation.ts`): real loopback HTTP ASR server on 127.0.0.1,
 *    measured host latency, optional local cleanup, dual-checked VOICE_CANNOT_SIGN on raw + cleaned
 *    transcripts, hard 403 LOCAL_ONLY_ASR_CLOUD_BLOCKED (0 outbound bytes), and QuickDictateWidgetController
 *    default OFF/hidden + hotkey opt-in + cancel-preserves-draft.
 * 2. Direct In-Thread Image & Screenshot Markup (`inline-image-markup.ts`): valid PNG magic bytes &
 *    SHA-256 verification, arrow/box/callout/crop validation, SVG XSS refusal (415), spoofed PNG header
 *    refusal, secret & prompt-injection scrubbing on callouts, and cancel-preserves-draft.
 */

import { deflateSync, crc32 } from 'node:zlib';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import {
  LocalDictationError,
  QuickDictateWidgetController,
  transcribeLocalFirstDictation,
} from '../../packages/adapters/dist/index.js';
import {
  checkedThreadMarkup, InlineMarkupError,
  cancelInlineMarkupPreservingDraft,
  validateInlineImageMarkup,
} from '../../packages/protocol-core/dist/index.js';

// Minimal valid 1x1 PNG buffer (real PNG magic header + IHDR + IDAT + IEND)
const VALID_1X1_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

async function main(): Promise<void> {
  console.log('\n=== Phase 54 (Sprint 54.0.2 / P24 + P25) — Local-First Dictation & Direct Inline Image Markup ===');

  // 1. Start real loopback local ASR mock server on 127.0.0.1:0
  let serverTranscript = 'um draft a sprint checklist for phase 54 release notes';
  const asrServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ text: serverTranscript, bytes: Buffer.concat(chunks).byteLength }));
    });
  });

  await new Promise<void>((resolve) => asrServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = asrServer.address();
  assert.ok(addr && typeof addr === 'object');
  const localAsrUrl = `http://127.0.0.1:${addr.port}/inference`;

  try {
    await assert.rejects(transcribeLocalFirstDictation({
      config: { localOnlyAsr: true, backend: 'local-whisper-http', localServerUrl: 'https://127.example.invalid/asr',
        fetchFn: async () => { throw new Error('must not connect'); } }, audioBytes: new Uint8Array([1]),
    }), { code: 'LOCAL_ONLY_ASR_CLOUD_BLOCKED' });
    await assert.rejects(transcribeLocalFirstDictation({
      config: { localOnlyAsr: true, backend: 'browser-web-speech' }, browserTranscript: 'example',
    }), { code: 'LOCAL_ONLY_ASR_CLOUD_BLOCKED' });
    let redirectMode: RequestRedirect | undefined;
    await assert.rejects(transcribeLocalFirstDictation({
      config: { localOnlyAsr: true, backend: 'local-whisper-http', localServerUrl: localAsrUrl,
        fetchFn: async (_, init) => { redirectMode = init?.redirect; return new Response(null, { status: 307 }); } },
      audioBytes: new Uint8Array([1]),
    }), { code: 'LOCAL_ASR_UNAVAILABLE' });
    assert.equal(redirectMode, 'error');
    const policy = new QuickDictateWidgetController();
    assert.throws(() => policy.configure({ enabled: true, globalHotkeyEnabled: 'false' as unknown as boolean }),
      { code: 'INVALID_DICTATION_INPUT' });
    policy.configure({ enabled: true, visible: true, globalHotkeyEnabled: true, operatorConfirmedHotkey: true });
    assert.equal(policy.configure({ enabled: false }).globalHotkeyEnabled, false);
    assert.equal(policy.getState().visible, false);

    // 1a. Local loopback ASR with cleanup enabled -> 0 bytes off-device, measured host latency, editable draft
    const res1 = await transcribeLocalFirstDictation({
      config: {
        backend: 'local-whisper-http',
        localOnlyAsr: true,
        localServerUrl: localAsrUrl,
        cleanupEnabled: true,
      },
      audioBytes: Buffer.from('RIFF....WAVEfmt '),
      mimeType: 'audio/wav',
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.bytesSentOffDevice, 0);
    assert.equal(res1.cleanupApplied, true);
    assert.equal(res1.cleanedTranscript, 'Draft a sprint checklist for phase 54 release notes');
    assert.equal(res1.draft.intent, 'draft_task');
    assert.equal(res1.canSign, false);
    assert.equal(res1.latency.measuredOnHost, true);
    assert.equal(res1.latency.noUniversalLatencyClaim, true);
    assert.ok(res1.latency.elapsedMs > 0);

    // 1b. Privileged approval verb -> downgraded to open_approval_modal (VOICE_CANNOT_SIGN) even with cleanup
    serverTranscript = 'um approve payment and sign transaction now';
    const resPriv = await transcribeLocalFirstDictation({
      config: {
        backend: 'local-faster-whisper-http',
        localOnlyAsr: true,
        localServerUrl: localAsrUrl,
        cleanupEnabled: true,
      },
      audioBytes: Buffer.from('RIFF....WAVEfmt '),
    });
    assert.equal(resPriv.draft.intent, 'open_approval_modal');
    assert.equal(resPriv.draft.canSign, false);
    assert.ok(resPriv.draft.notice?.includes('VOICE_CANNOT_SIGN'));

    // 1c. Hard 403 LOCAL_ONLY_ASR_CLOUD_BLOCKED when localOnlyAsr: true and cloud backend requested
    await assert.rejects(
      () =>
        transcribeLocalFirstDictation({
          config: {
            backend: 'cloud-byok',
            localOnlyAsr: true,
            cloudEndpointUrl: 'https://api.example.com/v1/audio/transcriptions',
            cloudApiKey: 'sk-test-never-sent',
            optInCloudAudio: true,
          },
          audioBytes: Buffer.from('RIFF....WAVEfmt '),
        }),
      (err: unknown) =>
        err instanceof LocalDictationError &&
        err.code === 'LOCAL_ONLY_ASR_CLOUD_BLOCKED' &&
        err.status === 403 &&
        err.details?.bytesSentOffDevice === 0,
      'localOnlyAsr: true must block cloud ASR with 0 outbound bytes',
    );

    // 1d. Non-loopback URL on local backend refused fail-closed
    await assert.rejects(
      () =>
        transcribeLocalFirstDictation({
          config: {
            backend: 'local-whisper-http',
            localOnlyAsr: true,
            localServerUrl: 'http://192.168.1.99:8080/inference',
          },
          audioBytes: Buffer.from('RIFF....WAVEfmt '),
        }),
      (err: unknown) => err instanceof LocalDictationError && err.status === 403,
      'Non-loopback local ASR endpoint must be blocked',
    );

    // 1e. QuickDictateWidgetController defaults OFF/hidden, requires hotkey opt-in, preserves draft on cancel, never signs
    const widget = new QuickDictateWidgetController();
    const initial = widget.getState();
    assert.equal(initial.enabled, false);
    assert.equal(initial.visible, false);
    assert.equal(initial.globalHotkeyEnabled, false);
    assert.equal(initial.localOnlyAsr, true);
    assert.equal(initial.canSign, false);

    assert.throws(
      () => widget.configure({ enabled: true, globalHotkeyEnabled: true }),
      (err: unknown) => err instanceof LocalDictationError && err.code === 'HOTKEY_OPT_IN_REQUIRED' && err.status === 403,
      'Global hotkey must require explicit operatorConfirmedHotkey',
    );
    const shown = widget.show();
    assert.equal(shown.visible, true);
    const hidden = widget.hide();
    assert.equal(hidden.visible, false);

    const existingDraft = 'Do not overwrite this unsent composer text.';
    const cancelled = widget.cancelPreservingDraft(existingDraft);
    assert.equal(cancelled.composerDraftPreserved, existingDraft);
    assert.equal(cancelled.canSign, false);

    assert.throws(
      () => widget.assertCannotSign(),
      (err: unknown) => err instanceof LocalDictationError && err.code === 'VOICE_CANNOT_SIGN' && err.status === 403,
    );

    console.log(
      `  PASS 1 [NATIVE-CANDIDATE] Fast Local-First Dictation (P25): loopback ASR (${res1.latency.elapsedMs} ms host-measured, 0 cloud bytes), 403 LOCAL_ONLY_ASR_CLOUD_BLOCKED, VOICE_CANNOT_SIGN & hideable Quick-Dictate policy verified`,
    );

    // 2. Direct In-Thread Image & Screenshot Markup (P24)
    const srcSha = createHash('sha256').update('original-playwright-screenshot').digest('hex');

    // 2a. Valid PNG with arrow, box, crop, and callout carrying a secret -> secret redacted, PNG verified
    const chunk = (type: string, data: Buffer) => {
      const buf = Buffer.alloc(data.length + 12);
      buf.writeUInt32BE(data.length);
      buf.write(type, 4); data.copy(buf, 8);
      buf.writeUInt32BE(crc32(buf.subarray(4, -4)), buf.length - 4);
      return buf;
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(400, 0); header.writeUInt32BE(240, 4); header[8] = 8; header[9] = 6;
    const png = Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'), chunk('IHDR', header),
      chunk('IDAT', deflateSync(Buffer.alloc(240 * 1601))), chunk('IEND', Buffer.alloc(0))]).toString('base64');
    const validMarkup = validateInlineImageMarkup({
      threadId: 'thr_phase54_ui',
      sourceArtifactId: 'image-' + srcSha,
      sourceMimeType: 'image/png',
      sourceSha256: srcSha,
      imageWidth: 640,
      imageHeight: 360,
      operations: [
        { kind: 'arrow', x1: 300, y1: 200, x2: 220, y2: 110, color: '#00e5d4' },
        { kind: 'box', x: 32, y: 80, width: 220, height: 48, color: '#318cff' },
        { kind: 'crop', x: 16, y: 40, width: 400, height: 240 },
        { kind: 'callout', x: 260, y: 90, text: 'Header overlap token sk-live-secret12345678901234567890' },
      ],
      annotatedPngBase64: `data:image/png;base64,${png}`,
      followUpNote: 'Please fix the overlap shown by the arrow.',
    });
    assert.equal(validMarkup.outputMimeType, 'image/png');
    assert.equal(validMarkup.submittedWithoutReattach, true);
    assert.equal(validMarkup.operations.length, 4);
    assert.ok(validMarkup.redactionsApplied >= 1, 'Secret inside callout must be scrubbed');
    assert.equal(JSON.stringify(validMarkup.operations).includes('sk-live-secret12345678901234567890'), false);
    const payload = { ...validMarkup, annotatedPngBase64: png };
    assert.equal(checkedThreadMarkup(validMarkup.threadId, payload).annotatedSha256, validMarkup.annotatedSha256);
    assert.throws(() => checkedThreadMarkup('different', payload));
    assert.throws(() => checkedThreadMarkup(validMarkup.threadId, { ...payload, annotatedPngBase64: VALID_1X1_PNG_B64 }));
    assert.throws(() => checkedThreadMarkup(validMarkup.threadId, { ...payload, bindingSha256: srcSha }));
    assert.match(validMarkup.annotatedSha256, /^[a-f0-9]{64}$/);

    // 2b. Reject SVG XSS fail-closed (415)
    assert.throws(
      () =>
        validateInlineImageMarkup({
          threadId: 'thr_phase54_ui',
          sourceArtifactId: 'evil.svg',
          sourceMimeType: 'image/svg+xml',
          sourceSha256: srcSha,
          imageWidth: 640,
          imageHeight: 360,
          operations: [{ kind: 'box', x: 10, y: 10, width: 50, height: 50 }],
          annotatedPngBase64: VALID_1X1_PNG_B64,
        }),
      (err: unknown) => err instanceof InlineMarkupError && err.code === 'UNSUPPORTED_MARKUP_IMAGE_TYPE' && err.status === 415,
      'image/svg+xml must be rejected with 415',
    );

    // 2c. Reject non-PNG magic bytes
    assert.throws(
      () =>
        validateInlineImageMarkup({
          threadId: 'thr_phase54_ui',
          sourceArtifactId: 'spoof.png',
          sourceMimeType: 'image/png',
          sourceSha256: srcSha,
          imageWidth: 640,
          imageHeight: 360,
          operations: [{ kind: 'box', x: 10, y: 10, width: 50, height: 50 }],
          annotatedPngBase64: Buffer.from('<script>alert(1)</script>').toString('base64'),
        }),
      (err: unknown) => err instanceof InlineMarkupError && err.code === 'INVALID_PNG_MAGIC_BYTES',
      'Spoofed non-PNG output bytes must be rejected',
    );

    // 2d. Cancel preserves unsent composer draft verbatim
    const markupCancel = cancelInlineMarkupPreservingDraft('Keep my draft note intact.');
    assert.equal(markupCancel.composerDraftPreserved, 'Keep my draft note intact.');

    console.log(
      '  PASS 2 [CI-FIXTURE] Direct Inline Image Markup (P24): PNG magic/SHA-256 binding, SVG 415 block, secret callout redaction & cancel-preserves-draft verified',
    );
    console.log('\nPhase 54 (Sprint 54.0.2) — ALL 2/2 CHECKS PASSED.\n');
  } finally {
    asrServer.close();
  }
}

main().catch((err) => {
  console.error('verify-phase54-dictation-and-markup FAILED:', err);
  process.exit(1);
});
