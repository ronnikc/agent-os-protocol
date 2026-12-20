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
  rankByHybridRelevance,
  recallForTask,
  type HybridRankCandidate,
  type HybridRankedItem,
  type HybridRecallRequest,
  type HybridRecallResult,
  type ScoredMemory,
} from './hybrid-recall.js';

export {
  OutcomeTelemetryStore,
  type ModelPairingRecommendation,
  type OutcomeRecord,
  type OutcomeRecordInput,
  type OutcomeStatus,
  type PerformanceScorecard,
} from './outcome-telemetry.js';

export {
  LESSON_QUARANTINED_CODE,
  SelfLearningEngine,
  listBundledAgentSlugs,
  resolveOwnersForPath,
  type LearningEventInput,
  type LessonDecisionAction,
  type LessonProposalInput,
  type LessonRecord,
  type LessonStatus,
  type ProposalStatus,
  type SkillPatchProposal,
  type StoredEvalCase,
} from './self-learning-engine.js';

export {
  COMPACT_CHAIN_BREAK_PREVENTED,
  MemoryCompactError,
  buildChainedTraceEntries,
  compactTraceChain,
  computeChainedTraceHash,
  deduplicateMemoryEntries,
  verifyTraceHashChain,
  type ChainedTraceEntry,
  type CompactableMemoryItem,
  type CompactionAnchorRecord,
  type MemoryDedupeResult,
  type TraceCompactionResult,
} from './memory-compactor.js';
