<!-- SPDX-License-Identifier: Apache-2.0 -->

# AesirX CMP MCP Quickstart (AI-Built Sites & WordPress)

Make any **Next.js / React / HTML** or **WordPress** website privacy-compliant, **ePrivacy Art. 5(3) / GDPR / IEEE 7012 ("MyTerms") / W3C GPC** ready, and **Verify & Access** enabled in one prompt using **`@agent-os/aesirx-cmp-mcp`**.

All file-writing tools default to **preview mode (`apply: false`)** so the site owner reviews every change before writing, refuse embedded private keys or secrets, support idempotent repeat runs, and include one-command rollback (`cmp_rollback`).

---

## 1. Connect the MCP Server to Your AI Coding Client

Replace `/path/to/agent-os-protocol` with your local clone path (after running `npm install`).

### Antigravity / Cursor / Windsurf (`mcp.json`)

```json
{
  "mcpServers": {
    "aesirx-cmp": {
      "command": "node",
      "args": ["/path/to/agent-os-protocol/bin/agent-os.mjs", "cmp-mcp"]
    }
  }
}
```

### Claude Code CLI

```bash
claude mcp add aesirx-cmp -- node /path/to/agent-os-protocol/bin/agent-os.mjs cmp-mcp
```

### Codex CLI (`~/.codex/config.toml`)

```toml
[mcp_servers.aesirx-cmp]
command = "node"
args = ["/path/to/agent-os-protocol/bin/agent-os.mjs", "cmp-mcp"]
```

### Gemini CLI (`~/.gemini/settings.json`)

```json
{
  "mcpServers": {
    "aesirx-cmp": {
      "command": "node",
      "args": ["/path/to/agent-os-protocol/bin/agent-os.mjs", "cmp-mcp"]
    }
  }
}
```

---

## 2. One-Prompt Site Setup Walkthrough

Once connected, paste this prompt into your AI coding assistant inside any Next.js, Vite/React, or WordPress project:

> *"Use the `aesirx-cmp` MCP tools on this workspace: first run `cmp_privacy_scan` to list any unblocked trackers or missing consent manifests. Then preview `cmp_install`, `cmp_configure_consent` (controller `My Company ApS`, origin `https://mysite.example`, contact `privacy@mysite.example`, policy `2026-12-v1`, first-party analytics enabled), `cmp_enable_verify_and_access` (Concordium ID, EUDI Wallet, Google Wallet, Derived Passkey), and `cmp_enable_agent_negotiation` (IEEE 7012 + x401). Show me the planned diff before passing `apply: true`."*

### What Each Tool Does

| Tool | Purpose | Default Mode |
| --- | --- | --- |
| `cmp_privacy_scan` | Detects framework (`nextjs-app`, `nextjs-pages`, `react-vite`, `wordpress`, `static-html`), flags unblocked third-party tracking scripts, checks `Sec-GPC` / GPC config, and validates any existing ePD 5(3) Disclosure Manifest. | Read-only |
| `cmp_install` | Generates pinned, fail-closed `aesirx-cmp.config.json` (JS/Next.js) or `aesirx-phase4-config.json` (WordPress) with all advanced flags inert by default. | Preview (`apply: false`) |
| `cmp_configure_consent` | Emits a canonical SHA-256 hashed **ePrivacy Art. 5(3) Disclosure Manifest** (`.well-known/aesirx-disclosure-manifest.json`), rejecting vague `"partners"` lists and reserving `websiteIdSlot: parked_pending_concordium_spec`. | Preview (`apply: false`) |
| `cmp_enable_verify_and_access` | Configures opt-in multi-wallet Verify & Access (Concordium ID, EUDI Wallet, Google Wallet, Derived Passkey) while refusing private keys or secret tokens. | Preview (`apply: false`) |
| `cmp_enable_agent_negotiation` | Enables opt-in IEEE 7012 ("MyTerms") / ePD 5(3) negotiation and `x401` / optional `x402` flags. | Preview (`apply: false`) |
| `cmp_rollback` | Cleanly removes generated Phase 4 config and manifest files. | Explicit call |

---

## 3. Optional Opt-In Skill Pack

Import [`examples/skills/aesirx-cmp-setup/SKILL.md`](../examples/skills/aesirx-cmp-setup/SKILL.md) into Agent OS **Skill Studio** (or your agent's local skills directory) to teach any coding agent the safe **Scan → Preview → Owner Review → Apply → Re-Scan → Rollback** procedure automatically.

---

## 4. Try the Live Browser Sandbox

To see the full consent negotiation, EUDI → Derived Passkey, GPC/CCPA opt-out, x402 PLT payment, and instant withdrawal loop in your browser:

```bash
node bin/agent-os.mjs demo-phase4
# or: npm run demo-phase4
```
