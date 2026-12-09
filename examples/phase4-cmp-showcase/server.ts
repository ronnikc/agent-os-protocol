#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital
//
// Phase 4 Interactive Browser Sandbox Server (`npm run demo-phase4`).
// Serves an interactive browser UI backed by real @agent-os/identity-derived,
// @agent-os/consent-negotiation, and @agent-os-protocol/concordium-commerce engines.

import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AccountAddress } from '@concordium/web-sdk';
import {
  DerivedPasskeyRegistry,
  PresentationSessionManager,
  createEudiPidAdapter,
  createTestWebAuthnResponse,
  issueTestSdJwtVc,
  type DerivedPasskeyAttestation,
} from '@agent-os/identity-derived';
import {
  ConsentNegotiationSessionStore,
  buildValidFirstPartyManifestInput,
  buildValidPreferenceProfile,
  createBilateralReceipt,
  createSignedDisclosureManifest,
  evaluateConsentNegotiation,
  verifyBilateralReceipt,
  type BilateralAgreementReceipt,
  type DisclosureManifest,
  type NegotiationEvaluationResult,
  type PrivacyRegime,
  type RevocationSignal,
} from '@agent-os/consent-negotiation';
import {
  buildSpendStatement,
  hashPaymentReceipt,
  validatePaymentReceipt,
  type AgentSpendStatement,
  type PaymentReceipt,
} from '@agent-os-protocol/concordium-commerce';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PUBLISHER_ORIGIN = 'https://news.example';
const PRINCIPAL_ID = 'did:ccd:testnet:user-alice';
const AGENT_DID = 'did:ccd:testnet:agent-alice-1';
const TESTNET_CAIP2 = 'ccd:4221332d34e1694168c2a0c0b3fd0f27' as const;

export interface SandboxServerHandle {
  server: http.Server;
  url: string;
  port: number;
  close: () => Promise<void>;
}

interface SandboxState {
  undeclaredVendorInjected: boolean;
  manifest: DisclosureManifest;
  lastEvaluation: NegotiationEvaluationResult | null;
  activeReceipt: BilateralAgreementReceipt | null;
  passkeyAttestation: DerivedPasskeyAttestation | null;
  lastPayment: { receipt: PaymentReceipt; memoHash: string; statement: AgentSpendStatement } | null;
  revocations: RevocationSignal[];
  eventLog: Array<{ timestamp: string; event: string; detail: string }>;
}

function buildManifest(injectVendor: boolean): DisclosureManifest {
  const input = buildValidFirstPartyManifestInput();
  if (injectVendor) {
    input.policyVersion = '2026-12-v2-adtech';
    input.purposes[1].namedRecipients = [
      { id: 'thirdparty-ad-1', name: 'External AdNetwork Ltd', role: 'third-party-recipient', country: 'US' },
    ];
    input.purposes.push({
      id: 'data-sale-sharing',
      legalBasis: 'opt-out-permitted',
      description: 'Audience segment sharing with commercial ad networks across websites.',
      dataCollected: ['hashed-session-id'],
      terminalStorageItems: [{ name: '_sale', kind: 'cookie', durationSeconds: 86400, strictlyNecessary: false }],
      namedRecipients: [{ id: 'adx-1', name: 'AdExchange Corp', role: 'third-party-recipient', country: 'US' }],
      retentionDays: 60,
      involvesSaleOrSharing: true,
      involvesCrossSiteTracking: true,
    });
  }
  return createSignedDisclosureManifest(input);
}

function sendJson(res: http.ServerResponse, statusCode: number, body: unknown) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

