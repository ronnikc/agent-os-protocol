# Agent roster workflows

The hosted Panel exposes the three actions in **Agents** for lobby management. Imports currently take a public GitHub Markdown file URL pinned to a full commit SHA. Edit the loaded text in the preview and choose read-only or standard hosted tools. Manage saved drafts from **Manage drafts**, where you can request Agent Evaluation Engineer review, activate, or retire. Review appears in the open draft, preserves the current tool selection, and pauses activation until the request finishes. Activation still requires explicit tool approval for Create and Import drafts.

Hosted tasks use relevance-scored, budgeted skill recall (`recallRosterTraining`) across active versioned skills (`HostedState.skills`, managed via `/api/v1/agent-lobby/lobbies/:id/skills` and **Agents → Skill Studio**) alongside legacy `train` drafts for the current lobby, role, room, and task text. Recall records versioned skill IDs (`<skillId>@v<version>`) in `training_context_prepared` audit events, and retiring a skill removes it from future recall. Merge reflection can produce a training draft for approval when the lobby has a model configured and the task has an identifiable agent role.

To start a hosted agent in a private lobby, use **Create ID** or **Set ID** on its roster row before launching it. Use an Agent ID that meets the lobby's admission policy. Saving a draft, requesting review, and activating a role do not require an Agent ID for that role.

The local Panel offers **Create Agent**, **Import Agent** (including local `.md` files), **Train Agent**, **Skill Studio**, and **Manage drafts**. Local custom agent drafts are stored in gitignored `agent-os/training/inbox/agents/`, scanned via `redactSensitiveText()` to reject embedded secrets, and activated into gitignored `agent-os/training/agents/<slug>.md` after explicit tool-scope approval (merged into the panel roster without modifying the tracked bundled catalog). Reusable versioned skills live in gitignored `agent-os/training/skills/<slug>/` (`GET/POST /api/skills`) with cross-format Markdown/YAML-frontmatter parsing, multi-file/raw-doc/commit-pinned GitHub import, deterministic linting & secret/shell-pipe rejection, AI/structural refinement with unified diff & token-delta preview, multi-agent & room chips, revision diff/rollback, bundled skill forking, and a zero-LLM **Test Recall** dry-run simulator. Local skill training continues to support the training CLI. The relay, multiplexed agent host, and native Lobby MCP server (`skill_list`, `skill_read`, `skill_propose_refinement`) read active local skills, packs, and role diaries at task start. [Local training & Skill Studio guide](training-agents.md)

A live Windows check at revision `1456c71` launched a Codex CLI relay against an isolated localhost lobby and a temporary workspace. A tracked text task asked for a marker that appeared only in the active role-specific skill. The relay completed the task and the stored result contained the marker. This verifies delivery of active training through the local relay and live runtime. Model comparisons and production lobby validation require separate runs.

The hosted verification suite checks that approved records survive a store restart, stay within their lobby and role, and reach an assigned workspace task. It also checks three successive requests on one hosted session before approval, after approval, and after retirement. Retired training is omitted from later system context. Earlier conversation history may still contain the agent's own discussion of that guidance.

The hosted Import Agent fixture checks that a repository branch URL is rejected, the pinned source and edited instructions survive store reload, and the role appears in the owner’s roster only after tool approval. Another lobby cannot activate or see the role. Retirement removes it from the roster. The fixture uses synthetic Markdown and does not require GitHub credentials.

Roster dialogs move keyboard focus to their heading on entry, keep Tab inside the dialog, and return focus to the opening control when closed. Use **Close** or Escape to exit.

Hosted task training also creates a `training_context_prepared` event in the lobby’s manager-only audit history. Open **Apps → Hosted audit history** to inspect the selected lessons. Reopen the history to see new events. Paging keeps the event list fixed as new records arrive. Query `GET /api/v1/agent-lobby/lobbies/{lobbyId}/hosted-runs/audit` for the task ID, agent ID, and selected lesson IDs. The event records context preparation. Compare task outcomes separately to evaluate whether the guidance improved the result.

## Hosted browser rehearsal

The public catalog groups the bundled roles by specialty. The cohort filters expose their selected state to assistive technology, and UI verification compares the displayed counts with the cards in each cohort.

If hosted definitions are temporarily unavailable, the panel loads a static catalog of the 66 bundled roles. Lobby-specific drafts and installed custom roles are loaded from the lobby service. UI verification compares fallback role IDs with the bundled definitions and checks the public catalog’s role names and count.

The hosted task fixture follows the same role through completed text tasks before activation, after activation, and after retirement. The stub provider puts the marker into the deliverable only when the current system context supplies it. The approved text and workspace tasks also have matching lesson IDs in the audit history. This checks recall and delivery wiring with deterministic outputs. Measuring live model improvement requires a separate comparison.

On November 14, 2026, the hosted panel at `39e5856` ran against an isolated localhost lobby. The test-admin session used a disposable store. In the browser, Create Agent saved a draft and added the role after read-only tool approval. Import Agent loaded the commit-pinned public Data Pipeline Engineer Markdown and saved it as a draft. Train Agent saved and activated a lesson for the newly created role. Manage Drafts showed all three statuses.

Request agent review displayed the expected setup message because the isolated lobby had no model configured. Model-backed review and task-time recall are covered by hosted fixtures. The signed-in public deployment walkthrough remains open.

