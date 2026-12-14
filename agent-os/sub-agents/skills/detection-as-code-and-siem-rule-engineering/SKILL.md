Title: Detection-as-Code & SIEM Rule Engineering
Keywords: detection-as-code, sigma-yaml, elastic-kql, rule-validation, exception-diffing, mitre-attck-coverage, visibility-gap, runbook-gap
Agents: detection-engineering-architect, soc-triage-and-cti-analyst, threat-modeling-architect, security
When to use: Validate Sigma YAML and Elastic Security JSON detection rules offline, generate non-mutating exception diffs, and detect MITRE ATT&CK visibility and runbook gaps.
Version: 1.0.0
Last updated: 2026-12-14

# Detection-as-Code & SIEM Rule Engineering

## Overview

Validate Sigma YAML and Elastic Security JSON detection rules offline, generate non-mutating exception diffs, and detect MITRE ATT&CK visibility and runbook gaps.

## Workflow

1. **Validate Rules Offline:** Run `node bin/agent-os.mjs soc validate-rule <file> --json` or `soc_validate_detection_rule` against Elastic JSON or Sigma YAML rules to verify required metadata, severity levels, MITRE ATT&CK `Txxxx` references, and reject wildcard-only queries.
2. **Generate Non-Mutating Exception Diffs:** Use `soc_diff_rule_exception` to draft surgical false-positive exclusions with deterministic `beforeSha256` and `afterSha256` digests without touching rule files on disk.
3. **Audit Coverage & Runbook Gaps:** Run `soc_detect_coverage_gaps` against observed alert techniques and active Agent OS skill slugs to identify uncovered MITRE techniques (`visibilityGapDetected`) and missing investigation playbooks (`runbookGapDetected`).
4. **Promote via Maker-Checker & Test-Before-Admit:** Route rule deployments through signed human `DecisionReceipt` review and feed runbook-gap proposals into Skill Studio's Test-Before-Admit safety lint.

## Quality Gate

- `npm run verify-soc-blue-team-pack` passes cleanly
- Overly broad wildcard queries are rejected before SIEM sync
- Exception diffs remain strictly read-only until authorized by a verified `DecisionReceipt`
- Uncovered alert types generate structured Test-Before-Admit Skill Studio proposals

## Chain Metadata

```yaml
slug: detection-as-code-and-siem-rule-engineering
stage: S3
suggested_next:
  - soc-alert-triage-ioc-and-case-response
  - governance-audit-bundles
```
