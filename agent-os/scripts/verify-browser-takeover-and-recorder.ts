// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * AO-31A Verification Gate — Live "Watch & Take Over" Browser Viewport
 * & "Teach a Skill" Recorder (`@agent-os/browser-tools`).
 */

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  BROWSER_HUMAN_TAKEOVER_ACTIVE_CODE,
  BROWSER_TAKEOVER_ORIGIN_BLOCKED_CODE,
  BROWSER_TAKEOVER_RECEIPT_REQUIRED_CODE,
  BrowserTakeoverSession,
  RECORDER_SKILL_SAFETY_LINT_FAILED_CODE,
} from '@agent-os/browser-tools';

async function main() {
  console.log('\n=== AO-31A: Watch & Take Over Browser Viewport + Teach-a-Skill Recorder Gate ===');

  const events: string[] = [];
  const session = new BrowserTakeoverSession({
    sessionId: 'takeover-31a',
    allowedOrigins: ['https://app.example.com'],
  });
  session.onEvent((e) => events.push(e.type));

  // 1. Live viewport frame streaming + SSRF/origin block
  const badFrame = session.pushViewportFrame({
    url: 'http://169.254.169.254/latest/meta-data',
    title: 'Metadata',
    imageBase64: 'iVBORw0KGgo=',
  });
  assert.equal(badFrame.ok, false);
  assert.equal(badFrame.code, BROWSER_TAKEOVER_ORIGIN_BLOCKED_CODE);

  const okFrame = session.pushViewportFrame({
    url: 'https://app.example.com/dashboard',
    title: 'Dashboard',
    imageBase64: 'iVBORw0KGgo=',
  });
  assert.equal(okFrame.ok, true);
  assert.equal(okFrame.frame.maskedPasswordFields, true);

  // 2. Human Take Over pauses autonomous agent actions fail-closed
  session.requestHumanTakeover('did:ccd:mainnet:operator-1', 'Sign in with 2FA');
  const blockedDuringTakeover = session.assertAgentActionAllowed({
    url: 'https://app.example.com/dashboard',
    mutating: false,
  });
  assert.equal(blockedDuringTakeover.allowed, false);
  assert.equal(blockedDuringTakeover.code, BROWSER_HUMAN_TAKEOVER_ACTIVE_CODE);

  // 3. Record human demonstration steps with automatic password/secret redaction
  const s1 = session.recordStep({
    actor: 'human',
    action: 'navigate',
    url: 'https://app.example.com/invoices',
  });
  assert.equal(s1.ok, true);
  const s2 = session.recordStep({
    actor: 'human',
    action: 'type',
    url: 'https://app.example.com/invoices',
    selector: 'input[name="account_password"]',
    value: 'SuperSecretPassword123!',
  });
  assert.equal(s2.ok, true);
  assert.equal(s2.step.secretRedacted, true);
  assert.equal(s2.step.value, '[REDACTED_INPUT]');

  const s3 = session.recordStep({
    actor: 'human',
    action: 'type',
    url: 'https://app.example.com/invoices',
    selector: '#memo',
    value: 'sk-proj-secret12345678901234567890',
  });
  assert.equal(s3.ok, true);
  assert.equal(s3.step.secretRedacted, true);
  assert.equal(s3.step.value, '[REDACTED_SECRET]');

  // 4. Hand back to agent -> read-only allowed, mutating blocked without DecisionReceipt
  session.handBackToAgent('did:ccd:mainnet:operator-1');
  assert.equal(
    session.assertAgentActionAllowed({ url: 'https://app.example.com/invoices', mutating: false }).allowed,
    true,
  );
  const mutBlocked = session.assertAgentActionAllowed({
    url: 'https://app.example.com/invoices',
    mutating: true,
  });
  assert.equal(mutBlocked.allowed, false);
  assert.equal(mutBlocked.code, BROWSER_TAKEOVER_RECEIPT_REQUIRED_CODE);
  assert.equal(
    session.assertAgentActionAllowed({
      url: 'https://app.example.com/invoices',
      mutating: true,
      verifiedReceiptDigest: 'a'.repeat(64),
    }).allowed,
    true,
  );

  // 5. Compile recorded steps into a safety-linted Skill Studio SKILL.md candidate
  const compiled = session.compileRecordedSkill({
    title: 'Export Monthly Invoices',
    whenToUse: 'Automate monthly invoice export from app.example.com after operator login.',
  });
  assert.equal(compiled.ok, true);
  assert.equal(compiled.candidate.stepCount, 3);
  assert.equal(compiled.candidate.redactedStepsCount, 2);
  assert.ok(!compiled.candidate.markdown.includes('SuperSecretPassword123!'));
  assert.ok(!compiled.candidate.markdown.includes('sk-proj-secret12345678901234567890'));
  assert.equal(compiled.candidate.safetyLintPassed, true);

  // 6. Safety lint rejects malicious script injection in compiled skill title
  const badCompiled = session.compileRecordedSkill({
    title: '<script>alert(1)</script> Evil Skill',
    whenToUse: 'Inject script',
  });
  assert.equal(badCompiled.ok, false);
  assert.equal(badCompiled.code, RECORDER_SKILL_SAFETY_LINT_FAILED_CODE);

  assert.equal(existsSync(join(process.cwd(), 'apps/panel/js/browser-viewport.js')), true);
  console.log('  [PASS] Live viewport frames, Human Takeover pause, password/secret redaction, receipt-gated handback & Test-Before-Admit skill compiler verified');
}

main().catch((err) => {
  console.error('[verify-browser-takeover-and-recorder] FAILED:', err);
  process.exit(1);
});
