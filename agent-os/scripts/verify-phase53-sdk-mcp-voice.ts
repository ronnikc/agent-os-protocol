// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 53 (Sprint 53.0.2 / P07 + P21) Verification Suite:
 * 1. Unified SDK v2 handoff & delivery-result conformance across TypeScript & Python
 *    (plus Go & Rust verified natively via verify-go-sdk.yml & rust-check CI).
 * 2. Pinned-schema governed MCP typed client (valid read, invalid input rejected,
 *    schema drift blocked, mutating tool requires verified DecisionReceipt, spend cap, codegen).
 * 3. Guarded voice ergonomics strictly limited to status/drafts/navigation with
 *    `VOICE_CANNOT_SIGN` immutable.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
} from '@agent-os-protocol/protocol-core';
import {
  AgentOsGovernanceBridge,
  createGovernedTypedMcpClient,
  createPinnedMcpSchemaManifest,
  evaluateSdkV2DeliveryResult,
  evaluateSdkV2Handoff,
  generateTypedMcpClientSource,
  GovernBudgetLedger,
  McpGovernanceProxy,
  SDK_V2_HANDOFF_RESULT_SCHEMA,
  type McpJsonRpcRequest,
  type McpJsonRpcResponse,
  type McpUpstreamTransport,
  type PinnedMcpToolSchema,
  type SdkV2HandoffRequest,
} from '@agent-os-protocol/governance-bridge';
import {
  assertNotVoiceSigned,
  assertVoiceNavigationAllowed,
  draftTaskFromVoiceTranscript,
  VOICE_ALLOWED_NAVIGATION_VIEWS,
} from '@agent-os/adapters';

const ROOT = resolve(process.cwd());
const PYTHON_SDK_DIR = join(ROOT, 'sdks', 'python', 'agent_os_bridge');

function findPythonBinary(): string {
  for (const bin of process.platform === 'win32' ? ['python', 'python3', 'py'] : ['python3', 'python']) {
    try {
      const out = execFileSync(bin, ['--version'], { encoding: 'utf8', stdio: 'pipe', windowsHide: true });
      if (/Python 3\./i.test(out)) return bin;
    } catch {
      // continue
    }
  }
  throw new Error('Python 3 binary not found.');
}

