// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Shared public card summary harmonizer used by both `scripts/sync-roster-catalog.mjs`
 * (homepage `#swarm-roster` & `#skills-catalog`) and `agent-os/scripts/build-website-catalog.ts`
 * (`/catalog/`, `/agents/`, `/skills/`). Preserves full scopes/summaries on detail pages
 * while keeping card descriptions uniform (~104-160 chars) and free of raw markdown or internal refs.
 */

export const HARMONIZED_SHORT_AGENT_SUMMARIES = Object.freeze({
  'agent-evaluation-engineer': 'Design reproducible evaluation suites measuring agent behavior, tool selection, task completion, and fault recovery across runtimes.',
  'api': 'Design and validate API contracts, endpoint schemas, request/response payloads, backward-compatible versioning, and clear error semantics.',
  'chaos-steward': 'Inject controlled network, timeout, and dependency failures to verify graceful degradation, fault tolerance, and clean state recovery.',
  'client-onboarder': 'Generate repeatable client onboarding configurations, environment checklists, and tailored integration blueprints for new workspaces.',
  'code-review': 'Audit pull requests for code quality, repository pattern compliance, security invariants, edge cases, and subtle anti-patterns.',
  'comms-specialist': 'Draft clear release announcements, product launch briefs, technical changelogs, and user-facing communications grounded in shipped code.',
  'community-liaison': 'Triage developer forum questions, GitHub issues, and community feedback into reproducible bug reports and actionable documentation updates.',
  'content': 'Author clear application copy, onboarding guides, help articles, release explanations, and consistent in-app guidance across product surfaces.',
  'crm-integration-engineer': 'Configure and test CRM webhooks, API connectors, lead synchronization pipelines, and privacy-safe field mappings across external systems.',
  'demo-architect': 'Build deterministic interactive demos, sandboxed playgrounds, and privacy-safe showcase scripts that highlight real shipped workflows.',
  'design-system-custodian': 'Audit stylesheets, layout tokens, contrast ratios, and component reuse to keep every UI surface aligned with the canonical design system.',
  'design': 'Craft visual layouts, accessible component patterns, responsive spacing, and maintainable CSS architectures aligned with design standards.',
  'developer-experience-engineer': 'Streamline installation, local setup, CLI diagnostics, and onboarding workflows from fresh clone to a verified first developer task.',
  'devrel-advocate': 'Write practical developer tutorials, refine contribution guides, review sample integrations, and resolve friction in public issue threads.',
  'drupal-specialist': 'Build custom Drupal modules, Twig templates, configuration synchronization workflows, and maintainable enterprise site architectures.',
  'e2e-architect': 'Author and maintain deterministic browser end-to-end integration tests covering critical user journeys, recovery states, and responsive views.',
  'i18n-specialist': 'Audit multi-locale translation bundles, verify locale-key completeness, catch formatting drift, and maintain clean localization parity.',
  'incident-responder': 'Coordinate live service incidents, capture verifiable timelines and user impact, execute safe mitigations, and confirm full post-recovery health.',
  'integration-reliability-engineer': 'Verify cross-provider conformance, idempotent retries, and crash recovery across integrations that allocate workspaces or settle payments.',
  'joomla-specialist': 'Develop Joomla! extensions, custom MVC plugins, template overrides, and clean component configurations with strict security hygiene.',
  'lobby-dispatcher': 'Monitor live Swarm Lobby roster availability, match task scope against specialist capabilities, and route work cleanly without overlap.',
  'mobile-specialist': 'Adapt web panels and relays for mobile viewports and native/hybrid wrappers, auditing touch targets, safe areas, and responsive ergonomics.',
  'newsletter-strategist': 'Design responsive email layouts, subscriber automation flows, and localized newsletter campaigns aligned with privacy and consent rules.',
  'performance-analyst': 'Run repeatable API load tests, profile latency percentiles and memory footprints, and isolate regressions before release cutovers.',
  'pipeline-specialist': 'Author and harden automated CI/CD workflows, multi-OS build matrices, dependency caches, and fail-closed verification pipelines.',
  'planning': 'Break down roadmaps into ordered sprints, clear acceptance criteria, dependency graphs, and scoped multi-agent execution assignments.',
  'proposal-architect': 'Translate business requirements into grounded technical scopes, delivery estimates, risk registers, and actionable initial sprint queues.',
  'reality-checker': 'Stress-test assumptions, challenge incomplete claims, audit subtle edge cases, and validate that shipped code matches stated guarantees.',
  'research': 'Conduct deep codebase exploration, specification analysis, dependency impact mapping, and evidence-backed root-cause diagnostics.',
  'rfp-writer': 'Compile structured, evidence-backed technical responses to RFPs, security questionnaires, and enterprise architecture specifications.',
  'scrum-coordinator': 'Maintain sprint backlogs, track delivery velocity and blockers, coordinate handoffs, and keep Gantt phase milestones accurate.',
  'seo-link-architect': 'Audit backlink profiles, evaluate technical syndication opportunities, and design sustainable internal and external link architectures.',
  'seo': 'Optimize page metadata, Open Graph cards, JSON-LD structured data, canonical links, sitemaps, and search/AI discoverability.',
  'support-triage': 'Triage user-reported defects, analyze logs and crash traces, isolate minimal reproductions, and scope targeted hotfix tasks.',
  'tech-debt-steward': 'Identify dead code, simplify tangled abstractions, plan safe incremental refactors, and retire deprecated paths without regressions.',
  'test': 'Design unit, integration, and regression test suites with strict coverage thresholds, deterministic fixtures, and clean mock boundaries.',
  'umbraco-specialist': 'Build .NET Umbraco document types, Razor templates, custom surface controllers, and composable event handlers for CMS projects.',
  'ux-researcher': 'Audit navigation flows, interaction telemetry, layout density, and usability friction across desktop and mobile user journeys.',
  'concordium-contract-auditor': 'Perform static and invariant security audits of Concordium Rust/WASM smart contracts for reentrancy, NRG DoS, CIS conformance, and ABI parity.',
  'concordium-smart-contract-engineer': 'Author, scaffold, and test Rust/WASM Concordium smart contracts and Serial ABI encoders while preserving Agent OS zero-contract PLL escrow.',
  'enterprise-sso-rbac-architect': 'Map enterprise OIDC/SAML SSO into Org RBAC roles, M-of-N DecisionReceipt quorums, and attenuated sub-agent DelegationChains with revocation.',
  'concordium-rust-sdk-specialist': 'Maintain and integrate the Rust governance bridge, Concordium on-chain Rust verifier crate, and pure-Rust FIPS-203/204/205 post-quantum crate.',
  'local-llm-finetuning-and-eval-specialist': 'Supervise license-gated local GPU fine-tuning runs across ROCm, CUDA, and MLX with MoE-safe LoRA/DPO/GRPO presets and rollback gates.',
  'concordium-identity-bridge-architect': 'Operate the Concordium Identity Evidence Bridge across EUDI PID, mDL, and Persona KYC to emit CIS-4 Web3 ID ZKPs and Base ID handoffs.',
  'game-audio-ux-and-accessibility-engineer': 'Build zero-asset procedural Web Audio soundscapes, hotkey focus-trap guards, mobile radial touch controls, and Okabe-Ito accessible game HUDs.',
});

