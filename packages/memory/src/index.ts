// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

export {
  buildDependencyGraph,
  computeBlastRadius,
  type BlastRadiusResult,
  type DependencyGraphSnapshot,
  type GraphEdge,
  type GraphEdgeKind,
} from './dependency-graph.js';

export {
  MemoryStore,
  type AddMemoryInput,
  type AppendFactInput,
  type ContradictionPair,
  type EpisodeOutcome,
  type FailureEpisode,
  type MemoryEntry,
  type MemoryKind,
  type RecordFailureEpisodeInput,
  type TemporalFact,
} from './sqlite-memory-store.js';

export {
  recallForTask,
  type HybridRecallRequest,
  type HybridRecallResult,
  type ScoredMemory,
} from './hybrid-recall.js';
