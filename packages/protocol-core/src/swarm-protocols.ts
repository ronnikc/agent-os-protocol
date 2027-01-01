// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 59 / Sprint 59.0.2 (`V9-17`) — Declarative Multi-Topology Swarm Protocols &
 * Cryptographically Verified Consensus over the Budgeted Swarm Message Bus.
 *
 * Security, Parsing & Consensus Invariants:
 * 1. Bounded data-only YAML parser (`parseSwarmProtocolYaml`) enforces `swarm-protocol/v1`
 *    closed allowlist with zero eval and zero third-party YAML deps — rejecting unknown fields,
 *    duplicate keys, anchors (`&`), aliases (`*`), merge keys (`<<`), custom tags (`!`/`!!`),
 *    multi-document streams, and unbounded expansion (`<= 64 KiB`, depth `<= 8`).
 * 2. Real declarative runners for all 4 topologies (`hierarchical`, `peer_to_peer`,
 *    `adversarial_debate` PRO vs CON + independent judge, `self_organizing`) built directly on
 *    `SwarmMessageBus`.
 * 3. Per-round frozen canonical tuple `(runId, roundNumber, protocol, question, evidenceRevision,
 *    options, roster, distinctPrincipals, judgeEligibility, quorum, tieRule, timeoutRule)` bound
 *    via SHA-256 `roundTupleDigest` into every Ed25519-authenticated vote.
 * 4. Fails closed on forged/untrusted votes (`403 FORGED_VOTE_REJECTED`), self-votes
 *    (`403 SELF_VOTE_FORBIDDEN`), alias voting by two agents mapped to one principal
 *    (`403 ALIAS_VOTE_FORBIDDEN`), cross-round replay (`409 VOTE_ROUND_REPLAY`), stale evidence
 *    (`409 VOTE_STALE_EVIDENCE`), and conflicted judges (`403 JUDGE_CONFLICT_FORBIDDEN`).
 * 5. Explicitly reports missing quorum (`unresolved_no_quorum`), ties (`unresolved_tie` /
 *    `escalate_human`), timeouts (`unresolved_timeout`), and all dissenting votes (`dissent[]`).
 *    Bus delivery logs NEVER count as votes (`busMessagesNeverCountAsVotes: true`).
 * 6. Switching topology (`switchProtocol`) NEVER expands permissions (`403 PERMISSION_EXPANSION_FORBIDDEN`)
 *    and NEVER resets spent bus messages, bytes, cost, or reservations (`spentBudgetPreserved: true`).
 * 7. Deterministic zero-key 3-protocol comparison executes all 3 topologies on identical inputs,
 *    limits, and evidence while strictly labeling `scripted_offline_fixture` vs `live_model_run`.
 */

import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
} from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
} from 'node:fs';
import { join } from 'node:path';
import { canonicalDecisionJson } from './decision-receipts.js';
import {
  SwarmMessageBus,
  SwarmMessageBusError,
  commitSwarmState,
  validateBudgetLimits,
  assertSafeSwarmBusStorageDir,
  type SwarmBusBudgetLimits,
  type SwarmRuntimePolicy,
  type SwarmBusSendInput,
  type SwarmBusSendResult,
  type SwarmBusSnapshot,
  type SwarmChannelKind,
} from './swarm-message-bus.js';

export const SWARM_PROTOCOL_SCHEMA_VERSION = 'swarm-protocol/v1' as const;
export const SWARM_PROTOCOL_VOTE_DOMAIN = 'agent-os/swarm-protocol-vote/v1' as const;
export const SWARM_PROTOCOL_STATE_SCHEMA = 'agent-os/swarm-protocol-state/v1' as const;

export const MAX_PROTOCOL_YAML_BYTES = 65_536;
export const MAX_PROTOCOL_YAML_LINES = 1_000;
export const MAX_PROTOCOL_YAML_DEPTH = 8;
export const MAX_PROTOCOL_YAML_COLLECTION_ITEMS = 256;

export type SwarmProtocolKind =
  | 'hierarchical'
  | 'peer_to_peer'
  | 'adversarial_debate'
  | 'self_organizing';

export type SwarmExecutionMode = 'scripted_offline_fixture' | 'live_model_run';

export type SwarmRosterRole =
  | 'lead'
  | 'sub_manager'
  | 'specialist'
  | 'peer'
  | 'advocate_pro'
  | 'advocate_con'
  | 'judge'
  | 'blackboard_worker';

export type SwarmTieRule =
  | 'unresolved_tie'
  | 'escalate_human'
  | 'independent_judge_tiebreak';

export type SwarmTimeoutRule = 'unresolved_timeout' | 'escalate_human';

export type SwarmConsensusOutcome =
  | 'consensus_reached'
  | 'consensus_reached_via_judge_tiebreak'
  | 'unresolved_no_quorum'
  | 'unresolved_tie'
  | 'unresolved_timeout'
  | 'unresolved_missing_judge'
  | 'escalate_human';

export type SwarmProtocolErrorCode =
  | 'PROTOCOL_YAML_TOO_LARGE'
  | 'PROTOCOL_YAML_SYNTAX'
  | 'PROTOCOL_YAML_UNSAFE_FEATURE'
  | 'PROTOCOL_YAML_EXPANSION_FORBIDDEN'
  | 'PROTOCOL_YAML_DUPLICATE_KEY'
  | 'PROTOCOL_YAML_UNKNOWN_FIELD'
  | 'PROTOCOL_UNSUPPORTED_VERSION'
  | 'PROTOCOL_INVALID_SPEC'
  | 'PROTOCOL_RUN_NOT_FOUND'
  | 'PROTOCOL_RUN_ALREADY_EXISTS'
  | 'PROTOCOL_STATE_TAMPERED'
  | 'PERMISSION_EXPANSION_FORBIDDEN'
  | 'FORGED_VOTE_REJECTED'
  | 'SELF_VOTE_FORBIDDEN'
  | 'ALIAS_VOTE_FORBIDDEN'
  | 'MESSAGE_ROUND_MISMATCH'
  | 'VOTE_ROUND_REPLAY'
  | 'VOTE_STALE_EVIDENCE'
  | 'VOTE_TUPLE_MISMATCH'
  | 'JUDGE_CONFLICT_FORBIDDEN'
  | 'VOTE_INVALID_OPTION'
  | 'ROUND_TIMEOUT'
  | 'ROUND_ALREADY_FINALIZED';

export class SwarmProtocolError extends Error {
  constructor(
    public readonly code: SwarmProtocolErrorCode,
    message: string,
    public readonly status: number = 400,
    public readonly details?: Record<string, unknown>,
  ) {
    super(`${code}: ${message}`);
    this.name = 'SwarmProtocolError';
  }
}

export interface SwarmProtocolRosterEntry {
  agentId: string;
  principalId: string;
  role: SwarmRosterRole;
  reportsTo?: string;
  conflictWithOptions?: string[];
}

export interface SwarmProtocolChannelSpec {
  channelId: string;
  kind: SwarmChannelKind;
  writers: string[];
  readers: string[];
}

export interface SwarmProtocolConsensusConfig {
  quorum: number;
  tieRule: SwarmTieRule;
  timeoutRule: SwarmTimeoutRule;
  judgeRequired: boolean;
  forbidSelfVote?: boolean;
}

export interface SwarmProtocolSpec {
  schemaVersion: typeof SWARM_PROTOCOL_SCHEMA_VERSION;
  name: string;
  protocol: SwarmProtocolKind;
  executionMode: SwarmExecutionMode;
  question: string;
  evidenceRevision: string;
  options: string[];
  budgets: SwarmBusBudgetLimits;
  roster: SwarmProtocolRosterEntry[];
  channels: SwarmProtocolChannelSpec[];
  consensus: SwarmProtocolConsensusConfig;
}

export interface FrozenRoundTuple {
  runId: string;
  roundNumber: number;
  protocol: SwarmProtocolKind;
  question: string;
  evidenceRevision: string;
  options: string[];
  roster: SwarmProtocolRosterEntry[];
  distinctPrincipals: string[];
  eligibleVoterPrincipals: string[];
  judgeEligibility: {
    required: boolean;
    eligibleJudgePrincipals: string[];
    excludedConflictPrincipals: string[];
  };
  quorum: number;
  tieRule: SwarmTieRule;
  timeoutRule: SwarmTimeoutRule;
  forbidSelfVote: boolean;
  openedAt: string;
  expiresAt: string;
  expiresAtMs: number;
}

export interface SignedProtocolVoteInput {
  voterAgentId: string;
  voterPrincipalId: string;
  roundNumber: number;
  roundTupleDigest: string;
  evidenceRevision: string;
  optionId: string;
  nonce: string;
  rationale: string;
  signatureBase64: string;
}

export interface VerifiedProtocolVote {
  voteId: string;
  voterAgentId: string;
  voterPrincipalId: string;
  voterRole: SwarmRosterRole;
  roundNumber: number;
  roundTupleDigest: string;
  evidenceRevision: string;
  optionId: string;
  nonce: string;
  rationale: string;
  signatureBase64: string;
  verifiedAt: string;
}

export interface SwarmRoundDissent {
  voterAgentId: string;
  voterPrincipalId: string;
  voterRole: SwarmRosterRole;
  optionId: string;
  rationale: string;
}

export interface SwarmRoundConsensusResult {
  runId: string;
  roundNumber: number;
  protocol: SwarmProtocolKind;
  roundTupleDigest: string;
  evidenceRevision: string;
  outcome: SwarmConsensusOutcome;
  winnerOptionId: string | null;
  quorumRequired: number;
  validDistinctVotes: number;
  tally: Record<string, number>;
  dissent: SwarmRoundDissent[];
  judgeVoteOptionId: string | null;
  busMessagesNeverCountAsVotes: true;
  authorityBoundary: 'recommendation-only-human-approval-required';
  finalizedAt: string;
}

export interface SwarmProtocolRoundState {
  roundNumber: number;
  tuple: FrozenRoundTuple;
  roundTupleDigest: string;
  optionAuthorsByOption: Record<string, string[]>;
  votes: VerifiedProtocolVote[];
  rejectedVoteAttempts: Array<{ at: string; voterAgentId: string; code: SwarmProtocolErrorCode; reason: string }>;
  finalized: SwarmRoundConsensusResult | null;
}

export interface ProtocolSwitchRecord {
  at: string;
  fromProtocol: SwarmProtocolKind;
  toProtocol: SwarmProtocolKind;
  spentMessagesBefore: number;
  spentBytesBefore: number;
  spentCostBefore: number;
  permissionsExpanded: false;
  spentBudgetPreserved: true;
}

export interface SwarmProtocolRunPublicSummary {
  runId: string;
  name: string;
  protocol: SwarmProtocolKind;
  executionMode: SwarmExecutionMode;
  question: string;
  evidenceRevision: string;
  options: string[];
  currentRoundNumber: number;
  currentRoundTupleDigest: string;
  busSnapshot: SwarmBusSnapshot;
  rounds: SwarmProtocolRoundState[];
  protocolSwitches: ProtocolSwitchRecord[];
  authorityBoundary: 'recommendation-only-human-approval-required';
  busMessagesNeverCountAsVotes: true;
}

export interface ThreeProtocolComparisonEntry {
  protocol: SwarmProtocolKind;
  runId: string;
  executionMode: SwarmExecutionMode;
  outcome: SwarmConsensusOutcome;
  winnerOptionId: string | null;
  validDistinctVotes: number;
  quorumRequired: number;
  dissentCount: number;
  dissent: SwarmRoundDissent[];
  tally: Record<string, number>;
  messageCount: number;
  totalBytes: number;
  refusalCount: number;
  spentCostMicroUsd: number;
  logRootHash: string;
  roundTupleDigest: string;
  topologyHighlights: string[];
}

export interface ThreeProtocolComparisonReport {
  schemaVersion: typeof SWARM_PROTOCOL_SCHEMA_VERSION;
  executionMode: 'scripted_offline_fixture';
  question: string;
  evidenceRevision: string;
  options: string[];
  identicalInputsDigest: string;
  costUsd: 0;
  defaultSpendMode: 'Browse only · $0';
  authorityBoundary: 'recommendation-only-human-approval-required';
  busMessagesNeverCountAsVotes: true;
  results: ThreeProtocolComparisonEntry[];
  generatedAt: string;
}

