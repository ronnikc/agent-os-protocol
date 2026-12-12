// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
//
// Zero-dependency Node 22 HTTP server for the Concordium Identity Evidence Bridge.
// Runs standalone or as a 1-command overlay with Concordium/concordium-local-stack.

import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  IDENTITY_BRIDGE_VERSION,
  IdentityEvidenceBridge,
  buildConcordiumAgeAndCountryZkpStatements,
  issueSyntheticSdJwtPresentation,
  signPersonaWebhookPayload,
} from './handoff.mjs';

const MAX_BODY_BYTES = 256 * 1024;

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw Object.assign(new Error('Request body exceeds 256 KiB limit'), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('Malformed JSON request body'), { statusCode: 400 });
  }
}

export function createIdentityBridgeServer(options = {}) {
  const genesisHash = options.genesisHash ?? process.env.LOCAL_GENESIS_HASH ?? 'localnet-p10-test-genesis';
  const idpUrl = options.idpUrl ?? process.env.IDENTITY_PROVIDER_URL ?? 'http://identity-provider-service:7011';
  const enableTestFixtures =
    options.enableTestFixtures ??
    (process.env.ENABLE_TEST_FIXTURES !== 'false');

  // Ephemeral test issuer keypair & optional test Persona secret (never persisted).
  const testPidIssuerKeys = crypto.generateKeyPairSync('ed25519');
  const testPidIssuerPublicPem = testPidIssuerKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const testPidIssuerPrivatePem = testPidIssuerKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const personaSecret =
    options.personaWebhookSecret ??
    process.env.PERSONA_WEBHOOK_SECRET ??
    (enableTestFixtures ? `whsec_test_${crypto.randomBytes(16).toString('hex')}` : undefined);

  const bridge = new IdentityEvidenceBridge({
    expectedGenesisHash: genesisHash,
    idpAudience: idpUrl,
    trustedSdJwtIssuers: {
      ...(enableTestFixtures ? { 'https://test-pid-issuer.local': testPidIssuerPublicPem } : {}),
      ...(options.trustedSdJwtIssuers ?? {}),
    },
    personaWebhookSecret: personaSecret,
    allowSyntheticMdlFixtures: enableTestFixtures,
  });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

      if (req.method === 'GET' && url.pathname === '/health') {
        return sendJson(res, 200, {
          status: 'ok',
          service: 'agent-os-concordium-identity-bridge',
          version: IDENTITY_BRIDGE_VERSION,
          mode: enableTestFixtures ? 'local-stack-test-fixture' : 'production-verifier',
          genesisHash,
          idpAudience: idpUrl,
          personaConfigured: Boolean(personaSecret),
        });
      }

      if (req.method === 'GET' && url.pathname === '/.well-known/jwks.json') {
        return sendJson(res, 200, bridge.getJwks());
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/profiles') {
        return sendJson(res, 200, { profiles: bridge.listProfiles() });
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/challenges') {
        const body = await readJsonBody(req);
        const out = bridge.createChallenge(body);
        return sendJson(res, out.ok ? 201 : 400, out);
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/zkp/statements') {
        const body = await readJsonBody(req);
        const statements = buildConcordiumAgeAndCountryZkpStatements({
          minAge: body.minAge,
          allowedCountries: body.allowedCountries,
          excludedCountries: body.excludedCountries,
          attributeForJurisdiction: body.attributeForJurisdiction,
        });
        return sendJson(res, 200, { ok: true, statements });
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/cis4/issue-draft') {
        const body = await readJsonBody(req);
        const out = bridge.verifyForCis4Web3Id(body);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/verify-and-handoff') {
        const body = await readJsonBody(req);
        const out = bridge.verifyAndIssueHandoff(body);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (req.method === 'POST' && (url.pathname === '/api/v1/idp-handoff/consume' || url.pathname === '/api/verify')) {
        const body = await readJsonBody(req);
        const out = bridge.consumeHandoffAssertion(body);
        return sendJson(res, out.ok ? 200 : 400, out);
      }

      if (enableTestFixtures && req.method === 'POST' && url.pathname === '/api/v1/test-fixture/mint-sd-jwt') {
        const body = await readJsonBody(req);
        const sdJwt = issueSyntheticSdJwtPresentation({
          issuerPrivateKeyPem: testPidIssuerPrivatePem,
          claims: body.claims ?? {
            given_name: 'Alice',
            family_name: 'Example',
            birthdate: '1992-04-15',
            nationality: 'DK',
            country_of_residence: 'DK',
          },
          nonce: body.nonce,
          audience: body.audience,
        });
        return sendJson(res, 200, { ok: true, sdJwt, note: 'TEST FIXTURE ONLY' });
      }

      if (enableTestFixtures && req.method === 'POST' && url.pathname === '/api/v1/test-fixture/mint-persona-webhook') {
        const body = await readJsonBody(req);
        const inquiryObj = {
          data: {
            type: 'event',
            id: `evt_test_${crypto.randomBytes(6).toString('hex')}`,
            attributes: {
              name: 'inquiry.approved',
              payload: {
                data: {
                  type: 'inquiry',
                  id: body.inquiryId ?? `inq_test_${crypto.randomBytes(6).toString('hex')}`,
                  attributes: {
                    status: body.status ?? 'approved',
                    'reference-id': body.referenceId ?? '',
                    fields: {
                      'name-first': { value: body.given_name ?? 'Alice' },
                      'name-last': { value: body.family_name ?? 'Example' },
                      birthdate: { value: body.birthdate ?? '1992-04-15' },
                      'address-country-code': { value: body.country_of_residence ?? 'DK' },
                      nationality: { value: body.nationality ?? 'DK' },
                      'id-class': { value: body.id_class ?? 'pp' },
                    },
                  },
                },
              },
            },
          },
        };
        const rawPayload = JSON.stringify(inquiryObj);
        const personaSignature = signPersonaWebhookPayload(rawPayload, personaSecret);
        return sendJson(res, 200, {
          ok: true,
          personaPayload: rawPayload,
          personaSignature,
          note: 'TEST FIXTURE ONLY',
        });
      }

      return sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: 'Route not found.' });
    } catch (err) {
      const code = err && typeof err === 'object' && 'statusCode' in err ? Number(err.statusCode) : 500;
      return sendJson(res, code, {
        ok: false,
        code: code === 413 ? 'PAYLOAD_TOO_LARGE' : code === 400 ? 'INVALID_JSON' : 'INTERNAL_ERROR',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });

  return { server, bridge };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const port = Number(process.env.PORT ?? 7022);
  const { server } = createIdentityBridgeServer();
  server.listen(port, '0.0.0.0', () => {
    console.log(
      `[agent-os-concordium-identity-bridge] v${IDENTITY_BRIDGE_VERSION} listening on :${port}`,
    );
  });
}
