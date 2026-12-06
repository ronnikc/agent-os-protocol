<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 8.1.0 — Local-First Apps Hub, MCP Server Manager & Jog CI (`AO-8B`)

## Goal
Make the Apps tab deeply useful in Local & Desktop Mode (in addition to Hosted Mode), introducing **Jog CI** (`https://usejog.com/join/ronnikc`) as a first-class CI runner app alongside a Local MCP Server Manager, Local AI health controls, and sandboxed repo scaffolds.

## Deliverables
1. `packages/protocol-core/src/local-apps.ts`:
   - `LocalMcpRegistry` (manage local stdio/HTTP MCP servers, env-var references only `R8-03`, export Claude Desktop / Cursor / Windsurf JSON configs).
   - **Jog CI helpers:** `JOG_CI_REFERRAL_URL = 'https://usejog.com/join/ronnikc'`, `JOG_RUNNER_TIERS` (`jog`, `jog-max`, `jog-max-4vcpu`, `jog-max-8vcpu`), `generateJogCiWorkflow()`, and `convertWorkflowToJogRunner()` (safely rewriting `runs-on: ubuntu-latest` → selected Jog runner with preview diff `R8-02`).
   - Local scaffold generators for GitHub Actions CI, Vercel (`vercel.json`), and Supabase starter migration.
2. Panel Local Apps API (`/api/apps/local/status`, `/api/apps/local/mcp`, `/api/apps/local/jog-ci`, `/api/apps/local/scaffold`) in `agent-os/scripts/agent-os-panel-server.ts`.
3. Upgraded `agent-os-panel/tabs/apps.js`: renders full Local & Desktop Apps Hub (Jog CI card with tier selector + 1-click workflow scaffold/converter + referral link `https://usejog.com/join/ronnikc`, Local MCP Server Manager, Local AI Ollama/LM Studio card, Local Repo Scaffolds, and Local Chat Bridge settings) AND adds the Jog CI card to Hosted Mode.
4. Verification script `agent-os/scripts/verify-local-apps.ts` (`npm run verify-local-apps`, in `verify-all`).