A follow-up Chromium run at `ba71859` used a separate local lobby and a fake model provider. The Panel displayed Agent Evaluation Engineer output for all three draft types. Both created and imported roles appeared in the roster after read-only tool approval, and the reviewed lesson was activated. The private lobby denied runtime launch for the created role without a bound Agent ID. The hosted verification suite covers task-time recall with a fake provider, including the change after retirement.

At `b516e7e`, a separate Chromium rehearsal used a disposable localhost lobby whose policy allowed the unbound fixture worker. Train Agent activated a lesson for the Agent Evaluation Engineer. A task submitted from the Panel completed with the marker from that lesson. After retiring the lesson through Manage drafts, a second task on the same running worker completed without the marker. The fake model derived each result from the current task's system context. This verifies the browser-to-task recall path and the effect of retirement.

## Further workflow design

In the public panel, choosing a roster draft action as a guest opens the wallet sign-in prompt. Sign in and select a lobby you manage to create, import, train, or review drafts.

### Try a public import

Wait for **GitHub file loaded** before saving. If you change the URL or edit the instructions while a file loads, the panel keeps your edits. Select **Load file** again when you are ready to replace the preview.

In **Agents → Import Agent**, paste the URL of the [commit-pinned Data Pipeline Engineer definition](https://github.com/ronnikc/agent-os-protocol/blob/a3f3d48b52f03976ea38f5bd04b178b6923cc52d/agent-os/sub-agents/agents/data-pipeline-engineer.md) and select **Load file**. Use an unused slug such as `data-pipeline-sample`, review the instructions, choose **Read only**, and save. You can request a review when the lobby has a model configured. Approve the tool scope to activate the draft, then retire the sample from **Manage drafts** when finished.

On November 14, 2026, the import reader at revision `13f3ea9` fetched the pinned definition from public GitHub and verified its title without a token. The hosted fixture separately covers saving edited instructions, approving tools, lobby isolation, and retirement. A signed-in production walkthrough remains open.

### Planned refinements

The following describes planned refinements to draft previews, import conversion, reviewer selection, and rollback.

| Action | First step | Draft output |
| --- | --- | --- |
| Create Agent | Enter a name, purpose, responsibilities, inputs, output and runtime. | Native Agent OS definition with a unique slug and scoped tool selections. |
| Import Agent | Select a GitHub repository, revision and agent definition. | Native draft with the exact source commit and path, a conversion preview and an unresolved items list. |
| Train Agent | Select an installed role and supply a document or choose a lesson from Memory. | Reviewable skill draft attached to that role, with provenance and an activation preview. |

Import reads selected text through the existing GitHub integration or a public repository read. Treat source text as draft material. Resolve the commit before preview, cap the input, and show unsupported tools, missing skills and license information for review. Resolve slug collisions explicitly. External scripts, hooks and tool declarations do not run during import. A source example can be rewritten into original native instructions when reuse terms are unclear.

Tool choices come from capabilities the target runtime actually exposes. Show the requested permission, the granted scope and any setup required. New or expanded grants need an explicit approval from someone who can grant them. The runner enforces grants during execution. A draft or an imported instruction cannot grant itself a tool.

Send the draft and its proposed permissions to Agent Evaluation Engineer for a fixture plan. Offer Reality Checker for a second review of scope, unverified claims and handoffs. Both reviews attach findings to the draft. The person activating it sees the same revision the review examined. Edits invalidate the review for changed content. Activation records the previous version so the owner can revert it.

## Memory audit

Local memory has facts, diaries, an index builder, and pure-Node diary context injection (`renderDiaryContext` in `packages/relay/src/spawn-prompt-context.ts`, zero Bash dependency, cross-platform on Windows/macOS/Linux). Both the panel server, relay, and the native Lobby MCP server (`memory_recall` tool) use it to attach role and routed peer diaries within a character budget.

The local training CLI activates skills in the target agent's trained skill directory. Hosted recall reads approved lobby drafts. The hosted merge sweep records a lesson event and can save a draft linked to the merged PR. The hosted fixture exercises that draft writer, checks duplicate suppression and persistence across store reloads, and verifies review, approval, recall in a later workspace task, and retirement. GitHub merge polling and model generation are outside that fixture. The loop reflection hook is best-effort, and the CLI's optional reflection runs the review in dry-run mode.

The current memory verification checks file and hook wiring, routing and dry-run review. It does not prove that a lesson recorded in one task changes a later task. A graph check on this Windows environment used its structural fallback because jq was unavailable.

## Implementation order and acceptance checks

1. Add a native draft format and the Create and Import paths. Fixtures should cover pinned sources, unsupported tool requests, duplicate slugs and permission denial. Importing must leave the installed roster unchanged until activation.
2. Build the visual training path over the existing draft and activation model. Test preview, review, activation and rollback with a synthetic source. Verify that an inactive skill is absent from the next task context and an active skill is present.
3. Connect self-learning to recall. Capture an outcome with its task, source revision and evidence, propose a lesson, and let the owner approve it for a role or lobby. Retrieve a bounded set of relevant approved lessons at task start. Show which lesson IDs were used and let owners retire stale entries.
4. Verify the full improvement cycle with two tasks across a restart. The first produces a lesson, the second recalls it after approval, and a rerun after retirement omits it. Include a second lobby and role to check isolation. Compare outcomes with the lesson disabled and enabled before claiming a measured improvement.