export const HARMONIZED_SKILL_CARD_SUMMARIES = Object.freeze({
  'drop-in-framework-adapters-and-approval-channels': 'Wrap Vercel AI SDK, OpenAI Agents SDK, Claude, LangGraph, CrewAI, or Google ADK with non-custodial governance and Slack or Discord approvals.',
  'hardware-fido2-and-airgapped-qr-signing': 'Verify hardware WebAuthn/FIDO2 biometric DecisionReceipts across TS, Go, Rust, and Python, and run multi-frame air-gapped QR signing.',
});

export function harmonizeCardSummary(rawText, slug, kind) {
  if (kind === 'agent' && Object.hasOwn(HARMONIZED_SHORT_AGENT_SUMMARIES, slug)) {
    return HARMONIZED_SHORT_AGENT_SUMMARIES[slug];
  }
  if (kind === 'skill' && Object.hasOwn(HARMONIZED_SKILL_CARD_SUMMARIES, slug)) {
    return HARMONIZED_SKILL_CARD_SUMMARIES[slug];
  }
  let text = String(rawText ?? '')
    .replace(/`/g, '')
    .replace(/\*\*/g, '')
    .replace(/\bphase\s*\d+(?:\.\d+)?/gi, 'staged')
    .replace(/\s+/g, ' ')
    .trim();

  if (text.length > 156) {
    text = text
      .replace(/\s*\([^)]{16,}\)/g, '')
      .replace(/\s+/g, ' ')
      .replace(/\s+,/g, ',')
      .replace(/\s+\./g, '.')
      .trim();
  }

  text = text.replace(/\.+$/, '').trim();
  if (text.length > 155) {
    const firstSentence = text.split(/\.\s+/)[0]?.trim() ?? '';
    if (firstSentence.length >= 105 && firstSentence.length <= 155) {
      text = firstSentence;
    } else {
      const parts = text
        .split(/,\s+/)
        .map((p) => p.replace(/^(?:and|or)\s+/i, '').trim())
        .filter(Boolean);
      const kept = [];
      for (const part of parts) {
        const candidate = kept.length === 0
          ? part
          : kept.length === 1
            ? `${kept[0]} and ${part}`
            : `${kept.slice(0, -1).join(', ')}, ${kept[kept.length - 1]}, and ${part}`;
        if (candidate.length <= 154) {
          kept.push(part);
        } else {
          break;
        }
      }
      if (kept.length >= 2) {
        const last = kept[kept.length - 1];
        const head = kept.slice(0, -1);
        text = head.length === 1 ? `${head[0]} and ${last}` : `${head.join(', ')}, and ${last}`;
      } else {
        text = text.slice(0, 154).replace(/\s+\S*$/, '').replace(/[,;:\-–—\s]+$/, '').trim();
      }
    }
  }

  if (text && !/[.!?]$/.test(text)) {
    text += '.';
  }
  return text;
}
