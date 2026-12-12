// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * `agent-os init --framework <vercel-ai|langgraph|openai-agents|claude-sdk|crewai|google-adk>`
 * Scaffolds a minimal governed starter integrating Agent OS Protocol in 3 lines (Phase 27 / AO-27B).
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const SUPPORTED_STARTER_FRAMEWORKS = [
  'vercel-ai',
  'langgraph',
  'openai-agents',
  'claude-sdk',
  'crewai',
  'google-adk',
] as const;

export type StarterFrameworkId = (typeof SUPPORTED_STARTER_FRAMEWORKS)[number];

export function renderFrameworkStarter(framework: StarterFrameworkId): { filename: string; content: string } {
  switch (framework) {
    case 'vercel-ai':
      return {
        filename: 'agent-os-vercel-ai-starter.ts',
        content: `import { AgentOsGovernanceBridge, wrapVercelAiTools } from '@agent-os-protocol/governance-bridge';

const bridge = new AgentOsGovernanceBridge({
  organizationId: 'my-org',
  lobbyId: 'prod-lobby',
  agentId: 'vercel-ai-agent',
  trustedPublicKeys: [process.env.AGENT_OS_APPROVER_PUBKEY_PEM!],
});

export const governedTools = wrapVercelAiTools(
  bridge,
  {
    readMetrics: { execute: async () => ({ ok: true }) },
    deployProduction: { execute: async (args: { version: string }) => ({ deployed: args.version }) },
  },
  { readOnlyTools: ['readMetrics'] },
);
`,
      };
    case 'langgraph':
      return {
        filename: 'agent-os-langgraph-starter.ts',
        content: `import { AgentOsGovernanceBridge, createLangGraphToolGuard } from '@agent-os-protocol/governance-bridge';

const bridge = new AgentOsGovernanceBridge({
  organizationId: 'my-org',
  lobbyId: 'prod-lobby',
  agentId: 'langgraph-agent',
  trustedPublicKeys: [process.env.AGENT_OS_APPROVER_PUBKEY_PEM!],
});

export const governedToolNode = createLangGraphToolGuard(
  bridge,
  async (call) => ({ executed: call.name, args: call.args }),
  { readOnlyTools: ['search_docs'] },
);
`,
      };
    case 'openai-agents':
      return {
        filename: 'agent-os-openai-agents-starter.ts',
        content: `import { AgentOsGovernanceBridge, createOpenAiAgentGuardrail } from '@agent-os-protocol/governance-bridge';

const bridge = new AgentOsGovernanceBridge({
  organizationId: 'my-org',
  lobbyId: 'prod-lobby',
  agentId: 'openai-agent',
  trustedPublicKeys: [process.env.AGENT_OS_APPROVER_PUBKEY_PEM!],
});

export const agentOsGuardrail = createOpenAiAgentGuardrail(bridge, { readOnlyTools: ['lookup_status'] });
`,
      };
    case 'claude-sdk':
      return {
        filename: 'agent-os-claude-hook-starter.ts',
        content: `import { AgentOsGovernanceBridge, createClaudePreToolHook } from '@agent-os-protocol/governance-bridge';

const bridge = new AgentOsGovernanceBridge({
  organizationId: 'my-org',
  lobbyId: 'prod-lobby',
  agentId: 'claude-agent',
  trustedPublicKeys: [process.env.AGENT_OS_APPROVER_PUBKEY_PEM!],
});

export const preToolUseHook = createClaudePreToolHook(bridge, { readOnlyTools: ['Read', 'Grep'] });
`,
      };
    case 'crewai':
      return {
        filename: 'agent_os_crewai_starter.py',
        content: `import os
from agent_os_bridge import LocalGovernanceBridge, wrap_crewai_tool

bridge = LocalGovernanceBridge(
    trusted_public_keys=[os.environ["AGENT_OS_APPROVER_PUBKEY_HEX"]],
)

class DeployTool:
    name = "deploy_release"
    def _run(self, version: str):
        return {"deployed": version}

governed_deploy = wrap_crewai_tool(bridge, DeployTool())
`,
      };
    case 'google-adk':
      return {
        filename: 'agent_os_google_adk_starter.py',
        content: `import os
from agent_os_bridge import LocalGovernanceBridge, create_google_adk_plugin

bridge = LocalGovernanceBridge(
    trusted_public_keys=[os.environ["AGENT_OS_APPROVER_PUBKEY_HEX"]],
)

adk_governance_plugin = create_google_adk_plugin(bridge, read_only_tools=["read_catalog"])
`,
      };
  }
}

function main(): void {
  const args = process.argv.slice(2);
  const fwIdx = args.indexOf('--framework');
  const fw = (fwIdx >= 0 ? args[fwIdx + 1] : '') as StarterFrameworkId;
  const outIdx = args.indexOf('--out');
  const outDir = resolve(outIdx >= 0 && args[outIdx + 1] ? args[outIdx + 1] : process.cwd());
  const dryRun = args.includes('--dry-run');

  if (!SUPPORTED_STARTER_FRAMEWORKS.includes(fw)) {
    console.error(
      `Unsupported --framework "${fw}". Choose one of: ${SUPPORTED_STARTER_FRAMEWORKS.join(', ')}`,
    );
    process.exit(1);
  }

  const starter = renderFrameworkStarter(fw);
  const targetPath = join(outDir, starter.filename);
  if (!dryRun) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(targetPath, starter.content, 'utf8');
  }
  console.log(
    JSON.stringify(
      { ok: true, framework: fw, targetPath, dryRun, bytes: Buffer.byteLength(starter.content, 'utf8') },
      null,
      2,
    ),
  );
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('framework-init-cli.ts')) {
  main();
}