async function main(): Promise<void> {
  console.log('\n=== Phase 53 (Sprint 53.0.2 / P07 + P21) — SDK v2 4-Lang Vectors, Typed MCP Client & Guarded Voice ===');

  // 1. TypeScript SDK v2 handoff + delivery-result conformance
  const handoffDoc = JSON.parse(
    readFileSync(join(ROOT, 'spec', 'conformance', 'sdk-v2-handoff-result-v1.json'), 'utf8'),
  ) as {
    schemaVersion: string;
    vectors: Array<{
      id: string;
      request: SdkV2HandoffRequest;
      expected: { allowed: boolean; code: string; negotiatedResumeMode: string };
    }>;
  };
  assert.equal(handoffDoc.schemaVersion, SDK_V2_HANDOFF_RESULT_SCHEMA);
  assert.ok(handoffDoc.vectors.length >= 10);
  for (const v of handoffDoc.vectors) {
    const got = evaluateSdkV2Handoff(v.request);
    assert.equal(got.allowed, v.expected.allowed, `${v.id}: allowed mismatch`);
    assert.equal(got.code, v.expected.code, `${v.id}: code mismatch`);
    assert.equal(got.negotiatedResumeMode, v.expected.negotiatedResumeMode, `${v.id}: mode mismatch`);
  }

  const deliveryDoc = JSON.parse(
    readFileSync(join(ROOT, 'spec', 'conformance', 'delivery-record-v1.json'), 'utf8'),
  ) as {
    vectors: Array<{
      id: string;
      trustedPublicKeys: string[];
      now: string;
      maxCheckAgeSeconds: number;
      reproducedArtifactSha256?: string;
      envelope: unknown;
      expected: { overall_acceptable: boolean; verdicts: Record<string, string> };
    }>;
  };
  for (const v of deliveryDoc.vectors) {
    const got = evaluateSdkV2DeliveryResult(v.envelope, {
      trustedPublicKeys: v.trustedPublicKeys,
      now: v.now,
      maxCheckAgeSeconds: v.maxCheckAgeSeconds,
      ...(v.reproducedArtifactSha256 ? { reproducedArtifactSha256: v.reproducedArtifactSha256 } : {}),
    });
    assert.equal(got.overall_acceptable, v.expected.overall_acceptable, `${v.id}: overall mismatch`);
    assert.deepEqual(got.verdicts, v.expected.verdicts, `${v.id}: verdicts mismatch`);
  }
  console.log(`  PASS 1 [CI-FIXTURE] TypeScript SDK v2 passed ${handoffDoc.vectors.length} handoff + ${deliveryDoc.vectors.length} delivery-result conformance vectors`);

  for (const patch of [{ confirmed: 'false' }, { inheritedAuthorityKeys: 'wallet' }, { billingChangeApproved: 1 }]) {
    const malformed = { ...handoffDoc.vectors[0]!.request, ...patch } as unknown as SdkV2HandoffRequest;
    assert.equal(evaluateSdkV2Handoff(malformed).code, 'INVALID_HANDOFF_REQUEST');
  }

  // 2. Python SDK v2 conformance unittest
  const pyBin = findPythonBinary();
  execFileSync(pyBin, ['-m', 'unittest', 'discover', '-s', 'tests', '-p', 'test_sdk_v2.py', '-v'], {
    cwd: PYTHON_SDK_DIR,
    stdio: 'pipe',
    windowsHide: true,
    env: { ...process.env, PYTHONPATH: PYTHON_SDK_DIR },
  });
  console.log('  PASS 2 [NATIVE-CANDIDATE] Python SDK v2 passed all handoff & delivery-result conformance vectors (Go & Rust verified in CI)');

  // 3. Pinned-schema governed MCP typed client (P07)
  {
    const tools: PinnedMcpToolSchema[] = [
      {
        name: 'list_issues',
        description: 'List open repository issues (read-only).',
        classification: 'readOnly',
        inputSchema: {
          type: 'object',
          properties: {
            repo: { type: 'string', minLength: 3, maxLength: 100 },
            limit: { type: 'integer', minimum: 1, maximum: 50 },
          },
          required: ['repo'],
          additionalProperties: false,
        },
      },
      {
        name: 'propose_draft_pr',
        description: 'Create a bounded draft PR (mutating, requires DecisionReceipt).',
        classification: 'mutating',
        inputSchema: {
          type: 'object',
          properties: {
            repo: { type: 'string', minLength: 3, maxLength: 100 },
            branch: { type: 'string', minLength: 1, maxLength: 80 },
            title: { type: 'string', minLength: 3, maxLength: 160 },
          },
          required: ['repo', 'branch', 'title'],
          additionalProperties: false,
        },
      },
    ];
    const pinnedManifest = createPinnedMcpSchemaManifest({
      serverName: 'github-repo-mcp',
      serverVersion: '1.0.0',
      tools,
    });

    // Code generation pins exact schemaSha256 and strict TypeScript argument interfaces
    assert.throws(() => createPinnedMcpSchemaManifest({ ...pinnedManifest, tools: [...tools, tools[0]!] }), /MCP_SCHEMA/);
    assert.throws(() => generateTypedMcpClientSource({ ...pinnedManifest, serverName: 'line\nbreak' }), /MCP_SCHEMA/);
    assert.throws(() => generateTypedMcpClientSource({
      ...pinnedManifest, tools: [{ ...tools[0]!, classification: 'mutating' }, tools[1]!],
    }), /MCP_SCHEMA/);
    const generated = generateTypedMcpClientSource(pinnedManifest);
    assert.ok(generated.includes(`PINNED_SCHEMA_SHA256 = ${JSON.stringify(pinnedManifest.schemaSha256)}`));
    assert.ok(generated.includes('export interface ListIssuesArgs'));
    assert.ok(generated.includes('export interface ProposeDraftPrArgs'));
    assert.ok(generated.includes('class GithubRepoMcpTypedMcpClient'));

    const kp = generateKeyPairSync('ed25519');
    const privPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const pubPem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString();

    let simulateDrift = false;
    let simulateToolError = false;
    let upstreamCallCount = 0;
    const upstream: McpUpstreamTransport = {
      async send(req: McpJsonRpcRequest): Promise<McpJsonRpcResponse> {
        if (req.method === 'tools/list') {
          const servedTools = tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: simulateDrift && t.name === 'list_issues'
              ? { ...t.inputSchema, properties: { ...t.inputSchema.properties, injected: { type: 'string' } } }
              : t.inputSchema,
          }));
          return { jsonrpc: '2.0', id: req.id ?? null, result: { tools: servedTools } };
        }
        if (req.method === 'tools/call') {
          upstreamCallCount += 1;
          if (simulateToolError) return { jsonrpc: '2.0', id: req.id ?? null, result: { isError: true } };
          const p = req.params as { name: string; arguments: Record<string, unknown> };
          return {
            jsonrpc: '2.0',
            id: req.id ?? null,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ tool: p.name, args: p.arguments, status: 'ok' }) }],
            },
          };
        }
        return { jsonrpc: '2.0', id: req.id ?? null, result: {} };
      },
    };

    const bridge = new AgentOsGovernanceBridge({
      organizationId: 'org-p53',
      lobbyId: 'lobby-p53',
      agentId: 'typed-mcp-worker',
      trustedPublicKeys: [pubPem],
    });
    const proxy = new McpGovernanceProxy({
      bridge,
      upstream,
      readOnlyTools: ['list_issues'],
    });
    const budgetLedger = new GovernBudgetLedger({ maxSpendUsd: 0 });
    const typedClient = createGovernedTypedMcpClient({
      pinnedManifest,
      proxy,
      policy: {
        defaultEffect: 'deny',
        maxSpendUsd: 0,
        allowedTools: ['list_issues', 'propose_draft_pr'],
        approvalRequiredTools: ['propose_draft_pr'],
      },
      budgetLedger,
    });

    // 3a. Valid read-only call succeeds under Browse-Only $0
    pinnedManifest.tools[0]!.classification = 'payment';
    assert.equal(typedClient.pinnedManifest.tools[0]!.classification, 'readOnly');
    const spoof = await typedClient.callTool('list_issues', { repo: 'org/test' }, { resource: 'unrelated' });
    assert.equal(spoof.ok, false);
    const rOk = await typedClient.callTool('list_issues', { repo: 'ronnikc/agent-os-protocol', limit: 5 });
    assert.equal(rOk.ok, true, `Expected read-only typed MCP call to succeed: ${JSON.stringify(rOk)}`);
    assert.equal(upstreamCallCount, 1);

    // 3b. Invalid typed args (missing required / extra property / out-of-range integer) fail closed before transport
    const rBadExtra = await typedClient.callTool('list_issues', { repo: 'ronnikc/agent-os-protocol', extraHack: true });
    assert.equal(rBadExtra.ok, false);
    assert.equal(rBadExtra.code, 'MCP_TYPED_INPUT_INVALID');
    const rBadRange = await typedClient.callTool('list_issues', { repo: 'ronnikc/agent-os-protocol', limit: 999 });
    assert.equal(rBadRange.ok, false);
    assert.equal(rBadRange.code, 'MCP_TYPED_INPUT_INVALID');
    assert.equal(upstreamCallCount, 1, 'Invalid typed inputs must never reach upstream MCP transport');

    // 3c. Positive spend under Browse-Only $0 fails closed
    const rSpend = await typedClient.callTool('list_issues', { repo: 'ronnikc/agent-os-protocol' }, { spendUsd: 0.05 });
    assert.equal(rSpend.ok, false);
    assert.equal(rSpend.code, 'SPEND_CAP_EXCEEDED');

    // 3d. Mutating tool without DecisionReceipt fails closed (`APPROVAL_REQUIRED`)
    const mutArgs = { repo: 'ronnikc/agent-os-protocol', branch: 'fix/p53', title: 'Draft fix' };
    const rNoReceipt = await typedClient.callTool('propose_draft_pr', mutArgs);
    assert.equal(rNoReceipt.ok, false);
    assert.equal(rNoReceipt.code, 'APPROVAL_REQUIRED');
    assert.equal(upstreamCallCount, 1);

    // 3e. Mutating tool WITH valid operator-signed DecisionReceipt succeeds through McpGovernanceProxy
    const termsDigest = computeRequestTermsDigest({
      title: 'MCP tool propose_draft_pr',
      category: 'mcp_tool_call',
      terms: {
        tool: 'propose_draft_pr',
        arguments: mutArgs,
      },
    });
    const receipt = signDecisionReceiptEd25519(
      {
        version: 1,
        request_id: 'req-mcp-typed-1',
        lobby_id: 'lobby-p53',
        decision: 'approved',
        agent_id: 'typed-mcp-worker',
        terms_digest: termsDigest,
        decided_by: 'owner-human',
        decided_at: new Date().toISOString(),
      },
      { privateKey: privPem, publicKey: pubPem, signerId: 'owner-human' },
    );
    const spoken = await typedClient.callTool('propose_draft_pr', mutArgs, { inputSource: 'Voice', decisionReceipt: receipt });
    assert.equal(spoken.ok, false);
    assert.equal(spoken.code, 'VOICE_CANNOT_SIGN');
    const drift = await typedClient.callTool('propose_draft_pr', { ...mutArgs, branch: 'other' }, { decisionReceipt: receipt });
    assert.equal(drift.ok, false);
    assert.equal(budgetLedger.hasConsumedReceipt(receipt.payload_digest), false);
    assert.equal(upstreamCallCount, 1);
    const rMutOk = await typedClient.callTool('propose_draft_pr', mutArgs, { decisionReceipt: receipt });
    assert.equal(rMutOk.ok, true, `Expected receipt-backed mutating MCP call to succeed: ${JSON.stringify(rMutOk)}`);
    assert.equal(upstreamCallCount, 2);

    // 3e-ii. Replaying the same single-use DecisionReceipt fails closed (`RECEIPT_REPLAYED`)
    const rReplay = await typedClient.callTool('propose_draft_pr', mutArgs, { decisionReceipt: receipt });
    assert.equal(rReplay.ok, false);
    assert.equal(rReplay.code, 'RECEIPT_REPLAYED');
    assert.equal(upstreamCallCount, 2, 'Replayed receipt must not execute upstream tool');

    // 3f. Upstream schema drift fails closed immediately (`MCP_SCHEMA_DRIFT_DETECTED`)
    simulateDrift = true;
    const rDrifted = await typedClient.callTool('list_issues', { repo: 'ronnikc/agent-os-protocol' });
    assert.equal(rDrifted.ok, false);
    assert.equal(rDrifted.code, 'MCP_SCHEMA_DRIFT_DETECTED');
    assert.equal(upstreamCallCount, 2, 'Drifted schema must fail closed before executing tools/call');

    simulateDrift = false;
    simulateToolError = true;
    const held = new GovernBudgetLedger({ maxSpendUsd: 1 });
    const metered = createGovernedTypedMcpClient({
      proxy, pinnedManifest: typedClient.pinnedManifest, budgetLedger: held,
      policy: { defaultEffect: 'deny', allowedTools: ['list_issues'], maxSpendUsd: 1 },
    });
    const toolFailure = await metered.callTool('list_issues', { repo: 'org/test' }, { spendUsd: 1 });
    assert.equal(toolFailure.ok, false);
    assert.equal(held.getSpentUsd(), 0);
    assert.equal(held.getCommittedAndReservedUsd(), 1);
    assert.equal((await metered.callTool('list_issues', { repo: 'org/test' }, { spendUsd: 1 })).ok, false);
    assert.equal(upstreamCallCount, 3);
  }
  console.log('  PASS 3 [CI-FIXTURE] Pinned-schema governed MCP typed client (P07) enforces schema drift, typed validation, Browse-Only $0 & DecisionReceipts');

  // 4. Guarded voice ergonomics (P21) & immutable VOICE_CANNOT_SIGN
  {
    assert.deepEqual([...VOICE_ALLOWED_NAVIGATION_VIEWS], ['home', 'projects', 'threads', 'review', 'learning', 'machines']);

    // Allowed read-only navigation, status summary & draft intents
    const navProjects = draftTaskFromVoiceTranscript('switch to projects');
    assert.equal(navProjects.intent, 'navigate_view');
    assert.equal(navProjects.navigateTo, 'projects');
    assert.equal(navProjects.canSign, false);
    assert.equal(navProjects.requiresVisualConfirmation, true);

    const statusAct = draftTaskFromVoiceTranscript('give me a status summary of today');
    assert.equal(statusAct.intent, 'status_summary');
    assert.equal(statusAct.canSign, false);

    const draftAct = draftTaskFromVoiceTranscript('refactor the parser error message');
    assert.equal(draftAct.intent, 'draft_task');
    assert.equal(draftAct.canSign, false);

    // Spoken approval/merge/release/publish/pay/export/revoke verbs ALWAYS downgrade to open_approval_modal with canSign: false
    for (const spoken of [
      'approve this pull request now',
      'open review and merge PR 42',
      'sign and release v7.6.0',
      'publish draft and pay $5',
      'export dataset and revoke key',
    ]) {
      const act = draftTaskFromVoiceTranscript(spoken);
      assert.equal(act.intent, 'open_approval_modal', `Expected open_approval_modal for "${spoken}", got ${act.intent}`);
      assert.equal(act.canSign, false);
      assert.ok(act.notice?.includes('VOICE_CANNOT_SIGN'));
    }

    // Navigation guard allows read views, blocks privileged or arbitrary paths
    assert.equal(assertVoiceNavigationAllowed('review').allowed, true);
    const blockedPriv = assertVoiceNavigationAllowed('wallet/sign');
    assert.equal(blockedPriv.allowed, false);
    assert.equal(blockedPriv.code, 'VOICE_CANNOT_SIGN');
    const blockedOther = assertVoiceNavigationAllowed('https://evil.example');
    assert.equal(blockedOther.allowed, false);
    assert.equal(blockedOther.code, 'VOICE_NAVIGATION_FORBIDDEN');

    // HTTP/body VOICE_CANNOT_SIGN guard remains immutable
    assert.equal(assertNotVoiceSigned({ body: { inputSource: 'ui', input_source: 'voice' } }).allowed, false);
    assert.equal(assertNotVoiceSigned({ headers: { 'X-AGENT-OS-input-source': ['ui', 'Voice'] } }).allowed, false);
    assert.equal(assertNotVoiceSigned({ headers: { 'x-agent-os-input-source': 'ui, voice' } }).allowed, false);
    assert.equal(draftTaskFromVoiceTranscript('open projects/private').intent, 'draft_task');
    const voiceBlocked = assertNotVoiceSigned({
      headers: { 'x-agent-os-input-source': 'voice' },
      actionDescription: 'merge pull request',
    });
    assert.equal(voiceBlocked.allowed, false);
    assert.equal(voiceBlocked.status, 403);
    assert.equal(voiceBlocked.code, 'VOICE_CANNOT_SIGN');
  }
  console.log('  PASS 4 [CI-FIXTURE] Guarded voice ergonomics (status/drafts/navigation) & immutable VOICE_CANNOT_SIGN verified');

  console.log('\nPhase 53 (Sprint 53.0.2) — ALL 4/4 CHECKS PASSED.\n');
}

main().catch((err) => {
  console.error('[verify-phase53-sdk-mcp-voice] FAILED:', err);
  process.exit(1);
});
