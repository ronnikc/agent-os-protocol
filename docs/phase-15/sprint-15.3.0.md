<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Sprint 15.3.0 — Enterprise Compliance Packs (EU AI Act / ISO 27001 / SOC 2) & Policy-as-Code / SIEM (`AO-15D`)

## Goal
Turn Agent OS Protocol's tamper-evident audit chains, `DecisionReceipt`s, `VerificationVerdict`s, `CapabilityRefusalRecord`s, EUDI attestations, and `AesirX CMP` consent receipts into 1-click auditor-ready **Regulatory Evidence Packs**, backed by declarative Policy-as-Code evaluation and live SIEM streaming.

## Deliverables
1. **Regulatory Evidence Pack Generator & Offline Verifier (`packages/protocol-core/src/compliance-packs.ts`, `agent-os/scripts/audit-cli.ts`):**
   - `exportComplianceEvidencePack({ framework: 'eu-ai-act' | 'iso-27001' | 'soc2' | 'all', auditBundle, ... })`: maps cryptographic records directly to **EU AI Act (Art. 9/12/14)**, **ISO 27001**, and **SOC 2** technical controls with clear technical-evidence scope disclaimers and fail-closed secret/PII scrubbing.
   - Offline CLI `node bin/agent-os.mjs compliance export|verify` returning exit `0` only if every referenced hash chain, receipt signature, and secret-free check passes.
2. **Declarative Policy-as-Code Hook (`packages/lobby-server/src/policy-as-code.ts`):**
   - Evaluate local JSON `PolicyRuleSet` (`policy-rules.json`) or optional external OPA/Rego HTTP endpoint (SSRF-guarded) as a pre-commit gate alongside `MandatePolicyHook`, emitting typed `CapabilityRefusalRecord`s on denial.
3. **Live Secret-Redacted OTLP & SIEM Streaming (`packages/lobby-server/src/siem-sink.ts`):**
   - Stream redacted governance events (`request_decided`, `capability_refused`, `verification_verdict`, `escrow_settled`) to OTLP, Splunk HEC, Datadog Logs, or signed SIEM webhooks with bounded retry queues and fail-closed secret scrubbing.
4. **Verification (`agent-os/scripts/verify-compliance-packs.ts`, wired into `verify-all` & `tsconfig.scripts.json`):**
   - Verifies EU AI Act / ISO 27001 / SOC 2 control mapping, offline `compliance verify` CLI (pass on valid, exit 1 on tampered/secret leak), Policy-as-Code allow/deny enforcement, and redacted SIEM webhook delivery.
