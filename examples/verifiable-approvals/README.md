<!-- SPDX-License-Identifier: Apache-2.0 -->

# Verifiable Approvals Reference Kit (`examples/verifiable-approvals`)

Product-neutral reference kit showing how an external agent framework or operator signing service integrates with Agent OS Protocol's pre-commit decision hook (`AGENT_OS_DECISION_HOOK_URL`) and verifies operator receipts offline.

## Quickstart

1. **Run the offline replay verifier** (proves an operator-signed receipt passes for matching terms and fails when a single term such as `refundable` changes):

```bash
npx tsx examples/verifiable-approvals/replay-verifier.ts
```

2. **Start the local loopback operator signer daemon** (listens on `http://127.0.0.1:4999/sign-decision`):

```bash
npx tsx examples/verifiable-approvals/operator-signer.ts
```

3. **Start Agent OS Panel pointed at the signer:**

```bash
AGENT_OS_DECISION_HOOK_URL=http://127.0.0.1:4999/sign-decision npm run agent-os-panel -- --no-relay
```

Any decision recorded on the Requests card or Unified Approvals Inbox is now signed before commit, persisted on the request, emitted on `lobby-request-decided`, and retrievable at `GET /api/v1/agent-lobby/lobbies/local/requests/:id/receipt`.