const VALID_PROTOCOLS = new Set<SwarmProtocolKind>([
  'hierarchical',
  'peer_to_peer',
  'adversarial_debate',
  'self_organizing',
]);
const VALID_MODES = new Set<SwarmExecutionMode>(['scripted_offline_fixture', 'live_model_run']);
const VALID_ROLES = new Set<SwarmRosterRole>([
  'lead',
  'sub_manager',
  'specialist',
  'peer',
  'advocate_pro',
  'advocate_con',
  'judge',
  'blackboard_worker',
]);
const VALID_TIE_RULES = new Set<SwarmTieRule>([
  'unresolved_tie',
  'escalate_human',
  'independent_judge_tiebreak',
]);
const VALID_TIMEOUT_RULES = new Set<SwarmTimeoutRule>(['unresolved_timeout', 'escalate_human']);

const ROOT_ALLOWED_KEYS = new Set([
  'schemaVersion',
  'name',
  'protocol',
  'executionMode',
  'question',
  'evidenceRevision',
  'options',
  'budgets',
  'roster',
  'channels',
  'consensus',
]);
const BUDGET_ALLOWED_KEYS = new Set([
  'maxMessagesPerAgent',
  'maxRunMessages',
  'maxBytesPerMessage',
  'maxBytesPerAgent',
  'maxRunBytes',
  'maxFanOutPerMessage',
  'maxRounds',
  'maxQueueDepthPerRecipient',
  'maxTotalQueueDepth',
  'maxWallTimeMs',
  'maxConcurrentInferenceSlots',
  'maxMeteredCostMicroUsd',
]);
const ROSTER_ALLOWED_KEYS = new Set(['agentId', 'principalId', 'role', 'reportsTo', 'conflictWithOptions']);
const CHANNEL_ALLOWED_KEYS = new Set(['channelId', 'kind', 'writers', 'readers']);
const CONSENSUS_ALLOWED_KEYS = new Set(['quorum', 'tieRule', 'timeoutRule', 'judgeRequired', 'forbidSelfVote']);

function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

// =============================================================================
// 1. Bounded Data-Only YAML Parser (`swarm-protocol/v1`)
// =============================================================================

interface YamlLine {
  lineNumber: number;
  indent: number;
  text: string;
}

function stripYamlComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]!))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function assertSafeYamlRawLine(line: string, lineNumber: number): void {
  if (/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(line)) {
    throw new SwarmProtocolError(
      'PROTOCOL_YAML_UNSAFE_FEATURE',
      `Unsafe control character on YAML line ${lineNumber}.`,
      400,
    );
  }
  const leadingTabs = /^\t+/.exec(line);
  if (leadingTabs) {
    throw new SwarmProtocolError(
      'PROTOCOL_YAML_SYNTAX',
      `Tab indentation is forbidden on YAML line ${lineNumber}.`,
      400,
    );
  }
  const trimmed = stripYamlComment(line).trim();
  if (!trimmed) return;
  if (trimmed === '...' || (trimmed === '---' && lineNumber > 1)) {
    throw new SwarmProtocolError(
      'PROTOCOL_YAML_UNSAFE_FEATURE',
      `Multi-document YAML streams are forbidden (line ${lineNumber}).`,
      400,
    );
  }
  // Check outside quotes for anchors (&), aliases (*), tags (!), merge keys (<<:)
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let bracketCount = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '[' || ch === '{') {
      bracketCount++;
      if (bracketCount > 16) {
        throw new SwarmProtocolError(
          'PROTOCOL_YAML_EXPANSION_FORBIDDEN',
          `Unbounded inline YAML nesting refused on line ${lineNumber}.`,
          400,
        );
      }
    }
    const prev = i === 0 ? ' ' : trimmed[i - 1]!;
    if ((ch === '&' || ch === '*') && (i === 0 || /[\s,:\[{]/.test(prev))) {
      throw new SwarmProtocolError(
        'PROTOCOL_YAML_EXPANSION_FORBIDDEN',
        `YAML anchors and aliases ("${ch}") are forbidden on line ${lineNumber}.`,
        400,
      );
    }
    if (ch === '!' && (i === 0 || /[\s,:\[{]/.test(prev))) {
      throw new SwarmProtocolError(
        'PROTOCOL_YAML_UNSAFE_FEATURE',
        `Custom YAML tags ("!") are forbidden on line ${lineNumber}.`,
        400,
      );
    }
    if (ch === '<' && trimmed.slice(i, i + 3) === '<<:') {
      throw new SwarmProtocolError(
        'PROTOCOL_YAML_EXPANSION_FORBIDDEN',
        `YAML merge key ("<<:") is forbidden on line ${lineNumber}.`,
        400,
      );
    }
  }
}

function parseYamlScalar(raw: string, lineNumber: number): unknown {
  const s = raw.trim();
  if (s === '') return '';
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if (/^-?\d+$/.test(s)) {
    const n = Number.parseInt(s, 10);
    if (!Number.isSafeInteger(n)) {
      throw new SwarmProtocolError('PROTOCOL_YAML_SYNTAX', `Integer out of safe range on line ${lineNumber}.`, 400);
    }
    return n;
  }
  if (s.startsWith('"')) {
    if (!s.endsWith('"') || s.length < 2) {
      throw new SwarmProtocolError('PROTOCOL_YAML_SYNTAX', `Unterminated double-quoted string on line ${lineNumber}.`, 400);
    }
    try {
      return JSON.parse(s);
    } catch {
      throw new SwarmProtocolError('PROTOCOL_YAML_SYNTAX', `Invalid quoted string escape on line ${lineNumber}.`, 400);
    }
  }
  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2) {
      throw new SwarmProtocolError('PROTOCOL_YAML_SYNTAX', `Unterminated single-quoted string on line ${lineNumber}.`, 400);
    }
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith('[') && s.endsWith(']')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    if (inner.includes('[') || inner.includes('{')) {
      throw new SwarmProtocolError(
        'PROTOCOL_YAML_EXPANSION_FORBIDDEN',
        `Nested inline collections are forbidden on line ${lineNumber}.`,
        400,
      );
    }
    const parts: string[] = [];
    let cur = '';
    let inS = false;
    let inD = false;
    let esc = false;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i]!;
      if (inD) {
        cur += ch;
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inD = false;
        continue;
      }
      if (inS) {
        cur += ch;
        if (ch === "'") inS = false;
        continue;
      }
      if (ch === '"') {
        inD = true;
        cur += ch;
      } else if (ch === "'") {
        inS = true;
        cur += ch;
      } else if (ch === ',') {
        parts.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
    parts.push(cur);
    if (parts.length > MAX_PROTOCOL_YAML_COLLECTION_ITEMS) {
      throw new SwarmProtocolError('PROTOCOL_YAML_EXPANSION_FORBIDDEN', `Inline list exceeds ${MAX_PROTOCOL_YAML_COLLECTION_ITEMS} items.`, 400);
    }
    return parts.map((p) => parseYamlScalar(p, lineNumber));
  }
  if (s.startsWith('{') || s.startsWith('[')) {
    throw new SwarmProtocolError(
      'PROTOCOL_YAML_EXPANSION_FORBIDDEN',
      `Inline flow object/unclosed collection forbidden on line ${lineNumber}.`,
      400,
    );
  }
  return s;
}

function splitKeyValue(text: string, lineNumber: number): { key: string; valueRaw: string } | null {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === ':' && (i === text.length - 1 || /\s/.test(text[i + 1]!))) {
      const keyRaw = text.slice(0, i).trim();
      const valueRaw = text.slice(i + 1).trim();
      if (!keyRaw) {
        throw new SwarmProtocolError('PROTOCOL_YAML_SYNTAX', `Empty key on line ${lineNumber}.`, 400);
      }
      const key =
        (keyRaw.startsWith('"') && keyRaw.endsWith('"')) || (keyRaw.startsWith("'") && keyRaw.endsWith("'"))
          ? String(parseYamlScalar(keyRaw, lineNumber))
          : keyRaw;
      if (Object.hasOwn(Object.prototype, key)) throw new SwarmProtocolError('PROTOCOL_YAML_UNKNOWN_FIELD', 'Invalid field name.', 400);
      return { key, valueRaw };
    }
  }
  return null;
}

function parseYamlNode(lines: YamlLine[], startIdx: number, expectedIndent: number, depth: number): { value: unknown; nextIdx: number } {
  if (depth > MAX_PROTOCOL_YAML_DEPTH) {
    throw new SwarmProtocolError(
      'PROTOCOL_YAML_EXPANSION_FORBIDDEN',
      `YAML nesting depth exceeds ${MAX_PROTOCOL_YAML_DEPTH}.`,
      400,
    );
  }
  if (startIdx >= lines.length) {
    return { value: {}, nextIdx: startIdx };
  }
  const first = lines[startIdx]!;
  if (first.indent < expectedIndent) {
    return { value: null, nextIdx: startIdx };
  }
  const baseIndent = first.indent;

  // Block sequence
  if (first.text === '-' || first.text.startsWith('- ')) {
    const arr: unknown[] = [];
    let i = startIdx;
    while (i < lines.length) {
      const cur = lines[i]!;
      if (cur.indent < baseIndent) break;
      if (cur.indent > baseIndent) {
        throw new SwarmProtocolError('PROTOCOL_YAML_SYNTAX', `Unexpected indentation in list on line ${cur.lineNumber}.`, 400);
      }
      if (!(cur.text === '-' || cur.text.startsWith('- '))) break;
      if (arr.length >= MAX_PROTOCOL_YAML_COLLECTION_ITEMS) {
        throw new SwarmProtocolError('PROTOCOL_YAML_EXPANSION_FORBIDDEN', `YAML list exceeds ${MAX_PROTOCOL_YAML_COLLECTION_ITEMS} items.`, 400);
      }
      const remainder = cur.text === '-' ? '' : cur.text.slice(2).trim();
      if (!remainder) {
        const child = parseYamlNode(lines, i + 1, baseIndent + 1, depth + 1);
        arr.push(child.value);
        i = child.nextIdx;
      } else {
        const inlineKv = splitKeyValue(remainder, cur.lineNumber);
        if (inlineKv) {
          // Inline map item starting on the same line as `- `
          const obj: Record<string, unknown> = Object.create(null);
          const itemIndent = baseIndent + 2;
          if (inlineKv.valueRaw === '') {
            const child = parseYamlNode(lines, i + 1, itemIndent + 1, depth + 1);
            obj[inlineKv.key] = child.value;
            i = child.nextIdx;
          } else {
            obj[inlineKv.key] = parseYamlScalar(inlineKv.valueRaw, cur.lineNumber);
            i++;
          }
          // Parse subsequent keys at indent >= itemIndent
          while (i < lines.length && lines[i]!.indent >= itemIndent) {
            const sub = lines[i]!;
            if (sub.indent !== itemIndent) {
              throw new SwarmProtocolError('PROTOCOL_YAML_SYNTAX', `Misaligned object key in list item on line ${sub.lineNumber}.`, 400);
            }
            const kv = splitKeyValue(sub.text, sub.lineNumber);
            if (!kv) {
              throw new SwarmProtocolError('PROTOCOL_YAML_SYNTAX', `Expected key: value on line ${sub.lineNumber}.`, 400);
            }
            if (Object.prototype.hasOwnProperty.call(obj, kv.key)) {
              throw new SwarmProtocolError(
                'PROTOCOL_YAML_DUPLICATE_KEY',
                `Duplicate YAML key "${kv.key}" on line ${sub.lineNumber}.`,
                400,
              );
            }
            if (kv.valueRaw === '') {
              const child = parseYamlNode(lines, i + 1, itemIndent + 1, depth + 1);
              obj[kv.key] = child.value;
              i = child.nextIdx;
            } else {
              obj[kv.key] = parseYamlScalar(kv.valueRaw, sub.lineNumber);
              i++;
            }
          }
          arr.push(Object.assign({}, obj));
        } else {
          arr.push(parseYamlScalar(remainder, cur.lineNumber));
          i++;
        }
      }
    }
    return { value: arr, nextIdx: i };
  }

  // Block mapping
  const obj: Record<string, unknown> = Object.create(null);
  let keyCount = 0;
  let i = startIdx;
  while (i < lines.length) {
    const cur = lines[i]!;
    if (cur.indent < baseIndent) break;
    if (cur.indent > baseIndent) {
      throw new SwarmProtocolError('PROTOCOL_YAML_SYNTAX', `Unexpected indentation on line ${cur.lineNumber}.`, 400);
    }
    if (cur.text === '-' || cur.text.startsWith('- ')) {
      throw new SwarmProtocolError('PROTOCOL_YAML_SYNTAX', `Unexpected list entry in mapping on line ${cur.lineNumber}.`, 400);
    }
    const kv = splitKeyValue(cur.text, cur.lineNumber);
    if (!kv) {
      throw new SwarmProtocolError('PROTOCOL_YAML_SYNTAX', `Expected "key: value" on line ${cur.lineNumber}.`, 400);
    }
    if (Object.prototype.hasOwnProperty.call(obj, kv.key)) {
      throw new SwarmProtocolError(
        'PROTOCOL_YAML_DUPLICATE_KEY',
        `Duplicate YAML key "${kv.key}" on line ${cur.lineNumber}.`,
        400,
      );
    }
    keyCount++;
    if (keyCount > MAX_PROTOCOL_YAML_COLLECTION_ITEMS) {
      throw new SwarmProtocolError('PROTOCOL_YAML_EXPANSION_FORBIDDEN', `YAML object exceeds ${MAX_PROTOCOL_YAML_COLLECTION_ITEMS} keys.`, 400);
    }
    if (kv.valueRaw === '') {
      const next = lines[i + 1];
      if (!next || next.indent < baseIndent) {
        obj[kv.key] = null;
        i++;
      } else if (next.indent === baseIndent && (next.text === '-' || next.text.startsWith('- '))) {
        const child = parseYamlNode(lines, i + 1, baseIndent, depth + 1);
        obj[kv.key] = child.value;
        i = child.nextIdx;
      } else if (next.indent > baseIndent) {
        const child = parseYamlNode(lines, i + 1, baseIndent + 1, depth + 1);
        obj[kv.key] = child.value;
        i = child.nextIdx;
      } else {
        obj[kv.key] = null;
        i++;
      }
    } else {
      obj[kv.key] = parseYamlScalar(kv.valueRaw, cur.lineNumber);
      i++;
    }
  }
  return { value: Object.assign({}, obj), nextIdx: i };
}

