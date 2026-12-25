#!/usr/bin/env npx tsx
// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 41 Sprint 41.0.2 — Deterministic Canonical Website Catalog Generator.
 *
 * Reads ONLY canonical repository sources:
 *   - agent-os-panel/agents-list.json (or agent-os/sub-agents/agents-list.json after DEL-08)
 *   - agent-os/sub-agents/agents/*.md (presence check only; NEVER emits system prompts)
 *   - agent-os/sub-agents/skills/README.md + agent-os/sub-agents/skills/<slug>/SKILL.md
 *   - agent-os-panel/presets.json (or agent-os/sub-agents/presets.json after DEL-08)
 *
 * Emits:
 *   - apps/website/catalog/{agents,skills,teams}.json (approved public fields only)
 *   - apps/website/catalog/index.html & apps/website/catalog/catalog.js
 *   - apps/website/agents/index.html + 142 pages apps/website/agents/<slug>/index.html
 *   - apps/website/skills/index.html + 142 pages apps/website/skills/<slug>/index.html
 *   - apps/website/teams/index.html  +  31 pages apps/website/teams/<slug>/index.html
 *
 * Explicit discrepancy handling (content-and-claim-sources.md):
 *   - Separates `assignedAgents` (from agents-list.json) from `relatedRoles` (from skills/README.md).
 *   - Resolves `create-loop` and `train` cleanly (zero default assignments, related roles preserved).
 *   - Resolves `compliance` on `audit-trail-verification` and `review-reception` as a plain
 *     descriptive search tag (never emits a broken /agents/compliance/ link and never implies
 *     runtime authority).
 *   - Strictly excludes sample Lobby agents (Nordic Shopper, Scout, Ledger, Proof) and all
 *     system prompts / internal configuration.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..', '..');
const WEBSITE_DIR = join(REPO_ROOT, 'apps', 'website');
const SITE_ORIGIN = 'https://agent-os-protocol.com';
const GH_BLOB_BASE = 'https://github.com/ronnikc/agent-os-protocol/blob/main';

const FORBIDDEN_SAMPLE_SLUGS = new Set(['nordic-shopper', 'scout', 'ledger', 'proof']);

interface RawAgent {
  slug: string;
  name: string;
  scope: string;
  cohort: string;
  keywords?: string[];
  skills?: string[];
}

interface RawPreset {
  name: string;
  description: string;
  agents: string[];
}

interface PublicAgentRecord {
  slug: string;
  name: string;
  cohort: string;
  cohortLabel: string;
  scope: string;
  cardSummary: string;
  keywords: string[];
  assignedSkills: string[];
  teams: string[];
  url: string;
  sourceUrl: string;
}

interface PublicSkillRecord {
  slug: string;
  name: string;
  category: string;
  summary: string;
  cardSummary: string;
  assignedAgents: string[];
  relatedAgentRoles: string[];
  descriptiveRoleTags: string[];
  url: string;
  sourceUrl: string;
}

interface PublicTeamRecord {
  slug: string;
  name: string;
  description: string;
  members: Array<{ slug: string; name: string; url: string }>;
  memberCount: number;
  url: string;
  sourceUrl: string;
}

function esc(str: string): string {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function humanizeSlug(slug: string): string {
  return slug
    .split('-')
    .map((part) => {
      const upper = new Set(['ai', 'api', 'cbom', 'ccd', 'cdp', 'ci', 'cis', 'cli', 'cms', 'crm', 'did', 'dpo', 'e2e', 'eudi', 'eu', 'fido2', 'grpo', 'ha', 'http', 'id', 'ide', 'ioc', 'kb', 'kyc', 'llm', 'mcp', 'msv', 'noca', 'orpo', 'os', 'otel', 'pda', 'pii', 'pki', 'pll', 'pq', 'pqc', 'pr', 'pty', 'qa', 'qr', 'rag', 'rbac', 'rfp', 'rfq', 'rls', 'rocm', 'rpg', 'saas', 'sarif', 'sdk', 'seo', 'sft', 'siem', 'soc', 'sso', 'tls', 'ui', 'ux', 'vop', 'wasm', 'wcag', 'x401', 'x402', 'zkp']);
      if (upper.has(part.toLowerCase())) return part.toUpperCase();
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ');
}

function cohortLabel(cohort: string): string {
  switch (cohort) {
    case 'engineering': return 'Engineering & Architecture';
    case 'auditing': return 'Auditing, Security & Governance';
    case 'growth': return 'Growth, Strategy & Delivery';
    case 'cms': return 'CMS, Commerce & Domain';
    default: return humanizeSlug(cohort);
  }
}

const HARMONIZED_SHORT_AGENT_SUMMARIES: Record<string, string> = {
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
};

const HARMONIZED_SKILL_CARD_SUMMARIES: Record<string, string> = {
  'drop-in-framework-adapters-and-approval-channels': 'Wrap Vercel AI SDK, OpenAI Agents SDK, Claude, LangGraph, CrewAI, or Google ADK with non-custodial governance and Slack or Discord approvals.',
  'hardware-fido2-and-airgapped-qr-signing': 'Verify hardware WebAuthn/FIDO2 biometric DecisionReceipts across TS, Go, Rust, and Python, and run multi-frame air-gapped QR signing.',
};

function harmonizeCardSummary(rawText: string, slug: string, kind: 'agent' | 'skill'): string {
  if (kind === 'agent' && HARMONIZED_SHORT_AGENT_SUMMARIES[slug]) {
    return HARMONIZED_SHORT_AGENT_SUMMARIES[slug];
  }
  if (kind === 'skill' && HARMONIZED_SKILL_CARD_SUMMARIES[slug]) {
    return HARMONIZED_SKILL_CARD_SUMMARIES[slug];
  }
  let text = String(rawText ?? '')
    .replace(/`/g, '')
    .replace(/\*\*/g, '')
    .replace(/\bphase\s*\d+(?:\.\d+)?/gi, 'staged')
    .replace(/\s+/g, ' ')
    .trim();

  // Remove verbose parenthetical command/flag lists if the description is long
  if (text.length > 156) {
    text = text
      .replace(/\s*\([^)]{16,}\)/g, '')
      .replace(/\s+/g, ' ')
      .replace(/\s+,/g, ',')
      .replace(/\s+\./g, '.')
      .trim();
  }

  // Ensure crisp sentence-case start and single trailing period
  text = text.replace(/\.+$/, '').trim();
  if (text.length > 155) {
    // Prefer keeping complete first sentence if within target band
    const firstSentence = text.split(/\.\s+/)[0]?.trim() ?? '';
    if (firstSentence.length >= 105 && firstSentence.length <= 155) {
      text = firstSentence;
    } else {
      // Split on top-level commas and rebuild a natural grammatically complete list
      const parts = text
        .split(/,\s+/)
        .map((p) => p.replace(/^(?:and|or)\s+/i, '').trim())
        .filter(Boolean);
      const kept: string[] = [];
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
        const last = kept[kept.length - 1]!;
        const head = kept.slice(0, -1);
        text = head.length === 1 ? `${head[0]} and ${last}` : `${head.join(', ')}, and ${last}`;
      } else {
        // Fallback: trim cleanly on a word boundary before 154 chars
        text = text.slice(0, 154).replace(/\s+\S*$/, '').replace(/[,;:\-–—\s]+$/, '').trim();
      }
    }
  }

  if (text && !/[.!?]$/.test(text)) {
    text += '.';
  }
  return text;
}

