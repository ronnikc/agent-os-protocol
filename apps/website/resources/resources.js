// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Searchable Resources Hub (/resources/) with misspelling-tolerant matching (W64-11).
 * Covers all 40+ public Agent OS Protocol destinations, SDKs, verifiers, demos, and guides.
 */

export const RESOURCE_ITEMS = Object.freeze([
  // Core App & Catalog
  { title: 'Homepage & Overview', href: '/', category: 'core', tags: ['home', 'overview', 'browse-only', 'sample team'], desc: 'Job-led overview, canonical 142/142/31 totals, and zero-spend starting paths.' },
  { title: 'Features & Visual Tour', href: '/features/', category: 'core', tags: ['features', 'modes', 'workflows', 'tour', 'desktop'], desc: 'Operating modes, visual tour tabs, and execution lifecycle documentation.' },
  { title: 'Interactive Catalog Hub (315 records)', href: '/catalog/', category: 'core', tags: ['catalog', 'search', 'agents', 'skills', 'teams'], desc: 'Filter all 142 specialist agents, 142 bundled skills, and 31 team presets.' },
  { title: '142 Specialist Agents Directory', href: '/agents/', category: 'core', tags: ['agents', 'roster', 'specialists'], desc: 'Shareable static profile pages for every canonical Agent OS specialist.' },
  { title: '142 Bundled Skills Directory', href: '/skills/', category: 'core', tags: ['skills', 'workflows', 'capabilities'], desc: 'Every bundled skill with assigned agents separated from related descriptive tags.' },
  { title: '31 Curated Team Presets', href: '/teams/', category: 'core', tags: ['teams', 'presets', 'squads', 'starter'], desc: 'Pre-composed multi-agent squads mapped to verified canonical agent slugs.' },
  { title: 'Local Inference Compositor & Hardware Qualification (serve-local, Ollama, LM Studio, llama.cpp, vLLM, SGLang, MLX, Unsloth)', href: '/#local-ai-forge', category: 'core', tags: ['local llm', 'serve-local', 'compositor', 'tiered routing', 'prefix kv', 'ollama', 'lm studio', 'unsloth', 'llama.cpp', 'vllm', 'sglang', 'mlx', 'rocm', 'cuda', 'byo', 'offline'], desc: 'Zero shipped weights: governed loopback gateway unifying 7 local engines with target-verified tiered routing, 8-key KV isolation, honest unified-memory profiling, and loopback SSRF guards.' },
  { title: 'Download Agent OS Desktop (v9.0.0 published)', href: '/download/', category: 'core', tags: ['download', 'desktop', 'windows', 'macos', 'linux', 'checksum', 'sha256'], desc: 'Platform & architecture chooser with verified SHA-256 digests and signing disclosures.' },
  { title: 'Public Swarm Lobby', href: 'https://lobby.agent-os-protocol.com/', external: true, category: 'core', tags: ['lobby', 'swarm', 'live', 'what-if', 'presenter'], desc: 'Observation-first live Swarm Lobby with What-If calculator and 45s Presenter Mode.' },
  { title: 'Hosted Role-Aware Panel (Guest Read-Only)', href: 'https://lobby.agent-os-protocol.com/panel/', external: true, category: 'core', tags: ['panel', 'guest', 'rbac', 'workbench'], desc: 'Role-aware hosted workbench enforcing fail-closed six-role capabilities.' },

  // Trust & Verifiers
  { title: 'v9.0.0 Proof Pack v3, Fleet Convergence, Delivery Record v1.1, Local Compositor, Swarm & Fleet Replays (/proof-pack/)', href: '/proof-pack/', category: 'trust', tags: ['proof pack', 'proof pack v3', 'v9.0.0', 'phase 62', 'dual-domain fleet proof', 'lossless v8 to v9 upgrade', 'v8.6.0', 'phase 61', 'fleet convergence', 'delivery record v1.1', 'slot fairness', 'sqlite v5', 'postgresql 16', 'v8.5.0', 'phase 60', 'local compositor', 'serve-local', 'tiered routing', 'prefix kv', 'v8.4.0', 'phase 59', 'swarm protocols', 'adversarial debate', 'message bus', 'v8.3.0', 'phase 58', 'actor hibernation', 'slot multiplexing', 'fleet replay', 'v8.2.0', 'phase 57', 'unified workspace', 'bucket snapshots', 'sandboxed previews', 'v8.1.0', 'phase 56', 'process flow', 'offline replay', 'v8.0.0', 'three-supplier comparison', 'partial invalidation', 'public job template', 'software dogfooding', '20-trial report', 'lossless upgrade', 'multi-machine queue', 'delivery record', 'pr827', 'evidence'], desc: 'Flagship v9.0.0 Proof Pack v3 (Dual-Domain Software Debate & Non-Code P2P fleets, 5-reader Delivery Record v1.1 witnesses & lossless v8→v9 upgrade proof) alongside Phase 61 Fleet Convergence, Phase 60 Local Compositor, Phase 59 Swarm Protocols, Phase 58 Elastic Hibernation, Phase 57 Unified Workspace, Phase 56 Live Process Flow Replay, and Phase 55 Proof Pack v2.' },
  { title: 'Offline 100/20 Fleet Handoff Replay (/proof-pack/fleet-handoff-replay.html)', href: '/proof-pack/fleet-handoff-replay.html', category: 'demos', tags: ['fleet replay', 'hibernation', 'worker slots', 'multiplexing', 'offline', 'v8.3.0', 'phase 58', 'quarantine', 'zero network'], desc: 'Zero-setup, connect-src none 12-frame interactive replay of 100 actors multiplexing across 20 worker slots with hibernation, canary quarantine, and cross-worker migration (capacitySharingOnly: true, $0).' },
  { title: 'Offline 3-Protocol Swarm Comparison Replay (/proof-pack/swarm-protocol-replay.html)', href: '/proof-pack/swarm-protocol-replay.html', category: 'demos', tags: ['swarm protocols', 'debate', 'peer to peer', 'hierarchical', 'message bus', 'consensus', 'offline', 'phase 59', 'zero network'], desc: 'Zero-setup, connect-src none interactive 3-protocol comparison (Hierarchical, Peer-to-Peer Mesh, Adversarial Debate + Self-Organizing) over a send-budgeted message bus with verified votes ($0).' },
  { title: 'Offline Process Flow Replay (/proof-pack/process-flow-replay.html)', href: '/proof-pack/process-flow-replay.html', category: 'demos', tags: ['process flow', 'replay', 'offline', 'v8.1.0', 'phase 56', 'svg', 'exception-first', 'zero network'], desc: 'Zero-setup, connect-src none interactive walkthrough of the Live Agent Process Flow Canvas, +3 fan-out cluster, clarification answers, and signed receipt approval ($0).' },
  { title: 'Trust, Concordium & Evidence Ledger', href: '/trust/', category: 'trust', tags: ['trust', 'concordium', 'evidence', 'proofs', 'escrow', 'pll'], desc: 'Nine separated proof dimensions and dated independent vs project-run evidence.' },
  { title: 'Air-Gapped Offline & Delivery Record v1.0 / v1.1 Verifier (/verify/)', href: '/verify/', category: 'trust', tags: ['verify', 'verifier', 'offline', 'delivery record', 'v1.1', '4-verdict', 'redaction', 'webcrypto', 'ed25519', 'pq', 'ml-dsa-65', 'receipt'], desc: 'Fail-closed connect-src none browser verifier emitting 4 separate Delivery Record v1.0 & v1.1 verdicts (integrity/coverage/freshness/reproduction), consensus vote & migration lineage checks, local one-time recipient redaction exports, Ed25519, ES256, and FIPS-204/205.' },
  { title: 'Concordium Mainnet Proof Pilot', href: '/mainnet-proof/', category: 'trust', tags: ['mainnet', 'concordium', 'zkp', 'age', 'identity', 'pilot'], desc: 'Read-only Mainnet zero-knowledge 18+ identity proof pilot with zero CCD spend.' },
  { title: 'Security Model & Threat Boundaries', href: 'https://github.com/ronnikc/agent-os-protocol/blob/main/docs/security.md', external: true, category: 'trust', tags: ['security', 'threat', 'csp', 'sandbox'], desc: 'Architectural security model, isolation tiers, and fail-closed guarantees.' },
  { title: 'HTTP Proofs (x401) & Payments (x402) Guide', href: 'https://github.com/ronnikc/agent-os-protocol/blob/main/docs/http-proofs-and-payments.md', external: true, category: 'trust', tags: ['x401', 'x402', 'facilitator', 'http', 'proofs'], desc: 'CLI verification guide for x401 credential challenges and x402 facilitator setup.' },
  { title: 'Open Protocol v2.0 Conformance CLI', href: 'https://github.com/ronnikc/agent-os-protocol/tree/main/packages/conformance', external: true, category: 'trust', tags: ['conformance', 'protocol', 'v2', 'schemas'], desc: 'Deterministic conformance vector suite for receipts, passports, and attestations.' },
  { title: 'Phase 38 Wallet & Recovery Evidence', href: 'https://github.com/ronnikc/agent-os-protocol/tree/main/docs/phase-38', external: true, category: 'trust', tags: ['evidence', 'wallet', 'recovery', 'ledger'], desc: 'Published audit artifacts for standalone wallet isolation and 0 CCD order recovery.' },

  // Commerce & Wallet
  { title: 'Agent Wallet Architecture Guide (/wallet/)', href: '/wallet/', category: 'commerce', tags: ['wallet', 'owner', 'payer', 'sponsor', 'buyer', 'isolation'], desc: 'Explains Owner, Dedicated Payer, Sponsor, and Buyer separation with zero keys on site.' },
  { title: 'Isolated Web Agent Wallet (wallet.agent-os-protocol.com)', href: 'https://wallet.agent-os-protocol.com/', external: true, category: 'commerce', tags: ['wallet', 'vault', 'signing', 'backup', 'passkey'], desc: 'Dedicated strict-CSP origin for non-custodial multi-wallet management and signing.' },
  { title: 'Personal Agent Launcher (/launch/)', href: '/launch/', category: 'commerce', tags: ['launch', 'create', 'agent', 'spend control', 'blank job'], desc: 'Create a custom agent or blank job with Browse-Only $0 default Spend Control.' },
  { title: 'x402 Paid AI Services Storefront (/services/)', href: '/services/', category: 'commerce', tags: ['services', 'x402', 'seller', 'checkout', 'recovery'], desc: 'Browse pay-per-call AI services with Free Sample Preview and 6-field Checkout Review.' },
  { title: 'Agent Marketplace (/marketplace/)', href: '/marketplace/', category: 'commerce', tags: ['marketplace', 'hire', 'specialists', 'orders'], desc: 'Discover specialists, inspect Shared Orders buyer-only recovery, and review work.' },
  { title: 'Commerce MCP Endpoint Guide (/mcp/commerce)', href: 'https://github.com/ronnikc/agent-os-protocol/blob/main/docs/mcp-commerce.md', external: true, category: 'commerce', tags: ['mcp', 'claude', 'chatgpt', 'commerce'], desc: 'Connect Claude Desktop (.mcpb) or Codex clients to read-only commerce discovery.' },
  { title: 'Concordium Wallet & Spend Control Docs', href: 'https://github.com/ronnikc/agent-os-protocol/blob/main/docs/concordium-wallet.md', external: true, category: 'commerce', tags: ['concordium', 'spend-control', 'limits', 'freeze'], desc: 'Owner-signed spending caps, zero-preset policy defaults, and emergency Freeze.' },

  // SDKs & Developer Guides
  { title: 'Developer Quickstart (Node.js 22.19.0+)', href: '/quickstart/', category: 'sdks', tags: ['quickstart', 'node', 'npm ci', 'docker', 'setup', 'install'], desc: 'Local preview (4800), CLI doctor, Node/Docker Lobby (4730/4810), and Website (4802).' },
  { title: 'Getting Started Guide (GitHub)', href: 'https://github.com/ronnikc/agent-os-protocol/blob/main/docs/getting-started.md', external: true, category: 'sdks', tags: ['getting-started', 'guide', 'tutorial'], desc: 'End-to-end workstation setup and first tracked task walkthrough.' },
  { title: 'Self-Hosted Lobby Operations Guide', href: 'https://github.com/ronnikc/agent-os-protocol/blob/main/docs/lobby-hosting.md', external: true, category: 'sdks', tags: ['hosting', 'docker', 'reverse proxy', 'ops', 'lobby'], desc: 'Production deployment checklist for pinned Docker Lobby images and TLS proxies.' },
  { title: 'TypeScript / npm Packages (7 scoped packages)', href: 'https://www.npmjs.com/org/agent-os-protocol', external: true, category: 'sdks', tags: ['npm', 'typescript', 'javascript', 'sdk', 'protocol-core'], desc: '@agent-os-protocol/protocol-core, conformance, commerce, mcp-server, and more.' },
  { title: 'Python Zero-Dep SDK (PyPI: agent-os-bridge)', href: 'https://pypi.org/project/agent-os-bridge/', external: true, category: 'sdks', tags: ['python', 'pypi', 'sdk', 'bridge'], desc: 'Zero-dependency Python bridge and receipt verifier published on PyPI.' },
  { title: 'Rust SDK Crate (crates.io: agent-os-bridge)', href: 'https://crates.io/crates/agent-os-bridge', external: true, category: 'sdks', tags: ['rust', 'cargo', 'crate', 'sdk', 'ed25519'], desc: 'Fail-closed pinned-key receipt verification crate for Rust agents.' },
  { title: 'Go SDK Package (sdks/go/agentosbridge)', href: 'https://github.com/ronnikc/agent-os-protocol/tree/main/sdks/go/agentosbridge', external: true, category: 'sdks', tags: ['go', 'golang', 'sdk', 'bridge'], desc: 'Go pinned-key DecisionReceipt verification package in the monorepo.' },
  { title: 'GitHub Container Registry (GHCR)', href: 'https://github.com/ronnikc/agent-os-protocol/pkgs/container/agent-os-lobby', external: true, category: 'sdks', tags: ['docker', 'ghcr', 'container', 'image'], desc: 'Version-pinned all-in-one Swarm Lobby container releases.' },
  { title: 'GitHub Repository (Apache-2.0)', href: 'https://github.com/ronnikc/agent-os-protocol', external: true, category: 'sdks', tags: ['github', 'source', 'apache', 'open source'], desc: 'Full source code, verification suites, issue tracker, and pull requests.' },
  { title: 'Documentation Index (docs/README.md)', href: 'https://github.com/ronnikc/agent-os-protocol/blob/main/docs/README.md', external: true, category: 'sdks', tags: ['docs', 'documentation', 'architecture', 'reference'], desc: 'Complete map of architecture, protocol, security, and hosting specifications.' },
  { title: 'Opt-In Local Training & Agent OS Forge (LoRA, QLoRA, DPO, GRPO)', href: '/#local-ai-forge', category: 'sdks', tags: ['forge', 'training', 'learning studio', 'lora', 'qlora', 'dpo', 'orpo', 'grpo', 'eval', 'rollback'], desc: 'OFF-by-default local post-training with redacted datasets, blind A/B/C/D regression gates, instant rollback, and Hybrid PQ provenance cards.' },
  { title: 'Agent Roster & Training Workflows', href: 'https://github.com/ronnikc/agent-os-protocol/blob/main/docs/agent-roster-workflows.md', external: true, category: 'sdks', tags: ['roster', 'training', 'skills', 'audit'], desc: 'How to author, audit, lint, and safely roll back agent training skills.' },
  { title: 'Hosted Panel & Cloud Workspaces Guide', href: 'https://github.com/ronnikc/agent-os-protocol/blob/main/docs/hosted-panel.md', external: true, category: 'sdks', tags: ['hosted', 'panel', 'workspaces', 'sandbox'], desc: 'Role permissions, managed sandbox isolation, and workspace audit history.' },

  // Demos & Reference Apps
  { title: '60-Second Zero-Wallet Interactive Tour (/try/)', href: '/try/', category: 'demos', tags: ['try', 'demo', 'tour', 'webcrypto', 'vop', 'simulation'], desc: 'Zero-wallet browser WebCrypto walkthrough of rules, VoP checks, and signed receipts.' },
  { title: 'Swarm Mission Control & AgentPassport v2', href: '/try/mission-control.html', category: 'demos', tags: ['mission-control', 'kill-switch', 'passport', 'topology', 'demo'], desc: 'Air-gapped browser simulation of delegation chains and sub-50 ms kill-switch halts.' },
  { title: 'Persona KYC → Concordium ZKP Showcase', href: '/demo/persona-concordium/', category: 'demos', tags: ['persona', 'kyc', 'concordium', 'cis-4', 'zkp', 'demo'], desc: 'Zero-PII client-side WebCrypto walkthrough for Stage 1 CIS-4 ZKP & Stage 2 reference.' },
  { title: 'Age of Jarls Agent Deployer', href: '/apps/age-of-jarls/', category: 'demos', tags: ['age-of-jarls', 'game', 'byok', 'cis-8004', 'app'], desc: 'External game integration showcasing BYOK session-only keys and CIS-8004 agent IDs.' },

  // News, Feeds & Machine-Readable Indexes
  { title: 'Release News & Engineering Chronicle', href: '/news/', category: 'news', tags: ['news', 'blog', 'releases', 'changelog', 'history'], desc: 'Complete archive of shipped releases from v1.0.0 through v9.0.0.' },
  { title: 'Latest Release: v9.0.0 Major Release Announcement', href: '/news/v9.0.0.html', category: 'news', tags: ['v9.0.0', 'latest', 'major', 'phase 62', 'proof pack v3', 'dual-domain fleet proof', 'lossless upgrade', 'delivery record v1.1', '5-reader parity', 'local compositor', 'swarm protocols', 'actor hibernation', 'process flow', 'agent os wallet'], desc: 'Flagship v9.0.0 Major Release (Phase 62): Dual-Domain Software Adversarial Debate & Non-Code Peer-to-Peer Fleet Proof, Proof Pack v3 (5 Delivery Record v1.1 witnesses verified identically offline across TS/Python/Go/Rust//verify/), lossless v8.0.0/v8.6.0 to v9.0.0 Desktop & SQLite WAL v5 upgrades with shared writer locks & 3-point rollback, plus all 6 v8.1–v8.6 capabilities unified into one accountable multi-agent operating system.' },
  { title: 'v8.6.0 Release Announcement', href: '/news/v8.6.0.html', category: 'news', tags: ['v8.6.0', 'minor', 'phase 61', 'fleet convergence', 'delivery record v1.1', '5-reader parity', 'slot fairness', 'sqlite wal v5', 'postgresql 16', 'atomic migration', 'process flow'], desc: 'Phase 61 (v8.6.0): Backward-compatible Delivery Record v1.1 across all 5 offline readers (TS/Python/Go/Rust//verify/), multi-tenant slot fairness on SQLite WAL v5 & live PostgreSQL 16 with atomic 10-point fault-injected rollback, converged Live Process Flow Canvas, and integrated paired fleet verification.' },
  { title: 'v8.5.0 Release Announcement', href: '/news/v8.5.0.html', category: 'news', tags: ['v8.5.0', 'minor', 'phase 60', 'local compositor', 'serve-local', 'tiered routing', 'prefix kv', 'ollama', 'llamacpp', 'vllm', 'sglang', 'mlx', 'agent os wallet'], desc: 'Phase 60 (v8.5.0): Governed OpenAI-compatible agent-os serve-local loopback gateway across 7 local engine families, tiered target-verified routing with rollback, 8-key isolated Prefix/KV continuity, live Desktop/Tray telemetry & Agent OS Wallet 0.9.0.' },
  { title: 'v8.4.0 Release Announcement', href: '/news/v8.4.0.html', category: 'news', tags: ['v8.4.0', 'minor', 'phase 59', 'swarm protocols', 'message bus', 'adversarial debate', 'peer-to-peer mesh', 'verified consensus', 'concordium agent wallet', 'x402'], desc: 'Phase 59 (v8.4.0): Budgeted recipient-checked Swarm Message Bus, strict data-only YAML 4-topology Swarm Protocols with Ed25519-verified consensus & safe non-widening switches, zero-network 3-Protocol Comparison Replay & Concordium Agent Wallet 2.12.2.12.' },
  { title: 'v8.3.0 Release Announcement', href: '/news/v8.3.0.html', category: 'news', tags: ['v8.3.0', 'minor', 'phase 58', 'actor hibernation', 'snapshot migration', 'worker slots', 'fleet replay', 'canary quarantine', 'linux bwrap'], desc: 'Phase 58 (v8.3.0): Signed encrypted Actor Hibernation Bundles, Elastic Worker-Slot Multiplexer (20/4 live ceiling + Linux bwrap + canary quarantine + restart recovery) & zero-network 100/20 Fleet Handoff Replay.' },
  { title: 'v8.2.0 Release Announcement', href: '/news/v8.2.0.html', category: 'news', tags: ['v8.2.0', 'minor', 'phase 57', 'human ownership', 'async collaboration', 'sandboxed previews', 'cursor api', 'bucket snapshots', 'concordium agent wallet'], desc: 'Phase 57 (v8.2.0): Unified Human-Agent Workspace, human-owner accountability & single-use claim links, async collaboration & Decisions reply-back, side-by-side sandboxed previews, /agents cursor API, opt-in encrypted SQLite bucket snapshots & Concordium Agent Wallet showcase.' },
  { title: 'v8.1.0 Release Announcement', href: '/news/v8.1.0.html', category: 'news', tags: ['v8.1.0', 'minor', 'phase 56', 'process flow canvas', 'exception-first', 'svg', 'sse', 'quorum', 'offline replay'], desc: 'Phase 56 (v8.1.0): Live Agent Process Flow Canvas & Exception-First Command across Desktop and Hosted, strict-CSP native SVG/DOM Flow/Board parity, scoped clarification answers, multi-signer quorum enforcement, zero-gap scoped SSE invalidation with instant revocation purge & offline replay.' },
  { title: 'v8.0.0 Major Release Announcement', href: '/news/v8.0.0.html', category: 'news', tags: ['v8.0.0', 'major', 'phase 55', 'proof pack v2', 'three-supplier comparison', 'partial invalidation', 'software dogfooding', '20-trial report', 'lossless upgrade'], desc: 'Flagship v8.0.0 Major Release: clean-machine Software worktree recovery & zero-wallet Three-Supplier Comparison Proof Pack v2, hash-pinned 20-trial report, lossless v7.0.0/v7.7.0 to v8.0.0 Desktop/SQLite upgrade reconciliation & on-demand Windows sandbox inspection.' },
  { title: 'v7.7.0 Release Announcement', href: '/news/v7.7.0.html', category: 'news', tags: ['v7.7.0', 'minor', 'phase 54', 'multi-machine queue', 'tool discovery', 'inline markup', 'local dictation', 'quick-dictate', 'mobile 390px', 'speed budgets'], desc: 'Paired multi-machine coordinator priority queue with atomic failover fencing, hash-pinned 60/60 cross-provider tool discovery gate, shared real-screenshot inline canvas markup editor with scoped attachment privacy, fast local loopback WAV dictation & hideable Quick-Dictate widget (VOICE_CANNOT_SIGN), and 390px Mobile quota parity with host-measured speed budgets.' },
  { title: 'v7.6.0 Release Announcement', href: '/news/v7.6.0.html', category: 'news', tags: ['v7.6.0', 'minor', 'phase 53', 'delivery record', 'cross-org verification', 'sdk v2', 'typed mcp', 'postgresql', 'formal policy kernel', 'offline verifier'], desc: 'Normative Delivery Record v1.0 & strictly offline 4-verdict verifier in TS/Python/Go/Rust/browser /verify/ with recipient redaction, 4-language SDK v2 conformance, pinned typed MCP client, live PostgreSQL 16+ multi-worker governance & formal v1.1.0 replay.' },
  { title: 'v7.5.0 Release Announcement', href: '/news/v7.5.0.html', category: 'news', tags: ['v7.5.0', 'minor', 'phase 52', 'harness optimizer', 'locked partitions', 'abstention', 'quarantine', 'gpu recipes', 'cache offload', 'skill recommendations'], desc: 'Weight-Free Harness Optimizer executing structured jobs on locked holdouts (healthy keep_baseline, 1-click rollback), Orthogonal Partitions & Withdrawal Quarantine, Calibrated Abstention, Per-Tuple GPU Ledger, Disposable Prefix-Cache Benchmark & Opt-In Skill Proposals.' },
  { title: 'v7.4.0 Release Announcement', href: '/news/v7.4.0.html', category: 'news', tags: ['v7.4.0', 'minor', 'phase 51', 'paired node', 'machines', 'environments', 'wireguard', 'docker', 'incremental indexing', 'wasm'], desc: 'Paired Linux Execution Nodes (mutual Ed25519 + digest-pinned --network=none containers), Unified Machines & Environments (LAN/WireGuard/Hosted Relay), Warm Reviewed UTF-8 Offload, 409 WORK_UNIT_FENCED Recovery, Incremental Indexing & P12 Probe.' },
  { title: 'v7.3.0 Release Announcement', href: '/news/v7.3.0.html', category: 'news', tags: ['v7.3.0', 'minor', 'phase 50', 'github queue', 'oidc action', 'browser-assert', 'sarif assurance', 'review lessons', 'formal policy kernel'], desc: 'Single-Repo GitHub Queue Observation & Single-Issue Worktree Execution, Pinned Short-Lived OIDC Action, browser-assert CDP Proof, Defensive SARIF Assurance, Executable Review Lessons & Formal Policy Kernel.' },
  { title: 'v7.2.0 Release Announcement', href: '/news/v7.2.0.html', category: 'news', tags: ['v7.2.0', 'minor', 'phase 49', 'quota recovery', 'handoff', 'tool hygiene', 'consult', 'agents.md', 'signed plugins'], desc: 'Quota-Reset 3-Choice Recovery, Previewed Cross-Provider Handoffs (0 inherited authority), Task-Scoped Tool Hygiene, Bounded Consultation (agent-os consult --render), Reversible AGENTS.md Sync & Signed Plugin Preview.' },
  { title: 'v7.1.0 Release Announcement', href: '/news/v7.1.0.html', category: 'news', tags: ['v7.1.0', 'minor', 'phase 48', 'pr827', 'worktree', 'delivery record', 'decision surface', 'agent-os status'], desc: 'Revision-Pinned Event History & Offline PR #827 Replay, Isolated Worktree Editing + Independent AOS Test Provenance, Exact-Hunk Retest + Delivery Record v1, and Unified Decision Surface (Home/Project/Tray/CLI).' },
  { title: 'RSS 2.0 Release Feed (/news/rss.xml)', href: '/news/rss.xml', category: 'news', tags: ['rss', 'xml', 'feed', 'subscribe'], desc: 'Standard RSS 2.0 feed covering every shipped Agent OS Protocol release.' },
  { title: 'AI-Readable Site Summary (/llms.txt)', href: '/llms.txt', category: 'news', tags: ['llms', 'ai', 'index', 'machine-readable'], desc: 'Concise machine-readable guide to canonical URLs, counts, and verification rules.' },
  { title: 'Canonical XML Sitemap (/sitemap.xml)', href: '/sitemap.xml', category: 'news', tags: ['sitemap', 'seo', 'xml', 'urls'], desc: 'Authoritative XML sitemap listing all public routes and release posts.' },
  { title: 'GitHub Releases & SHA256SUMS', href: 'https://github.com/ronnikc/agent-os-protocol/releases', external: true, category: 'news', tags: ['releases', 'github', 'installers', 'checksums'], desc: 'Downloadable binaries, release tags, and checksum manifests on GitHub.' },
]);

