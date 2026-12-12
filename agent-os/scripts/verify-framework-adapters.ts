// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Verifier: Drop-In Framework Middleware Adapters (TS + Python) & `agent-os init --framework` (`AO-27B`).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { resolve } from 'node:path';
import {
  buildDecisionReceiptPayload,
  computeRequestTermsDigest,
  signDecisionReceiptEd25519,
} from '@agent-os-protocol/protocol-core';
import {
  AgentOsGovernanceBridge,
  createClaudePreToolHook,
  createLangGraphToolGuard,
  createOpenAiAgentGuardrail,
  wrapVercelAiTools,
} from '@agent-os-protocol/governance-bridge';

async function run(): Promise<void> {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const bridge = new AgentOsGovernanceBridge({
    organizationId: 'org-fw',
    lobbyId: 'lobby-fw',
    agentId: 'agent-fw',
    trustedPublicKeys: [publicKey],
  });

  const makeReceipt = (title: string, terms: Record<string, unknown>) => {
    const termsDigest = computeRequestTermsDigest({ title, category: 'tool_execution', terms });
    const payload = buildDecisionReceiptPayload({
      request_id: `req-${Date.now()}`,
      lobby_id: 'lobby-fw',
      decision: 'approved',
      agent_id: 'agent-fw',
      terms_digest: termsDigest,
      decided_by: 'operator-fw',
      decided_at: new Date().toISOString(),
    });
    return signDecisionReceiptEd25519(payload, { privateKey, publicKey, signerId: 'operator-fw' });
  };

  // 1. Vercel AI SDK adapter
  const vercelTools = wrapVercelAiTools(
    bridge,
    {
      readStatus: { execute: async () => 'healthy' },
      deployProd: { execute: async (args: { tag: string }) => `deployed:${args.tag}` },
    },
    { readOnlyTools: ['readStatus'] },
  );
  assert.equal(await vercelTools.readStatus.execute({}), 'healthy');
  await assert.rejects(() => vercelTools.deployProd.execute({ tag: 'v3.8.0' }), /APPROVAL_REQUIRED/);
  const vReceipt = makeReceipt('Vercel AI tool: deployProd', {
    framework: 'vercel-ai',
    tool: 'deployProd',
    args: { tag: 'v3.8.0' },
  });
  assert.equal(
    await vercelTools.deployProd.execute({ tag: 'v3.8.0' }, { decisionReceipt: vReceipt }),
    'deployed:v3.8.0',
  );

  // 2. OpenAI Agents SDK guardrail
  const guardrail = createOpenAiAgentGuardrail(bridge, { readOnlyTools: ['get_price'] });
  assert.equal((await guardrail.execute({ toolName: 'get_price', args: {} })).tripwireTriggered, false);
  const tripped = await guardrail.execute({ toolName: 'wire_funds', args: { usd: 500 } });
  assert.equal(tripped.tripwireTriggered, true);
  assert.equal(tripped.outputInfo.code, 'APPROVAL_REQUIRED');

  // 3. Claude Agent SDK / Claude Code PreToolUse hook
  const claudeHook = createClaudePreToolHook(bridge, { readOnlyTools: ['Read'] });
  assert.equal((await claudeHook({ tool_name: 'Read', tool_input: { path: 'README.md' } })).decision, 'allow');
  const blockedBash = await claudeHook({ tool_name: 'Bash', tool_input: { command: 'rm -rf /tmp/x' } });
  assert.equal(blockedBash.decision, 'block');
  assert.equal(blockedBash.code, 'APPROVAL_REQUIRED');

  // 4. LangGraph.js tool guard
  const lgGuard = createLangGraphToolGuard(
    bridge,
    async (call) => ({ ran: call.name }),
    { readOnlyTools: ['search'] },
  );
  assert.equal((await lgGuard({ id: 'tc-1', name: 'search', args: {} })).ok, true);
  const lgBlocked = await lgGuard({ id: 'tc-2', name: 'delete_db', args: { db: 'prod' } });
  assert.equal(lgBlocked.ok, false);

  // 5. Python zero-dep adapters (LangGraph, CrewAI, OpenAI Agents, Google ADK)
  const pyScript = [
    "import sys",
    "sys.path.insert(0, 'sdks/python/agent_os_bridge')",
    'from agent_os_bridge import LocalGovernanceBridge, wrap_langgraph_tool, wrap_crewai_tool, create_openai_agents_guardrail, create_google_adk_plugin',
    'bridge = LocalGovernanceBridge(allow_untrusted_self_signed=True)',
    'g_ro = wrap_langgraph_tool(bridge, lambda x: x["q"], tool_name="search", read_only=True)',
    'assert g_ro({"q": "ok"}) == "ok"',
    'g_mut = wrap_langgraph_tool(bridge, lambda x: x, tool_name="deploy")',
    'blocked = False',
    'try:',
    '    g_mut({"env": "prod"})',
    'except PermissionError:',
    '    blocked = True',
    'assert blocked',
    'class T:',
    '    name = "ship"',
    '    def _run(self, v): return v',
    'crew = wrap_crewai_tool(bridge, T())',
    'blocked2 = False',
    'try:',
    '    crew(v="1")',
    'except PermissionError:',
    '    blocked2 = True',
    'assert blocked2',
    'oai = create_openai_agents_guardrail(bridge, read_only_tools=["ping"])',
    'assert not oai("ping", {})["tripwire_triggered"]',
    'assert oai("pay", {"usd": 10})["tripwire_triggered"]',
    'adk = create_google_adk_plugin(bridge, read_only_tools=["list"])',
    'assert adk["before_tool_callback"]("list", {}) is None',
    'assert adk["before_tool_callback"]("mutate", {})["blocked"] is True',
    'print("PY_ADAPTERS_OK")',
  ].join('\n');
  let pyOut = '';
  for (const pyBin of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
    try {
      pyOut = execFileSync(pyBin, ['-c', pyScript], { encoding: 'utf8', cwd: process.cwd() });
      break;
    } catch {
      // try next python binary
    }
  }
  assert.ok(pyOut.includes('PY_ADAPTERS_OK'), `Python adapter test failed: ${pyOut}`);

  // 6. `agent-os init --framework vercel-ai --dry-run` CLI smoke check
  const cliOut = execFileSync(
    process.execPath,
    [resolve(process.cwd(), 'bin/agent-os.mjs'), 'init', '--framework', 'vercel-ai', '--dry-run'],
    { encoding: 'utf8', cwd: process.cwd() },
  );
  const cliJson = JSON.parse(cliOut) as { ok: boolean; framework: string };
  assert.equal(cliJson.ok, true);
  assert.equal(cliJson.framework, 'vercel-ai');

  console.log('\n=== Sprint 27.1.0 — Drop-In Framework Adapters Verification (AO-27B) ===');
  console.log('  [PASS] TypeScript adapters: Vercel AI SDK, OpenAI Agents SDK, Claude PreToolUse, LangGraph.js');
  console.log('  [PASS] Python zero-dep adapters: LangGraph, CrewAI, OpenAI Agents SDK, Google ADK');
  console.log('  [PASS] CLI `agent-os init --framework vercel-ai --dry-run` verified\n');
}

run().catch((err) => {
  console.error('[verify-framework-adapters] FAILED:', err);
  process.exit(1);
});