function validProtocolId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9._:-]{1,80}$/.test(id) && !Object.hasOwn(Object.prototype, id);
}

function assertOnlyAllowedKeys(obj: Record<string, unknown>, allowed: Set<string>, context: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new SwarmProtocolError(
        'PROTOCOL_YAML_UNKNOWN_FIELD',
        `Unknown field "${key}" in ${context} (strict closed swarm-protocol/v1 schema).`,
        400,
        { field: key, context },
      );
    }
  }
}

export function validateSwarmProtocolSpec(raw: unknown): SwarmProtocolSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', 'Swarm protocol spec must be a YAML mapping/object.', 400);
  }
  const obj = raw as Record<string, unknown>;
  assertOnlyAllowedKeys(obj, ROOT_ALLOWED_KEYS, 'root');

  if (obj.schemaVersion !== SWARM_PROTOCOL_SCHEMA_VERSION) {
    throw new SwarmProtocolError(
      'PROTOCOL_UNSUPPORTED_VERSION',
      `Unsupported schemaVersion "${String(obj.schemaVersion)}"; expected "${SWARM_PROTOCOL_SCHEMA_VERSION}".`,
      400,
    );
  }
  const name = typeof obj.name === 'string' ? obj.name.trim() : '';
  if (!name || name.length > 120) {
    throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', 'name must be a non-empty string (<= 120 chars).', 400);
  }
  const protocol = obj.protocol as SwarmProtocolKind;
  if (!VALID_PROTOCOLS.has(protocol)) {
    throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', `Unsupported protocol "${String(obj.protocol)}".`, 400);
  }
  const executionMode = obj.executionMode as SwarmExecutionMode;
  if (!VALID_MODES.has(executionMode)) {
    throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', `Unsupported executionMode "${String(obj.executionMode)}".`, 400);
  }
  const question = typeof obj.question === 'string' ? obj.question.trim() : '';
  if (!question || question.length > 2000) {
    throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', 'question must be a non-empty string (<= 2000 chars).', 400);
  }
  const evidenceRevision = typeof obj.evidenceRevision === 'string' ? obj.evidenceRevision.trim() : '';
  if (!evidenceRevision || evidenceRevision.length > 128) {
    throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', 'evidenceRevision must be a non-empty string (<= 128 chars).', 400);
  }

  const optionsRaw = obj.options ?? ['option_a', 'option_b'];
  if (!Array.isArray(optionsRaw) || optionsRaw.length < 2 || optionsRaw.length > 16) {
    throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', 'options must be an array of 2..16 unique strings.', 400);
  }
  const options = optionsRaw.map((o) => (typeof o === 'string' ? o.trim() : ''));
  if (options.some((o) => !o || o.length > 120 || o === 'abstain' || Object.hasOwn(Object.prototype, o)) || new Set(options).size !== options.length) {
    throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', 'options must contain non-empty unique strings.', 400);
  }

  if (!obj.budgets || typeof obj.budgets !== 'object' || Array.isArray(obj.budgets)) {
    throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', 'budgets must be a mapping with all 12 integer caps.', 400);
  }
  const bObj = obj.budgets as Record<string, unknown>;
  assertOnlyAllowedKeys(bObj, BUDGET_ALLOWED_KEYS, 'budgets');
  for (const k of BUDGET_ALLOWED_KEYS) {
    const v = bObj[k];
    if (typeof v !== 'number' || !Number.isInteger(v)) {
      throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', `budgets.${k} must be an integer.`, 400);
    }
  }
  const budgets = { ...bObj } as unknown as SwarmBusBudgetLimits;
  try {
    // Check the same bounds as the bus here. Spend authorization remains a separate createRun gate.
    validateBudgetLimits({ ...budgets, maxMeteredCostMicroUsd: 0 }, false);
    if (budgets.maxMeteredCostMicroUsd < 0 || budgets.maxMeteredCostMicroUsd > 100_000_000) throw new Error();
  } catch { throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', 'Invalid bus budget limits.', 400); }

  if (!Array.isArray(obj.roster) || obj.roster.length < 2 || obj.roster.length > 32) {
    throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', 'roster must contain 2..32 agents.', 400);
  }
  const roster: SwarmProtocolRosterEntry[] = [];
  const agentIds = new Set<string>();
  for (let i = 0; i < obj.roster.length; i++) {
    const item = obj.roster[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', `roster[${i}] must be a mapping.`, 400);
    }
    const rObj = item as Record<string, unknown>;
    assertOnlyAllowedKeys(rObj, ROSTER_ALLOWED_KEYS, `roster[${i}]`);
    const agentId = typeof rObj.agentId === 'string' ? rObj.agentId.trim() : '';
    const principalId = typeof rObj.principalId === 'string' ? rObj.principalId.trim() : '';
    const role = rObj.role as SwarmRosterRole;
    if (!validProtocolId(agentId) || !validProtocolId(principalId) || !VALID_ROLES.has(role) ||
        (rObj.reportsTo !== undefined && !validProtocolId(rObj.reportsTo)) ||
        (rObj.conflictWithOptions !== undefined && (!Array.isArray(rObj.conflictWithOptions) ||
          rObj.conflictWithOptions.length > 16 || rObj.conflictWithOptions.some(o => typeof o !== 'string' || !options.includes(o))))) {
      throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', `roster[${i}] requires valid agentId, principalId, and role.`, 400);
    }
    if (agentIds.has(agentId)) {
      throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', `Duplicate roster agentId "${agentId}".`, 400);
    }
    agentIds.add(agentId);
    const conflictWithOptions =
      rObj.conflictWithOptions === undefined
        ? undefined
        : Array.isArray(rObj.conflictWithOptions)
          ? rObj.conflictWithOptions.map(String)
          : (() => {
              throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', `roster[${i}].conflictWithOptions must be a list.`, 400);
            })();
    roster.push({
      agentId,
      principalId,
      role,
      reportsTo: typeof rObj.reportsTo === 'string' ? rObj.reportsTo.trim() : undefined,
      conflictWithOptions,
    });
  }

  // Topology structural role checks
  for (const agent of roster) {
    const chain = new Set([agent.agentId]);
    let parent = agent.reportsTo;
    while (parent) {
      if (!agentIds.has(parent) || chain.has(parent)) {
        throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', 'Invalid reporting hierarchy.', 400);
      }
      chain.add(parent);
      parent = roster.find(r => r.agentId === parent)?.reportsTo;
    }
  }
  if (protocol === 'hierarchical' && !roster.some((r) => r.role === 'lead')) {
    throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', 'hierarchical protocol requires at least one lead role.', 400);
  }
  if (protocol === 'adversarial_debate') {
    const pros = roster.filter((r) => r.role === 'advocate_pro');
    const cons = roster.filter((r) => r.role === 'advocate_con');
    const judges = roster.filter((r) => r.role === 'judge');
    if (pros.length === 0 || cons.length === 0 || judges.length === 0) {
      throw new SwarmProtocolError(
        'PROTOCOL_INVALID_SPEC',
        'adversarial_debate requires at least one advocate_pro, one advocate_con, and one independent judge.',
        400,
      );
    }
  }

  if (!Array.isArray(obj.channels) || obj.channels.length < 1 || obj.channels.length > 32) {
    throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', 'channels must contain 1..32 channel specs.', 400);
  }
  const channels: SwarmProtocolChannelSpec[] = [];
  const channelIds = new Set<string>();
  for (let i = 0; i < obj.channels.length; i++) {
    const item = obj.channels[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', `channels[${i}] must be a mapping.`, 400);
    }
    const cObj = item as Record<string, unknown>;
    assertOnlyAllowedKeys(cObj, CHANNEL_ALLOWED_KEYS, `channels[${i}]`);
    const channelId = typeof cObj.channelId === 'string' ? cObj.channelId.trim() : '';
    const kind = cObj.kind as SwarmChannelKind;
    if (!validProtocolId(channelId) || (kind !== 'dm' && kind !== 'board')) {
      throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', `channels[${i}] requires channelId and kind ("dm"|"board").`, 400);
    }
    if (channelIds.has(channelId)) {
      throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', `Duplicate channelId "${channelId}".`, 400);
    }
    channelIds.add(channelId);
    if (!Array.isArray(cObj.writers) || !Array.isArray(cObj.readers) ||
        [cObj.writers, cObj.readers].some(ids => ids.length < 1 || ids.length > 32 ||
          !ids.every(validProtocolId) || new Set(ids).size !== ids.length)) {
      throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', `channels[${i}] requires writers and readers lists.`, 400);
    }
    const writers = cObj.writers.map(String);
    const readers = cObj.readers.map(String);
    for (const id of [...writers, ...readers]) {
      if (!agentIds.has(id)) {
        throw new SwarmProtocolError(
          'PROTOCOL_INVALID_SPEC',
          `channels[${i}] references unknown roster agent "${id}".`,
          400,
        );
      }
    }
    channels.push({ channelId, kind, writers, readers });
  }

  if (!obj.consensus || typeof obj.consensus !== 'object' || Array.isArray(obj.consensus)) {
    throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', 'consensus must be a mapping.', 400);
  }
  const conObj = obj.consensus as Record<string, unknown>;
  assertOnlyAllowedKeys(conObj, CONSENSUS_ALLOWED_KEYS, 'consensus');
  const quorum = conObj.quorum;
  const tieRule = conObj.tieRule as SwarmTieRule;
  const timeoutRule = conObj.timeoutRule as SwarmTimeoutRule;
  const judgeRequired = conObj.judgeRequired;
  const forbidSelfVote = conObj.forbidSelfVote === undefined ? true : conObj.forbidSelfVote;
  if (
    typeof quorum !== 'number' ||
    !Number.isInteger(quorum) ||
    quorum < 1 ||
    quorum > new Set(roster.map(r => r.principalId)).size ||
    !VALID_TIE_RULES.has(tieRule) ||
    !VALID_TIMEOUT_RULES.has(timeoutRule) ||
    typeof judgeRequired !== 'boolean' ||
    typeof forbidSelfVote !== 'boolean'
  ) {
    throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', 'Invalid consensus configuration.', 400);
  }

  return {
    schemaVersion: SWARM_PROTOCOL_SCHEMA_VERSION,
    name,
    protocol,
    executionMode,
    question,
    evidenceRevision,
    options,
    budgets,
    roster,
    channels,
    consensus: {
      quorum,
      tieRule,
      timeoutRule,
      judgeRequired,
      forbidSelfVote,
    },
  };
}

