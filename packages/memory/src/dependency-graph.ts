// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Pure-Node Cross-Platform Static Dependency Graph & Blast-Radius Analyzer.
 *
 * Scans JS/TS/Rust/Markdown relative imports & workspace package references with
 * zero bash or `jq` dependencies so Windows, macOS, Linux, and Desktop workspaces
 * all compute accurate 1-hop / 2-hop impact graphs.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, posix, relative, resolve, sep } from 'node:path';

export type GraphEdgeKind = 'import' | 'reference' | 'test_of' | 'owned_by';

export interface GraphEdge {
  sourceFile: string;
  targetFile: string;
  edgeKind: GraphEdgeKind;
  updatedAt: string;
}

export interface DependencyGraphSnapshot {
  generatedAt: string;
  rootDir: string;
  nodeCount: number;
  edgeCount: number;
  edges: GraphEdge[];
}

export interface BlastRadiusResult {
  seedFiles: string[];
  impacted: Array<{ file: string; hop: number; via: string; direction: 'downstream' | 'upstream' }>;
  allFiles: string[];
}

const DEFAULT_IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'target',
  '.agent-os',
  '.next',
  'coverage',
  '.turbo',
  '__pycache__',
]);

const CODE_EXTS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.jsx']);
const MD_EXTS = new Set(['.md']);
const RUST_EXTS = new Set(['.rs']);

function toPosix(p: string): string {
  return p.split(sep).join('/');
}

function collectFiles(rootDir: string, maxFiles: number): string[] {
  const results: string[] = [];
  const absRoot = resolve(rootDir);

  function walk(dir: string): void {
    if (results.length >= maxFiles) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (entry.isDirectory()) {
        if (DEFAULT_IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        walk(join(dir, entry.name));
      } else if (entry.isFile()) {
        const ext = extname(entry.name).toLowerCase();
        if (CODE_EXTS.has(ext) || MD_EXTS.has(ext) || RUST_EXTS.has(ext)) {
          results.push(toPosix(relative(absRoot, join(dir, entry.name))));
        }
      }
    }
  }

  walk(absRoot);
  return results.sort();
}

function resolveCandidateFile(absRoot: string, fromRel: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const fromDir = posix.dirname(fromRel);
  const rawJoined = posix.normalize(posix.join(fromDir, spec));
  if (rawJoined.startsWith('..')) return null;

  const withoutJs = rawJoined.replace(/\.(?:js|mjs|cjs)$/i, '');
  const candidates = [
    rawJoined,
    `${rawJoined}.ts`,
    `${rawJoined}.tsx`,
    `${rawJoined}.js`,
    `${rawJoined}.mjs`,
    `${withoutJs}.ts`,
    `${withoutJs}.tsx`,
    `${withoutJs}.js`,
    `${withoutJs}.mjs`,
    `${rawJoined}/index.ts`,
    `${rawJoined}/index.js`,
    `${rawJoined}/index.mjs`,
  ];

  for (const cand of candidates) {
    const abs = join(absRoot, cand);
    try {
      if (existsSync(abs) && statSync(abs).isFile()) {
        return cand;
      }
    } catch {
      /* ignore */
    }
  }
  return null;
}

