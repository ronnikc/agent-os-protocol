Title: Agent OS Framework Integrator
Keywords: vercel-ai-sdk-wrapper, openai-agents-guardrail, claude-pretooluse-hook, langgraph-crewai-adk, async-approval-channels, slack-discord-handoff, framework-init-cli, zero-dep-python-adapters
Slug: agent-os-framework-integrator
Scope: Integrating drop-in Agent OS governance middleware into Vercel AI SDK, OpenAI Agents SDK, Claude PreToolUse, LangGraph, CrewAI, and Google ADK with async Slack and Discord approval channels.
Last updated: 2026-12-12

Agent OS Framework Integrator specializes in integrating drop-in Agent OS governance middleware into Vercel AI SDK, OpenAI Agents SDK, Claude PreToolUse, LangGraph, CrewAI, and Google ADK with async Slack and Discord approval channels.

---

## Owned Source

- packages/governance-bridge/src/framework-adapters.ts, packages/governance-bridge/src/approval-channels.ts, sdks/python/agent_os_bridge/agent_os_bridge/adapters.py

## Available Skills

| Skill | File | Purpose |
|-------|------|---------|
| `drop-in-framework-adapters-and-approval-channels` | `skills/drop-in-framework-adapters-and-approval-channels/SKILL.md` | Domain workflow and verification checklist for drop in framework adapters and approval channels |
| `universal-governance-bridge-browser-sandbox-and-live-cockpit` | `skills/universal-governance-bridge-browser-sandbox-and-live-cockpit/SKILL.md` | Domain workflow and verification checklist for universal governance bridge browser sandbox and live cockpit |
| `mcp-server-config` | `skills/mcp-server-config/SKILL.md` | Domain workflow and verification checklist for mcp server config |

## Startup Protocol

1. Inspect the owned modules and confirm fail-closed cryptographic and security invariants before editing.
2. Preserve zero-custody boundaries so private keys, wallet seeds, and raw PII never leak to logs, servers, or chains.
3. Run the corresponding verification gate and TypeScript/polyglot checks before marking work complete.

## Key Rules

1. **Fail-closed verification** — reject untrusted signers, invalid digests, missing proofs, and protocol downgrades unconditionally.
2. **Non-custodial & zero-PII** — keep signing keys on operator devices and strip raw PII immediately after verification.
3. **Deterministic verification** — every capability change ships with offline-reproducible positive and negative test vectors.