export function parseSwarmProtocolYaml(yamlText: string): SwarmProtocolSpec {
  if (typeof yamlText !== 'string' || !yamlText.trim()) {
    throw new SwarmProtocolError('PROTOCOL_YAML_SYNTAX', 'YAML input must be a non-empty string.', 400);
  }
  const bytes = Buffer.byteLength(yamlText, 'utf8');
  if (bytes > MAX_PROTOCOL_YAML_BYTES) {
    throw new SwarmProtocolError(
      'PROTOCOL_YAML_TOO_LARGE',
      `YAML payload (${bytes} bytes) exceeds ${MAX_PROTOCOL_YAML_BYTES} byte limit.`,
      413,
    );
  }
  const rawLines = yamlText.replace(/\r\n/g, '\n').split('\n');
  if (rawLines.length > MAX_PROTOCOL_YAML_LINES) {
    throw new SwarmProtocolError(
      'PROTOCOL_YAML_TOO_LARGE',
      `YAML payload exceeds ${MAX_PROTOCOL_YAML_LINES} lines.`,
      413,
    );
  }
  const lines: YamlLine[] = [];
  for (let idx = 0; idx < rawLines.length; idx++) {
    const raw = rawLines[idx]!;
    const lineNumber = idx + 1;
    assertSafeYamlRawLine(raw, lineNumber);
    const stripped = stripYamlComment(raw);
    const trimmed = stripped.trim();
    if (!trimmed || (trimmed === '---' && lineNumber === 1)) continue;
    const indent = stripped.length - stripped.trimStart().length;
    lines.push({ lineNumber, indent, text: trimmed });
  }
  if (lines.length === 0) {
    throw new SwarmProtocolError('PROTOCOL_YAML_SYNTAX', 'YAML document contains no entries.', 400);
  }
  const parsed = parseYamlNode(lines, 0, lines[0]!.indent, 0);
  if (parsed.nextIdx < lines.length) {
    throw new SwarmProtocolError(
      'PROTOCOL_YAML_SYNTAX',
      `Unexpected trailing YAML content on line ${lines[parsed.nextIdx]!.lineNumber}.`,
      400,
    );
  }
  return validateSwarmProtocolSpec(parsed.value);
}

// =============================================================================
// 2. Cryptographic Vote Signing & Verification Helpers
// =============================================================================

export interface PrincipalKeyPair {
  principalId: string;
  publicKeyPem: string;
  privateKeyPem: string;
}

export function generatePrincipalKeyPair(principalId: string): PrincipalKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    principalId,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

export function canonicalVoteSigningBytes(input: {
  runId: string;
  roundNumber: number;
  roundTupleDigest: string;
  voterAgentId: string;
  voterPrincipalId: string;
  optionId: string;
  evidenceRevision: string;
  nonce: string;
  rationale: string;
}): Buffer {
  return Buffer.from(
    canonicalDecisionJson({
      domain: SWARM_PROTOCOL_VOTE_DOMAIN,
      runId: input.runId,
      roundNumber: input.roundNumber,
      roundTupleDigest: input.roundTupleDigest,
      voterAgentId: input.voterAgentId,
      voterPrincipalId: input.voterPrincipalId,
      optionId: input.optionId,
      evidenceRevision: input.evidenceRevision,
      nonce: input.nonce,
      rationale: input.rationale,
    }),
    'utf8',
  );
}

export function signProtocolVote(
  input: {
    runId: string;
    roundNumber: number;
    roundTupleDigest: string;
    voterAgentId: string;
    voterPrincipalId: string;
    optionId: string;
    evidenceRevision: string;
    nonce: string;
    rationale: string;
  },
  privateKeyPem: string,
): SignedProtocolVoteInput {
  const msg = canonicalVoteSigningBytes(input);
  const sig = cryptoSign(null, msg, createPrivateKey(privateKeyPem));
  return {
    voterAgentId: input.voterAgentId,
    voterPrincipalId: input.voterPrincipalId,
    roundNumber: input.roundNumber,
    roundTupleDigest: input.roundTupleDigest,
    evidenceRevision: input.evidenceRevision,
    optionId: input.optionId,
    nonce: input.nonce,
    rationale: input.rationale,
    signatureBase64: sig.toString('base64'),
  };
}

// =============================================================================
// 3. Declarative Swarm Protocol Engine (Persistent & Restart-Safe)
// =============================================================================

interface PersistedProtocolRunRecord {
  runId: string;
  spec: SwarmProtocolSpec;
  activeProtocol: SwarmProtocolKind;
  baselineChannelKeys: Record<string, { writers: string[]; readers: string[] }>;
  baselineMaxCostMicroUsd: number;
  trustedPublicKeysByPrincipal: Record<string, string>;
  advocateAuthorPrincipals: string[];
  rounds: SwarmProtocolRoundState[];
  protocolSwitches: ProtocolSwitchRecord[];
}

interface PersistedEngineState {
  schemaVersion: typeof SWARM_PROTOCOL_STATE_SCHEMA;
  runs: Record<string, PersistedProtocolRunRecord>;
  mac: string;
}

export interface SwarmProtocolEngineOptions {
  storeDir: string;
  forbiddenCheckoutDirs?: string[];
  journalHmacKey?: Buffer | string;
  runtimePolicy?: SwarmRuntimePolicy;
  nowMs?: () => number;
}

function normalizeAuthors(spec: SwarmProtocolSpec, raw: Record<string, string[]>): Record<string, string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', 'Invalid option author map.', 400);
  }
  const result: Record<string, string[]> = {};
  for (const [option, ids] of Object.entries(raw)) {
    if (!spec.options.includes(option) || !Array.isArray(ids) || ids.some(id => typeof id !== 'string')) {
      throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', 'Invalid option authors.', 400);
    }
    // Resolve author aliases before freezing the round, including all matching principals.
    const authors = new Set(ids);
    for (const r of spec.roster) if (ids.includes(r.agentId)) authors.add(r.principalId);
    result[option] = [...authors].sort();
  }
  return result;
}

function buildFrozenTuple(
  runId: string,
  roundNumber: number,
  protocol: SwarmProtocolKind,
  spec: SwarmProtocolSpec,
  evidenceRevision: string,
  advocateAuthorPrincipals: string[],
  nowMs: number,
  authors: Record<string, string[]>,
  expiresAtMs: number,
): { tuple: FrozenRoundTuple; roundTupleDigest: string } {
  const distinctPrincipals = [...new Set(spec.roster.map((r) => r.principalId))].sort();
  const advocatePrincipals = new Set<string>([
    ...advocateAuthorPrincipals,
    ...spec.roster
      .filter((r) => r.role === 'advocate_pro' || r.role === 'advocate_con')
      .map((r) => r.principalId),
  ]);
  const excludedConflictPrincipals = new Set<string>();
  for (const r of spec.roster) {
    if (r.role === 'judge') {
      if (advocatePrincipals.has(r.principalId) || (r.conflictWithOptions && r.conflictWithOptions.length > 0)) {
        excludedConflictPrincipals.add(r.principalId);
      }
    }
  }
  const eligibleJudgePrincipals = [...new Set(
    spec.roster
      .filter((r) => r.role === 'judge' && !excludedConflictPrincipals.has(r.principalId))
      .map((r) => r.principalId),
  )].sort();

  const tuple: FrozenRoundTuple = {
    runId,
    roundNumber,
    protocol,
    question: spec.question,
    evidenceRevision,
    options: [...spec.options],
    roster: spec.roster.map((r) => ({
      ...r,
      conflictWithOptions: r.conflictWithOptions ? [...r.conflictWithOptions] : undefined,
    })),
    distinctPrincipals,
    eligibleVoterPrincipals: distinctPrincipals,
    judgeEligibility: {
      required: spec.consensus.judgeRequired || protocol === 'adversarial_debate',
      eligibleJudgePrincipals,
      excludedConflictPrincipals: [...excludedConflictPrincipals].sort(),
    },
    quorum: spec.consensus.quorum,
    tieRule: spec.consensus.tieRule,
    timeoutRule: spec.consensus.timeoutRule,
    forbidSelfVote: spec.consensus.forbidSelfVote !== false,
    openedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(expiresAtMs).toISOString(),
    expiresAtMs,
  };
  const roundTupleDigest = sha256Hex(canonicalDecisionJson({ ...tuple, optionAuthorsByOption: authors }));
  return { tuple, roundTupleDigest };
}

export class SwarmProtocolEngine {
  public readonly storeDir: string;
  private readonly statePath: string;
  private readonly hmacKey: Buffer;
  private readonly forbiddenCheckoutDirs: string[];
  private readonly nowMs: () => number;
  private committed?: string;
  private readonly policy?: SwarmRuntimePolicy;
  private runs: Record<string, PersistedProtocolRunRecord> = {};
  private buses = new Map<string, SwarmMessageBus>();

  constructor(opts: SwarmProtocolEngineOptions) {
    this.policy = opts.runtimePolicy && structuredClone(opts.runtimePolicy);
    this.forbiddenCheckoutDirs = opts.forbiddenCheckoutDirs ?? [];
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.hmacKey = opts.journalHmacKey
      ? typeof opts.journalHmacKey === 'string'
        ? Buffer.from(opts.journalHmacKey, 'base64')
        : Buffer.from(opts.journalHmacKey)
      : randomBytes(32);
    if (this.hmacKey.length < 32) {
      throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', 'journalHmacKey must be >= 32 bytes.', 400);
    }
    this.storeDir = assertSafeSwarmBusStorageDir(opts.storeDir, this.forbiddenCheckoutDirs);
    this.statePath = join(this.storeDir, 'swarm-protocol-engine.state.json');

    if (existsSync(this.statePath)) {
      this.loadState();
    } else {
      const dir = join(this.storeDir, 'buses');
      if (existsSync(dir) && readdirSync(dir).some(f => f.endsWith('.journal.json'))) {
        throw new SwarmProtocolError('PROTOCOL_STATE_TAMPERED', 'Missing protocol index for persisted runs.', 409);
      }
      this.persistState();
    }
  }

  private computeStateMac(runs: Record<string, PersistedProtocolRunRecord>): string {
    return createHmac('sha256', this.hmacKey)
      .update(canonicalDecisionJson({ schemaVersion: SWARM_PROTOCOL_STATE_SCHEMA, runs }))
      .digest('hex');
  }

  private assertSafeStateFile(): void {
    if (!existsSync(this.statePath)) return;
    const st = lstatSync(this.statePath);
    if (st.isSymbolicLink() || (st.isFile() && st.nlink > 1)) {
      throw new SwarmProtocolError(
        'PROTOCOL_STATE_TAMPERED',
        `Symlink or hardlink refused at protocol state path "${this.statePath}".`,
        403,
      );
    }
  }

