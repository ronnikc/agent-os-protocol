#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Pure-Node dependency graph builder CLI (replaces bash/jq graph-update.sh on Windows/macOS/Linux).
 * Scans workspace imports/links and writes `agent-os/graph.json`.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, posix, relative, resolve, sep } from 'node:path';

const IGNORED = new Set([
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

function toPosix(p) {
  return p.split(sep).join('/');
}

function collectFiles(absRoot, maxFiles = 4000) {
  const out = [];
  function walk(dir) {
    if (out.length >= maxFiles) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= maxFiles) break;
      if (e.isDirectory()) {
        if (IGNORED.has(e.name) || e.name.startsWith('.')) continue;
        walk(join(dir, e.name));
      } else if (e.isFile()) {
        const ext = extname(e.name).toLowerCase();
        if (CODE_EXTS.has(ext) || MD_EXTS.has(ext) || RUST_EXTS.has(ext)) {
          out.push(toPosix(relative(absRoot, join(dir, e.name))));
        }
      }
    }
  }
  walk(absRoot);
  return out.sort();
}

function resolveRel(absRoot, fromRel, spec) {
  if (!spec.startsWith('.')) return null;
  const joined = posix.normalize(posix.join(posix.dirname(fromRel), spec));
  if (joined.startsWith('..')) return null;
  const noJs = joined.replace(/\.(?:js|mjs|cjs)$/i, '');
  for (const c of [joined, `${joined}.ts`, `${joined}.tsx`, `${joined}.js`, `${joined}.mjs`, `${noJs}.ts`, `${noJs}.tsx`, `${joined}/index.ts`, `${joined}/index.js`]) {
    const abs = join(absRoot, c);
    try { if (existsSync(abs) && statSync(abs).isFile()) return c; } catch { /* ignore */ }
  }
  return null;
}

export function rebuildGraphJson(rootDir = process.cwd(), outPath = join(rootDir, 'agent-os', 'graph.json')) {
  const absRoot = resolve(rootDir);
  const files = collectFiles(absRoot);
  const pkgMap = new Map();
  const pkgsDir = join(absRoot, 'packages');
  if (existsSync(pkgsDir)) {
    for (const d of readdirSync(pkgsDir, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const pJson = join(pkgsDir, d.name, 'package.json');
      if (!existsSync(pJson)) continue;
      try {
        const p = JSON.parse(readFileSync(pJson, 'utf8'));
        if (p.name) {
          const rel = posix.join('packages', d.name, (p.main || 'src/index.ts').replace(/^\.\//, ''));
          if (existsSync(join(absRoot, rel))) pkgMap.set(p.name, rel);
        }
      } catch { /* ignore */ }
    }
  }

  const now = new Date().toISOString();
  const edgeMap = new Map();
  const add = (sourceFile, targetFile, edgeKind) => {
    if (!targetFile || sourceFile === targetFile) return;
    const k = `${sourceFile}|${targetFile}|${edgeKind}`;
    if (!edgeMap.has(k)) edgeMap.set(k, { sourceFile, targetFile, edgeKind, updatedAt: now });
  };

  const importRe = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|(?:require|import)\(\s*['"]([^'"]+)['"]\s*\)/g;
  const mdLinkRe = /\[[^\]]+\]\(([^)#\s]+)\)/g;
  const rustModRe = /^\s*(?:pub\s+)?mod\s+([a-zA-Z0-9_]+)\s*;/gm;

  for (const rel of files) {
    let text = '';
    try {
      const st = statSync(join(absRoot, rel));
      if (st.size > 512 * 1024) continue;
      text = readFileSync(join(absRoot, rel), 'utf8');
    } catch { continue; }
    const ext = extname(rel).toLowerCase();
    const isTest = /(?:^|\/)(?:verify-|test-)|\.test\.[cm]?[jt]sx?$/i.test(rel);
    if (CODE_EXTS.has(ext)) {
      importRe.lastIndex = 0;
      let m;
      while ((m = importRe.exec(text)) !== null) {
        const spec = m[1] || m[2];
        if (!spec) continue;
        if (spec.startsWith('.')) {
          const target = resolveRel(absRoot, rel, spec);
          if (target) add(rel, target, isTest ? 'test_of' : 'import');
        } else if (pkgMap.has(spec)) {
          add(rel, pkgMap.get(spec), isTest ? 'test_of' : 'import');
        }
      }
    } else if (MD_EXTS.has(ext)) {
      mdLinkRe.lastIndex = 0;
      let m;
      while ((m = mdLinkRe.exec(text)) !== null) {
        const href = m[1];
        if (!href || /^(?:https?:|mailto:|file:|#)/i.test(href)) continue;
        const target = resolveRel(absRoot, rel, href.startsWith('.') ? href : `./${href}`);
        if (target) add(rel, target, 'reference');
      }
    } else if (RUST_EXTS.has(ext)) {
      rustModRe.lastIndex = 0;
      let m;
      while ((m = rustModRe.exec(text)) !== null) {
        const dir = posix.dirname(rel);
        for (const c of [posix.join(dir, `${m[1]}.rs`), posix.join(dir, m[1], 'mod.rs')]) {
          if (existsSync(join(absRoot, c))) { add(rel, c, 'import'); break; }
        }
      }
    }
  }

  const edges = [...edgeMap.values()];
  const snapshot = { generatedAt: now, nodeCount: files.length, edgeCount: edges.length, edges };
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(snapshot, null, 2) + '\n', 'utf8');
  return snapshot;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'))) {
  const snap = rebuildGraphJson();
  console.log(`build-graph-node: ${snap.nodeCount} nodes, ${snap.edgeCount} edges → agent-os/graph.json`);
}
