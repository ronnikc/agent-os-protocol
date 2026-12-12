// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Sprint 28.2.0 Verification Gate (`AO-28C`):
 * Persona KYC Live Sandbox Webhook/Inquiry Endpoints, Zero-PII Retention Guard,
 * Interactive `/demo/persona-concordium/` Partner Showcase & Integration Kit.
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
// @ts-expect-error Pure ESM Node 22 service module
import { createIdentityBridgeServer } from '../../services/concordium-identity-bridge/src/server.mjs';
// @ts-expect-error Pure ESM Node 22 service module
import { signPersonaWebhookPayload } from '../../services/concordium-identity-bridge/src/handoff.mjs';

async function main() {
  console.log('\n=== Sprint 28.2.0 — Persona KYC Sandbox Partnership Demo & Showcase (AO-28C) ===');

  const secret = 'whsec_phase28_persona_sandbox';
  const { server } = createIdentityBridgeServer({
    personaWebhookSecret: secret,
    enableTestFixtures: true,
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Live Persona webhook receiver: valid signature -> zero-PII Stage 1 CIS-4 draft
    const rawWebhook = JSON.stringify({
      data: {
        type: 'event',
        id: 'evt_p28_001',
        attributes: {
          name: 'inquiry.approved',
          payload: {
            data: {
              type: 'inquiry',
              id: 'inq_p28_sandbox_001',
              attributes: {
                status: 'approved',
                fields: {
                  'name-first': { value: 'SecretFirstName' },
                  'name-last': { value: 'SecretLastName' },
                  birthdate: { value: '1990-05-20' },
                  'address-country-code': { value: 'DK' },
                  nationality: { value: 'DK' },
                  'id-class': { value: 'pp' },
                },
              },
            },
          },
        },
      },
    });
    const sig = signPersonaWebhookPayload(rawWebhook, secret);
    const webhookRes = await fetch(`${baseUrl}/api/v1/persona/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Persona-Signature': sig,
        'X-PQ-Key-Sha256': 'a'.repeat(64),
      },
      body: rawWebhook,
    });
    assert.equal(webhookRes.status, 200);
    const webhookJson = (await webhookRes.json()) as Record<string, unknown>;
    assert.equal(webhookJson.ok, true);
    assert.equal(webhookJson.zeroPiiPersisted, true);
    // Verify zero raw PII leaked into response
    const serializedRes = JSON.stringify(webhookJson);
    assert.ok(!serializedRes.includes('SecretFirstName'), 'Raw PII given name must never appear in response');
    assert.ok(!serializedRes.includes('SecretLastName'), 'Raw PII family name must never appear in response');

    // Tampered webhook signature rejected fail-closed
    const badRes = await fetch(`${baseUrl}/api/v1/persona/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Persona-Signature': `t=1797000000,v1=${'0'.repeat(64)}`,
      },
      body: rawWebhook,
    });
    assert.equal(badRes.status, 400);

    // 2. Sandbox inquiry endpoint (deterministic offline mode)
    const inqRes = await fetch(`${baseUrl}/api/v1/persona/sandbox-inquiry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        inquiryId: 'inq_sandbox_demo_001',
        minAge: 18,
        allowedCountries: ['DK', 'DE', 'FR'],
        pqKeySha256: 'b'.repeat(64),
      }),
    });
    assert.equal(inqRes.status, 200);
    const inqJson = (await inqRes.json()) as {
      ok: boolean;
      zeroPiiPersisted: boolean;
      stage1: { permissionlessLiveToday: boolean; zkpStatements: unknown[] };
      stage2: { handoffJwtTyp: string; pqHybridReady: boolean };
    };
    assert.equal(inqJson.ok, true);
    assert.equal(inqJson.zeroPiiPersisted, true);
    assert.equal(inqJson.stage1.permissionlessLiveToday, true);
    assert.ok(inqJson.stage1.zkpStatements.length >= 2);
    assert.equal(inqJson.stage2.handoffJwtTyp, 'ccd-ext-id-handoff+jwt');
    assert.equal(inqJson.stage2.pqHybridReady, true);
    console.log('  [PASS] Persona webhook + sandbox-inquiry endpoints verified with zero-PII enforcement (R28-04)');

    // 3. Partner showcase page & Partner Integration Kit integrity
    const showcasePath = join(process.cwd(), 'apps/website/demo/persona-concordium/index.html');
    const kitPath = join(process.cwd(), 'docs/partners/persona-concordium-idp-kit.md');
    assert.equal(existsSync(showcasePath), true, 'Missing /demo/persona-concordium/index.html');
    assert.equal(existsSync(kitPath), true, 'Missing docs/partners/persona-concordium-idp-kit.md');
    const html = readFileSync(showcasePath, 'utf8');
    assert.ok(html.includes('crypto.subtle'), 'Partner showcase must use pure WebCrypto');
    assert.ok(!html.includes('cdn.jsdelivr.net') && !html.includes('unpkg.com'), 'Zero external CDNs allowed');
    assert.ok(html.includes('ccd-ext-id-handoff+jwt') && html.includes('CIS-4'));
    const kit = readFileSync(kitPath, 'utf8');
    assert.ok(kit.includes('ONCHAIN_PII_REJECTED') && kit.includes('Stage 2'));
    console.log('  [PASS] Zero-CDN /demo/persona-concordium/ showcase & Partner Integration Kit verified');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

main().catch((err) => {
  console.error('[verify-persona-sandbox-demo] FAILED:', err);
  process.exit(1);
});
