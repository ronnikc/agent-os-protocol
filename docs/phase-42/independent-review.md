<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Phase 42 independent review

**Hold the 6.5.0 release.** This review covers [Neon's handoff](codex-handover.md) at [c4218c67](https://github.com/ronnikc/agent-os-protocol/commit/c4218c67d6ff6debbadfa4f2311b3fa725c1ff6d). Astra tested the [corrected code](https://github.com/ronnikc/agent-os-protocol/commit/a1e78728045d67d7b36e5ffb9d2746f765e7d402) on Linux with Node 24 and Chromium. The commit that adds this record changes documentation only. Check the PR head and its CI separately before merging.

The [candidate ledger](candidate-evidence-116.csv) keeps its original observations and the code revision they describe. The review below supplements those observations. The connected-journey test now compares all 116 actual candidate records with the template, checking for missing or repeated IDs, changed scope, incomplete results, mixed revisions and lost conditions on A34 or C24.

## Findings and retests

| IDs | Finding | Independent result |
| --- | --- | --- |
| A09, A14, A17, A36, X03 | The rename test passed a previous slug that the actual Launch form never supplied. An old budget could also be selected by payer alone or as the only result. | Chromium exported the same renamed agent before and after the fix. Caps changed from 15 per purchase and 40 per day to zero. The old seller list cleared. The generated runner also started at zero and the offline dry run passed. Renaming leaves prior policies and history on the signer. |
| A31, X04 | A delayed delivery implied that a support request had been opened. The export button announced success even if export was unavailable. | The receipt tests distinguish a delivery hold, a pending refund request and a confirmed credit. The UI reports an unavailable export or a failed handoff separately. |
| B05, B17, X07 | The form sent `terms_digest` while the server consumes `expected_terms_digest`. Requests without a usable digest were actionable. Access denial left an open draft. | A local browser fixture submitted the reviewed digest, withheld the other row's actions, and required review after a 409. After a simulated 502, one read of the matching receipt recovered the decision without a second write. A 403 removed the private composer. |
| B15, C14, X09 | The desktop form sent a filename and size. The message handler discarded that metadata and never received the file. | A real local Panel served a 512 KiB binary unchanged. A larger file was rejected. Cancel and room switching removed the preview. The restart test preserved the target and file, rejected a different room lookup and recovered one message on exact replay. |
| B22, X07 | Companion cleanup deleted other applications' caches on the same origin. | Activation and disconnect fixtures removed an older Companion cache while retaining the current shell and an unrelated cache. |

### File audience

Local files are stored in room history. A target names the intended reader. Anyone with access to the room can read the file. The message list and notifications carry metadata only. An explicit, room-scoped read retrieves the bytes. Workbench does not forward a local file to the remote shared Knowledge Base.

The Hosted Panel offers authorized managers a separate shared upload using the existing workspace-wide endpoint. Its preview explains the audience. A mocked manager flow covered removal, the size limit, file bytes and the queue acknowledgement. This test did not exercise a live shared upload or verify indexing. Private targeted remote file delivery remains outside the tested behavior.

## Review coverage

| Coverage | Evidence and limits |
| --- | --- |
| A01–A36 | Reconciled all 36 records and reran the Wallet and Launch, commerce, orders, and native wallet checks. A32 needs physical evidence. A34 remains conditional. |
| B01–B25 | Reconciled all 25 records. Reran the hosted role, collaboration, offline, startup, presenter and parity checks. B24 requires another live check after deployment. |
| C01–C43 | Reconciled all 43 records. Reran the desktop, learning, service, contract and native controls checks and the local Panel restart test. C01, C02, C29 and C30 need installed evidence. C24 remains conditional. |
| X01–X12 | Checked all 12 mappings, including coverage of the 104 capabilities. X06 and X12 need deployment evidence. X09 and X10 still need installed runs. The mapping checks do not establish that a person completed each journey. |

All nine Phase 42 suites, eight Phase 41 suites, three Phase 39 local suites, Hosted Panel parity, Phase 38 order recovery and the Phase 40 agents/restart suite passed locally. TypeScript project and script checks and the Workbench production build passed. The desktop file view fit at 320, 390, 768, 1024 and 1440 px. These are browser observations, separate from native installs and physical accessibility testing.

### Rollback rehearsal

The connected-journey suite interrupted a disposable 6.4.0 profile migration and ran the [snapshot restore](../../packages/relay/src/migration-reader.ts). Admission stayed closed and the wallet remained locked. Decision receipts, pending approvals, revocations and uncertain or paid orders matched byte for byte. A second restore could not overlay the first. Both order states withheld another payment. The Phase 38 order suite separately exercised duplicate prevention and recovery.

The crash and recovery case from the [publication suite](../../agent-os/scripts/verify-phase37-workbench-publish.ts) ran against a local bare repository and a simulated PR provider. A lost response reconciled to one commit and one PR. The Phase 41 retirement suite confirmed modern-only entry and redirects. Follow the [rollback plan](rollback.md) if any deployed surface regresses.

## Deployment and release decision

[Deploy sites](https://github.com/ronnikc/agent-os-protocol/actions/runs/51363667912) deployed `d7e5535f`. On 23 December 2026, the website, Lobby and Wallet all reported that revision. The live Lobby probe passed 14/14 checks. A read-only comparison at 15:46 UTC matched 23 files against that commit across all three hosts. The next commit, #791, only changed documents.

1. Review the fix PR and its CI. Merging touches deployment paths. Check the resulting main commit, deployment jobs, each hosted revision and the affected browser actions before deciding on release.
2. Track moderated J01–J08 usability, physical assistive technology, clean and upgrade installs, native tray, keychain and hardware checks separately. The independent pass did not run the external alignment tool or the physical matrix.
3. Leave partner and Mainnet operations conditional. Keep #647 and #781 in draft. No spending, publishing or announcement follows from these results.
4. Neon needs separate owner authorization for versioning and release. After publication, verify the actual digests, download page, installer and image availability, and deployed revisions again.
