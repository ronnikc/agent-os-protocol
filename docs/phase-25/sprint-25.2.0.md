<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 25.2.0 — Native SARIF 2.1.0, Reusable GitHub Action & Zero-Config IDE Connectors (`AO-25C`)

[Phase 25 README](README.md) · [Architecture Spec](architecture-spec.md)

---

## Objective

Make Agent OS Protocol drop cleanly into any team's GitHub PR workflow and daily IDE environment in under 60 seconds with OASIS **SARIF 2.1.0** + **JUnit XML** output across all 4 security/roster audit CLIs, a reusable composite GitHub Action, and a safe dry-run-first `agent-os connect` configurator.

## Deliverables

1. **Shared SARIF 2.1.0 & JUnit Exporter (`packages/protocol-core/src/sarif-exporter.ts` + `index.ts` exports):**
   - `toSarifLog({ toolName, toolVersion, rules, findings })`: emits OASIS SARIF v2.1.0 JSON (`$schema`, `version: "2.1.0"`, `runs[].tool.driver.rules`, `runs[].results` with POSIX relative `uri`, 1-indexed `startLine`, `level`, and deterministic `partialFingerprints`).
   - `toJunitXml({ suiteName, testCases })`: emits standards-compliant XML-escaped JUnit reports for CI dashboards.
   - Redacts any accidental secret pattern before serializing snippets.
2. **`--format sarif|junit|json` Flag Wired Across 4 Audit CLIs:**
   - `agent-os audit code --format sarif|junit|json [--out <file>]`
   - `agent-os concordium contract audit <path> --format sarif|junit|json [--out <file>]`
   - `agent-os audit attacks --format sarif|junit|json [--out <file>]`
   - `agent-os roster audit --format sarif|junit|json [--out <file>]`
3. **Reusable Composite GitHub Action (`actions/agent-os-gate/action.yml` + `actions/agent-os-gate/README.md`):**
   - Supports `mode` (`code-audit` | `concordium-contract-audit` | `roster-audit` | `receipt-verify`), `target-path`, `max-budget-usd`, `sarif-output`, and `fail-on` (`critical` | `high` | `medium`).
   - Example workflow snippet demonstrating native `github/codeql-action/upload-sarif@v3` PR annotations.
4. **Zero-Config IDE & Agent Connector (`agent-os/scripts/connect-cli.ts`, wired in `bin/agent-os.mjs`):**
   - `agent-os connect <claude|codex|cursor|vscode|mcp> [--workspace <dir>] [--apply] [--restore <backup>] [--json]`
   - Generates scoped `agent-os mcp-proxy` / `agent-os acp` config entries; defaults to non-destructive `--dry-run` unified diff preview; writes timestamped backup before `--apply`; restores cleanly on `--restore`; fails closed with `CONNECT_SECRET_EXPOSURE_BLOCKED` if any secret/token literal appears in the generated payload.
5. **Verification Gate (`agent-os/scripts/verify-sarif-and-connect.ts`, `npm run verify-sarif-and-connect`):**
   - Proves offline: (1) all 4 CLIs produce schema-valid SARIF 2.1.0 (`runs[0].results` non-empty on planted findings, exact `ruleId` & 1-indexed lines) and well-formed JUnit XML; (2) `actions/agent-os-gate/action.yml` parses cleanly and its offline static command path runs cleanly; (3) `agent-os connect` dry-run touches 0 files, `--apply` + `--restore` round-trips existing JSON losslessly across all 5 targets, and secret-injection test fails closed with `CONNECT_SECRET_EXPOSURE_BLOCKED`.

## Exit Criteria

- `npx tsc -b`, `npm run typecheck-scripts`, `npm run verify-sarif-and-connect`, `npm run verify-concordium-contract-toolkit`, and `npm run verify-roster-auditor` pass on Ubuntu and Windows CI.
