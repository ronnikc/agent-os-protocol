<!-- SPDX-License-Identifier: Apache-2.0 -->

# Sprint 8.2.0 — Live DAG Gantt, Smart Kanban & Sprint Wave Preview (`AO-8C`)

## Goal
Turn Gantt, Kanban, and Sprint Planner into a unified live execution planner aware of `docs/phase-*/`, `depends_on` DAG links, parallel execution waves, SmartDispatcher routing, Run Traces, and Maker-Checker handoffs.

## Deliverables
1. Multi-source `getGanttData()` in `agent-os/scripts/agent-os-panel-server.ts` + pure-Node phase/DAG parser (`packages/protocol-core/src/gantt-dag.ts`): discovers `agent-os/planning.json`, `docs/phase-*/`, legacy `docs/product/phases/`, and live tasks; computes DAG dependency graph, blocked tasks, and topological parallel waves.
2. Upgraded `agent-os-panel/tabs/gantt.js`: search/status filter bar, DAG dependency & wave pills, blocked-task highlights, and 1-click **Launch Sprint in Loop Mode**.
3. Upgraded `agent-os-panel/tabs/tasks.js` & `sprint.js`: HTML5 drag-and-drop Kanban columns, filter bar (search/agent/priority), DAG chips, **Auto-Assign (SmartDispatcher)** button calling `/api/coordination/dispatch`, Task Detail **Maker-Checker Handoff Review**, and Sprint Planner pre-flight **Parallel Wave & Scope Conflict Preview**.
4. Verification script `agent-os/scripts/verify-planning-ui.ts` (`npm run verify-planning-ui`, in `verify-all`).
