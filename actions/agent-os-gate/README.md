<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Agent OS Governance & Security Gate (GitHub Action)

Drop-in composite GitHub Action for running deterministic Agent OS security code audits, Concordium Rust/WASM smart-contract static audits (`CCD-SC-001..008`), roster hygiene checks, or offline `DecisionReceipt` verification — with native **OASIS SARIF 2.1.0** output for GitHub Code Scanning PR annotations.

## Quick Example

```yaml
name: Agent OS Security Gate
on: [pull_request]

permissions:
  contents: read
  security-events: write

jobs:
  agent-os-gate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci
      - uses: ./actions/agent-os-gate
        with:
          mode: concordium-contract-audit
          target-path: contracts/
          sarif-output: concordium-audit.sarif
      - uses: github/codeql-action/upload-sarif@v3
        if: always()
        with:
          sarif_file: concordium-audit.sarif
```

## Supported Modes

| Mode | Command Invoked | Output |
| :--- | :--- | :--- |
| `code-audit` | `agent-os audit code --dir <target-path> --max-budget-usd <cap> --format sarif --out <file>` | SARIF 2.1.0 |
| `concordium-contract-audit` | `agent-os concordium contract audit <target-path> --format sarif --out <file>` | SARIF 2.1.0 |
| `roster-audit` | `agent-os roster audit --format sarif --out <file>` | SARIF 2.1.0 |
| `receipt-verify` | `agent-os verify-receipt <target-path> --json` | JSON verdict |