function extractWorkspacePackageMap(absRoot: string): Map<string, string> {
  const map = new Map<string, string>();
  const packagesDir = join(absRoot, 'packages');
  if (!existsSync(packagesDir)) return map;
  try {
    for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgJsonPath = join(packagesDir, entry.name, 'package.json');
      if (!existsSync(pkgJsonPath)) continue;
      try {
        const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { name?: string; main?: string };
        if (pkg.name) {
          const entryRel = posix.join('packages', entry.name, (pkg.main || 'src/index.ts').replace(/^\.\//, ''));
          if (existsSync(join(absRoot, entryRel))) {
            map.set(pkg.name, entryRel);
          }
        }
      } catch {
        /* ignore invalid pkg */
      }
    }
  } catch {
    /* ignore */
  }
  return map;
}

/**
 * Scan a workspace directory and build a deterministic static dependency graph.
 */
export function buildDependencyGraph(
  rootDir: string,
  options: { maxFiles?: number; maxFileBytes?: number; writeJsonPath?: string } = {},
): DependencyGraphSnapshot {
  const absRoot = resolve(rootDir);
  const maxFiles = options.maxFiles ?? 4000;
  const maxFileBytes = options.maxFileBytes ?? 512 * 1024;
  const files = collectFiles(absRoot, maxFiles);
  const workspaceMap = extractWorkspacePackageMap(absRoot);
  const now = new Date().toISOString();
  const edgeMap = new Map<string, GraphEdge>();

  const addEdge = (sourceFile: string, targetFile: string, edgeKind: GraphEdgeKind) => {
    if (!targetFile || sourceFile === targetFile) return;
    const key = `${sourceFile}|${targetFile}|${edgeKind}`;
    if (!edgeMap.has(key)) {
      edgeMap.set(key, { sourceFile, targetFile, edgeKind, updatedAt: now });
    }
  };

  const importRe = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|(?:require|import)\(\s*['"]([^'"]+)['"]\s*\)/g;
  const mdLinkRe = /\[[^\]]+\]\(([^)#\s]+)\)/g;
  const rustModRe = /^\s*(?:pub\s+)?mod\s+([a-zA-Z0-9_]+)\s*;/gm;

  for (const relFile of files) {
    const absFile = join(absRoot, relFile);
    let content = '';
    try {
      const st = statSync(absFile);
      if (st.size > maxFileBytes) continue;
      content = readFileSync(absFile, 'utf8');
    } catch {
      continue;
    }

    const ext = extname(relFile).toLowerCase();
    const isTestFile = /(?:^|\/)(?:verify-|test-)|\.test\.[cm]?[jt]sx?$/i.test(relFile);

    if (CODE_EXTS.has(ext)) {
      importRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = importRe.exec(content)) !== null) {
        const spec = m[1] || m[2];
        if (!spec) continue;
        if (spec.startsWith('.')) {
          const resolved = resolveCandidateFile(absRoot, relFile, spec);
          if (resolved) addEdge(relFile, resolved, isTestFile ? 'test_of' : 'import');
        } else if (workspaceMap.has(spec)) {
          addEdge(relFile, workspaceMap.get(spec)!, isTestFile ? 'test_of' : 'import');
        }
      }
    } else if (MD_EXTS.has(ext)) {
      mdLinkRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = mdLinkRe.exec(content)) !== null) {
        const href = m[1];
        if (!href || /^(?:https?:|mailto:|file:|#)/i.test(href)) continue;
        const normalizedHref = href.startsWith('.') ? href : `./${href}`;
        const resolved = resolveCandidateFile(absRoot, relFile, normalizedHref);
        if (resolved) addEdge(relFile, resolved, 'reference');
      }
    } else if (RUST_EXTS.has(ext)) {
      rustModRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = rustModRe.exec(content)) !== null) {
        const modName = m[1];
        const dir = posix.dirname(relFile);
        for (const cand of [posix.join(dir, `${modName}.rs`), posix.join(dir, modName, 'mod.rs')]) {
          if (existsSync(join(absRoot, cand))) {
            addEdge(relFile, cand, 'import');
            break;
          }
        }
      }
    }
  }

  const edges = [...edgeMap.values()].sort((a, b) =>
    a.sourceFile.localeCompare(b.sourceFile) ||
    a.targetFile.localeCompare(b.targetFile) ||
    a.edgeKind.localeCompare(b.edgeKind),
  );

  const snapshot: DependencyGraphSnapshot = {
    generatedAt: now,
    rootDir: toPosix(absRoot),
    nodeCount: files.length,
    edgeCount: edges.length,
    edges,
  };

  if (options.writeJsonPath) {
    mkdirSync(dirname(options.writeJsonPath), { recursive: true });
    writeFileSync(options.writeJsonPath, JSON.stringify(snapshot, null, 2) + '\n', 'utf8');
  }

  return snapshot;
}

/**
 * Compute 1-hop..maxHops bidirectional blast radius (downstream importers + upstream imports).
 */
export function computeBlastRadius(
  edges: Array<{ sourceFile: string; targetFile: string }>,
  changedFiles: string[],
  maxHops = 2,
): BlastRadiusResult {
  const forward = new Map<string, string[]>();
  const reverse = new Map<string, string[]>();
  for (const e of edges) {
    const f = forward.get(e.sourceFile) ?? [];
    f.push(e.targetFile);
    forward.set(e.sourceFile, f);
    const r = reverse.get(e.targetFile) ?? [];
    r.push(e.sourceFile);
    reverse.set(e.targetFile, r);
  }

  const seeds = changedFiles.map((f) => f.replace(/\\/g, '/').replace(/^\.\//, ''));
  const visited = new Set<string>(seeds);
  const impacted: BlastRadiusResult['impacted'] = [];

  let frontier = seeds.map((file) => ({ file, hop: 0 }));
  while (frontier.length > 0) {
    const next: Array<{ file: string; hop: number }> = [];
    for (const current of frontier) {
      if (current.hop >= maxHops) continue;
      // Downstream dependents (files importing current.file)
      for (const dep of reverse.get(current.file) ?? []) {
        if (visited.has(dep)) continue;
        visited.add(dep);
        impacted.push({ file: dep, hop: current.hop + 1, via: current.file, direction: 'downstream' });
        next.push({ file: dep, hop: current.hop + 1 });
      }
      // Upstream dependencies (files imported by current.file)
      for (const up of forward.get(current.file) ?? []) {
        if (visited.has(up)) continue;
        visited.add(up);
        impacted.push({ file: up, hop: current.hop + 1, via: current.file, direction: 'upstream' });
        next.push({ file: up, hop: current.hop + 1 });
      }
    }
    frontier = next;
  }

  impacted.sort((a, b) => a.hop - b.hop || a.file.localeCompare(b.file));
  return {
    seedFiles: seeds,
    impacted,
    allFiles: [...new Set([...seeds, ...impacted.map((i) => i.file)])].sort(),
  };
}
