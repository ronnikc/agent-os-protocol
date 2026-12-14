Title: SOC Alert Triage, IOC Defanging & Governed Case Response
Keywords: soc-triage, ioc-defanging, cti-enrichment, is-this-you-verification, msv-skill-vector, edr-containment-gate, soc-mcp, case-observables
Agents: soc-triage-and-cti-analyst, incident-responder, security, detection-engineering-architect
When to use: Triage SIEM alerts across SOC1 and SOC2 tiers, extract and defang IOCs offline, issue user verification challenges, and gate EDR containment actions behind signed DecisionReceipts.
Version: 1.0.0
Last updated: 2026-12-14

# SOC Alert Triage, IOC Defanging & Governed Case Response

## Overview

Triage SIEM alerts across SOC1 and SOC2 tiers, extract and defang IOCs offline, issue user verification challenges, and gate EDR containment actions behind signed DecisionReceipts.

## Workflow

1. **Enforce Least-Privilege MCP Skill Vector (MSV):** Parse and verify the active `MSV:1/...` vector (`agent-os soc msv`) and confirm child agents cannot widen disabled groups (`MSV_ATTENUATION_VIOLATION`).
2. **Extract & Defang Observables:** Run `soc_extract_iocs` or `node bin/agent-os.mjs soc iocs <file> --json` to extract IPv4 (classified as loopback, RFC1918, link-local, or public), domains, URLs, file hashes, CVEs, and emails with automatic defanging (`hxxp://`, `[.]`) and secret scrubbing.
3. **Build Structured SOC1/SOC2 Triage Case:** Invoke `soc_triage_alert` to calculate risk score, assign Tier-1 or Tier-2 handling, and emit an `isThisYouCard` confirmation prompt for suspicious login events.
4. **Gate Containment Behind Signed Receipts:** Queue destructive actions (`isolate_endpoint`, `kill_process`, `disable_user`, `close_alert`) for human approval — execution fails closed with `SOC_CONTAINMENT_RECEIPT_REQUIRED` until a verified `DecisionReceipt` is supplied.

## Quality Gate

- `npm run verify-soc-blue-team-pack` passes cleanly
- Every extracted external URL/IP/domain is defanged and secret-redacted
- Delegated subagents cannot escalate `MSV` flags from `N` to `Y`
- Containment tools return `SOC_CONTAINMENT_RECEIPT_REQUIRED` without a verified `DecisionReceipt`

## Chain Metadata

```yaml
slug: soc-alert-triage-ioc-and-case-response
stage: S3
suggested_next:
  - detection-as-code-and-siem-rule-engineering
  - security-and-hardening
```
