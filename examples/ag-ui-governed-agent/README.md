<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# AG-UI Protocol + Governed Generative UI Starter Kit

Streams standard AG-UI SSE events (`RUN_STARTED`, `STATE_SNAPSHOT`, `TOOL_CALL_*`, `CUSTOM` Generative UI `ag_ui_approval_card`, `TEXT_MESSAGE_*`, `RUN_FINISHED`) with fail-closed Open Protocol v2.0 `DecisionReceipt` enforcement.

```bash
npm run build-sdk
node examples/ag-ui-governed-agent/index.mjs
```
