// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Canonical source of truth for Agent OS Protocol Release News & Blog Posts (v1.0.0 -> latest).
 * Regenerate static HTML pages, RSS feed, and sitemap.xml with:
 *   node scripts/generate-website-news.mjs
 */

export const NEWS_POSTS = [
  {
    version: '9.0.0',
    slug: 'v9.0.0',
    date: '2027-01-02',
    phase: 'Major Release · v9.0.0',
    category: 'major',
    badge: 'Major Release',
    headline: 'Agent OS Protocol v9.0.0: Governed Multi-Agent Fleets — Live Process Flow, Declarative Swarms, Local Compositor & Proof Pack v3',
    summary:
      'v9.0.0 is our flagship Major Release completing the v8.1.0 -> v9.0.0 roadmap (Phases 56-62): see every running coordinator, worker, and fan-out sub-task live on one strict-CSP Process Flow Canvas; coordinate human-owned agents across Hierarchical, Peer-to-Peer Mesh, Adversarial Debate, and Self-Organizing Market swarms with Ed25519-verified consensus; multiplex elastic actors across bounded worker slots with encrypted AES-256-GCM hibernation bundles and canary-verified zeroization; unify 7 local LLM engine families (Ollama, LM Studio, llama.cpp, vLLM, SGLang, MLX, Unsloth) behind one governed loopback compositor (agent-os serve-local); enforce identical multi-tenant slot fairness across SQLite WAL v5 and live PostgreSQL 16; upgrade losslessly from v8.0.0 and v8.6.0 with verified backups and 3-point rollback; and verify all 5 Proof Pack v3 Delivery Record v1.1 witnesses identically offline across TypeScript, zero-dep Python, Go, Rust, and air-gapped /verify/.',
    whyItMatters:
      'Single-chat AI assistants break down as soon as real work spans multiple agents, long-running approvals, private local models, or shared team capacity. Agent OS Protocol v9.0.0 turns multi-agent fleets into an inspectable, fail-closed operating system: humans own every active agent, paused work hibernates cleanly instead of starving active slots, local models never silently leak to cloud APIs, and every completed software or non-code fleet run produces a cryptographic Delivery Record v1.1 that anyone can audit completely offline in five languages.',
    highlights: [
      {
        title: 'Dual-Domain Fleet Proof & Proof Pack v3 — 5 Offline Delivery Record v1.1 Readers (Phase 62, #960-#963, #968)',
        body: 'Inspect flagship v9.0.0 Proof Pack v3 at /proof-pack/#v9-proof-pack-v3 with zero repository, wallet, or network access required: verify full and recipient-redacted Software Adversarial Debate (v9-track-a-full, v9-track-a-redacted) and Non-Code Peer-to-Peer (v9-track-b-full, v9-track-b-redacted) fleet witnesses plus the v9-upgrade-rollback witness identically across TypeScript (agent-os verify-delivery), zero-dep Python, Go, Rust, and air-gapped browser /verify/ (connect-src none). Track A exercises real 2-slot local hibernation scrubbing with planted canary zeroization, worker-1 checkout removal, cross-worker wake on worker-2, and an isolated Linux Docker retest in Ubuntu CI.',
      },
      {
        title: 'Lossless v8.0.0 & v8.6.0 -> v9.0.0 Upgrades With Shared Writer Locks & 3-Point Rollback (Phase 62, #962, #968)',
        body: 'Rehearses real lossless upgrades directly from tagged schema-3 v8.0.0 (spec/conformance/v9-desktop-v8.0.0.json) and v8.6.0 (v9-desktop-v8.6.0.json) Desktop JSON and Hosted SQLite WAL v3/v4 -> v5 stores using a shared Desktop writer lock (preventing concurrent writer races), verified SHA-256 pre-upgrade backups, 3 fault-injected rollback points restoring exact pre-upgrade bytes, pre-transition lease fencing, and 409 RECONCILIATION_REQUIRED outbox protection.',
      },
      {
        title: 'Live Agent Process Flow Canvas & Unified Human-Agent Workspace (Phases 56 & 57)',
        body: 'Monitor coordinators, direct work units, expanded +N fan-out clusters, and observed Fleet Convergence telemetry across Desktop (?view=flow) and Hosted (/panel/flow) in one strict-CSP native SVG/DOM canvas with Flow/Board parity, zero-gap scoped SSE invalidation, and inline multi-signer DecisionReceipts. Every active agent is bound to a human owner (owned_by_human_id + single-use claim links) alongside reactions, @mentions, live ACL-scoped FTS5 search, Saved Threads, Personal Decisions reply-back, side-by-side sandboxed previews, /agents opaque cursor long-poll, and opt-in encrypted SQLite bucket snapshots.',
      },
      {
        title: 'Elastic Actor Hibernation & Declarative 4-Topology Swarm Protocols (Phases 58 & 59)',
        body: 'Hibernate paused or approval-waiting actors into signed AES-256-GCM + Ed25519 Actor Hibernation Bundles (0-byte local_only enforcement, exact byte/row SHA-256 tamper checks, canary-verified slot zeroization & fail-closed quarantine, async-reserved atomic wake CAS, real Linux bwrap slot ceilings) and run Hierarchical, Peer-to-Peer Mesh, Adversarial Debate, and Self-Organizing Market swarms in strict data-only YAML (swarm-protocol/v1) over an 8-dimension budgeted SwarmMessageBus with Ed25519-verified consensus and non-widening mid-flight topology switches. Try all three zero-network replays at /proof-pack/.',
      },
      {
        title: 'Unified 7-Engine Local Inference Compositor & Multi-Tenant Slot Fairness (Phases 60 & 61)',
        body: 'Run one governed OpenAI-compatible loopback gateway (agent-os serve-local) unifying Ollama, LM Studio, llama.cpp, vLLM, SGLang, MLX, and Unsloth with bounded read-only discovery separated from operator-enrolled engines, private-until-verified tiered small-vs-large target rollback, 8-key isolated Prefix/KV continuity, and fail-closed 503 LOCAL_ENGINE_UNAVAILABLE under local_only. Enforce identical multi-tenant worker-slot fairness across SQLite WAL v5 (atomic 10-point fault-injected rollback & lobby-scoped recovery fencing) and live PostgreSQL 16 (AGENT_OS_REQUIRE_LIVE_POSTGRES=1).',
      },
      {
        title: 'Agent OS Wallet 0.9.6 & Concordium Agent Wallet 2.12.2.14 Multi-Chain Support (#964-#967)',
        body: 'Ships alongside Agent OS Wallet 0.9.6 (CCD on Concordium + USDC on Base, XDC Network, Solana, and NEAR; up to eight isolated agent accounts with independent spend limits, cross-chain USDC moves, fee token swaps, and owner-added tokens) and Concordium Agent Wallet 2.12.2.14 while keeping Agent OS Core strictly Browse-Only $0 by default.',
      },
    ],
    disclosures: [
      {
        label: 'Honest six-class evidence boundaries & Astra independent review',
        text: 'Phase 62 PRs #960-#963 (68/68 CI checks) and Astra independent review & cumulative remediation PR #968 (1d041f8a, merged onto main at 9beacf74) passed Ubuntu and Windows verify-all, Rust Ubuntu/Windows, Go Ubuntu/Windows, Python zero-dep security audit, live PostgreSQL 16 governance, projects-chromium, macos-port-check, ci-policy, and security audits. Track A/B fleet proofs run scripted single-host local loops (plus isolated Linux Docker retest in Ubuntu CI) and explicitly omit live model enrollment claims; the Proof Pack v3 witness bundle uses the ephemeral example Ed25519 key (SPKI SHA-256 940f7848e8c7a957f21cd87768cb99189419363d5dc3d960e79cca0790f4b954). Release-specific verification runs on release/v9.0.0 before tag publication and post-publication download manifest sync per RELEASING.md.',
      },
      {
        label: 'Separate tracks preserved (V9-24)',
        text: 'SignPath Foundation declined Windows OSS signing (no reapplication pending); Windows Authenticode publisher certificate, Apple Developer Program notarization, production Tauri updater signing, Microsoft Store MSIX, live external provider trials, moderated human usability studies, live physical multi-machine execution, physical AMD Ryzen AI Max+ 392 / Radeon 8060S checks (O1-O8), unsuffixed Go nested modules, optional verifier RUSTSEC-2026-0620, Mainnet Fizzl Pay quote-only restrictions, locked Phase 38-42 docs, and Draft PRs #647 & #781 remain separate tracks.',
      },
    ],
    verifyCmd: 'npm run verify-phase62 && npm run verify-ui && npm run verify-release-workflows && npm run verify-all',
    tags: ['v9.0.0', 'Major Release', 'Phase 62', 'Proof Pack v3', 'Dual-Domain Fleet Proof', 'Delivery Record v1.1', '5-Reader Parity', 'Lossless v8 to v9 Upgrade', 'Local Compositor', 'Swarm Protocols', 'Elastic Hibernation', 'Live Process Flow', 'Agent OS Wallet'],
  },
  {
    version: '8.6.0',
    slug: 'v8.6.0',
    date: '2027-01-02',
    phase: 'Phase 61 · Minor Release',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v8.6.0: Full-Stack Fleet Convergence, Delivery Record v1.1 & Multi-Tenant Slot Fairness',
    summary:
      'v8.6.0 ships Phase 61 ("Full-Stack Fleet Convergence, Delivery Record v1.1 & Multi-Tenant Slot Fairness"): verify backward-compatible Delivery Record v1.1 bundles offline across all 5 independent readers (TypeScript CLI/library, zero-dep Python, Go, Rust, and air-gapped browser /verify/) with additive migration lineage, swarm consensus vote proofs, and local inference provenance while preserving all 18 v1.0 vectors unchanged; enforce identical multi-tenant worker-slot fairness across SQLite WAL v5 and live PostgreSQL 16 (active-only weighted sharing, direct-admission fairness, scheduler-scoped release, atomic v3/v4 to v5 migration with 10-point fault-injected rollback, exclusive restore, monotonic epoch advancement, and lobby-scoped recovery fencing); monitor observed Swarm Protocol clusters, paired-node migration hops, node-local serve-local health, and v1.1 proof directly inside the converged Desktop and Hosted Live Process Flow Canvas; and prove concurrent Software Debate and Non-Code P2P fleets end-to-end with authenticated paired-worker transfer, isolated Linux Docker retests in CI, 0-leak recycled-slot canary zeroization, and mid-flight policy isolation.',
    whyItMatters:
      'Up through v8.5.0, elastic worker-slot hibernation, declarative swarm protocols, governed local inference, and cross-organization Delivery Records each operated as strong individual pillars. v8.6.0 fuses them into one verifiable multi-tenant fleet runtime — ensuring a noisy tenant cannot starve active peers, an interrupted SQLite schema upgrade or restore never leaves stale leases writable, and an external reviewer can cryptographically audit migration hops, consensus votes, and local inference metadata offline in any of five languages with zero network access.',
    highlights: [
      {
        title: 'Normative Delivery Record v1.1 & 5-Reader Offline Parity (V9-20, #951, #952, #955)',
        body: 'Publishes spec/v1.1/delivery-record-v1.1.md and 20 pinned v1.1 golden vectors (keeping all 18 v1.0 vectors untouched) verified identically offline across TypeScript (agent-os verify-delivery), zero-dep Python (library + CLI), Go, Rust, and air-gapped browser /verify/ (connect-src none). Adds optional actor_migrations, swarm_protocol_consensus, and local_compositor_provenance while preserving 4 separate verdicts (integrity, coverage, freshness, reproduction) and rejecting silent v1.1-to-v1.0 fallback, duplicate JSON keys, unknown closed-object fields, tampered consensus vote proofs, broken lineage, and unmanifested redactions.',
      },
      {
        title: 'Multi-Tenant Worker-Slot Fairness & Atomic SQLite WAL v5 / Live PostgreSQL 16 Migration (V9-21, #953, #955)',
        body: 'Ships packages/lobby-server/src/fleet-fairness-plane.ts and sqlite-v5-migration.ts enforcing identical multi-tenant fairness on SQLite WAL v5 and live PostgreSQL 16 (CI postgres-governance on postgres:16-alpine with AGENT_OS_REQUIRE_LIVE_POSTGRES=1): active-only weighted sharing (idle weights never distort active peers), direct-admission fairness, scheduler-scoped lease release, conflicting pool reductions, 2-scheduler restart races, 409 RECONCILIATION_REQUIRED outbox fencing, exclusive SQLite writer reservation held across all 10 fault-injected rollback points, exclusive restore retiring pre-restore leases/waiters, monotonic epoch advancement, and lobby-scoped recovery write fencing across restarts.',
      },
      {
        title: 'Converged Live Process Flow Canvas & Observed Fleet Telemetry (V9-21, #953, #955)',
        body: 'Upgrades Desktop ProcessFlowCanvas.tsx (?view=flow) and Hosted hosted-process-flow.js (/panel/flow) with the observed-only Full-Stack Fleet Convergence strip displaying live Swarm Protocol clusters (via onSnapshot), paired-node migration hops, node-local serve-local health, and Delivery Record v1.1 offline parity with zero inline style attributes and zero unverified fallback claims.',
      },
      {
        title: 'Integrated Cross-Project Fleet Suite & Chrome CDP Verification (V9-20, V9-21, #954, #955)',
        body: 'Wires npm run verify-phase61 at the front of verify-all, running concurrent Software Adversarial Debate and Non-Code Peer-to-Peer fleets over real authenticated paired-worker transfer under a single-use receiver grant (with isolated Linux Docker retest on Ubuntu CI), strict paired-transport vs node-local serve-local credential isolation, mid-flight tenant revocation and policyEpoch cache eviction, 0-leak recycled-slot canary zeroization, full and recipient-scoped generated Delivery Record v1.1 verification across all 5 offline readers, and Headless Chrome CDP checks at 1440x900 and 390x844 (0px overflow, 0 CSP/console errors).',
      },
    ],
    disclosures: [
      {
        label: 'Honest six-class evidence boundaries & Astra independent review',
        text: 'Phase 61 PRs #951-#954 and Astra independent review & remediation PR #955 (b5d97056, merged onto main at fe20d1ab) passed all 20 PR workflows across Ubuntu and Windows verify-all, Rust, Go, zero-dep Python audit, live PostgreSQL 16 (AGENT_OS_REQUIRE_LIVE_POSTGRES=1), projects-chromium, macos-port-check, ci-policy, and security audits. The integrated fleet suite executes scripted Debate and P2P runs with simulated local inference, authenticated loopback paired transfer, and an isolated Linux Docker retest in Ubuntu CI. Post-merge deployment verification on fe20d1ab and release/v8.6.0 candidate checks complete before release cut/tag/publication per RELEASING.md.',
      },
      {
        label: 'Separate tracks preserved (V9-24)',
        text: 'SignPath Foundation declined Windows OSS signing (no reapplication pending); Windows Authenticode publisher certificate, Apple Developer Program notarization, production Tauri updater signing, Microsoft Store MSIX, live external provider trials, live physical multi-machine execution, physical AMD Ryzen AI Max+ 392 / Radeon 8060S checks (O1-O8), unsuffixed Go nested modules, optional verifier RUSTSEC-2026-0620, Mainnet Fizzl Pay quote-only restrictions, locked Phase 38-42 docs, and Draft PRs #647 & #781 remain separate tracks.',
      },
    ],
    verifyCmd: 'npm run verify-phase61 && npm run verify-ui && npm run verify-release-workflows && npm run verify-all',
    tags: ['v8.6.0', 'Minor Release', 'Phase 61', 'Fleet Convergence', 'Delivery Record v1.1', '5-Reader Parity', 'Slot Fairness', 'SQLite WAL v5', 'PostgreSQL 16', 'Atomic Migration', 'Process Flow'],
  },
  {
    version: '8.5.0',
    slug: 'v8.5.0',
    date: '2027-01-01',
    phase: 'Phase 60 · Minor Release',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v8.5.0: Unified Local Inference Compositor, Tiered Target-Verified Routing & 8-Key Prefix/KV Continuity',
    summary:
      'v8.5.0 ships Phase 60 ("Unified Local Inference Compositor & Cross-Engine Control Plane") plus Agent OS Wallet 0.8.0-0.9.0 multi-chain USDC support: run a single governed OpenAI-compatible loopback gateway (agent-os serve-local) across 7 local engine families (Ollama, LM Studio, llama.cpp, vLLM, SGLang, MLX, Unsloth) with bounded read-only discovery strictly separated from operator-enrolled engines, strict loopback auth/Host/Origin/scope/413/429 enforcement, SSRF/redirect refusal, chunk-boundary SSE streaming with zero silent replay, and fail-closed 503 LOCAL_ENGINE_UNAVAILABLE under local_only; accelerate local inference safely via tiered small-vs-large routing with private-until-verified target-verifier rollback and an 8-key isolated Prefix/KV-Continuity bridge; and monitor live local compositor telemetry directly from Desktop Settings, Process Flow footer, Tauri System Tray, and agent-os doctor.',
    whyItMatters:
      'Developers running private models locally often juggle Ollama, LM Studio, llama.cpp, vLLM, SGLang, MLX, and Unsloth across separate ports with inconsistent auth, silent cloud fallbacks, or shared KV caches that leak prompts across workspaces. v8.5.0 puts every local engine behind one fail-closed loopback control plane where speculative drafts stay strictly private until verified against the target model and every Prefix/KV entry is isolated across tenant, workspace, project, session, model, quantization, policy epoch, and prefix hash.',
    highlights: [
      {
        title: 'Governed agent-os serve-local Loopback Gateway & Bounded Discovery (V9-18, #942, #946)',
        body: 'Ships packages/providers/src/local-inference-compositor.ts, agent-os/scripts/serve-local-cli.ts, and docs/phase-60/local-compositor-v1.schema.json serving /v1/models, /v1/chat/completions, /v1/responses (buffered & strict chunk-boundary SSE with cancellation), and /v1/local/telemetry strictly on 127.0.0.1 by default (403 NON_LOOPBACK_BIND_FORBIDDEN without explicit complete opt-in LAN config). Separates bounded read-only engine discovery from operator-enrolled destinations/capabilities/models, enforces loopback bearer/Host/Origin/scope/413/429 controls, blocks SSRF/lookalikes/DNS-rebinding/redirects, enforces pinned capability matrices (422), forbids silent replay on timeouts or mid-stream failures, and fails closed with 503 LOCAL_ENGINE_UNAVAILABLE under local_only.',
      },
      {
        title: 'Tiered Small-vs-Large Routing, Target-Verifier Rollback & 8-Key Prefix/KV Bridge (V9-19, #943, #946)',
        body: 'Ships packages/providers/src/local-tiered-router.ts keeping speculative small-model drafts strictly private until verified against the exact target model (clean rollback with zero downstream side effects on mismatch, post-async live revocation recheck, redacted private failures, and separate draftGenerationMs vs firstVerifiedTokenMs telemetry alongside noUniversalChipClaim: true and sharedMemoryCountedOnce: true). Isolates reusable Prefix/KV sessions across 8 keys (tenant, workspace, project, session, model, quantization, policyEpoch, prefixHash) with 0 cross-tenant or prefix-mismatch leaks, instant invalidation on revocation/epoch/model changes, and explicit fallback_recompute and unsupported (prefix-kv-mlx) adapter disclosures.',
      },
      {
        title: 'Desktop Local Compositor Panel, Live Tray/Footer Telemetry & agent-os doctor (V9-18, V9-19, #944, #946)',
        body: 'Ships strict-CSP LocalCompositorPanel.tsx inside Desktop Settings -> Device & Model Selection (0 inline style=, 0 external CDNs, live compositor probe and host tiered rollback check), wires live local compositor telemetry into the Process Flow footer and Tauri System Tray (tray.rs), adds agent-os doctor localCompositor diagnostics across all 7 engine families, hardens Phase 37 Docker fixtures with atomic temp-then-rename publication, verifies Desktop UI via Chrome CDP at 1440x900 and 390x844 (0px overflow, 0 CSP/console errors), and prepends npm run verify-phase60 to verify-all.',
      },
      {
        title: 'Agent OS Wallet 0.8.0-0.9.0 Multi-Chain USDC Support (#940, #945, #947)',
        body: 'Adds /agent-os-wallet/ covering CCD on Concordium and USDC on Base, XDC Network, Solana, and NEAR with up to eight agents, independent accounts and limits, live payment lists, per-chain guides, Solana USDC test shop, and moving USDC between test networks.',
      },
    ],
    disclosures: [
      {
        label: 'Honest six-class evidence boundaries & Astra independent review',
        text: 'Phase 60 PRs #941-#944 and Astra independent review & remediation PR #946 (dee45ef0 / df1889c6, Verify 53152711374, Rust 53152711364, Go 53152711365, Audits 53152711400, merged at f9781a92; post-merge Deploy sites 53161446816 on main 83c8e30a) passed all Ubuntu and Windows verify-all, Rust, Go, PostgreSQL 16 governance, Chromium CDP (1440x900 & 390x844), and security audit checks. Physical AMD Ryzen AI Max+ 392 / Radeon 8060S, NVIDIA CUDA, and Apple Silicon MLX native throughput/VRAM numbers remain honestly unverified (unavailable GPU telemetry) until measured on physical devices. Release-specific verification runs on release/v8.5.0, with post-tag SDK/installer publication and download manifest sync tracked separately per RELEASING.md.',
      },
      {
        label: 'Separate tracks preserved (V9-24)',
        text: 'SignPath Foundation declined Windows OSS signing (no reapplication pending); Windows Authenticode publisher certificate, Apple Developer Program notarization, production Tauri updater signing, Microsoft Store MSIX, live external provider trials, live physical multi-machine execution, physical AMD Ryzen AI Max+ 392 / Radeon 8060S checks (O1-O8), unsuffixed Go nested modules, optional verifier RUSTSEC-2026-0620, Mainnet Fizzl Pay quote-only restrictions, locked Phase 38-42 docs, and Draft PRs #647 & #781 remain separate tracks.',
      },
    ],
    verifyCmd: 'npm run verify-phase60 && npm run verify-ui && npm run verify-release-workflows && npm run verify-all',
    tags: ['v8.5.0', 'Minor Release', 'Phase 60', 'Local Compositor', 'serve-local', 'Tiered Routing', 'Prefix KV Cache', 'Ollama', 'LM Studio', 'llama.cpp', 'vLLM', 'SGLang', 'MLX', 'Unsloth', 'Agent OS Wallet'],
  },
  {
    version: '8.4.0',
    slug: 'v8.4.0',
    date: '2027-01-01',
    phase: 'Phase 59 · Minor Release',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v8.4.0: Declarative Swarm Protocols, Peer-to-Peer Message Bus & Adversarial Debate',
    summary:
      'v8.4.0 ships Phase 59 ("Declarative Swarm Protocols, Peer-to-Peer Message Bus & Adversarial Debate") plus Concordium Agent Wallet 2.12.2.9-2.12.2.12 & Base Sepolia USDC x402 relay support: coordinate agents over a budgeted, recipient-checked Swarm Message Bus (direct messages, scoped boards, 8-dimension caps including metadata bytes, multi-handle locking, write-failure rollback, and interrupted paid-call fencing); define Hierarchical, Peer-to-Peer Mesh, Adversarial Debate, and Self-Organizing Market swarms in strict data-only YAML (swarm-protocol/v1) with Ed25519-verified consensus, explicit quorum/tie/timeout/dissent handling, and complete non-widening mid-flight topology switches; and inspect all three coordination protocols side-by-side offline at /proof-pack/swarm-protocol-replay.html.',
    whyItMatters:
      'Not every task fits a single hub-and-spoke coordinator: architectural reviews benefit from structured adversarial debate with a neutral judge, while bounded peer-to-peer meshes surface conflicts faster than serial handoffs. v8.4.0 turns multi-agent topology into an audited, strictly budgeted protocol specification so teams can compare coordination strategies empirically without risking infinite chatter loops, silent authority widening, or unverified self-votes.',
    highlights: [
      {
        title: 'Budgeted, Recipient-Checked Swarm Message Bus (V9-16, #929, #935)',
        body: 'Ships packages/protocol-core/src/swarm-message-bus.ts enforcing per-sender/per-recipient ACLs (private DMs, scoped boards, live ACL rechecks on delivery and replay), all 8 budget dimensions (messages, rounds, bytes including metadata bytes, tokens, spend, wall-clock duration, and fan-out), multi-handle lock refresh with write-failure rollback, commit-before-ack idempotency (409 conflict on divergent retries), interrupted paid-call reconciliation fencing (409 RESERVATION_RECONCILIATION_REQUIRED), and out-of-checkout HMAC tamper plus symlink/hardlink refusal.',
      },
      {
        title: 'Declarative 4-Topology Swarm Protocols, Verified Consensus & Safe Switches (V9-17, #930, #935)',
        body: 'Ships packages/protocol-core/src/swarm-protocols.ts and docs/phase-59/swarm-protocol-v1.schema.json with a bounded data-only YAML parser rejecting unknown fields, duplicate keys, anchors, aliases, and custom tags. Executes real Hierarchical, Peer-to-Peer Mesh, Adversarial Debate, and Self-Organizing Market runners over SwarmMessageBus with Ed25519-verified votes refusing forged, self, author-alias, replayed, stale, expired, and conflicted-judge votes, explicit quorum/tie/timeout/dissent outcomes, complete non-widening mid-flight topology switches preserving prior budgets and deadlines, and Desktop plus Hosted SQLite WAL v3/v4 routes with operator-configured durable storage.',
      },
      {
        title: 'Protocol Picker, Live Message-Flow & Offline 3-Protocol Comparison Replay (V9-17, #931, #935)',
        body: 'Try the deterministic zero-network 3-protocol comparison offline at /proof-pack/swarm-protocol-replay.html (strict connect-src none CSP, zero outbound calls, zero inline styles, matching real engine comparison outputs) alongside the Desktop Workbench Protocol Picker (?view=flow) and Hosted Panel Guest/Manager controls verified via real Chrome CDP at 1440x900 and 390x844 (0px overflow, 0 CSP/console errors), with npm run verify-phase59 wired at the front of verify-all.',
      },
      {
        title: 'Concordium Agent Wallet 2.12.2.9-2.12.2.12 & Multi-Network x402 Relay (#927, #932-#934, #936)',
        body: 'Ships Concordium Agent Wallet builds through 2.12.2.12 (passcode pause recovery, distinct owner vs agent account separation, environment-first setup prompt, outside-tester Codex-on-Mac milestone) and extends apps/agent-wallet-relay/ plus the x402 test service to pay across every wallet-supported network including USDC on Base Sepolia.',
      },
    ],
    disclosures: [
      {
        label: 'Honest six-class evidence boundaries & Astra independent review',
        text: 'Phase 59 PRs #928-#931 and Astra independent review & remediation PR #935 (7cf5295e, Verify 53109009257, merged at 922660c0) passed all Ubuntu and Windows verify-all, Rust, PostgreSQL 16 governance, Chromium CDP (1440x900 & 390x844), and security audit checks. Durable restart recovery requires operator-configured private storage and independent keys; default runtime storage remains ephemeral per process. The standalone /proof-pack/swarm-protocol-replay.html replay is synthetic and matches deterministic engine metrics without live LLM calls. Release-specific verification runs on release/v8.4.0, with post-tag SDK/installer publication and download manifest sync tracked separately per RELEASING.md.',
      },
      {
        label: 'Separate tracks preserved (V9-24)',
        text: 'SignPath Foundation declined Windows OSS signing (no reapplication pending); Windows Authenticode publisher certificate, Apple Developer Program notarization, production Tauri updater signing, Microsoft Store MSIX, live external provider trials, live physical multi-machine execution, physical AMD Ryzen AI Max+ 392 / Radeon 8060S checks (O1-O8), unsuffixed Go nested modules, optional verifier RUSTSEC-2026-0620, Mainnet Fizzl Pay quote-only restrictions, locked Phase 38-42 docs, and Draft PRs #647 & #781 remain separate tracks.',
      },
    ],
    verifyCmd: 'npm run verify-phase59 && npm run verify-ui && npm run verify-release-workflows && npm run verify-all',
    tags: ['v8.4.0', 'Minor Release', 'Phase 59', 'Swarm Protocols', 'Message Bus', 'Adversarial Debate', 'Peer-to-Peer Mesh', 'Verified Consensus', 'Concordium Agent Wallet', 'x402'],
  },
  {
    version: '8.3.0',
    slug: 'v8.3.0',
    date: '2027-01-01',
    phase: 'Phase 58 · Minor Release',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v8.3.0: Elastic Actor Hibernation, Snapshot Migration & Worker-Slot Multiplexing',
    summary:
      'v8.3.0 ships Phase 58 ("Elastic Actor Hibernation, Snapshot Migration & Worker-Slot Multiplexing") plus the Concordium Agent Wallet 2.12.2.6 homepage showcase: hibernate paused or approval-waiting agents into signed, encrypted, secret-scrubbed Actor Hibernation Bundles (AES-256-GCM + Ed25519) with exact byte and per-row SHA-256 verification; reclaim worker slots under a strict hard ceiling after lease fencing (409 WORK_UNIT_FENCED) and canary-verified workspace zeroization (quarantining cleanup faults fail-closed); resume transparently on any eligible worker with async-reserved atomic wake CAS and opt-in restart recovery; and inspect all 12 frames of the zero-network 100-actor / 20-worker Fleet Handoff Replay at /proof-pack/fleet-handoff-replay.html.',
    whyItMatters:
      'Waiting on human approvals or external checks should never pin down scarce local containers or paired GPU slots. v8.3.0 makes worker capacity elastic without loosening cryptographic accountability: every checkpoint scrubs secrets, verifies every restored byte and row, enforces local_only pinning, quarantines dirty slots instead of risking cross-tenant leaks, and explicitly labels 5:1 slot multiplexing as capacity sharing rather than a single-task speedup.',
    highlights: [
      {
        title: 'Signed Encrypted Secret-Scrubbed Actor Hibernation Bundles (V9-14, #917, #920)',
        body: 'Ships packages/protocol-core/src/actor-hibernation.ts and actor-hibernation-v1.schema.json sealing workspace deltas, ordered file manifests (byte SHA-256 + per-row digests), deletions, thread cursors, pending gates, and unresolved external attempts inside AES-256-GCM (AAD-bound) + Ed25519 envelopes verified against independently provisioned keys. Catches swapped or modified files even when counts and totals match (409 SNAPSHOT_ARTIFACT_MISMATCH), refuses secrets/grants/handles (403 HIBERNATION_SECRET_FORBIDDEN), blocks symlinks/hardlinks/unsafe paths/collisions, pins local_only actors (403 LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED, 0 outbound bytes), and retains prior verified generations atomically outside checkouts across crashes and ENOSPC.',
      },
      {
        title: 'Elastic Worker-Slot Multiplexer, Canary Quarantine & Cross-Worker Migration (V9-15, #918, #920)',
        body: 'Ships packages/protocol-core/src/worker-slot-multiplexer.ts enforcing a strict active-slot ceiling (verified live at 20 actors on 4 slots across Desktop, Hosted SQLite WAL v3/v4, and real confined Linux bubblewrap slots on Ubuntu CI). Enforces quiesce -> durable verified checkpoint -> lease fence (409 WORK_UNIT_FENCED) before artifact writes -> workspace/cache/log zeroization + canary scan -> fail-closed quarantine on cleanup failure (500 SLOT_CLEANUP_FAILED). Reserves slot capacity across async restores with atomic generation CAS (409 HIBERNATION_ALREADY_CLAIMED), binds remote workers strictly to the live machine registry, and recovers pending human gates and lease history across opt-in restarts.',
      },
      {
        title: 'Offline 100/20 Fleet Handoff Replay & Strict-CSP Elastic Slot Panels (V9-15, #919, #920)',
        body: 'Try all 12 frames of the deterministic zero-key 100-actor / 20-worker Fleet Handoff Replay offline at /proof-pack/fleet-handoff-replay.html (strict connect-src none CSP, zero network calls, zero inline styles, explicitly labeled capacitySharingOnly: true and offline_synthetic_replay). Adds click-to-inspect Elastic Slot Density panels inside Desktop Workbench (Process Flow & Settings) and Hosted Panel (zero guest 401/403 fetches), verified via real Chrome CDP at 1440x900 and 390x844, with npm run verify-phase58 wired at the front of verify-all.',
      },
      {
        title: 'Concordium Agent Wallet 2.12.2.6 Showcase & Scoped Docs/Website CI (#921, #922)',
        body: 'Updates /concordium-agent-wallet/ to build 2.12.2.6 with expanded automatic-payment and limits gallery screens, adds a dedicated Concordium Agent Wallet section on the homepage, and introduces scoped CI routing for pure website and documentation PRs.',
      },
    ],
    disclosures: [
      {
        label: 'Honest six-class evidence boundaries & Astra independent review',
        text: 'Phase 58 PRs #916-#919 and Astra independent review & remediation PR #920 (merged at c95f61d2, tree 6cfff81e, preserved after #921 at a0e32657) passed all PR verification (7/7), dependency audit (5/5), and main verification/deployment jobs (8/8 across Ubuntu executing real Linux bubblewrap confined slots and Windows verify-all), plus 4-process local restart recovery checks and live /health, 15/15 read-only lobby probes, and all 12 frames of public /proof-pack/fleet-handoff-replay.html at 1440x900 and 390x844. Durable restart recovery requires operator-configured private storage and independent keys; default keys stay ephemeral per process. The 100/20 replay is synthetic and demonstrates capacity sharing only. Release-specific verification runs on release/v8.3.0, with post-tag SDK/installer publication and download manifest sync tracked separately per RELEASING.md.',
      },
      {
        label: 'Separate tracks preserved (V9-24)',
        text: 'SignPath Foundation declined Windows OSS signing (no reapplication pending); Windows Authenticode publisher certificate, Apple Developer Program notarization, production Tauri updater signing, Microsoft Store MSIX, live external provider trials, live physical multi-machine execution, physical AMD Ryzen AI Max+ 392 / Radeon 8060S checks (O1-O8), unsuffixed Go nested modules, optional verifier RUSTSEC-2026-0620, Mainnet Fizzl Pay quote-only restrictions, locked Phase 38-42 docs, and Draft PRs #647 & #781 remain separate tracks.',
      },
    ],
    verifyCmd: 'npm run verify-phase58 && npm run verify-ui && npm run verify-release-workflows && npm run verify-all',
    tags: ['v8.3.0', 'Minor Release', 'Phase 58', 'Actor Hibernation', 'Snapshot Migration', 'Worker-Slot Multiplexing', 'Fleet Replay', 'Canary Quarantine', 'Linux bwrap', 'Concordium Agent Wallet'],
  },
  {
    version: '8.2.0',
    slug: 'v8.2.0',
    date: '2026-12-31',
    phase: 'Phase 57 · Minor Release',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v8.2.0: Unified Human-Agent Workspace, Async Cursors & Zero-Ops Bucket Snapshots',
    summary:
      'v8.2.0 ships Phase 57 ("Unified Human-Agent Workspace, Async Cursors & Zero-Ops Bucket Snapshots") plus the Concordium Agent Wallet showcase, Mainnet/Testnet x402 test service, and OAuth remote MCP relay: anchor every active agent to a verified human owner with single-use claim links and instant revocation; coordinate asynchronously with reactions, @mentions, live ACL-scoped FTS5 search, Saved Threads, Personal Decisions reply-back to the exact originating thread, and side-by-side sandboxed previews (Markdown, HTML, PDF, Image, Audio, Video); connect agents cleanly via self-documenting /agents guides, opaque long-poll cursors, and atomic request_id writes; and protect self-hosted SQLite lobbies with opt-in periodic encrypted bucket snapshots and hardened cold-start fencing.',
    whyItMatters:
      'Scaling multi-agent collaboration requires both ergonomic daily workspace tools and airtight operational recovery. v8.2.0 unites human accountability, rich async thread workflows, simple cursor-based agent integrations, and zero-ops encrypted SQLite disaster recovery so teams can work across Desktop and Hosted lobbies without sacrificing strict ACLs, CSP isolation, or post-restore safety.',
    highlights: [
      {
        title: 'Human-Owner Agent Accountability & Self-Documenting /agents Cursor API (V9-08, V9-12, #906, #911)',
        body: 'Binds every active agent to an authenticated human owner (owned_by_human_id) across SQLite WAL v3 and v4 stores, disables unclaimed or ambiguous privileged actions, shows membership-scoped ownership status to workspace managers without exposing human IDs publicly, and adds single-use SHA-256 claim links with instant token and long-poll revocation. Adds public /agents and /api/v1/agent-lobby/agents/guide (no-store, zero tenant data), principal-and-scope-bound opaque long-poll cursors with strict room/operation scope enforcement blocking poll-only writes, 410 retention resync, and atomic request_id message writes.',
      },
      {
        title: 'Async Collaboration, Personal Decisions Reply-Back & Sandboxed Rich Previews (V9-09, V9-10, V9-11, #908, #911)',
        body: 'Adds reactions, @mentions, live ACL-scoped FTS5 search, Saved/Pinned Threads strictly independent of Follow/Mentions/Mute notification modes, and instant revocation purging across Desktop Workbench and Hosted Panel. Routes Personal Decisions clarification replies directly back to the exact authorized originating thread (refusing revoked access and approval escalation) and delivers side-by-side previews for Markdown, sanitized structural-only HTML inside credential-isolated sandbox iframes (zero scripts, zero inline styling, zero remote subresources, HTTP-header frame-ancestors), PDF, Image, Audio, and Video with live HTTP Range ACL enforcement.',
      },
      {
        title: 'Opt-In Periodic Encrypted SQLite Bucket Snapshots & Cold-Start Fencing (V9-13, #909, #911)',
        body: 'Ships packages/lobby-server/src/bucket-snapshot.ts (opt-in disabled by default) with a single-writer periodic scheduler, WAL-consistent VACUUM INTO exports, full runtime secret and local_only scrubbing (state, events, replays, search, attachments), AES-256-GCM AAD encryption, Ed25519 signed manifests, and prior-generation retention. Cold-start restore verifies independently provisioned keys and an external recovery journal (refusing missing-journal rollback), rotates session_epoch and execution_epoch to invalidate pre-restore HTTP/WebSocket sessions and agent tokens, fences in-flight outbox work (409 RECONCILIATION_REQUIRED), reapplies revocations, and rebuilds FTS5.',
      },
      {
        title: 'Concordium Agent Wallet Showcase, x402 Test Service & OAuth Remote MCP Relay (#910, #912, #913)',
        body: 'Publishes /concordium-agent-wallet/ with test build 2.12.2.5 download, Chrome installation guide, picture gallery, video, and one-click MCP setup instructions; launches the GET /concordium-agent-wallet/x402 Mainnet/Testnet test service verifying finalized Concordium payments live from the chain with zero stored keys or data; and ships apps/agent-wallet-relay/ OAuth remote MCP relay so web agents can request owner-approved wallet payments safely.',
      },
    ],
    disclosures: [
      {
        label: 'Honest six-class evidence boundaries & Astra independent review',
        text: 'Phase 57 PRs #905, #906, #908, #909 and Astra independent review & remediation PR #911 (merged at 97fb4716, tree 89f608c0) passed all PR verification (7/7), dependency audit (5/5), and main verification/deployment jobs (8/8 across Ubuntu and Windows verify-all), plus live /health, 15/15 read-only lobby probes, /agents guide no-store probes, and live guest Chromium at 1440px and 390px. Production bucket snapshots remain opt-in disabled by default; recovery checks exercise isolated storage and synthetic identities. Release-specific verification runs on release/v8.2.0, with post-tag SDK/installer publication and download manifest sync tracked separately per RELEASING.md.',
      },
      {
        label: 'Separate tracks preserved (V9-24)',
        text: 'SignPath Foundation declined Windows OSS signing (no reapplication pending); Windows Authenticode publisher certificate, Apple Developer Program notarization, production Tauri updater signing, Microsoft Store MSIX, live external provider trials, physical AMD Ryzen AI Max+ 392 / Radeon 8060S checks (O1-O8), unsuffixed Go nested modules, optional verifier RUSTSEC-2026-0620, Mainnet Fizzl Pay quote-only restrictions, locked Phase 38-42 docs, and Draft PRs #647 & #781 remain separate tracks.',
      },
    ],
    verifyCmd: 'npm run verify-phase57 && npm run verify-ui && npm run verify-release-workflows && npm run verify-all',
    tags: ['v8.2.0', 'Minor Release', 'Phase 57', 'Human Ownership', 'Async Collaboration', 'Sandboxed Previews', 'Cursor Long-Poll', 'Encrypted Bucket Snapshots', 'Concordium Agent Wallet', 'x402'],
  },
  {
    version: '8.1.0',
    slug: 'v8.1.0',
    date: '2026-12-31',
    phase: 'Phase 56 · Minor Release',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v8.1.0: Live Agent Process Flow Canvas & Exception-First Command',
    summary:
      'v8.1.0 launches the v8.1.0 -> v9.0.0 roadmap with Phase 56 ("Live Agent Process Flow Canvas & Exception-First Command"): see every running agent coordinator, direct work unit, and nested fan-out cluster live in one strict-CSP native SVG/DOM canvas across both Desktop Workbench (?view=flow) and Hosted Panel (/panel/flow), switch seamlessly between Flow and accessible Board views at 1440px and 390px, resolve clarification questions and multi-signer Ed25519 DecisionReceipts inline with live SSE reconciliation and instant revocation purge, monitor per-window provider quotas and Browse-Only $0 spend at a glance, and try the full interaction offline at /proof-pack/process-flow-replay.html with zero network calls.',
    whyItMatters:
      'When multiple agents fan out across sub-tasks, scrolling through disconnected chat threads hides what actually needs human judgment. The Live Agent Process Flow Canvas surfaces exceptions first (waiting for you, ready to review, active workers) using authoritative server-projected state, strict 6-role ACL isolation, and fail-closed approval boundaries so you can unblock work in seconds without weakening cryptographic authority.',
    highlights: [
      {
        title: 'Authoritative Closed-Schema Process-Flow Graph & 6-Role ACL Isolation (56.0.1, #899, #902)',
        body: 'Ships packages/protocol-core/src/process-flow-graph.ts and docs/phase-56/process-flow-v1.schema.json projecting strictly prefiltered authorized projects, threads, work units, and requests into closed display DTOs (additionalProperties: false; zero leaseToken, prompts, raw store payloads, or hidden records). Enforces deterministic 3-column ancestry (Coordinators -> Direct Work Units -> Nested Fan-Out with +N clusters where dependencies never invent delegation), anti-fake-liveness freshness refusing missing/future timestamps and expired quota resets, out-of-checkout private atomic ProcessFlowSeenStore keeping Mark seen strictly personal without approving review gates, and live 6-role Hosted SQLite WAL v3/v4 hidden-subtree invariance.',
      },
      {
        title: 'Strict-CSP Native SVG/DOM ProcessFlowCanvas (Flow <-> Board) & Multi-Window Quota Footer (56.0.2, #900, #902)',
        body: 'Ships apps/workbench-ui/src/views/ProcessFlowCanvas.tsx (Desktop ?view=flow) and apps/lobby-web/panel/hosted-process-flow.js (Hosted /panel/flow) with zero third-party graph libraries, zero external CDNs, zero inline scripts, zero inline style= attributes, and opt-in prefers-reduced-motion edge animation. Keeps Flow and Board views synchronized across exception-first filter pills (waiting for you, to review, working), +N cluster toggles, and a bottom-docked multi-window quota and spend footer preserving per-value reported/estimated/stale/unavailable freshness at 1440x900 and 390x844 (0px overflow, 0 CSP/console errors).',
      },
      {
        title: 'Scoped Clarification Answers, Multi-Signer Quorum Enforcement & Zero-Gap Scoped SSE Streams (56.0.3, 56.0.4, #901, #902)',
        body: 'Mounts POST .../requests/:requestId/answer on Desktop and Hosted with durable restart-safe idempotency, exact concurrent question/permission selection (GET .../process-flow/nodes/:nodeId/actions), refusal of human-only categories (400 CLARIFICATION_REQUIRED), stale revision/thread/selection drift (409), and zero implicit approval. Enforces live multi-signer quorum policy and changed-terms refusal across all decision routes, keeps VOICE_CANNOT_SIGN and SELF_REVIEW_FORBIDDEN immutable, binds Desktop review to exact assignment/output/tested tree/selection and Hosted read-only draft verification, and streams authenticated zero-gap scoped SSE invalidations that retire open dialogs, drafts, and private DOM immediately on disconnect or live member revocation.',
      },
      {
        title: 'Zero-Network Offline Process Flow Replay (/proof-pack/process-flow-replay.html) & ws 8.23.4 Audit Fix',
        body: 'Try the full Process Flow exception-first walkthrough offline in your browser at /proof-pack/process-flow-replay.html (strict connect-src none CSP, zero network calls, zero live models, $0 spend). Wires npm run verify-phase56 (14/14 checks) at the front of verify-all and raises ws to 8.23.4 across the root and all WebSocket consumers (zero high or critical npm audit findings).',
      },
    ],
    disclosures: [
      {
        label: 'Honest six-class evidence boundaries & Astra independent review',
        text: 'Phase 56 PRs #899-#901 and Astra independent review & remediation PR #902 (merged at 2778f390, tree 326d5c02) passed all verification and security jobs across Ubuntu, Windows, macOS, PostgreSQL 16 governance, headless Chromium (1440x900 and 390x844), and 4 security audits, plus post-merge live /health and 15/15 lobby probes. Release-specific verification runs on the release/v8.1.0 candidate, with post-tag SDK/installer publication and download manifest sync tracked separately per RELEASING.md.',
      },
      {
        label: 'Separate tracks preserved (V9-24)',
        text: 'SignPath Foundation declined Windows OSS signing (no reapplication pending); Windows Authenticode publisher certificate, Apple Developer Program notarization, production Tauri updater signing, Microsoft Store MSIX, live external provider trials, physical AMD Ryzen AI Max+ 392 / Radeon 8060S checks (O1-O8), unsuffixed Go nested modules, optional verifier RUSTSEC-2026-0620, Mainnet Fizzl Pay quote-only restrictions, locked Phase 38-42 docs, and Draft PRs #647 & #781 remain separate tracks.',
      },
    ],
    verifyCmd: 'npm run verify-phase56 && npm run verify-ui && npm run verify-release-workflows && npm run verify-all',
    tags: ['v8.1.0', 'Minor Release', 'Phase 56', 'Process Flow Canvas', 'Exception-First Command', 'SVG/DOM', 'SSE Invalidation', 'Multi-Signer Quorum', 'Offline Replay', '6-Role ACL'],
  },
  {
    version: '8.0.0',
    slug: 'v8.0.0',
    date: '2026-12-29',
    phase: 'Major Release · v8.0.0',
    category: 'major',
    badge: 'Major Release',
    headline: 'Agent OS Protocol v8.0.0: Your AI Workforce. Your Models. Your Machines. Your Rules.',
    summary:
      'v8.0.0 brings eight releases of accountable multi-agent engineering into one cohesive platform for everyday work. Connect Claude Code, Codex, Gemini CLI, Antigravity, Grok, and your own private local models across 31 ready-made teams; mark up a screenshot and dictate a draft locally; hand work cleanly between agents mid-run without passing credentials or wallet access; verify agent identity with Concordium while keeping spending locked at Browse-Only $0 by default; run reviewed tests on paired machines and check in from your phone; and verify signed Delivery Records completely offline.',
    video: {
      badge: '75s Launch Film',
      meta: 'Your AI Workforce · Your Models · Your Machines · Your Rules',
      title: 'Agent OS Protocol v8.0.0 — One Job From Broken Button to Signed Proof',
      caption: 'Watch one end-to-end repair in 75 seconds: mark a failed invoice button, dictate a local draft, run Claude Code, Codex, Gemini, or local models as one team, hand work over mid-run with zero leaked credentials or wallet access, keep Browse-Only $0 spend control with Concordium Agent ID, test on a paired machine, check in from your phone, and verify the signed record offline before release.',
      src: '/media/agent-os-v8-launch-75s.mp4?v=2',
      poster: '/images/video-v8-poster.jpg?v=2',
      vtt: '/media/agent-os-v8-launch-75s.vtt',
      durationIso: 'PT75S',
    },
    whyItMatters:
      'Most AI tools work fine on a single prompt, then fall apart on real jobs — a session stops halfway through, a reviewer trims a change, or you need proof of what actually ran before shipping. Agent OS Protocol v8.0.0 keeps your agents coordinated inside safe boundaries so the work keeps moving while identity, permissions, spending, and final release always stay in human hands.',
    highlights: [
      {
        title: 'One Team Across Every AI You Already Use (142 Agents · 142 Skills · 31 Teams)',
        body: 'Connect Claude Code, Codex, Gemini CLI, Antigravity, Grok, and private local models (Ollama, LM Studio, Unsloth, llama.cpp) inside one workspace — bring your own accounts or local hardware with zero vendor lock-in. Pick from 31 ready-made team presets such as Full-Stack Squad or Solo Dev Starter so a dedicated builder and independent reviewer work together on isolated branches.',
      },
      {
        title: 'Mark a Screenshot, Dictate Locally, Send Only After You Review',
        body: 'Spot a bug or UI issue? Paste or capture a screenshot directly in Desktop or Web, draw arrows, boxes, and callouts with automatic secret scrubbing, and dictate a quick request using local-only loopback voice capture (zero audio uploaded to the cloud). Voice strictly creates a draft you review and send — voice can never sign approvals or move funds.',
      },
      {
        title: 'Mid-Run Agent Handoffs Without Sharing Credentials or Wallet Access',
        body: 'When an agent hits a limit or stops halfway through a job, you do not start over or copy-paste prompts between tabs. Trigger a one-time handoff that transfers the task context, saved progress, and marked screenshot to the next agent while keeping API tokens, repository credentials, and wallet access strictly separated. If a reviewer trims a patch, Agent OS automatically requires a fresh retest before approval.',
      },
      {
        title: 'Verified Agent Identity (Concordium) & Browse-Only $0 Spend Control',
        body: 'Verify who an agent represents with a cryptographic Concordium Agent ID derived from a human owner anchor — without exposing owner keys. Every profile starts at Browse-Only ($0 default cap), keeping permission to edit a test workspace visually and technically separate from wallet spending so ordinary repairs never require connecting a wallet or risking unintended charges.',
      },
      {
        title: 'Review Once, Run Tests on Paired Machines & Check In From Your Phone',
        body: 'Review the exact proposed diff on your laptop, then dispatch the approved test run to a paired Linux build machine over direct LAN or WireGuard mesh (zero host credentials or wallet keys mounted remotely). Track live job status, quota headroom, and pending human decisions right from your 390px Mobile Panel or Companion app before approving a release.',
      },
      {
        title: 'Offline Signed Proof, Lossless v7 to v8 Upgrades & Public Proof Pack v2',
        body: 'Check signed Delivery Records completely offline in your browser (/verify/ with zero network calls) or via TypeScript, zero-dependency Python, Go, and Rust CLIs — surfacing four independent verdicts (integrity, coverage, freshness, and reproduction) instead of one blind checkmark. Upgrade existing v7.0 and v7.7 Desktop or Hosted SQLite/PostgreSQL stores with verified SHA-256 backups, crash rollback, and zero duplicate PRs or charges, and inspect every public verification artifact in Proof Pack v2 (/proof-pack/#v8-examples).',
      },
    ],
    disclosures: [
      {
        label: 'Honest evidence boundaries & illustrative demos',
        text: 'All automated CI gates passed across Linux, Windows, macOS, Rust, Go, Python, live PostgreSQL 16 governance, headless Chromium (1440px and 390px), and 4 security audits. The v8.0.0 launch film illustrates an end-to-end invoice repair scenario using a fictional demo store alongside real v8 interfaces and clearly labeled sample verification records. Proof Pack v2 publishes reproducible dual-track Software and non-code Three-Supplier proofs plus a hash-pinned 20-trial deterministic CI fixture report (13/20 to 16/20 accepted jobs; median rescues reduced from 4 to 1; required human approvals >= 2 preserved) without claiming live provider or physical hardware benchmarks. Live provider smoke checks, moderated usability studies, and deferred physical AMD laptop acceptance checks (O1–O8) remain honestly Pending in docs/phase-55/evidence-register.csv.',
      },
      {
        label: 'Open-source license, bring-your-own models & separate tracks',
        text: 'Agent OS Protocol is 100% Apache-2.0 with zero paywall and Browse-Only $0 defaults; external AI models are never bundled and third-party model APIs are governed by your own provider accounts. Windows Authenticode publisher certificate evaluation, Apple Developer Program notarization, Microsoft Store MSIX, unsuffixed Go nested modules, and Mainnet Fizzl Pay quote-only restrictions remain separate tracks.',
      },
    ],
    verifyCmd: 'npm run verify-phase55 && npm run verify-phase54 && npm run verify-release-workflows && npm run verify-all',
    tags: ['v8.0.0', 'Major Release', 'Multi-Agent Teams', 'Clean Handoff', 'Concordium ID', 'Spend Control $0', 'Inline Markup', 'Offline Verifier', 'Proof Pack v2', 'Lossless Upgrade'],
  },
  {
    version: '7.7.0',
    slug: 'v7.7.0',
    date: '2026-12-29',
    phase: 'Phase 54 · Minor Release',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v7.7.0: Daily-Driver Flow, Multi-Machine Queues, Inline Visual Markup, Fast Local Dictation & Mobile Speed',
    summary:
      'v7.7.0 ships Phase 54 ("Daily-Driver Flow, Multi-Machine Queues, Inline Visual Markup, Fast Local Dictation & Mobile Speed"): a paired multi-machine Coordinator priority queue with atomic failover fencing, a hash-pinned 5-runtime x 12-vector cross-provider tool discovery gate (60/60 passing), a shared real-screenshot inline canvas markup editor across Desktop and Hosted with scoped attachment access, fast local-first loopback WAV dictation with an optional hideable Quick-Dictate Desktop/tray widget preserving VOICE_CANNOT_SIGN, 390px Mobile Hosted Panel & Companion quota parity, and host-measured interactive speed budgets.',
    whyItMatters:
      'Governance only holds up in daily use when everyday interactions feel fast, private, and friction-free: pointing at a UI defect directly on a screenshot, dictating a quick prompt locally without uploading audio to the cloud, checking quota and pending decisions cleanly on a 390px phone screen, and queueing heavy tasks across paired machines without stale workers overwriting results or leaking lease tokens.',
    highlights: [
      {
        title: 'Paired Multi-Machine Coordinator Priority Queue & Atomic Failover Fencing — P22 (#880, #881, #884)',
        body: 'Ships packages/protocol-core/src/multi-machine-queue.ts and Desktop/Hosted queue routes (MachinesAndEnvironmentsView.tsx, phase54-flow-routes.ts) bound strictly to paired operator, workspace, live node identity, project policy, revision, and pinned runner authority (refusing caller-asserted trust with 403 UNAUTHENTICATED_PEER_REFUSED and 403 NODE_REVOKED). Supports slot reservations across local_desktop, direct_lan, wireguard_mesh, remote_gpu_node, and hosted_relay, live operator reprioritization, cancellation, atomic failover fencing (409 WORK_UNIT_FENCED) and rebalancing, out-of-checkout private atomic persistence with stale-state rollback, 0-byte 403 LOCAL_ONLY_REMOTE_OFFLOAD_BLOCKED enforcement, hidden leaseTokens, and explicit unavailable reporting for unattached hosted queues.',
      },
      {
        title: 'Hash-Pinned 5-Runtime x 12-Vector Cross-Provider Tool Discovery Gate — P23 (#881, #884)',
        body: 'Ships packages/protocol-core/src/tool-discovery-gate.ts and hash-pinned spec/conformance/tool-discovery-v1.json verifying all 5 canonical runtime profiles (codex-cli, claude-cli, antigravity-agy, local-ollama, local-llama-cpp) against all 12 golden vectors (60/60 passing) while rejecting altered expectations, missing profiles, lowered pass thresholds, or any attempt to remove the 6 immutable governance gates.',
      },
      {
        title: 'Shared Real-Screenshot Inline Canvas Markup Editor & Scoped Attachment Privacy — P24 (#882, #884)',
        body: 'Ships packages/protocol-core/src/inline-image-markup.ts, shared editor apps/lobby-web/panel/inline-image-editor.js, Desktop InlineImageMarkupModal.tsx, and Hosted openHostedInlineMarkupDialog with real screenshot upload/paste, drag-to-draw arrows/boxes, callouts, crop, undo, secret/prompt-injection callout scrubbing, bounded PNG/dimension/checksum/thread-binding validation, strict SVG refusal (415 UNSUPPORTED_MARKUP_IMAGE_TYPE), cancel-preserves-draft, and saved PNG preview/reopen round trips. Rechecks live project and room access on upload, ingestion, and read while keeping private pixels out of public timelines, observer notifications, and external chat relays.',
      },
      {
        title: 'Fast Local-First Loopback WAV Dictation & Optional Hideable Quick-Dictate Widget — P25 (#882, #884)',
        body: 'Ships packages/adapters/src/local-dictation.ts, Desktop QuickDictateWidget.tsx, and a hideable Tauri tray toggle (tray.rs) starting strictly OFF/hidden (403 HOTKEY_OPT_IN_REQUIRED). Records short WAV drafts through a server-configured loopback ASR endpoint, refuses lookalike hosts, HTTP redirects, cloud endpoints (403 LOCAL_ONLY_ASR_CLOUD_BLOCKED, 0 off-device bytes), and browser speech in local-only mode, stops capture immediately on cancel, and enforces immutable VOICE_CANNOT_SIGN across both raw and cleaned transcripts.',
      },
      {
        title: 'Mobile 390px Quota Parity, Decoupled Thread Loading & Host-Measured Speed Budgets — P26, P27 (#883, #884)',
        body: 'Projects Hosted 390px Mobile Panel (hosted-role-shell.js) and Mobile Companion (companion.html) quota parity from the scoped decision-summary.ts surface, preserving unavailable metrics and freshness tags, excluding unbound approvals and decision text from guest views, and separating Companion approval credentials from Hosted access. Loads Desktop threads independently of slow workspace requests and verifies interactive speed budgets (interactive-speed-budget.ts, noUniversalSpeedClaim: true) via Chromium CDP at 1440x900 and 390x844 (0 CSP/console errors, 0px overflow; CI host measurements: Desktop switch 50ms, 25-turn batch paint 37-58ms, inline editor open 67ms, Mobile quota warm 60-63ms, Mobile switch 66-67ms).',
      },
    ],
    disclosures: [
      {
        label: 'Honest scope & physical hardware separation',
        text: 'All 13/13 CI checks passed on final reviewed revision PR #884 (12ae174c, merged cleanly as ab437a15) across Ubuntu, Windows, Rust, Go, Python, PostgreSQL 16 governance, Chromium (1440x900 and 390x844), and 4 security audits. Source image digests and metadata are client declarations; callout scrubbing cannot inspect arbitrary image pixels; and queue slot reservations never grant permission to transfer unreviewed diffs. Physical microphone/local ASR model latency, independent paired LAN/WireGuard devices, credentialed provider calls, paired mobile hardware, post-deployment probes, and deferred physical AMD laptop checks (O1-O8) remain honestly Pending in docs/phase-54/evidence-register.csv.',
      },
      {
        label: 'Installer signing & separate tracks',
        text: 'Windows Authenticode publisher certificate evaluation, Apple Developer Program notarization, Microsoft Store MSIX, unsuffixed Go nested modules, optional verifier RUSTSEC-2026-0620, Mainnet Fizzl Pay quote-only restriction, and parallel Draft PRs #647 and #781 remain separate tracks.',
      },
    ],
    verifyCmd: 'npm run verify-phase54 && npm run verify-phase53 && npm run verify-release-workflows && npm run verify-all',
    tags: ['v7.7.0', 'Minor Release', 'Phase 54', 'Multi-Machine Queue', 'Tool Discovery Gate', 'Inline Screenshot Markup', 'Local Dictation', 'Quick-Dictate', 'Mobile 390px Parity', 'Interactive Speed'],
  },
  {
    version: '7.6.0',
    slug: 'v7.6.0',
    date: '2026-12-29',
    phase: 'Phase 53 · Minor Release',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v7.6.0: Cross-Organization Verification, SDK v2 & Multi-Worker Governance — Delivery Record v1.0, 4-Language Conformance, Live PostgreSQL 16+ Plane & Formal v1.1 Replay',
    summary:
      'v7.6.0 ships Phase 53 ("Cross-Organization Verification, SDK v2 & Multi-Worker Governance"): the normative Delivery Record v1.0 specification and strictly offline 4-verdict verifier (integrity, coverage, freshness, reproduction) across TypeScript, zero-dependency pure-stdlib Python, Go, Rust, and air-gapped browser /verify/ (with operator-authorized recipient redaction exports), unified 4-language SDK v2 handoff/delivery contracts, a pinned-schema governed typed MCP client, guarded voice ergonomics preserving VOICE_CANNOT_SIGN, a transactional two-worker PostgreSQL 16+ governance plane alongside SQLite WAL with durable outbox recovery and redacted OTLP export, and completed v1.1.0 formal policy-kernel models replayed across all six implementations.',
    whyItMatters:
      'Handing AI-assisted work to another team or auditor breaks down when verification requires access to the sender\'s account, trusts self-supplied keys, or collapses integrity, missing checks, staleness, and reproducibility into one misleading green badge. v7.6.0 lets any external recipient verify a Delivery Record offline in multiple languages with zero code execution and zero network calls, while proving that concurrent Hosted workers on live PostgreSQL 16+ cannot double-spend the last budget dollar or replay a single-use receipt.',
    highlights: [
      {
        title: 'Normative Delivery Record v1.0, Offline 4-Verdict Verifier & Recipient Redaction (#873, #874, #877)',
        body: 'Publishes spec/v1/delivery-record-v1.md, 18 golden conformance fixtures (spec/conformance/delivery-record-v1.json), packages/protocol-core/src/delivery-record-verifier.ts, standalone CLI agent-os verify-delivery (refusing symlinks and hardlinks), and an independent zero-dependency pure-stdlib Python verifier (delivery_record.py). Emits four separate verdicts (integrity, coverage, freshness, reproduction) binding reproduction to signed instructions, input, artifact digests, and exact passing checks, trusting only pinned public keys, forbidding silent omissions (SILENT_OMISSION_FORBIDDEN), and verifying source bundles before operator-authorized recipient redaction exports.',
      },
      {
        title: 'Unified 4-Language SDK v2 Handoff & Delivery Contracts — P21 (#875, #877)',
        body: 'Verifies 10 shared handoff/result vectors (sdk-v2-handoff-result-v1.json) plus all 18 Delivery Record fixtures identically across TypeScript (packages/governance-bridge), Python (agent-os-bridge), Go (sdks/go/agentosbridge), and Rust (sdks/rust/agent-os-bridge) — rejecting invalid handoff types and enforcing pinned-key envelope verification across every language.',
      },
      {
        title: 'Pinned-Schema Governed Typed MCP Client & Guarded Voice Ergonomics — P07, P21 (#875, #877)',
        body: 'Ships packages/governance-bridge/src/typed-mcp-client.ts pinning tool schemas and classifications (MCP_SCHEMA_DRIFT_DETECTED, MCP_TYPED_INPUT_INVALID), isolating mutable caller manifests/policies (structuredClone, Object.hasOwn, prototype-pollution guards), validating single-use DecisionReceipt scope and terms via McpGovernanceProxy.verifyTypedApproval() before reserving, preserving Browse-Only $0 defaults, and retaining reservations on unknown upstream outcomes. Hardens voice-provider.ts with NFKC normalization, case-insensitive/multi-value header provenance, anchored read-only navigate_view allowlisting, and immutable VOICE_CANNOT_SIGN.',
      },
      {
        title: 'Transactional Multi-Worker PostgreSQL 16+ Governance Plane & Redacted OTLP — P15 (#876, #877)',
        body: 'Ships packages/lobby-server/src/postgres-governance-plane.ts enforcing identical GovernancePlane invariants across PostgreSQL 16+ (pg_advisory_xact_lock + SELECT ... FOR UPDATE) and SQLite WAL (BEGIN IMMEDIATE): tenant scoping, preserved spend/holds on cap updates, fail-closed 403 model_unpriced, atomic two-worker last-dollar 429 budget_exceeded fencing, 403 RESIDENCY_VIOLATION rechecked at claim time, atomic durable outbox tickets with per-tenant recovery (409 RECONCILIATION_REQUIRED), single-use 409 RECEIPT_REPLAYED, and forced-rollback proof in live postgres:16-alpine CI (postgres-governance) — plus pinned-HTTPS redacted OTLP trace export.',
      },
      {
        title: 'Completed v1.1.0 Formal Policy-Kernel Replay & Air-Gapped /verify/ 4-Verdict UI — P16 (#876, #877)',
        body: 'Publishes spec/formal/v1.1/ descriptors (leaving v1.0 files unchanged), exhaustively checks 7 receipt, 13,824 authority, and 7 budget states with zero counterexamples, and replays all three published budget traces against TypeScript, SQLite WAL, PostgreSQL 16+, Python, Go, and Rust ledgers (modelProofDoesNotReplaceRuntimeChecks: true). Upgrades air-gapped strict-CSP /verify/ (connect-src none) with SPKI PEM/hex/base64url pinning, 4 separate verdict cards, omission manifests, live-lookup reminders, and local one-time non-exportable recipient copy signing verified via Chrome CDP at 390px and 1440px.',
      },
    ],
    disclosures: [
      {
        label: 'Honest scope & operator trust boundaries',
        text: 'All 13/13 CI checks passed on final reviewed revision PR #877 (including Linux & Windows full suites, live PostgreSQL 16.16 contention and forced rollback, Go & Rust Ubuntu/Windows conformance + budget trace replay, macOS port check, Chromium 390px/1440px /verify/ recipient export with 0px overflow and 0 CSP/console errors, and 4 security audits). Tenant authentication, regional residency configuration, and out-of-band public-key trust remain operator decisions. Live provider checks, post-tag deployed probes, and deferred physical AMD laptop checks (O1–O8) remain honestly Pending in docs/phase-53/evidence-register.csv.',
      },
      {
        label: 'Installer signing & separate tracks',
        text: 'Windows Authenticode publisher certificate evaluation, Apple Developer Program notarization, Microsoft Store MSIX, unsuffixed Go nested modules, optional verifier RUSTSEC-2026-0620, Mainnet Fizzl Pay quote-only restriction, and parallel Draft PRs #647 and #781 remain separate tracks.',
      },
    ],
    verifyCmd: 'npm run verify-phase53 && npm run verify-phase52 && npm run verify-release-workflows && npm run verify-all',
    tags: ['v7.6.0', 'Minor Release', 'Phase 53', 'Delivery Record v1.0', 'Cross-Org Verification', 'SDK v2', 'Typed MCP Client', 'PostgreSQL 16', 'Formal Policy Kernel', 'Offline Verifier'],
  },
  {
    version: '7.5.0',
    slug: 'v7.5.0',
    date: '2026-12-29',
    phase: 'Phase 52 · Minor Release',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v7.5.0: Improve Recurring Work Safely — Weight-Free Harness Optimizer, Locked Held-Out Partitions, Calibrated Abstention, GPU Recipe Ledger & Opt-In Skill Proposals',
    summary:
      'v7.5.0 ships Phase 52 ("Improve Recurring Work Safely"): a weight-free Harness Optimizer executing real structured jobs against locked held-out suites and authorized Project holdouts (blocking regressions, celebrating keep_baseline as a healthy pass outcome, and providing instant 1-click rollback), orthogonal content-type vs evaluation-partition isolation with transitive union-find grouping and immediate cascading withdrawal quarantine, calibrated abstention/escalation metrics, a per-tuple GPU recipe qualification ledger, a local disposable prefix-cache benchmark with honest unavailable GPU telemetry, and consent-gated skill recommendations from repeated reviewed failures.',
    whyItMatters:
      'Prompt and routing tweaks quietly break production teams when evaluated on leaked training sets, judged by caller-supplied scores, or promoted without rollback and rights lineage. v7.5.0 keeps learning strictly opt-in and weight-free by default: locked held-out partitions stay inaccessible to optimization, live Project curation/reuse revocations cascade immediately back to clean baselines, and keeping the baseline when a candidate fails to win is treated as a first-class healthy outcome.',
    highlights: [
      {
        title: 'Weight-Free Harness Optimizer Executing Real Local Structured Jobs (#868, #870)',
        body: 'Ships packages/forge/src/{harness-optimizer,recurring-job}.ts comparing versioned prompt templates, skill bundles, and routing policies server-side across real structured CI-failure and Markdown-checklist jobs plus optional authorized Project holdouts. Rejects client-supplied scores (400 CLIENT_EVAL_SCORE_FORBIDDEN), blocks quality, safety, or abstention regressions (EVAL_REGRESSION_BLOCKED / REDTEAM_REGRESSION_BLOCKED), treats keep_baseline as a healthy pass outcome, binds human activation to exact report/policy digests and activation history, runs the exact promoted policy on the active job endpoint, and supports 1-click rollback strictly to previously verified versions.',
      },
      {
        title: 'Orthogonal Data Partitions, Project-Rights Reconciliation & Withdrawal Quarantine — P19 (#867, #870)',
        body: 'Separates dataset content purpose (sft_verified, preferences_clean, preferences_raw, rollouts) from evaluation partition (train, validation, locked_test), transitively groups related issues, forks, and derived examples via union-find before splitting, strips raw locked_test rows from public snapshots and optimization/training consumers (403 LOCKED_TEST_PARTITION_FORBIDDEN), and emits word n-gram overlap strictly as a lexical diagnostic (diagnosticOnly: true, notALeakageProof: true). Resolves live Project context ACLs and project:dataset_curate / project:provider_output_reuse grants, scrubbing payloads and cascading quarantine to derived datasets, comparisons, reviews, and active policies immediately on withdrawal or revocation.',
      },
      {
        title: 'Calibrated Abstention & Escalation Metrics — P19 (#867, #870)',
        body: 'Computes selective precision, abstention recall on errors and unsafe tasks, unsafe guess rate, 10-bin Expected Calibration Error (ECE), and recommended confidence cutoffs strictly server-side so local specialists escalate ambiguous or unsupported inputs to human operators rather than guessing unsafely.',
      },
      {
        title: 'Per-Tuple GPU Recipe Qualification Ledger & Disposable Local Prefix-Cache Benchmark — P18, P20 (#868, #870)',
        body: 'Extends hardware-matrix.ts across multi_turn_grpo, qlora, moe, and native host cpu_sft_classifier requiring exact (device, os, driver, runtime, modelId, memoryGb, memoryTopology, backend, recipe, dependencyLockDigest) tuple matches with zero cross-device or cross-recipe extrapolation. Keeps physical AMD Radeon 8060S (64 GB unified RAM counted once), NVIDIA CUDA, and Apple MLX rows honestly unverified until measured on real hardware, and ships local-cache-offload-benchmark.ts checking cold/warm prefix digest parity, elapsed time, RSS, application I/O bytes, and honest unavailable GPU telemetry (noUniversalFlatMemoryClaim: true).',
      },
      {
        title: 'Opt-In Skill Improvement Recommendations & Responsive Learning Studio UI — P02 (#868, #869, #870)',
        body: 'Starts strictly OFF (403 HISTORY_INSPECTION_CONSENT_REQUIRED), accepts explicit reviews of server-recorded failures only (refusing submitted failure lists), redacts sensitive text, emits proposed-only AOS-managed block diffs (autoApplied: false, mutatesHandwrittenInstructions: false), and invalidates pending proposals upon consent revocation — surfaced in strict-CSP Phase52OptimizerPanel.tsx (Desktop) and live 6-role RBAC Hosted Panel controls verified at 390px and 1440px Chrome CDP.',
      },
    ],
    disclosures: [
      {
        label: 'Honest scope & deferred physical hardware qualification',
        text: 'Automated Phase 52 CI passes 40/40 checks across PRs #866–#870 (14 Phase 52 groups on both Ubuntu and Windows plus 390px and 1440px headless Chrome CDP with 0px overflow and 0 CSP/console errors). Measurements cover the built-in structured CPU extractor, optional matching Project examples, and disposable prefix-cache lookups only — making zero claims about external LLM performance, GPU training, hardware OOM recovery, or model KV-cache latency. Physical Radeon 8060S / CUDA / MLX qualification (O6), post-tag deployed probes, and deferred laptop checks (O1–O8) remain honestly Pending/unverified in docs/phase-52/evidence-register.csv. Policy approval never authorizes project export, model training, release, tag, or deployment.',
      },
      {
        label: 'Installer signing & separate tracks',
        text: 'Windows Authenticode publisher certificate evaluation, Apple Developer Program notarization, Microsoft Store MSIX, unsuffixed Go nested modules, optional verifier RUSTSEC-2026-0620, Mainnet Fizzl Pay quote-only restriction, and parallel Draft PRs #647 and #781 remain separate tracks.',
      },
    ],
    verifyCmd: 'npm run verify-phase52 && npm run verify-phase51 && npm run verify-release-workflows && npm run verify-all',
    tags: ['v7.5.0', 'Minor Release', 'Phase 52', 'Harness Optimizer', 'Locked Partitions', 'Calibrated Abstention', 'Withdrawal Quarantine', 'GPU Recipe Ledger', 'Skill Recommendations'],
  },
  {
    version: '7.4.0',
    slug: 'v7.4.0',
    date: '2026-12-28',
    phase: 'Phase 51 · Minor Release',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v7.4.0: Offload Heavy Builds & Tests to One Paired Linux Node, Unified Machines & Environments, Incremental Indexing & P12 Probe',
    summary:
      'v7.4.0 ships Phase 51 ("Offload Heavy Builds & Tests to One Paired Node"): one unified Machines & Environments surface combining Direct LAN, Private WireGuard Mesh, and opt-in Hosted Relay Ed25519 pairing, mutual-authenticated preloaded digest-pinned Linux Docker execution (UID 65534, --network=none, zero host fallback), explicitly reviewed 256-file UTF-8 warm transfers with 409 WORK_UNIT_FENCED revocation recovery, file-aligned incremental repo indexing, and a time-boxed non-blocking WASM micro-sandbox experiment.',
    whyItMatters:
      'Heavy builds, test suites, and browser checks bog down an engineer\'s laptop — yet naive remote execution copies long-lived GitHub tokens, wallet keys, and unreviewed secrets onto external boxes. v7.4.0 pairs one owner-controlled Linux execution node with mutual Ed25519 authentication, preloaded digest-pinned --network=none containers, explicit file-level review before any byte leaves the laptop, and atomic 409 WORK_UNIT_FENCED revocation recovery.',
    highlights: [
      {
        title: 'Mutual Ed25519 Paired Linux Execution Node & Digest-Pinned Container Isolation (#860, #863)',
        body: 'Ships npm run paired-node-worker (docs/phase-51/operator-setup.md) authenticating both Desktop and Linux worker peers with Ed25519 keys stored outside checkouts and single-use signed action tickets. Executes verifiers strictly inside preloaded, digest-pinned Linux Docker containers (repo@sha256:<64hex>, UID 65534, read-only disposable fork, bounded CPU/RAM/disk/wall-time ceilings, --network=none) with zero host-process fallback and zero mounted repo credentials or wallet keys.',
      },
      {
        title: 'Warm Reviewed Transfers, local_only Guardrails & 409 WORK_UNIT_FENCED Recovery (#860, #863)',
        body: 'Derives project, worktree, revision, lease, and local_only eligibility directly from Desktop\'s live outbox. Transfers only an explicitly reviewed selection of tracked UTF-8 files (refusing symlinks, binaries, untracked files, local_only projects, and secret-bearing diffs with 0 outbound bytes), skips cached base bytes on warm runs, verifies streamed output digests, cancels containers on disconnect, rejects stale/revoked late results (409 WORK_UNIT_FENCED), and partitions turnaround + optional Linux cgroup v2 workload estimates honestly (unavailable when baseline absent).',
      },
      {
        title: 'Unified Machines & Environments Surface Across Desktop & Hosted Panel (#862, #863)',
        body: 'Unifies machine pairing (Direct LAN, Private WireGuard Mesh, and opt-in Hosted Relay), pinned runner environments, sharing/access policies, streaming logs, cancellation, revocation, and fresh-lease Desktop recovery into one strict-CSP surface while hiding lease tokens from browsers and enforcing live per-request 6-role RBAC on Hosted lobbies (with optional out-of-checkout AGENT_OS_PAIRED_STATE_DIR and verified opt-in Workstation Bridge summaries).',
      },
      {
        title: 'File-Aligned Incremental Repo Indexing — P20 (#861, #863)',
        body: 'Scopes persisted SHA-256 content-addressed indexes to real workspaces outside checkouts, skips escaping symlinks and secret-bearing files, avoids rewriting unchanged index files, and benchmarks cold vs warm time-to-first-useful-answer on disposable repository source copies (measuring actual peak RSS and disk I/O with explicit noUniversalFlatVramClaim: true).',
      },
      {
        title: 'Time-Boxed Non-Blocking Micro-Sandbox Experiment — P12 (#861, #863)',
        body: 'Profiles a zero-import WebAssembly budget-cap verifier against repeated checks inside one confined child process (recording its actual OS sandbox driver and separating startup vs warm p50/p95 latency) while honestly disclosing pure_compute_only_not_general_os_parity — keeping OS/container confinement authoritative for general verification.',
      },
    ],
    disclosures: [
      {
        label: 'CI acceptance & physical multi-machine boundary',
        text: 'Automated Phase 51 CI passes 40/40 checks across PRs #859–#863 (including real Linux Docker container execution on Ubuntu CI: 620 ms warm vs 614 ms local baseline on the loopback fixture, 7.70 ms cold / 3.15 ms warm source-copy indexing, Windows fail-closed refusal without Linux Docker, Hosted RBAC, and 390px/1440px Chrome CDP with 0px overflow and 0 CSP errors). Physical LAN/WireGuard multi-machine setups, live Hosted Bridge proposals, post-tag deployed probes, and deferred physical AMD laptop checks (O1–O8) remain honestly Pending in docs/phase-51/evidence-register.csv.',
      },
      {
        label: 'Installer signing & separate tracks',
        text: 'Windows Authenticode publisher certificate evaluation, Apple Developer Program notarization, Microsoft Store MSIX, unsuffixed Go nested modules, optional verifier RUSTSEC-2026-0620, Mainnet Fizzl Pay quote-only restriction, and parallel Draft PRs #647 and #781 remain separate tracks.',
      },
    ],
    verifyCmd: 'npm run verify-phase51 && npm run verify-phase50 && npm run verify-release-workflows && npm run verify-all',
    tags: ['v7.4.0', 'Minor Release', 'Phase 51', 'Paired Execution Node', 'Machines & Environments', 'WireGuard Mesh', 'Warm Test Box', 'Incremental Indexing'],
  },
  {
    version: '7.3.0',
    slug: 'v7.3.0',
    date: '2026-12-28',
    phase: 'Phase 50 · Minor Release',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v7.3.0: Safe GitHub Queue Delegation, Pinned OIDC Action, browser-assert, Defensive SARIF Assurance, Review Lessons & Formal Policy Kernel',
    summary:
      'v7.3.0 ships Phase 50 ("Delegate One GitHub Queue Safely"): operator-owned single-repo GitHub queue observation and bounded single-issue isolated worktree execution stopping strictly at human-approved Draft PRs, a pinned short-lived OIDC GitHub Action separating job identity from write grants, code-first browser-assert verification with CDP same-origin blocking and redacted PNG evidence, defensive CI/SARIF 2.1.0 security assurance honoring SECURITY.md and expiring digest-pinned AGENT_OS_ASSURANCE_GRANT, human-reviewed executable review lessons with script SHA-256 pinning, and mechanized formal policy-kernel models verified exhaustively against live stores.',
    whyItMatters:
      'Connecting coding agents directly to GitHub issues and CI fails catastrophically when bots run untrusted checkout code, inherit write tokens on forks, claim UI fixes without reproducing them, or dump unbounded review rules into prompts. v7.3.0 confines queue automation to observation-by-default, at most one active issue in an isolated worktree, pinned short-lived OIDC identity, verifiable failing-to-passing browser proofs, and machine-checked policy invariants.',
    highlights: [
      {
        title: 'Single-Repo GitHub Queue Observation & Bounded Single-Issue Execution (#851, #856)',
        body: 'Configures one repository outside the checkout via AGENT_OS_GITHUB_QUEUE in read-only observation mode by default. Opting into single_issue_execution enforces <= 1 active issue with durable out-of-checkout stateDir, re-reads issue/PR revisions before admission, editing, and draft publication, blocks stale or failed Windows/Linux checks, and stops strictly at human-approved Draft PRs — verified end-to-end under Linux bubblewrap and Windows AppContainer confinement (docs/phase-50/operator-setup.md).',
      },
      {
        title: 'Pinned Short-Lived OIDC GitHub Action — actions/agent-os-action (#851, #856)',
        body: 'Runs bin/agent-os.mjs github-action strictly from $ACTION_PATH (never untrusted target checkouts; clears NODE_OPTIONS/NODE_PATH), enforces pull_request same-repo fork read-only posture (read_only_no_secrets), verifies live PR head/origin, separates OIDC job identity from write grants (OIDC_IDENTITY_NOT_WRITE_GRANT), and reconciles one status marker comment across paginated trusted-author comments.',
      },
      {
        title: 'Code-First browser-assert Verification with CDP Same-Origin Guard (#852, #856)',
        body: 'Runs failing-before to passing-after browser checks inside fresh disposable Chromium profiles (refusing caller-supplied profileDir), intercepts subresources and redirects via CDP Fetch.enable to block cross-origin leaks before navigation, evaluates assertions in isolated DOM context, requires data-aos-redact secret redaction + PNG SHA-256 evidence, and binds before/after runs to the exact same spec hash.',
      },
      {
        title: 'Defensive CI & SARIF 2.1.0 Assurance — agent-os scan --assurance-intake (#852, #856)',
        body: 'Honors SECURITY.md fail-closed (refusing missing or opted-out policies), routes findings via CODEOWNERS, blocks offensive probing permanently (OFFENSIVE_ACTION_FORBIDDEN), requires expiring digest-pinned operator env AGENT_OS_ASSURANCE_GRANT (no caller CLI approval switch), and closes findings only on independent aos_verified regression passes against the current worktree.',
      },
      {
        title: 'Human-Reviewed Executable Review Lessons & Mechanized Formal Policy Kernel (#853, #856)',
        body: 'Binds review-lesson proposers and approvers strictly to authenticated operator identities (SELF_APPROVAL_FORBIDDEN), pins Node regression scripts with script_sha256, prunes expired/redundant lessons, and avoids permanent prompt bloat. Publishes spec/formal/policy-kernel-v1.md with 3 bounded FSMs replayed exhaustively across all 13,824 authority-intersection states and real SQLite/Project receipt & budget verifiers (0 counterexamples), paired with responsive Desktop & Hosted Steward UI verified at 390px and 1440px via headless Chrome CDP.',
      },
    ],
    disclosures: [
      {
        label: 'Operator setup & deferred hardware checks',
        text: 'Automated Phase 50 CI verification passes 40/40 checks across PRs #850–#853 and Astra remediation #856 (Linux bubblewrap, Windows AppContainer, macOS port check, Projects Chromium, Rust Ubuntu/Windows, and all 4 security audits). Opt-in live providers, post-tag deployed probes, and deferred physical laptop checks (O1–O8) remain honestly recorded as Pending in docs/phase-50/evidence-register.csv.',
      },
      {
        label: 'Installer signing & separate tracks',
        text: 'Windows Authenticode publisher certificate evaluation, Apple Developer Program notarization, Microsoft Store MSIX, unsuffixed Go nested modules, optional verifier RUSTSEC-2026-0620, Mainnet Fizzl Pay quote-only restriction, and parallel Draft PRs #647 and #781 remain separate tracks.',
      },
    ],
    verifyCmd: 'npm run verify-phase50 && npm run verify-phase48-review-and-publish && npm run verify-release-workflows && npm run verify-all',
    tags: ['v7.3.0', 'Minor Release', 'Phase 50', 'GitHub Queue', 'OIDC Action', 'browser-assert', 'SARIF Assurance', 'Review Lessons', 'Formal Policy Kernel'],
  },
  {
    version: '7.2.0',
    slug: 'v7.2.0',
    date: '2026-12-28',
    phase: 'Phase 49 · Minor Release',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v7.2.0: Quota-Reset Recovery, Previewed Cross-Provider Handoffs, Tool Hygiene, Bounded Consult & Signed Plugins',
    summary:
      'v7.2.0 ships Phase 49 ("Change Workers & Survive Quota Resets"): named stateful sessions with honest resume capability negotiation (native_resume vs rebuilt_context vs fresh_start) and nested-redacted NDJSON events, 3-choice quota recovery and explicit previewed in-thread cross-provider handoffs (zero inherited credentials/grants/CoT), task-scoped dynamic tool-manifest hygiene locking all 6 governance gates, bounded single-hop second-opinion consultation (agent-os consult --render), reversible idempotent AOS-managed AGENTS.md/skill sync, and signed plugin install preview keeping executable hooks disabled until separately approved.',
    whyItMatters:
      'Real multi-agent work stalls when a subscription hits a quota cap or rate limit mid-patch — forcing engineers to copy-paste chats, lose review context, or accidentally leak private code to cloud providers. v7.2.0 makes mid-task worker handoffs explicit, previewed, fenced against stale workers, and strictly bounded by zero ambient authority inheritance.',
    highlights: [
      {
        title: 'Named Stateful Sessions, Quota-Reset 3-Choice Recovery & Previewed Handoffs (#844, #847)',
        body: 'Negotiates and labels native_resume vs rebuilt_context vs fresh_start honestly without fabricating vendor session continuity, emits nested-redacted agent-os/session-event/v1 NDJSON events, and surfaces Wait for reset, Continue locally, or Review another provider with unavailable missing reset windows and an external reconciliation gate. Handoffs bind original worker, revision, attempt, editor profile, brief, and redacted excerpts — transferring zero prior env tokens, wallet grants, hidden reasoning, or unspent permissions while fencing stale workers (409 WORK_UNIT_FENCED) and proving quota-interrupted repair under Linux bubblewrap and Windows AppContainer confinement.',
      },
      {
        title: 'Task-Scoped Dynamic Tool-Manifest Hygiene (#845, #847)',
        body: 'Injects only relevant active AOS and MCP tools per turn across multi-provider runtimes while keeping all 6 core governance gates (DecisionReceipt, DelegationChain, InboundPromptFirewall, PayeeVerificationGate, PayOnceIdempotencyLedger, TaskVerifierContract) permanently non-removable (403 GOVERNANCE_GATE_NON_REMOVABLE) and emitting structured recovery hints without bypassing execution policy.',
      },
      {
        title: 'Bounded Single-Hop Second-Opinion Consultation — agent-os consult --render (#845, #847)',
        body: 'Requires a mandatory dry-run --render preview disclosing exact redacted payload, destination, outbound byte count, cost cap (402 CONSULT_COST_CAP_EXCEEDED), and SHA-256 previewDigest. Enforces single-hop non-recursion (409 CONSULT_RECURSION_FORBIDDEN), blocks cloud consultation on local_only Projects (403 LOCAL_ONLY_CLOUD_EXPORT_BLOCKED), preserves original attempts untouched on denial, firewalls advice, and permanently excludes advisory outputs from verified project:<id> facts and Forge training datasets (advisory_consult_excluded).',
      },
      {
        title: 'Reversible Idempotent AOS-Managed AGENTS.md & Repo Skill Sync (#846, #847)',
        body: 'Previews instruction precedence and conflicts across AGENTS.md, CLAUDE.md, GEMINI.md, .cursorrules, and copilot-instructions.md, writes strictly inside bounded AOS managed markers (preserving handwritten bytes and CRLF/UTF-8 round trips), stores private backups outside checkouts (~/.agent-os-sync/), validates directory ancestors against symlink escape, and refuses rollback on intervening edits (409 SYNC_ROLLBACK_INTERVENING_EDIT).',
      },
      {
        title: 'Signed Plugin Install Preview & Disabled-by-Default Hooks (#846, #847)',
        body: 'Verifies offline Ed25519/ES256 signatures against operator-configured publisher pins (AGENT_OS_PLUGIN_PUBLISHER_PINS), diffs requested permissions against workspace policy, displays exact hook commands, and enforces that valid signatures prove provenance only — keeping executable hooks blocked (403 PLUGIN_HOOKS_APPROVAL_REQUIRED) until separately approved post-install. Verified across Desktop Workbench and Hosted Panel at 390px and 1440px via headless Chrome CDP (0 CSP/console errors, 0 overflow).',
      },
    ],
    disclosures: [
      {
        label: 'Operator configuration & deferred hardware checks',
        text: 'Automated Phase 49 CI verification passes 8/8 checks across Linux, Windows, macOS port check, Projects Chromium, and all 4 security audits (including Linux bubblewrap and Windows AppContainer quota-interrupted repair). Live authenticated providers, deployed probes, and deferred physical laptop checks (O1–O8) remain honestly recorded as Pending in docs/phase-49/evidence-register.csv.',
      },
      {
        label: 'Installer signing & separate tracks',
        text: 'Windows Authenticode publisher certificate evaluation, Apple Developer Program notarization, Microsoft Store MSIX, unsuffixed Go nested modules, optional verifier RUSTSEC-2026-0620, Mainnet Fizzl Pay quote-only restriction, and parallel Draft PRs #647 and #781 remain separate tracks.',
      },
    ],
    verifyCmd: 'npm run verify-phase49 && npm run verify-phase48 && npm run verify-release-workflows && npm run verify-all',
    tags: ['v7.2.0', 'Minor Release', 'Phase 49', 'Quota Recovery', 'Cross-Provider Handoff', 'Tool Hygiene', 'Bounded Consult', 'Signed Plugins'],
  },
  {
    version: '7.1.0',
    slug: 'v7.1.0',
    date: '2026-12-27',
    phase: 'Phase 48 · Minor Release',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v7.1.0: Revision-Pinned History, Isolated Worktree Editing, Delivery Record v1 & Unified Decision Surface',
    summary:
      'v7.1.0 ships Phase 48 ("Make Every Real Job Fast to Trust"): revision-pinned event reconciliation with a zero-setup offline PR #827 replay, operator-owned isolated Git worktree execution with independent AOS test provenance, exact-hunk retesting with single-PR Draft publication and Delivery Record v1, one canonical decision surface across Home/Project/Tray/CLI (agent-os status), safe v7.0.0→v7.1.0 copy-before-mutate restore, and fail-closed SSH host-key deploy pinning.',
    whyItMatters:
      'Trust breaks when stale CI failures overwrite a green commit, when agents self-report passing tests, or when Home, Tray, and CLI disagree on what needs a human decision. v7.1.0 pins every check and review to its exact Git tree, verifies tests independently via AOS, requires retesting whenever hunks change, and surfaces one consistent decision cockpit everywhere.',
    highlights: [
      {
        title: 'Revision-Pinned Event History & Offline PR #827 Replay (#836, #840)',
        body: 'Binds every check, review, and deploy event to its exact commit_sha and tree_sha256. A late failure on an earlier commit never overturns a passing reviewed revision (retained in test-reliability history), and a late green never clears a current failure. Step through the real 2026-12-27 PR #827 timeline offline (0 network calls, $0) on Desktop Home ("See an example") or /proof-pack/#pp-pr827-replay.',
      },
      {
        title: 'Operator-Controlled Isolated Worktree Editing & Independent AOS Provenance (#837, #840)',
        body: 'Runs code_repo edits inside isolated Git worktrees using operator-owned editor and verifier profiles stored outside the checkout (refusing .bat/.cmd wrappers and enforcing OS file confinement), interrupts active runs cleanly on Emergency Pause, and separates aos_verified / ci_observed test results from worker_reported or legacy_worker_reported claims.',
      },
      {
        title: 'Exact-Hunk Retest Gate, Single Draft PR & Delivery Record v1 (#838, #840)',
        body: 'Trimming or editing hunks automatically expires prior test passes (409 SELECTION_RETEST_REQUIRED) until AOS re-verifies the exact selected tree. Single-use Ed25519 DecisionReceipts publish at most one Draft PR (draft: true) with crash/restart reconciliation (0 duplicate PRs) and a secret-scrubbed, hash-bound Delivery Record v1 while keeping merge authority strictly human.',
      },
      {
        title: 'Unified Decision Surface Across Home, Project, Tray & agent-os status (#839, #840)',
        body: 'Home, Project view, Hosted Panel (with strict 6-role RBAC), Tauri System Tray, and agent-os status --json share one canonical decision summary answering four plain-language questions, distinguishing heartbeats from forward progress, and tagging absent/expired metrics honestly as unavailable or stale.',
      },
      {
        title: 'Safe v7.0.0 → v7.1.0 Restore, RUSTSEC-2026-0724 Fix & Pinned Deploy Hosts (#839, #840)',
        body: 'Copy-before-mutate migration and aligned Rust+Node snapshot restore keep work admission closed and the wallet locked, flag in-flight external actions reconciliation_required: true, upgrade zbus to 6.9+ (closing RUSTSEC-2026-0724), and enforce fail-closed SSH_KNOWN_HOSTS verification in production deploys.',
      },
    ],
    disclosures: [
      {
        label: 'Deferred physical hardware & 5-job KPI ledger',
        text: 'Automated Phase 48 CI verification passes 37/37 checks across Linux and Windows (including headless Chromium CDP and Rust tests). Deferred physical laptop checks (O1–O8) and the 5-job live KPI ledger remain honestly recorded as Pending in docs/phase-48/evidence-register.csv.',
      },
      {
        label: 'Installer signing & separate tracks',
        text: 'SignPath Foundation declined Windows OSS signing (no reapplication pending; evaluating a single eligible publisher certificate across both projects without selecting or purchasing a CA yet). Apple Developer Program notarization, Microsoft Store MSIX, Mainnet Fizzl Pay quote-only restriction, and parallel Draft PRs #647 and #781 remain separate tracks.',
      },
    ],
    verifyCmd: 'npm run verify-phase48 && npm run verify-phase47 && npm run verify-release-workflows && npm run verify-all',
    tags: ['v7.1.0', 'Minor Release', 'Phase 48', 'Revision-Pinned History', 'Isolated Worktree', 'Delivery Record v1', 'Decision Surface'],
  },
  {
    version: '7.0.0',
    slug: 'v7.0.0',
    date: '2026-12-27',
    phase: 'Phase 47 · Major Release',
    category: 'major',
    badge: 'Major Release',
    headline: 'Agent OS Protocol v7.0.0: First-Class Projects, Scoped Context & Controlled Local AI',
    summary:
      'v7.0.0 brings First-Class Projects, roster-based Project Boss DAG coordination, strict project-scoped shared context, optional Forge dataset curation, 60-second onboarding, and a public Proof Pack into one audited Apache-2.0 release across Desktop, Hosted Web Lobby, CLI, MCP, and all four SDKs.',
    video: {
      badge: '48s Launch Film',
      meta: 'First-Class Projects · OS Sandbox · Forge Studio',
      title: 'Agent OS Protocol v7.0.0 — Your AI Team. Under Your Control.',
      caption: 'Watch the alternate v7.0.0 launch film: First-Class Projects with a Boss Agent coordinating specialists in isolated workspaces, zero-Docker OS sandboxing, opt-in Forge Studio local model training with 1-click rollback, and Browse-Only $0 approvals.',
      src: '/media/agent-os-v7-launch-48s.mp4',
      poster: '/images/video-v7-launch-poster.jpg',
      vtt: '/media/agent-os-v7-launch-48s.vtt',
      durationIso: 'PT48S',
    },
    whyItMatters:
      'Single-chat AI breaks fast on multi-file engineering work. v7.0.0 gives your specialist agents a real project structure — isolated Git worktrees, independent review gates, zero-Docker OS sandboxing, and Browse-Only $0 cryptographic approvals — ready for daily work locally on Desktop or in the Hosted Swarm Lobby.',
    highlights: [
      {
        title: 'First-Class Projects & Unified 6-Role Isolation',
        body: 'Persists private-by-default Projects across Hosted SQLite v3 (with automatic lossless v2→v3 backup/rollback) and Desktop CAS stores. Provisions private Root Threads, bounded child Threads, deterministic Project Boss resolution, and live WebSocket revocation (#822, #827).',
      },
      {
        title: 'Project Boss DAG, Outbox Fencing & Real Git Worktrees',
        body: 'Orchestrates parallel specialists through durable outbox fencing (409 WORK_UNIT_FENCED), result deduplication, independent maker/checker review gates, single-use Ed25519 DecisionReceipts, 21 Lobby MCP tools, real isolated Git worktrees for code units, and serialized pause/archive cancellation (#823, #827, #828).',
      },
      {
        title: 'Scoped Shared Context (project:<id>)',
        body: 'Keeps project memory cleanly separated with overlapping-roster canary isolation, strictest ACL inheritance, secret/chain-of-thought/prompt-injection firewalls, and instant eviction on member withdrawal or revocation (#825, #827).',
      },
      {
        title: 'OFF-by-Default Project Forge & Local Training',
        body: 'Training stays strictly OFF unless explicitly opted in through five human-only owner grants. Curates authoritative-only SHA-256 archives, excludes frontier-provider outputs, and supports a bounded Desktop CPU response classifier with held-out scoring, explicit activation, rollback, and quarantine (#825, #827, #828).',
      },
      {
        title: '60-Second Onboarding & Public Proof Pack',
        body: 'Upgrades Desktop FirstLaunchWizard and Hosted Overview with honest loopback hardware profiling (shared memory counted once), multi-project SQLite v3 benchmarks, full T01–T20 traceability, and the strict-CSP Public Proof Pack (/proof-pack/) separating six evidence classes (#826, #827).',
      },
      {
        title: 'Hardened Desktop Release & Checksum Engineering',
        body: 'Adds pluggable Windows Authenticode signing hooks, macOS Developer ID / Hardened Runtime / outer .dmg notarization checks, exact 6-installer SHA-256 verification, and pre-registry desktop gating in publish-sdk.yml (#824, #827).',
      },
    ],
    disclosures: [
      {
        label: 'Installer signing status',
        text: 'SignPath Foundation declined Windows OSS signing (no reapplication pending; evaluating a single eligible publisher certificate across both projects without selecting or purchasing a provider yet). Apple Developer Program enrollment and Microsoft Store MSIX remain separate tracks (ad-hoc macOS / optional unsigned Windows until live signing certificates are provisioned).',
      },
      {
        label: 'Local GPU training & post-v7.0.0 hardware acceptance',
        text: 'Desktop local learning verifies a bounded CPU response classifier on reviewed synthetic examples alongside explicitly labeled synthetic-ci-fixture GRPO workers (gpuRunVerified=false). Physical Radeon laptop GPU training and installed owner acceptance (O1–O8) are scheduled post-v7.0.0.',
      },
      {
        label: 'Separate release tracks & guardrails',
        text: 'Opt-in live external provider smoke checks, unsuffixed Go nested modules, optional verifier RUSTSEC-2026-0620, Mainnet Fizzl Pay quote-only restriction, and parallel Draft PRs #647 and #781 remain separate gates.',
      },
    ],
    verifyCmd: 'npm run verify-phase47 && npm run verify-release-workflows && npm run verify-phase46 && npm run verify-all',
    tags: ['v7.0.0', 'Major Release', 'First-Class Projects', 'Scoped Context', 'Forge Studio', 'Public Proof Pack'],
  },
  {
    version: '6.9.0',
    slug: 'v6.9.0',
    date: '2026-12-26',
    phase: 'Phase 46 · Minor Release',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v6.9.0: Golden Snapshots, Shootout Arena, GRPO Gym & 1-Click Migration',
    summary:
      'v6.9.0 ships the non-hardlinked Golden Snapshot Pool, 2–6 contender Multi-Model Shootout Arena, opt-in real-repo GRPO/QLoRA Learning Gym with cross-panel runtime recovery, and safe one-click Harness Migration (agent-os migrate) alongside 6.6.0/6.7.0 hardening fixes.',
    whyItMatters:
      'Isolating every comparison and learning run on verified non-hardlinked snapshots, requiring passing acceptance tests before patch adoption, closing cross-panel runtime recovery races, and making migration from Cursor, Claude, and AGENTS.md reversible brought Agent OS Protocol to the doorstep of v7.0.0.',
    highlights: [
      {
        title: 'Golden Snapshot Pool (#815, #817)',
        body: 'Materializes exact committed Git revisions (or explicitly digested dirty trees) with copy-time byte verification, zero hardlinks (nlink=1), POSIX +x preservation, symlink/NTFS-junction blocking, and credential rechecks across fork, suspend, restore, and adoption.',
      },
      {
        title: 'Multi-Model Shootout Arena (2–6 Contenders) (#815, #817)',
        body: 'Compares 2–6 contenders on disposable isolated fork copies with stripped-env acceptance tests, static diff and secret scans prior to test execution, strict non-adoptability on failed or 0/0 runs, full-harness local tools, and atomic Git worktree/branch adoption.',
      },
      {
        title: 'GRPO/QLoRA Learning Gym & Cross-Panel Recovery (#816, #817, #819)',
        body: 'Wires opt-in Forge training with snapshot-manifest parity across TypeScript and Python forge_worker.py, canonical held-out plus live Security Lab gates, atomic single-lock post-restore ownership checks, explicit served-checkpoint-id validation, and automatic Learning Studio status refresh.',
      },
      {
        title: 'One-Click Harness Migration & Hardening (#816–#818)',
        body: 'Imports .cursor/rules, CLAUDE.md, AGENTS.md, skills, commands, and MCP configs safely with collision disambiguation, full diff previews, secret scrubbing, and drift-protected rollback alongside 6.6.0/6.7.0 pagination and thread-switch fixes.',
      },
    ],
    disclosures: [
      {
        label: 'Synthetic CI training fixtures',
        text: 'CI and local GRPO verification uses explicitly labeled synthetic-ci-fixture workers (gpuRunVerified=false); physical Radeon laptop GPU training and installed acceptance (O1–O8) are scheduled post-v7.0.0.',
      },
      {
        label: 'Signing & separate tracks',
        text: 'SignPath Foundation declined Windows OSS signing (no reapplication pending); Apple Developer Program enrollment and Microsoft Store MSIX remain separate tracks, alongside opt-in live provider smoke checks, Mainnet Fizzl Pay quote-only, and Draft PRs #647 and #781.',
      },
    ],
    verifyCmd: 'npm run verify-phase46 && npm run verify-phase45 && npm run verify-phase44 && npm run verify-phase43',
    tags: ['v6.9.0', 'Minor Release', 'Golden Snapshots', 'Shootout Arena', 'GRPO Gym', 'Harness Migration'],
  },
  {
    version: '6.8.0',
    slug: 'v6.8.0',
    date: '2026-12-25',
    phase: 'Phase 45 · Minor Release',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v6.8.0: Self-Organizing Swarms, Defensive Security Lab & Agent SRE',
    summary:
      'v6.8.0 introduces self-organizing Swarm Blackboard mode with fenced file leases, the composable Defensive Security Lab (agent-os scan), mandatory Forge Security Lab promotion gates, durable Service Evaluation Receipts, and 3-tier monotonic Agent SRE safety budgets.',
    whyItMatters:
      'Fencing peer swarm coordination to verified tasks and file leases, gating every model promotion and x402 service listing on controlled-target security scans, and enforcing monotonic Org × Workspace × Thread SRE budgets inside every dispatch and file write closes the loop between speed and verifiable safety.',
    highlights: [
      {
        title: 'Self-Organizing Swarm Blackboard & Fenced Leases (#809, #812)',
        body: 'Switches threads cleanly between boss-led and self-organizing modes under shared room ACLs, atomic CAS fencing tokens, strict path-containment file leases, independent maker/checker sessions, and authoritative run verification.',
      },
      {
        title: 'Defensive Security Lab & agent-os scan (#809, #812)',
        body: 'Runs 12 probes × 5 obfuscation buffs × 5 detectors with JSON, SARIF 2.1.0, and strict-CSP HTML reports, separating fixture-synthetic from controlled-target evidence while blocking Hosted multi-tenant loopback SSRF.',
      },
      {
        title: 'Mandatory Forge Security Gate & Evaluation Receipts (#811, #812)',
        body: 'Enforces non-bypassable security regression gates across ForgeService and SelfForgePromoter, paired with config-bound v2 Service Evaluation Receipts distinguishing independent evaluators from self-attestations.',
      },
      {
        title: 'Agent SRE Safety Budgets & Mid-Run Write Fencing (#811, #812)',
        body: 'Ratchets effective capability automatically when trusted SLIs burn error budgets, persists Org × Workspace × Thread policies across restarts, enforces live capability checks inside TaskRepository.writeFile(), and syncs wallet account switching (#810).',
      },
    ],
    disclosures: [
      {
        label: 'Security boundaries & signing',
        text: 'Desktop single-operator pairing intentionally prevents same-session maker/checker self-verification, Hosted multi-tenant Security Lab blocks loopback SSRF, and SignPath Foundation declined Windows OSS signing (Apple Developer Program and MSIX remain separate tracks).',
      },
    ],
    verifyCmd: 'npm run verify-phase45 && npm run verify-phase44 && npm run verify-phase43 && npm run verify-phase42',
    tags: ['v6.8.0', 'Minor Release', 'Swarm Blackboard', 'Security Lab', 'Forge Gate', 'Agent SRE'],
  },
  {
    version: '6.7.0',
    slug: 'v6.7.0',
    date: '2026-12-25',
    phase: 'Phase 44 · Minor Release',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v6.7.0: Antigravity ACP, Meta Muse, Windows Sandbox & 4-Language govern()',
    summary:
      'v6.7.0 adds native Google Antigravity (agy acp) and Meta Muse Standard providers, one-command zero-Docker OS & Windows AppContainer sandboxing, the fail-closed 4-language govern() SDK, and real-execution Adaptive Delivery Workflows.',
    whyItMatters:
      'Bringing Antigravity ACP, Meta Muse Standard, genuine zero-Docker Windows/macOS/Linux sandboxing, identical 4-language govern() policy enforcement, and real-execution Adaptive Delivery workflows into one audited Apache-2.0 release lets developers adopt Agent OS governance in two lines of code or one CLI command without lock-in.',
    highlights: [
      {
        title: 'Antigravity (agy/ACP), Meta Muse Standard, xAI/Grok & Pre-Call Budget Reservation (#802, #804)',
        body: 'Connects Desktop agy acp persistent stdio sessions for entitled Gemini 4 Neon accounts, registers first-class Meta Muse Standard (api.meta.ai/v1), refreshes xAI/Grok with connect-time DNS-pinned HTTPS, enforces localOnly hard boundaries, and atomically reserves worst-case failover budget before any chargeable fallback call.',
      },
      {
        title: 'Zero-Docker Cross-OS Sandbox with Windows AppContainer + Job Objects (#802, #804)',
        body: 'Runs untrusted CLI and build commands inside macOS Seatbelt, Linux bwrap, or Windows AppContainer + Job Objects anchored to a trusted operator ceiling, refusing symlink escapes and restoring pre-run Windows DACL SDDL byte-for-byte with zero icacls /reset.',
      },
      {
        title: 'Fail-Closed 4-Language govern() SDK & agent-os wrap Gateway (#803, #804)',
        body: 'Shares 20 deterministic conformance vectors across TypeScript, Python, Go, and Rust with Browse-Only $0 defaults and signed remote DecisionReceipt checks, paired with agent-os wrap live MCP Gateway, CredentialIsolatingProxy, and instant kill-switch teardown.',
      },
      {
        title: 'Real-Execution Adaptive Delivery Workflows, Private ACL Isolation & UX Polish (#803–#806)',
        body: 'Wires 4-track workflows into genuine Hosted and Desktop executors enforcing private-thread WS/event ACLs, strict queued/acknowledged/running/succeeded lifecycle gates, actual executor worktree/permission validation, and workflow-at-SHA CI evidence alongside harmonized clickable catalog tags and side-by-side Hosted Panel Files & Code.',
      },
    ],
    disclosures: [
      {
        label: 'Code signing status',
        text: 'SignPath Foundation declined Windows OSS signing (no reapplication pending); Apple Developer Program and Microsoft Store MSIX remain separate tracks.',
      },
      {
        label: 'Sandbox, failover & wrap boundaries',
        text: 'Pre-call failover reserves caller/provider worst-case cost estimates, agent-os wrap cannot intercept uninstrumented in-memory host libraries, and live provider / physical laptop verification remain opt-in or post-v7.0.0.',
      },
    ],
    verifyCmd: 'npm run verify-phase44 && npm run verify-phase43 && npm run verify-phase42 && npm run verify-phase41',
    tags: ['v6.7.0', 'Minor Release', 'Phase 44', 'Antigravity ACP', 'Meta Muse', 'AppContainer Sandbox', 'govern() SDK', 'Adaptive Delivery'],
  },
  {
    version: '6.6.0',
    slug: 'v6.6.0',
    date: '2026-12-25',
    phase: 'Phase 43 · Minor Release',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v6.6.0: Unified Threads, Per-Thread Boss & Full Hosted Parity',
    summary:
      'v6.6.0 unifies Desktop and Hosted workspaces around scoped Threads with Per-Thread Boss delegation, brings Plan & Sprints, Files & Code, Living Memory, Skills, and Identity into the Hosted Web Panel, and benchmarks 25,000+-event histories.',
    whyItMatters:
      'Making every conversation thread-scoped with explicit team presets, per-thread Boss authority, bounded pagination, non-destructive archiving, and full Plan/Files/Memory/Skills/Identity parity across both browser and desktop removes the gap between Hosted and Local Agent OS workspaces.',
    highlights: [
      {
        title: 'Unified Thread Protocol, Per-Thread Boss & 6-Role Grouped Hosted Panel (#797, #800)',
        body: 'Ships first-class LobbyThread and WorkbenchThread models with inherit/assigned/none Boss modes, canonical SHA-256 preset provenance, bounded pagination (?limit=all refused 400), Owner bounded export, non-destructive archiving, exact 6-role x visibility RBAC, and 2-pane Hosted Threads.',
      },
      {
        title: 'Hosted Plan & Sprints, Files & Code, Living Memory & Live KB Query (#798, #800)',
        body: 'Delivers authoritative HostedState.planning Phases & Gantt with completion evidence, 4-column Kanban, exclusive claims and separate review auth, UTC Scheduled enrichment, Files & Code, Owner/Admin Living Memory with secret guards and reviewed digest-confirmed non-main branch sync, and live /kb/query.',
      },
      {
        title: 'Desktop Unified Threads, Concordium Agent ID, UI Assist & Local Apps Hub (#798–#800)',
        body: 'Brings Team Presets, Per-Thread Boss, non-destructive archive, full-journal cursor paging, truthful Runtime Profiles, and structured Concordium Agent ID & Verified DIDs, UI Assist + Inbound Prompt Firewall, and Local Apps Hub views to Desktop along with 9 audited 1280x800 showcase captures.',
      },
      {
        title: '25,000+-Event Benchmarks & Independent Sprint 43.0.7 Review Hardening (#798, #800)',
        body: 'Measures cold/warm p50/p95 latencies and compact gzipped wire payloads across 25,000+ historical events and 5,000-event multi-thread workloads on Windows and Linux, with all 6 verify-phase43 suites wired permanently into verify-all.',
      },
    ],
    disclosures: [
      {
        label: 'Separate release gates',
        text: 'Ad-hoc macOS / optional unsigned Windows signing, opt-in live external provider checks, post-v7.0.0 owner laptop evaluation, Mainnet Fizzl Pay quote-only mode, and parallel Draft PRs #647 and #781 remain separate tracks.',
      },
    ],
    verifyCmd: 'npm run verify-phase43 && npm run verify-phase42 && npm run verify-phase41 && npm run verify-phase40 && npm run verify-phase39',
    tags: ['v6.6.0', 'Minor Release', 'Phase 43', 'Unified Threads', 'Per-Thread Boss', 'Hosted Panel', 'Concordium Agent ID', 'Benchmarks'],
  },
  {
    version: '6.5.0',
    slug: 'v6.5.0',
    date: '2026-12-23',
    phase: 'Phase 42 · Minor Release',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v6.5.0: Full 6.x Parity, Local LLMs & Forge Website Overhaul',
    summary:
      'v6.5.0 closes all 104 cross-surface capability checks and 12 connected user journeys across Wallet, Hosted Panel, Companion, and Desktop, while adding dedicated Local LLMs and Opt-In Forge Training coverage with 20 retaken dark-mode screenshots.',
    whyItMatters:
      'Closing all 104 cross-surface capability checks and 12 end-to-end journeys with real recovery hardening — while putting private BYO Local LLMs, OFF-by-default Opt-In Forge Training, and 20 crisp retaken product visuals front and center on the website — completes the 6.x unification without losing a single supported workflow.',
    highlights: [
      {
        title: 'Local LLMs & Opt-In Forge Website Overhaul + 20 Unique Retaken Screenshots (#790)',
        body: 'Adds dedicated #local-ai-forge coverage (Ollama, LM Studio, Unsloth, llama.cpp, AMD ROCm/Vulkan, NVIDIA CUDA, Apple MLX, honest unified memory, zero silent cloud fallback, and OFF-by-default Forge LoRA/QLoRA/DPO/ORPO/GRPO with blind A/B/C/D evaluation & rollback) across /, /features/, /resources/, and /llms.txt alongside refreshed #workflows/#supported-apps and 20/20 unique dark-mode Visual Tour captures.',
      },
      {
        title: 'Wallet, Launch, Marketplace, Services & Orders Recovery Hardening (#787, #792)',
        body: 'Adds re-entrancy locks and explicit maximum-debit/finality notices on isolated Wallet actions (A07/A08), resets spending scopes and seller lists to Browse-Only $0 on agent rename (A36), isolates Marketplace workspace drafts and separates Hide Listing from Revoke Artifact (A19/A22/A23), and distinguishes delayed delivery holds from support cases alongside sanitized receipt export (A31).',
      },
      {
        title: 'Hosted Panel Approval Binding, Companion Cleanup & Persistent Room Attachments (#788, #789, #792)',
        body: 'Binds Hosted Panel approval decisions to reviewed expected_terms_digest with 502 recovery and 401/403 draft eviction (B05/B17), scopes Companion sw.js cache cleanup without disturbing unrelated same-origin caches (B21/B22), and persists Desktop Workbench room-scoped attachments to disk across Panel restarts with exact replay deduplication (C14).',
      },
      {
        title: 'Desktop Memory/KB Fixes, 116-Row Candidate Ledger & Synthetic Upgrade Rollback (#790–#792)',
        body: 'Fixes Living Memory v3 and Knowledge Base v2 client/server payload contracts (C15/C16), wires 9 permanent verify-phase42 suites (including 116-row candidate ledger verification and synthetic 6.4.0 interrupted-upgrade snapshot-restore rehearsal) into verify-all, and publishes docs/phase-42/independent-review.md.',
      },
    ],
    disclosures: [
      {
        label: 'Separate validation gates',
        text: 'Moderated human usability, physical assistive technology, physical multi-OS/GPU installer checks, field RUM, ad-hoc macOS / optional unsigned Windows signing, Mainnet Fizzl Pay quote-only mode, and parallel Draft PRs #647 and #781 remain separate tracks.',
      },
    ],
    verifyCmd: 'npm run verify-phase42 && npm run verify-phase41 && npm run verify-phase40 && npm run verify-phase39 && npm run verify-phase38',
    tags: ['v6.5.0', 'Minor Release', 'Phase 42', 'Local LLMs', 'Agent OS Forge', 'Functional Parity', 'Recovery Hardening', 'Visual Tour'],
  },
  {
    version: '6.4.0',
    slug: 'v6.4.0',
    date: '2026-12-23',
    phase: 'Phase 41 · Minor Release',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v6.4.0: Unified Website, 315-Page Catalog & Offline Verifier',
    summary:
      'v6.4.0 unifies the public website on a zero-CDN DESIGN.md shell with 315 canonical catalog pages, an air-gapped WebCrypto proof verifier, verified SHA-256 Desktop downloads, and the standalone strict-CSP Hosted Panel.',
    whyItMatters:
      'Unifying every public page, catalog record, offline proof verifier, download manifest, and hosted workspace on one zero-CDN DESIGN.md foundation — while completely retiring the last classic legacy panel — ensures every visitor, evaluator, and operator encounters one honest, accountable product across web, lobby, wallet, and desktop.',
    highlights: [
      {
        title: 'Unified DESIGN.md Shell & 315-Page Canonical Catalog (#778, #784)',
        body: 'Ships shared zero-CDN navigation with 320px GitHub visibility, focus-trapped site menu dialog, 315 generated detail pages (142 agents, 142 skills, 31 teams) across 4 hubs, /features/ keyboard tablists, and race-safe search/retry/pagination recovery verified with zero horizontal overflow across 24 Chromium routes (320px–1440px).',
      },
      {
        title: 'Fail-Closed WebCrypto Verifier, 9-Dimension Trust Ledger & Verified Downloads (#780, #784)',
        body: 'Replaces static verification claims with an air-gapped connect-src none WebCrypto Ed25519/ES256/FIPS-204/205 verifier that clears stale verdicts on any edit, a 9-dimension /trust/ proof boundary matrix, fail-closed /download/ checksum verification against published SHA256SUMS.txt, Node.js 22.19.0+ /quickstart/, and misspelling-tolerant /resources/ search.',
      },
      {
        title: 'Lobby Continuity, Zero-Network What-If Calculator & Wallet OG Isolation (#779, #783)',
        body: 'Connects Public Lobby back to the homepage with safe returnTo checks, tab-hide Presenter auto-pause, an isolated client-side What-If calculator (0 network calls), standalone /wallet/ role guide (0 secret inputs), and custom 1200x630 Open Graph metadata on wallet.agent-os-protocol.com.',
      },
      {
        title: 'Final 6.x Cross-Surface Legacy Retirement & Standalone Modern Hosted Panel (#782, #784)',
        body: 'Permanently deletes classic agent-os-panel/ (-20,935 lines), relocates canonical catalog data and embeddable UI Assist widget, ships the standalone strict-CSP modern Hosted Panel with zero /panel/?legacy=1 escape links and 301 utility redirects, refreshes 18 dark-mode 6.x Visual Tour captures, and wires 8 permanent verify-phase41 gates into verify-all.',
      },
    ],
    disclosures: [
      {
        label: 'Separate validation gates',
        text: 'Moderated human comprehension, physical assistive technology, physical OS installer runs, field RUM, ad-hoc macOS / optional unsigned Windows signing, Mainnet Fizzl Pay quote-only mode, and parallel Draft PRs #647 and #781 remain separate tracks.',
      },
    ],
    verifyCmd: 'npm run verify-phase41 && npm run verify-phase40 && npm run verify-phase39 && npm run verify-phase38',
    tags: ['v6.4.0', 'Minor Release', 'Website', 'DESIGN.md', '315-Page Catalog', 'Offline Verifier', 'Zero-Legacy', 'Phase 41'],
  },
  {
    version: '6.3.0',
    slug: 'v6.3.0',
    date: '2026-12-23',
    phase: 'Phase 40 (Sprints 40.0.0–40.0.9) — Unified 11-Workspace Desktop App, Real Execution & Recovery Hardening, Zero-Orphan 35-View Parity & Desktop Legacy Retirement',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v6.3.0: Unified 11-Workspace Desktop App, Zero-Orphan 35-View Parity & Desktop Legacy Retirement',
    summary:
      'v6.3.0 delivers Phase 40 (Sprints 40.0.0–40.0.9, PRs #771–#775, and independent review & fix sprint #776): replaces the local desktop split interface with a compiled zero-CDN React 19 unified 11-workspace shell across 4 navigation groups (Workspace, Create, Control, System) with Dark and Light WCAG AA themes, Ctrl/Cmd+K command palette, canonical brand mark, T3-style 2-pane Thread List and Detail workspace, native Teams and Lobbies, honest Device and Model eligibility (unified memory counted once), opt-in Learning Studio wired to real Forge operations, blank private Services with fresh revision-bound Trials, single-authority Wallet and Approvals bridge, focus-trapped 45s Presenter Mode (0/7 private canary leaks), and complete 35/35 zero-orphan expert parity. Independent review #776 hardened profile-version startup gating and SHA-256 verified native snapshot/restore, required real local model or bound Forge generation inference (no prompt-echo deliverables), persisted local job pause across reloads with explicit interrupted-job retry, kept native desktop Wallet history and diagnostics bound strictly to native commands, and verified modal focus and layout across 960x640 to 1920x1080 in both themes plus high contrast, large type, and reduced motion. Separate Cutover PR A (#774) and Desktop Legacy Deletion PR B (#775) retired bundled desktop agent-os-panel/ HTML while preserving hosted /panel/?legacy=1 until Phase 41 (v6.4.0). macOS builds remain ad-hoc signed, Windows installers remain optionally unsigned without updater keys, and installed desktop acceptance (D01–D14, W01–W15), moderated human comprehension, physical assistive-technology checks, physical Windows Hello / Touch ID, live Fizzl Pay confirmation, unsuffixed Go nested modules, optional verifier RUSTSEC-2026-0620, and frozen Draft #647 remain separate gates.',
    whyItMatters:
      'Unifying the local Desktop App into one clear 11-workspace shell with full 35-view expert parity, real execution guards, and SHA-256 verified recovery removes desktop interface fragmentation without dropping a single power-user workflow.',
    highlights: [
      {
        title: 'Unified 11-Workspace Desktop App & 35-View Zero-Orphan Parity (#771–#773)',
        body: 'Ships the compiled zero-CDN React 19 desktop shell with canonical hexagonal prism branding, Dark/Light WCAG AA themes, Ctrl/Cmd+K navigation, T3-style 2-pane Thread Workspace, native Teams & Lobbies, Device & Model eligibility, opt-in Learning Studio, blank private Services & Trials, single-authority Wallet & Approvals, focus-trapped 45s Presenter Mode (0/7 leaks), and all 35 expert workflows preserved natively.',
      },
      {
        title: 'Separate Desktop Cutover (PR A) & Desktop Legacy Retirement (PR B) (#774, #775)',
        body: 'PR A cut default local desktop / entry over to the unified shell with direct Tauri #operatorPair= pairing; PR B removed bundled agent-os-panel/ from tauri.conf.json and retired local desktop /?legacy=1 classic HTML while preserving hosted /panel/?legacy=1 for Phase 41 (v6.4.0).',
      },
      {
        title: 'Independent Review Hardening: Real Inference, Persistent Pause & SHA-256 Restore (#776)',
        body: 'Requires a pinned local model or bound Forge generation for desktop agent jobs, persists local job pause across reloads with explicit interrupted-work retry, validates native profile restore manifests/payloads with SHA-256, requires fresh service trial output and explicit review, binds desktop Wallet/diagnostics strictly to native commands, and traps Presenter modal focus across 5 window sizes.',
      },
      {
        title: 'Permanent Phase 40 Verification Suite & Honest Installed Gates (#771–#776)',
        body: 'Wires 7 automated suites (startup recovery, device models, agents & work, learning consent, services & execution, wallet bridge, presenter privacy & packaging/deletion) into verify-phase40 and verify-all, while transparently tracking installed D01–D14 / W01–W15 acceptance and signing disclosures.',
      },
    ],
    verifyCmd: 'npm run verify-phase40 && npm run verify-desktop-shell && npm run verify-desktop-packaging && npm run verify-release-workflows',
    tags: ['v6.3.0', 'Minor Release', 'Desktop App', 'Workbench UI', 'Zero-Orphan Parity', 'Thread Workspace', 'Presenter Mode', 'Phase 40'],
  },
  {
    version: '6.2.0',
    slug: 'v6.2.0',
    date: '2026-12-23',
    phase: 'Phase 39 (Sprints 39.0.0–39.0.6) — Trustworthy Hosted Swarm Lobby, Six-Role Hosted Panel RBAC, Chrome-Free Presenter Mode & Independent Post-Deploy Probe',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v6.2.0: Trustworthy Hosted Swarm Lobby, Six-Role Panel RBAC & Privacy-Safe Presenter Mode',
    summary:
      'v6.2.0 delivers Phase 39 (Sprints 39.0.0–39.0.6 and independent browser review #769): a trustworthy, observation-first Hosted Swarm Lobby (lobby.agent-os-protocol.com) backed by a decoupled state machine with AbortController and monotonic roomRequestSeq race protection, <=10s stall watchdog, zero-for-unknown guard, all 7 recovery states, per-room draft preservation, separated network telemetry, and zero-CDN 2x2 observation cards; authoritative six-role server-side RBAC (visitor, guest, invited, member, owner, admin via GET /api/v1/agent-lobby/session/capabilities with fail-closed 401/403 enforcement and private room isolation) paired with a strict-CSP role-aware Hosted Panel shell (4/5/6/8 destinations for Guest, Member, Approver, and Owner, zero guest wallet warnings, safe same-origin deep links, and preserved /panel/?legacy=1); a chrome-free 5-chapter Presenter Mode (0:00 / 0:45, 0/7 private canary leaks, zero silent substitution, explicit • SAMPLE REPLAY provenance, keyboard controls, and prefers-reduced-motion); an independent 14-check read-only post-deploy probe; and storefront/wallet layout polish verified across 99 Chromium checks and 54 layout states. Hosted /panel/?legacy=1 stays until Phase 41 (v6.4.0), macOS builds remain ad-hoc signed, Windows installers remain optionally unsigned without updater keys, and moderated human comprehension, physical assistive-technology checks, physical Windows Hello / Touch ID, W01–W15, live Fizzl Pay confirmation, unsuffixed Go nested modules, optional verifier RUSTSEC-2026-0620, and frozen Draft #647 remain separate gates.',
    whyItMatters:
      'Making the hosted Swarm Lobby immediately legible for guests, enforcing fail-closed six-role permissions across hosted Panel workflows, and adding a privacy-safe 45-second Presenter Mode turns live agent coordination into something teams can trust, inspect, and demo safely.',
    highlights: [
      {
        title: 'Trustworthy Startup & Observation-First Public Lobby (#766, #769)',
        body: 'Ships a decoupled Lobby state machine with AbortController and monotonic roomRequestSeq fences, <=10s stall watchdog, zero-for-unknown protection, all 7 recovery states, per-room draft preservation, separated network telemetry, AccessibleModal directory and Featured Task inspection, and a zero-CDN 2x2 observation grid.',
      },
      {
        title: 'Authoritative Six-Role Server RBAC & Role-Aware Hosted Panel (#767, #769)',
        body: 'Adds GET /api/v1/agent-lobby/session/capabilities and fail-closed 401/403 enforcement across Lobby write endpoints and private rooms, paired with a strict-CSP Hosted Panel shell rendering 4/5/6/8 destinations by role, zero guest wallet warnings, safe same-origin deep links, and preserved /panel/?legacy=1.',
      },
      {
        title: 'Chrome-Free 5-Chapter Presenter Mode (#768, #769)',
        body: 'Presents live or explicitly chosen sample workflows across 5 chapters (01 Brief to 05 Delivery, 0:00 / 0:45) with strict allowlist projection (0/7 private canary leaks), explicit • SAMPLE REPLAY provenance, Space/Arrow/Escape navigation, and prefers-reduced-motion support.',
      },
      {
        title: 'Independent Live Post-Deploy Probe & 54-State Chromium Review (#768, #769)',
        body: 'Adds verify-phase39-post-deploy-probe validating /panel 308, strict CSP /panel/ assets, Public Lobby HTML/JS, visitor capabilities, and /health independently, alongside independent review fixes across Lobby, Panel, Wallet, Launch, Marketplace, and Services.',
      },
    ],
    verifyCmd: 'npm run verify-phase39 && npm run verify-hosted-panel-parity && npm run verify-v5-wallet-and-ux-regressions && npm run verify-release-workflows',
    tags: ['v6.2.0', 'Minor Release', 'Swarm Lobby', 'Role-Aware Panel', 'RBAC', 'Presenter Mode', 'Post-Deploy Probe', 'Phase 39'],
  },
  {
    version: '6.1.0',
    slug: 'v6.1.0',
    date: '2026-12-23',
    phase: 'Phase 38 (Sprints 38.0.0–38.0.12) — Standalone Agent Wallet, Multi-Wallet Vault, Unified Storefront & Shared Orders Recovery, Native Desktop Wallet & Fizzl Pay Interoperability',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v6.1.0: Standalone Web & Native Desktop Agent Wallets, Shared Orders Recovery & Fizzl Pay Interoperability',
    summary:
      'v6.1.0 delivers Phase 38 (Sprints 38.0.0–38.0.12 and independent review #764): a complete standalone isolated Web Agent Wallet (wallet.agent-os-protocol.com) with 1-field returning unlock, non-mutating raw-byte and UTF-8 BOM SHA-256 verification of legacy v6.0.0 backups, atomic single-transaction IndexedDB v2 multi-wallet management and cross-tab grant revocation; unified Storefront UX across /launch/, /marketplace/, and /services/ with wallet-free Free Sample Preview, Browse-Only $0 defaults, transparent 6-field Checkout Review, and Shared Orders buyer-only 0 CCD recovery (sponsor 404 denial, missing-artifact 202 delayed hold, and pre-dispatch txHash journal preventing repeat submissions); a lightweight Tauri v2 --wallet-only Native Desktop Agent Wallet with system tray / menu bar, OS device authentication single-operation immediate re-lock, NOTIFICATION_CANNOT_SIGN, private approval review, and disposable-copy Web-to-Desktop vault migration; and an allowlisted Fizzl Pay sponsored x402 compatibility adapter (POST https://buy.fizzl.eu/v1/pay, strict HTTPS/no-redirect guards, untrusted SKILL.md boundary, and quote-only CLI pilot). macOS builds remain ad-hoc signed, Windows installers remain optionally unsigned without updater keys, and physical Windows Hello / Touch ID checks, moderated human J01–J08 testing, W01–W15, live Fizzl Pay partner schema confirmation, Go nested modules, optional verifier RUSTSEC-2026-0620, and frozen Draft #647 remain separate gates.',
    whyItMatters:
      'Unifying the isolated browser wallet, native desktop wallet, storefront checkout, non-duplicating delivery recovery, and allowlisted external x402 interoperability under one zero-CDN Apache-2.0 design system makes non-custodial agent commerce safe and predictable for first-time users.',
    highlights: [
      {
        title: 'Standalone Isolated Browser Wallet & Atomic Multi-Wallet Vault (#759, #764)',
        body: 'Opening wallet.agent-os-protocol.com directly renders guided First Visit and Returning flows with popup-blocked and mobile tab resume, single-purpose 1-field unlock, non-mutating raw-byte/BOM SHA-256 legacy verification, real-UI add/import/rename/backup/remove over single-transaction IDB v2, and cross-tab grant revocation.',
      },
      {
        title: 'Unified Storefront UX & Shared Orders Buyer-Only Recovery (#761, #764)',
        body: 'Upgrades /launch/, /marketplace/, and /services/ with byte-synced zero-CDN design tokens, Browse-Only $0 defaults, disconnected Creator dry run, Free Sample Preview, unified 6-field Checkout Review, dual-signer pre-validation, pre-dispatch txHash journaling, and 0 CCD buyer-only recovery with sponsor 404 denial and 202 delayed hold.',
      },
      {
        title: 'Lightweight Native Desktop Agent Wallet & Private Approval Window (#762, #764)',
        body: 'Ships Tauri v2 --wallet-only mode skipping the full Workbench sidecar, system tray / menu bar controls, persistent pause-all, OS device auth as local unlock convenience only with immediate single-operation re-lock, NOTIFICATION_CANNOT_SIGN, review-only deep links, and disposable-copy vault migration.',
      },
      {
        title: 'Fizzl Pay Sponsored x402 Adapter, 9-Case Fault Matrix & WCAG 2.1 AA (#763, #764)',
        body: 'Adds an allowlisted external x402 adapter for POST https://buy.fizzl.eu/v1/pay with redirect:error, quote term-drift/expiry halts, CCD converter fixture, untrusted SKILL.md advisory boundary, quote-only CLI pilot, 9-case interrupted-payment fault-injection tests, and automated WCAG 2.1 AA verification.',
      },
    ],
    verifyCmd: 'npm run verify-phase38 && npm run verify-desktop-shell && npm run verify-v5-wallet-and-ux-regressions && npm run verify-release-workflows',
    tags: ['v6.1.0', 'Minor Release', 'Agent Wallet', 'Desktop Wallet', 'Shared Orders', 'x402 Recovery', 'Fizzl Pay', 'Phase 38'],
  },
  {
    version: '6.0.0',
    slug: 'v6.0.0',
    date: '2026-12-22',
    phase: 'Sprints 37.8.0–37.8.5 — Train Agents, Reusable Services, Agent IDs, Testing, Access Governance & Verified Delivery',
    category: 'major',
    badge: 'Major Release',
    headline: 'Agent OS Protocol v6.0.0: Train Local Agents, Build Reusable Services, Assign Verifiable IDs & Govern Paid Delivery',
    summary:
      'v6.0.0 brings together Phase 37 (Sprints 37.8.0–37.8.5 and final review #748) so users can train local agents with their own models, create and test reusable services (four example job families), assign verifiable Concordium & EUDI agent IDs, govern access with Browse-Only $0 Spend Control, and charge for verified delivery. Native and sponsored CCD payments stay separate from Simple PLL v1 (PLTs only; Mainnet PLL stays closed pending confirmed activation expected no earlier than January 27, 2027). The macOS Intel and Apple Silicon builds use ad-hoc signatures with no Apple Developer ID signature or notarization, so macOS Gatekeeper may block first launch — verify the published checksum and provenance before use. Under the optional signing policy, Windows EXE/MSI may be unsigned and verified auto-updates stay closed until updater signing keys are configured. Go nested modules use unsuffixed go.mod paths (root v6.0.0 tag does not publish Go v6 submodules). W01–W13 only are deferred post-publication by the owner (#727); W14/W15 installed checks, live escrow, mobile 10 CCD purchase verification, human AT/INP checks, physical GPU runs, optional Concordium verifier RUSTSEC-2026-0620 (7 allowed Rust warnings), and independent Draft #647 remain separate gates.',
    whyItMatters:
      'Combining local-first agent training, user-authored testable services, cryptographic identity, strict Spend Control, recoverable upgrades, and honest signing/evidence boundaries turns Agent OS Protocol into a transparent open-source platform for verifiable AI work.',
    highlights: [
      {
        title: 'Recoverable Upgrades & Simple PLL v1 Guard (#742, #748)',
        body: 'Ships ProfileMigrationJournal, restoreWithAdmissionClosed(), compatibility inventory (v5.0 to v6.0), and preserved ?legacy=1 recovery. Simple PLL v1 accepts PLTs only (CCD fails closed with UNSUPPORTED_ESCROW_ASSET) and blocks live mainnet until activation is independently confirmed (expected no earlier than January 27, 2027).',
      },
      {
        title: 'Redacted Journey Correlation & Concordium Mobile WalletConnect (#743, #747, #748)',
        body: 'Links workspace, model, trial, service, grant, and settlement references locally with private-leak rejection and interrupted-call replay checks. Wires shared WalletConnect v2 deep link and QR pairing into /services/ and /marketplace/ alongside iOS safe-area header clearance.',
      },
      {
        title: 'Accessibility Inventory, 500-Message Benchmark & Blind Routing Gate (#744, #745, #748)',
        body: 'Documents role-by-role keyboard/ARIA behavior honestly (distinct from human AT sign-off), benchmarks pure Node.js state derivation, and adds evaluateDispatchDecision() with 0/4 unsafe automatic routes on ambiguous/out-of-scope prompts (4/12 exact decisions reported honestly without tuning).',
      },
      {
        title: 'Release Rehearsal, Signing Policy Check & Evidence Ledger (#746, #747, #748)',
        body: 'Adds read-only release-plan.mjs rehearsal --version 6.0.0, verify-v6-distribution-rehearsal, verify-v6-review, pre-publication signing-policy checks in publish-sdk.yml, and v6-release-evidence-ledger.md separating prepare, publish, and announce gates.',
      },
    ],
    verifyCmd: 'npm run verify-v6-distribution-rehearsal && npm run verify-v6-review && npm run verify-phase37-e2e && npm run verify-release-workflows',
    tags: ['v6.0.0', 'Major Release', 'Local Agents', 'Reusable Services', 'Agent IDs', 'Spend Control', 'WalletConnect', 'Phase 37'],
  },
  {
    version: '5.9.0',
    slug: 'v5.9.0',
    date: '2026-12-21',
    phase: 'Sprints 37.7.0–37.7.6 — Cross-Device Private Access, Tested-Revision Listings, Escrow Recovery & Model Provenance (Scoped Invitations, PayOnce Ledger, Strict Disputes & PQ Withdrawal)',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v5.9.0: Private Second-Machine Access, Tested-Revision Seller Studio Listings, Escrow Recovery Journal & Workspace-Derived PQ Provenance',
    summary:
      'v5.9.0 delivers Sprints 37.7.0–37.7.6 and independent review fixes (#733–#740): adds scoped second-machine caller invitations with tenant isolation, quota bounds, and descendant revocation; Seller Studio listings tied to tested job revisions with pinned single-execution service recovery; unified Launch/CLI/MCP Spend Control parity and non-resurrecting config restore; pre-charge SQLite WAL PaidServiceBindingLedger carrying unresolved holds across UTC rollover; server-backed simulated Workbench Labor Market actions with strict M-of-N dispute arbitration; durable lm_observation_journal with #3848/#4774 recovery guards, Hedera node-specific full-window absence checks, and Concordium PLL rail validation; workspace-derived hybrid Ed25519 + ML-DSA-65 model provenance cards with destination-bound publish receipts and history-preserving withdrawal; and PublisherModerationStore.assertPublisherClaimFresh(). Physical W14, independent seller/buyer observations, and live external settlement evidence remain separate release gates; no real funds moved; W01–W13 remain deferred by the owner until after public v6.0.0 (#727).',
    whyItMatters:
      'Connecting private cross-device job sharing, tested-revision merchant listings, crash-safe PayOnce capacity accounting, disjoint recovery observations, and withdrawable post-quantum model provenance brings Agent OS Protocol to the doorstep of v6.0.0 with every boundary and open gate explicitly stated.',
    highlights: [
      {
        title: 'Private Second-Machine Access & Tested-Revision Listings (#733, #734, #740)',
        body: 'Ships scoped caller invitations with browser exchange, proxy origin/audience checks, tenant isolation, quota bounds, and descendant revocation. Seller Studio derives public schemas from active linked jobs, guards stale quotes before charge, protects retired listings, and executes once through the pinned service and comparator.',
      },
      {
        title: 'Unified Spend Control Parity & Pre-Charge PayOnce Ledger (#735, #736, #740)',
        body: 'Adds evaluateUnifiedBuyerAuthority() across Launch, CLI, and MCP alongside non-resurrecting config restore and the Wallet/Provider/Chain/Asset Support Matrix. PaidServiceBindingLedger enforces cross-connection SQLite WAL pre-charge binding, exact BigInt atomic caps across UTC midnight rollover, zero-cap refusal, and corrupt-store preservation.',
      },
      {
        title: 'Evidence-Based Disputes & Escrow Recovery Journal (#737, #738, #740)',
        body: 'Upgrades LaborMarket.tsx with accessible server-backed simulated actions, commitment-author binding, placeholder digest refusal, strict duplicate/wrong-terms arbitration rejection, and separate uncertainty vs delivery reconciliation displays backed by lm_observation_journal, #3848/#4774 recovery guards, Hedera node-specific absence checks, and Concordium PLL rail validation.',
      },
      {
        title: 'Workspace-Derived PQ Provenance & Moderation Freshness (#739, #740)',
        body: 'Adds deriveWorkspaceModelProvenanceSummary() with opaque pubref_<hex> identifiers and exact denominators, destination-bound publish receipts, history-preserving withdrawal with cache-version invalidation, and PublisherModerationStore.assertPublisherClaimFresh() blocking suspended publishers and stale cached claims.',
      },
    ],
    verifyCmd: 'npm run verify-phase37-job-services-sharing && npm run verify-governed-x402-pipeline && npm run verify-phase37-labor-market-core && npm run verify-phase37-labor-market-and-provenance && npm run verify-phase37-e2e',
    tags: ['v5.9.0', 'Private Access', 'Seller Studio', 'PayOnce', 'Escrow Recovery', 'Model Provenance', 'ML-DSA-65', 'Phase 37'],
  },
  {
    version: '5.8.0',
    slug: 'v5.8.0',
    date: '2026-12-21',
    phase: 'Sprints 37.6.0–37.6.11 — Local Learning, Owner-Created Services & Companion Hardening (Exact Qwen Pins, No-JSON Job Builder, Offline QR & CLI Security Fix)',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v5.8.0: Local Learning Hardening, No-JSON Owner-Created Services, Offline Byte-Mode QR Companion & CLI Security Fix',
    summary:
      'v5.8.0 delivers Sprints 37.6.0–37.6.11 of Phase 37 (#713–#725, #727): adds Windows-safe forgeWorkerDir and exact Apache-2.0 Qwen 1.5B/7B LFS catalog pins with streamed checksum verification, SQLite learning_lessons with independent decisions and path-narrowed MCP memory recall, tokenizer-bound trainer packages with sealed Torch checkpoint restore and exact-notebook import, two-disjoint-30-task attributeModelGain() and CAS agent bindings, SQLite-serialized opt-in continuous improvement scheduling, an empty no-JSON owner-created declarative v2.0 job builder (JobDefinitionEditor.tsx) wired through trials, delegation, and private services, balanced 4-family trial matrices, offline byte-mode QR companion pairing with revocation and replay guards, the CLI execSync security fix across Claude/Codex/Gemini probes, the oversized Spend Control POST 413 fix, hardware matrix validation, and real-controller stop-timing separation. Per #727, all W01–W13 checks are deferred to the owner AMD Ryzen AI Max+ / Radeon 8060S (64 GB RAM) laptop after v6.0.0 publication (no passing result or hardware certification claimed yet); physical multi-GPU matrix runs remain open.',
    whyItMatters:
      'Hardening local learning provenance, giving owners a zero-JSON path to author and test reusable job definitions, locking down companion revocation and CLI process spawning, and keeping every hardware and escrow boundary explicitly scoped ensures v5.8.0 is verifiable before v5.9.0 two-device commercial execution and v6.0.0 launch.',
    highlights: [
      {
        title: 'Verified Local Models, Learning Decisions & Trainer Packages (#713–#717, #725)',
        body: 'Ships exact Apache-2.0 Qwen 1.5B and 7B LFS pins with streamed checksum verification, SQLite learning_lessons preserving verification boundaries after dismissal/withdrawal, separate pending/committed capture-dedup.json, tokenizer-bound trainer packages with sealed Torch checkpoint restore and exact-notebook import, two-disjoint-30-task attributeModelGain() with CAS agent bindings, and a SQLite-serialized opt-in ForgeLearningSchedulerStore (default mode: off) with owner-paired mutations and grant-loss interruption.',
      },
      {
        title: 'No-JSON Owner-Created Declarative v2.0 Services (#718, #719, #725)',
        body: 'Introduces declarative-job-definitions.ts with bounded integer-minor-unit rule evaluation, workspace-isolated immutable revisions, and JobDefinitionEditor.tsx wired end-to-end through the shared tool-free adapter for validation, trials, delegation, and private services while leaving v1.0 contracts unchanged. Balanced 4-family trial matrices enforce 12 unique tasks, 3 repetitions, and 2 candidates per family.',
      },
      {
        title: 'Offline Byte-Mode QR Companion, Hardware Matrix & Stop Timing (#721–#725)',
        body: 'Replaces the QR placeholder with offline byte-mode QR encoding (companion-qr.ts), adds manager and self revocation, disconnect/reconnect refusal, and 409 completed-decision replay guards, enforces independent completion proof in hardware-matrix.ts, and records stop timing on the real controller (pending_unknown until observed) alongside warm-up vs measured 200-iteration Take Over statistics.',
      },
      {
        title: 'Security Fixes & Honest Scope Boundaries (#720, #721, #725)',
        body: 'Replaces interpolated execSync probes in claude-cli.ts, codex-cli.ts, and gemini-cli.ts with argument-array cli-probe.ts across all platforms (#720), fixes the Windows oversized Spend Control POST 413 handling (#725), stabilizes Watercooler restart tests on Windows (#721), records the post-v6.0.0 W01–W13 deferral (#727), and keeps physical multi-GPU runs, live escrow, W14, and Draft #647 scoped separately.',
      },
    ],
    verifyCmd: 'npm run verify-phase37-forge-service && npm run verify-phase37-job-services-sharing && npm run verify-mobile-companion && npm run verify-phase37-e2e',
    tags: ['v5.8.0', 'Local Learning', 'Forge', 'Declarative Jobs', 'QR Companion', 'Security Fix', 'Qwen', 'Phase 37'],
  },
  {
    version: '5.7.0',
    slug: 'v5.7.0',
    date: '2026-12-21',
    phase: 'Sprint 37.5.0 — Agent Labor Market & Model Provenance Foundations (Browse-Only Inspection, Offline Coordinator, Local Simulated PQ Provenance & 142×142×31 Catalog)',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v5.7.0: Labor Market & Model Provenance Foundations, Browse-Only Workbench Inspection & 142×142×31 Catalog',
    summary:
      'v5.7.0 delivers Sprint 37.5.0 of Phase 37 (#701–#711): adds the offline SQLite WAL AgentLaborMarketCoordinator (multi-asset budget reservations across UTC rollover, Spend Control hard-limit denial, pre-payment criteriaHash timing, 5-observation settlement separation, M-of-N dispute arbitration, lost-response reconciliation, and x402-recovery-profile/v1-local), local_simulation hybrid Ed25519 + ML-DSA-65 model provenance cards with damaged-store preservation and separate signing vs local publication receipts, browse-only keyboard-paginated Workbench inspection (Specialists, Contracts, Model provenance cards), the symmetrical 142 × 142 × 31 catalog with SmartDispatch-142, and the retargeted Phase 37 plan (5.7.0 → 5.8.0 → 5.9.0 → 6.0.0). Live escrow, hiring mutations, measured Windows learning gains, and the v6.0.0 launch remain in v5.8.0–v6.0.0.',
    whyItMatters:
      'Separating audited foundations (v5.7.0) from real-hardware Windows learning (v5.8.0), two-device commercial execution (v5.9.0), and the integrated v6.0.0 release ensures every enabled control matches verified evidence with zero premature live-escrow or launch claims.',
    highlights: [
      {
        title: 'Offline SQLite WAL Labor Market Coordinator (#701, #705, #709)',
        body: 'Implements cross-connection budget reservations per (budgetId, network, assetId) and feeAssetId across UTC rollover, pinned USD valuation checks, child fee ceilings, AgentPassport v2 proof-backed reputation, JobDefinitionContract and jobServiceRef binding, pre-payment criteriaHash commitment pinning, unconditional browse_only and hard-limit denial, 5-observation settlement separation, M-of-N dispute arbitration, persisted pre-dispatch disposition claims, and x402-recovery-profile/v1-local.',
      },
      {
        title: 'Local Simulated Hybrid Provenance Cards (#702, #704, #708)',
        body: 'Adds LocalModelProvenanceCard v2 with mandatory Ed25519 + ML-DSA-65 cosignatures (PQ_DOWNGRADE_REJECTED if stripped), fail-closed private leak blocking (PROVENANCE_PRIVATE_DATA_LEAK), exact numeric preservation, damaged-store byte preservation (STORE_UNAVAILABLE), local_simulation scope binding, and separate signing vs local publication DecisionReceipts.',
      },
      {
        title: 'Browse-Only Paginated Workbench Inspection (#707)',
        body: 'Replaces partial write forms and placeholder controls with three independent, keyboard-paginated local GET views (Specialists, Contracts, Model provenance cards), explicit simulation, pending-reconciliation, and paused-retry labels, independent error isolation so a card error clears stale data without hiding contracts, and clear signature/measurement/publication disclaimers.',
      },
      {
        title: '142 × 142 × 31 Catalog, Reliability Fixes & Scope Boundaries (#703, #706, #710, #711)',
        body: 'Adds agent-labor-market-and-dispute-architect and autonomous-subhiring-reputation-and-escrow-disputes (0 violations, 0 drift; SmartDispatch-142 smoke 142/142, frozen unfamiliar in-scope 13/18 top-1 and 17/18 top-3), fixes Panel fixture port binding (#710) and publication alert first-boot wait (#711), and documents all boundaries clearly: browse-only UI, offline/simulated escrow only, local_simulation provenance only, RustSec RUSTSEC-2026-0620 optional verifier exception + 7 unmaintained warnings, and Draft #647 untouched.',
      },
    ],
    verifyCmd: 'npm run verify-phase37-labor-market-core && npm run verify-phase37-labor-market-and-provenance && npm run verify-phase37-e2e',
    tags: ['v5.7.0', 'Labor Market', 'Model Provenance', 'ML-DSA-65', 'Spend Control', 'Workbench', '142x142', 'Foundations'],
  },
  {
    version: '5.6.0',
    slug: 'v5.6.0',
    date: '2026-12-20',
    phase: 'Sprint 37.4.6 — Reusable Agent Services (Share as a Service, Private Form & MCP Port, Serialized Spend Reservations & Lifecycle Rollback)',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v5.6.0: Reusable Agent Services, Contract-Generated Form & Authenticated MCP Tool, Serialized Owner Budgets & Controlled Rollback',
    summary:
      'v5.6.0 delivers Sprint 37.4.6 of Phase 37 (#695–#699): turns a passing v5.5.0 Job Trial into a privately shared, versioned service via Share as a service—generating both a constrained colleague submission form and an authenticated Streamable-HTTP MCP tool (POST /mcp/job-services) from one JobDefinitionContract on an opt-in 127.0.0.1 caller port (AGENT_OS_JOB_SERVICES_PORT=0), with server-side trial evidence binding to the measured loopback winner, serialized cross-connection SQLite owner-paid budget reservations, caller-scoped Interactive Decision Report comparison, and controlled staging, validation, promotion, rollback, and crash recovery. Sharing grants zero buyer payment, public listing, reputation credit, or training permission; catalog remains 141 × 141 × 31.',
    whyItMatters:
      'Between proving an agent can do a job (v5.5.0) and opening the autonomous Agent Labor Market (v6.0.0), owners can now let colleagues and authorized agents invoke a tested job revision with fresh inputs—without sharing Panel controls, copying credentials, or silently drifting model revisions or owner spend.',
    highlights: [
      {
        title: 'One Contract → Constrained Form & Authenticated MCP Tool (#695, #696)',
        body: 'Adds job-services.ts (@agent-os-protocol/protocol-core) reusing v5.5.0 JobDefinitionContract (schemaVersion 1.0) to generate the colleague submission form and POST /mcp/job-services tool schema from one source of truth, with honest mutable-alias disclosure (detectMutableModelAlias), independent deterministic comparator verification, normalized missing-freight checks, and caller-scoped compareServiceInvocations Interactive Decision Reports.',
      },
      {
        title: 'Serialized Owner Budgets & Terminal Invocation Integrity (#695, #698)',
        body: 'SQLite WAL JobServicesRuntime (@agent-os/lobby-server) serializes claims, reservations, and final decisions across connections, reserves per-call capacity against explicit UTC daily budgets before dispatch (including concurrent requests and synthetic probes), retains conservative estimates on unknown cost, preserves actual reported cost even after revocation or manual resolution, enforces grant scope and input identity, and restricts rollback strictly to previously promoted revisions.',
      },
      {
        title: 'Measured Loopback Trial Binding & Isolated Caller Port (#696, #699)',
        body: 'Resolves trial evidence server-side for creation and staging, binding execution to the measured loopback trial winner and original prompt adapter while rejecting endpoint overrides and unverified claims. Isolates caller traffic onto an opt-in 127.0.0.1 ephemeral port (AGENT_OS_JOB_SERVICES_PORT=0; off by default; reassigned on restart) serving the form and MCP tool against the same ledger without exposing Panel controls. Owner reads and mutations stay scoped to the paired active workspace.',
      },
      {
        title: 'Lifecycle Controls, Readiness & Scope Boundaries (#697, #699)',
        body: 'Ships Share as a service in JobTrials.tsx and the Shared Services console (JobServiceConsole.tsx) with version history, staging, clean-session synthetic probing (including changed-freight probe), promotion, rollback, pause/resume, revocation, cancellation-during-dispatch handling, reconciliation_required crash recovery, and additive jobServiceRef metadata on x402-services-routes.ts. Known boundaries: loopback-only Panel path (remote providers and multi-user hosted deployment unverified); standalone lobby requires resolveJobServiceTrial; buyerPaymentEnabled is false until v6.0.0.',
      },
    ],
    verifyCmd: 'npm run verify-phase37-job-services-execution && npm run verify-phase37-job-services-sharing && npm run verify-phase37-job-services-lifecycle',
    tags: ['v5.6.0', 'Reusable Agent Services', 'MCP', 'Job Trials', 'Workbench', 'Budget Control', 'Rollback', 'Security'],
  },
  {
    version: '5.5.0',
    slug: 'v5.5.0',
    date: '2026-12-20',
    phase: 'Sprint 37.4.5 — Job Trials (Test Before Delegating), Governed Single-Dispatch Draft Reports & v5.4.0 Aftermath Hardening',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v5.5.0: Job Trials, Versioned Job Contracts, Governed Draft Report Delegation & Measured Windows Benchmarks',
    summary:
      'v5.5.0 delivers Sprint 37.4.5 of Phase 37 (#688–#693): lets owners test one real job on frozen inputs with deterministic comparators and eligibility-first selection ("Pause for review" whenever required checks fail or top candidates tie), inspect redacted deliverables and cost sources in Workbench Test this job, and prepare paused-by-default draft_report delegations executed once per occurrence through the governance pipeline with UTC scheduling, cumulative spend reservation/reconciliation, killed-worker recovery, and actionable Unified Approvals Inbox exceptions—while folding in v5.4.0 aftermath hardening (operator-gated elevated Workbench permissionMode and Forge imports, fail-closed non-root Forge rlimits, real macOS CI listener checks, and measured Windows 200-iteration Take Over benchmarks).',
    whyItMatters:
      'Before delegating recurring work—or publishing a capability as a reusable service in v5.6.0 and hiring specialists in v6.0.0—owners now get a canonically hashed JobDefinitionContract, honest measured evidence bound to exact revisions and budgets, and crash-safe single-dispatch governance.',
    highlights: [
      {
        title: 'Versioned JobDefinitionContract & Eligibility-First Selection (#688, #691)',
        body: 'Introduces JobDefinitionContract (schemaVersion 1.0) shared across v5.5.0, queued v5.6.0 services, and v6.0.0 hiring agreements, plus deterministic supplier-quote-comparison and release-readiness-snapshot comparators. runEvalReplayMatrix ranks eligible candidates strictly after required checks pass and returns pause_for_review on ties or zero eligible candidates. File replay, mock, example, cancelled, incomplete, and stale trials cannot authorize routing or delegation.',
      },
      {
        title: 'Workbench "Test this job" & Feast-Bound Provider Execution (#689, #692)',
        body: 'Adds apps/workbench-ui/src/views/JobTrials.tsx and hardened loopback-only /api/job-trials/* routes (hosted 403 before parseBody, workspace pinning, paired-operator consent). Local trials use loopback endpoints; remote trials require the matching Feast provider, registered endpoint, model, job-trial teacher role, redacted-snapshot permission, and available budget. Persists running trial IDs before inference with opt-in async POST, active cancellation, redacted deliverables, and evaluation-only regression cases.',
      },
      {
        title: 'Governed Single-Dispatch Draft Report Delegation (#690, #693)',
        body: 'Prepares paused-by-default draft_report delegations with explicit owner-selected spendCapUsd, maxToolTurns, and allowedTools (no fallback dollar amount). Each occurrence claims (delegation_id, occurrence_key) in SQLite, reserves cumulative spend before dispatch, invokes the measured winner on the original frozen input via ExecutionGovernancePipeline and BackgroundAgentRunner, reconciles returned cost, dispatches enabled UTC schedules for the active workspace, keeps killed workers in RECONCILIATION_REQUIRED without auto-redispatch, and surfaces actionable redacted exceptions in the Unified Approvals Inbox.',
      },
      {
        title: 'v5.4.0 Aftermath Hardening & Real Multi-OS Verification (#689)',
        body: 'Gates elevated Workbench permissionMode (!== supervised) and Forge candidate imports behind the paired operator factor, fails closed on non-root Forge rlimits unless AGENT_OS_FORGE_ALLOW_UNSAFE_NONROOT_RLIMITS=1 is set, adds the macos-port-check CI job testing real macOS listeners, and records real Windows 200-iteration Take Over benchmark measurements in docs/benchmarks.md. Catalog stays at 141 × 141 × 31.',
      },
    ],
    verifyCmd: 'npm run verify-phase37-job-trials-replay && npm run verify-phase37-job-trials-panel && npm run verify-phase37-job-trials-delegation',
    tags: ['v5.5.0', 'Job Trials', 'Evaluation', 'Workbench', 'Governance', 'Delegation', 'Approvals Inbox', 'Security'],
  },
  {
    version: '5.4.0',
    slug: 'v5.4.0',
    date: '2026-12-20',
    phase: 'Sprint 37.4.0 — Hybrid Agent Feast, Operator-Paired Owner Consent, xAI / Grok, Local DPO/ORPO/GRPO Forge, OS-Sandboxed Terminal, Release Hardening & 141×141×31 Catalog',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v5.4.0: Hybrid Agent Feast, xAI Grok, Operator-Paired Owner Consent, Local DPO/ORPO/GRPO Forge & Single-Owner Release Pipeline',
    summary:
      'v5.4.0 delivers Sprint 37.4.0 of Phase 37 (#682–#686), folding in the full review fix wave and independent v5.1.0–v5.3.0 release-review fixes: Hybrid Feast routing across the Panel and standalone Swarm lobby Task DAG, xAI / Grok provider support pinned to api.x.ai, the (lobby, room)-scoped Ed25519 Agentic Watercooler with live ACL revocation, operator-paired owner consent across controllers, approvals, brake releases and wallet vault mutations, an OS-sandboxed terminal and hardened opt-in CDP / Docker / NOCA / native-os drivers, local DPO/ORPO/GRPO Forge training with Panel-managed model servers and explicit candidate import, Workbench dedicated/shared worktrees and crash-recoverable PR publication, strict legacy Panel CSP, single-owner release orchestration, the SwarmFeast Workbench UI, and the symmetrical 141 × 141 × 31 catalog.',
    whyItMatters:
      'Owner consent is now backed by a real human-presence pairing factor printed only to the Panel terminal (no token in HTML or cookies), frontier dispatches fail closed with server-counted stalls and cost floors, local models train DPO/ORPO/GRPO with executable verifiers and proven listener ownership, and every release is owned by a single verified pipeline.',
    highlights: [
      {
        title: 'Upgrade Steps & Operator-Paired Owner Consent (#683, #686)',
        body: 'Isolation controllers, Forge grants/permits, Feast routing/distillation, Red/Blue review, Unified Approvals, lobby request decisions, execution grants, FinOps policy, brake releases, and wallet vault mutations now require X-Agent-OS-Operator-Session from the single-use terminal pairing link (/workbench/pair#code=…, 10-min TTL; desktop pairs via its private sidecar handshake). Local terminals require bwrap or Seatbelt (501 SANDBOX_UNAVAILABLE otherwise, including Windows without opt-in). Docker images must be digest-pinned. Forge promotion terms moved to v3, GRPO rows must be executable, and distillation captures require verification evidence (human-review only on Panel today).',
      },
      {
        title: 'Hybrid Agent Feast, xAI / Grok & Agentic Watercooler (#684, #685, #686)',
        body: 'Adds XaiCompatibleProvider (https://api.x.ai:443 pinned, redirect: error across all providers) and HybridFeastRouter / FeastDagDispatcher on both the Panel and the standalone Swarm lobby (server-counted stalls, frontier cost floor, usage reconciliation, WorkstationBridgeExecutor). WatercoolerBus scopes state by (lobby, room) with Ed25519-signed beacons, live ACL revocation, HybridRecall top-K (<= 400 tokens), SSE stream on the lobby, and the watercooler_recall MCP tool (14 lobby MCP tools). Adds continuous-red-blue-defense and async Lean 4 / z3 / jailed property formal-invariant-verifier.',
      },
      {
        title: 'Forge DPO/ORPO/GRPO, Managed Servers, Import & Workbench Recovery (#682, #686)',
        body: 'Enables local DPO, ORPO, and GRPO training on rocm-peft and unsloth-cuda via pinned trl==0.23.0 with executable GRPO completion verifiers (reward-variance guard), Panel-managed model servers with port-ownership proof and orphan reaping, and explicit async-hashed Forge candidate import. Workbench now makes shared vs dedicated worktrees explicit, serves GET /api/lobby/status, recovers interrupted publications with the same op id and branch, and exposes Live Viewport capability descriptors.',
      },
      {
        title: 'Single-Owner Release Pipeline, SwarmFeast UI & Known Limitations (#685, #686)',
        body: 'publish-sdk.yml is now the sole GitHub Release owner with strict semver tag validation, 20-asset completeness gate (verify-publication), and forward-only GHCR :latest image publishing via workflow_call. Expands catalog symmetrically to 141 agents × 141 skills × 31 presets (frontier-local-agent-feast-squad) and ships SwarmFeast.tsx & WatercoolerPanel.tsx. Known limitations (see CHANGELOG.md): no real GPU training run recorded yet; same-user processes can read Panel stdout/localStorage; Windows lacks a terminal OS sandbox; GHCR v5.1.0–v5.3.0 backfill and desktop signing keys are maintainer steps.',
      },
    ],
    verifyCmd: 'npm run verify-phase37-feast-and-swarms && npm run verify-phase37-owner-consent && npm run verify-phase37-panel-csp-xss && npm run verify-release-workflows',
    tags: ['v5.4.0', 'Agent Feast', 'Grok', 'xAI', 'Watercooler', 'Owner Consent', 'Forge', 'DPO', 'GRPO', 'Security'],
  },
  {
    version: '5.3.0',
    slug: 'v5.3.0',
    date: '2026-12-19',
    phase: 'Sprint 37.3.0 — Zero-Credential Isolation, Unified 3-Controller Target Plane, Live Viewport, Forge Tuning, macOS DMG Signing Fix & 139×139×30 Catalog',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v5.3.0: Zero-Credential Proxy, Unified Computer/Browser/Terminal Controllers, Live Viewport, macOS DMG Fix & 139×139×30 Roster',
    summary:
      'v5.3.0 delivers Sprint 37.3.0 of Phase 37 (#677–#680): ships the loopback CredentialIsolatingProxy with zero-credential sandbox environment scrubbing (38 shared TS/Rust vectors), hardened Linux bwrap and macOS Seatbelt OS sandboxes, an HTTPS/mTLS NOCA/OpenShell adapter, the unified Computer/Browser/Terminal controller plane with server-minted grants and persistent Kill, the Live Viewport UI with global Take Over shortcuts (Ctrl+Shift+T/Y) and WCAG AA light theme, expanded Forge inference tuning settings, the macOS DMG sign-before-package fix, and the symmetrical 139 × 139 × 30 catalog.',
    whyItMatters:
      'Sandboxed agents never see raw API keys, GitHub tokens, or wallet secrets—they receive short-lived scoped proxy tokens revoked at turn end—while human operators can take over or kill any Computer, Browser, or Terminal session globally from any Workbench screen with persistent fail-closed state.',
    highlights: [
      {
        title: 'Upgrade Steps & Breaking Changes (#680)',
        body: 'Controller sessions now issue server-minted grantIds (client-chosen freshGrantId is refused), and Lite mode requires server POST /session/:id/confirm (client humanConfirmed removed). Unconfigured Docker/NOCA backends and the computer driver refuse with 501 instead of falling back to the host. Terminal controller commands run shell-less from AGENT_OS_CONTROLLER_TERMINAL_ALLOWLIST inside the session root. CredentialIsolatingProxy injects credentials only over exact HTTPS origins (plain HTTP requires loopback opt-in). Forge q8_0/q4_0 KV cache now requires flashAttention: true.',
      },
      {
        title: 'Zero-Credential Proxy, Shared TS/Rust Env Scrubbing & NOCA Adapter (#677, #680)',
        body: 'Adds CredentialIsolatingProxy (@agent-os/local-sandbox) with per-turn scoped tokens, exact-origin HTTPS injection, optional POSIX 0600 unix socket, and redacted audit/export. Shared sandbox-env-secrets.ts enforces zero-secret spawn checks (SANDBOX_CREDENTIAL_LEAK_BLOCKED) validated against 38 shared TS/Rust conformance vectors. Linux bwrap applies --clearenv and .env masking; macOS Seatbelt denies override workspace allow rules. NocaOpenShellAdapter provides HTTPS/mTLS dispatch with IP-parsed SSRF guards, hash-chained audit, and discard-after-kill.',
      },
      {
        title: 'Unified 3-Controller Plane, Live Viewport & 139×139×30 Catalog (#678, #679, #680)',
        body: 'UnifiedTargetControllerManager (@agent-os/browser-tools) unifies Computer, Browser, and Terminal controllers across Native, Codex, and Lite modes with trusted-signer full-action DecisionReceipts, process-tree termination, persistent Kill surviving restart, and paginated audit replay. Live Viewport (Workbench) adds global Take Over on Ctrl+Shift+T/Y, an always-available emergency bar, and WCAG AA light-theme contrast. Expands catalog symmetrically to 139 agents × 139 skills × 30 presets (noca-isolated-computer-use-squad).',
      },
      {
        title: 'macOS DMG Sign-Before-Package Fix (#678) & Forge Tuning Settings (#677)',
        body: 'release-desktop.yml now builds the .app bundle first, ad-hoc signs every bundled Mach-O binary and the .app, verifies codesign --verify --deep --strict, then packages the DMG with retries—fixing the macOS "is damaged" Gatekeeper error. Forge adds kvCacheQuant, gpuLayers, flashAttention, minP, systemPrompt, and chatTemplateOverride. Known limitations: no real OS accessibility driver, CDP transport, Docker or NOCA backend is wired to the Panel yet (501 / recorded_only); terminal allowlist is a guardrail, not a sandbox; Windows sandbox reports network unrestricted with no file masks.',
      },
    ],
    verifyCmd: 'npm run verify-phase37-noca-proxy && npm run verify-phase37-noca-hardening && npm run verify-phase37-noca-controllers && npm run verify-phase37-noca-isolation',
    tags: ['v5.3.0', 'Isolation', 'Zero-Credential', 'NOCA', 'Sandbox', 'Controllers', 'Live Viewport', 'macOS', 'Security'],
  },
  {
    version: '5.2.0',
    slug: 'v5.2.0',
    date: '2026-12-19',
    phase: 'Sprint 37.2.0 — Agent OS Forge: Local Tool-Call Harness, Live Hardware Profiler, Dataset Forge, uv Training Worker, SelfForge Gate, Forge Studio & 138×138×29 Catalog',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v5.2.0: Agent OS Forge, Hardened Local Tool-Call Harness, Dataset Compiler, uv Training Worker, SelfForge Gate & 138×138×29 Roster',
    summary:
      'v5.2.0 delivers Sprint 37.2.0 of Phase 37 (Agent OS Forge, #672–#675): adds live GPU/driver/runtime hardware probing with measured vs estimated memory budgets, a hardened loopback-only local tool-call harness and live 20-task qualification benchmark, the Apache-2.0 @agent-os/forge multi-source and repo-to-Unsloth dataset compiler with explicit permit and data-bound grants, opt-in background capture, Colab/Kaggle notebook export, a pinned uv LoRA/QLoRA SFT training worker with dependency license checks, a server-side replay-safe SelfForge promotion gate, wired /api/forge/* routes, CLI and Forge Studio UI, and the symmetrical 138 × 138 × 29 catalog.',
    whyItMatters:
      'Local developers can inspect real hardware limits, qualify loopback models with fail-closed tool calling before granting worktree access, compile redacted and lineage-tracked datasets without leaving Node, train LoRA/QLoRA SFT adapters or export notebooks under explicit data rights, and gate model promotions on verified held-out regressions and signed receipts.',
    highlights: [
      {
        title: 'Upgrade Steps & Breaking Changes (#675)',
        body: 'SelfForge promotion, rollback, and baseline re-freeze require a trusted approver public key in AGENT_OS_WORKBENCH_TRUSTED_SIGNERS (or _FILE). Forge API requests are pinned to the Panel’s active workspace (400 FORGE_WORKSPACE_PINNED). Compiled and captured rows require explicit dataset permit plus data-bound grants naming the dataset digest and eligible sources. Enabling background capture requires a background-capture grant (403 FORGE_CAPTURE_GRANT_REQUIRED). Remote/training agent-os forge commands route through the running Panel (--panel / AGENT_OS_PANEL_URL), and qualify-model requires --base-url and --model.',
      },
      {
        title: 'Live Hardware Probe, Hardened Tool-Call Harness & Qualification (#672, #675)',
        body: 'detectHardwareProfileLive() probes Linux amdgpu/ROCm/Vulkan/NVIDIA, Windows CIM/WDDM/HIP, and macOS system_profiler without throwing, labelling budgets measured or estimated and enforcing the IQ4_XS/Q4_K_M/Q8_0/BF16 quant allowlist. Local tool calls enforce loopback-only HTTP (redirects refused), backend-native constrained decoding, a linear fail-closed multi-dialect parser, strict JSON-Schema validation, live isToolAllowed checks, bounded repair, and a live 20-task qualification benchmark stored as digest-verified qr_… records.',
      },
      {
        title: 'Dataset Forge, Opt-In Background Capture, uv Training Worker & SelfForge Gate (#673, #675)',
        body: '@agent-os/forge compiles repositories, git history, and documents into SFT/DPO/GRPO datasets with .agent-os-forgeignore, secret redaction, dedup, held-out exclusion, and private lineage manifests under gitignored <workspace>/.agent-os/forge/. Capture is off by default and accepts sandbox undo/re-apply DPO pairs, verified diffs (including post-merge hook), memory entries, and approved skills. Training runs LoRA/QLoRA SFT through packages/forge/worker/forge_worker.py in a pinned uv environment with license checks (blocking AGPL-3.0 and unsloth-zoo). Server-side SelfForge evaluation stores ev_… reports and binds promotion, rollback, and re-freeze to trusted-signer DecisionReceipts (agent-os-forge-selfforge-terms/v2) with replay and stateSeq conflict checks.',
      },
      {
        title: 'Security, Forge Studio UI, 138×138×29 Catalog & Honest Limitations (#674, #675)',
        body: 'All /api/forge/* routes (including downloads and SSE) enforce the loopback Host/Origin guard, refuse hosted surfaces, and reject client-supplied evaluation reports/digests. Expands the catalog to 138 agents × 138 skills × 29 presets (local-llm-self-forge-lab). Known limitations: real-GPU evidence runs (Radeon 8060S Win/Linux, CUDA, MLX) are still outstanding; the local worker trains LoRA/QLoRA SFT only (DPO/GRPO available as notebook recipes; ROCm training on Windows unsupported); evaluation endpoints are operator-attested; retried-task/verifier capture producers and additional tuning/server start-stop controls remain tracked follow-ups.',
      },
    ],
    verifyCmd: 'npm run verify-phase37-forge-hardware && npm run verify-phase37-forge-harness && npm run verify-phase37-forge-core && npm run verify-phase37-forge-training && npm run verify-phase37-forge-promotion && npm run verify-phase37-forge-service && npm run verify-phase37-forge',
    tags: ['v5.2.0', 'Forge', 'Local LLM', 'Unsloth', 'SelfForge', 'Tool Harness', 'Hardware Probe', 'Security'],
  },
  {
    version: '5.1.0',
    slug: 'v5.1.0',
    date: '2026-12-19',
    phase: 'Sprint 37.1.0 — React 19 Workbench UI, Exact-Tree Receipt-Bound PR Publisher, Unified MCP Gateway & agent-os connect Overhaul, 135×135×28 Catalog & Fizzl FZTI v4 PQ Interoperability',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v5.1.0: Compiled React 19 Workbench, Hardened PR Publisher & MCP Gateway, 135×135×28 Roster & Fizzl FZTI v4 Mainnet PQ Replay',
    summary:
      'v5.1.0 delivers Sprint 37.1.0 of Phase 37 alongside Concordium mainnet post-quantum anchor interoperability: ships a compiled zero-CDN React 19 Workbench UI (keeping the legacy panel as default on / with ?legacy=1 pending installed offline desktop verification), an isolated exact-tree hunk publisher with trusted-signer-verified DecisionReceipts and real GitHub PR creation, a shared unified MCP gateway powering both the Workbench and agent-os connect across all 7 real client configs, hardened pipe-backed scoped shell sessions and companion grants, the 135 × 135 × 28 catalog pack, and deterministic offline replay of Fizzl’s FZTI v4 ML-DSA-65 Concordium mainnet anchor.',
    whyItMatters:
      'Desktop and local developers get a fast, strict-CSP React 19 review workbench that publishes only exact approved hunks, refuses forged self-signed receipts, configures real local MCP clients safely with rollback, and independently verifies post-quantum mainnet anchors offline.',
    highlights: [
      {
        title: 'Upgrade Step: Trusted Signer Required for Workbench Publishing (#670)',
        body: 'Publishing from the Workbench now requires a trusted approver public key in AGENT_OS_WORKBENCH_TRUSTED_SIGNERS (or AGENT_OS_WORKBENCH_TRUSTED_SIGNERS_FILE; AGENT_OS_APPROVER_PUBKEY_PEM is also accepted). Without one, publishing is deliberately refused with NO_TRUSTED_SIGNERS_CONFIGURED. GH_TOKEN / GITHUB_TOKEN / gh auth login is optional: when set, the PR is opened or reconciled automatically; otherwise the branch still pushes and returns a GitHub compare link.',
      },
      {
        title: 'Breaking Change: agent-os connect --restore <backupId> & Real Client Configs (#670)',
        body: 'agent-os connect now shares the Workbench unified MCP gateway and writes the runnable Agent OS Lobby MCP server to each tool’s real config (.mcp.json for Claude Code with mcp alias, ~/.codex/config.toml, .cursor/mcp.json, .vscode/mcp.json, .gemini/settings.json, and opencode.json). Backups live outside the workspace, and --restore now takes the backup ID printed by --apply instead of a file path.',
      },
      {
        title: 'Compiled React 19 Workbench UI & Strict CSP (#666, #667, #668, #670)',
        body: 'Zero-CDN React 19 + Vite 6 + Tailwind v4 UI with bundled Inter and JetBrains Mono fonts, strict script-src CSP (no unsafe-inline), isolated GIT_INDEX_FILE exact-tree hunk selection, named-remote validation, loopback Host/Origin WebSocket checks, revocable companion thread grants (allowRemoteExecution: false), and pipe-backed scoped shell sessions with process-group kill, idle reaping, and line-buffered secret redaction (pipes, not a native/full PTY — native xterm.js PTY and p95 latency benchmarks remain tracked follow-ups; legacy / default remains preserved).',
      },
      {
        title: 'Fizzl FZTI v4 Post-Quantum Anchor Interoperability (#669) & 135×135×28 Catalog (#668)',
        body: 'Adds deterministic offline replay of Fizzl’s December 19, 2026 Concordium mainnet RegisterData anchor (block 55,768,404, 133,830 records) and ML-DSA-65 (FIPS-204) cosignature with 7 negative regression controls. Expands the catalog symmetrically to 135 specialist agents × 135 bundled skills × 28 team presets.',
      },
    ],
    verifyCmd: 'npm run verify-phase37-workbench-packaging && npm run verify-phase37-workbench-publish && npm run verify-phase37-workbench && npm run verify-fizzl-pq-anchor && npm run verify-sarif-and-connect',
    tags: ['v5.1.0', 'Workbench', 'React 19', 'MCP', 'Security', 'Post-Quantum', 'ML-DSA-65', 'Concordium', 'Fizzl'],
  },
  {
    version: '5.0.1',
    slug: 'v5.0.1',
    date: '2026-12-19',
    phase: 'Patch Release — Strict RFC 7493 I-JSON Noncharacter Rejection, Graceful HTTP 413 Wire Flushing, Depegged USDR Removal, Unlaunched EURQ Hiding & Operator Custody Alignment',
    category: 'patch',
    badge: 'Patch Release',
    headline: 'Agent OS Protocol v5.0.1: Strict RFC 7493 Noncharacter Rejection, Complete HTTP 413 Wire Flushing, USDR Removal & Clear Non-Custodial / Operator Custody Disclosure',
    summary:
      'v5.0.1 is a targeted security and accuracy patch on top of v5.0.0: rejects all 66 RFC 7493 Unicode noncharacters in x402 invocation payloads before settlement or provider dispatch, flushes complete HTTP 413 BODY_TOO_LARGE JSON responses cleanly with graceful TCP closure across Windows and Linux, removes depegged USDR (including hardcoded $1 par-peg fallbacks) and hides unlaunched EURQ from Concordium mainnet selectors, and aligns public copy around strictly non-custodial public spending vs self-hosted Operator Custody.',
    whyItMatters:
      'Strict pre-settlement request validation and deterministic HTTP 413 wire responses prevent cross-platform client ambiguity on oversized or malformed paid invocations, while removing dead tokens and labeling custody boundaries clearly protects both sellers and buyers.',
    highlights: [
      {
        title: 'Strict RFC 7493 I-JSON Noncharacters & Graceful HTTP 413 Wire Flush (#662)',
        body: 'assertValidIJsonString() now rejects all 66 RFC 7493 Unicode noncharacters (literal and escaped BMP/astral) with HTTP 400 INVALID_REQUEST_BODY before settlement, storage mutation, or provider dispatch. Oversized /x402/services/:slug/invoke uploads (> 1 MiB, both Content-Length and chunked keep-alive) flush the complete 413 BODY_TOO_LARGE JSON response and drain a bounded unread tail in O(1) memory for clean TCP FIN closure on Windows and Linux.',
      },
      {
        title: 'Removed Depegged USDR & Hid Unlaunched EURQ (#663)',
        body: 'Removed USDR from /services/ and stripped hardcoded $1.00 USDR par-peg fallbacks from the spot-price oracle, seller stats route, and Services UI. Hid unlaunched Concordium EURQ from /services/ and /launch/ selectors until publicly live on Concordium mainnet.',
      },
      {
        title: 'Consistent Option A Non-Custodial & Operator Custody Wording (#663)',
        body: 'Aligned /launch/, release notes, and documentation to clearly distinguish strictly non-custodial public spending on agent-os-protocol.com (Dedicated Mainnet Payer on wallet.agent-os-protocol.com and Manual Browser Checkout) from optional self-hosted Operator-Custody Hosted Mainnet Balance (disabled by default on the public host).',
      },
    ],
    verifyCmd: 'npm run verify-phase35-x402-marketplace && npm run verify-phase36-autonomous-agent-payments && npm run verify-ui && npm run verify-launch',
    tags: ['v5.0.1', 'Patch Release', 'x402', 'RFC 7493', 'HTTP 413', 'Security', 'Concordium'],
  },
  {
    version: '5.0.0',
    slug: 'v5.0.0',
    date: '2026-12-19',
    phase: 'Phases 35–36 — Autonomous Agent Payments, Owner-Signed Spend Control, Isolated Browser Wallet (wallet.agent-os-protocol.com), Pay-Per-Call x402 AI Services, Durable Marketplace Governance & x402 #4767/#4774 Alignment',
    category: 'major',
    badge: 'Major Release',
    headline: 'Agent OS Protocol v5.0.0: Authoritative Spend Control, Isolated Browser Agent Wallet, Live x402 AI Services Marketplace, Durable Security Governance & x402 #4767/#4774 Alignment',
    summary:
      'v5.0.0 is our landmark major release for accountable autonomous agent commerce: introduces owner-signed Spend Control (Browse-Only $0 default, zero preset caps, explicit scopes & expiry) backed by a crash-safe SQLite WAL AuthoritativeOrderEngine and Ed25519 paired-device PoP (agent-os pay); launches the isolated wallet.agent-os-protocol.com non-custodial browser signer plus an optional self-hosted Operator-Custody Hosted Balance + isolated Treasury Signer daemon (disabled by default on the public host — public spending is strictly non-custodial); ships live pay-per-call x402 AI Services (/services/) and standalone /marketplace/ with private SHA-256 verified delivery recovery (x402#4774); adds durable SQLite Publisher Suspension and advisory R1–R4 Publication Alerts with a shared Admin Security Inbox; aligns fully with x402 Foundation #4767 (order-independent wallet capability selection across v1/v2 versions, assurance levels, issuers & networks) and cross-process locked PayOnceIdempotencyLedger; and completes the 134 x 134 x 28 specialist roster.',
    whyItMatters:
      'Autonomous agents spending real value on behalf of humans require hard, non-negotiable safety boundaries: zero default spending, cryptographic owner policies, isolated key custody, single-charge crash recovery when providers or networks fail, durable marketplace abuse containment, and open cross-rail standards so wallets, merchants, and verifiers interoperate without lock-in.',
    highlights: [
      {
        title: 'Authoritative Owner-Signed Spend Control & Crash-Safe Order Engine (agent-os pay)',
        body: 'Every autonomous commerce surface (/launch/, /services/, CLI agent-os pay, and paired stdio Commerce MCP) now enforces one canonical owner-signed Spend Control policy (Browse Only $0 default, zero preset amounts, explicit seller/service scopes & expiry, payer-wide open holds, Concordium 29-byte alias rejection, out-of-band owner approvals, and 5-minute Ed25519 paired-device PoP) persisted in the SQLite WAL AuthoritativeOrderEngine.',
      },
      {
        title: 'Isolated Browser Agent Wallet (wallet.agent-os-protocol.com) & Hosted Treasury Signer',
        body: 'Dedicated non-custodial Concordium payer keys stay isolated on wallet.agent-os-protocol.com (strict CSP frame-ancestors none, zero third-party CDNs, AES-256-GCM + PBKDF2-SHA256 vault, 24-word backup quiz, existing dedicated account import, two-way pairing, and full P0 lock clearing). For self-hosted enterprise operators running their own corporate treasury, an optional Operator-Custody Hosted Mainnet Balance + isolated Ed25519 Payout Authority treasury signer daemon is included (disabled by default on the public host — public spending on agent-os-protocol.com is strictly non-custodial, and customer wallet keys are never stored in either mode).',
      },
      {
        title: 'Pay-Per-Call x402 AI Services (/services/), Standalone /marketplace/ & Delivery Recovery (x402#4774)',
        body: 'Buy or offer paid AI services across Concordium CCD, ETH, BNB, Base & Solana with live factual USD spot pricing and global Concordium + server-verified WebAuthn Passkey sessions. Delivery recovery enforces oracle-free privacy, canonical request-digest 409 rejection, immutable receipt-bound SHA-256 artifact verification, HTTP 202 reconciliationRequired without conflicting Retry-After, renewable delivery leases, and persisted refundIdempotencyKey reuse.',
      },
      {
        title: 'Durable Publisher Suspension, Advisory Publication Alerts & Admin Security Inbox',
        body: 'Added reversible SQLite publisher moderation (cross-process CAS, Concordium 29-byte alias equivalence, pre-commit settlement freeze, immutable backups with divergent-history refusal, preserved paid recovery for existing buyers), durable R1–R4 advisory security alerts with lease-fenced HMAC delivery and retention sweeps, and a shared Admin Security Inbox across /services/ and /marketplace/.',
      },
      {
        title: 'x402 Foundation #4767 Compatibility, Cross-Process PayOnce Ledger & 134 x 134 x 28 Roster',
        body: 'Shipped full x402#4767 (afc2325 / 6a002e8) compatibility with order-independent local wallet capability selection (46/46 upstream conformance checks passing), cross-process file-locked PayOnceIdempotencyLedger with durable pre-dispatch beginSettlement() markers and owner-token isolation, and the 134 specialist agents x 134 bundled skills x 28 team presets roster.',
      },
    ],
    verifyCmd: 'npm run verify-phase35-x402-marketplace && npm run verify-phase36-autonomous-agent-payments && npm run verify-publisher-moderation && npm run verify-publication-alerts && npm run verify-x402-buyer-requirements && npm run verify-governed-x402-pipeline',
    tags: ['v5.0.0', 'Major Release', 'Spend Control', 'Agent Wallet', 'x402', 'Concordium', 'Marketplace', 'Security', 'Delivery Recovery'],
  },
  {
    version: '4.6.0',
    slug: 'v4.6.0',
    date: '2026-12-15',
    phase: 'T3-Inspired Thread Workbench, Hosted Commerce MCP (/mcp/commerce), Live x402-list Discovery, Consumer /launch/ Shopping Chat, 1-Step Mobile Wizard & Universal WalletConnect v2 (700+ Wallets)',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v4.6.0: Consumer Shopping Chat in /launch/, Hosted Commerce MCP for Claude & ChatGPT, Live x402-list Discovery, T3 Thread Workbench & Universal WalletConnect v2 (700+ Wallets)',
    summary:
      'v4.6.0 turns /launch/ into a consumer-grade personal AI shopping experience on desktop and mobile while bringing Agent OS governance directly into Claude Desktop, ChatGPT Apps, and Codex: ships a T3-inspired Thread Workbench (parallel 2-4 model worktree compare, Diff-to-PR, 4 governance-bounded permission modes), hosted Streamable-HTTP & stdio Agent OS Commerce MCP (POST /mcp/commerce + Claude .mcpb + ChatGPT/Codex connectors + Dual-Rail Fiat/x402 Checkout Router), live x402-list.com discovery (1,800+ payment-ready services), in-browser Shopping Chat with Spend Meter & instant Freeze, 2-step gasless <10082,0> Concordium Agent Registry minting, a 1-step-at-a-time mobile wizard, Universal WalletConnect v2 QR & deep-links for Concordium Mobile + 700+ EVM/Solana wallets, and the 128 x 128 x 26 roster expansion.',
    whyItMatters:
      'Everyday users should be able to connect their Concordium ID and crypto wallets from a laptop or phone, browse live x402 services, and let their personal shopping agent work inside their browser, Claude Desktop, or ChatGPT Apps without ever touching a terminal or sharing a private key. Every spend, pull request push, and destructive action remains cryptographically bounded by hard spending caps and verified DecisionReceipts.',
    highlights: [
      {
        title: 'Consumer Shopping Chat, 1-Step Mobile Wizard & Universal WalletConnect v2 (700+ Wallets)',
        body: 'Upgraded agent-os-protocol.com/launch/ with in-browser Shopping Chat, Visual Cart, live Spend Meter, instant Freeze toggle, Order Approval Cards, non-secret Welcome Back profiles, 2-step gasless <10082,0> Concordium Agent Registry minting, a 1-step mobile wizard (<= 768px), Concordium Mobile WalletConnect v2 QR/deep-link pairing, and Universal WalletConnect v2 QR & deep-links across 700+ EVM & Solana wallets.',
      },
      {
        title: 'Hosted & Local Agent OS Commerce MCP (/mcp/commerce), Claude .mcpb & ChatGPT/Codex Apps',
        body: 'Added AgentOsCommerceMcpServer (MCP 2025-03-26) over stdio (agent-os commerce mcp|connect) and hosted Streamable-HTTP POST /mcp/commerce on lobby-server, zero-secret Claude .mcpb.json manifests, 1-click ChatGPT/Codex connectors, and the Dual-Rail Checkout Policy Router uniting tokenized fiat cards (OpenAI ChatGPT Wallet compatible) with governed x402 crypto and Concordium ZKP buyer proofs.',
      },
      {
        title: 'Live x402-list.com (state-of-x402) Service Browser & Discovery Tool',
        body: 'Integrated live x402-list.com/api/v1/stats and chain/budget-filtered payment-ready service browsing directly into /launch/, runner-template.js (discoverX402Services), and AgentOsCommerceMcpServer with deterministic offline fallback.',
      },
      {
        title: 'T3-Inspired Thread Workbench & 128 x 128 x 26 Roster Expansion',
        body: 'Added ThreadWorkbenchManager (isolated worktree threads, mid-thread model handoffs, parallel 2-4 model compare, SHA-256 diff-to-PR, and 4 permission modes with non-removable DecisionReceipt gates) alongside 4 new specialist agents, 4 skills, and 2 team presets (128 x 128 x 26, 0 drift, 100% SmartDispatch-128).',
      },
    ],
    verifyCmd: 'npm run verify-phase34-workbench-commerce-mcp && npm run verify-personal-agent-launcher && npm run verify-ui',
    tags: ['v4.6.0', 'Shopping Agent', 'MCP', 'Claude', 'ChatGPT', 'x402', 'WalletConnect', 'Concordium', 'Thread Workbench'],
  },
  {
    version: '4.5.0',
    slug: 'v4.5.0',
    date: '2026-12-14',
    phase: 'Seamless Concordium Agent Wallets, WalletConnect CAIP-397 (CWP), 1-Click Multi-Wallet, Hosted /panel/ Parity & Personal Agent Launcher (/launch/)',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v4.5.0: Seamless Concordium Agent Wallets, WalletConnect CAIP-397, 1-Click Multi-Wallet & Personal Agent Launcher (/launch/)',
    summary:
      'v4.5.0 makes sovereign agent wallets effortless across Concordium, Ethereum/Base, and Solana: ships bidirectional WalletConnect CAIP-397 (CLI Wallet Protocol) support (both as a governed consumer of wallet-walletconnect / 700+ wallets and as the wallet-agent-os provider + non-custodial agent-os wallet mcp server), 1-click multi-wallet linking anchored to a single Concordium Human ID, an instant < 80 ms hosted /panel/ upgrade with multi-wallet parity, Solana fizzl-limits v2 Merkle seller allowlists (up to 65,536 sellers), and the zero-terminal Personal Agent Launcher at /launch/ with a complete 5-tool e-commerce chain and 1-file zero-npm Node 22+ runner download.',
    whyItMatters:
      'Giving an AI agent wallet access should never require pasting raw private keys into prompts or wrestling with CLI ceremonies. With v4.5.0, any Concordium ID & Wallet holder can attach ETH/Base and Solana wallets in 1 click, mint a locked Concordium Agent ID (DID) with plain-English spending caps and 5-minute async human approval, and launch a real web-searching, checkout-capable personal agent in 60 seconds.',
    highlights: [
      {
        title: 'Bidirectional WalletConnect CAIP-397 (wallet-agent-os & wallet-walletconnect)',
        body: 'Implements zero-dependency CAIP-397 (CWP) discovery, exit codes 0..6, AgentWalletSessionStore with mandatory agentDid isolation and 2-tier spend governance, governed CWP x402 signing across 700+ WalletConnect wallets, the wallet-agent-os CLI provider binary, and the non-custodial AgentWalletMcpServer (agent-os wallet mcp).',
      },
      {
        title: '1-Click Multi-Wallet Linking (Concordium + ETH/Base + Solana) & Panel Tab 5',
        body: 'Links multiple Ethereum/Base and Solana wallets to one Concordium Human ID via browser injection, WalletConnect QR, or CAIP-397 CLI, with plain-English human-decimal caps, atomic multi-rail Agent Locks, 1-click Drain All Rails, and live Tab 5 inside the Panel.',
      },
      {
        title: 'Zero-Terminal Personal Agent Launcher (/launch/) & 5-Tool E-Commerce Chain',
        body: 'New strict-CSP launcher at agent-os-protocol.com/launch/ combining web_search, SSRF-guarded inspect_storefront (JSON-LD + HTTP 402/x402), fail-closed browser_checkout with Human Takeover, governed_pay (CAIP-397 + 5-min async human approval enforcing CHAT_NOTIFICATION_CANNOT_SIGN), and policy-gated external MCP commerce connectors — with live WebCrypto rehearsal and secret-free 1-file zero-npm .mjs runner download.',
      },
      {
        title: 'Hosted Lobby /panel/ 76 ms Speed Upgrade & fizzl-limits v2 Merkle Policies',
        body: 'Eliminated the hosted /panel/ load hang via 12-way parallel catalog reads, gzip compression, and a 36 KB (?summary=1) 124-agent catalog with guest public-lobby reads and multi-wallet parity, plus zero-dependency Solana fizzl-limits v2 198-byte Merkle seller allowlist decoding and proof encoding.',
      },
    ],
    verifyCmd: 'npm run verify-phase33-agent-wallet && npm run verify-hosted-panel-parity && npm run verify-personal-agent-launcher && npm run verify-fizzl-limits-solana',
    tags: ['v4.5.0', 'Concordium', 'WalletConnect', 'CAIP-397', 'Multi-Wallet', 'Agent Launcher', 'x402'],
  },
  {
    version: '4.4.1',
    slug: 'v4.4.1',
    date: '2026-12-14',
    phase: 'fizzl-limits v1 On-Chain PDA Binding, Squads v4 Governance Reader & Zero-Advisory Major SDK Upgrades',
    category: 'governance',
    badge: 'Patch Release',
    headline: 'Agent OS Protocol v4.4.1: Agent-Bound Solana fizzl-limits PDA Derivation, On-Chain Squads v4 Reader & Zero-Advisory SDK Upgrades',
    summary:
      'v4.4.1 hardens @agent-os-protocol/concordium-commerce’s zero-dependency fizzl-limits v1 Solana reader based on direct protocol review: adds pure-Node Ed25519 off-curve PDA derivation (["policy", asset]) with mandatory expectedAsset and agentKey binding so no agent can be pointed at a looser policy, reads BPF ProgramData and Squads v4 Multisig upgrade posture directly on chain with zero server trust, verifies SPL Token / Token-2022 mint ownership before reading decimals, and completes major SDK migrations (@scure/bip39 v2.5, @vercel/sandbox v5.3, @daytona/sdk v2.11) with 0 security advisories.',
    whyItMatters:
      'Reading spending policies from chain only removes server trust when every link in the chain is verified cryptographically: PDA derivation from the agent’s own Core asset, mandatory agent key matching, SPL mint program ownership, and direct on-chain inspection of BPF ProgramData and Squads v4 multisig upgrade authority.',
    highlights: [
      {
        title: 'Pure-Node Ed25519 PDA Derivation & Mandatory Agent Binding',
        body: 'Added deriveFizzlLimitsPolicyPda() and made expectedAsset + agentKey mandatory across fetchFizzlLimitsPolicyFromRpc() and evaluateFizzlLimitsSpend(), failing closed on FIZZL_LIMITS_PDA_MISMATCH, FIZZL_LIMITS_ASSET_MISMATCH, or FIZZL_LIMITS_NOT_AGENT_KEY.',
      },
      {
        title: 'Direct On-Chain ProgramData + Squads v4 Multisig Reader & Mint Owner Check',
        body: 'Added fetchFizzlLimitsOnChainUpgradePosture() verifying BPF Program -> ProgramData -> Squads v4 Vault PDA -> Squads v4 Multisig (threshold, members, time_lock_s, config_authority) directly from Solana RPC, plus SPL Token / Token-2022 mint owner validation (FIZZL_LIMITS_INVALID_MINT_OWNER).',
      },
      {
        title: 'Zero-Advisory Major SDK Upgrades',
        body: 'Upgraded @scure/bip39 to 2.5.0, @vercel/sandbox to 5.3.0, @daytona/sdk to 2.11.0, @anthropic-ai/claude-agent-sdk to 0.3.345, and @x402/concordium + @x402/core to 2.34.0 while maintaining 0 vulnerabilities across npm, RustSec, Go, and Python.',
      },
    ],
    verifyCmd: 'npm run verify-fizzl-limits-solana && npm run verify-local-wallet && npm run verify-hosted',
    tags: ['v4.4.1', 'Solana', 'fizzl-limits', 'Squads v4', 'PDA', 'Security'],
  },
  {
    version: '4.4.0',
    slug: 'v4.4.0',
    date: '2026-12-14',
    phase: 'Phase 32 Production Harness Hardening, MSV-Gated SOC & Detection-as-Code (124×124×24), and On-Chain Solana fizzl-limits v1 PDA Reader',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v4.4.0: Production Harness Hardening, MSV-Gated SOC & Detection-as-Code (124×124×24), and On-Chain Solana fizzl-limits Reader',
    summary:
      'v4.4.0 delivers three major upgrades across runtime resilience, Blue-Team SOC automation, and on-chain spending governance: Phase 32 Production Harness Hardening covering 74 battle-tested execution invariants (parallel read / ordered write tool scheduling, prompt-cache prefix stability, per-model auto vs. manual compaction, monotonic turn-fenced Stop cancellation & non-duplicating mid-stream recovery, background shell promotion/wait + CAS edits, and full operational reliability & browser submit guards); MSV-gated SOC triage & offline Detection-as-Code (agent-os soc, SocMcpServer, CVSS-style MSV capability attenuation, and a symmetrical 124 × 124 × 24 Blue-Team roster pack); and a zero-dependency fizzl-limits v1 on-chain Solana Policy PDA reader treating owner-signed spending limits as ground truth directly from Solana JSON-RPC.',
    whyItMatters:
      'Production autonomous agents fail in the seams—prompt-cache busts, stale workers overwriting replacements, duplicate browser submits after timeouts, unverified containment actions, or trusting mutable off-chain budget servers. v4.4.0 hardens every one of those seams with deterministic, fail-closed, zero-dependency primitives.',
    highlights: [
      {
        title: 'Phase 32 Production Harness Hardening (74 Invariants, 24/24 Gate)',
        body: 'Ships parallel independent reads with sequential write barriers, byte-overrun & non-JSON-Schema validation, paginated lazy ToolCatalogManager, cache-stable prompt prefixes, per-model compaction with screenshot & deleted-file hygiene, turn-fenced AbortController cancellation, non-duplicating mid-stream recovery, run_shell(promote_on_timeout) + wait_shell_job + edit_file CAS, plus IdempotentRequestTracker, WorkerFenceGuard, ApprovalBatcher, BillingHoldManager, ArtifactDeliveryTracker, SandboxLivenessMonitor, OTP-safe redaction, and BrowserSubmitGuard.',
      },
      {
        title: 'MSV-Gated SOC Triage, Offline Detection-as-Code & 124×124×24 Blue-Team Pack',
        body: 'Adds CVSS-style MCP Skill Vector (MSV:1/...) with strict subset delegation attenuation (MSV_ATTENUATION_VIOLATION) and unconditional DecisionReceipt containment gating (SOC_CONTAINMENT_RECEIPT_REQUIRED), offline IOC extraction/defanging, "Is this you?" user verification cards, Elastic JSON & Sigma YAML validation, non-mutating exception diffs, SocMcpServer + agent-os soc CLI, and expands symmetrically to 124 agents × 124 skills × 24 presets (autonomous-soc-blue-team, 0 drift, 100.0% SmartDispatch-124).',
      },
      {
        title: 'Zero-Dependency On-Chain Solana fizzl-limits v1 Policy PDA Reader',
        body: 'Reads frozen 291-byte fizzl-limits v1 owner-signed spending policies directly from Solana JSON-RPC (no server trust), failing closed on closed/deleted accounts, owner mismatch, size != 291, or version != 1, with UTC day rollover on spent, seller ATA allowlists, SPL mint offset-44 decimals, Squads v4 upgrade_multisig posture checks, and a locked devnet snapshot vector (sha256 c619a0f9...).',
      },
    ],
    verifyCmd: 'npm run verify-phase32-harness && npm run verify-soc-blue-team-pack && npm run verify-fizzl-limits-solana',
    tags: ['v4.4.0', 'Harness Hardening', 'SOC', 'Detection-as-Code', 'MSV', 'Solana', 'fizzl-limits', '124x124'],
  },
  {
    version: '4.3.1',
    slug: 'v4.3.1',
    date: '2026-12-14',
    phase: 'CBOM Scanner Precision Patch (Allow-List, Inline Ignore, Comment, Public-PEM & Lockfile Filters)',
    category: 'governance',
    badge: 'Patch Release',
    headline: 'Agent OS Protocol v4.3.1: CBOM Allow-Lists, Reason-Required Inline Ignore, Comment Stripping, Public-PEM & Lockfile Filters',
    summary:
      'v4.3.1 refines @agent-os-protocol/pq-crypto’s offline CycloneDX 1.6 CBOM scanner following real-world multi-repo testing: adds structured .agent-os-cbom-allow.json allow-lists and fail-closed reason-required inline cbom-ignore comments for non-security hashes (such as Git blob SHA-1 and bucket IDs), quote-aware comment stripping so prose mentions of secp256k1 stop creating false positives, skips public-key-only PEMs by default (preserving private-key and X.509 cert detection), and skips dependency lockfiles with explicit skippedFiles coverage accounting.',
    whyItMatters:
      'A cryptographic inventory tool is only actionable when real-world repositories get high-signal scores without false alarms from comments, public test vectors, lockfiles, or Git blob SHA-1 hashes—while keeping every suppression explicitly justified and auditable.',
    highlights: [
      {
        title: 'Auditable Allow-Lists & Fail-Closed Inline Suppressions',
        body: 'Added .agent-os-cbom-allow.json (--allowlist / options.allowlist) supporting { ruleId, path, line?, reason } plus inline cbom-ignore: <RULE_ID> reason="..." comments; directives without a non-empty reason fail closed, and all suppressed entries are recorded in suppressedFindings[] and CycloneDX metadata.',
      },
      {
        title: 'Comment Stripping, Public-Key PEM & Lockfile Filtering',
        body: 'Added quote-aware //, /* */, and # comment stripping for source/config files, skipped public-only PEM blocks (BEGIN [RSA|EC] PUBLIC KEY) by default with opt-in --include-public-pems, and skipped package-lock.json / Cargo.lock / go.sum / yarn.lock with explicit reason="lockfile" coverage accounting.',
      },
    ],
    verifyCmd: 'npm run verify-cbom-and-pqc-pack && node bin/agent-os.mjs cbom packages/pq-crypto',
    tags: ['v4.3.1', 'CBOM', 'CycloneDX 1.6', 'PQC', 'pq-crypto'],
  },
  {
    version: '4.3.0',
    slug: 'v4.3.0',
    date: '2026-12-14',
    phase: 'Offline CycloneDX 1.6 CBOM Scanner, Read-Only CBOM MCP Server & 122×122×23 PQC Transition Pack',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v4.3.0: Offline CycloneDX 1.6 CBOM Scanner (agent-os cbom), Read-Only CBOM MCP Server & 122×122×23 PQC Transition Roster',
    summary:
      'v4.3.0 completes the full post-quantum migration lifecycle—from discovery to implementation: ships a clean-room, zero-dependency, offline read-only CycloneDX 1.6 CBOM & quantum-risk scanner inside @agent-os-protocol/pq-crypto (agent-os cbom --json|--sarif|--mcp) with explicit skipped-file coverage accounting and zero private-key leakage, a read-only CbomMcpServer with fail-closed path confinement, and expands the specialist catalog symmetrically to 122 agents × 122 skills × 23 curated team presets with Crypto Asset Discovery & CBOM Auditor, PQC PKI & TLS Migration Architect, and the PQC Transition & CBOM Squad preset.',
    whyItMatters:
      'Enterprises cannot safely migrate to NIST FIPS-203/204/205 until they first inventory every RSA, ECDSA/ECDHE, SHA-1/MD5, and legacy TLS asset across code, IaC, certificates, and manifests. v4.3.0 pairs Agent OS Protocol’s Always-Hybrid PQC implementation with offline CycloneDX 1.6 CBOM discovery and AI-native MCP scanning.',
    highlights: [
      {
        title: 'Offline CycloneDX 1.6 CBOM Scanner & SARIF 2.1.0 Exporter (agent-os cbom)',
        body: 'Added scanWorkspaceForCbom() and renderCbomSarif() in @agent-os-protocol/pq-crypto scanning code, Terraform/YAML/nginx/SSH configs, X.509/PEM materials, and manifests offline to emit CycloneDX 1.6 cryptographic-asset components, 0–100 HNDL quantum readiness scores, deterministic cbomSha256 digests, explicit skippedFiles coverage accounting, and zero private-key output.',
      },
      {
        title: 'Read-Only CBOM MCP Server for AI Coding Agents (CbomMcpServer)',
        body: 'Shipped node bin/agent-os.mjs cbom --mcp exposing JSON-RPC 2.0 tools (cbom_scan_workspace, cbom_summarize_quantum_risk) confined strictly to the pinned workspace root (failing closed with CBOM_PATH_TRAVERSAL_BLOCKED on symlink or parent-directory escapes).',
      },
      {
        title: 'Symmetrical 122 × 122 × 23 PQC Transition Roster Expansion',
        body: 'Added crypto-asset-discovery-auditor, pqc-pki-and-tls-migration-architect, cbom-discovery-and-quantum-risk-inventory, pqc-tls-pki-and-crypto-agility-migration, and the pqc-transition-and-cbom-squad preset—verified at 0 violations, 0.2083 max overlap, 0 drift, and 100.0% SmartDispatch-122 top-1/top-3 precision.',
      },
      {
        title: 'Open Protocol v2.0 OG Social Card & Full README / Docs Refresh',
        body: 'Updated the 1200×630 Open Graph social card and news metadata to Open Protocol v2.0, refreshed README runtime adapter / ACP / MCP proxy / BYOA / Gemini 4 / local LLM tables, and added permanent CI version-parity guards.',
      },
    ],
    verifyCmd: 'npm run verify-cbom-and-pqc-pack && node bin/agent-os.mjs cbom packages/pq-crypto',
    tags: ['v4.3.0', 'CBOM', 'CycloneDX 1.6', 'PQC', 'CADI', 'MCP', 'ML-KEM-768', 'ML-DSA-65', '122×122 Roster'],
  },
  {
    version: '4.2.0',
    slug: 'v4.2.0',
    date: '2026-12-13',
    phase: 'Phase 31 — Live Browser Takeover & Skill Recorder, AG-UI + Generative UI, OpenAPI/AsyncAPI Contracts & 1-Command Docker Lobby',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v4.2.0: Live Watch & Take Over Browser Viewport, Teach-a-Skill Recorder, Bidirectional AG-UI + Generative UI, 6 New BYOA Harnesses, OpenAPI 3.1 / AsyncAPI 3.0 Contracts & 1-Command Docker Lobby',
    summary:
      'v4.2.0 brings human-in-the-loop live browser supervision and frictionless developer adoption to Agent OS Protocol: ships a Watch & Take Over browser viewport with a secret-scrubbing Teach-a-Skill recorder, a bidirectional AG-UI SSE adapter with XSS-checked governed Generative UI cards, thin governed BYOA harnesses for Mastra, PydanticAI, LlamaIndex, Microsoft Agent Framework, AWS Strands, and AG2 across TypeScript and zero-dep Python, a redesigned README with light/dark SVG stack diagrams and CI-verified prompt.txt, formal OpenAPI 3.1 & AsyncAPI 3.0 control-plane contract gates, and a 1-command rootless Docker Lobby image live on GHCR.',
    whyItMatters:
      'Teams adopt governed agents fastest when they can watch and take over live browser runs, stream rich approval UI cards into any frontend via AG-UI, wrap whichever agent framework they already use, and spin up the full control plane in a single Docker command—all backed by formal machine-readable OpenAPI/AsyncAPI contracts.',
    highlights: [
      {
        title: 'Live "Watch & Take Over" Browser Viewport & "Teach a Skill" Recorder (AO-31A)',
        body: 'Added BrowserTakeoverSession, SkillRecorderSession, apps/panel/js/browser-viewport.js, and loopback /api/ops/browser/session/* routes enforcing fail-closed BROWSER_HUMAN_TAKEOVER_ACTIVE while a human holds control, BROWSER_MUTATION_RECEIPT_REQUIRED on mutations, automatic password/secret scrubbing, and deterministic safety-linted SKILL.md compilation.',
      },
      {
        title: 'Bidirectional AG-UI SSE, Governed Generative UI & 6 New BYOA Harnesses (AO-31B)',
        body: 'Shipped GovernedAgUiServer and SSRF-guarded AgUiGovernedClient emitting AG-UI SSE events with fail-closed AGUI_RECEIPT_REQUIRED approval cards and XSS-checked Generative UI cards (GENUI_UNSAFE_PAYLOAD_REJECTED), runnable examples/ag-ui-governed-agent/, and governed BYOA wrappers for Mastra, PydanticAI, LlamaIndex, Microsoft Agent Framework, AWS Strands, and AG2 across TypeScript and zero-dep Python.',
      },
      {
        title: 'Formal OpenAPI 3.1 & AsyncAPI 3.0 Control-Plane Contracts (AO-31E)',
        body: 'Published api/openapi.yaml (18 paths, 15 schemas), api/asyncapi.yaml (5 streaming channels), and api/accepted-breaking-changes.md, enforced in CI by npm run verify-api-contracts for $ref integrity, live route parity, and breaking-change prevention.',
      },
      {
        title: 'Redesigned README, CI-Verified prompt.txt & 1-Command Rootless Docker Lobby (AO-31C, AO-31D, AO-31F)',
        body: 'Redesigned README.md with light/dark SVG architecture diagrams and docs/release-history.md, added root prompt.txt validated against live npm scripts and repo paths in CI, and published the rootless all-in-one Lobby Docker image (ghcr.io/ronnikc/agent-os-protocol-lobby:latest) with SQLite WAL persistence and live /health + /metrics CI smoke tests.',
      },
    ],
    verifyCmd: 'npm run verify-phase31-e2e && npm run verify-api-contracts && npm run verify-prompt-and-readme',
    tags: ['v4.2.0', 'Phase 31', 'Browser Takeover', 'AG-UI', 'Generative UI', 'BYOA', 'OpenAPI 3.1', 'AsyncAPI 3.0', 'Docker'],
  },
  {
    version: '4.1.0',
    slug: 'v4.1.0',
    date: '2026-12-13',
    phase: 'Phase 30 — Live Governed Swarms, A2A/x402 Interop, Visual v4 Cockpit & 120×120×22 Roster',
    category: 'minor',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v4.1.0: Live SwarmSessionRuntime, Turnkey x402 Chain Verifiers (TS/Go/Rust), Google A2A Gateway & MCP v2025, Visual v4 Cockpit, Hosted Age of Jarls Deployer, OTel GenAI & 120×120×22 Roster',
    summary:
      'v4.1.0 turns Open Protocol v2.0 into live production runtime orchestration and turnkey cross-protocol interoperability: ships checkpoint-resumable parallel-wave SwarmSessionRuntime (< 1 ms Kill-Switch halts, wave forking & signed SwarmRunBundles), turnkey on-chain ConcordiumNodeBuyerProofChainVerifier across TS/Go/Rust for x402-foundation/x402#4182, a bidirectional Google A2A Gateway (/.well-known/agent.json + AgentPassport v2) and MCP Streamable-HTTP 2025-03-26 sessions, Visual v4 Panel Cockpit routes + live hosted /apps/age-of-jarls/ v7.0.0, OpenTelemetry GenAI semantic conventions & reproducible v4 benchmarks, full 4-language Open Protocol v2.0 golden-vector verification across TS/Go/Rust/Python, and the symmetrical 120-agent × 120-skill × 22-preset Game Studio Swarm Pack.',
    whyItMatters:
      'Cryptographic governance only wins when it is effortless to run live and interoperates with every external standard. v4.1.0 bridges Agent OS Protocol straight into Google A2A, MCP Streamable-HTTP 2025-03-26, OpenTelemetry GenAI, and live x402 Concordium ZKP chain verification across four languages—while giving desktop and browser users a turnkey visual v4 cockpit and 120 non-overlapping specialists.',
    highlights: [
      {
        title: 'Live SwarmSessionRuntime & Real-Time Mission Control Engine (AO-30B)',
        body: 'Added checkpoint-resumable parallel-wave DAG execution with cycle/budget guards, per-node delegation attenuation, SSE telemetry events, time-travel forkFromWave(), sub-millisecond KillSwitchController halts (0.15 ms measured), and signed tamper-evident .agent-os-swarm-run.json bundles.',
      },
      {
        title: 'Turnkey x402 Buyer-Proof Chain Verifiers (TS, Go, Rust) & Google A2A / MCP v2025 (AO-30A & AO-30C)',
        body: 'Shipped SSRF-guarded ConcordiumNodeBuyerProofChainVerifier across TypeScript, Go, and Rust locked to x402-foundation/x402#4182 fixed challenge vectors, a bidirectional Google A2A /.well-known/agent.json gateway embedding AgentPassport v2 with fail-closed DecisionReceipt mutation gating, and MCP Streamable-HTTP 2025-03-26 Mcp-Session-Id session lifecycle.',
      },
      {
        title: 'Visual v4 Panel Cockpit, Hosted /apps/age-of-jarls/ & 120×120×22 Game Studio Swarm Pack (AO-30D)',
        body: 'Wired loopback /api/ops/* routes for Red-Team Arena, NL-to-Policy Compiler, AgentPassport v2 Inspector, Autonomous RFQ Preview, and Live Swarm controls into apps/panel/js/v4-cockpit.js; expanded the catalog symmetrically to 120 agents × 120 skills × 22 team presets (0 violations, 100% SmartDispatch-120 precision); and hosted the hardened Age of Jarls Agent Deployer v7.0.0 live at /apps/age-of-jarls/.',
      },
      {
        title: 'OpenTelemetry GenAI Conventions, Reproducible v4 Benchmarks & 4-Language v2.0 Parity (AO-30E & AO-30F)',
        body: 'Emitted official gen_ai.* + agent_os.governance.* OTLP/JSON spans with automatic API-key redaction and Prometheus governance counters, published reproducible v4 benchmarks (0.741 ms Ed25519 p95, 3.003 ms ML-DSA-65 verify p95, 1.058 ms SmartDispatch-120 p95), verified shared spec/v2/vectors/ golden artifacts across TypeScript, Go, Rust, and zero-dep Python, and added 3 runnable starter kits + single-command `agent-os demo`.',
      },
    ],
    verifyCmd: 'npm run verify-phase30-e2e && npm run verify-game-studio-pack && npm run benchmark-v4',
    tags: ['v4.1.0', 'Phase 30', 'SwarmSessionRuntime', 'Google A2A', 'MCP 2025-03-26', 'x402 Chain Verifier', 'OTel GenAI', '120×120 Roster'],
  },
  {
    version: '4.0.1',
    slug: 'v4.0.1',
    date: '2026-12-12',
    phase: 'x402 Buyer Proof Hardening & Cross-Implementation Vectors',
    category: 'governance',
    badge: 'Patch Release',
    headline: 'Agent OS Protocol v4.0.1: Fail-Closed Concordium Chain Verifier Requirement & Locked Cross-Implementation Vectors for x402 Buyer Proofs',
    summary:
      'v4.0.1 hardens @agent-os-protocol/concordium-commerce following cross-implementation review with Fizzl on x402-foundation/x402#4182: splits structural-only checks into validateConcordiumBuyerProofEnvelopeStructure (structureValid only), requires an explicit on-chain chainVerifier callback in verifyConcordiumBuyerProofEnvelope (failing closed with BUYER_PROOF_CHAIN_VERIFIER_REQUIRED if omitted), and locks both fixed v1 and v2 SHA-256 challenge vectors into CI.',
    whyItMatters:
      'Structural envelope validation must never be mistaken for cryptographic ZKP proof verification. By requiring a chainVerifier callback that checks the presentation against Concordium chain global parameters, active credential status, account or CIS-8 binding, and verified identityProviders, sellers and facilitators fail closed by default.',
    highlights: [
      {
        title: 'Explicit Structural vs. Fail-Closed On-Chain ZKP Verification',
        body: 'Exposed validateConcordiumBuyerProofEnvelopeStructure() returning structureValid (never valid) for client preflight, and upgraded verifyConcordiumBuyerProofEnvelope() to fail closed with BUYER_PROOF_CHAIN_VERIFIER_REQUIRED unless a chainVerifier callback verifies presentationValid, credentialActive, accountOrCis8Bound, and credentialIdentityProviderIndex.',
      },
      {
        title: 'Byte-for-Byte Cross-Implementation Fixed Challenge Vectors Locked in CI',
        body: 'Locked both fixed v1 (Concordium mainnet payer-account) and v2 (Base eip155:8453 origin+payer) SHA-256 challenge vectors agreed with Fizzl into npm run verify-x402-buyer-requirements so both independent implementations stay byte-identical.',
      },
    ],
    verifyCmd: 'npm run verify-x402-buyer-requirements && npm run verify-governed-x402-pipeline',
    tags: ['v4.0.1', 'Security Patch', 'x402 Buyer Proofs', 'Concordium ZKP', 'Fail-Closed'],
  },
  {
    version: '4.0.0',
    slug: 'v4.0.0',
    date: '2026-12-12',
    phase: 'Phase 29 — The Verifiable Autonomous Economy, Open Protocol v2.0 & 112×112 Roster',
    category: 'major',
    badge: 'Major Release',
    headline: 'Agent OS Protocol v4.0.0: Visual Live Swarm Mission Control, Cryptographic AgentPassport v2, Hardware FIDO2 & Air-Gapped QR Signing, Autonomous RFQ Escrow, Live Red-Team Arena, Open Protocol v2.0 & 112×112 Ecosystem Roster',
    summary:
      'v4.0.0 is our flagship major release uniting the verifiable autonomous agent economy: a zero-CDN Visual Swarm Mission Control canvas with < 50 ms Kill-Switch shockwaves and Time-Travel scrubbing, Always-Hybrid ML-DSA-65 AgentPassport v2 credentials, cross-language WebAuthn/FIDO2 hardware signing (TS, Go, Python) and multi-frame air-gapped QR ceremonies, commit-reveal multi-agent sealed-bid RFQ escrow trades, a deterministic NL-to-Policy Compiler and 60-probe Red-Team Adversarial Arena, unified Open Protocol v2.0 with fail-closed breaking removal of deprecated unpinned verifiers, public /verify trust badges, and an expanded 112-agent / 112-skill / 20-preset catalog covering every Concordium, polyglot SDK, and governance workflow.',
    whyItMatters:
      'Autonomous agents are moving from single-tool copilots to multi-agent fleets negotiating contracts, moving funds, and operating across organizational boundaries. v4.0.0 makes cryptographic governance unmistakable and effortless: operators can see live delegation attenuation and halt runaway branches visually in milliseconds, require physical YubiKey/biometric presence or air-gapped QR signing for high-value actions, verify any counterparty agent via AgentPassport v2, stress-test their live policy with 60 automated attacks, and verify every v1.x and v2.0 proof offline in a browser at /verify.',
    highlights: [
      {
        title: 'Visual Swarm Mission Control, Cryptographic AgentPassport v2 & Public /verify Portal',
        body: 'Shipped a zero-CDN Swarm Governance Topology Canvas (Panel + /try/mission-control.html) with < 50 ms red KILL_SWITCH_ACTIVE shockwaves and Time-Travel step scrubbing, Always-Hybrid Ed25519 + NIST FIPS-204 ML-DSA-65 AgentPassport v2 credentials (agent-os-passport/v2), and the air-gapped public /verify trust portal + embeddable badge.',
      },
      {
        title: 'Hardware FIDO2/Passkey Receipts (TS, Go, Python) & Air-Gapped Multi-Frame QR Ceremony',
        body: 'Added W3C WebAuthn/FIDO2 ES256 hardware receipt verification enforcing rpIdHash, UP=1, biometric UV=1, monotonic signCount anti-cloning, and payload_digest challenge binding across TypeScript, Go, and zero-dependency Python—paired with the deterministic aosqr1 CRC32/SHA-256 air-gapped QR co-signing codec.',
      },
      {
        title: 'Autonomous Sealed-Bid RFQ Escrow, NL-to-Policy Compiler & 60-Probe Red-Team Arena',
        body: 'Built commit-reveal multi-agent RFQ trading composing AgentPassport v2, PayOnce EU VoP, Hybrid PQ DecisionReceipts, ConcordiumPllEscrowTransport, and Fizzl delivery proofs into verifiable AutonomousTradeReceipts. Added deterministic `agent-os policy compile` (enforcing monotonic safety invariants) and isolated 60-probe `agent-os redteam` minting Grade A+ Hybrid PQ GovernanceResilienceCertificates.',
      },
      {
        title: 'Open Protocol v2.0, Fail-Closed v4 Hardening & 112 × 112 Ecosystem Mastery Roster',
        body: 'Unified spec/v2/ and @agent-os-protocol/conformance --v2.0 (retaining 100% backward-compatible v1.0–v1.2 verification), removed deprecated unpinned Go/Rust verifiers so pinned keys or Concordium on-chain roots of trust are unconditional, added 30-second `agent-os quickstart`, and expanded the catalog to 112 specialist agents, 112 bundled skills, and 20 presets (0 audit violations, 100% SmartDispatch-112 precision) covering every Concordium and polyglot SDK capability.',
      },
    ],
    verifyCmd: 'npm run verify-mission-control && npm run verify-agent-passport && npm run verify-hardware-and-qr-signing && npm run verify-autonomous-rfq && npm run verify-policy-compiler-and-redteam && npm run verify-protocol-v2-and-onboarding && npm run verify-phase29-e2e',
    tags: ['v4.0.0', 'Major Release', 'Open Protocol v2.0', 'Mission Control', 'AgentPassport v2', 'FIDO2 & Air-Gap QR', 'Autonomous RFQ', 'Red-Team Arena', '112x112 Roster'],
  },
  {
    version: '3.9.0',
    slug: 'v3.9.0',
    date: '2026-12-12',
    phase: 'Phase 28 — Multi-Tenant Enterprise SaaS, Dual-Rail Billing, Persona Partner Demo & Live Concordium PLL/Fizzl Harness',
    category: 'governance',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v3.9.0: Multi-Tenant PostgreSQL RLS Control Plane, Dual-Rail Stripe + Concordium Billing, Persona → Concordium Partner Showcase, Live PLL/Fizzl Harness & External Auditor Workspaces',
    summary:
      'v3.9.0 operationalizes Agent OS Protocol for multi-tenant Enterprise SaaS deployments, formal IdP partnerships, and live on-chain commerce: PostgreSQL FORCE ROW LEVEL SECURITY tenant isolation with zero-custody guarantees and SCIM 2.0 RBAC sync, deterministic usage metering and dual-rail Stripe + Concordium x402/PLT billing (keeping Apache-2.0 self-hosted free forever), a zero-PII Persona KYC live sandbox & /demo/persona-concordium/ partner showcase, a live ConcordiumPllEscrowTransport & Fizzl /delivery/:tx daily-anchor harness, zero-PII Enterprise Governance Analytics with KillSwitch-linked read-only External Auditor Workspaces, and multi-region HA Terraform/Helm blueprints.',
    whyItMatters:
      'Scaling AI agent governance across regulated enterprises requires strict cryptographic tenant isolation where the hosted control plane never touches customer signing keys, billing systems that can never cause governance gates to fail open, turnkey partner showcases for identity issuers like Persona on Concordium, and read-only auditor portals backed by real browser-side Ed25519 + NIST FIPS-204/205 verification.',
    highlights: [
      {
        title: 'Zero-Custody Multi-Tenant PostgreSQL RLS & SCIM 2.0 Org Onboarding',
        body: 'Added FORCE ROW LEVEL SECURITY tenant policies (current_setting(\'app.current_tenant_id\', true)), TenantScopedRepository (TENANT_ISOLATION_VIOLATION), zero-custody payload scanning (ZERO_CUSTODY_SECRET_REJECTED), self-service OrgOnboardingService with DNS TXT domain verification and Concordium/Passkey root-of-trust binding, and SCIM 2.0 user/group -> Org RBAC sync.',
      },
      {
        title: 'Orthogonal Usage Metering & Dual-Rail Stripe + Concordium x402/PLT Billing',
        body: 'Shipped UsageMeteringLedger, EntitlementPolicyEvaluator enforcing that quota limits or billing outages NEVER bypass security gates (QUOTA_CANNOT_BYPASS_SECURITY_GATE) while keeping free-self-hosted Apache-2.0 unlimited forever, constant-time Stripe-Signature webhook verification with anti-replay, and Concordium x402/PLT invoice reconciliation backed by PayOnceIdempotencyLedger.',
      },
      {
        title: 'Persona KYC Live Sandbox Demo & Live Concordium PLL / Fizzl Delivery Harness',
        body: 'Extended services/concordium-identity-bridge with zero-PII Persona webhook and SSRF-pinned Sandbox Inquiry endpoints, published the zero-CDN /demo/persona-concordium/ WebCrypto showcase and Partner Integration Kit, and added ConcordiumPllEscrowTransport (zero custom smart contracts) paired with SSRF-guarded Fizzl /delivery/:tx and daily mainnet {"FZDL":1,...} anchor memo verification.',
      },
      {
        title: 'Enterprise Governance Analytics, External Auditor Workspaces & Multi-Region HA',
        body: 'Added zero-PII KPI aggregation (p50/p95 approval latency, refusal taxonomy, Hybrid PQ v1.2 coverage %, FinOps spend attribution), strictly read-only tenant-scoped External Auditor Capability Tokens with instant KillSwitchController revocation, Scheduled Compliance Evidence Pack drops, multi-region HA Terraform/Helm blueprints (TLS 1.3 X25519MLKEM768 + Postgres RLS), and a cross-tenant/billing chaos suite.',
      },
    ],
    verifyCmd: 'npm run verify-saas-multitenancy && npm run verify-saas-billing && npm run verify-persona-sandbox-demo && npm run verify-live-pll-and-fizzl && npm run verify-enterprise-analytics && npm run verify-phase28-e2e',
    tags: ['v3.9.0', 'Multi-Tenant SaaS', 'PostgreSQL RLS', 'Dual-Rail Billing', 'Persona KYC', 'Concordium PLL', 'Fizzl Delivery', 'Enterprise Analytics'],
  },
  {
    version: '3.8.0',
    slug: 'v3.8.0',
    date: '2026-12-12',
    phase: 'Phase 27 — Live Operational Governance, Framework Adoption & Browser FIPS-204/205',
    category: 'governance',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v3.8.0: Async Slack/Discord Approval Channels, 1-Line TS & Python Framework Adapters, Unified Governed x402 Pipeline, Hybrid PQ Execution Attestations, Kill-Switch & Real Browser FIPS-204/205 Verification',
    summary:
      'v3.8.0 turns Agent OS Protocol into a turnkey live operations plane for production agent fleets: async Slack and Discord read-only approval notifications with pause/resume wait brokers, 1-line middleware adapters across Vercel AI SDK, OpenAI Agents SDK, Claude PreToolUse, LangGraph, CrewAI, and Google ADK (plus `agent-os init --framework`), a unified 6-stage `payGovernedX402` commerce pipeline, Hybrid Post-Quantum `ExecutionAttestation` v1.2 proofs, sub-second Fleet Kill-Switches & Behavioral Circuit Breakers (`agent-os watch`), and real zero-CDN browser-side NIST FIPS-204/205 signature verification in the Auditor Portal.',
    whyItMatters:
      'Enterprises moving agents from prototypes into production need governance that plugs into existing agent frameworks in one line, notifies human approvers where they already work without ever surrendering non-custodial signing to chat webhooks, halts runaway fleets in milliseconds, and produces post-quantum verifiable execution receipts that any external auditor can verify offline right in a browser.',
    highlights: [
      {
        title: 'Async Approval Channels & Non-Custodial Pause/Resume Wait Broker',
        body: 'Added ApprovalWaitBroker, SSRF-guarded Slack/Discord notification dispatchers (APPROVAL_WEBHOOK_UNSAFE_URL), and AgentOsGovernanceBridge.requestAndWaitForApproval(). Chat messages carry read-only handoff URLs to signed Mobile Companion / Wallet Handoff flows and reject unsigned chat callbacks fail-closed (CHAT_NOTIFICATION_CANNOT_SIGN).',
      },
      {
        title: 'Drop-In Framework Adapters (TypeScript + Zero-Dep Python) & Scaffold CLI',
        body: 'Shipped first-class wrappers for Vercel AI SDK, OpenAI Agents SDK, Claude PreToolUse hooks, and LangGraph.js in @agent-os-protocol/governance-bridge, plus zero-dependency Python wrappers for LangGraph, CrewAI, OpenAI Agents SDK, and Google ADK in agent_os_bridge.adapters—paired with `agent-os init --framework <name>`.',
      },
      {
        title: 'Unified 6-Stage Governed x402 Commerce Pipeline & Hybrid PQ ExecutionAttestation v1.2',
        body: 'Composed 402 buyer-requirements / concordium-buyer-proof (v1 & v2), seller badge checks, PayOnce EU VoP & idempotency ledger, Hybrid PQ DecisionReceipts, settlement, and Fizzl fizzl-fzdl-v1 Merkle/Jev delivery verification into payGovernedX402(). Added signed Hybrid Ed25519 + ML-DSA-65/SLH-DSA ExecutionAttestation v1.2 envelopes binding inputs, outputs, and policy Merkle roots.',
      },
      {
        title: 'Fleet Kill-Switch, Behavioral Circuit Breakers & Real Browser FIPS-204/205 Verification',
        body: 'Wired sub-second KillSwitchController (KILL_SWITCH_ACTIVE) and zero-token BehavioralCircuitBreaker (CIRCUIT_BREAKER_TRIPPED) into AgentOsGovernanceBridge with `agent-os watch`, upgraded @agent-os-protocol/conformance CLI with `--v1.2`/`--v1.1`, and bundled pure-JS NIST FIPS-204 (ML-DSA-65) & FIPS-205 (SLH-DSA-SHA2-128s) verification directly into the zero-CDN Browser Auditor Portal.',
      },
    ],
    verifyCmd: 'npm run verify-approval-channels && npm run verify-framework-adapters && npm run verify-governed-x402-pipeline && npm run verify-execution-attestation && npm run verify-kill-switch-and-breakers && npm run verify-phase27-e2e',
    tags: ['v3.8.0', 'Approval Channels', 'Framework Adapters', 'Governed x402', 'ExecutionAttestation', 'Kill-Switch', 'Browser FIPS-204/205'],
  },
  {
    version: '3.7.0',
    slug: 'v3.7.0',
    date: '2026-12-12',
    phase: 'Phase 26 — Hybrid Post-Quantum v1.2 & x402 Buyer Proofs',
    category: 'governance',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v3.7.0: Open Protocol v1.2 Hybrid Post-Quantum Cryptography (NIST FIPS-203/204/205) Across 4 Languages & x402 Cross-Chain Buyer Proof Extension',
    summary:
      'v3.7.0 ships Open Protocol v1.2 Hybrid Post-Quantum Cryptography (Always Hybrid: Classical AND Post-Quantum) with real NIST FIPS-203 (ML-KEM-768), FIPS-204 (ML-DSA-65), and FIPS-205 (SLH-DSA-SHA2-128s) golden vectors verified byte-for-byte across TypeScript (@agent-os-protocol/pq-crypto), Go (agentosbridge-pq), Rust (agent-os-protocol-pq), and Python (agent-os-bridge[pq]) with zero dependency advisories, adds HNDL-resistant X25519 + ML-KEM-768 E2EE Sync & TLS 1.3 X25519MLKEM768 ingress templates, Concordium hybrid PQ receipts & zero-PII on-chain guards, an interactive /try/#pqc playground, AND a full second implementation of the proposed x402 buyer-requirements & concordium-buyer-proof (v1 & v2 cross-chain) extensions.',
    whyItMatters:
      'Harvest-Now, Decrypt-Later (HNDL) adversaries can record encrypted agent traffic and archived governance receipts today to break classical asymmetric cryptography later. v3.7.0 upgrades Agent OS governance approvals, multi-decade audit seals, key exchanges, and Concordium off-chain commitments to NIST-standardized hybrid post-quantum cryptography today—without breaking v1.0/v1.1 compatibility or bloating core bridges—while enabling privacy-preserving Concordium ZKP buyer proofs on both Concordium and cross-chain x402 networks like Base and Solana.',
    highlights: [
      {
        title: 'Open Protocol v1.2 & Real NIST FIPS-203/204/205 Golden Vectors Across 4 Languages',
        body: 'Published 3 normative Open Protocol v1.2 RFCs, 3 Draft 2020-12 JSON Schemas, and 11 real NIST FIPS-203 (ML-KEM-768), FIPS-204 (ML-DSA-65), and FIPS-205 (SLH-DSA-SHA2-128s) golden vectors verified byte-for-byte across TypeScript (@agent-os-protocol/pq-crypto with @noble/post-quantum), Go (sdks/go/agentosbridge-pq with cloudflare/circl + stdlib crypto/mlkem, 0 govulncheck CVEs), Rust (sdks/rust/agent-os-protocol-pq with fips203/204/205, 0 cargo audit advisories), and Python (agent_os_bridge.pq with zero-dependency core).',
      },
      {
        title: 'Fail-Closed Anti-Downgrade, Key Pinning & HNDL Hybrid KEM Transport',
        body: 'Hardened DecisionReceipt, PolicySimulator, and AgentOsGovernanceBridge with PQ_DOWNGRADE_REJECTED, UNTRUSTED_PQ_SIGNER, PQ_VERIFIER_UNAVAILABLE, and monotonic POLICY_CANNOT_DOWNGRADE_PQ guards. Added X25519 + ML-KEM-768 (x25519-mlkem768-v1) hybrid key encapsulation for E2EE Sync & Workstation Bridges (KEM_DOWNGRADE_REJECTED), Enterprise TLS 1.3 X25519MLKEM768 ingress configuration, and live agent-os doctor --pqc diagnostics.',
      },
      {
        title: 'Hybrid PQ Concordium Governance, Zero-PII HNDL Guard & /try/#pqc Playground',
        body: 'Added verifyDecisionReceiptConcordiumHybrid, compact 53-byte on-chain memo commitments (agent-os:pq-receipt:<16>:<16>, <= 256 bytes), zero-PII on-chain HNDL protection (ONCHAIN_PII_REJECTED), IdentityEvidenceBridge CIS-4 pqKeySha256 + Stage 2 handoff JWT ML-DSA-65 co-signing, crypto-agile ConcordiumAccountKeyScheme dispatch, and the interactive /try/#pqc browser inspector clearly documenting the honest boundary between quantum-safe off-chain governance today and Concordium L1 consensus.',
      },
      {
        title: 'x402 buyer-requirements & concordium-buyer-proof (v1 & v2 Cross-Chain) Implementation',
        body: 'Shipped a complete agent-client and verifier implementation of the x402 buyer-requirements and concordium-buyer-proof (v1 payer-account on Concordium and v2 origin+payer / payer-key cross-chain on Base, Solana, or any CAIP-2 network) extensions in @agent-os-protocol/concordium-commerce—including SSRF-guarded challenge.url validation, UTC AtomicStatementV2 mapping for all 5 normative facts, linkability consent gating (BUYER_PROOF_LINKABILITY_CONSENT_REQUIRED), and verbatim extension echoing.',
      },
    ],
    verifyCmd: 'npm run verify-pqc-vectors && npm run verify-pq-kem && npm run verify-concordium-pq && npm run verify-x402-buyer-requirements && npm run verify-phase26-e2e',
    tags: ['v3.7.0', 'Open Protocol v1.2', 'Post-Quantum Hybrid', 'ML-DSA-65', 'ML-KEM-768', 'SLH-DSA', 'x402 Buyer Proofs', 'Concordium'],
  },
  {
    version: '3.6.0',
    slug: 'v3.6.0',
    date: '2026-12-12',
    phase: 'Concordium Identity & Polyglot Root of Trust',
    category: 'governance',
    badge: 'Minor Release',
    headline: 'Agent OS Protocol v3.6.0: 1-Line Concordium On-Chain Verifiers Across 4 Languages, Pluggable Persona/EUDI Identity Evidence Bridge & CIS-4 ZKP Playground',
    summary:
      'v3.6.0 delivers 1-line fail-closed Concordium on-chain account verification across TypeScript, Go, Rust, and Python while keeping core bridges minimal/zero-dependency, introduces the abstracted Concordium Identity Evidence Bridge (EUDI PID, Google/Apple mDL, and Persona KYC emitting both permissionless CIS-4 Web3 ID / age & country ZKP proof requests and native identity-provider-service handoff JWTs), ships a live public GHCR container with a 1-command Concordium Local Stack overlay, adds on-chain CIS-4 status verification, and launches the interactive /try/#identity WebCrypto playground.',
    whyItMatters:
      'Making Concordium the cryptographic root of trust shouldn’t require hand-writing gRPC clients in Go, Rust, or Python — and bridging external wallets or KYC providers like Persona shouldn’t wait on upstream consensus changes. v3.6.0 lets developers verify approvals directly against on-chain Concordium accounts in one line across all four SDKs, run permissionless CIS-4 age/country ZKPs live today, and test full Native Concordium IdP handoff locally via a public zero-dependency container.',
    highlights: [
      {
        title: '1-Line Concordium On-Chain Account Verifiers Across TS, Go, Rust & Python',
        body: 'Added createConcordiumOnChainAccountResolver() in TypeScript, the optional Go sub-module sdks/go/agentosbridge-concordium (concordium-go-sdk v0.4.0 with 0 govulncheck CVEs), the optional Rust companion crate sdks/rust/agent-os-protocol-concordium (concordium-rust-sdk = "10"), and Python agent_os_bridge.concordium (pure-Python Base58Check + minimal protobuf wire codec + optional [concordium] grpcio extra) while preserving zero-dependency core Go and Python bridges.',
      },
      {
        title: 'Pluggable Concordium Identity Evidence Bridge (EUDI PID, mDL & Persona KYC)',
        body: 'Shipped IdentityEvidenceBridge in @agent-os-protocol/concordium-commerce supporting EUDI PID (RFC 9901 SD-JWT VC + KB-JWT), Google/Apple Wallet mDL, and Persona KYC (constant-time HMAC-SHA256 Persona-Signature verification). Emits both Stage 1 permissionless CIS-4 Web3 ID credentials + Concordium Web3IdProofRequest age/country ZKP payloads and Stage 2 single-use Ed25519 handoff JWTs (ccd-ext-id-handoff+jwt) compatible with Concordium identity-provider-service.',
      },
      {
        title: 'On-Chain CIS-4 Credential Status Verification & Public GHCR Local Stack Container',
        body: 'Added checkCis4CredentialStatusOnChain() querying CIS4Contract.credentialStatus (Active / Revoked / Expired) directly via Concordium gRPC v2, published the zero-dependency public container ghcr.io/ronnikc/agent-os-concordium-identity-bridge:latest with a 1-command docker-compose.external-wallet.yml overlay for Concordium/concordium-local-stack, and added an interactive /try/#identity WebCrypto playground tab.',
      },
      {
        title: 'Deprecated Unpinned Low-Level Receipt Verifiers in Go & Rust',
        body: 'Marked low-level unpinned VerifyDecisionReceiptEd25519 (Go) and verify_decision_receipt_ed25519 (Rust) helpers as explicitly deprecated so integrators are guided directly to pinned or Concordium-anchored LocalGovernanceBridge gates.',
      },
    ],
    verifyCmd: 'npm run verify-identity-bridge && npm run verify-governance-bridge && npm run verify-polyglot-conformance',
    tags: ['v3.6.0', 'Concordium Root of Trust', 'CIS-4 ZKP', 'Persona KYC', 'EUDI Wallet', 'GHCR Container', 'Polyglot SDKs'],
  },
  {
    version: '3.5.2',
    slug: 'v3.5.2',
    date: '2026-12-11',
    phase: 'Security & Trust Anchors',
    category: 'governance',
    badge: 'Security Patch',
    headline: 'Agent OS Protocol v3.5.2: Fail-Closed Signer Pinning by Default (NO_TRUSTED_SIGNERS_CONFIGURED) & On-Chain Concordium Root-of-Trust Across All 4 SDKs',
    summary:
      'v3.5.2 closes the opt-in key-pinning footgun across TypeScript, Go, Rust, and Python governance bridges: every enforcement gate now fails closed with NO_TRUSTED_SIGNERS_CONFIGURED unless explicit trusted public keys or an on-chain Concordium account trust anchor (trustedConcordiumAccounts + Concordium verifier) are configured, and publishes Go module tag sdks/go/agentosbridge/v1.1.0 cleanly on proxy.golang.org.',
    whyItMatters:
      'An opt-in trust list still allows a self-signed receipt to pass if an integrator forgets to configure trusted keys. Making trust-anchor verification fail closed by default — while making Concordium on-chain account verification a first-class root of trust across all four SDKs — removes the configuration footgun and lets the chain itself serve as the root of trust instead of static PEM files.',
    highlights: [
      {
        title: 'Fail-Closed by Default: NO_TRUSTED_SIGNERS_CONFIGURED Across All 4 Languages',
        body: 'Updated TypeScript AgentOsGovernanceBridge.requireApproval(), Go LocalGovernanceBridge.GuardMutatingTool() and VerifyDecisionReceiptEd25519WithTrustedKeys(), Rust LocalGovernanceBridge::guard_mutating_tool() and verify_decision_receipt_ed25519_with_trusted_keys(), and Python LocalGovernanceBridge.wrap_governed_callable() to reject unanchored receipts with NO_TRUSTED_SIGNERS_CONFIGURED unless trusted keys, a Concordium on-chain verifier, or an explicit testing opt-out (allowUntrustedSelfSigned) is configured.',
      },
      {
        title: 'Concordium On-Chain Account Root of Trust in Every Governance Bridge',
        body: 'Wired first-class trustedConcordiumAccounts allowlists and on-chain account verification hooks (verifyDecisionReceiptConcordium in TypeScript, ConcordiumVerifier in Go, guard_mutating_tool_with_concordium_verifier in Rust, and concordium_verifier in Python) so signer.scheme === "concordium-account" receipts verify directly against the approver’s Concordium account credentials on chain.',
      },
      {
        title: 'Live Go Module Proxy Resolution (sdks/go/agentosbridge/v1.1.0)',
        body: 'Published the Open Protocol v1.1-aligned Go sub-module tag sdks/go/agentosbridge/v1.1.0 alongside v3.5.2 so Go developers can run go get github.com/ronnikc/agent-os-protocol/sdks/go/agentosbridge@v1.1.0 directly via proxy.golang.org.',
      },
    ],
    verifyCmd: 'npm run verify-governance-bridge && npm run verify-phase17-e2e && npm run verify-polyglot-conformance',
    tags: ['v3.5.2', 'Fail-Closed Trust', 'Concordium Root of Trust', 'Go SDK', 'Rust SDK', 'Python SDK'],
  },
  {
    version: '3.5.1',
    slug: 'v3.5.1',
    date: '2026-12-11',
    phase: 'Security & Maintenance',
    category: 'governance',
    badge: 'Security Patch',
    headline: 'Agent OS Protocol v3.5.1: Full-Stack Security Hardening, Polyglot Root-of-Trust Pinning & 4-Ecosystem CI Dependency Audits',
    summary:
      'v3.5.1 ships targeted security hardening across the local Panel, MCP Governance Proxy, Discord relay, Google Drive picker, doctor --fix CLI, and all four language SDKs (TypeScript, Python, Go, Rust), resolves all npm and RustSec advisories (including RUSTSEC-2026-0620 via ed25519-dalek v3 and Express 5.3.0 qs CVE fixes), and adds automated CI dependency auditing across npm, Cargo, Go, and Python.',
    whyItMatters:
      'Running an adversarial review against our own v3.5.0 stack surfaced subtle edge cases — from global non-desktop Panel CSRF coverage and Go SDK DecisionReceipt decision/NaN checks to RustSec curve25519-dalek 4.1.3 (RUSTSEC-2026-0620). v3.5.1 closes every verified finding with regression tests and locks automated 4-ecosystem dependency auditing permanently into CI so regressions cannot ship.',
    highlights: [
      {
        title: 'Global Local Panel CSRF Protection & Hardened Localhost Surfaces',
        body: 'Enforced isAllowedLocalMutation() globally across all 75+ state-changing Panel routes in non-desktop mode (including background agent routes) and added /metrics to DESKTOP_MODE session auth. Hardened McpGovernanceProxy with loopback Host, Origin/Sec-Fetch-Site, and Content-Type: application/json checks, and switched agent-os doctor --fix to lstatSync + realpathSync containment to refuse symlinks.',
      },
      {
        title: '4-Language Cryptographic SDK Hardening (TS, Go, Rust, Python)',
        body: 'Enforced receipt.Payload.Decision == "approved" (DECISION_DENIED) and finite non-NaN spend checks in Go LocalGovernanceBridge, added trustedRootPublicKeys / resolvePublicKey pinning in TypeScript verifyDelegationChain() plus TrustedPublicKeys pinning in Go and Rust receipt verifiers, replaced prefix-only timestamp parsing in Rust and Python with strict RFC 3339 calendar validation (eliminating UTF-8 slice panics and invalid-date bypasses), and wired v1.1 workload_identity + fail-closed pq_cosignature checks into Python ES256 verification.',
      },
      {
        title: 'Discord Ed25519 Webhook Verification, Drive Validation & SSRF Hygiene',
        body: 'Added Discord Interactions Ed25519 signature + 300s timestamp verification (verifyDiscordSignature) on /api/v1/discord/interactions (failing closed with 503 when unconfigured and 401 on invalid signatures), validated Google Drive fileId syntax with a 25 MiB cap and timeout, and added SSRF + timeout guards to RegistrySponsorClient.',
      },
      {
        title: 'Zero Dependency Advisories & Automated 4-Ecosystem CI Security Audits',
        body: 'Added .github/workflows/security-audit.yml (running on every PR, main push, and weekly Monday sweep) and .github/dependabot.yml covering npm audit, RustSec cargo audit (upgrading ed25519-dalek to v3 / curve25519-dalek >= 5.1.0 for RUSTSEC-2026-0620, base64 0.23, sha2 0.11), Go govulncheck, and Python zero-dependency regression checks — alongside Express 5.3.0, @concordium/web-sdk 12.1.0, @x402/* 2.33.0, wired fail-on enforcement in actions/agent-os-gate, and least-privilege workflow permissions.',
      },
    ],
    verifyCmd: 'npm audit --omit=dev && npm run verify-local-sandbox-security && npm run verify-delegation-chains && npm run verify-polyglot-conformance',
    tags: ['v3.5.1', 'Security Patch', 'RustSec', 'Dependency Audits', 'Polyglot SDKs', 'CSRF Hardening'],
  },
  {
    version: '3.5.0',
    slug: 'v3.5.0',
    date: '2026-12-11',
    phase: 'Phase 25',
    category: 'milestones',
    badge: 'Phase 25',
    headline: 'Agent OS Protocol v3.5.0: Policy Impact Simulation, Dynamic 100-Agent Team Composer, Native CI/CD SARIF & 4-Language v1.1 Parity (npm, PyPI, crates.io & Go)',
    summary:
      'v3.5.0 turns the 100×100 Century Roster and Open Protocol v1.1 into an end-to-end production governance stack: an offline Policy-as-Code Impact Simulator & Risk-Tiered Approval Router (agent-os policy simulate|route), a Dynamic Team Composer assembling 2–6 specialist Maker-Checker DAGs in under 3 ms p95 (agent-os compose), native OASIS SARIF 2.1.0 & JUnit XML across 4 audit CLIs plus a composite GitHub Action and dry-run-first agent-os connect IDE wiring, full 4-language Open Protocol v1.1 + DelegationChain parity with live crates.io (agent-os-protocol-bridge) and Go module publishing, safe agent-os doctor --fix & digest-preserving memory compaction, and interactive 3-tab zero-wallet /try/ Playground v2.',
    whyItMatters:
      'Teams adopting autonomous multi-agent workflows need to know what a stricter policy will block before deploying it, assemble specialist squads without hand-wiring 100 agent slugs, see security findings inline on GitHub PR diffs, and verify Open Protocol v1.1 receipts and delegation chains in any language. v3.5.0 closes all four gaps deterministically offline — while keeping human DecisionReceipts non-bypassable, core Concordium escrow zero-contract (pll-ready-no-custom-contract), and all four language ecosystems (TypeScript, Python, Go, Rust) byte-identically verified.',
    highlights: [
      {
        title: 'Offline Policy-as-Code Impact Simulator & Risk-Tiered Approval Router',
        body: 'Added agent-os policy simulate|route and Panel POST /api/ops/policy/simulate to replay historical execution traces and adversarial attack fixtures against draft policies before rollout. Emits canonical simulationSha256 reports with newlyBlocked, newlyAllowed, spend deltas, and fail-closed guards blocking any security regression (POLICY_SIMULATION_WEAKENS_SECURITY) or human-receipt bypass attempt (POLICY_CANNOT_BYPASS_HUMAN_RECEIPT), alongside declarative M-of-N/Passkey approval routing (APPROVAL_ROUTE_UNMATCHED).',
      },
      {
        title: 'Dynamic Team Composer & Governed DAG Orchestrator (< 3 ms p95)',
        body: 'Added composeTeamPlan() and agent-os compose "<goal>" (plus a live Compose Team modal in the Panel Agents tab) to decompose multi-domain goals across all 100 specialists, select 2–6 non-overlapping builders, automatically pair high/critical goals with an independent auditing Maker-Checker reviewer (COMPOSER_MISSING_REVIEWER), slice attenuated DelegationChain scopes and USD/microCCD budgets (COMPOSER_BUDGET_OVERFLOW), and verify DAG acyclicity via Kahn topological sort (COMPOSER_DAG_CYCLE_DETECTED).',
      },
      {
        title: 'Native OASIS SARIF 2.1.0, Reusable GitHub Action & Zero-Config IDE Connect',
        body: 'Wired --format sarif|junit|json across agent-os audit code, agent-os concordium contract audit, agent-os audit attacks, and agent-os roster audit with POSIX URIs and automatic secret redaction. Shipped the drop-in composite GitHub Action (actions/agent-os-gate/action.yml) for GitHub Code Scanning PR annotations and dry-run-first agent-os connect <claude|codex|cursor|vscode|mcp> with timestamped backups, lossless --restore, and fail-closed CONNECT_SECRET_EXPOSURE_BLOCKED.',
      },
      {
        title: 'Full 4-Language Open Protocol v1.1 + DelegationChain Parity (npm, PyPI, crates.io & Go)',
        body: 'Upgraded Go (sdks/go/agentosbridge), Rust (agent-os-protocol-bridge), and Python (agent-os-bridge) to 100% parity with TypeScript across all 6 spec/v1.1/ golden vectors (VoP CLOSE_MATCH, oauth-wag+jwt workload identity, fail-closed Hybrid PQ PQ_VERIFIER_UNAVAILABLE) and hierarchical DelegationChain attenuation, depth caps, and cascading revocation — with live crates.io publishing for agent-os-protocol-bridge and Go sub-module tag support (sdks/go/agentosbridge/v3.5.0).',
      },
      {
        title: 'Safe Self-Healing Ops, Digest-Preserving Memory Compaction & /try/ Playground v2',
        body: 'Added dry-run-first agent-os doctor --fix (hard-blocking mutations to vaults, .env, mandates, receipts, or audit bundles via DOCTOR_FIX_FORBIDDEN_TARGET), digest-preserving agent-os memory compact archiving aged traces to gzipped JSONL without breaking SHA-256 chains (COMPACT_CHAIN_BREAK_PREVENTED), a Panel System Health strip, and a 3-tab zero-wallet /try/ Playground v2 featuring pure-browser 100-Agent Team Composition, Concordium CCD-SC-001..008 auditing, and Policy Impact Simulation.',
      },
    ],
    verifyCmd: 'npm run verify-phase25-e2e && npm run verify-policy-simulator && npm run verify-team-composer && npm run verify-sarif-and-connect && npm run verify-polyglot-conformance && npm run verify-self-healing-ops',
    tags: ['v3.5.0', 'Policy Simulator', 'Team Composer', 'SARIF 2.1.0', 'crates.io', 'Open Protocol v1.1', 'Self-Healing Ops'],
  },
  {
    version: '3.4.0',
    slug: 'v3.4.0',
    date: '2026-12-10',
    phase: 'Phase 24',
    category: 'milestones',
    badge: 'Phase 24',
    headline: 'Agent OS Protocol v3.4.0: The 100×100 Century Roster, Concordium Smart Contract Toolkit & SmartDispatch-100',
    summary:
      'v3.4.0 reaches Agent OS Protocol’s landmark 100 Specialist Agents × 100 Bundled v1.1.0 Skills / 16 Team Presets milestone — backed by a zero-Rust-prerequisite Concordium Smart Contract Developer Toolkit & 8-rule static security auditor (agent-os concordium contract init|audit|verify-abi), a deterministic Roster Quality Auditor (agent-os roster audit, 0.2063 max pairwise Jaccard overlap across 4,950 pairs), WeakMap-cached IDF SmartDispatch-100 routing (100% top-1/top-3 precision at < 2 ms p95), 100-agent Panel cohort search UX, and Fizzl’s finalized fizzl-fzdl-v1 record schema & live yes/no/unsure Jev verdicts.',
    whyItMatters:
      'Scaling an agent catalog to 100 specialists only creates value if every role is non-overlapping, backed by real deterministic tooling, and fast to route and navigate. v3.4.0 proves mathematical non-overlap across all 4,950 agent pairs, eliminates manual catalog drift via single-source-of-truth synchronization, gives Concordium builders offline smart-contract scaffolding, static auditing (CCD-SC-001..008), and byte-exact Serial ABI verification — while keeping Agent OS Core’s own escrow strictly zero-contract (pll-ready-no-custom-contract) awaiting Concordium PLL.',
    highlights: [
      {
        title: 'Concordium Smart Contract Developer Toolkit & 8-Rule Static Security Auditor',
        body: 'Added agent-os concordium contract init|audit|verify-abi inside @agent-os-protocol/concordium-commerce: 3 zero-placeholder concordium-std = "10" Rust/WASM templates (cis2-token, cis4-credential, guarded-registry), an offline 8-rule static security auditor (CCD-SC-001..008: invoke_contract reentrancy, ctx.invoker vs ctx.sender, missing auth guards, unchecked math, unbounded StateMap NRG DoS, panic/unwrap, missing CIS-0 supports, hardcoded secrets CONTRACT_TOOLKIT_NO_CUSTODIAL_KEYS), byte-exact Serial binary ABI golden-vector checks, Skills #98–#99, and dedicated Concordium smart-contract engineer & auditor agents — preserving Agent OS Core’s zero-contract PLL escrow.',
      },
      {
        title: '100 Non-Overlapping Specialist Agents × 100 Bundled Skills × 16 Team Presets',
        body: 'Added 31 focused specialists across 5 cohorts (Concordium/Crypto, AI Harness/Protocols, Systems/Cloud-Native, Security/Red-Team/Compliance, Ecosystem/Standards/Solutions), Skill #100 (century-roster-orchestration-and-smart-dispatch), and 4 new Team Presets (concordium-smart-contracts, ai-harness-and-red-team, enterprise-governance-fleet, polyglot-protocol-sdks).',
      },
      {
        title: 'Deterministic Roster Quality Auditor (agent-os roster audit) & Zero-Drift Sync',
        body: 'auditAgentRoster() enforces required metadata, zero dangling skill links (ROSTER_DANGLING_SKILL_REF), zero orphan skills (ROSTER_ORPHAN_SKILL), valid preset slugs, and a pairwise Jaccard overlap ceiling <= 0.55 (max observed 0.2063 across all 4,950 pairs). scripts/sync-roster-catalog.mjs keeps Panel agents-list.json, Markdown catalogs, and the website 100×100 showcase byte-identically synchronized across Linux and Windows.',
      },
      {
        title: 'SmartDispatch-100 Benchmark (100% Precision, < 2 ms p95) & 100-Agent Panel UX',
        body: 'WeakMap-cached IDF specialist routing (routeTaskAcrossRoster) achieves 100.0% (100/100) top-1 and 100.0% (100/100) top-3 precision at 0.462 ms p50 / 1.220 ms p95 latency. The Panel Agents tab adds live cohort filter pills (Engineering, Auditing, Platform, Growth) and keyword/skill search, while Control Plane adds workspace-jailed POST /api/ops/concordium-contract/audit (PATH_TRAVERSAL_BLOCKED) and GET /api/ops/roster/audit.',
      },
      {
        title: 'Finalized Fizzl fizzl-fzdl-v1 Record Schema & Live TypeSafe Jev Verdicts',
        body: 'Updated @agent-os-protocol/concordium-commerce to match Fizzl’s finalized live /delivery/:tx schema: resource_sha256 (UTF-8 hex sha256(salt + ":" + url) when buyer supplies salt, skipped when omitted), fail-closed record.tx === requestedTx check (DELIVERY_TX_MISMATCH), locked updated test vector (leaf 5103903c…, root d4c8a290…), live TypeSafe Jev delivered/v1 verdicts ("yes" | "no" | "unsure" + null), and fail-closed rejection on preliminary paid-reply jev: "pending".',
      },
    ],
    verifyCmd: 'npm run verify-phase24-e2e && npm run verify-concordium-contract-toolkit && npm run verify-roster-auditor && npm run verify-smart-dispatch-100',
    tags: ['v3.4.0', '100x100 Century Roster', 'Concordium Smart Contracts', 'SmartDispatch-100', 'Roster Audit', 'fizzl-fzdl-v1'],
  },
  {
    version: '3.3.0',
    slug: 'v3.3.0',
    date: '2026-12-10',
    phase: 'Phase 23',
    category: 'milestones',
    badge: 'Phase 23',
    headline: 'Agent OS Protocol v3.3.0: IETF/MCP Workload Authorization Grants (WAG), Multi-Pass Security Code Audit Harness, Empirical Recall Benchmark, Open Protocol v1.1 & Fizzl fizzl-fzdl-v1 Delivery Proofs',
    summary:
      'v3.3.0 brings keyless workload identity via IETF/MCP Workload Authorization Grants (oauth-wag+jwt) while preserving human-signed DecisionReceipts as non-replaceable (WAG_CANNOT_REPLACE_HUMAN_RECEIPT), ships a deterministic 6-stage multi-pass security code audit harness (agent-os audit code) backed by a 9-fixture empirical recall benchmark (100% recall, 0 false positives) and invariant-preserving patch verifier, publishes additive Open Protocol v1.1 conformance vectors, and adds Fizzl fizzl-fzdl-v1 binary Merkle + TypeSafe Jev delivery-proof escrow verification.',
    whyItMatters:
      'Autonomous agents increasingly connect to remote MCP servers and modify security-sensitive codebases. Static long-lived API tokens create lateral-movement risk, while single-pass LLM security reviews hallucinate citations and miss cross-file invariants. v3.3.0 replaces static MCP secrets with short-lived ES256/EdDSA Workload Authorization Grants that strictly cannot substitute for human approvals, grounds automated security reviews in disk-backed citation falsification and a locked recall benchmark, extends Open Protocol with additive v1.1 schemas (100% v1.0 compatible), and aligns zero-contract PLL-ready escrow verification with Fizzl fizzl-fzdl-v1 Merkle proofs and TypeSafe Jev verdicts.',
    highlights: [
      {
        title: 'IETF/MCP Workload Authorization Grants (oauth-wag+jwt) & Keyless MCP Client',
        body: 'Added zero-dependency node:crypto ES256/EdDSA WAG verifier, issuer (AgentOsWagIssuerService with public-only /.well-known/jwks.json and online key rotation), RFC 8414 + POST /oauth/token endpoint, WagKeylessMcpClient, ExecutionGovernancePipeline workload attribution, and agent-os doctor --wag — strictly enforcing WAG_CANNOT_REPLACE_HUMAN_RECEIPT so workload tokens never substitute for human-signed DecisionReceipts.',
      },
      {
        title: 'Deterministic 6-Stage Multi-Pass Security Code Audit Harness (agent-os audit code)',
        body: 'Ships a budget-capped (--max-budget-usd) 6-stage code audit pipeline: Planner, 8-bug-class router, 2-pass present-pattern + missing-invariants review, cross-unit stitcher, disk-backed citation falsifier rejecting hallucinations (UNVERIFIED_EVIDENCE_REJECTED) while preserving honest unclear verdicts, and SHA-256 report verified offline in apps/auditor-portal/ (CODE_AUDIT_SHA256_MISMATCH) alongside root THREAT_MODEL.md.',
      },
      {
        title: 'Empirical Security Recall Benchmark & Invariant-Preserving Patch Verifier',
        body: 'agent-os eval security-recall runs a locked 9-fixture planted-vulnerability + clean-control corpus (100% recall, 0 false positives, fail-closed SECURITY_RECALL_REGRESSION_BLOCKED). verifyInvariantPreservingPatch() enforces red-to-green sandbox verification, blocks gate-weakening diffs (PATCH_WEAKENS_SECURITY_GATE), and requires an explicit human DecisionReceipt before promotion.',
      },
      {
        title: 'Additive Open Protocol v1.1 Schemas & Live Panel Control Plane Cards',
        body: 'Published 3 additive Draft 2020-12 JSON schemas and 6 golden vectors under spec/v1.1/ (workload-identity-v1.1, pq-cosignature-v1.1, vop-close-match-v1.1) verified byte-for-byte across TypeScript and Python while remaining 100% backward compatible with v1.0, plus live Panel /api/ops/{wag-identities,code-audit/latest,payonce/vop,payonce/prepare-update} cards.',
      },
      {
        title: 'Fizzl fizzl-fzdl-v1 Binary Merkle Profile & TypeSafe Jev Escrow Gate',
        body: 'Added FIZZL_DELIVERY_PROFILE (fizzl-fzdl-v1) matching Fizzl Trust Index binary Merkle rules (0x00 leaf prefix, 0x01 raw 32-byte node prefix, odd node promotion unchanged, Concordium mainnet FZDL daily anchor memo parsing), /transactions.json delivery field + GET /delivery/:tx decoding, and fail-closed TypeSafe Jev verdict escrow gating (DELIVERY_JEV_NOT_DELIVERED / DELIVERY_JEV_UNCLEAR) — verified byte-for-byte against Fizzl test vectors ahead of Fizzl live rollout.',
      },
      {
        title: 'Phase 23 E2E Gate, 97th Bundled Skill & 6 Upgraded Specialist Agents',
        body: 'Wired all 5 Phase 23 verification gates + verify-phase23-e2e (5/5) into npm run verify-all, shipped the 97th bundled v1.1.0 skill (workload-authz-grant-and-deterministic-security-audit), upgraded 6 specialist agents (security, code-review, backend, infrastructure, commerce-payments, test), and published docs/workload-identity-and-security-audit.md.',
      },
    ],
    verifyCmd: 'npm run verify-phase23-e2e && npm run verify-payee-vop-and-delivery && npm run verify-polyglot-conformance',
    tags: ['v3.3.0', 'WAG oauth-wag+jwt', 'Security Audit Harness', 'Security Recall Eval', 'Open Protocol v1.1', 'fizzl-fzdl-v1'],
  },
  {
    version: '3.2.0',
    slug: 'v3.2.0',
    date: '2026-12-10',
    phase: 'Phase 22',
    category: 'milestones',
    badge: 'Phase 22',
    headline: 'Agent OS Protocol v3.2.0: Unhobbled Adaptive Harnesses, EU VoP Commerce, 42-Attack Adversarial Scoreboard, Hybrid Post-Quantum Receipts & Zero-Wallet /try Tour',
    summary:
      'v3.2.0 strips away obsolete LLM scaffolding overhead on frontier models via a model-capability-aware Adaptive Harness and automated Ablation Lab, adds EU Reg 2024/886 Verification of Payee (VoP), durable Pay-Once idempotency, and Proof-of-Delivery Merkle verification for PLL-ready escrow, introduces a 42-attack continuous red-team scoreboard (0/1,000 false greens), ships optional Hybrid Post-Quantum ML-DSA-65 / SLH-DSA co-signed receipts, and launches a 60-second zero-wallet WebCrypto /try/ tour and /llms.txt.',
    whyItMatters:
      'As frontier models grow stronger, heavyweight prompt wrappers and per-step reviewer loops add latency and token cost without improving outcomes — yet cryptographic governance boundaries, payee verification, and long-term audit integrity become more critical than ever. v3.2.0 separates removable scaffolding from immutable governance gates (removable: false), proves every trust boundary continuously against 42 concrete adversarial attacks plus 1,000 impostor trials, future-proofs compliance archives with optional NIST FIPS-204/205 co-signatures, and lets anyone test real WebCrypto signing at /try/ in 60 seconds with zero wallet install.',
    highlights: [
      {
        title: 'Unhobbled Model-Capability-Aware Adaptive Harness, Gemini 4 (Neon/Carbon/Hydrogen) & Bloat Auditor',
        body: 'classifyModelCapabilityTier() and resolveAdaptiveExecutionPolicy() run frontier cloud models (including Gemini 4 Neon & Carbon) lean (minimal-shell + frontierLean diary mode) while retaining structured scaffolding for 7B–14B local models. GeminiCompatibleProvider now round-trips Gemini 4 thoughtSignature on multi-turn tool calls, forwards thinkingConfig.thinkingLevel (low/medium/high/xhigh), tracks cached input tokens & accurate Gemini 4 FinOps pricing, and exposes Gemini 4 Neon/Carbon/Hydrogen in the Panel. agent-os harness audit classifies rules, skills, and hooks into Keep (removable: false on immutable governance gates), Retune, and Ablate Candidates.',
      },
      {
        title: 'Automated Harness Ablation Lab (agent-os eval ablate)',
        body: 'runHarnessAblationSuite() replays locked .agent-os-eval.json fixtures with vs. without scaffolding toggles, outputting exact pass-rate, token-cost, and latency deltas with deterministic ablationReportSha256 while failing closed on governance gate toggles (GOVERNANCE_ABLATION_FORBIDDEN) or accuracy regressions (EVAL_REGRESSION_BLOCKED).',
      },
      {
        title: 'EU Reg 2024/886 Verification of Payee (VoP), Live PayOnce VoP + payable_registry_v3 Interop & x402 Doctor Checks',
        body: 'Added evaluatePayeeVerificationGate (MATCH, CLOSE_MATCH -> APPROVAL_REQUIRED, NO_MATCH/UNVERIFIED -> PAYEE_VERIFICATION_FAILED), durable PayOnceIdempotencyLedger (PAYABLE_ALREADY_PAID), live SSRF-guarded PayOnce read-only VoP preflight (probePayOnceVop / createPayOnceVopProvider enforcing payable === true fail-closed) plus optional non-custodial wallet-signed builders & byte-exact binary encoders for PayOnce deployed payable_registry_v3 Payee Book contracts (<10115,0> Mainnet, <13172,0> Testnet) and Testnet sponsored relay helpers (agent-os doctor --x402 --payonce-book|--payonce-vop|--payonce-prepare-ack|--payonce-prepare-pay), live x402-doctor.fizzl.eu badge & seller verifiers (probeX402DoctorBadge / probeX402DoctorSeller + --fizzl-badge|--fizzl-seller), and SHA-256 + binary Merkle Proof-of-Delivery verification driving zero-contract PLL-ready escrow.',
      },
      {
        title: '42-Attack Adversarial Catalogue & Verifiable Scoreboard (0 / 1,000 False Greens)',
        body: 'agent-os audit attacks executes 42 real fail-closed attacks across 7 security domains (31 distinct refusal codes) plus 1,000 impostor/fuzz trials asserting falseGreenCount === 0, emitting a canonical SHA-256 agent-os-attack-scoreboard/v1 JSON verifiable offline in apps/auditor-portal/ and exposed on loopback GET /api/ops/attack-scoreboard.',
      },
      {
        title: 'Optional Hybrid Post-Quantum Co-Signed Receipts (ML-DSA-65 FIPS-204 / SLH-DSA FIPS-205)',
        body: 'Published spec/v1/pq-hybrid-extension.md, packages/protocol-core/src/pq-receipts.ts (with zero-dependency native Node/OpenSSL FIPS-204 ML-DSA-65 support verified live with 3,309-byte signatures plus pluggable FIPS-204/205 providers), the 6th signed pq-receipts capability pack, and Auditor Portal digest-binding badges while keeping classical-only receipts 100% backward compatible.',
      },
      {
        title: 'Zero-Wallet Live WebCrypto Tour (/try/), /llms.txt & 96th Bundled Skill',
        body: 'Launched https://agent-os-protocol.com/try/ (100% client-side W3C WebCrypto Ed25519 signing, +1c tamper detection, VoP checks, and downloadable .agent-os-audit.json with zero external CDNs), structured /llms.txt for AI agents, integrated verify-phase22-e2e (6/6), and the 96th bundled v1.1.0 skill.',
      },
    ],
    verifyCmd: 'npm run verify-phase22-e2e && npm run verify-attack-catalogue && npm run verify-pq-receipts',
    tags: ['v3.2.0', 'Unhobbled Harness', 'EU VoP', '42-Attack Scoreboard', 'Hybrid PQ ML-DSA-65', 'Zero-Wallet /try'],
  },
  {
    version: '3.1.0',
    slug: 'v3.1.0',
    date: '2026-12-09',
    phase: 'Phase 21',
    category: 'milestones',
    badge: 'Phase 21',
    headline: 'Agent OS Protocol v3.1.0: Zero-Token Reactive Behavior Trees, Fixture-Tested Skill Compilation, Native ACP, Cooperative Yield & 4-Language Offline Ed25519 Verification',
    summary:
      'v3.1.0 introduces a four-tier automatic-control runtime cutting recurring LLM calls by 85% at sub-millisecond latency, fixture-tested Skill Compilation with Test-Before-Admit, native ACP editor & headless CLI/RPC integration, <100 ms cooperative human yield & live mid-turn steering, signed on-demand capability packs, a loopback Local Model Service Manager, and real offline RFC 8032 Ed25519 verification across Python and Rust.',
    whyItMatters:
      'Most agentic workflows burn frontier tokens on routine, deterministic events while struggling to coexist smoothly with humans sharing the same workspace or browser. v3.1.0 keeps every recurring reflex inside the cryptographic governance spine at 0 LLM tokens, prevents unsafe skill drift via mandatory fixture replay and signed human promotion, brings Agent OS directly into ACP-compatible editors, and delivers full four-language offline Ed25519 signature verification across TypeScript, Python, Go, and Rust.',
    highlights: [
      {
        title: 'Zero-Token Reactive Behavior Tree Engine (0.09 ms p95, 85% LLM Reduction)',
        body: 'ReactiveBehaviorEngine evaluates Git-backed priority behavior trees strictly inside ExecutionGovernancePipeline at 0 LLM tokens, escalating only novel events to models while logging savedLlmCalls and estimatedReactiveSavingsUsd in UnifiedFinOpsCostLedger.',
      },
      {
        title: 'Fixture-Tested Skill Compilation & Locked Self-Improvement Eval Loop',
        body: 'compileSkillCandidateFromTraces() distills recurring traces into bounded candidates paired with positive and regression fixtures; evaluateSkillAdmission() enforces fail-closed static safety lint (SKILL_SAFETY_LINT_FAILED), 100% sandbox fixture pass, human + Ed25519 receipt promotion, and regression blocking (EVAL_REGRESSION_BLOCKED).',
      },
      {
        title: 'Native ACP Editor Server/Client & Headless CLI / JSONL RPC',
        body: 'Added AcpGovernanceServer (agent-os acp, JSON-RPC 2.0 2025-03-01, fail-closed -32001 APPROVAL_REQUIRED with canonical termsDigest), DelegationChain-bounded AcpClientRuntimeAdapter with env scrubbing and InboundPromptFirewall, and developer-first agent-os run, agent-os run rpc, and agent-os replay.',
      },
      {
        title: '<100 ms Cooperative Human Input Yield, Live Mid-Turn Steering & Worker Boundaries',
        body: 'TaskRunCoordinator yields in under 100 ms (HUMAN_INPUT_YIELD) on human pointer/keyboard/file-claim/focus signals with LIFO mutation rollback and checkpoints, enforces one-way scope narrowing (STEERING_SCOPE_WIDENING_FORBIDDEN) hash-chained into .agent-os-audit.json, and isolates controllers from workspace/browser/desktop-surface workers via EnvironmentWorkerBoundary.',
      },
      {
        title: 'Signed Capability Packs, Local Model Service Manager & 4-Language Offline Ed25519',
        body: 'Shipped agent-os install|list|remove (signed agent-os-package/v1 packs), loopback-guarded LocalModelServiceManager (agent-os models status|up|down|health with VRAM ceilings), live Panel /api/ops/* Control Plane cards, pure-stdlib Python (ed25519.py) & Rust (ed25519-dalek) offline Ed25519 signature verification, @agent-os-protocol/conformance release packaging, and the 95th bundled skill.',
      },
      {
        title: 'Open Protocol v1.0 Facilitator Interop (Native reasonCode & DecisionReceipt /prepare Extension)',
        body: 'Clarified spec/v1/canonical-json-and-digests.md §4–§5 to match the golden vectors (agent-os-decision-terms-v1: prefix and structured-terms vs request-summary modes), added fail-closed FacilitatorRouter handling for Open Protocol v1.0 refusal reasonCodes (MANDATE_REVOKED, SPEND_CAP_EXCEEDED, APPROVAL_REQUIRED, TERMS_DIGEST_MISMATCH, INVALID_DECISION_RECEIPT), and shipped buildX402DecisionReceiptTerms() + buildFacilitatorDecisionReceiptExtension() for extensions["agent-os-decision-receipt"].',
      },
    ],
    verifyCmd: 'npm run verify-phase21-e2e && npm run verify-phase-21-benchmark',
    tags: ['v3.1.0', 'Zero-Token Reactive', 'Skill Compiler', 'Native ACP', 'Human Yield', 'Ed25519 Python/Rust'],
  },
  {
    version: '3.0.0',
    slug: 'v3.0.0',
    date: '2026-12-09',
    phase: 'Phase 20',
    category: 'milestones',
    badge: 'Major Milestone',
    headline: 'Agent OS Protocol v3.0.0: Open Protocol v1.0 Conformance, Delegation Chains, Enterprise Fleet Kit & Polyglot Go/Rust Bridges',
    summary:
      'v3.0.0 elevates Agent OS Protocol into an independently verifiable industry standard with normative Open Protocol v1.0 RFC specs, hierarchical sub-agent delegation chains, rootless Docker/Helm enterprise fleet deployment, a zero-install WebCrypto Browser Auditor Portal, and polyglot Go & Rust bridges.',
    whyItMatters:
      'Enterprise security teams, external auditors, and multi-language engineering orgs need wire-level standards they can verify without trusting a single vendor runtime. v3.0.0 publishes the normative specification, 6 Draft 2020-12 JSON Schemas, 18 golden cryptographic vectors, and four-language governance SDKs (TypeScript, Python, Go, Rust) that agree byte-for-byte.',
    highlights: [
      {
        title: 'Open Protocol v1.0 Spec & Independent Conformance Suite',
        body: 'Published 4 normative RFC specs under spec/v1/, 6 Draft 2020-12 JSON Schemas, 18 positive & negative golden vectors, and standalone @agent-os-protocol/conformance emitting deterministic SHA-256 conformance reports.',
      },
      {
        title: 'Hierarchical Sub-Agent Delegation Chains & Cascading Revocation',
        body: 'Added cryptographic DelegationChain links enforcing strict subset attenuation across actions, origins, remaining spend caps, and TTLs (DELEGATION_ATTENUATION_VIOLATION), human-configured maxDelegationDepth caps, and instant cascading revocation (DELEGATION_CHAIN_REVOKED) with rootHumanDid attribution.',
      },
      {
        title: 'Enterprise Fleet Control Plane & Rootless Docker / Helm Kit',
        body: 'Shipped hardened multi-stage rootless (USER 10001:10001) Dockerfiles, Enterprise Compose (Lobby + Postgres 16 + Redis 7 + OTel), a restricted-PodSecurity Kubernetes Helm Chart, and Ed25519-signed OrgPolicyDistributor with FLEET_EMERGENCY_HALT while preserving non-custodial employee signing.',
      },
      {
        title: 'Zero-Install Browser Auditor Portal & Air-Gapped Enterprise Bundle',
        body: 'Built standalone apps/auditor-portal/ (connect-src none CSP, zero external CDNs, pure W3C WebCrypto verification + printable Executive Audit Report) alongside agent-os airgap bundle|verify with fail-closed SECRET_MATERIAL_FORBIDDEN scanning.',
      },
      {
        title: 'Polyglot Go 1.22+ & Rust 2021 Governance Bridges + 94th Skill',
        body: 'Added zero-dependency Go (sdks/go/agentosbridge) and minimal Rust (sdks/rust/agent-os-bridge) bridges passing dual-OS CI conformance alongside TypeScript and Python, plus the 94th bundled v1.1.0 skill.',
      },
    ],
    verifyCmd: 'npm run verify-protocol-conformance && npm run verify-phase20-e2e',
    tags: ['v3.0.0', 'Open Protocol v1.0', 'Delegation Chains', 'Enterprise Helm', 'Auditor Portal', 'Go & Rust'],
  },
  {
    version: '2.7.0',
    slug: 'v2.7.0',
    date: '2026-12-09',
    phase: 'Phase 19',
    category: 'governance',
    badge: 'Phase 19',
    headline: 'Agent OS Protocol v2.7.0: Time-Travel Trace Debugger, Zero-Knowledge E2EE Sync, Live Marketplace & Multi-Facilitator Routing',
    summary:
      'v2.7.0 introduces step-by-step execution trace debugging with 1-click Step-N Fork & Replay, a unified USD + Concordium CCD/PLT FinOps ledger, governed GitHub/Slack/Discord connectors, zero-knowledge AES-256-GCM multi-device sync, a live hosted did:ccd: signed Marketplace registry, and autonomous multi-facilitator failover.',
    whyItMatters:
      'Running multi-agent teams across multiple laptops and CI pipelines requires deep observability, encrypted preference portability, and resilient payment rails without weakening local-first privacy. v2.7.0 delivers full-lifecycle observability at sub-0.1 ms p95 governance overhead while keeping workspace source code and wallet keys strictly off sync servers.',
    highlights: [
      {
        title: 'Time-Travel Trace Debugger & Unified USD/CCD FinOps Cost Ledger',
        body: 'ExecutionTraceDebugger captures secret-scrubbed frames across ExecutionGovernancePipeline with 1-click Fork & Replay from Step N, paired with UnifiedFinOpsCostLedger exporting LLM USD and BigInt Concordium CCD/PLT totals with CSV formula-injection protection.',
      },
      {
        title: 'Governed GitHub / Slack / Discord Connectors & Zero-PII /metrics',
        body: 'Constant-time X-Hub-Signature-256 GitHub triage, interactive Slack/Discord approval cards failing closed (403 CRYPTOGRAPHIC_RECEIPT_REQUIRED) on unsigned clicks, and low-cardinality zero-PII OpenMetrics GET /metrics on Lobby and Panel.',
      },
      {
        title: 'Zero-Knowledge AES-256-GCM E2EE Multi-Device Sync',
        body: 'Client-side HKDF-SHA256 + AES-256-GCM sync restricted strictly to 4 metadata namespaces (living-memory, custom-skills, agent-presets, finops-policies), hard-blocking source code, vaults, keys, and PII (SYNC_SCOPE_FORBIDDEN) with ciphertext-only Lobby OCC storage.',
      },
      {
        title: 'Live Hosted Signed Marketplace Registry & FacilitatorRouter + PLL Transport',
        body: 'Live /api/v1/marketplace/* endpoints requiring verified Concordium did:ccd: publishers with offline-verified 1-click Panel install, plus ordered FacilitatorRouter failover (REQUIRES_RESIGN_FOR_FEE_PAYER) and zero-contract PllEscrowTransport.',
      },
    ],
    verifyCmd: 'npm run verify-phase19-e2e && npm run verify-phase-19-benchmark',
    tags: ['v2.7.0', 'Time-Travel Debugger', 'E2EE Sync', 'Live Marketplace', 'Prometheus', 'FacilitatorRouter'],
  },
  {
    version: '2.6.0',
    slug: 'v2.6.0',
    date: '2026-12-09',
    phase: 'Phase 18',
    category: 'milestones',
    badge: 'Phase 18',
    headline: 'Agent OS Protocol v2.6.0: Unified Execution Spine, Zero-Code MCP Proxy, Live npm/PyPI, CDP Browser Engine & SQLite WAL Lobby',
    summary:
      'v2.6.0 unifies every runtime surface onto the 6-stage ExecutionGovernancePipeline, launches live npm (@agent-os-protocol/*) and PyPI (agent-os-bridge) publishing, ships zero-code agent-os mcp-proxy with 3 starter kits, adds a zero-dependency Node 22 CDP headless browser engine, and upgrades hosted Lobbies to SQLite WAL.',
    whyItMatters:
      'Any team running Claude Desktop, Cursor, LangGraph, or Vercel AI SDK can now wrap existing MCP servers in cryptographic human approvals in 30 seconds — using standard npm install or pip install with zero custom glue code.',
    highlights: [
      {
        title: 'Zero-Code agent-os mcp-proxy & 3 Runnable Starter Kits',
        body: 'Wraps any stdio or Streamable-HTTP MCP 2024-11-05 server with default-deny mutating classification (-32001 APPROVAL_REQUIRED), InboundPromptFirewall output scrubbing, and runnable MCP Proxy, Vercel AI SDK, and LangGraph Python starters.',
      },
      {
        title: 'Unified 6-Stage ExecutionGovernancePipeline Spine',
        body: 'Single composable fail-closed governance spine (Mandate/Policy/OPA -> Prompt Firewall -> Single/M-of-N DecisionReceipt -> Confined Execution -> Independent Verifier -> Audit/SIEM) wired across all 5 runtime executors.',
      },
      {
        title: 'Zero-Dependency CDP Headless Browser & Password-Masked Screenshots',
        body: 'Native Node 22 WebSocket CdpBrowserTransport with pre-capture password/PII DOM masking, visual/DOM drift browser_assert verification, and first-class browser_inspect / browser_submit tools.',
      },
      {
        title: 'Live Panel SSE + Pair-Phone QR & SQLite WAL Hosted Lobby',
        body: 'Loopback GET /api/events real-time bus, 1-click Pair-Phone inline SVG QR modal, crash-safe SQLite WAL hosted Lobby default with lossless JSON migration, and unified agent-os doctor --full diagnostics.',
      },
    ],
    verifyCmd: 'npm run verify-mcp-proxy && npm run verify-phase18-e2e',
    tags: ['v2.6.0', 'MCP Proxy', 'Execution Spine', 'CDP Browser', 'npm & PyPI', 'SQLite WAL'],
  },
  {
    version: '2.5.1',
    slug: 'v2.5.1',
    date: '2026-12-09',
    phase: 'Packaging',
    category: 'governance',
    badge: 'Registry Release',
    headline: 'Agent OS Protocol v2.5.1: Official @agent-os-protocol/* npm Scope & PyPI OIDC Trusted Publishing',
    summary:
      'v2.5.1 transitions all 5 public standalone TypeScript SDKs onto the official @agent-os-protocol npm organization scope and introduces automated PyPI OIDC Trusted Publishing for agent-os-bridge.',
    whyItMatters:
      'Direct package-registry installation eliminates tarball friction for JavaScript, TypeScript, and Python developers while backing every published release with cryptographic OIDC provenance attestations and zero long-lived registry tokens.',
    highlights: [
      {
        title: 'Official @agent-os-protocol/* npm Scope',
        body: 'Published protocol-core, lobby-client, concordium-commerce, local-wallet, and governance-bridge under @agent-os-protocol/* with Sigstore OIDC provenance and re-runnable idempotent CI steps.',
      },
      {
        title: 'PyPI Trusted Publishing for agent-os-bridge',
        body: 'Added automated wheel + sdist build and PyPI OIDC Trusted Publishing in publish-sdk.yml so Python developers can run pip install agent-os-bridge directly.',
      },
    ],
    verifyCmd: 'npm run verify-sdk-packages',
    tags: ['v2.5.1', 'npm', 'PyPI', 'OIDC Provenance', 'SDKs'],
  },
  {
    version: '2.5.0',
    slug: 'v2.5.0',
    date: '2026-12-08',
    phase: 'Phase 17',
    category: 'governance',
    badge: 'Phase 17',
    headline: 'Agent OS Protocol v2.5.0: Universal Governance Bridge (TS + Python), Policy-Scoped Browser Sandbox & CycloneDX 1.5 SBOM',
    summary:
      'v2.5.0 introduces the 5th public SDK (governance-bridge) alongside a zero-dependency Python 3.10+ bridge, a policy-scoped agent browser sandbox, PLL-ready Concordium escrow commitment specs, Node 24 CI, CycloneDX 1.5 SBOMs, and the Age of Jarls autonomous agent integration.',
    whyItMatters:
      'External agent frameworks do not need to rewrite their orchestration loop to adopt cryptographic human approvals and offline audit trails. v2.5.0 makes Agent OS governance a drop-in layer for both TypeScript and Python stacks while hardening web automation and release supply-chain transparency.',
    highlights: [
      {
        title: 'Universal External Agent Governance Bridge (TypeScript + Python)',
        body: 'Shipped @agent-os-protocol/governance-bridge and zero-dependency Python 3.10+ agent-os-bridge for LangGraph, CrewAI, AutoGen, OpenAI Agents SDK, and Vercel AI SDK.',
      },
      {
        title: 'Policy-Scoped Browser Sandbox (@agent-os/browser-tools)',
        body: 'Enforces per-mandate allowedOrigins, SSRF/scheme blocking, DOM secret/PII scrubbing, InboundPromptFirewall defanging, mandatory human DecisionReceipt mutation gating (BROWSER_MUTATION_RECEIPT_REQUIRED), and browser-assert verdicts.',
      },
      {
        title: 'PLL-Ready Concordium Escrow Commitment Spec & Fizzl Hardening',
        body: 'Canonical CIS-2/PLT + CCD parameter encoders and 32-byte a0e5 on-chain commitments (zero custom smart contracts), plus HTTP-200 errorReason cap fallback and live Fizzl connectivity probes.',
      },
      {
        title: 'CycloneDX 1.5 SBOM, Chaos Resilience & Age of Jarls Integration',
        body: 'Upgraded CI to Node 24, attached deterministic CycloneDX 1.5 SBOMs to releases, added 5-scenario chaos resilience tests, and merged the Age of Jarls specialist role, 3 skills, and deployer app.',
      },
    ],
    verifyCmd: 'npm run verify-governance-bridge && npm run verify-phase17-e2e',
    tags: ['v2.5.0', 'Governance Bridge', 'Python SDK', 'Browser Sandbox', 'SBOM', 'Chaos Testing'],
  },
  {
    version: '2.4.0',
    slug: 'v2.4.0',
    date: '2026-12-08',
    phase: 'Phase 16',
    category: 'swarms',
    badge: 'Phase 16',
    headline: 'Agent OS Protocol v2.4.0: Live Kernel OS Sandbox, Pluggable x402 Facilitators, HA Postgres + SSO & Mobile Companion PWA',
    summary:
      'v2.4.0 brings real OS-level kernel confinement (including native Win32 Job Objects), proof-backed anti-Sybil Marketplace reputation, a pluggable x402 Facilitator Registry with opt-in Fizzl presets, HA Postgres + Enterprise OIDC/SAML SSO Lobbies, Trace-to-Eval replay, and a zero-install Mobile Companion PWA.',
    whyItMatters:
      'Scaling autonomous agent teams into production organizations demands kernel-enforced process isolation, multi-pod high availability, enterprise identity integration without custodial key compromises, and instant mobile co-signing.',
    highlights: [
      {
        title: 'Live Kernel OS Sandbox Execution & Egress Refusal Telemetry',
        body: 'Added spawnConfinedProcess() with real Win32 CreateJobObjectW Rust FFI, Linux bubblewrap, macOS Seatbelt, and structured SANDBOX_EGRESS_DENIED refusals recorded into .agent-os-audit.json.',
      },
      {
        title: 'Pluggable x402 Facilitator Registry & Proof-Backed Reputation',
        body: 'Keeps self-hosted default while supporting opt-in sponsored presets (including Fizzl Mainnet/Testnet), /transactions.json memo reconciliation, and anti-Sybil reputation computed strictly from verified buyer receipts.',
      },
      {
        title: 'HA PostgreSQL Lobby, Multi-Pod Pub/Sub & Enterprise OIDC/SAML SSO',
        body: 'Driver-agnostic PostgresStateCoordinator advisory-lock fencing, echo-free multi-pod Pub/Sub fanout, and IdP group-to-RBAC mapping enforcing 403 CRYPTOGRAPHIC_RECEIPT_REQUIRED so SSO alone never replaces human signing.',
      },
      {
        title: 'Mobile Companion PWA & Trace-to-Eval Replay Lab',
        body: 'Zero-install companion.html PWA with single-use 5-minute QR pairing and remote ES256/WalletConnect M-of-N co-signing, plus deterministic agent-os eval replay.',
      },
    ],
    verifyCmd: 'npm run verify-live-os-sandbox && npm run verify-phase16-e2e',
    tags: ['v2.4.0', 'Kernel Sandbox', 'x402 Facilitators', 'HA Postgres', 'SSO', 'Mobile PWA'],
  },
  {
    version: '2.3.0',
    slug: 'v2.3.0',
    date: '2026-12-08',
    phase: 'Phase 15',
    category: 'swarms',
    badge: 'Phase 15',
    headline: 'Agent OS Protocol v2.3.0: Federated Cross-Org A2A, Signed Marketplace, Verifier-Gated Escrow & EU AI Act Compliance Packs',
    summary:
      'v2.3.0 unlocks cross-organization agent-to-agent collaboration with signed CIS-8004 cards, a cryptographically signed agent-os-package/v1 Marketplace, verifier-gated escrow with M-of-N arbitration, EU AI Act / ISO 27001 / SOC 2 Compliance Evidence Packs, Policy-as-Code / OPA hooks, and rootless OS sandboxing.',
    whyItMatters:
      'Independent organizations should be able to delegate tasks to each other’s agents without sharing private lobbies or secrets. v2.3.0 pairs cross-org discovery with cryptographic package signing, automated verifier-gated settlement, and regulator-ready technical evidence exports.',
    highlights: [
      {
        title: 'Federated Cross-Org A2A Discovery & Verifiable Handoffs',
        body: 'SSRF-guarded HTTPS federation between isolated Lobbies using signed CIS-8004 did:ccd: Agent Cards, pre-task x402 + IEEE 7012 / ePD 5(3) negotiation, and zero-secret boundaries.',
      },
      {
        title: 'Signed Marketplace (agent-os-package/v1) & Verifier-Gated Escrow',
        body: 'Ed25519/ES256-signed skills, agents, verifiers, and blueprints with static safety scoring before install, paired with immutable verifierContractSha256 escrow auto-release and M-of-N arbitrator disputes.',
      },
      {
        title: 'EU AI Act / ISO 27001 / SOC 2 Compliance Packs & Redacted SIEM',
        body: 'agent-os compliance export|verify maps cryptographic receipts and verdicts to control frameworks with a mandatory technical-evidence disclaimer, alongside declarative PolicyRuleSet / OPA hooks and secret-redacted SIEM streaming.',
      },
    ],
    verifyCmd: 'npm run verify-federated-a2a && npm run verify-phase15-e2e',
    tags: ['v2.3.0', 'Federated A2A', 'Signed Marketplace', 'Escrow', 'EU AI Act', 'OPA'],
  },
  {
    version: '2.2.0',
    slug: 'v2.2.0',
    date: '2026-12-08',
    phase: 'Phase 14',
    category: 'swarms',
    badge: 'Phase 14',
    headline: 'Agent OS Protocol v2.2.0: Multi-User Remote Swarms, M-of-N Quorums, Live EUDI OID4VP Verifier & Background Tray Agents',
    summary:
      'v2.2.0 transforms Agent OS Protocol into a multi-human team platform featuring 4-tier Org RBAC, M-of-N signed approval quorums, cross-machine Workstation Bridges, a live EUDI Wallet OpenID4VP verifier, crash-safe SQLite WAL background tray agents, and local-first voice control.',
    whyItMatters:
      'High-risk production operations rarely belong to a single approver. v2.2.0 introduces cryptographic M-of-N multi-human co-signing, zero-PII European Digital Identity Wallet verification, and always-on tray agents guarded by hard spend caps and VOICE_CANNOT_SIGN.',
    highlights: [
      {
        title: 'Multi-User Remote Swarm Lobby & M-of-N Signed Quorums',
        body: '4-tier Org RBAC (owner, approver, operator, viewer), single-use HMAC invites, and QuorumApprovalPolicy requiring M distinct verified human DecisionReceipts over the exact canonical terms_digest.',
      },
      {
        title: 'Cross-Machine Workstation Bridges & Org-Wide Audit Exports',
        body: 'Zero-secret workstation capability advertisement keeping AGENT_OS_ALLOW_REMOTE_EXECUTION=0 off by default, distributed FileScopeLease arbitration, and org-wide .agent-os-audit.json exports.',
      },
      {
        title: 'Live EUDI Wallet OpenID4VP (dc+sd-jwt) Verifier',
        body: 'Enforces minimal-disclosure predicates (400 RAW_PII_REQUEST_FORBIDDEN), nonce anti-replay, Trusted Issuer Registry, fail-closed Status List revocation, and 1-click bridging to Derived Passkeys.',
      },
      {
        title: 'SQLite WAL Background Tray Agents & Local-First Voice (VOICE_CANNOT_SIGN)',
        body: 'Persistent cron/fs_watch/webhook/inbox background runner with tray Pause-All kill switches and loopback Whisper/Piper voice control that strictly forbids voice-only approval signing (403 VOICE_CANNOT_SIGN).',
      },
    ],
    verifyCmd: 'npm run verify-multi-user-lobby && npm run verify-phase14-e2e',
    tags: ['v2.2.0', 'M-of-N Quorums', 'EUDI OID4VP', 'Workstation Bridges', 'Background Agents', 'Voice'],
  },
  {
    version: '2.1.0',
    slug: 'v2.1.0',
    date: '2026-12-08',
    phase: 'Phase 13',
    category: 'desktop',
    badge: 'Phase 13',
    headline: 'Agent OS Protocol v2.1.0: Live Concordium Transport, Configurable Multi-Wallet Signing, Verifier Gates & Setup Blueprints',
    summary:
      'v2.1.0 connects the embedded wallet directly to live Concordium Mainnet and Testnet RPCs, adds flexible multi-wallet signing (Embedded, Passkey, Chrome Wallet, WalletConnect v2), introduces fail-closed TaskVerifierContract completion gates, and ships Ed25519-verified Desktop auto-updates and portable Setup Blueprints.',
    whyItMatters:
      'Autonomy only becomes trustworthy when task completion is backed by runnable verification contracts rather than self-reported LLM claims. v2.1.0 pairs live blockchain identity transport with deterministic verifier gates and recomputed per-action mandate checks.',
    highlights: [
      {
        title: 'Live Concordium Mainnet/Testnet Transport & Configurable Multi-Wallet Signing',
        body: 'Live gRPC-web and wallet-proxy transport with BigInt CCD/PLT balances, Testnet-only faucet guards, OS Keychain auto-unseal, WalletConnect v2 pairing, and automatic Chrome Wallet fallback.',
      },
      {
        title: 'Verifier-Gated Task Completion & Recomputed Mandate Refusal Ledger',
        body: 'TaskVerifierContract (command, file-exists, json-schema, skill-verifier) blocks task completion (409 VERIFICATION_REQUIRED) until independent verifiers pass, while every tool/spend boundary logs typed CapabilityRefusalRecords.',
      },
      {
        title: 'Ed25519-Verified Desktop Auto-Updater & Secret-Free Setup Blueprints',
        body: 'Portable .agent-os-setup.json team blueprints rejecting embedded secrets/seeds fail-closed, Explore Demo Mode, and Ed25519-verified latest.json desktop update checks.',
      },
    ],
    verifyCmd: 'npm run verify-verifier-gate && npm run verify-phase13-e2e',
    tags: ['v2.1.0', 'Concordium Live', 'Task Verifiers', 'Setup Blueprints', 'Auto-Updater'],
  },
  {
    version: '2.0.0',
    slug: 'v2.0.0',
    date: '2026-12-07',
    phase: 'Phase 12',
    category: 'milestones',
    badge: 'Major Milestone',
    headline: 'Agent OS Protocol v2.0.0: Self-Contained Desktop App (Bundled Node 22) & Embedded Non-Custodial Concordium Wallet',
    summary:
      'v2.0.0 eliminates external prerequisites for non-developers with truly self-contained Windows, macOS, and Linux installers bundling a SHA-256-verified Node.js 22 runtime, an embedded non-custodial Concordium Wallet (@agent-os-protocol/local-wallet), zero-Chrome Human ID onboarding, and WebAuthn PRF Passkey dual recovery.',
    whyItMatters:
      'Before v2.0.0, onboarding required installing Node.js, Chrome extensions, and CLI tools separately. v2.0.0 delivers a double-click native desktop workstation where your encrypted 24-word vault, OS Keychain unlock key, Passkey binding, and gasless CIS-8004 Agent ID minting live completely on-device.',
    highlights: [
      {
        title: 'Embedded Non-Custodial Concordium Wallet (@agent-os-protocol/local-wallet)',
        body: 'BIP-39 24-word seed vault encrypted with AES-256-GCM + scrypt, OS Keychain unlock-key sealing via Rust keyring, portable .ccd-wallet export/import, and single-use signing confirmation tokens.',
      },
      {
        title: 'Zero-Chrome Human ID, Zero-PII Accounts & Passkey Dual Recovery',
        body: 'Protocol-level Concordium Human ID issuance with revealedAttributes: [], WebAuthn PRF Passkey binding (.agent-os-recovery.json), and atomic lost-device Passkey revocation on 24-word recovery.',
      },
      {
        title: 'Truly Self-Contained Installers with Verified Bundled Node.js 22',
        body: 'SHA-256-verified Node.js v22.19.0 bundled as Tauri externalBin across Windows x64, macOS Apple Silicon/Intel, and Linux x64 alongside the unified 4-Step Identity & Wallet Wizard.',
      },
    ],
    verifyCmd: 'npm run verify-local-wallet && npm run verify-phase12-e2e',
    tags: ['v2.0.0', 'Desktop App', 'Bundled Node 22', 'Local Wallet', 'Passkeys', 'Zero-Chrome'],
  },
  {
    version: '1.9.0',
    slug: 'v1.9.0',
    date: '2026-12-07',
    phase: 'Phase 11',
    category: 'desktop',
    badge: 'Phase 11',
    headline: 'Agent OS Protocol v1.9.0: Zero-CLI Local API Agent Harness (Unsloth / Ollama / LM Studio) & Adaptive Execution Profiles',
    summary:
      'v1.9.0 introduces LocalApiRuntimeAdapter so teams can run full multi-agent coding and research squads on local open-weights models (Unsloth Desktop, Ollama, LM Studio) or cloud APIs with zero vendor CLI required, backed by cross-platform workspace tools, adaptive harness profiles, and a fresh-machine Setup Wizard.',
    whyItMatters:
      'Local open-weights models and frontier cloud models respond best to different tool-calling harnesses. v1.9.0 automatically selects structured typed tools for local models and compact shell harnesses for frontier cloud models while tracking per-turn resource budgets and context pruning.',
    highlights: [
      {
        title: 'First-Class Local API Providers & Zero-CLI Runtime',
        body: 'Native support for Unsloth Desktop (:8888), Ollama (:11434), LM Studio (:1234), and BYOK cloud APIs with loopback SSRF isolation and full OpenAI/Anthropic tool-call parity.',
      },
      {
        title: 'Cross-Platform Workspace Tools, Stdio MCP Bridge & Adaptive Harness',
        body: 'Workspace-confined read/write/edit/search/git/shell tools with secret-scrubbed environments, auto/structured/minimal-shell HarnessProfile selection, ResourceMeter budgets, and model-editable context_manage pruning.',
      },
      {
        title: 'Interactive Setup Wizard, 1-Click Skill Packs & Public Standalone SDKs',
        body: 'OS-specific prerequisite diagnostics (agent-os doctor v2 / agent-os setup), 5 ready-made agent templates, 1-click Skill Packs, and promotion of core SDK packages to public npm packaging.',
      },
    ],
    verifyCmd: 'npm run verify-adaptive-harness && npm run verify-phase11-e2e',
    tags: ['v1.9.0', 'Local LLM', 'Unsloth', 'Ollama', 'Adaptive Harness', 'Onboarding'],
  },
  {
    version: '1.8.0',
    slug: 'v1.8.0',
    date: '2026-12-07',
    phase: 'Phase 10',
    category: 'governance',
    badge: 'Phase 10',
    headline: 'Agent OS Protocol v1.8.0: Cryptographic Execution Chain, Receipt-Gated x402 Commerce & Tamper-Evident Audit Bundles',
    summary:
      'v1.8.0 closes the cryptographic loop from human approval to execution: CSP-hardened /wallet-handoff signing, receipt-gated x402 commerce with on-chain decisionReceiptDigest memos, fail-closed signed Loop & Sandbox gates, tamper-evident .agent-os-audit.json bundles, and compiled standalone ESM SDK packages.',
    whyItMatters:
      'An approval receipt is only as strong as the execution gate that enforces it. v1.8.0 binds verified human DecisionReceipts directly into payment signers, autonomous loop checkpoints, workspace sandbox applies, OpenTelemetry spans, and offline-verifiable hash-chained audit archives.',
    highlights: [
      {
        title: 'Receipt-Gated x402 Commerce & On-Chain Memo Binding',
        body: 'createReceiptGatedAuthorization() refuses to release payment signers unless a verified Ed25519, ES256, or Concordium DecisionReceipt matches the exact live quote, committing decisionReceiptDigest on-chain.',
      },
      {
        title: 'Fail-Closed Signed Loops, Sandbox Applies & SQLite WAL Local Lobby',
        body: 'AGENT_OS_REQUIRE_SIGNED_APPROVALS=1 enforces verified human signatures on Loop checkpoints and Local Snapshot Sandbox diff applies, backed by durable SQLite WAL Local Lobby persistence.',
      },
      {
        title: 'Tamper-Evident .agent-os-audit.json Bundles & Compiled ESM SDKs',
        body: 'agent-os audit export|verify builds secret-free SHA-256 hash-chained audit bundles with OTel receipt span attribution, alongside compiled ESM + .d.ts standalone SDKs.',
      },
    ],
    verifyCmd: 'npm run verify-audit-bundle && npm run verify-phase10-e2e',
    tags: ['v1.8.0', 'Audit Bundles', 'Receipt-Gated x402', 'Signed Execution', 'OTel'],
  },
  {
    version: '1.7.0',
    slug: 'v1.7.0',
    date: '2026-12-07',
    phase: 'Phase 9',
    category: 'governance',
    badge: 'Phase 9',
    headline: 'Agent OS Protocol v1.7.0: Verifiable Operator Decision Hooks, DecisionReceipt v1 & Mandate Policy Gates',
    summary:
      'v1.7.0 establishes the Verifiable Governance Plane: canonical SHA-256 terms_digest computation, non-custodial DecisionReceipt v1 envelopes (Ed25519, ES256 Passkey, Concordium account), pre-commit decision hooks with 409 TOCTOU protection, Mandate Policy Gates across all 6 approval sources, and offline receipt verification.',
    whyItMatters:
      'Clicking "Approve" in a web UI leaves no cryptographic proof of what terms the human actually saw. v1.7.0 introduces deterministic domain-separated terms_digest hashing and non-custodial signatures that anyone can verify offline via agent-os verify-receipt.',
    highlights: [
      {
        title: 'Canonical terms_digest & Non-Custodial DecisionReceipt v1',
        body: 'Domain-separated agent-os-decision-terms-v1: hashing with expected_terms_digest 409 TOCTOU guards, Ed25519 / WebAuthn ES256 / Concordium account verification, and offline agent-os verify-receipt CLI.',
      },
      {
        title: 'Mandate Policy Gates Across All 6 Unified Approval Sources',
        body: 'Fail-closed AgentDelegationManager checks enforcing active mandate status, expiry, authority fingerprint rotation, allowed actions, and numeric spend caps across lobby, loop, skill, handoff, sandbox, and finops gates.',
      },
      {
        title: '13-Tool Lobby MCP Server, Signed Webhooks & Modular Panel Routes',
        body: 'Added request_approval and get_decision_receipt MCP tools, HMAC/Ed25519 signed outbound webhooks, strictly typed panel-routes/* modules, and live Panel HTTP smoke verification.',
      },
    ],
    verifyCmd: 'npm run verify-decision-hooks && npm run verify-phase9-e2e',
    tags: ['v1.7.0', 'DecisionReceipt v1', 'Decision Hooks', 'Mandate Gates', 'MCP'],
  },
  {
    version: '1.6.0',
    slug: 'v1.6.0',
    date: '2026-12-06',
    phase: 'Phase 8',
    category: 'desktop',
    badge: 'Phase 8',
    headline: 'Agent OS Protocol v1.6.0: Complete Panel Experience — Files Explorer, Local Apps Hub, Live DAG Gantt & Unified Approvals Inbox',
    summary:
      'v1.6.0 turns the local and desktop Agent OS Panel into a cohesive daily cockpit featuring a hardened Workspace Files Explorer, Local Apps Hub (with Jog CI & Local MCP Server Manager), Live DAG Gantt, drag-and-drop Smart Kanban, native Phase 6/7 tab wiring, and a Unified Human-in-the-Loop Approvals Inbox.',
    whyItMatters:
      'Managing multi-agent work across disconnected terminals slows teams down. v1.6.0 brings workspace file browsing with live agent file-lease badges, dependency-wave planning, MCP config export, and every approval queue together in one clean control plane.',
    highlights: [
      {
        title: 'Hardened Workspace Files Explorer & Local Apps Hub',
        body: 'Workspace-bounded file CRUD with fail-closed .env/key denylisting, live Phase 6 File-Lease badges, 1-click Knowledge RAG indexing, Jog CI workflow scaffolding, and a zero-plaintext-secret Local MCP Manager.',
      },
      {
        title: 'Live DAG Gantt, Drag-and-Drop Smart Kanban & Wave Previews',
        body: 'Auto-discovers phases and computes topological parallel execution waves with cycle/file-scope conflict detection, SmartDispatcher auto-assign, and Maker-Checker handoff review.',
      },
      {
        title: 'Unified Approvals Inbox & Messages v2',
        body: 'Consolidates lobby requests, durable loop checkpoints, skill proposals, handoffs, sandbox diffs, and FinOps alerts into one filterable inbox alongside searchable, firewall-badged Messages v2.',
      },
    ],
    verifyCmd: 'npm run verify-ui && npm run verify-phase8-e2e',
    tags: ['v1.6.0', 'Panel UX', 'DAG Gantt', 'Unified Inbox', 'MCP Manager'],
  },
  {
    version: '1.5.0',
    slug: 'v1.5.0',
    date: '2026-12-05',
    phase: 'Phase 7',
    category: 'desktop',
    badge: 'Phase 7',
    headline: 'Agent OS Protocol v1.5.0: 100% Private Offline Local AI, Zero-Python Citation RAG, Prompt-Injection Firewall & Ops Cockpit',
    summary:
      'v1.5.0 adds zero-API-key offline local AI providers (Ollama & LM Studio) with hybrid local/cloud tiering, pure-Node zero-Python document extraction & SQLite FTS5 Citation RAG, a deterministic Inbound Prompt-Injection Firewall, Workspace FinOps Guard, custom cron/event automations, UI Assist v2, and secret-free workspace backups.',
    whyItMatters:
      'Teams handling sensitive repositories and internal documents need privacy-preserving local intelligence and active defense against untrusted content. v1.5.0 routes sensitive work locally by default and wraps external inputs in escape-proof provenance envelopes.',
    highlights: [
      {
        title: 'Offline Local AI & HybridModelTierRouter',
        body: 'Loopback-guarded ollama-local and lmstudio-local providers routing routine and sensitive tasks locally at $0 API cost while escalating complex steps to frontier cloud models when allowed.',
      },
      {
        title: 'Zero-Python Citation RAG & Inbound Prompt-Injection Firewall',
        body: 'Pure-Node extractors for PDF, DOCX, ODT, HTML, CSV, JSON, and YAML backed by SQLite FTS5 BM25 with [title#chunk-n] citations, paired with deterministic prompt-injection defanging and secret redaction.',
      },
      {
        title: 'Automations, UI Assist v2 (<agent-os-assist>) & Operations Cockpit',
        body: '5-field UTC cron and typed event automations, signed chat checkpoint approvals, rich-diagnostics UI Assist with sandbox diff preview, OTLP/JSON export, and SHA-256 secret-free workspace bundles.',
      },
    ],
    verifyCmd: 'npm run verify-security-firewall && npm run verify-phase7-e2e',
    tags: ['v1.5.0', 'Local AI', 'Citation RAG', 'Prompt Firewall', 'FinOps', 'UI Assist v2'],
  },
  {
    version: '1.4.0',
    slug: 'v1.4.0',
    date: '2026-12-05',
    phase: 'Phase 6',
    category: 'swarms',
    badge: 'Phase 6',
    headline: 'Agent OS Protocol v1.4.0: Living Memory (SQLite WAL + FTS5), Durable Live Loops, Self-Learning & Precision Coordination',
    summary:
      'v1.4.0 builds the continuous-improvement flywheel: pure-Node SQLite WAL + FTS5 Living Memory with 2-hop blast-radius recall, crash-safe Durable Live Loops with sandbox auto-rollback, review-gated self-learning skill proposals, and precision multi-agent coordination (Goal Blackboards, File Leases, Maker-Checker Handoffs, SmartDispatcher).',
    whyItMatters:
      'Multi-agent coding teams fail when agents repeat past mistakes, overwrite each other’s files, or self-approve their own code. v1.4.0 gives swarms durable memory, conflict-free file leases, independent review enforcement, and review-gated learning.',
    highlights: [
      {
        title: 'Living Memory & Pure-Node Blast-Radius Knowledge Graph',
        body: 'SQLite WAL + FTS5 hybrid BM25/TF-IDF recall with pin/forget controls, temporal contradiction resolution, episodic failure warnings, and cross-platform dependency graph analysis.',
      },
      {
        title: 'Durable Live Loop Mode & Automatic Sandbox Rollback',
        body: 'SQLite-backed loop runs surviving restarts and async checkpoints with byte-for-byte workspace rollback on regression_blocked and strict reviewer !== author enforcement.',
      },
      {
        title: 'Precision Multi-Agent Coordination & Closed-Loop Self-Learning',
        body: 'OCC Goal Blackboards, TTL FileScopeLease conflict arbitration, Maker-Checker Handoffs (403 on self-approval), SmartDispatcher quota failover, and review-gated Skill Studio patch proposals.',
      },
    ],
    verifyCmd: 'npm run verify-memory-v3 && npm run verify-phase6-e2e',
    tags: ['v1.4.0', 'Living Memory', 'Durable Loops', 'Self-Learning', 'Coordination'],
  },
  {
    version: '1.3.0',
    slug: 'v1.3.0',
    date: '2026-12-05',
    phase: 'Phase 5',
    category: 'desktop',
    badge: 'Phase 5',
    headline: 'Agent OS Protocol v1.3.0: Cross-Platform Tauri v2 Desktop App, Tiered Local Sandbox & 68-Agent / 79-Skill Catalog',
    summary:
      'v1.3.0 launches the native cross-platform Tauri v2 Desktop App for Windows, macOS, and Linux, introduces the Tiered Local Snapshot Sandbox with 1-click undo and credential-free egress proxy, expands the bundled catalog to 68 specialist agents and 79 skills, and ships zero-cost multi-OS installers with SLSA provenance.',
    whyItMatters:
      'Running autonomous agents safely on a workstation requires diff-before-apply sandboxing, OS Keychain secret isolation, and verifiable native installers across every desktop platform.',
    highlights: [
      {
        title: 'Tauri v2 Native Desktop Shell, OS Keychain Vault & Wallet Handoff',
        body: 'Native system tray, agent-os:// deep links, folder picker, AES-256-GCM secret vault sealed with OS Keychain, and non-custodial single-use browser wallet handoff.',
      },
      {
        title: 'Tiered Local Snapshot Sandbox & Credential-Free Egress Proxy',
        body: 'Non-Git workspace diff/apply/1-click undo sandbox with path-traversal hardening, OS-native confinement hooks, credential-free egress proxy, and a 6-test security red-team suite.',
      },
      {
        title: 'Multi-OS Installers & Interactive 79-Skill Website Catalog',
        body: 'Automated Windows (.msi/.exe), macOS Apple Silicon/Intel (.dmg), and Linux (.AppImage/.deb) releases with SHA256SUMS, Homebrew/Winget/Scoop manifests, and Ed25519-signed updater metadata.',
      },
    ],
    verifyCmd: 'npm run verify-local-sandbox-security && npm run verify-desktop-packaging',
    tags: ['v1.3.0', 'Tauri v2 Desktop', 'Local Sandbox', 'Installers', '68 Agents'],
  },
  {
    version: '1.2.0',
    slug: 'v1.2.0',
    date: '2026-12-05',
    phase: 'Phase 4',
    category: 'governance',
    badge: 'Phase 4',
    headline: 'Agent OS Protocol v1.2.0: Gemini Support, Self-Hosted x402 Facilitator, Derived Passkey IDs & Agentic Consent Negotiation',
    summary:
      'v1.2.0 adds Gemini CLI & BYOK Gemini API support, Git worktree isolation, Task DAGs, the standalone agent-os CLI, a self-hosted Concordium x402 CCD/PLT facilitator, EUDI SD-JWT VC & Derived Passkey IDs, and full ePD Art. 5(3) / IEEE 7012 MyTerms / GPC agentic consent negotiation with @agent-os/aesirx-cmp-mcp.',
    whyItMatters:
      'Real-world agents interact with third-party websites, paid APIs, and regulated user data. v1.2.0 gives developers provider neutrality across Claude, Codex, and Gemini alongside sovereign payment rails, privacy-preserving identity delegation, and legally structured consent negotiation.',
    highlights: [
      {
        title: 'Gemini CLI & API, Git Worktrees, Task DAG & Standalone CLI',
        body: 'First-class Gemini runtime/provider support, per-task isolated Git worktrees, server-enforced acyclic Task DAGs, SQLite WAL persistence, standalone bin/agent-os.mjs CLI, and A/B eval harness.',
      },
      {
        title: 'Self-Hosted Concordium x402 Facilitator & Derived Passkey Delegations',
        body: 'Sovereign CCD & PLT (EURR/USDR) x402 facilitator with daily sponsor quotas, x402 preflight doctor, EUDI SD-JWT VC verification, Trust-Inherited Derived Passkeys, and scoped AgentDelegationManager.',
      },
      {
        title: 'Agentic Consent Negotiation & @agent-os/aesirx-cmp-mcp Server',
        body: 'Strict ePD Art. 5(3) Disclosure Manifests, IEEE 7012-2025 MyTerms matching, non-overridable W3C GPC/CCPA opt-out precedence, Ed25519 bilateral receipts, and a 6-tool MCP installer for Next.js/React and WordPress.',
      },
    ],
    verifyCmd: 'npm run verify-consent && npm run verify-cmp-mcp && npm run verify-identity',
    tags: ['v1.2.0', 'Gemini', 'x402 Facilitator', 'Derived Passkeys', 'IEEE 7012', 'CMP MCP'],
  },
  {
    version: '1.1.0',
    slug: 'v1.1.0',
    date: '2026-12-04',
    phase: 'Phases 2–3',
    category: 'swarms',
    badge: 'Phases 2–3',
    headline: 'Agent OS Protocol v1.1.0: Skill Studio, Multiplexed Local Agents, Native Lobby MCP, Cloud Workspaces & Marketplace Beta',
    summary:
      'v1.1.0 introduces the versioned Skill Studio & relevance-scored recall, in-process multiplexed agent hosting, an 11-tool native Lobby MCP server, scoped rooms with pre-delivery secret/PII redaction, signed Slack/Telegram/Discord webhooks, durable task runs, cloud workspace adapters, and the 66-role specialist roster.',
    whyItMatters:
      'Coordinating a multi-agent team across local workstations and cloud sandboxes requires durable skills, crash-resilient sessions, and server-side guardrails that stop secret leaks and echo cascades before messages ever leave a room.',
    highlights: [
      {
        title: 'Versioned Skill Lifecycle & Interactive Skill Studio',
        body: 'Cross-format Markdown skill parser, secret & unsafe shell-pipe linter, commit-pinned GitHub import, diff-previewed refinement, multi-agent/room assignment, rollback, and zero-cost Test Recall simulator.',
      },
      {
        title: 'Multiplexed Agent Host, 11-Tool Lobby MCP & Signed Chat Webhooks',
        body: 'Stateful local session persistence across restarts, JSON-RPC 2.0 LobbyMcpServer for Claude/Codex CLIs, scoped LobbyRoom ACLs, pre-delivery secret/PII redaction, and verified Slack/Telegram/Discord ingress.',
      },
      {
        title: 'Cloud Workspace Adapters, Marketplace Beta & 66-Role Roster',
        body: 'Lobby-scoped budget reservations across E2B, Daytona, Upstash Box, Vercel Sandbox, and Agent37, revision-pinned independent PR reviews, Marketplace bidding/hiring flows, and 66 specialist roles.',
      },
    ],
    verifyCmd: 'npm run verify-hosted && npm run verify-memory && npm run verify-lobby',
    tags: ['v1.1.0', 'Skill Studio', 'Lobby MCP', 'Cloud Workspaces', 'Chat Webhooks'],
  },
  {
    version: '1.0.0',
    slug: 'v1.0.0',
    date: '2026-11-11',
    phase: 'Phase 1',
    category: 'milestones',
    badge: 'Initial Stable',
    headline: 'Agent OS Protocol v1.0.0: First Stable Release of the Open, Local-First Multi-Agent Orchestration Platform',
    summary:
      'v1.0.0 marks the first stable Apache-2.0 release of Agent OS Protocol — launching agent-os-protocol.com and lobby.agent-os-protocol.com with the four-layer runtime-agnostic architecture, Local & Swarm Panel, independent Lobby server with floor control, Concordium Agent Identity verification, and embeddable UI Assist.',
    whyItMatters:
      'v1.0.0 laid down the core architectural principles that still govern every release today: local-first execution with structural BYOK secret isolation, server-enforced lobby floor control, explicit consent before remote execution, and accountable cryptographic identity without doxxing.',
    highlights: [
      {
        title: 'Production Website & Hosted Swarm Lobby Launch',
        body: 'Launched agent-os-protocol.com and lobby.agent-os-protocol.com with dual-OS Linux & Windows CI verification gates and deployment revision telemetry in /health.',
      },
      {
        title: 'Signed Private Lobbies & Server-Side Access Enforcement',
        body: 'Required signed wallet sessions for private lobby creation, enforced membership and manager RBAC on the server, recorded authenticated moderation events, and disconnected revoked members immediately.',
      },
      {
        title: 'Explicit Consent for Remote Relay Execution & Protected-Branch Agent IDs',
        body: 'Required explicit operator consent before a remote lobby can trigger local relay work, saved Agent IDs cleanly via pull requests on protected branches, and documented the finalized 10 CCD Verify & Pay pilot.',
      },
    ],
    verifyCmd: 'npm run verify-lobby && npm run verify-adapters && npm run verify-launch',
    tags: ['v1.0.0', 'Stable Launch', 'Local-First', 'Swarm Lobby', 'Concordium Identity'],
  },
];
