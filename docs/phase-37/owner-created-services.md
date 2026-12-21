<!-- SPDX-License-Identifier: Apache-2.0 -->
<!-- Copyright (c) 2026 R Digital -->

# Create a private service with your own agent

Start with a task you want to delegate. Give your agent a local ID, define the output a caller needs and decide what evidence will establish a correct result. The four reference jobs in the [trial matrix](sprint-37.6.6.md) are examples. You can create a different job without changing Agent OS.

This guide covers tool-free draft reports on one local installation. Each caller needs a separate grant. A workspace agent ID identifies the agent whose model you tested. It confers no signing rights, wallet access, training consent or public listing.

## 1. Choose the trained agent

1. Pair the operator in Workbench and open the intended workspace. In **Forge Studio**, use an approved generation from your evaluated training run. An exported notebook or an imported candidate still needs qualification, evaluation and approval before use.
2. Choose the generation's saved **Server profile for local agents** before starting its managed server. Run one matching server. Use the supported native model template.
3. Under **Set up my local agent**, enter your own **Local agent ID** and select the **Approved generation**. Choose **Verify and bind agent**. Record the generation and model digest.
4. Try a **Private task** first. Inspect the receipt for the expected artifact and profile. If verification fails, check the selected workspace, server, model and profile before retrying.

## 2. Describe the service

Open **Test this job** and expand **Author a job**. Start from the blank form. Give the job its own name and ID. The job ID identifies the work and its revision history. You can test more than one agent for the same job.

For example, a warehouse owner wants a dispatch slip that extracts the bay and pickup time from a note. Use a job ID such as `dispatch-slip`. Ask the agent to return the two labelled values exactly. Add a second field and enter the following synthetic example.

| Source field | Output field | Value type | Source label | Synthetic value |
|---|---|---|---|---|
| note | bay | Labelled text | Bay | A1 |
| note | time | Labelled text | Time | 14:30 |

The builder combines the two lines in one document. A missing, empty or repeated label pauses the check. An invented value fails. Each label must precede a colon on a separate line. Label matching ignores case. The verifier compares the extracted text exactly after trimming the surrounding spaces. The source limit is 65,536 characters.

You can also copy specific text, integer and Boolean fields. The rule editor supports bounded checks for totals, ranges, uniqueness, joins and references. Keep instructions and examples safe to share. **Build my draft**, **Validate and preview**, then **Save draft**. Check each rule and its expected result. An imported definition starts untrusted. It carries no grant, history or qualification.

## 3. Test with unfamiliar input

Choose **Use saved revision in measured trial**. Replace the sample with fresh data. For this job, try the following input.

```json
{"note":"Tracking 54321\nTime: 09:30\nBay: W8"}
```

Expect the output fields `bay` and `time` to contain `W8` and `09:30`. Repeat with the bay missing, repeated and changed. Inspect the decisions and required checks. No service should be recommended on ambiguous evidence.

Enter the ID from Forge Studio under **Use my trained agent** and choose **Verify agent**. Set the comparison model and costs, then **Run measured trial**. Check the actual winner and its revision. If a different candidate wins, sharing that result would use the other candidate. Revisit your agent or the job and rerun the trial before proceeding.

## 4. Grant access to the measured service

Choose a service slug and set explicit per-call and daily caps under Spend Control. Select **Share as a service**. The new revision starts staged. In **Shared Services**, choose **Validate latest**, inspect the result and **Promote validated** only when satisfied.

Issue a separate grant for an intended caller. Use the caller form or authenticated MCP with unfamiliar input. Verify the result, usage and revision. Revoke the grant and confirm another request is refused. Keep grants out of logs, screenshots, public examples and exported definitions.

After changing the job, model or binding, run another measured trial and validate a new service revision. An unavailable or changed local generation cannot silently substitute another model. Pause a problematic service, reconcile outstanding usage and restore a previously validated revision with its matching model before reopening access.

## Preparing later training data

In Forge Studio, **Prepare learning batches on a schedule** checks for newly approved local data while Panel is running. Choose an interval, a minimum count of new examples and a daily preparation limit. Save the schedule before issuing new local training grants pinned to a dataset, model and recipe. Explicitly approve the dataset's permitted uses and select the eligible sources. A capture grant alone cannot authorize training.

Refresh the list and review the selected split and exclusions. The new-example count controls preparation. A separately started training run uses the eligible training split, which can include previously seen rows. Review the full selection. Turning off the schedule stops pending preparations. Cancel a running job separately or revoke its grant. Training, evaluation, deployment and sharing each need their own decision.

For installed release evidence, follow [Windows learning acceptance](windows-learning-acceptance.md). A scripted model can verify the flow. Model quality requires independently scored tasks on the actual runtime.