  private loadState(): void {
    this.assertSafeStateFile();
    let parsed: PersistedEngineState;
    try {
      this.committed = readFileSync(this.statePath, 'utf8');
      parsed = JSON.parse(this.committed) as PersistedEngineState;
    } catch (err) {
      throw new SwarmProtocolError(
        'PROTOCOL_STATE_TAMPERED',
        `Failed to parse protocol engine state: ${err instanceof Error ? err.message : String(err)}`,
        409,
      );
    }
    if (!parsed || parsed.schemaVersion !== SWARM_PROTOCOL_STATE_SCHEMA || !parsed.runs || typeof parsed.mac !== 'string') {
      throw new SwarmProtocolError('PROTOCOL_STATE_TAMPERED', 'Protocol engine state header mismatch.', 409);
    }
    const expected = this.computeStateMac(parsed.runs);
    const actualBuf = Buffer.from(parsed.mac, 'hex');
    const expectedBuf = Buffer.from(expected, 'hex');
    if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
      throw new SwarmProtocolError('PROTOCOL_STATE_TAMPERED', 'Protocol engine state HMAC verification failed.', 409);
    }
    this.runs = parsed.runs;
    // Re-open and authenticate every backing SwarmMessageBus journal immediately on restart!
    for (const run of Object.values(this.runs)) {
      this.assertRuntimePolicy(run.spec, run.trustedPublicKeysByPrincipal);
      const bus = new SwarmMessageBus({
        busId: `run-${run.runId}`,
        journalMode: 'open',
        storeDir: join(this.storeDir, 'buses'),
        forbiddenCheckoutDirs: this.forbiddenCheckoutDirs,
        journalHmacKey: this.hmacKey,
        nowMs: this.nowMs,
      });
      this.buses.set(run.runId, bus);
    }
  }

  private assertCurrent(): void {
    this.assertSafeStateFile();
    if (!existsSync(this.statePath) || readFileSync(this.statePath, 'utf8') !== this.committed) {
      throw new SwarmProtocolError('PROTOCOL_STATE_TAMPERED', 'Protocol state changed. Reopen the verified store.', 409);
    }
  }

  private persistState(): void {
    try {
      const next = JSON.stringify({
        schemaVersion: SWARM_PROTOCOL_STATE_SCHEMA, runs: this.runs, mac: this.computeStateMac(this.runs),
      });
      commitSwarmState(this.statePath, this.statePath + '.lock', this.committed, next);
      this.committed = next;
    } catch (err) {
      if (this.committed) {
        this.runs = (JSON.parse(this.committed) as PersistedEngineState).runs;
        for (const id of this.buses.keys()) if (!this.runs[id]) this.buses.delete(id);
      }
      throw err;
    }
  }

  private getRunAndBus(runId: string): { run: PersistedProtocolRunRecord; bus: SwarmMessageBus } {
    this.assertCurrent();
    const run = this.runs[runId];
    const bus = this.buses.get(runId);
    if (!run || !bus) {
      throw new SwarmProtocolError('PROTOCOL_RUN_NOT_FOUND', `Protocol run "${runId}" not found.`, 404);
    }
    return { run, bus };
  }

  private assertRuntimePolicy(spec: SwarmProtocolSpec, keys: Record<string, string>): void {
    if (!this.policy) return; // Direct library users provision their own authorities.
    if (spec.budgets.maxMeteredCostMicroUsd > this.policy.maxMeteredCostMicroUsd ||
        (spec.executionMode === 'scripted_offline_fixture' && spec.budgets.maxMeteredCostMicroUsd !== 0)) {
      throw new SwarmProtocolError('PERMISSION_EXPANSION_FORBIDDEN', 'Run exceeds the operator spend policy.', 403);
    }
    if (spec.executionMode === 'live_model_run') {
      for (const { principalId } of spec.roster) {
        const pinned = this.policy.trustedPublicKeysByPrincipal[principalId];
        if (!pinned || pinned.trim() !== keys[principalId]?.trim()) {
          throw new SwarmProtocolError('PERMISSION_EXPANSION_FORBIDDEN', 'Live runs require operator-provisioned principal keys.', 403);
        }
      }
    }
  }

  public createRun(input: {
    runId: string;
    specOrYaml: SwarmProtocolSpec | string;
    trustedPublicKeysByPrincipal: Record<string, string>;
    optionAuthorsByOption?: Record<string, string[]>;
    allowPositiveMeteredSpend?: boolean;
    spendAuthorizedBy?: string;
  }): SwarmProtocolRunPublicSummary {
    this.assertCurrent();
    const runId = String(input.runId ?? '').trim();
    if (!/^[a-zA-Z0-9._:-]{1,64}$/.test(runId)) {
      throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', 'runId must match ^[a-zA-Z0-9._:-]{1,64}$.', 400);
    }
    if (this.runs[runId]) {
      throw new SwarmProtocolError('PROTOCOL_RUN_ALREADY_EXISTS', `Protocol run "${runId}" already exists.`, 409);
    }
    const spec =
      typeof input.specOrYaml === 'string'
        ? parseSwarmProtocolYaml(input.specOrYaml)
        : validateSwarmProtocolSpec(input.specOrYaml);

    // Ensure every distinct principal in the roster has an independently provisioned trusted public key
    const trustedKeys: Record<string, string> = {};
    const identities = new Map<string, string>();
    for (const { principalId } of spec.roster) {
      const pem = input.trustedPublicKeysByPrincipal?.[principalId] ??
        this.policy?.trustedPublicKeysByPrincipal[principalId];
      if (typeof pem !== 'string' || !pem.trim().startsWith('-----BEGIN PUBLIC KEY-----') ||
          !pem.trim().endsWith('-----END PUBLIC KEY-----') || pem.split('-----BEGIN').length !== 2) {
        throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', 'An independent public key is required for every principal.', 400);
      }
      let key;
      try { key = createPublicKey(pem); }
      catch { throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', 'Invalid principal public key.', 400); }
      const canonical = key.export({ type: 'spki', format: 'pem' }).toString();
      if (key.asymmetricKeyType !== 'ed25519' || (identities.has(canonical) && identities.get(canonical) !== principalId)) {
        throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', 'Each independent principal must have a distinct Ed25519 key.', 400);
      }
      identities.set(canonical, principalId);
      trustedKeys[principalId] = canonical;
    }
    this.assertRuntimePolicy(spec, trustedKeys);
    const authors = normalizeAuthors(spec, input.optionAuthorsByOption ?? {});
    const bus = new SwarmMessageBus({
      busId: `run-${runId}`,
      journalMode: 'create',
      storeDir: join(this.storeDir, 'buses'),
      forbiddenCheckoutDirs: this.forbiddenCheckoutDirs,
      journalHmacKey: this.hmacKey,
      budgets: spec.budgets,
      allowPositiveMeteredSpend: input.allowPositiveMeteredSpend,
      spendAuthorizedBy: input.spendAuthorizedBy,
      nowMs: this.nowMs,
    });

    for (const r of spec.roster) {
      bus.registerPrincipal({ agentId: r.agentId, principalId: r.principalId, role: r.role });
    }
    const baselineChannelKeys: Record<string, { writers: string[]; readers: string[] }> = {};
    for (const c of spec.channels) {
      bus.createChannel(c);
      baselineChannelKeys[c.channelId] = {
        writers: [...c.writers].sort(),
        readers: [...c.readers].sort(),
      };
    }

    const advocateAuthorPrincipals = [
      ...new Set(
        spec.roster
          .filter((r) => r.role === 'advocate_pro' || r.role === 'advocate_con')
          .map((r) => r.principalId),
      ),
    ];

    const { tuple, roundTupleDigest } = buildFrozenTuple(
      runId,
      1,
      spec.protocol,
      spec,
      spec.evidenceRevision,
      advocateAuthorPrincipals,
      this.nowMs(), authors, bus.getSnapshot().runStartedAtMs + spec.budgets.maxWallTimeMs,
    );

    const record: PersistedProtocolRunRecord = {
      runId,
      spec,
      activeProtocol: spec.protocol,
      baselineChannelKeys,
      baselineMaxCostMicroUsd: spec.budgets.maxMeteredCostMicroUsd,
      trustedPublicKeysByPrincipal: trustedKeys,
      advocateAuthorPrincipals,
      rounds: [
        {
          roundNumber: 1,
          tuple,
          roundTupleDigest,
          optionAuthorsByOption: authors,
          votes: [],
          rejectedVoteAttempts: [],
          finalized: null,
        },
      ],
      protocolSwitches: [],
    };

    this.runs[runId] = record;
    this.buses.set(runId, bus);
    this.persistState();
    return this.getRunSummary(runId);
  }

  public sendBusMessage(runId: string, input: SwarmBusSendInput): SwarmBusSendResult {
    const { run, bus } = this.getRunAndBus(runId);
    const round = run.rounds.at(-1)!;
    if (input.roundNumber !== round.roundNumber || round.finalized) {
      throw new SwarmProtocolError(round.finalized ? 'ROUND_ALREADY_FINALIZED' : 'MESSAGE_ROUND_MISMATCH',
        'Messages require the open round.', 409);
    }
    const res = bus.sendMessage(input);
    // Track any agent who posts advocacy claims so they cannot later act as an unconflicted judge!
    const rosterEntry = run.spec.roster.find((r) => r.agentId === input.senderAgentId);
    if (
      rosterEntry &&
      (rosterEntry.role === 'advocate_pro' || rosterEntry.role === 'advocate_con') &&
      !run.advocateAuthorPrincipals.includes(rosterEntry.principalId)
    ) {
      run.advocateAuthorPrincipals.push(rosterEntry.principalId);
      this.persistState();
    }
    return res;
  }

  public getBus(runId: string): SwarmMessageBus {
    return this.getRunAndBus(runId).bus;
  }

  /**
   * Switch protocol topology mid-run while strictly preserving:
   * - spent bus budgets & reservations (`spentBudgetPreserved: true`)
   * - non-widening permissions (`403 PERMISSION_EXPANSION_FORBIDDEN` if caller tries to widen ACLs or spend cap).
   */
  public switchProtocol(
    runId: string,
    input: {
      toProtocol: SwarmProtocolKind;
      proposedChannels?: SwarmProtocolChannelSpec[];
      proposedMaxCostMicroUsd?: number;
      evidenceRevision?: string;
    },
  ): SwarmProtocolRunPublicSummary {
    if (!VALID_PROTOCOLS.has(input.toProtocol)) {
      throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', `Unsupported target protocol "${String(input.toProtocol)}".`, 400);
    }
    const { run, bus } = this.getRunAndBus(runId);
    const snapBefore = bus.getSnapshot();
    const current = run.rounds.at(-1)!;
    const now = this.nowMs();
    if (now >= current.tuple.expiresAtMs) throw new SwarmProtocolError('ROUND_TIMEOUT', 'Run deadline reached.', 409);

    // Refuse any attempt to widen spend ceiling during topology switch
    if (
      typeof input.proposedMaxCostMicroUsd === 'number' &&
      input.proposedMaxCostMicroUsd > Math.min(run.baselineMaxCostMicroUsd, snapBefore.budgets.maxMeteredCostMicroUsd)
    ) {
      throw new SwarmProtocolError(
        'PERMISSION_EXPANSION_FORBIDDEN',
        `Switching topology cannot raise metered spend cap (${input.proposedMaxCostMicroUsd} > ${run.baselineMaxCostMicroUsd}).`,
        403,
      );
    }

    // Refuse any attempt to widen channel writers/readers beyond baseline permissions
    if (input.proposedChannels) {
      for (const ch of input.proposedChannels) {
        const baseline = run.baselineChannelKeys[ch?.channelId];
        const live = snapBefore.channels.find(c => c.channelId === ch?.channelId);
        if (!baseline || !live || live.kind !== ch.kind || !Array.isArray(ch.writers) || !Array.isArray(ch.readers)) {
          throw new SwarmProtocolError(
            'PERMISSION_EXPANSION_FORBIDDEN',
            `Switching topology cannot introduce unauthorized channel "${ch?.channelId}".`,
            403,
          );
        }
        for (const w of ch.writers) {
          if (!baseline.writers.includes(w) || !live.writers.includes(w)) {
            throw new SwarmProtocolError(
              'PERMISSION_EXPANSION_FORBIDDEN',
              `Switching topology cannot expand writers on "${ch.channelId}" to include "${w}".`,
              403,
            );
          }
        }
        for (const r of ch.readers) {
          if (!baseline.readers.includes(r) || !live.readers.includes(r)) {
            throw new SwarmProtocolError(
              'PERMISSION_EXPANSION_FORBIDDEN',
              `Switching topology cannot expand readers on "${ch.channelId}" to include "${r}".`,
              403,
            );
          }
        }
        // Narrowing ACLs is permitted
      }
    }

    const nextRoundNumber = run.rounds.length + 1;
    if (nextRoundNumber > run.spec.budgets.maxRounds) {
      throw new SwarmProtocolError(
        'PROTOCOL_INVALID_SPEC',
        `Cannot switch topology into round ${nextRoundNumber} beyond maxRounds (${run.spec.budgets.maxRounds}).`,
        429,
      );
    }
    const fromProtocol = run.activeProtocol;
    const nextEvidence = input.evidenceRevision?.trim() || current.tuple.evidenceRevision;
    if (nextEvidence.length > 128) throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', 'Invalid evidence revision.', 400);
    if (input.toProtocol === 'adversarial_debate' &&
        (!run.spec.roster.some(r => r.role === 'advocate_pro') || !run.spec.roster.some(r => r.role === 'advocate_con') ||
          !current.tuple.judgeEligibility.eligibleJudgePrincipals.length)) {
      throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', 'Debate requires two advocates and an independent judge.', 400);
    }
    if (input.toProtocol === 'hierarchical' && !run.spec.roster.some(r => r.role === 'lead')) {
      throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', 'Hierarchical protocol requires a lead.', 400);
    }
    const { tuple, roundTupleDigest } = buildFrozenTuple(
      runId,
      nextRoundNumber,
      input.toProtocol,
      run.spec,
      nextEvidence,
      run.advocateAuthorPrincipals,
      now, current.optionAuthorsByOption, current.tuple.expiresAtMs,
    );
    if (input.proposedChannels?.length || input.proposedMaxCostMicroUsd !== undefined) {
      bus.restrictPolicy(input.proposedChannels ?? [], input.proposedMaxCostMicroUsd);
    }
    run.spec.evidenceRevision = nextEvidence;
    run.activeProtocol = input.toProtocol;
    run.rounds.push({
      roundNumber: nextRoundNumber,
      tuple,
      roundTupleDigest,
      optionAuthorsByOption: structuredClone(run.rounds[run.rounds.length - 1]!.optionAuthorsByOption),
      votes: [],
      rejectedVoteAttempts: [],
      finalized: null,
    });
    run.protocolSwitches.push({
      at: new Date(this.nowMs()).toISOString(),
      fromProtocol,
      toProtocol: input.toProtocol,
      spentMessagesBefore: snapBefore.messageCount,
      spentBytesBefore: snapBefore.totalBytes,
      spentCostBefore: snapBefore.spentCostMicroUsd,
      permissionsExpanded: false,
      spentBudgetPreserved: true,
    });
    this.persistState();
    return this.getRunSummary(runId);
  }

  public advanceRound(
    runId: string,
    opts?: { evidenceRevision?: string; optionAuthorsByOption?: Record<string, string[]> },
  ): SwarmProtocolRoundState {
    const { run } = this.getRunAndBus(runId);
    const nextRoundNumber = run.rounds.length + 1;
    if (nextRoundNumber > run.spec.budgets.maxRounds) {
      throw new SwarmProtocolError(
        'PROTOCOL_INVALID_SPEC',
        `Cannot open round ${nextRoundNumber} beyond maxRounds (${run.spec.budgets.maxRounds}).`,
        429,
      );
    }
    const current = run.rounds.at(-1)!;
    const now = this.nowMs();
    if (now >= current.tuple.expiresAtMs) throw new SwarmProtocolError('ROUND_TIMEOUT', 'Run deadline reached.', 409);
    const authors = normalizeAuthors(run.spec, opts?.optionAuthorsByOption ?? current.optionAuthorsByOption);
    const evidenceRevision = opts?.evidenceRevision?.trim() || current.tuple.evidenceRevision;
    if (evidenceRevision.length > 128) throw new SwarmProtocolError('PROTOCOL_INVALID_SPEC', 'Invalid evidence revision.', 400);
    run.spec.evidenceRevision = evidenceRevision;
    const { tuple, roundTupleDigest } = buildFrozenTuple(
      runId,
      nextRoundNumber,
      run.activeProtocol,
      run.spec,
      evidenceRevision,
      run.advocateAuthorPrincipals,
      now, authors, current.tuple.expiresAtMs,
    );
    const round: SwarmProtocolRoundState = {
      roundNumber: nextRoundNumber,
      tuple,
      roundTupleDigest,
      optionAuthorsByOption: authors,
      votes: [],
      rejectedVoteAttempts: [],
      finalized: null,
    };
    run.rounds.push(round);
    this.persistState();
    return structuredClone(round);
  }

  /**
   * Cryptographically verify and record a structured vote bound to the active round's frozen tuple.
   */
  public submitAuthenticatedVote(runId: string, vote: SignedProtocolVoteInput): VerifiedProtocolVote {
    const { run, bus } = this.getRunAndBus(runId);
    const currentRound = run.rounds[run.rounds.length - 1]!;

    const reject = (code: SwarmProtocolErrorCode, status: number, reason: string): never => {
      currentRound.rejectedVoteAttempts.push({
        at: new Date(this.nowMs()).toISOString(),
        voterAgentId: String(vote.voterAgentId ?? ''),
        code,
        reason,
      });
      this.persistState();
      throw new SwarmProtocolError(code, reason, status);
    };

    if (currentRound.finalized) {
      reject('ROUND_ALREADY_FINALIZED', 409, `Round ${currentRound.roundNumber} is already finalized.`);
    }

    // 1. Cross-round replay detection
    if (this.nowMs() >= currentRound.tuple.expiresAtMs) reject('ROUND_TIMEOUT', 409, 'Voting deadline reached.');
    if (typeof vote.nonce !== 'string' || !vote.nonce.trim() || vote.nonce.length > 256 ||
        typeof vote.rationale !== 'string' || vote.rationale.length > 500 || typeof vote.signatureBase64 !== 'string') {
      reject('FORGED_VOTE_REJECTED', 403, 'Invalid vote fields.');
    }
    if (vote.roundNumber !== currentRound.roundNumber) {
      reject(
        'VOTE_ROUND_REPLAY',
        409,
        `Vote targets round ${vote.roundNumber}, but active round is ${currentRound.roundNumber}.`,
      );
    }
    if (vote.roundTupleDigest !== currentRound.roundTupleDigest) {
      const matchesEarlierRound = run.rounds.some(
        (r) => r.roundNumber !== currentRound.roundNumber && r.roundTupleDigest === vote.roundTupleDigest,
      );
      if (matchesEarlierRound) {
        reject('VOTE_ROUND_REPLAY', 409, 'Vote signature is bound to a prior round tuple digest (cross-round replay).');
      }
      reject('VOTE_TUPLE_MISMATCH', 409, 'Vote roundTupleDigest does not match the active frozen round tuple.');
    }

    // 2. Stale evidence revision check
    if (vote.evidenceRevision !== currentRound.tuple.evidenceRevision) {
      reject(
        'VOTE_STALE_EVIDENCE',
        409,
        `Vote evidenceRevision "${vote.evidenceRevision}" is stale (expected "${currentRound.tuple.evidenceRevision}").`,
      );
    }

    // 3. Authoritative roster & live active principal check
    const rosterEntry = currentRound.tuple.roster.find((r) => r.agentId === vote.voterAgentId);
    if (!rosterEntry) {
      reject('FORGED_VOTE_REJECTED', 403, `Agent "${vote.voterAgentId}" is not in the frozen round roster.`);
    }
    if (rosterEntry!.principalId !== vote.voterPrincipalId) {
      reject(
        'FORGED_VOTE_REJECTED',
        403,
        `Agent "${vote.voterAgentId}" belongs to principal "${rosterEntry!.principalId}", not "${vote.voterPrincipalId}".`,
      );
    }
    const busPrincipal = bus.getSnapshot().principals.find((p) => p.agentId === vote.voterAgentId);
    if (!busPrincipal || !busPrincipal.active) {
      reject('FORGED_VOTE_REJECTED', 403, `Agent "${vote.voterAgentId}" is revoked on the Swarm Message Bus.`);
    }

    // 4. Cryptographic Ed25519 verification against authoritative server public key
    const trustedPem = run.trustedPublicKeysByPrincipal[rosterEntry!.principalId];
    if (!trustedPem) {
      reject('FORGED_VOTE_REJECTED', 403, `No trusted public key for principal "${rosterEntry!.principalId}".`);
    }
    let sigValid = false;
    try {
      const signingBytes = canonicalVoteSigningBytes({
        runId,
        roundNumber: vote.roundNumber,
        roundTupleDigest: vote.roundTupleDigest,
        voterAgentId: vote.voterAgentId,
        voterPrincipalId: vote.voterPrincipalId,
        optionId: vote.optionId,
        evidenceRevision: vote.evidenceRevision,
        nonce: vote.nonce,
        rationale: vote.rationale,
      });
      sigValid = cryptoVerify(
        null,
        signingBytes,
        createPublicKey(trustedPem!),
        Buffer.from(vote.signatureBase64, 'base64'),
      );
    } catch {
      sigValid = false;
    }
    if (!sigValid) {
      reject('FORGED_VOTE_REJECTED', 403, `Invalid Ed25519 signature for principal "${rosterEntry!.principalId}".`);
    }

    // 5. Option validity
    if (vote.optionId !== 'abstain' && !currentRound.tuple.options.includes(vote.optionId)) {
      reject('VOTE_INVALID_OPTION', 400, `Option "${vote.optionId}" is not in frozen options.`);
    }

    // 6. Alias voting prevention (strictly 1 vote per distinct principalId per round!)
    const priorPrincipalVote = currentRound.votes.find((v) => v.voterPrincipalId === rosterEntry!.principalId);
    if (priorPrincipalVote) {
      reject(
        'ALIAS_VOTE_FORBIDDEN',
        403,
        `Principal "${rosterEntry!.principalId}" already voted in round ${currentRound.roundNumber} via agent "${priorPrincipalVote.voterAgentId}".`,
      );
    }

    // 7. Conflicted judge check (before self-vote so judge conflict yields specific code)
    if (rosterEntry!.role === 'judge') {
      const isExcluded = currentRound.tuple.judgeEligibility.excludedConflictPrincipals.includes(
        rosterEntry!.principalId,
      );
      const hasOptionConflict = Boolean(rosterEntry!.conflictWithOptions?.includes(vote.optionId));
      const authoredAdvocacy = run.advocateAuthorPrincipals.includes(rosterEntry!.principalId);
      if (isExcluded || hasOptionConflict || authoredAdvocacy) {
        reject(
          'JUDGE_CONFLICT_FORBIDDEN',
          403,
          `Judge "${rosterEntry!.agentId}" (principal "${rosterEntry!.principalId}") has a declared or authorship conflict.`,
        );
      }
    }

    // 8. Self-vote prevention (author cannot vote for own authored option/position)
    if (currentRound.tuple.forbidSelfVote && vote.optionId !== 'abstain') {
      const authors = currentRound.optionAuthorsByOption[vote.optionId] ?? [];
      if (authors.includes(rosterEntry!.agentId) || authors.includes(rosterEntry!.principalId)) {
        reject(
          'SELF_VOTE_FORBIDDEN',
          403,
          `Principal "${rosterEntry!.principalId}" cannot self-vote on option "${vote.optionId}" they authored.`,
        );
      }
    }

    const verified: VerifiedProtocolVote = {
      voteId: `vote-${sha256Hex(`${runId}:${currentRound.roundNumber}:${rosterEntry!.principalId}:${vote.nonce}`).slice(0, 16)}`,
      voterAgentId: rosterEntry!.agentId,
      voterPrincipalId: rosterEntry!.principalId,
      voterRole: rosterEntry!.role,
      roundNumber: currentRound.roundNumber,
      roundTupleDigest: currentRound.roundTupleDigest,
      evidenceRevision: currentRound.tuple.evidenceRevision,
      optionId: vote.optionId,
      nonce: vote.nonce,
      rationale: String(vote.rationale || '').slice(0, 500),
      signatureBase64: vote.signatureBase64,
      verifiedAt: new Date(this.nowMs()).toISOString(),
    };
    currentRound.votes.push(verified);
    this.persistState();
    return structuredClone(verified);
  }

  public finalizeRound(runId: string): SwarmRoundConsensusResult {
    const { run } = this.getRunAndBus(runId);
    const round = run.rounds[run.rounds.length - 1]!;
    if (round.finalized) {
      return structuredClone(round.finalized);
    }

    const now = this.nowMs();
    const tally: Record<string, number> = {};
    for (const opt of round.tuple.options) tally[opt] = 0;

    const substantiveVotes = round.votes.filter((v) => v.optionId !== 'abstain');
    for (const v of substantiveVotes) {
      tally[v.optionId] = (tally[v.optionId] ?? 0) + 1;
    }

    const judgeVote = substantiveVotes.find((v) => v.voterRole === 'judge') ?? null;

    let outcome: SwarmConsensusOutcome;
    let winnerOptionId: string | null = null;

    if (now >= round.tuple.expiresAtMs && (substantiveVotes.length < round.tuple.quorum ||
        (round.tuple.judgeEligibility.required && !judgeVote))) {
      outcome = round.tuple.timeoutRule === 'escalate_human' ? 'escalate_human' : 'unresolved_timeout';
    } else if (round.tuple.judgeEligibility.required && !judgeVote) {
      outcome = 'unresolved_missing_judge';
    } else if (substantiveVotes.length < round.tuple.quorum) {
      outcome = 'unresolved_no_quorum';
    } else {
      const sorted = Object.entries(tally).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      const topCount = sorted[0]?.[1] ?? 0;
      const leaders = sorted.filter(([, count]) => count === topCount).map(([opt]) => opt);
      if (leaders.length === 1) {
        outcome = 'consensus_reached';
        winnerOptionId = leaders[0]!;
      } else if (
        round.tuple.tieRule === 'independent_judge_tiebreak' &&
        judgeVote &&
        leaders.includes(judgeVote.optionId)
      ) {
        outcome = 'consensus_reached_via_judge_tiebreak';
        winnerOptionId = judgeVote.optionId;
      } else if (round.tuple.tieRule === 'escalate_human') {
        outcome = 'escalate_human';
      } else {
        outcome = 'unresolved_tie';
      }
    }

    const dissent: SwarmRoundDissent[] = substantiveVotes
      .filter((v) => winnerOptionId === null || v.optionId !== winnerOptionId)
      .map((v) => ({
        voterAgentId: v.voterAgentId,
        voterPrincipalId: v.voterPrincipalId,
        voterRole: v.voterRole,
        optionId: v.optionId,
        rationale: v.rationale,
      }));

    const result: SwarmRoundConsensusResult = {
      runId,
      roundNumber: round.roundNumber,
      protocol: round.tuple.protocol,
      roundTupleDigest: round.roundTupleDigest,
      evidenceRevision: round.tuple.evidenceRevision,
      outcome,
      winnerOptionId,
      quorumRequired: round.tuple.quorum,
      validDistinctVotes: substantiveVotes.length,
      tally,
      dissent,
      judgeVoteOptionId: judgeVote?.optionId ?? null,
      busMessagesNeverCountAsVotes: true,
      authorityBoundary: 'recommendation-only-human-approval-required',
      finalizedAt: new Date(now).toISOString(),
    };
    round.finalized = result;
    this.persistState();
    return structuredClone(result);
  }

  public listRunSummaries(): SwarmProtocolRunPublicSummary[] {
    this.assertCurrent();
    return Object.keys(this.runs)
      .sort()
      .map((id) => this.getRunSummary(id));
  }

  public getRunSummary(runId: string): SwarmProtocolRunPublicSummary {
    const { run, bus } = this.getRunAndBus(runId);
    const current = run.rounds[run.rounds.length - 1]!;
    return {
      runId: run.runId,
      name: run.spec.name,
      protocol: run.activeProtocol,
      executionMode: run.spec.executionMode,
      question: run.spec.question,
      evidenceRevision: current.tuple.evidenceRevision,
      options: [...current.tuple.options],
      currentRoundNumber: current.roundNumber,
      currentRoundTupleDigest: current.roundTupleDigest,
      busSnapshot: bus.getSnapshot(),
      rounds: structuredClone(run.rounds),
      protocolSwitches: structuredClone(run.protocolSwitches),
      authorityBoundary: 'recommendation-only-human-approval-required',
      busMessagesNeverCountAsVotes: true,
    };
  }
}