function resolveCanonicalDataFile(filename: string): string {
  const relocated = join(REPO_ROOT, 'agent-os', 'sub-agents', filename);
  if (existsSync(relocated)) return relocated;
  throw new Error(`Canonical catalog file missing: ${relocated}`);
}

function parseSkillsReadme(readmeText: string): Map<string, { category: string; summary: string; citedRoles: string[] }> {
  const map = new Map<string, { category: string; summary: string; citedRoles: string[] }>();
  let currentCategory = 'General';
  for (const rawLine of readmeText.split(/\r?\n/)) {
    const line = rawLine.trim();
    const catMatch = /^###\s+(.+?)\s*\(\d+\)\s*$/.exec(line);
    if (catMatch) {
      currentCategory = catMatch[1].trim();
      continue;
    }
    if (!line.startsWith('| `')) continue;
    const cols = line.split('|').slice(1, -1).map((c) => c.trim());
    if (cols.length < 4) continue;
    const slugMatch = /^`([a-z0-9-]+)`$/.exec(cols[0]);
    if (!slugMatch) continue;
    const slug = slugMatch[1];
    const summary = cols[2].replace(/`/g, '').trim();
    const citedRoles = [...cols[3].matchAll(/`([a-z0-9-]+)`/g)].map((m) => m[1]);
    map.set(slug, { category: currentCategory, summary, citedRoles });
  }
  return map;
}

function extractSkillHeaderMeta(skillMdPath: string, slug: string): { title: string; frontmatterAgents: string[] } {
  const text = readFileSync(skillMdPath, 'utf8');
  // Read strictly top metadata lines only (never workflow instructions)
  const head = text.split(/\r?\n/).slice(0, 12).join('\n');
  const titleMatch = /^Title:\s*(.+)$/m.exec(head) || /^#\s+(.+)$/m.exec(head);
  const agentsMatch = /^Agents:\s*(.+)$/m.exec(head);
  const frontmatterAgents = agentsMatch
    ? agentsMatch[1]
        .split(',')
        .map((s) => s.trim().replace(/^`|`$/g, ''))
        .filter((s) => /^[a-z0-9-]+$/i.test(s) && s.toLowerCase() !== 'all')
    : [];
  return {
    title: titleMatch ? titleMatch[1].trim() : humanizeSlug(slug),
    frontmatterAgents,
  };
}

function renderBrandSvg(): string {
  return `<svg aria-hidden="true" viewBox="0 0 24 24" width="28" height="28">
          <defs>
            <linearGradient id="p41-g1" x1="0%" y1="100%" x2="100%" y2="0%"><stop offset="0%" stop-color="#00E5D4"/><stop offset="100%" stop-color="#318CFF"/></linearGradient>
            <linearGradient id="p41-g2" x1="0%" y1="100%" x2="100%" y2="0%"><stop offset="0%" stop-color="#318CFF"/><stop offset="100%" stop-color="#9B5CFF"/></linearGradient>
            <linearGradient id="p41-g3" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="#9B5CFF"/><stop offset="100%" stop-color="#C85BFF"/></linearGradient>
            <linearGradient id="p41-g4" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="#00E5D4"/><stop offset="100%" stop-color="#00C0B0"/></linearGradient>
          </defs>
          <path d="M 6.5,19.5 L 2.5,12.5 L 6.8,12.5 L 9.3,16.8 Z" fill="url(#p41-g4)"/>
          <path d="M 2.5,11.5 L 6.5,4.5 L 9.3,7.2 L 6.8,11.5 Z" fill="url(#p41-g1)"/>
          <path d="M 7.5,3.5 L 16.5,3.5 L 14.2,7.0 L 9.8,7.0 Z" fill="url(#p41-g2)"/>
          <path d="M 17.5,4.5 L 21.5,11.5 L 17.2,11.5 L 14.7,7.2 Z" fill="url(#p41-g3)"/>
          <path d="M 21.5,12.5 L 17.5,19.5 L 14.7,16.8 L 17.2,12.5 Z" fill="url(#p41-g2)"/>
          <path d="M 16.5,20.5 L 7.5,20.5 L 9.8,17.0 L 14.2,17.0 Z" fill="url(#p41-g1)"/>
          <path d="M 14.2,7.0 L 17.2,11.5 L 14.2,17.0 L 11.2,11.5 Z" fill="rgba(155, 92, 255, 0.15)" stroke="#9B5CFF" stroke-width="0.5"/>
        </svg>`;
}

function renderShellPage(opts: {
  title: string;
  description: string;
  canonicalPath: string;
  activeNav: string;
  bodyHtml: string;
  extraScript?: string;
}): string {
  const navItems: Array<{ id: string; label: string; href: string; external?: boolean }> = [
    { id: 'features', label: 'Features', href: '/features/' },
    { id: 'catalog', label: 'Catalog', href: '/catalog/' },
    { id: 'quickstart', label: 'Quickstart', href: '/quickstart/' },
    { id: 'lobby', label: 'Lobby', href: 'https://lobby.agent-os-protocol.com/', external: true },
    { id: 'launch', label: 'Create', href: '/launch/' },
    { id: 'services', label: 'Services', href: '/services/' },
    { id: 'marketplace', label: 'Marketplace', href: '/marketplace/' },
    { id: 'resources', label: 'Resources', href: '/resources/' },
  ];

  const navLinks = navItems
    .map((item) => {
      const ext = item.external ? ' target="_blank" rel="noopener noreferrer"' : '';
      const curr = item.id === opts.activeNav ? ' aria-current="page"' : '';
      return `        <a href="${item.href}"${curr}${ext}>${esc(item.label)}</a>`;
    })
    .join('\n');

  const canonical = `${SITE_ORIGIN}${opts.canonicalPath}`;
  const cleanDesc = opts.description.replace(/\s+/g, ' ').trim();
  const metaDesc = cleanDesc.length <= 156 ? cleanDesc : `${cleanDesc.slice(0, 155).replace(/\s+\S*$/, '').replace(/[,;:\-–—\s]+$/, '')}…`;
  const catalogOgImg = `${SITE_ORIGIN}/images/og-catalog.png`;
  const catalogOgAlt = 'Agent OS Protocol 315-Record Canonical Catalog — 142 Specialist Agents, 142 Skills & 31 Teams';
  const jsonLd = JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    name: `${opts.title} | Agent OS Protocol`,
    url: canonical,
    description: metaDesc,
    image: catalogOgImg,
  });
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${esc(opts.title)} | Agent OS Protocol</title>
  <meta name="description" content="${esc(metaDesc)}">
  <link rel="canonical" href="${esc(canonical)}">
  <meta property="og:site_name" content="Agent OS Protocol">
  <meta property="og:locale" content="en_US">
  <meta property="og:type" content="website">
  <meta property="og:url" content="${esc(canonical)}">
  <meta property="og:title" content="${esc(opts.title)} | Agent OS Protocol">
  <meta property="og:description" content="${esc(metaDesc)}">
  <meta property="og:image" content="${catalogOgImg}">
  <meta property="og:image:secure_url" content="${catalogOgImg}">
  <meta property="og:image:type" content="image/png">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:image:alt" content="${esc(catalogOgAlt)}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:site" content="@VikingTechGuy">
  <meta name="twitter:creator" content="@VikingTechGuy">
  <meta name="twitter:title" content="${esc(opts.title)} | Agent OS Protocol">
  <meta name="twitter:description" content="${esc(metaDesc)}">
  <meta name="twitter:image" content="${catalogOgImg}">
  <meta name="twitter:image:alt" content="${esc(catalogOgAlt)}">
  <link rel="icon" href="/favicon.ico" sizes="any">
  <link rel="icon" type="image/png" sizes="32x32" href="/favicon-32x32.png">
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
  <link rel="manifest" href="/site.webmanifest">
  <meta name="theme-color" content="#080f1d">
  <script type="application/ld+json">${jsonLd}</script>
  <link rel="stylesheet" href="/shared/phase38-design-system.css">
  <link rel="stylesheet" href="/shared/site-shell.css">
</head>
<body>
  <a class="p38-skip-link" href="#main-content">Skip to main content</a>

  <header class="p41-site-header">
    <div class="p41-header-inner">
      <a class="p41-brand" href="/">
        ${renderBrandSvg()}
        <span class="p41-brand-text">Agent OS Protocol</span>
      </a>
      <nav class="p41-nav" aria-label="Primary navigation">
${navLinks}
      </nav>
      <div class="p41-header-actions">
        <a class="p41-github-link" href="https://github.com/ronnikc/agent-os-protocol" target="_blank" rel="noopener noreferrer">GitHub <span class="sr-only">(opens in a new tab)</span></a>
        <a class="p41-download-link" href="/download/">Download</a>
        <button id="p41-site-menu-btn" type="button" class="p41-menu-btn" aria-haspopup="dialog" aria-controls="p41-site-menu-dialog" aria-expanded="false">Site menu</button>
      </div>
    </div>
  </header>

  <dialog id="p41-site-menu-dialog" class="p41-menu-dialog" aria-labelledby="p41-menu-title">
    <div class="p41-menu-dialog-inner">
      <div class="p41-menu-head">
        <h2 id="p41-menu-title">Site menu</h2>
        <button type="button" class="p41-menu-close" data-p41-menu-close>Close</button>
      </div>
      <div>
        <p class="p41-menu-group-label">Primary destinations</p>
        <ul class="p41-menu-list">
          <li><a href="/">Home</a></li>
          <li><a href="/features/">Features</a></li>
          <li><a href="/catalog/"${opts.activeNav === 'catalog' ? ' aria-current="page"' : ''}>Catalog</a></li>
          <li><a href="/quickstart/">Quickstart</a></li>
          <li><a href="https://lobby.agent-os-protocol.com/" target="_blank" rel="noopener noreferrer">Lobby</a></li>
          <li><a href="/launch/">Create</a></li>
          <li><a href="/services/">Services</a></li>
          <li><a href="/marketplace/">Marketplace</a></li>
          <li><a href="/resources/">Resources</a></li>
          <li><a href="/download/">Download</a></li>
        </ul>
      </div>
      <div>
        <p class="p41-menu-group-label">Trust, Wallet &amp; News</p>
        <ul class="p41-menu-list">
          <li><a href="/trust/">Trust &amp; Evidence</a></li>
          <li><a href="/verify/">Offline Verifier</a></li>
          <li><a href="/wallet/">Agent Wallet</a></li>
          <li><a href="/news/">Release News</a></li>
          <li><a href="https://lobby.agent-os-protocol.com/panel/" target="_blank" rel="noopener noreferrer">Guest Panel</a></li>
          <li><a href="https://github.com/ronnikc/agent-os-protocol" target="_blank" rel="noopener noreferrer">GitHub</a></li>
        </ul>
      </div>
    </div>
  </dialog>

  <main id="main-content" class="p41-page">
${opts.bodyHtml}
  </main>

  <footer class="p41-site-footer">
    <div class="p41-footer-inner">
      <nav class="p41-footer-nav" aria-label="Footer navigation">
        <a href="/">Home</a>
        <a href="/features/">Features</a>
        <a href="/catalog/">Catalog</a>
        <a href="/agents/">Agents</a>
        <a href="/skills/">Skills</a>
        <a href="/teams/">Teams</a>
        <a href="/quickstart/">Quickstart</a>
        <a href="/download/">Download</a>
        <a href="/trust/">Trust</a>
        <a href="/wallet/">Wallet</a>
        <a href="/news/">News</a>
        <a href="/resources/">Resources</a>
        <a href="https://lobby.agent-os-protocol.com/" target="_blank" rel="noopener noreferrer">Public Lobby</a>
        <a href="https://github.com/ronnikc/agent-os-protocol" target="_blank" rel="noopener noreferrer">GitHub</a>
      </nav>
      <div class="p41-footer-meta">
        <span>Apache-2.0 open source · Browse only · $0 default · Copyright © 2026 R Digital</span>
        <a class="p41-footer-credit" href="https://r-digital.tech/" target="_blank" rel="noopener noreferrer">
          <img src="/images/r-digital-logo.svg" alt="" width="22" height="22">
          <span>Powered by R Digital</span>
        </a>
      </div>
    </div>
  </footer>
  <script type="module" src="/shared/site-shell.js"></script>${opts.extraScript ? `\n  <script type="module" src="${opts.extraScript}"></script>` : ''}
</body>
</html>
`;
}

function writeOut(relPath: string, content: string): void {
  const full = join(WEBSITE_DIR, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

function main(): void {
  const agentsListPath = resolveCanonicalDataFile('agents-list.json');
  const presetsPath = resolveCanonicalDataFile('presets.json');
  const agentsDir = join(REPO_ROOT, 'agent-os', 'sub-agents', 'agents');
  const skillsDir = join(REPO_ROOT, 'agent-os', 'sub-agents', 'skills');
  const skillsReadmePath = join(skillsDir, 'README.md');

  const rawAgentsJson = JSON.parse(readFileSync(agentsListPath, 'utf8')) as { agents: RawAgent[] };
  const rawPresetsJson = JSON.parse(readFileSync(presetsPath, 'utf8')) as Record<string, RawPreset>;
  const skillIndex = parseSkillsReadme(readFileSync(skillsReadmePath, 'utf8'));

  const agentSlugSet = new Set(rawAgentsJson.agents.map((a) => a.slug));
  for (const a of rawAgentsJson.agents) {
    if (FORBIDDEN_SAMPLE_SLUGS.has(a.slug.toLowerCase())) {
      throw new Error(`Sample agent contaminated canonical catalog: ${a.slug}`);
    }
    const mdFile = join(agentsDir, `${a.slug}.md`);
    if (!existsSync(mdFile)) {
      throw new Error(`Agent definition missing on disk for slug: ${a.slug}`);
    }
  }

  // Reverse map: agent slug -> team slugs
  const agentToTeams = new Map<string, string[]>();
  const teams: PublicTeamRecord[] = Object.entries(rawPresetsJson)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([slug, preset]) => {
      const members = (preset.agents || []).map((memberSlug) => {
        const found = rawAgentsJson.agents.find((a) => a.slug === memberSlug);
        if (!found) throw new Error(`Team preset ${slug} references unknown agent slug: ${memberSlug}`);
        const list = agentToTeams.get(memberSlug) ?? [];
        list.push(slug);
        agentToTeams.set(memberSlug, list);
        return { slug: found.slug, name: found.name, url: `/agents/${found.slug}/` };
      });
      return {
        slug,
        name: preset.name,
        description: preset.description,
        members,
        memberCount: members.length,
        url: `/teams/${slug}/`,
        sourceUrl: `${GH_BLOB_BASE}/agent-os/sub-agents/presets.json`,
      };
    });

  // Reverse map: skill slug -> default-assigned agent slugs (from agents-list.json)
  const skillToAssignedAgents = new Map<string, string[]>();
  for (const a of rawAgentsJson.agents) {
    for (const sk of a.skills || []) {
      const list = skillToAssignedAgents.get(sk) ?? [];
      list.push(a.slug);
      skillToAssignedAgents.set(sk, list);
    }
  }

  const agents: PublicAgentRecord[] = [...rawAgentsJson.agents]
    .sort((a, b) => a.slug.localeCompare(b.slug))
    .map((a) => ({
      slug: a.slug,
      name: a.name,
      cohort: a.cohort,
      cohortLabel: cohortLabel(a.cohort),
      scope: a.scope,
      cardSummary: harmonizeCardSummary(a.scope, a.slug, 'agent'),
      keywords: (a.keywords || []).slice(0, 12),
      assignedSkills: [...(a.skills || [])].sort(),
      teams: (agentToTeams.get(a.slug) ?? []).sort(),
      url: `/agents/${a.slug}/`,
      sourceUrl: `${GH_BLOB_BASE}/agent-os/sub-agents/agents/${a.slug}.md`,
    }));

  const agentNameBySlug = new Map(agents.map((a) => [a.slug, a.name]));
  const teamNameBySlug = new Map(teams.map((t) => [t.slug, t.name]));

  // Build skills strictly from on-disk SKILL.md directories cross-checked with README.md
  const diskSkillSlugs = readdirSync(skillsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(skillsDir, d.name, 'SKILL.md')))
    .map((d) => d.name)
    .sort();

  const skills: PublicSkillRecord[] = diskSkillSlugs.map((slug) => {
    const meta = skillIndex.get(slug);
    const headerMeta = extractSkillHeaderMeta(join(skillsDir, slug, 'SKILL.md'), slug);
    const assignedAgents = [...new Set(skillToAssignedAgents.get(slug) ?? [])].sort();
    const assignedSet = new Set(assignedAgents);
    const cited = [...new Set([...(meta?.citedRoles ?? []), ...headerMeta.frontmatterAgents])];
    const relatedAgentRoles: string[] = [];
    const descriptiveRoleTags: string[] = [];
    for (const roleRef of cited) {
      if (assignedSet.has(roleRef)) continue;
      if (agentSlugSet.has(roleRef)) {
        relatedAgentRoles.push(roleRef);
      } else {
        // Explicit resolution for descriptive tags without a matching agent profile (e.g. `compliance`)
        descriptiveRoleTags.push(roleRef);
      }
    }
    const rawSummary = meta?.summary ?? `Bundled workflow skill for ${humanizeSlug(slug)}.`;
    return {
      slug,
      name: headerMeta.title,
      category: meta?.category ?? 'Bundled Skill',
      summary: rawSummary,
      cardSummary: harmonizeCardSummary(rawSummary, slug, 'skill'),
      assignedAgents,
      relatedAgentRoles: [...new Set(relatedAgentRoles)].sort(),
      descriptiveRoleTags: [...new Set(descriptiveRoleTags)].sort(),
      url: `/skills/${slug}/`,
      sourceUrl: `${GH_BLOB_BASE}/agent-os/sub-agents/skills/${slug}/SKILL.md`,
    };
  });

  const skillNameBySlug = new Map(skills.map((s) => [s.slug, s.name]));

  // Write canonical public JSON files (approved fields only; zero system prompts)
  writeOut('catalog/agents.json', JSON.stringify({
    schema: 'agent-os-public-catalog-agents/v1',
    count: agents.length,
    items: agents,
  }, null, 2) + '\n');

  writeOut('catalog/skills.json', JSON.stringify({
    schema: 'agent-os-public-catalog-skills/v1',
    count: skills.length,
    items: skills,
  }, null, 2) + '\n');

  writeOut('catalog/teams.json', JSON.stringify({
    schema: 'agent-os-public-catalog-teams/v1',
    count: teams.length,
    items: teams,
  }, null, 2) + '\n');

  // Generate 142 individual Agent detail pages (/agents/<slug>/index.html)
  for (const agent of agents) {
    const skillLinksHtml = agent.assignedSkills.length > 0
      ? agent.assignedSkills
          .map((sk) => `<li><a href="/skills/${esc(sk)}/">${esc(skillNameBySlug.get(sk) ?? sk)}</a> <span class="p38-muted">(${esc(sk)})</span></li>`)
          .join('\n')
      : '<li class="p38-muted">No default bundled skills assigned.</li>';

    const teamLinksHtml = agent.teams.length > 0
      ? agent.teams
          .map((tm) => `<li><a href="/teams/${esc(tm)}/">${esc(teamNameBySlug.get(tm) ?? tm)}</a></li>`)
          .join('\n')
      : '<li class="p38-muted">Available individually or inside custom team compositions.</li>';

    const bodyHtml = `    <nav class="p41-breadcrumbs" aria-label="Breadcrumb">
      <a href="/">Home</a> <span aria-hidden="true">/</span>
      <a href="/catalog/?tab=agents">Catalog</a> <span aria-hidden="true">/</span>
      <a href="/agents/">Agents</a> <span aria-hidden="true">/</span>
      <span aria-current="page">${esc(agent.name)}</span>
    </nav>

    <section class="p41-page-hero">
      <div class="p41-meta-row">
        <span class="p41-tag mint">Specialist Agent</span>
        <span class="p41-tag">${esc(agent.cohortLabel)}</span>
        <span class="p41-tag">Browse only · $0</span>
      </div>
      <h1 class="p38-h1">${esc(agent.name)}</h1>
      <p>${esc(agent.scope)}</p>
      <p class="p38-muted">Slug: <code>${esc(agent.slug)}</code> · Canonical public profile (zero system prompts or private workspace configuration exposed).</p>
      <div class="p41-cta-row">
        <a class="p41-btn-primary" href="/launch/">Create Custom Job With This Role</a>
        <a class="p41-btn-secondary" href="${esc(agent.sourceUrl)}" target="_blank" rel="noopener noreferrer">Inspect Source on GitHub</a>
        <a class="p41-btn-secondary" href="/catalog/?tab=agents">Back to Catalog</a>
      </div>
    </section>

    <div class="p41-grid">
      <section class="p41-card">
        <h2 class="p38-h2">Assigned Bundled Skills (${agent.assignedSkills.length})</h2>
        <p class="p38-muted">Skills explicitly assigned to <code>${esc(agent.slug)}</code> in the canonical catalog.</p>
        <ul>${skillLinksHtml}</ul>
      </section>

      <section class="p41-card">
        <h2 class="p38-h2">Curated Team Presets (${agent.teams.length})</h2>
        <p class="p38-muted">Multi-agent team presets that include this specialist.</p>
        <ul>${teamLinksHtml}</ul>
      </section>

      <section class="p41-card">
        <h2 class="p38-h2">Discovery Keywords</h2>
        <div class="p41-meta-row">
          ${agent.keywords.map((k) => `<span class="p41-tag">${esc(k)}</span>`).join('')}
        </div>
        <p class="p38-muted">Use your own local or cloud model (BYO model). Agent authority is always bounded by owner-approved Spend Control policies.</p>
      </section>
    </div>`;

    writeOut(`agents/${agent.slug}/index.html`, renderShellPage({
      title: `${agent.name} — Specialist Agent`,
      description: `${agent.name} (${agent.cohortLabel}): ${agent.scope}`,
      canonicalPath: agent.url,
      activeNav: 'catalog',
      bodyHtml,
    }));
  }

  // Generate 142 individual Skill detail pages (/skills/<slug>/index.html)
  for (const skill of skills) {
    const assignedHtml = skill.assignedAgents.length > 0
      ? skill.assignedAgents
          .map((ag) => `<li><a href="/agents/${esc(ag)}/">${esc(agentNameBySlug.get(ag) ?? ag)}</a> <span class="p38-muted">(${esc(ag)})</span></li>`)
          .join('\n')
      : '<li class="p38-muted">Not assigned by default to a roster role — invoked explicitly by workflow or command.</li>';

    const relatedHtml = skill.relatedAgentRoles.length > 0
      ? skill.relatedAgentRoles
          .map((ag) => `<li><a href="/agents/${esc(ag)}/">${esc(agentNameBySlug.get(ag) ?? ag)}</a> <span class="p38-muted">(related role in skills index; not default-assigned)</span></li>`)
          .join('\n')
      : '';

    const tagsHtml = skill.descriptiveRoleTags.length > 0
      ? skill.descriptiveRoleTags
          .map((tag) => `<li><span class="p41-tag amber">${esc(tag)}</span> <span class="p38-muted">Descriptive search tag only — no dedicated agent profile slug; does not grant runtime authority.</span></li>`)
          .join('\n')
      : '';

    const bodyHtml = `    <nav class="p41-breadcrumbs" aria-label="Breadcrumb">
      <a href="/">Home</a> <span aria-hidden="true">/</span>
      <a href="/catalog/?tab=skills">Catalog</a> <span aria-hidden="true">/</span>
      <a href="/skills/">Skills</a> <span aria-hidden="true">/</span>
      <span aria-current="page">${esc(skill.name)}</span>
    </nav>

    <section class="p41-page-hero">
      <div class="p41-meta-row">
        <span class="p41-tag purple">Bundled Skill</span>
        <span class="p41-tag">${esc(skill.category)}</span>
        <span class="p41-tag">Apache-2.0</span>
      </div>
      <h1 class="p38-h1">${esc(skill.name)}</h1>
      <p>${esc(skill.summary)}</p>
      <p class="p38-muted">Slug: <code>${esc(skill.slug)}</code> · Public summary only (raw workflow prompt templates stay in the open-source repository).</p>
      <div class="p41-cta-row">
        <a class="p41-btn-primary" href="${esc(skill.sourceUrl)}" target="_blank" rel="noopener noreferrer">View SKILL.md on GitHub</a>
        <a class="p41-btn-secondary" href="/catalog/?tab=skills">Back to Skills Catalog</a>
      </div>
    </section>

    <div class="p41-grid">
      <section class="p41-card">
        <h2 class="p38-h2">Assigned Agents (${skill.assignedAgents.length})</h2>
        <p class="p38-muted">Specialists carrying this skill by default in the canonical roster.</p>
        <ul>${assignedHtml}</ul>
      </section>

      <section class="p41-card">
        <h2 class="p38-h2">Related Roles &amp; Descriptive Tags</h2>
        <p class="p38-muted">Descriptive associations from the skills index are shown separately from default assignments and never confer runtime permissions.</p>
        ${relatedHtml || tagsHtml ? `<ul>${relatedHtml}${tagsHtml}</ul>` : '<p class="p38-muted">All related roles match the default assignments listed alongside this skill.</p>'}
      </section>
    </div>`;

    writeOut(`skills/${skill.slug}/index.html`, renderShellPage({
      title: `${skill.name} — Bundled Skill`,
      description: `${skill.name} (${skill.category}): ${skill.summary}`,
      canonicalPath: skill.url,
      activeNav: 'catalog',
      bodyHtml,
    }));
  }

  // Generate 31 individual Team Preset detail pages (/teams/<slug>/index.html)
  for (const team of teams) {
    const membersHtml = team.members
      .map((m) => {
        const ag = agents.find((a) => a.slug === m.slug);
        return `<article class="p41-card">
          <div class="p41-meta-row"><span class="p41-tag">${esc(ag?.cohortLabel ?? 'Specialist')}</span></div>
          <h3 class="p38-h3"><a href="${esc(m.url)}">${esc(m.name)}</a></h3>
          <p>${esc(ag?.scope ?? '')}</p>
        </article>`;
      })
      .join('\n');

    const bodyHtml = `    <nav class="p41-breadcrumbs" aria-label="Breadcrumb">
      <a href="/">Home</a> <span aria-hidden="true">/</span>
      <a href="/catalog/?tab=teams">Catalog</a> <span aria-hidden="true">/</span>
      <a href="/teams/">Teams</a> <span aria-hidden="true">/</span>
      <span aria-current="page">${esc(team.name)}</span>
    </nav>

    <section class="p41-page-hero">
      <div class="p41-meta-row">
        <span class="p41-tag mint">Curated Team Preset</span>
        <span class="p41-tag">${team.memberCount} Specialists</span>
        <span class="p41-tag">Browse only · $0</span>
      </div>
      <h1 class="p38-h1">${esc(team.name)}</h1>
      <p>${esc(team.description)}</p>
      <p class="p38-muted">Preset ID: <code>${esc(team.slug)}</code> · Run locally with your own model or inspect live rooms in the Public Lobby.</p>
      <div class="p41-cta-row">
        <a class="p41-btn-primary" href="/quickstart/">Run This Team Locally</a>
        <a class="p41-btn-secondary" href="/catalog/?tab=teams">Back to Team Presets</a>
      </div>
    </section>

    <section aria-labelledby="team-members-heading">
      <h2 id="team-members-heading" class="p38-h2">Included Specialists (${team.memberCount})</h2>
      <div class="p41-grid">${membersHtml}</div>
    </section>`;

    writeOut(`teams/${team.slug}/index.html`, renderShellPage({
      title: `${team.name} — Team Preset`,
      description: `${team.name} (${team.memberCount} specialists): ${team.description}`,
      canonicalPath: team.url,
      activeNav: 'catalog',
      bodyHtml,
    }));
  }

  // Generate directory index pages: /agents/index.html, /skills/index.html, /teams/index.html
  writeOut('agents/index.html', renderShellPage({
    title: `All ${agents.length} Specialist Agents`,
    description: `Browse all ${agents.length} canonical Agent OS Protocol specialist agents across engineering, auditing, growth, and CMS cohorts.`,
    canonicalPath: '/agents/',
    activeNav: 'catalog',
    bodyHtml: `    <section class="p41-page-hero">
      <span class="p38-eyebrow">Canonical Roster</span>
      <h1 class="p38-h1">${agents.length} Specialist Agents</h1>
      <p>Every specialist profile below is generated directly from canonical repository definitions with zero sample-team contamination and zero leaked system prompts.</p>
      <div class="p41-cta-row">
        <a class="p41-btn-primary" href="/catalog/?tab=agents">Search &amp; Filter Interactive Catalog</a>
        <a class="p41-btn-secondary" href="/skills/">Browse ${skills.length} Skills</a>
        <a class="p41-btn-secondary" href="/teams/">Browse ${teams.length} Teams</a>
      </div>
    </section>
    <div class="p41-grid">
      ${agents.map((a) => `<article class="p41-card"><div class="p41-meta-row"><span class="p41-tag mint">${esc(a.cohortLabel)}</span></div><h2 class="p38-h3"><a href="${esc(a.url)}">${esc(a.name)}</a></h2><p class="p41-card-desc">${esc(a.cardSummary)}</p><div class="p41-card-tags"><a class="p41-tag-btn is-slug" href="/catalog/?tab=agents&amp;q=${encodeURIComponent(a.slug)}">${esc(a.slug)}</a>${a.assignedSkills.slice(0, 3).map((sk) => `<a class="p41-tag-btn" href="/catalog/?tab=agents&amp;q=${encodeURIComponent(sk)}">${esc(sk)}</a>`).join('')}</div></article>`).join('\n      ')}
    </div>`,
  }));

  writeOut('skills/index.html', renderShellPage({
    title: `All ${skills.length} Bundled Skills`,
    description: `Browse all ${skills.length} canonical Agent OS Protocol bundled skills with explicit assigned-agent vs related-role distinctions.`,
    canonicalPath: '/skills/',
    activeNav: 'catalog',
    bodyHtml: `    <section class="p41-page-hero">
      <span class="p38-eyebrow">Canonical Skill Registry</span>
      <h1 class="p38-h1">${skills.length} Bundled Skills</h1>
      <p>Every skill page links to its open-source <code>SKILL.md</code> specification and distinguishes default-assigned agents from descriptive related roles.</p>
      <div class="p41-cta-row">
        <a class="p41-btn-primary" href="/catalog/?tab=skills">Search &amp; Filter Interactive Catalog</a>
        <a class="p41-btn-secondary" href="/agents/">Browse ${agents.length} Agents</a>
        <a class="p41-btn-secondary" href="/teams/">Browse ${teams.length} Teams</a>
      </div>
    </section>
    <div class="p41-grid">
      ${skills.map((s) => `<article class="p41-card"><div class="p41-meta-row"><span class="p41-tag purple">${esc(s.category)}</span></div><h2 class="p38-h3"><a href="${esc(s.url)}">${esc(s.name)}</a></h2><p class="p41-card-desc">${esc(s.cardSummary)}</p><div class="p41-card-tags"><a class="p41-tag-btn is-slug" href="/catalog/?tab=skills&amp;q=${encodeURIComponent(s.slug)}">${esc(s.slug)}</a>${[...s.assignedAgents, ...s.relatedAgentRoles, ...s.descriptiveRoleTags].slice(0, 3).map((ag) => `<a class="p41-tag-btn" href="/catalog/?tab=skills&amp;q=${encodeURIComponent(ag)}">${esc(ag)}</a>`).join('')}</div></article>`).join('\n      ')}
    </div>`,
  }));

  writeOut('teams/index.html', renderShellPage({
    title: `All ${teams.length} Curated Team Presets`,
    description: `Browse all ${teams.length} canonical Agent OS Protocol curated team presets and inspect every member specialist.`,
    canonicalPath: '/teams/',
    activeNav: 'catalog',
    bodyHtml: `    <section class="p41-page-hero">
      <span class="p38-eyebrow">Canonical Team Presets</span>
      <h1 class="p38-h1">${teams.length} Curated Team Presets</h1>
      <p>Multi-agent squads built from the ${agents.length}-specialist canonical roster. Every member slug is verified in CI.</p>
      <div class="p41-cta-row">
        <a class="p41-btn-primary" href="/catalog/?tab=teams">Search &amp; Filter Interactive Catalog</a>
        <a class="p41-btn-secondary" href="/agents/">Browse ${agents.length} Agents</a>
        <a class="p41-btn-secondary" href="/skills/">Browse ${skills.length} Skills</a>
      </div>
    </section>
    <div class="p41-grid">
      ${teams.map((t) => `<article class="p41-card"><div class="p41-meta-row"><span class="p41-tag mint">${t.memberCount} Specialists</span></div><h2 class="p38-h3"><a href="${esc(t.url)}">${esc(t.name)}</a></h2><p>${esc(t.description)}</p></article>`).join('\n      ')}
    </div>`,
  }));

  // Generate interactive /catalog/index.html + /catalog/catalog.js (with full no-JS static fallback)
  const catalogBody = `    <section class="p41-page-hero">
      <div class="p41-meta-row">
        <span class="p41-tag mint">Canonical Release Sources</span>
        <span class="p41-tag">${agents.length} Agents</span>
        <span class="p41-tag">${skills.length} Skills</span>
        <span class="p41-tag">${teams.length} Teams</span>
        <span class="p41-tag">Browse only · $0</span>
      </div>
      <h1 class="p38-h1">Canonical Agent, Skill &amp; Team Catalog</h1>
      <p>Search all <strong>${agents.length + skills.length + teams.length} verified records</strong> directly from repository sources. Filters sync to the URL so you can share links and return cleanly with browser Back. Illustrative homepage sample agents stay strictly outside this catalog.</p>
      <div class="p41-cta-row">
        <a class="p41-btn-secondary" href="/agents/">All ${agents.length} Agents Directory</a>
        <a class="p41-btn-secondary" href="/skills/">All ${skills.length} Skills Directory</a>
        <a class="p41-btn-secondary" href="/teams/">All ${teams.length} Teams Directory</a>
      </div>
    </section>

    <div class="p41-tablist" role="tablist" aria-label="Catalog sections">
      <button type="button" class="p41-tab" role="tab" id="cat-tab-agents" data-cat-tab="agents" aria-selected="true">Agents (${agents.length})</button>
      <button type="button" class="p41-tab" role="tab" id="cat-tab-skills" data-cat-tab="skills" aria-selected="false">Skills (${skills.length})</button>
      <button type="button" class="p41-tab" role="tab" id="cat-tab-teams" data-cat-tab="teams" aria-selected="false">Teams (${teams.length})</button>
    </div>

    <form id="p41-catalog-filters" class="p41-filter-bar" role="search" aria-label="Filter catalog">
      <div class="p41-field">
        <label for="p41-cat-q">Search name, slug, keyword, or tag</label>
        <input id="p41-cat-q" name="q" type="search" class="p41-input" placeholder="e.g. security, compliance, create-loop, concordium" autocomplete="off">
      </div>
      <div class="p41-field">
        <label for="p41-cat-group">Cohort / Category</label>
        <select id="p41-cat-group" name="group" class="p41-select">
          <option value="all">All groups</option>
        </select>
      </div>
      <div>
        <button id="p41-cat-clear" type="button" class="p41-btn-secondary">Clear filters</button>
      </div>
    </form>

    <p id="p41-cat-status" role="status" aria-live="polite" class="p38-muted">Showing canonical catalog records (${agents.length} agents, ${skills.length} skills, ${teams.length} teams).</p>

    <div id="p41-cat-results" class="p41-grid">
      ${agents.slice(0, 12).map((a) => `<article class="p41-card"><div class="p41-meta-row"><span class="p41-tag mint">${esc(a.cohortLabel)}</span></div><h2 class="p38-h3"><a href="${esc(a.url)}">${esc(a.name)}</a></h2><p class="p41-card-desc">${esc(a.cardSummary)}</p><div class="p41-card-tags"><span class="p41-tag-btn is-slug">${esc(a.slug)}</span>${a.assignedSkills.slice(0, 3).map((sk) => `<span class="p41-tag-btn">${esc(sk)}</span>`).join('')}</div></article>`).join('\n      ')}
    </div>

    <div id="p41-cat-pagination" class="p41-cta-row" aria-label="Catalog pagination">
      <button id="p41-cat-prev" type="button" class="p41-btn-secondary" hidden>Previous page</button>
      <span id="p41-cat-page-label" class="p38-muted" style="align-self:center;"></span>
      <button id="p41-cat-next" type="button" class="p41-btn-secondary" hidden>Next page</button>
    </div>

    <noscript>
      <section class="p41-card" style="margin-top:24px;">
        <h2 class="p38-h2">JavaScript is disabled — browse static directories directly</h2>
        <p>Every one of the ${agents.length + skills.length + teams.length} catalog records has a static HTML detail page:</p>
        <div class="p41-cta-row">
          <a class="p41-btn-primary" href="/agents/">Browse all ${agents.length} Agents</a>
          <a class="p41-btn-secondary" href="/skills/">Browse all ${skills.length} Skills</a>
          <a class="p41-btn-secondary" href="/teams/">Browse all ${teams.length} Teams</a>
        </div>
      </section>
    </noscript>`;

  writeOut('catalog/index.html', renderShellPage({
    title: `Catalog — ${agents.length} Agents, ${skills.length} Skills & ${teams.length} Teams`,
    description: `Searchable canonical catalog of ${agents.length} specialist agents, ${skills.length} bundled skills, and ${teams.length} curated team presets.`,
    canonicalPath: '/catalog/',
    activeNav: 'catalog',
    bodyHtml: catalogBody,
    extraScript: '/catalog/catalog.js',
  }));

  const catalogJs = `// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Interactive Phase 41 Catalog Explorer (/catalog/):
 *  - Loads canonical /catalog/{agents,skills,teams}.json with defensive R-23 unwrap.
 *  - Syncs tab, query, group filter, and page into URL search params so links are
 *    shareable and browser Back/Forward restores state seamlessly (W64-18).
 *  - Uses strictly DOM createElement + textContent (zero innerHTML).
 */

const PAGE_SIZE = 24;
const cache = { agents: null, skills: null, teams: null };
let state = { tab: 'agents', q: '', group: 'all', page: 1 };
let loading = false;

function unwrapItems(payload) {
  if (Array.isArray(payload)) return payload;
  return payload?.items ?? payload?.data ?? [];
}

function readStateFromUrl() {
  const params = new URLSearchParams(location.search);
  const rawTab = (params.get('tab') || 'agents').toLowerCase();
  const tab = ['agents', 'skills', 'teams'].includes(rawTab) ? rawTab : 'agents';
  const q = (params.get('q') || '').trim();
  const group = (params.get('group') || 'all').trim() || 'all';
  const page = Math.max(1, Number.parseInt(params.get('page') || '1', 10) || 1);
  return { tab, q, group, page };
}

function syncUrl(replace = false) {
  const params = new URLSearchParams();
  if (state.tab !== 'agents') params.set('tab', state.tab);
  if (state.q) params.set('q', state.q);
  if (state.group && state.group !== 'all') params.set('group', state.group);
  if (state.page > 1) params.set('page', String(state.page));
  const qs = params.toString();
  const next = '/catalog/' + (qs ? '?' + qs : '');
  if (replace) {
    history.replaceState(null, '', next);
  } else if (location.pathname + location.search !== next) {
    history.pushState(null, '', next);
  }
}

async function loadTabData(tab) {
  if (cache[tab]) return cache[tab];
  const res = await fetch('/catalog/' + tab + '.json', { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error('Unable to load ' + tab + ' catalog (HTTP ' + res.status + ')');
  const parsed = await res.json();
  cache[tab] = unwrapItems(parsed);
  return cache[tab];
}

function makeEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = String(text);
  return el;
}

function groupValue(tab, item) {
  if (tab === 'agents') return item.cohort || 'other';
  if (tab === 'skills') return item.category || 'Bundled Skill';
  return 'All teams';
}

function groupLabel(tab, item) {
  if (tab === 'agents') return item.cohortLabel || item.cohort || 'Specialist';
  if (tab === 'skills') return item.category || 'Bundled Skill';
  return (item.memberCount || 0) + ' Specialists';
}

function matchesQuery(tab, item, q) {
  if (!q) return true;
  const hay = [
    item.slug,
    item.name,
    item.scope,
    item.summary,
    item.description,
    item.cohort,
    item.cohortLabel,
    item.category,
    ...(item.keywords || []),
    ...(item.assignedSkills || []),
    ...(item.assignedAgents || []),
    ...(item.relatedAgentRoles || []),
    ...(item.descriptiveRoleTags || []),
    ...((item.members || []).map((m) => m.slug + ' ' + m.name)),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return q.toLowerCase().split(/\\s+/).every((tok) => hay.includes(tok));
}

function populateGroups(selectEl, tab, items) {
  const groups = new Map();
  for (const item of items) {
    const val = groupValue(tab, item);
    if (!groups.has(val)) groups.set(val, tab === 'agents' ? groupLabel(tab, item) : val);
  }
  selectEl.textContent = '';
  const allOpt = makeEl('option', '', tab === 'agents' ? 'All cohorts' : tab === 'skills' ? 'All categories' : 'All teams');
  allOpt.value = 'all';
  selectEl.appendChild(allOpt);
  if (tab !== 'teams') {
    for (const [val, label] of [...groups.entries()].sort((a, b) => a[1].localeCompare(b[1]))) {
      const opt = makeEl('option', '', label);
      opt.value = val;
      selectEl.appendChild(opt);
    }
  }
  selectEl.value = groups.has(state.group) ? state.group : 'all';
  if (selectEl.value !== state.group) state.group = 'all';
}

function renderCard(tab, item) {
  const card = makeEl('article', 'p41-card');
  const meta = makeEl('div', 'p41-meta-row');
  meta.appendChild(makeEl('span', tab === 'skills' ? 'p41-tag purple' : 'p41-tag mint', groupLabel(tab, item)));
  if (tab === 'skills' && (!item.assignedAgents || item.assignedAgents.length === 0)) {
    meta.appendChild(makeEl('span', 'p41-tag amber', 'Explicit invocation'));
  }
  card.appendChild(meta);

  const h = makeEl('h2', 'p38-h3');
  const a = makeEl('a', '', item.name);
  a.setAttribute('href', item.url);
  h.appendChild(a);
  card.appendChild(h);

  const desc = item.scope || item.summary || item.description || '';
  card.appendChild(makeEl('p', '', desc));

  const foot = makeEl('p', 'p38-muted', 'Slug: ' + item.slug);
  card.appendChild(foot);
  return card;
}

async function render(pushHistory = false) {
  const resultsEl = document.getElementById('p41-cat-results');
  const statusEl = document.getElementById('p41-cat-status');
  const qInput = document.getElementById('p41-cat-q');
  const groupSel = document.getElementById('p41-cat-group');
  const prevBtn = document.getElementById('p41-cat-prev');
  const nextBtn = document.getElementById('p41-cat-next');
  const pageLabel = document.getElementById('p41-cat-page-label');
  const clearBtn = document.getElementById('p41-cat-clear');
  if (!resultsEl || !statusEl) return;

  document.querySelectorAll('[data-cat-tab]').forEach((btn) => {
    const active = btn.dataset.catTab === state.tab;
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
    btn.disabled = loading;
  });

  if (qInput && qInput.value !== state.q) qInput.value = state.q;
  loading = true;
  if (prevBtn) prevBtn.disabled = true;
  if (nextBtn) nextBtn.disabled = true;
  if (clearBtn) clearBtn.disabled = true;

  try {
    const items = await loadTabData(state.tab);
    if (groupSel) populateGroups(groupSel, state.tab, items);

    const filtered = items.filter((item) => {
      if (state.group !== 'all' && groupValue(state.tab, item) !== state.group) return false;
      return matchesQuery(state.tab, item, state.q);
    });

    const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    if (state.page > totalPages) state.page = totalPages;
    const start = (state.page - 1) * PAGE_SIZE;
    const slice = filtered.slice(start, start + PAGE_SIZE);

    if (pushHistory) syncUrl(false);

    resultsEl.textContent = '';
    if (slice.length === 0) {
      const empty = makeEl('section', 'p41-card');
      empty.appendChild(makeEl('h2', 'p38-h3', 'No matches found'));
      empty.appendChild(
        makeEl(
          'p',
          '',
          'No ' + state.tab + ' matched "' + state.q + '". Clear filters or switch between Agents, Skills, and Teams.',
        ),
      );
      const reset = makeEl('button', 'p41-btn-secondary', 'Clear filters');
      reset.type = 'button';
      reset.addEventListener('click', () => {
        state = { ...state, q: '', group: 'all', page: 1 };
        void render(true);
      });
      empty.appendChild(reset);
      resultsEl.appendChild(empty);
      statusEl.textContent = '0 matching ' + state.tab + ' found.';
    } else {
      for (const item of slice) {
        resultsEl.appendChild(renderCard(state.tab, item));
      }
      statusEl.textContent =
        'Showing ' +
        (start + 1) +
        '–' +
        (start + slice.length) +
        ' of ' +
        filtered.length +
        ' ' +
        state.tab +
        (state.q ? ' matching "' + state.q + '"' : '') +
        '.';
    }

    if (prevBtn && nextBtn && pageLabel) {
      prevBtn.hidden = totalPages <= 1;
      nextBtn.hidden = totalPages <= 1;
      prevBtn.disabled = state.page <= 1;
      nextBtn.disabled = state.page >= totalPages;
      pageLabel.textContent = totalPages > 1 ? 'Page ' + state.page + ' of ' + totalPages : '';
    }
  } catch (err) {
    const msg = err?.response?.data?.error || err?.message || 'Catalog could not be loaded.';
    resultsEl.textContent = '';
    const errCard = makeEl('section', 'p41-card');
    errCard.setAttribute('role', 'alert');
    errCard.appendChild(makeEl('h2', 'p38-h3', 'Catalog load paused'));
    errCard.appendChild(makeEl('p', '', msg + ' You can browse the static /agents/, /skills/, and /teams/ directories directly.'));
    resultsEl.appendChild(errCard);
    statusEl.textContent = msg;
  } finally {
    loading = false;
    document.querySelectorAll('[data-cat-tab]').forEach((btn) => {
      btn.disabled = false;
    });
    if (clearBtn) clearBtn.disabled = false;
  }
}

document.addEventListener('DOMContentLoaded', () => {
  state = readStateFromUrl();

  document.querySelectorAll('[data-cat-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state = { tab: btn.dataset.catTab || 'agents', q: state.q, group: 'all', page: 1 };
      void render(true);
    });
  });

  const qInput = document.getElementById('p41-cat-q');
  const groupSel = document.getElementById('p41-cat-group');
  const clearBtn = document.getElementById('p41-cat-clear');
  const prevBtn = document.getElementById('p41-cat-prev');
  const nextBtn = document.getElementById('p41-cat-next');
  const form = document.getElementById('p41-catalog-filters');

  if (form) form.addEventListener('submit', (e) => e.preventDefault());
  if (qInput) {
    qInput.addEventListener('input', () => {
      state = { ...state, q: qInput.value.trim(), page: 1 };
      syncUrl(true);
      void render(false);
    });
  }
  if (groupSel) {
    groupSel.addEventListener('change', () => {
      state = { ...state, group: groupSel.value || 'all', page: 1 };
      void render(true);
    });
  }
  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      state = { ...state, q: '', group: 'all', page: 1 };
      void render(true);
    });
  }
  if (prevBtn) {
    prevBtn.addEventListener('click', () => {
      if (state.page > 1) {
        state = { ...state, page: state.page - 1 };
        void render(true);
      }
    });
  }
  if (nextBtn) {
    nextBtn.addEventListener('click', () => {
      state = { ...state, page: state.page + 1 };
      void render(true);
    });
  }

  window.addEventListener('popstate', () => {
    state = readStateFromUrl();
    void render(false);
  });

  void render(false);
});
`;

  if (!existsSync(join(WEBSITE_DIR, 'catalog/catalog.js'))) {
    writeOut('catalog/catalog.js', catalogJs);
  }

  console.log(
    `Built canonical website catalog: ${agents.length} agents, ${skills.length} skills, ${teams.length} teams (${agents.length + skills.length + teams.length} detail pages + 4 directory/hub pages + 3 JSON indices).`,
  );
}

main();
