<!-- SPDX-License-Identifier: Apache-2.0 -->

# `@agent-os/aesirx-cmp-mcp`

Model Context Protocol (JSON-RPC 2.0 / MCP `2024-11-05`) server and preview-first installer for bringing **first-party AesirX CMP**, **ePrivacy Directive Art. 5(3) Disclosure Manifests**, **IEEE 7012-2025 ("MyTerms") + W3C GPC / CCPA negotiation**, and **multi-wallet Verify & Access** to JavaScript/Next.js and WordPress sites.

## Quick Run

```bash
# Start over stdio via Agent OS CLI
node bin/agent-os.mjs cmp-mcp

# Or via npm script
npm run cmp-mcp

# Verify MCP tools & Next.js / WordPress fixtures
npm run verify-cmp-mcp
```

See the full client setup snippets (Antigravity, Claude Code, Codex CLI, Gemini CLI, Cursor) and 1-prompt walkthrough in [`docs/cmp-mcp-quickstart.md`](../../docs/cmp-mcp-quickstart.md).