// =============================================================================
// 4. Deterministic Zero-Key 3-Protocol Identical-Input Comparison Runner
// =============================================================================

export const DEFAULT_COMPARISON_QUESTION =
  'Should the payment verification worker migrate from single-region polling to regional outbox consumers with strict idempotency keys before Q2 release?';

export const DEFAULT_COMPARISON_EVIDENCE_REV = 'ev-arch-2027-01-rev3';

export const DEFAULT_COMPARISON_OPTIONS = [
  'adopt_regional_outbox_with_canary',
  'keep_single_region_polling',
  'defer_until_q3_audit',
];

export function buildCanonicalProtocolYaml(protocol: SwarmProtocolKind, opts?: {
  question?: string;
  evidenceRevision?: string;
  options?: string[];
}): string {
  const q = JSON.stringify(opts?.question ?? DEFAULT_COMPARISON_QUESTION);
  const rev = JSON.stringify(opts?.evidenceRevision ?? DEFAULT_COMPARISON_EVIDENCE_REV);
  const options = opts?.options ?? DEFAULT_COMPARISON_OPTIONS;
  const optYaml = options.map(o => `  - ${JSON.stringify(o)}`).join('\n');

  if (protocol === 'hierarchical') {
    return `schemaVersion: swarm-protocol/v1
name: Hierarchical Architecture Review
protocol: hierarchical
executionMode: scripted_offline_fixture
question: ${q}
evidenceRevision: ${rev}
options:
${optYaml}
budgets:
  maxMessagesPerAgent: 4
  maxRunMessages: 16
  maxBytesPerMessage: 2048
  maxBytesPerAgent: 8192
  maxRunBytes: 32768
  maxFanOutPerMessage: 4
  maxRounds: 4
  maxQueueDepthPerRecipient: 12
  maxTotalQueueDepth: 32
  maxWallTimeMs: 120000
  maxConcurrentInferenceSlots: 2
  maxMeteredCostMicroUsd: 0
roster:
  - agentId: lead-arch
    principalId: principal-lead
    role: lead
  - agentId: mgr-reliability
    principalId: principal-mgr
    role: sub_manager
    reportsTo: lead-arch
  - agentId: spec-idempotency
    principalId: principal-spec-1
    role: specialist
    reportsTo: mgr-reliability
  - agentId: spec-latency
    principalId: principal-spec-2
    role: specialist
    reportsTo: mgr-reliability
channels:
  - channelId: dm-lead-mgr
    kind: dm
    writers: [lead-arch, mgr-reliability]
    readers: [lead-arch, mgr-reliability]
  - channelId: board-specialists
    kind: board
    writers: [mgr-reliability, spec-idempotency, spec-latency]
    readers: [lead-arch, mgr-reliability, spec-idempotency, spec-latency]
consensus:
  quorum: 3
  tieRule: escalate_human
  timeoutRule: unresolved_timeout
  judgeRequired: false
  forbidSelfVote: true
`;
  }

  if (protocol === 'peer_to_peer') {
    return `schemaVersion: swarm-protocol/v1
name: Peer-to-Peer Mesh Evaluation
protocol: peer_to_peer
executionMode: scripted_offline_fixture
question: ${q}
evidenceRevision: ${rev}
options:
${optYaml}
budgets:
  maxMessagesPerAgent: 4
  maxRunMessages: 16
  maxBytesPerMessage: 2048
  maxBytesPerAgent: 8192
  maxRunBytes: 32768
  maxFanOutPerMessage: 4
  maxRounds: 4
  maxQueueDepthPerRecipient: 12
  maxTotalQueueDepth: 32
  maxWallTimeMs: 120000
  maxConcurrentInferenceSlots: 2
  maxMeteredCostMicroUsd: 0
roster:
  - agentId: peer-sre
    principalId: principal-sre
    role: peer
  - agentId: peer-sec
    principalId: principal-sec
    role: peer
  - agentId: peer-cost
    principalId: principal-cost
    role: peer
  - agentId: peer-qa
    principalId: principal-qa
    role: peer
channels:
  - channelId: board-evidence
    kind: board
    writers: [peer-sre, peer-sec, peer-cost, peer-qa]
    readers: [peer-sre, peer-sec, peer-cost, peer-qa]
  - channelId: board-critique
    kind: board
    writers: [peer-sre, peer-sec, peer-cost, peer-qa]
    readers: [peer-sre, peer-sec, peer-cost, peer-qa]
consensus:
  quorum: 3
  tieRule: escalate_human
  timeoutRule: unresolved_timeout
  judgeRequired: false
  forbidSelfVote: true
`;
  }

  if (protocol === 'adversarial_debate') {
    return `schemaVersion: swarm-protocol/v1
name: Adversarial Structured Debate
protocol: adversarial_debate
executionMode: scripted_offline_fixture
question: ${q}
evidenceRevision: ${rev}
options:
${optYaml}
budgets:
  maxMessagesPerAgent: 4
  maxRunMessages: 16
  maxBytesPerMessage: 2048
  maxBytesPerAgent: 8192
  maxRunBytes: 32768
  maxFanOutPerMessage: 4
  maxRounds: 4
  maxQueueDepthPerRecipient: 12
  maxTotalQueueDepth: 32
  maxWallTimeMs: 120000
  maxConcurrentInferenceSlots: 2
  maxMeteredCostMicroUsd: 0
roster:
  - agentId: advocate-pro
    principalId: principal-pro
    role: advocate_pro
  - agentId: advocate-con
    principalId: principal-con
    role: advocate_con
  - agentId: verifier-peer
    principalId: principal-verifier
    role: peer
  - agentId: independent-judge
    principalId: principal-judge
    role: judge
channels:
  - channelId: board-debate
    kind: board
    writers: [advocate-pro, advocate-con, verifier-peer]
    readers: [advocate-pro, advocate-con, verifier-peer, independent-judge]
  - channelId: dm-judge-audit
    kind: dm
    writers: [independent-judge, verifier-peer]
    readers: [independent-judge, verifier-peer]
consensus:
  quorum: 3
  tieRule: independent_judge_tiebreak
  timeoutRule: escalate_human
  judgeRequired: true
  forbidSelfVote: true
`;
  }

  // self_organizing
  return `schemaVersion: swarm-protocol/v1
name: Self-Organizing Blackboard Swarm
protocol: self_organizing
executionMode: scripted_offline_fixture
question: ${q}
evidenceRevision: ${rev}
options:
${optYaml}
budgets:
  maxMessagesPerAgent: 4
  maxRunMessages: 16
  maxBytesPerMessage: 2048
  maxBytesPerAgent: 8192
  maxRunBytes: 32768
  maxFanOutPerMessage: 4
  maxRounds: 4
  maxQueueDepthPerRecipient: 12
  maxTotalQueueDepth: 32
  maxWallTimeMs: 120000
  maxConcurrentInferenceSlots: 2
  maxMeteredCostMicroUsd: 0
roster:
  - agentId: worker-alpha
    principalId: principal-alpha
    role: blackboard_worker
  - agentId: worker-beta
    principalId: principal-beta
    role: blackboard_worker
  - agentId: worker-gamma
    principalId: principal-gamma
    role: blackboard_worker
channels:
  - channelId: board-blackboard
    kind: board
    writers: [worker-alpha, worker-beta, worker-gamma]
    readers: [worker-alpha, worker-beta, worker-gamma]
consensus:
  quorum: 2
  tieRule: unresolved_tie
  timeoutRule: unresolved_timeout
  judgeRequired: false
  forbidSelfVote: true
`;
}

