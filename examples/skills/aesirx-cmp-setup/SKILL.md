---
name: aesirx-cmp-setup
description: Audit a Next.js, React, HTML, or WordPress workspace for unblocked trackers and install fail-closed first-party AesirX CMP, ePD Art. 5(3) Disclosure Manifests, W3C GPC / CCPA opt-out handling, Verify & Access, and IEEE 7012 agent consent negotiation via the aesirx-cmp MCP server.
---

# AesirX CMP Compliant Site Setup Skill

Follow this strict **Scan → Preview → Confirm → Apply → Verify** workflow whenever a user asks to add privacy compliance, cookie/consent management, GPC/CCPA opt-out, Verify & Access, or agent-aware consent negotiation to a website repository.

## Mandatory Rules

1. **Always scan first:** Call `cmp_privacy_scan` on the workspace before proposing any edits. Report detected framework, unblocked third-party tracking scripts, missing `Sec-GPC` / GPC handling, and missing or invalid ePD 5(3) Disclosure Manifests.
2. **Preview before writing:** Call `cmp_install`, `cmp_configure_consent`, `cmp_enable_verify_and_access`, and `cmp_enable_agent_negotiation` with `apply: false` first. Present the exact `plannedWrites` paths, purposes, named recipients, retention periods, and rollback steps to the owner.
3. **Zero vague disclosures:** Never put `"partners"`, `"third parties"`, `"various"`, or `"affiliates"` in `namedRecipients`. Enumerate exact named recipients and countries, or keep processing strictly first-party (`[]`).
4. **Never embed secrets:** Never pass private keys, API secrets, or wallet seeds into CMP configuration files.
5. **Preserve parked Concordium Website ID slot:** Leave `websiteIdSlot.status` as `parked_pending_concordium_spec` until Concordium publishes its official Website ID specification.
6. **Re-scan after apply:** After the owner confirms `apply: true`, remove or gate any flagged third-party tracking scripts and re-run `cmp_privacy_scan` to confirm `manifestValid: true` and `gpcConfigured: true`.
7. **Clean rollback:** If the owner asks to revert, call `cmp_rollback`.
