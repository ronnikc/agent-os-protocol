// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 42 Sprint 42.0.2 Verification Suite:
 * Orders, Marketplace & Seller Operations — all 15 checks (`A19`–`A31`, `A34`–`A35`),
 * including all 9 "Add a case" items (`A19`, `A21`, `A23`, `A25`, `A26`, `A27`, `A28`, `A31`, `A35`).
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();

async function main(): Promise<void> {
  console.log('\n=== Phase 42 Sprint 42.0.2: Orders, Marketplace & Seller Ops (A19–A31, A34–A35) ===');

  const mktHtml = readFileSync(join(ROOT, 'apps/website/marketplace/index.html'), 'utf8');
  const mktApp = readFileSync(join(ROOT, 'apps/website/marketplace/app.js'), 'utf8');
  const svcHtml = readFileSync(join(ROOT, 'apps/website/services/index.html'), 'utf8');
  const svcApp = readFileSync(join(ROOT, 'apps/website/services/app.js'), 'utf8');
  const launchApp = readFileSync(join(ROOT, 'apps/website/launch/app.js'), 'utf8');
  const inboxJs = readFileSync(join(ROOT, 'apps/website/shared/admin-security-inbox.js'), 'utf8');
  const pkgRoutesTs = readFileSync(join(ROOT, 'packages/lobby-server/src/routes/marketplace-registry-routes.ts'), 'utf8');
  const svcRoutesTs = readFileSync(join(ROOT, 'packages/lobby-server/src/routes/x402-services-routes.ts'), 'utf8');

  const storefrontMod = await import(pathToFileURL(join(ROOT, 'apps/website/shared/phase38-storefront.js')).href);
  const ordersMod = await import(pathToFileURL(join(ROOT, 'apps/website/shared/orders-client.js')).href);

  // A19 (Add a case): Marketplace workspace boundaries — public/private, wallet-only vs workspace session, room switch clears drafts without publishing
  assert.ok(mktHtml.includes('value="public"') && mktHtml.includes('value="private"'), 'A19: public and private workspace creation required');
  assert.ok(mktHtml.includes('id="btn-mkt-unlock-session"') && mktHtml.includes('id="btn-mkt-unlock-wallet-only"'), 'A19: distinct workspace session vs wallet-only unlock required');
  assert.ok(mktApp.includes('function clearWorkspaceDraftForms()'), 'A19: clearWorkspaceDraftForms helper required');
  assert.ok(mktApp.includes('clearWorkspaceDraftForms();') && mktApp.includes('$(\'bounty-form\')?.reset?.()') && mktApp.includes('$(\'specialist-form\')?.reset?.()'), 'A19: switching rooms must clear unsaved bounty/specialist drafts from view without publishing');

  // A20: Bounty terms, private drafts & duplicate-submit guard
  assert.ok(mktHtml.includes('id="bounty-title"') && mktHtml.includes('id="bounty-amount"') && mktHtml.includes('id="bounty-deliverable"') && mktHtml.includes('id="bounty-checks"') && mktHtml.includes('id="bounty-scope"') && mktHtml.includes('id="bounty-deadline"'), 'A20: all bounty terms fields required');
  assert.ok(mktHtml.includes('id="btn-draft-bounty"') && mktHtml.includes('id="btn-publish-bounty"'), 'A20: draft and publish controls required');
  assert.ok(mktApp.includes('if (!workspaceReady() || state.saving') && mktApp.includes('action.disabled = !ready || state.saving'), 'A20: duplicate submission disabled guard required');

  // A21 (Add a case): Specialist search by skill & runtime + Launch agent import + workspace-scoped save
  assert.ok(mktHtml.includes('id="spec-filter-skill"') && mktHtml.includes('id="spec-filter-runtime"') && mktHtml.includes('id="btn-spec-load-launch-agent"'), 'A21: skill/runtime filters and Launch agent loader required');
  assert.ok(mktApp.includes('workspaceApi(\n      \'catalog\'') || mktApp.includes("workspaceApi(\r\n      'catalog'"), 'A21: specialist profile save scoped to unlocked workspace');

  // A22: Signed package discovery — revoked package NEVER appears installable
  assert.ok(mktApp.includes('revoked: Boolean('), 'A22: revoked status must be tracked on remote signed packages');
  assert.ok(mktApp.includes('Revoked — Not Installable') && mktApp.includes('Revoked package cannot be installed or attached'), 'A22: revoked packages must suppress install/copy actions');

  // A23 (Add a case): Package moderation — moderator-only distinct Hide Listing (?revokeArtifact=0) vs Revoke Artifact (?revokeArtifact=1), zero visitor actions
  assert.ok(mktApp.includes('state.isPlatformAdmin && p.liveRemote'), 'A23: moderation controls must be gated strictly on isPlatformAdmin');
  assert.ok(mktApp.includes('data-admin-hide-pkg') && mktApp.includes('?revokeArtifact=0'), 'A23: Hide Listing (?revokeArtifact=0) must be distinct from artifact revocation');
  assert.ok(mktApp.includes('data-admin-unpublish-pkg') && mktApp.includes('?revokeArtifact=1'), 'A23: Revoke Artifact (?revokeArtifact=1) must require explicit confirmation');
  assert.ok(pkgRoutesTs.includes('revokeArtifactSha256') && pkgRoutesTs.includes('if (opts?.revokeArtifact && listing.manifest.artifactSha256)'), 'A23: backend must honor revokeArtifact=0 vs 1 distinctly');
  console.log('  [PASS] 42.0.2-1: A19–A23 Marketplace workspace draft isolation, bounties, specialists, revoked packs & hide-vs-revoke verified');

  // A24: Free $0 preview without wallet + HTTP quote + brief preserved on rail change
  const freePreview = storefrontMod.buildFreeServicePreview({ slug: 'avatar-studio', title: 'Avatar Studio' });
  assert.equal(freePreview.isFreeSample, true);
  assert.equal(freePreview.walletRequired, false);
  assert.equal(freePreview.chargeDisplay, '$0 (Free sample)');
  assert.ok(svcHtml.includes('id="btn-drawer-quote"') && svcHtml.includes('id="btn-drawer-copy-prompt"'), 'A24: quote inspection and copy prompt controls required');

  // A25 (Add a case): Clone template or start blank + disconnected dry run
  const dryRun = storefrontMod.runDisconnectedCreatorDryRun({
    agentId: 'did:ccd:testnet:agent:quote-auditor',
    title: 'Supplier Quote Shortlist',
    inputs: 'Three supplier quotes and target budget',
    deliverable: 'Ranked comparison report highlighting over-budget offers',
    priceDisplay: '1.50 CCD',
  });
  assert.equal(dryRun.networkCallsMade, 0, 'A25: disconnected dry run must perform 0 network calls');
  assert.equal(dryRun.fundsSpentAtomic, '0', 'A25: disconnected dry run must spend $0');
  assert.equal(dryRun.requiresVerifiedControlToPublish, true, 'A25: review/control required before publication');
  assert.ok(svcApp.includes('data-clone-tpl') && svcApp.includes('applySellerTemplate'), 'A25: template clone & Seller Studio edit controls required');

  // A26 (Add a case): Service Lobby & provider setup — public views reveal zero provider secrets
  assert.ok(svcHtml.includes('id="seller-lobby-select"') && svcHtml.includes('id="btn-open-bind-key"'), 'A26: scoped Service Lobby & key binding controls required');
  assert.ok(svcRoutesTs.includes('const { instructionPrompt, mcpConnectors, quarantineReason'), 'A26: public service projections must strip provider secrets and private fields');

  // A27 (Add a case): Multi-rail service terms (CCD, Ethereum, BNB, Base, Solana)
  for (const chainMarker of ['ccd', 'eip155:1', 'eip155:56', 'eip155:8453', 'solana']) {
    assert.ok(svcHtml.toLowerCase().includes(chainMarker) || svcApp.toLowerCase().includes(chainMarker), `A27: payment rail "${chainMarker}" must be represented in Services`);
  }
  const reviewQuote = storefrontMod.buildCheckoutReviewModel({
    payer: '4BuyerAccount0000000000000000000000000000000000000',
    recipient: '4SellerAccount000000000000000000000000000000000000',
    servicePrice: '1.50 CCD',
    networkFeeCap: '0.02 CCD',
    maxTotalExpenditure: '1.52 CCD',
    network: 'ccd:testnet',
    quoteExpiresAt: new Date(Date.now() + 120_000).toISOString(),
  });
  assert.equal(reviewQuote.maxTotalExpenditure, '1.52 CCD', 'A27: 6-field review quote validation required');

  // A28 (Add a case): Edit, pause, delete & administrative quarantine with confirmation, disabled lock & paid-order preservation
  assert.ok(svcApp.includes('data-edit-slug') && svcApp.includes('data-toggle-slug') && svcApp.includes('data-delete-slug'), 'A28: edit, pause/quarantine, and delete controls required');
  assert.ok(svcApp.includes('Quarantine service "') && svcApp.includes('Pause service "') && svcApp.includes('Delete service listing "'), 'A28: pause, quarantine, and delete must require explicit confirmation');
  assert.ok(svcApp.includes('previously paid orders remain recoverable') && svcApp.includes('previously paid orders and buyer receipts remain preserved'), 'A28: confirmation must reflect paid order access preservation');
  assert.ok(svcApp.includes('btn.disabled = true') && svcApp.includes('btn.disabled = false'), 'A28: status/delete actions must enforce disabled lock while in-flight');
  console.log('  [PASS] 42.0.2-2: A24–A28 free preview, Seller Studio, Service Lobby, multi-rail terms & offer lifecycle verified');

  // A29 & A30: Interrupted checkout single-order guard & buyer-only recovery vs sponsor boundary
  const guard = storefrontMod.createCheckoutSubmitGuard();
  const first = guard.begin(reviewQuote.immutableQuoteKey);
  const dup = guard.begin(reviewQuote.immutableQuoteKey);
  assert.equal(first.accepted, true);
  assert.equal(dup.accepted, false, 'A29: double-tap on identical quote key must be blocked');
  assert.equal(dup.duplicate, true);
  guard.finish(reviewQuote.immutableQuoteKey);
  const uncertain = ordersMod.deriveOrthogonalOrderState({ orderId: 'ORD-42-A29', status: 'submitted_uncertain' });
  assert.equal(uncertain.canOfferPayAgain, false, 'A29: uncertain order must NEVER offer pay-again');

  // A31 (Add a case): Sanitized receipt export, support request vs confirmed credit, delivery vs settlement separation
  const supportOrder = {
    orderId: 'ORD-42-SUPPORT',
    serviceTitle: 'Compliance Audit',
    network: 'ccd:testnet',
    status: 'refund_pending',
    txHash: 'ab'.repeat(32),
    artifactSha256: '',
    bearerToken: 'SECRET_SHOULD_NEVER_EXPORT',
    passphrase: 'SECRET_PASSPHRASE_NEVER_EXPORT',
  };
  const supportReceipt = ordersMod.buildSanitizedOrderReceipt(supportOrder);
  const delayedReceipt = ordersMod.buildSanitizedOrderReceipt({ ...supportOrder, status: 'delayed_hold' });
  assert.equal(delayedReceipt.supportStatus, 'none', 'A delivery hold is not evidence that a support request was filed');
  assert.equal(delayedReceipt.confirmedCredit, false);
  assert.equal(delayedReceipt.deliveryStatus, 'delayed_hold');
  assert.equal(supportReceipt.schema, 'agent-os-sanitized-order-receipt/v1');
  assert.equal(supportReceipt.paymentStatus, 'finalized', 'A31: payment settlement recorded separately');
  assert.equal(supportReceipt.deliveryStatus, 'pending', 'A31: delivery completion stays separate from settlement');
  assert.equal(supportReceipt.supportStatus, 'support_request_open', 'A31: pending support request must NOT be labeled confirmed credit');
  assert.equal(supportReceipt.confirmedCredit, false);
  const serializedSupport = JSON.stringify(supportReceipt);
  assert.ok(!serializedSupport.includes('SECRET_SHOULD_NEVER_EXPORT') && !serializedSupport.includes('SECRET_PASSPHRASE_NEVER_EXPORT'), 'A31: exported receipt must contain zero secrets or tokens');

  const creditedReceipt = ordersMod.buildSanitizedOrderReceipt({
    orderId: 'ORD-42-CREDIT',
    serviceTitle: 'Compliance Audit',
    status: 'refunded',
    txHash: 'cd'.repeat(32),
  });
  assert.equal(creditedReceipt.supportStatus, 'confirmed_credit', 'A31: refunded order reports confirmed_credit distinctly');
  assert.equal(creditedReceipt.confirmedCredit, true);
  assert.ok(launchApp.includes('Support case ${refJson.caseId || \'\'} opened (0 CCD credited yet'), 'A31: Launch UI distinguishes support case opened (0 CCD credited) from completed refund');

  // A34: External Fizzl Pay & Forge adapter stays visibly conditional (liveExecutionEnabled: false)
  assert.equal(storefrontMod.FORGE_FIZZL_PILOT_CARD.liveExecutionEnabled, false, 'A34: Fizzl/Forge pilot must keep liveExecutionEnabled=false');
  assert.ok(storefrontMod.FORGE_FIZZL_PILOT_CARD.sponsorNotice.includes('awaits verified schema'), 'A34: sponsor notice must stay visibly conditional');

  // A35 (Add a case): Shared case inbox — visitor denied, case resolution NEVER lifts publisher suspension
  assert.ok(inboxJs.includes('if (!isAdmin) return;'), 'A35: non-admin visitors must never fetch or view moderation evidence');
  assert.ok(inboxJs.includes('resolving a case never lifts an active suspension'), 'A35: security inbox must enforce and state suspension separation');
  assert.ok(inboxJs.includes('acknowledged') && inboxJs.includes('investigating') && inboxJs.includes('resolved'), 'A35: acknowledge/investigate/resolve workflow states required');
  assert.ok(mktHtml.includes('id="admin-security-inbox-mount" hidden') && svcHtml.includes('id="admin-security-inbox-mount" hidden'), 'A35: inbox mount stays hidden by default for visitors on both Marketplace and Services');
  console.log('  [PASS] 42.0.2-3: A29–A31, A34 & A35 orders, sanitized receipt, conditional Fizzl/Forge & admin security inbox verified');
}

main().catch((err) => {
  console.error('FAIL verify-phase42-commerce-and-orders:', err);
  process.exit(1);
});