export async function startPhase4SandboxServer(options: { port?: number } = {}): Promise<SandboxServerHandle> {
  const userKeys = crypto.generateKeyPairSync('ed25519');
  const siteKeys = crypto.generateKeyPairSync('ed25519');
  const issuerKeys = crypto.generateKeyPairSync('ed25519');
  const issuerJwk = issuerKeys.publicKey.export({ format: 'jwk' }) as crypto.JsonWebKey;
  const htmlContent = await readFile(join(__dirname, 'index.html'), 'utf8');

  let store: ConsentNegotiationSessionStore;
  let state: SandboxState;

  const logEvent = (event: string, detail: string) => {
    state.eventLog.unshift({ timestamp: new Date().toISOString(), event, detail });
    if (state.eventLog.length > 30) state.eventLog.pop();
  };

  const resetState = () => {
    state = {
      undeclaredVendorInjected: false,
      manifest: buildManifest(false),
      lastEvaluation: null,
      activeReceipt: null,
      passkeyAttestation: null,
      lastPayment: null,
      revocations: [],
      eventLog: [],
    };
    store = new ConsentNegotiationSessionStore({
      outbox: {
        dispatch(sig) {
          state.revocations.unshift(sig);
          logEvent('REVOCATION_OUTBOX', `Dispatched ${sig.revocationId.slice(0, 8)} (${sig.reason})`);
        },
      },
    });
    logEvent('BOOT', 'Sandbox reset (fail-closed tracking gate active; Website ID parked pending Concordium spec)');
  };

  resetState();

  const snapshotState = () => {
    const analyticsAllowed = store.isPurposeAllowed({
      principalId: PRINCIPAL_ID,
      controllerOrigin: PUBLISHER_ORIGIN,
      purpose: 'first-party-analytics',
      currentDisclosureHash: state.manifest.disclosureHash,
    });
    const personalizationAllowed = store.isPurposeAllowed({
      principalId: PRINCIPAL_ID,
      controllerOrigin: PUBLISHER_ORIGIN,
      purpose: 'personalization',
      currentDisclosureHash: state.manifest.disclosureHash,
    });
    const activeInterests = store.getActiveCoarseInterests({
      principalId: PRINCIPAL_ID,
      controllerOrigin: PUBLISHER_ORIGIN,
      currentDisclosureHash: state.manifest.disclosureHash,
    });

    return {
      undeclaredVendorInjected: state.undeclaredVendorInjected,
      manifest: state.manifest,
      trackingGate: {
        strictlyNecessary: true,
        firstPartyAnalyticsAllowed: analyticsAllowed,
        personalizationAllowed,
        activeCoarseInterests: activeInterests,
      },
      lastEvaluation: state.lastEvaluation,
      activeReceipt: state.activeReceipt,
      receiptVerified: state.activeReceipt ? verifyBilateralReceipt(state.activeReceipt).valid : null,
      passkeyAttestation: state.passkeyAttestation,
      lastPayment: state.lastPayment,
      revocations: state.revocations,
      eventLog: state.eventLog,
    };
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(htmlContent);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/.well-known/aesirx-disclosure-manifest.json') {
        return sendJson(res, 200, state.manifest);
      }

      if (req.method === 'GET' && url.pathname === '/api/state') {
        return sendJson(res, 200, snapshotState());
      }

      if (req.method === 'POST' && url.pathname === '/api/reset') {
        resetState();
        return sendJson(res, 200, snapshotState());
      }

      if (req.method === 'POST' && url.pathname === '/api/toggle-ad-vendor') {
        state.undeclaredVendorInjected = !state.undeclaredVendorInjected;
        state.manifest = buildManifest(state.undeclaredVendorInjected);
        logEvent(
          state.undeclaredVendorInjected ? 'VENDOR_INJECTED' : 'VENDOR_REMOVED',
          `Manifest rotated to ${state.manifest.policyVersion} (hash=${state.manifest.disclosureHash.slice(0, 14)}...)`
        );
        return sendJson(res, 200, snapshotState());
      }

      if (req.method === 'POST' && url.pathname === '/api/verify-eudi-passkey') {
        const holderEc = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
        const holderEcJwk = holderEc.publicKey.export({ format: 'jwk' }) as crypto.JsonWebKey;
        const sessions = new PresentationSessionManager({
          adapters: [
            createEudiPidAdapter({
              trustedIssuers: [
                {
                  issuerId: 'https://pid-issuer.eu.example',
                  country: 'DK',
                  publicKeys: [issuerJwk],
                  allowedVcts: ['urn:eudi:pid:1'],
                },
              ],
              environment: 'sandbox',
            }),
          ],
        });
        const presReq = sessions.createRequest({
          walletId: 'eudi-pid',
          tenant: 'news-example',
          origin: PUBLISHER_ORIGIN,
          purpose: 'derived_passkey_enrollment',
          policyVersion: state.manifest.policyVersion,
          requestedPredicates: ['pid_verified', 'age_over_18', 'eu_resident'],
        });
        const sdJwt = issueTestSdJwtVc({
          issuerId: 'https://pid-issuer.eu.example',
          vct: 'urn:eudi:pid:1',
          issuerPrivateKey: issuerKeys.privateKey,
          issuerAlg: 'EdDSA',
          disclosableClaims: { age_over_18: true, resident_country: 'DK', given_name: 'Alice' },
          disclosedKeys: ['age_over_18', 'resident_country'],
          holderPublicJwk: holderEcJwk,
          holderPrivateKey: holderEc.privateKey,
          holderAlg: 'ES256',
          nonce: presReq.nonce,
          audience: PUBLISHER_ORIGIN,
        });
        const verdict = await sessions.submitPresentation({
          sessionId: presReq.sessionId,
          origin: PUBLISHER_ORIGIN,
          tenant: 'news-example',
          presentation: sdJwt,
        });
        const passkeys = new DerivedPasskeyRegistry({ attestationSecret: 'sandbox-demo-secret' });
        const enrollCh = passkeys.beginEnrollment({
          originVerdict: verdict,
          tenant: 'news-example',
          origin: PUBLISHER_ORIGIN,
          rpId: 'news.example',
          deviceLabel: 'Sandbox Passkey',
        });
        const pkKeys = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
        const pkJwk = pkKeys.publicKey.export({ format: 'jwk' }) as crypto.JsonWebKey;
        const webAuthn = createTestWebAuthnResponse({
          type: 'webauthn.create',
          challenge: enrollCh.challenge,
          origin: PUBLISHER_ORIGIN,
          rpId: 'news.example',
          credentialId: `pk-${crypto.randomBytes(6).toString('hex')}`,
          privateKey: pkKeys.privateKey,
          alg: 'ES256',
          signCount: 1,
        });
        const enrolled = passkeys.completeEnrollment({
          ...webAuthn,
          challengeId: enrollCh.challengeId,
          origin: PUBLISHER_ORIGIN,
          tenant: 'news-example',
          publicKeyJwk: pkJwk,
          alg: 'ES256',
          prfSupported: true,
        });
        state.passkeyAttestation = enrolled.attestation;
        logEvent(
          'EUDI_DERIVED_PASSKEY',
          `Verified EUDI PID (DK) -> Derived Passkey (trustQuality=${enrolled.record.trustQuality})`
        );
        return sendJson(res, 200, snapshotState());
      }

      if (req.method === 'POST' && url.pathname === '/api/negotiate') {
        const body = await readBody(req);
        const regime: PrivacyRegime = body.regime === 'us-opt-out' ? 'us-opt-out' : 'eu-opt-in';
        const secGpcHeader = req.headers['sec-gpc'] === '1' || Boolean(body.gpc);
        const defaultAction = body.defaultAction === 'reject-all' ? 'reject-all' : 'negotiate-within-bounds';
        const profile = {
          ...buildValidPreferenceProfile(),
          defaultRegime: regime,
          defaultAction: defaultAction as 'reject-all' | 'negotiate-within-bounds',
          gpc: { secGpcHeader, navigatorGpc: secGpcHeader, agentAssertedGpc: secGpcHeader },
          usOptOut: {
            doNotSellOrShare: secGpcHeader || Boolean(body.doNotSellOrShare),
            limitSensitivePersonalInfo: secGpcHeader || Boolean(body.doNotSellOrShare),
            optOutTargetedAdvertising: secGpcHeader || Boolean(body.doNotSellOrShare),
            optOutProfiling: secGpcHeader || Boolean(body.doNotSellOrShare),
          },
        };

        const evalRes = evaluateConsentNegotiation({
          manifest: state.manifest,
          profile,
          regime,
        });
        state.lastEvaluation = evalRes;

        if (!evalRes.requiresHumanApproval) {
          const receipt = createBilateralReceipt({
            evaluation: evalRes,
            manifest: state.manifest,
            principalId: PRINCIPAL_ID,
            agentDid: AGENT_DID,
            actorType: 'delegated-agent',
            userOrAgentKeyPair: userKeys,
            siteCmpKeyPair: siteKeys,
          });
          store.recordAgreement(receipt);
          state.activeReceipt = receipt;
          logEvent(
            'NEGOTIATION_RECORDED',
            `Outcome=${evalRes.outcome} (IEEE7012=${evalRes.matchedIeee7012Term ?? 'none'}, GPC=${evalRes.gpcActive})`
          );
        } else {
          logEvent(
            'ESCALATED_TO_HUMAN',
            `Fail-closed escalation (${evalRes.escalations.map((e) => e.code).join(', ')})`
          );
        }
        return sendJson(res, 200, snapshotState());
      }

      if (req.method === 'POST' && url.pathname === '/api/pay-x402') {
        const payToAddr = AccountAddress.fromBuffer(Buffer.alloc(32, 7)).address;
        const payerAddr = AccountAddress.fromBuffer(Buffer.alloc(32, 9)).address;
        const paymentReceipt: PaymentReceipt = {
          version: 1,
          resource: 'https://news.example/articles/agentic-privacy-2026',
          payTo: payToAddr,
          asset: 'EUDemo',
          amount: '250000',
          network: TESTNET_CAIP2,
          taskId: `article-${crypto.randomBytes(4).toString('hex')}`,
          issuedAt: new Date().toISOString(),
          nonce: crypto.randomBytes(12).toString('hex'),
        };
        validatePaymentReceipt(paymentReceipt);
        const memoHash = hashPaymentReceipt(paymentReceipt);
        const statement = await buildSpendStatement(payerAddr, [
          {
            timestamp: paymentReceipt.issuedAt,
            txHash: crypto.randomBytes(32).toString('hex'),
            network: TESTNET_CAIP2,
            asset: 'EUDemo',
            amount: '250000',
            payer: payerAddr,
            payTo: payToAddr,
            memoHex: memoHash,
          },
        ]);
        state.lastPayment = { receipt: paymentReceipt, memoHash, statement };
        logEvent(
          'X402_PLT_SETTLED',
          `Paid 0.25 EUDemo (memo=${memoHash.slice(0, 12)}...); privacy consent state unchanged`
        );
        return sendJson(res, 200, snapshotState());
      }

      if (req.method === 'POST' && url.pathname === '/api/withdraw') {
        if (!state.activeReceipt) {
          return sendJson(res, 400, { ok: false, error: 'No active agreement to withdraw' });
        }
        await store.withdrawAgreement({
          receiptId: state.activeReceipt.payload.receiptId,
          principalId: PRINCIPAL_ID,
          actorType: 'human',
          reason: 'human-clicked-withdraw-in-sandbox',
        });
        logEvent('HUMAN_WITHDRAWAL', `Withdrew receipt ${state.activeReceipt.payload.receiptId.slice(0, 8)}`);
        return sendJson(res, 200, snapshotState());
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      return sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(options.port ?? 4140, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : options.port ?? 4140;
  const url = `http://127.0.0.1:${actualPort}`;

  return {
    server,
    url,
    port: actualPort,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 4140);
  startPhase4SandboxServer({ port }).then((handle) => {
    console.log(`Phase 4 Interactive Browser Sandbox running at ${handle.url}`);
    console.log('Press Ctrl+C to stop.');
  });
}
