// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Multi-Source Gantt Phase Discovery, Task DAG Topological Waves & Scope Conflict Analyzer
 * (Phase 8 Sprint 8.2.0)
 *
 * Discovers project phases across:
 *   1. `agent-os/planning.json`
 *   2. `docs/phase-*` directories (parsing README.md & sprint-*.md)
 *   3. Legacy `docs/product/phases/phase-*`
 *   4. Live tasks merged with `depends_on` DAG links, blocked flags, and parallel execution waves.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface DagTaskNode {
  id: string;
  title: string;
  status?: string;
  assignedTo?: string;
  dependsOn?: string[];
  scopePaths?: string[];
}

export interface DagWaveAnalysis {
  waves: string[][];
  waveByTaskId: Record<string, number>;
  blockedByTaskId: Record<string, string[]>;
  hasCycle: boolean;
  cycleTaskIds: string[];
  scopeConflicts: Array<{ taskA: string; taskB: string; overlappingPath: string }>;
}

function pathsOverlap(a: string, b: string): boolean {
  const na = a.replace(/\\/g, '/').replace(/\/\*+$/, '').replace(/\/+$/, '');
  const nb = b.replace(/\\/g, '/').replace(/\/\*+$/, '').replace(/\/+$/, '');
  if (!na || !nb) return false;
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

export function computeTaskDagWaves(tasks: DagTaskNode[]): DagWaveAnalysis {
  const byId = new Map<string, DagTaskNode>();
  for (const t of tasks) byId.set(t.id, t);

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  const blockedByTaskId: Record<string, string[]> = {};

  for (const t of tasks) {
    const deps = (t.dependsOn ?? []).filter((d) => d !== t.id && byId.has(d));
    inDegree.set(t.id, deps.length);
    for (const d of deps) {
      const list = dependents.get(d) ?? [];
      list.push(t.id);
      dependents.set(d, list);
    }
    const incompleteDeps = deps.filter((d) => {
      const depStatus = (byId.get(d)?.status || 'pending').toLowerCase();
      return depStatus !== 'done' && depStatus !== 'complete' && depStatus !== 'completed';
    });
    if (incompleteDeps.length > 0) {
      blockedByTaskId[t.id] = incompleteDeps;
    }
  }

  const waves: string[][] = [];
  const waveByTaskId: Record<string, number> = {};
  const processed = new Set<string>();
  let frontier = tasks.filter((t) => (inDegree.get(t.id) ?? 0) === 0).map((t) => t.id);

  while (frontier.length > 0) {
    const waveNum = waves.length + 1;
    waves.push([...frontier]);
    const nextFrontier: string[] = [];
    for (const id of frontier) {
      processed.add(id);
      waveByTaskId[id] = waveNum;
      for (const child of dependents.get(id) ?? []) {
        const nextDeg = (inDegree.get(child) ?? 1) - 1;
        inDegree.set(child, nextDeg);
        if (nextDeg === 0) nextFrontier.push(child);
      }
    }
    frontier = nextFrontier;
  }

  const cycleTaskIds = tasks.filter((t) => !processed.has(t.id)).map((t) => t.id);
  const hasCycle = cycleTaskIds.length > 0;

  // Detect file-scope overlaps among tasks scheduled in the SAME parallel wave
  const scopeConflicts: DagWaveAnalysis['scopeConflicts'] = [];
  for (const waveIds of waves) {
    for (let i = 0; i < waveIds.length; i++) {
      const a = byId.get(waveIds[i]);
      if (!a?.scopePaths?.length) continue;
      for (let j = i + 1; j < waveIds.length; j++) {
        const b = byId.get(waveIds[j]);
        if (!b?.scopePaths?.length) continue;
        for (const pa of a.scopePaths) {
          for (const pb of b.scopePaths) {
            if (pathsOverlap(pa, pb)) {
              scopeConflicts.push({ taskA: a.id, taskB: b.id, overlappingPath: pa });
            }
          }
        }
      }
    }
  }

  return { waves, waveByTaskId, blockedByTaskId, hasCycle, cycleTaskIds, scopeConflicts };
}

export interface GanttTaskEntry {
  id?: string;
  title: string;
  done: boolean;
  status?: string;
  assignedTo?: string;
  dependsOn?: string[];
  blockedBy?: string[];
  wave?: number;
}

export interface GanttSprintEntry {
  id: string;
  title: string;
  status: string;
  file?: string;
  taskCount: number;
  tasksDone: number;
  tasks: GanttTaskEntry[];
}

export interface GanttPhaseEntry {
  id: string;
  name: string;
  status: string;
  sprintCount: number;
  completedSprints: number;
  source: string;
  sprints: GanttSprintEntry[];
}

export interface WorkspaceGanttResult {
  phases: GanttPhaseEntry[];
  dagSummary: {
    totalTasks: number;
    totalWaves: number;
    blockedCount: number;
    hasCycle: boolean;
    scopeConflictsCount: number;
  };
  workspaceName: string;
}

function parseMarkdownSprint(filePath: string, fallbackId: string, phaseCompleted: boolean): GanttSprintEntry {
  let content = '';
  try {
    content = readFileSync(filePath, 'utf8');
  } catch {
    content = '';
  }
  const heading = content.match(/^#\s+(.+)$/m)?.[1]?.trim() || fallbackId;
  const tasks: GanttTaskEntry[] = [];

  for (const line of content.split(/\r?\n/)) {
    const checkMatch = line.match(/^\s*[-*]\s+\[([ xX])\]\s+(.+)$/);
    if (checkMatch) {
      tasks.push({
        title: checkMatch[2].trim(),
        done: phaseCompleted || checkMatch[1].toLowerCase() === 'x',
      });
      continue;
    }
    const numMatch = line.match(/^\s*\d+\.\s+(.+)$/);
    if (numMatch && tasks.length < 25) {
      tasks.push({
        title: numMatch[1].replace(/\*\*/g, '').trim().slice(0, 140),
        done: phaseCompleted,
      });
    }
  }

  const tasksDone = tasks.filter((t) => t.done).length;
  const status = phaseCompleted
    ? 'complete'
    : tasks.length > 0 && tasksDone === tasks.length
      ? 'complete'
      : tasksDone > 0
        ? 'in-progress'
        : 'planned';

  return {
    id: fallbackId,
    title: heading,
    status,
    file: filePath,
    taskCount: tasks.length,
    tasksDone,
    tasks,
  };
}

function scanPhaseDir(baseDir: string, sourceLabel: string): GanttPhaseEntry[] {
  if (!existsSync(baseDir)) return [];
  const entries = readdirSync(baseDir)
    .filter((d) => /^phase-\d+$/i.test(d))
    .filter((d) => {
      try { return statSync(join(baseDir, d)).isDirectory(); } catch { return false; }
    })
    .sort((a, b) => Number(a.replace(/\D+/g, '')) - Number(b.replace(/\D+/g, '')));

  const phases: GanttPhaseEntry[] = [];
  for (const dirName of entries) {
    const phaseDir = join(baseDir, dirName);
    const readmePath = join(phaseDir, 'README.md');
    let phaseName = dirName.replace(/^phase-/i, 'Phase ');
    let phaseStatus = 'planned';
    if (existsSync(readmePath)) {
      const md = readFileSync(readmePath, 'utf8');
      const h1 = md.match(/^#\s+(.+)$/m)?.[1]?.trim();
      if (h1) phaseName = h1;
      if (/\*\*Status\*\*[^\n]*(Complete|Shipped|Delivered|Done)/i.test(md) || existsSync(join(phaseDir, 'release-evidence.md'))) {
        phaseStatus = 'complete';
      } else if (/\*\*Status\*\*[^\n]*(Active|In Progress)/i.test(md)) {
        phaseStatus = 'in-progress';
      }
    }

    const sprintFiles = readdirSync(phaseDir)
      .filter((f) => /^sprint-.*\.md$/i.test(f))
      .sort();

    const sprints = sprintFiles.map((f) =>
      parseMarkdownSprint(join(phaseDir, f), f.replace(/\.md$/i, ''), phaseStatus === 'complete'),
    );
    const completedSprints = sprints.filter((s) => s.status === 'complete').length;
    if (phaseStatus === 'planned' && sprints.length > 0 && completedSprints === sprints.length) {
      phaseStatus = 'complete';
    }

    phases.push({
      id: dirName.toLowerCase(),
      name: phaseName,
      status: phaseStatus,
      sprintCount: sprints.length,
      completedSprints,
      source: sourceLabel,
      sprints,
    });
  }
  return phases;
}

export function discoverWorkspacePhases(
  workspaceRoot: string,
  liveTasks: DagTaskNode[] = [],
): WorkspaceGanttResult {
  const rootAbs = resolve(workspaceRoot);
  const workspaceName = rootAbs.split(/[\\/]/).filter(Boolean).pop() || rootAbs;
  const phases: GanttPhaseEntry[] = [];
  const seenIds = new Set<string>();

  // 1. agent-os/planning.json if present
  const planningJsonPath = join(rootAbs, 'agent-os', 'planning.json');
  if (existsSync(planningJsonPath)) {
    try {
      const parsed = JSON.parse(readFileSync(planningJsonPath, 'utf8')) as { phases?: GanttPhaseEntry[] };
      if (Array.isArray(parsed?.phases)) {
        for (const p of parsed.phases) {
          if (p?.id && !seenIds.has(p.id)) {
            seenIds.add(p.id);
            phases.push({ ...p, source: 'planning.json' });
          }
        }
      }
    } catch {
      // Ignore malformed planning.json
    }
  }

  // 2. docs/phase-* (modern Phase 3..8 layout)
  for (const p of scanPhaseDir(join(rootAbs, 'docs'), 'docs/phase-*')) {
    if (!seenIds.has(p.id)) {
      seenIds.add(p.id);
      phases.push(p);
    }
  }

  // 3. Legacy docs/product/phases/phase-*
  for (const p of scanPhaseDir(join(rootAbs, 'docs', 'product', 'phases'), 'docs/product/phases')) {
    if (!seenIds.has(p.id)) {
      seenIds.add(p.id);
      phases.push(p);
    }
  }

  // 4. Analyze live tasks DAG & parallel waves
  const dag = computeTaskDagWaves(liveTasks);
  if (liveTasks.length > 0) {
    const liveTaskItems: GanttTaskEntry[] = liveTasks.map((t) => {
      const st = (t.status || 'pending').toLowerCase();
      return {
        id: t.id,
        title: t.title,
        done: st === 'done' || st === 'complete' || st === 'completed',
        status: st,
        assignedTo: t.assignedTo,
        dependsOn: t.dependsOn,
        blockedBy: dag.blockedByTaskId[t.id],
        wave: dag.waveByTaskId[t.id],
      };
    });
    const doneCount = liveTaskItems.filter((t) => t.done).length;
    phases.unshift({
      id: 'live-tasks',
      name: 'Live Execution Queue (DAG & Parallel Waves)',
      status: doneCount === liveTaskItems.length ? 'complete' : 'in-progress',
      sprintCount: Math.max(1, dag.waves.length),
      completedSprints: 0,
      source: 'live-tasks',
      sprints: dag.waves.length > 0
        ? dag.waves.map((waveIds, idx) => {
            const items = waveIds
              .map((id) => liveTaskItems.find((t) => t.id === id))
              .filter((x): x is GanttTaskEntry => Boolean(x));
            const waveDone = items.filter((i) => i.done).length;
            return {
              id: `wave-${idx + 1}`,
              title: `Wave ${idx + 1} (${items.length} parallel task${items.length === 1 ? '' : 's'})`,
              status: waveDone === items.length ? 'complete' : waveDone > 0 ? 'in-progress' : 'planned',
              taskCount: items.length,
              tasksDone: waveDone,
              tasks: items,
            };
          })
        : [{
            id: 'live-backlog',
            title: 'Active Tasks',
            status: 'in-progress',
            taskCount: liveTaskItems.length,
            tasksDone: doneCount,
            tasks: liveTaskItems,
          }],
    });
  }

  return {
    phases,
    dagSummary: {
      totalTasks: liveTasks.length,
      totalWaves: dag.waves.length,
      blockedCount: Object.keys(dag.blockedByTaskId).length,
      hasCycle: dag.hasCycle,
      scopeConflictsCount: dag.scopeConflicts.length,
    },
    workspaceName,
  };
}