/**
 * Runs Hierarchical, Peer-to-Peer, and Adversarial Debate through their REAL protocol runners
 * and real budgeted `SwarmMessageBus` instances on the exact same frozen question, evidence,
 * options, and budget limits (zero API keys, `$0` cost).
 */
export function runThreeProtocolComparison(opts: {
  storeDir: string;
  forbiddenCheckoutDirs?: string[];
  question?: string;
  evidenceRevision?: string;
  options?: string[];
  nowMs?: () => number;
}): ThreeProtocolComparisonReport {
  const question = (opts.question ?? DEFAULT_COMPARISON_QUESTION).trim();
  const evidenceRevision = (opts.evidenceRevision ?? DEFAULT_COMPARISON_EVIDENCE_REV).trim();
  const options = (opts.options ?? DEFAULT_COMPARISON_OPTIONS).map(o => o.trim());
  const nowFn = opts.nowMs ?? (() => Date.now());
  const engine = new SwarmProtocolEngine({
    storeDir: opts.storeDir,
    forbiddenCheckoutDirs: opts.forbiddenCheckoutDirs,
    nowMs: nowFn,
  });

  const protocols: SwarmProtocolKind[] = ['hierarchical', 'peer_to_peer', 'adversarial_debate'];
  const identicalInputsDigest = sha256Hex(
    canonicalDecisionJson({
      question,
      evidenceRevision,
      options,
      protocols,
      maxMessagesPerAgent: 4,
      maxRunMessages: 16,
      maxMeteredCostMicroUsd: 0,
    }),
  );

  const results: ThreeProtocolComparisonEntry[] = [];

  for (const protocol of protocols) {
    const yaml = buildCanonicalProtocolYaml(protocol, { question, evidenceRevision, options });
    const spec = parseSwarmProtocolYaml(yaml);
    const keyPairs = new Map<string, PrincipalKeyPair>();
    const trustedPublicKeysByPrincipal: Record<string, string> = {};
    for (const r of spec.roster) {
      if (!keyPairs.has(r.principalId)) {
        const kp = generatePrincipalKeyPair(r.principalId);
        keyPairs.set(r.principalId, kp);
        trustedPublicKeysByPrincipal[r.principalId] = kp.publicKeyPem;
      }
    }

    const runId = `cmp-${protocol}-${identicalInputsDigest.slice(0, 8)}`;
    const created = engine.createRun({
      runId,
      specOrYaml: yaml,
      trustedPublicKeysByPrincipal,
    });
    const digest = created.currentRoundTupleDigest;

    const highlights: string[] = [];
    if (protocol === 'hierarchical') {
      engine.sendBusMessage(runId, { messageId: 'h-1', senderAgentId: 'lead-arch', channelId: 'dm-lead-mgr', recipientAgentIds: ['mgr-reliability'], roundNumber: 1, content: 'Delegate idempotency and latency evaluation under rev3 evidence.' });
      engine.sendBusMessage(runId, { messageId: 'h-2', senderAgentId: 'mgr-reliability', channelId: 'board-specialists', roundNumber: 1, content: 'Specialists: verify regional outbox failover & p99 latency delta.' });
      engine.sendBusMessage(runId, { messageId: 'h-3', senderAgentId: 'spec-idempotency', channelId: 'board-specialists', roundNumber: 1, content: 'Idempotency keys prevent double settlement across regional retry storms.' });
      engine.sendBusMessage(runId, { messageId: 'h-4', senderAgentId: 'spec-latency', channelId: 'board-specialists', roundNumber: 1, content: 'Canary rollout trims cross-region p99 by 62ms with bounded rollback.' });
      engine.sendBusMessage(runId, { messageId: 'h-5', senderAgentId: 'mgr-reliability', channelId: 'dm-lead-mgr', recipientAgentIds: ['lead-arch'], roundNumber: 1, content: 'Synthesis ready: both specialists back regional outbox with canary.' });

      for (const [agentId, principalId, optionId, rationale] of [
        ['lead-arch', 'principal-lead', options[0]!, 'Tiered specialist verification supports canary migration.'],
        ['mgr-reliability', 'principal-mgr', options[0]!, 'Rollback bounds verified under rev3 evidence.'],
        ['spec-idempotency', 'principal-spec-1', options[0]!, 'Idempotency ledger closes duplicate-delivery risk.'],
        ['spec-latency', 'principal-spec-2', options[2] ?? options[1]!, 'Prefer extra load testing before rollout.'],
      ] as const) {
        const vote = signProtocolVote(
          { runId, roundNumber: 1, roundTupleDigest: digest, voterAgentId: agentId, voterPrincipalId: principalId, optionId, evidenceRevision, nonce: `n-${agentId}`, rationale },
          keyPairs.get(principalId)!.privateKeyPem,
        );
        engine.submitAuthenticatedVote(runId, vote);
      }
      highlights.push('Strict lead -> sub-manager -> specialist ACL scoping (5 messages, 0 cross-tier leaks).');
    } else if (protocol === 'peer_to_peer') {
      engine.sendBusMessage(runId, { messageId: 'p-1', senderAgentId: 'peer-sre', channelId: 'board-evidence', roundNumber: 1, content: 'Outbox queue eliminates single-region polling stall on regional failover.' });
      engine.sendBusMessage(runId, { messageId: 'p-2', senderAgentId: 'peer-sec', channelId: 'board-critique', roundNumber: 1, content: 'Require strict per-region idempotency digest and HMAC log checks.' });
      engine.sendBusMessage(runId, { messageId: 'p-3', senderAgentId: 'peer-cost', channelId: 'board-critique', roundNumber: 1, content: 'Regional consumers stay neutral on cost when idle workers hibernate.' });
      engine.sendBusMessage(runId, { messageId: 'p-4', senderAgentId: 'peer-qa', channelId: 'board-evidence', roundNumber: 1, content: 'Canary fault-injection passed 100% duplicate-delivery refusal.' });
      // Demonstrate runaway peer chatter containment: peer-sre hits 4-msg cap on 5th attempt
      engine.sendBusMessage(runId, { messageId: 'p-5', senderAgentId: 'peer-sre', channelId: 'board-critique', roundNumber: 1, content: 'Confirmed canary health probe.' });
      engine.sendBusMessage(runId, { messageId: 'p-6', senderAgentId: 'peer-sre', channelId: 'board-critique', roundNumber: 1, content: 'Double-checked backoff jitter.' });
      engine.sendBusMessage(runId, { messageId: 'p-7', senderAgentId: 'peer-sre', channelId: 'board-critique', roundNumber: 1, content: 'Final readiness note.' });
      try {
        engine.sendBusMessage(runId, { messageId: 'p-8-overcap', senderAgentId: 'peer-sre', channelId: 'board-critique', roundNumber: 1, content: 'Excessive peer chatter over cap!' });
        throw new Error('Peer comparison did not enforce the message limit.');
      } catch (err) {
        if (!(err instanceof SwarmMessageBusError) || err.code !== 'AGENT_SEND_BUDGET_EXCEEDED') throw err;
      }

      for (const [agentId, principalId, optionId, rationale] of [
        ['peer-sre', 'principal-sre', options[0]!, 'Failover resilience justifies canary rollout.'],
        ['peer-sec', 'principal-sec', options[0]!, 'Idempotency + HMAC checks satisfy security invariants.'],
        ['peer-cost', 'principal-cost', options[1]!, 'Single-region polling keeps operational footprint minimal.'],
        ['peer-qa', 'principal-qa', options[0]!, 'Fault-injection verifies zero duplicate settlement.'],
      ] as const) {
        const vote = signProtocolVote(
          { runId, roundNumber: 1, roundTupleDigest: digest, voterAgentId: agentId, voterPrincipalId: principalId, optionId, evidenceRevision, nonce: `n-${agentId}`, rationale },
          keyPairs.get(principalId)!.privateKeyPem,
        );
        engine.submitAuthenticatedVote(runId, vote);
      }
      highlights.push('Peer mesh across evidence & critique boards; runaway chatter halted cleanly at 429 AGENT_SEND_BUDGET_EXCEEDED.');
    } else {
      // adversarial_debate
      engine.sendBusMessage(runId, { messageId: 'd-1', senderAgentId: 'advocate-pro', channelId: 'board-debate', roundNumber: 1, content: 'PRO: Regional outbox + canary cuts failover recovery time by 84% with verified idempotency.' });
      engine.sendBusMessage(runId, { messageId: 'd-2', senderAgentId: 'advocate-con', channelId: 'board-debate', roundNumber: 1, content: 'CON: Multi-region outbox increases operational complexity and risks split-brain if reconciliation is skipped.' });
      engine.sendBusMessage(runId, { messageId: 'd-3', senderAgentId: 'advocate-pro', channelId: 'board-debate', roundNumber: 1, content: 'PRO rebuttal: Fenced reservations force operator reconciliation before retry, eliminating split-brain.' });
      engine.sendBusMessage(runId, { messageId: 'd-4', senderAgentId: 'verifier-peer', channelId: 'board-debate', roundNumber: 1, content: 'VERIFIER: Confirmed fenced reservation test passes under rev3 evidence.' });
      engine.sendBusMessage(runId, { messageId: 'd-5', senderAgentId: 'independent-judge', channelId: 'dm-judge-audit', recipientAgentIds: ['verifier-peer'], roundNumber: 1, content: 'Audit check: confirm CON split-brain mitigation evidence digest.' });

      for (const [agentId, principalId, optionId, rationale] of [
        ['advocate-pro', 'principal-pro', options[0]!, 'Fenced reconciliation closes split-brain objection.'],
        ['advocate-con', 'principal-con', options[2] ?? options[1]!, 'Prefer more testing before broad regional rollout.'],
        ['verifier-peer', 'principal-verifier', options[0]!, 'Evidence rev3 verifies fencing and idempotency checks.'],
        ['independent-judge', 'principal-judge', options[0]!, 'Unconflicted judge ruling: PRO evidence + canary rollback meets acceptance criteria while preserving CON dissent for Q3 review.'],
      ] as const) {
        const vote = signProtocolVote(
          { runId, roundNumber: 1, roundTupleDigest: digest, voterAgentId: agentId, voterPrincipalId: principalId, optionId, evidenceRevision, nonce: `n-${agentId}`, rationale },
          keyPairs.get(principalId)!.privateKeyPem,
        );
        engine.submitAuthenticatedVote(runId, vote);
      }
      highlights.push('Structured PRO vs CON evidence challenge adjudicated by unconflicted independent judge with explicit dissent log.');
    }

    const consensus = engine.finalizeRound(runId);
    const summary = engine.getRunSummary(runId);
    results.push({
      protocol,
      runId,
      executionMode: 'scripted_offline_fixture',
      outcome: consensus.outcome,
      winnerOptionId: consensus.winnerOptionId,
      validDistinctVotes: consensus.validDistinctVotes,
      quorumRequired: consensus.quorumRequired,
      dissentCount: consensus.dissent.length,
      dissent: consensus.dissent,
      tally: consensus.tally,
      messageCount: summary.busSnapshot.messageCount,
      totalBytes: summary.busSnapshot.totalBytes,
      refusalCount: summary.busSnapshot.refusalCount,
      spentCostMicroUsd: summary.busSnapshot.spentCostMicroUsd,
      logRootHash: summary.busSnapshot.logRootHash,
      roundTupleDigest: consensus.roundTupleDigest,
      topologyHighlights: highlights,
    });
  }

  return {
    schemaVersion: SWARM_PROTOCOL_SCHEMA_VERSION,
    executionMode: 'scripted_offline_fixture',
    question,
    evidenceRevision,
    options,
    identicalInputsDigest,
    costUsd: 0,
    defaultSpendMode: 'Browse only · $0',
    authorityBoundary: 'recommendation-only-human-approval-required',
    busMessagesNeverCountAsVotes: true,
    results,
    generatedAt: new Date(nowFn()).toISOString(),
  };
}
