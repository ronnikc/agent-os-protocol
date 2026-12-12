<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Google A2A ↔ Agent OS `AgentPassport` v2 Governed Gateway Starter Kit

Publishes a standard `GET /.well-known/agent.json` A2A Agent Card embedding an `agent-os-passport/v2` cryptographic credential, refuses unsigned mutating A2A `tasks/send` requests fail-closed (`A2A_RECEIPT_REQUIRED`), and executes verified signed tasks.

```bash
npm run build-sdk
node examples/a2a-governed-gateway/index.mjs
```