export function editDistanceBounded(a, b, maxDist = 2) {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > maxDist) return maxDist + 1;
  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    let rowMin = curr[0];
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      if (curr[j] < rowMin) rowMin = curr[j];
    }
    if (rowMin > maxDist) return maxDist + 1;
    const swap = prev;
    prev = curr;
    curr = swap;
  }
  return prev[n];
}

function tokenMatches(queryToken, haystack, words) {
  if (haystack.includes(queryToken)) return true;
  if (queryToken.length < 4) return false;
  const maxDist = queryToken.length >= 6 ? 2 : 1;
  return words.some((word) => word.length >= 3 && editDistanceBounded(queryToken, word, maxDist) <= maxDist);
}

export function filterResources(query, category = 'all', items = RESOURCE_ITEMS) {
  const safeItems = Array.isArray(items) ? items : items?.items ?? items?.data ?? [];
  const cat = String(category || 'all').toLowerCase();
  const tokens = String(query || '')
    .toLowerCase()
    .replace(/[^a-z0-9./-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  return safeItems.filter((item) => {
    if (cat !== 'all' && item.category !== cat) return false;
    if (tokens.length === 0) return true;
    const haystack = `${item.title} ${item.desc} ${item.href} ${(item.tags || []).join(' ')}`.toLowerCase();
    const words = haystack.split(/[^a-z0-9]+/).filter(Boolean);
    return tokens.every((tok) => tokenMatches(tok, haystack, words));
  });
}

const CATEGORY_LABELS = {
  core: 'Core App & Catalog',
  trust: 'Trust & Verifiers',
  commerce: 'Commerce & Wallet',
  sdks: 'SDKs & Guides',
  demos: 'Demos & Apps',
  news: 'News & Feeds',
};

export function initResourcesHub(doc = globalThis.document) {
  if (!doc) return;
  const searchInput = doc.getElementById('p41-res-search');
  const categorySelect = doc.getElementById('p41-res-category');
  const clearBtn = doc.getElementById('p41-res-clear');
  const resetEmptyBtn = doc.getElementById('p41-res-reset-empty');
  const countEl = doc.getElementById('p41-res-count');
  const gridEl = doc.getElementById('p41-res-grid');
  const emptyEl = doc.getElementById('p41-res-empty');
  if (!gridEl) return;

  function render() {
    const q = searchInput ? searchInput.value : '';
    const cat = categorySelect ? categorySelect.value : 'all';
    const matches = filterResources(q, cat);

    gridEl.textContent = '';
    matches.forEach((item) => {
      const card = doc.createElement('article');
      card.className = 'p41-card';

      const meta = doc.createElement('div');
      meta.className = 'p41-meta-row';
      const catTag = doc.createElement('span');
      catTag.className = 'p41-tag mint';
      catTag.textContent = CATEGORY_LABELS[item.category] || item.category;
      meta.appendChild(catTag);

      if (item.external) {
        const extTag = doc.createElement('span');
        extTag.className = 'p41-tag';
        extTag.textContent = 'External link';
        meta.appendChild(extTag);
      }

      const heading = doc.createElement('h2');
      heading.className = 'p38-h3';
      const link = doc.createElement('a');
      link.href = item.href;
      link.textContent = item.title;
      if (item.external) {
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
      }
      heading.appendChild(link);

      const desc = doc.createElement('p');
      desc.textContent = item.desc;

      card.append(meta, heading, desc);
      gridEl.appendChild(card);
    });

    if (emptyEl) {
      emptyEl.classList.toggle('p41-hidden', matches.length > 0);
    }
    if (countEl) {
      countEl.textContent =
        matches.length === 0
          ? 'No matches found (0 of ' + RESOURCE_ITEMS.length + ' resources).'
          : `Showing ${matches.length} of ${RESOURCE_ITEMS.length} public resources.`;
    }
  }

  function resetAll() {
    if (searchInput) searchInput.value = '';
    if (categorySelect) categorySelect.value = 'all';
    render();
    if (searchInput) searchInput.focus();
  }

  if (searchInput) searchInput.addEventListener('input', render);
  if (categorySelect) categorySelect.addEventListener('change', render);
  if (clearBtn) clearBtn.addEventListener('click', resetAll);
  if (resetEmptyBtn) resetEmptyBtn.addEventListener('click', resetAll);

  render();
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => initResourcesHub(document));
  } else {
    initResourcesHub(document);
  }
}
