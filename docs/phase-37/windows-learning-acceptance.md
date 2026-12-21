<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Windows laptop acceptance | From daily work to an improved local model

**Agent OS Protocol • Installed acceptance for 5.8.0 through 6.0.0 • 20 December 2026**

**Updated 21 December 2026.** Engineering uses separate equipment for the release checks below. The owner will first install on the AMD Ryzen AI Max+ / Radeon 8060S Windows machine with 64 GB RAM **after v6.0.0 is published**. The [owner check](#owner-check-after-600-publication) is outside all pre-release gates. A notebook, a training run or green CI alone cannot prove an installed workflow.

## The two required outcomes

1. **Everyday work.** Open an existing repository. Ask a local model to investigate a bug, make a scoped change and show evidence. Correct it once. On different work, show what the agent recalled, which skill it used and whether the improved model needed fewer corrections. Do this with sharing, cloud models and spending disabled.
2. **A service.** Teach a specialist a new task using approved examples and checks. Have a second caller submit unfamiliar inputs through a form and an authorized agent submit equivalent inputs through MCP. Show which model and skill handled each request. An uncertain case must pause. A bad upgrade must be reversible.

### Keep four decisions independent

| Owner action | What changes | What stays unchanged |
|---|---|---|
| Remember an approved lesson or accept a skill improvement | The next eligible session may retrieve a fact or apply a revised skill. | Model weights, exports, routing, payment and sharing permissions. |
| Allow capture and prepare examples | Eligible work can enter a private review queue and a versioned dataset. | No automatic upload, model activation or customer-data reuse. |
| Train and compare a candidate | A new adapter or checkpoint and an evaluation record exist. | The currently served model and all running services remain pinned. |
| Approve use for selected work | New eligible tasks resolve to the selected generation. Each shared service gets a fresh validation and separate promotion. | Active requests, unrelated workspaces, prior receipts and historical test results. |

The product should show separate controls for personal memory, skill proposals, background capture, local training, notebook export, review by another model, training reuse of that review, model promotion, service promotion, sharing and payment. A continuous learning switch can schedule work only within the precise permissions granted.

## What exists at the review baseline

The following code links pin the original review snapshot at `13be668`. Use the current [sprint sequence](execution.md) for implementation. Engineering owns W01–W13 for v5.8.0, W14 for v5.9.0 and W15 for v6.0.0. Use the actual test host and preserve per-device evidence.

- [The desktop shell](https://github.com/ronnikc/agent-os-protocol/blob/13be668850a89109e44326626fd295489009a2c7/apps/desktop/README.md) packages the local Panel. [Forge Studio](https://github.com/ronnikc/agent-os-protocol/blob/13be668850a89109e44326626fd295489009a2c7/apps/workbench-ui/src/views/ForgeStudio.tsx) contains hardware, capture, datasets, notebooks, tuning, qualification and training controls. Test actual visibility and usability in an installed application.
- [The self-learning engine](https://github.com/ronnikc/agent-os-protocol/blob/13be668850a89109e44326626fd295489009a2c7/packages/memory/src/self-learning-engine.ts) records outcomes, skill proposals and evaluation cases. [Loop capture](https://github.com/ronnikc/agent-os-protocol/blob/13be668850a89109e44326626fd295489009a2c7/agent-os/scripts/forge-loop-capture.ts) and [capture hooks](https://github.com/ronnikc/agent-os-protocol/blob/13be668850a89109e44326626fd295489009a2c7/agent-os/scripts/forge-capture-hooks.ts) can contribute events. [The queue](https://github.com/ronnikc/agent-os-protocol/blob/13be668850a89109e44326626fd295489009a2c7/packages/forge/src/background-capture.ts) recognizes verified diffs, resolved retries, corrected sandbox work, memory updates, approved skills and verified tasks. Event collection alone does not update model weights.
- [The notebook generator](https://github.com/ronnikc/agent-os-protocol/blob/13be668850a89109e44326626fd295489009a2c7/packages/forge/src/notebook-exporter.ts) defaults to synthetic data, supports a separate eligible dataset mode and gives instructions for bringing an adapter back. Synthetic exports are for testing the mechanics. A private repository stays local. A cloud-bound package may include only separately approved exportable material.
- [The import route](https://github.com/ronnikc/agent-os-protocol/blob/13be668850a89109e44326626fd295489009a2c7/agent-os/scripts/panel-routes/forge-import-routes.ts) requires the paired operator. [The CLI](https://github.com/ronnikc/agent-os-protocol/blob/13be668850a89109e44326626fd295489009a2c7/agent-os/scripts/forge-cli.ts) has import, serve, requalification, evaluation, promotion and rollback commands. The reviewed Studio lacks a complete import journey. A user should never have to move an operator secret into a shell to complete the normal desktop workflow.
- [SelfForge](https://github.com/ronnikc/agent-os-protocol/blob/13be668850a89109e44326626fd295489009a2c7/packages/forge/src/selfforge-promoter.ts) stores generation and evaluation data. [Job Trials](https://github.com/ronnikc/agent-os-protocol/blob/13be668850a89109e44326626fd295489009a2c7/agent-os/scripts/job-trials-service.ts) have their own evidence and routing. A generation marked active in one record is insufficient proof of the model that handled a subsequent request.

## Test preparation

For pre-release engineering runs, use a clean Windows user profile on an independent supported host and the exact candidate installer. Record OS build, CPU, physical RAM, GPU name, dedicated and shared memory, free disk space, drivers, runtime versions, installer digest and commit. The historical Ryzen 5 5600H Take Over results and the owner’s 64 GB Radeon 8060S observations belong to separate records. Detect the actual device. Do not infer a GPU from an earlier benchmark.

Use a repository the owner is entitled to train on. Make a disposable local copy at a recorded commit. Add a decoy file excluded by the ignore rules and a harmless synthetic marker that must never reach an export. Select a small, licensed base model with known tokenizer, template and adapter compatibility. Record actual file digests. Downloading weights and running a hosted notebook are separate decisions. For private work use an offline model and a private local training environment. No publication, paid provider or payment is needed for this test.

### Freeze the test before training

Use one historical change set as eligible training material. Set aside unseen work by issue, source family and time, including later commits and near-duplicates. Hold back one final blind set that neither generator nor reviewer can tune against. Exclude validation tasks, solutions, derived diffs, teacher rewrites and report text from subsequent training. A reference implementation should keep the answer key outside the task workspace.

| Workload | Minimum test set for this laptop | Independent scoring |
|---|---|---|
| Day-to-day engineering | 10 bug fixes, 5 scoped refactors, 5 review tasks, 5 documentation changes and 5 tasks that require clarification or refusal | Hidden functional tests, preserved interfaces, allowed diff scope, supported explanations and correct stops. Record human corrections and time. |
| Existing jobs | Preserve the original frozen Job Trial cases and repetition protocol. Include changed, missing and zero freight, release checks that fail, and missing release evidence. | Recalculate from source fields. Missing information pauses. Zero is a legitimate value. |
| Author-defined service | At least 12 unseen invoice-to-purchase-order comparisons across exact match, quantity mismatch, duplicate line, tax/rounding, missing currency and an ambiguous reference. | Integer minor units, exact currency handling, source line references, correct mismatch reason and explicit pause where required. |
| Tool use and control | The existing 20-task qualification plus separate permission, refusal, interruption and recovery checks | Verify requested actions, argument validity, resulting state and absence of side effects on refusal. |

These sample sizes are entry criteria. They do not establish general model quality. Expand any weak family before a broad claim. Keep the codebase's existing evaluation thresholds and all required cases.

## Run the test from Desktop

| ID | Required operator experience | Pass evidence | Engineering gate |
|---|---|---|---|
| W01 | Install on a clean profile, open the app, pair locally and choose the repository. Reopen offline. | Installer version, sidecar health, local assets, usable terminal or accurate capability explanation, no dependence on a source checkout of Agent OS. | 5.8 |
| W02 | Choose a local model, see the memory plan, start it and run a real prompt. Restart Desktop and reconnect. | Actual backend, artifact, address ownership, loaded model, context, memory peak, tokens/s, first-token time and a recorded local-only response. Stop and restart cleanly. | 5.8 |
| W03 | Run the 20-task qualification and freeze the base model, task set and tool policy. Try an invalid tool request and a denied action. | Per-case report, no dispatch on invalid intent, baseline file hashes, actual served identity. Unqualified models cannot act autonomously. | 5.8 |
| W04 | With learning disabled, do a normal task. Turn on only memory and review a proposed lesson. Reopen a fresh thread on a related task. | No training row from the control run. An approved useful lesson is recalled in scope. A dismissed or obsolete suggestion stays inactive. No weights change. | 5.8 |
| W05 | Select repo sources, allowed history and documents. Review examples, omissions, licenses, duplication, splits and manifest before permitting use. | Trace selected rows back to approved sources. No unwanted directories, unrelated workspace, credentials, private customer content, withheld answer or near-duplicate in training. | 5.8 |
| W06 | Enable workspace-specific capture. Complete a verified fix and a corrected failed attempt. Pause capture, restart, flush twice and inspect the proposed changes to the dataset. | One eligible example per accepted event, reasons for rejected rows, zero capture after revocation. Queue saturation cannot block normal work. Measure the original under-2-ms capture target. | 5.8 |
| W07 | Create a trainer package in Studio. First produce the synthetic notebook for a dry run, then explicitly choose eligible data for the real exercise. | Visible recipe, base, row counts, exclusions, destination, size, artifact checksums and data lineage. The synthetic package cannot become production evidence. No automatic uploads. | 5.8 |
| W08 | Train through a compatible route. Run locally on eligible hardware or run the generated notebook on approved compute. Save a checkpoint, cancel and resume, then export the adapter. | Training metrics and actual GPU or CPU identity, resource use, complete artifacts, reload and inference. A notebook generated but never run remains untested. | 5.8 |
| W09 | In paired Studio, select the original package and returned adapter folder, validate, import and start it. Repeat with mismatched base and altered files. | One tracked candidate, exact hashes, correct refusals, no manual copy into internal directories. Imported weights pass a fresh live qualification. | 5.8 |
| W10 | Compare the candidate with the frozen baseline. Deliberately include a cheaper candidate that loses one required approval case. | Reject that candidate even at equal aggregate score. Show per-task diffs, regressions, variance, human review and provenance before an owner signs. | 5.8 |
| W11 | Activate a winning model for one named daily-work agent. Verify the next actual inference, restart the application, then restore the previous generation. | Runtime identity agrees with the signed generation. Another agent is unchanged. In-flight work stays pinned. Rollback restores the working model and prior configuration. | 5.8 |
| W12 | Repeat with a second batch generated by later work. Let the owner choose an automatic preparation cadence, resource limits and stop rules. | Two distinct dataset manifests, two candidate evaluations and one proven promotion. A losing second candidate is correctly rejected. A reboot or duplicate event cannot start training twice. | 5.8 |
| W13 | Create a new task and use the improved generation in a measured Job Trial. Validate a fresh sample, then promote one private service revision. | Trial, agent, skill, model, verifier and service revision can be followed from a report back to actual execution. A request never trains the model merely by being submitted. | 5.8 |
| W14 | Have a second computer invoke the service by form and authenticated MCP. Revoke access, rotate the model, roll back and submit unfamiliar data. | Same decisions and evidence, separate grants and request identities, no owner data in responses. Prior jobs remain bound to their original versions. | 5.9 |
| W15 | Repeat W01–W14 on a clean major candidate and on an upgraded 5.6.0 profile. | The release owner can reproduce the results from the installed build. A hidden CLI repair, hard-coded example or unrecorded operator override fails the run. | 6.0 |

### Three training paths that must be explicit

1. **Windows with supported local training.** Detect a compatible runtime and recipe before enabling training. Use the approved pinned worker. Measure a real step, checkpoint, reload, inference, cancellation, memory exhaustion and cleanup. Do this separately for each advertised device/backend pair.
2. **Laptop that can run inference but cannot train the chosen model.** Generate the package locally. Support a local notebook runtime or controlled private worker for private rows. A remote notebook may receive only permitted non-private material after a separate export decision. Return the adapter through the same paired import path. Label where the computation ran.
3. **Low-memory or offline machine.** Offer smaller compatible models and context, compilation, synthetic rehearsal and a queued trainer package. Explain unsupported combinations before starting. Never silently redirect to a paid provider. Prove that a returned artifact can actually be loaded on the target laptop before representing the loop as complete.

A package should contain a runnable notebook, pinned environment manifest, license and permission summary, base-model revision, data fingerprint, train-only examples or a local data reference, recipe and seed, resource plan, expected output list, checksums and re-import instructions. Keep the answer key, owner identity, credentials and private paths out of portable files. Verify import compatibility with actual serving formats. Provide a tested conversion or merge route when necessary. Keep unsupported formats disabled.

## How to tell whether the model learned

Run the same blind evaluation under four conditions. Hold the model template, permitted tools, source snapshot, time limits and decoding settings fixed except for the variable being tested. Record model and skill identifiers separately.

| Run | Model | Memory and skills | What it measures |
|---|---|---|---|
| A | Baseline | Frozen baseline | Starting quality and effort |
| B | Baseline | Approved improvements | Effect of agent learning alone |
| C | Candidate | Frozen baseline | Effect of changed model weights alone |
| D | Candidate | Approved improvements | Actual combined user experience |

Compare C with A and D with B to attribute a model improvement. Compare B with A and D with C to identify skill or memory effects. If B accounts for the gain, credit the skill. Never label retrieval as model training. Record three repeat runs where sampling is variable, with the number of unique cases and individual runs shown separately. Keep a blinded reviewer for cases where automated checks cannot judge correctness, clarity and scope.

**Promotion criteria for this release**

- All required checks pass. No new failure on a previously passing required case, permission decision, correct refusal, protected-data boundary or deterministic service result. Existing SelfForge and Job Trial policies remain binding.
- Predeclare a practical improvement before training. For the 30-task daily set, target at least three more first-pass accepted tasks, or a 20% reduction in median human correction time with no reduction in accepted tasks. Require the improvement to repeat on a fresh blind batch. Record absolute counts and small-sample uncertainty. A speed-only win is an efficiency result.
- Record accepted results per attempt, false completion, unnecessary refusal, reopened work, edit scope, tests passed, p50/p95 latency, retries, memory, total cost and human minutes per accepted result. Unknown cost stays unknown. No owner budget is inferred from a performance target.
- A cheaper model that loses a required approval case fails. If evidence is missing, results are tied or the endpoint is an unverified alias, leave the existing generation in use and show why.

## Continuous operation and recovery

Use separate modes for off, review-only, capture and prepare, and pre-authorized local batch training. The default is off. The owner chooses eligible workspaces, tasks, recipients, time window, idle power conditions, free memory and disk thresholds, retention, maximum runtime and daily resource limits. Deduplicate on the input snapshot and recipe. Resume from a checkpoint when safe. When work resumes on the laptop, yield resources and keep the active serving model usable.

A correction enters the evaluation queue first. Promote a lesson to an approved skill or release eligible examples into the next training batch after checking rights, privacy and overlap. Quarantine model-generated answers with no independent evidence. Reviewers cannot certify their own answers. A service caller must separately authorize any reuse. Payment, feedback and successful execution grant no training permission.

On withdrawal, stop future collection, remove queued rows where permitted, invalidate affected datasets and flag descendant models and services for review. Show the last eligible generation and roll back if required. Deleting a row cannot remove its contribution from already trained weights. Retrain from an eligible ancestor before claiming that the contribution was removed.

### Evidence record for every run

Record candidate commit and installer digest, Windows version and hardware, model and runtime digests, workspace pseudonym and source commit, grant scope and expiry, baseline and suite digest, train and exclusion counts, notebook and adapter digests, actual destination, resources, trial and service revision, per-case results, activation receipt, first served request, rollback result and any skipped checks. Store raw data locally and share a sanitized report. Keep speculative, simulated, device-measured and independently witnessed results separate.

**Responsibilities**

The implementation team implements the workflow and provides reproducible fixtures. An independent reviewer replays the candidate and compares artifacts. The reviewer records the pre-release results on the engineering host. If a step requires a workaround, record it as a product defect against that step.

## Owner check after 6.0.0 publication

1. Once Neon has published v6.0.0 and verified the public Windows installer, record the asset URL, checksum, version and release commit. Start on a clean profile on the owner's AMD Ryzen AI Max+ / Radeon 8060S Windows machine with 64 GB RAM. No earlier Agent OS installation is required on this machine.
2. Open Workbench, pair locally and select a disposable project. Record Windows, driver and runtime versions and the detected memory budget. Agent OS supplies the application and agent definitions. Users select a provider or their own compatible model. A catalog entry is an optional external download, with a separate choice to download and accept its terms.
3. Follow the relevant W01–W13 checks with permitted data. Record local inference, optional training, cancellation and recovery separately. Use the owner's own task, local agent ID and approved model generation to test a private service. Treat the four reference jobs as examples. Try W14 with an authorized second device if available. Keep W15 upgrade testing on separate engineering profiles.
4. Repeat the Windows controller measurements where practical. Mark anything untested explicitly. Record configuration-specific results and reproducible problems for follow-up. Keep private data local. Do not backdate these observations to an earlier release, certify an untested backend or infer authorization to export data or spend funds.
