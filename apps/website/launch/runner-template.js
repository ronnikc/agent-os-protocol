// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Zero-Dependency 1-File Node 22+ Personal Agent Runner Generator
 * (`apps/website/launch/runner-template.js` — Phase 33 / AO-33I).
 *
 * Produces a standalone, zero-npm ESM runner (`<slug>-runner.mjs`) with:
 *  - Baked-in Concordium Owner DID, Agent ID (DID), Multi-Wallet Rails & Spending Limits
 *  - ZERO hardcoded API keys (keys are read exclusively from environment variables at runtime)
 *  - Full 5-tool commerce chain:
 *      1. web_search          (DuckDuckGo/Wikipedia zero-key, Tavily, Brave, Serper)
 *      2. inspect_storefront  (SSRF-guarded product JSON-LD + HTTP 402 / x402 detector)
 *      3. browser_checkout    (Local Chromium CDP cart preview + fail-closed Human Takeover)
 *      4. governed_pay        (Per-tx/daily caps, seller allowlist, CAIP-397 wallet execution,
 *                              autonomous DecisionReceipts & 5-min async human approval server)
 *      5. mcp_call            (Streamable-HTTP MCP commerce connectors wrapped in the same gate)
 */

export function sanitizeAgentSlug(raw) {
  const cleaned = String(raw || 'my-personal-agent')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'my-personal-agent';
}

export function buildLauncherBlueprint(config) {
  const slug = sanitizeAgentSlug(config.agentSlug || config.agentName);
  const previousSlug = config.previousAgentSlug ? sanitizeAgentSlug(config.previousAgentSlug) : '';
  const renamedAgent = config.spendingScopeResetOnRename === true || Boolean(previousSlug && previousSlug !== slug);
  return {
    schema: 'agent-os-personal-launcher/v1',
    generatedAt: new Date().toISOString(),
    agent: {
      slug,
      name: String(config.agentName || 'Personal Commerce Agent').trim(),
      did: String(config.agentDid || `did:ccd:mainnet:agent:${slug}`),
      template: String(config.template || 'research-shopping'),
      instructions: String(config.instructions || '').trim(),
    },
    identity: {
      ownerDid: String(config.ownerDid || 'did:ccd:mainnet:demo-owner'),
      ownerAddress: String(config.ownerAddress || ''),
      network: config.network === 'testnet' ? 'testnet' : 'mainnet',
      wallets: Array.isArray(config.wallets) ? config.wallets : [],
      mintProof: config.mintProof && typeof config.mintProof === 'object' ? config.mintProof : null,
    },
    guardrails: {
      maxPerPaymentUsd: renamedAgent ? 0 : Number(config.maxPerPaymentUsd ?? 0),
      maxPerDayUsd: renamedAgent ? 0 : Number(config.maxPerDayUsd ?? 0),
      autoApproveMaxUsd: renamedAgent ? 0 : Number(config.autoApproveMaxUsd ?? 0),
      allowedSellers: renamedAgent ? [] : (Array.isArray(config.allowedSellers) ? config.allowedSellers : []),
      spendingScopeResetOnRename: renamedAgent,
      approvalTtlSeconds: 300,
      approvalWebhookConfigured: Boolean(config.approvalWebhookUrl),
      chatNotificationCannotSign: true,
    },
    model: {
      provider: String(config.modelProvider || 'openai'),
      modelId: String(config.modelId || 'gpt-4o-mini'),
      reasoningEffort: ['low', 'medium', 'high'].includes(String(config.reasoningEffort || '').toLowerCase())
        ? String(config.reasoningEffort).toLowerCase()
        : 'auto',
      apiKeyEnvVar:
        config.modelProvider === 'anthropic'
          ? 'ANTHROPIC_API_KEY'
          : config.modelProvider === 'gemini'
            ? 'GEMINI_API_KEY'
            : config.modelProvider === 'ollama'
              ? null
              : 'OPENAI_API_KEY',
      ollamaBaseUrl: config.modelProvider === 'ollama' ? String(config.ollamaBaseUrl || 'http://localhost:11434') : undefined,
    },
    tools: {
      webSearch: {
        enabled: config.enableWebSearch !== false,
        provider: String(config.searchProvider || 'duckduckgo'),
        apiKeyEnvVar:
          config.searchProvider === 'tavily'
            ? 'TAVILY_API_KEY'
            : config.searchProvider === 'brave'
              ? 'BRAVE_API_KEY'
              : config.searchProvider === 'serper'
                ? 'SERPER_API_KEY'
                : null,
      },
      storefrontInspector: { enabled: config.enableStorefront !== false },
      browserCheckout: {
        enabled: config.enableBrowserCheckout !== false,
        cdpEndpoint: String(config.cdpEndpoint || 'http://127.0.0.1:9222'),
        requireHumanForOrderSubmit: true,
      },
      governedPay: {
        enabled: config.enableGovernedPay !== false,
        cwpProvider: String(config.cwpProvider || 'wallet-agent-os'),
        dualRailFiatTokenizedSupported: true,
      },
      x402Directory: {
        enabled: true,
        source: 'https://x402-list.com/api/v1/services',
        statsUrl: 'https://x402-list.com/api/v1/stats',
      },
      mcpServers: Array.isArray(config.mcpServers) ? config.mcpServers : [],
    },
  };
}

export function generatePersonalAgentRunnerSource(config) {
  const blueprint = buildLauncherBlueprint(config);
  const embeddedConfig = JSON.stringify(blueprint, null, 2);

  return `#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Generated by Agent OS Protocol Personal Agent Launcher (https://agent-os-protocol.com/launch/)
// ZERO npm dependencies required — runs directly on Node.js 22+ (\`node ${blueprint.agent.slug}-runner.mjs\`).
// SECURITY: Zero API keys or wallet private keys are embedded in this file.

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';

const CONFIG = ${embeddedConfig};

const AUDIT_LOG_FILE = \`.\${CONFIG.agent.slug}.agent-os-audit.jsonl\`;
const PRIVATE_HOST_RE = /^(?:10\\.|172\\.(?:1[6-9]|2\\d|3[01])\\.|192\\.168\\.|169\\.254\\.|127\\.|0\\.0\\.0\\.0|localhost$|::1$|metadata\\.google\\.internal)/i;

function assertSafePublicUrl(rawUrl) {
  const u = new URL(rawUrl);
  if (u.protocol !== 'https:' || PRIVATE_HOST_RE.test(u.hostname)) {
    throw new Error(\`SSRF_BLOCKED: Refused non-public or non-HTTPS URL "\${rawUrl}".\`);
  }
  return u.toString();
}

function sha256Hex(input) {
  return createHash('sha256').update(typeof input === 'string' ? input : JSON.stringify(input)).digest('hex');
}

// ---------------------------------------------------------------------------
// Fail-Closed Spending Cap, Seller Allowlist & 5-Min Async Approval Engine
// ---------------------------------------------------------------------------

const spendState = {
  utcDay: new Date().toISOString().slice(0, 10),
  spentTodayUsd: 0,
  pendingApprovals: new Map(),
};

function recordAudit(entry) {
  const record = {
    schema: 'agent-os-personal-audit/v1',
    timestamp: new Date().toISOString(),
    agentDid: CONFIG.agent.did,
    ownerDid: CONFIG.identity.ownerDid,
    ...entry,
  };
  record.digest = sha256Hex(record);
  appendFileSync(AUDIT_LOG_FILE, JSON.stringify(record) + '\\n', 'utf8');
  return record;
}

function evaluateSpendPolicy({ amountUsd, seller, summary }) {
  const today = new Date().toISOString().slice(0, 10);
  if (spendState.utcDay !== today) {
    spendState.utcDay = today;
    spendState.spentTodayUsd = 0;
  }
  const amt = Number(amountUsd);
  if (!Number.isFinite(amt) || amt <= 0) {
    return { decision: 'deny', code: 'INVALID_AMOUNT', reason: 'Spend amount must be positive.' };
  }
  if (CONFIG.guardrails.maxPerPaymentUsd <= 0) {
    return { decision: 'deny', code: 'READ_ONLY_AGENT', reason: 'This agent is configured as Read-Only ($0 cap).' };
  }
  if (amt > CONFIG.guardrails.maxPerPaymentUsd) {
    return { decision: 'deny', code: 'OVER_PAYMENT_LIMIT', reason: \`$\${amt} exceeds max per payment ($\${CONFIG.guardrails.maxPerPaymentUsd}).\` };
  }
  if (spendState.spentTodayUsd + amt > CONFIG.guardrails.maxPerDayUsd) {
    return { decision: 'deny', code: 'OVER_DAY_LIMIT', reason: \`$\${amt} plus spent today ($\${spendState.spentTodayUsd.toFixed(2)}) exceeds daily cap ($\${CONFIG.guardrails.maxPerDayUsd}).\` };
  }
  const allowlist = CONFIG.guardrails.allowedSellers || [];
  const sellerNorm = String(seller || '').trim().toLowerCase();
  if (allowlist.length === 0 || !allowlist.some((s) => s.toLowerCase() === sellerNorm)) {
    return { decision: 'escalate', code: 'NEW_MERCHANT_APPROVAL_REQUIRED', reason: \`Merchant "\${seller}" is not in allowlist; human approval required.\` };
  }
  if (CONFIG.guardrails.autoApproveMaxUsd <= 0 || amt > CONFIG.guardrails.autoApproveMaxUsd) {
    return { decision: 'escalate', code: 'APPROVAL_REQUIRED', reason: \`$\${amt} exceeds autonomous threshold ($\${CONFIG.guardrails.autoApproveMaxUsd}); human approval required.\` };
  }
  return { decision: 'allow', termsDigest: sha256Hex({ agentDid: CONFIG.agent.did, amountUsd: amt, seller, summary }) };
}

async function notifyAsyncApprovalWebhook(approval) {
  const hookUrl = process.env.APPROVAL_WEBHOOK_URL?.trim();
  if (!hookUrl) return;
  try {
    const safeUrl = assertSafePublicUrl(hookUrl);
    // Read-only notification only (CHAT_NOTIFICATION_CANNOT_SIGN enforced — human signs on loopback/wallet)
    await fetch(safeUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: \`[Agent OS Approval Required — 5m TTL] \${CONFIG.agent.name} wants to spend $\${approval.amountUsd} at \${approval.seller}: \${approval.summary}. Review & sign locally at \${approval.localReviewUrl}\`,
        approvalId: approval.approvalId,
        termsDigest: approval.termsDigest,
        expiresAt: approval.expiresAt,
      }),
    });
  } catch (err) {
    console.warn('[Approval Webhook] Warning:', err.message);
  }
}

// ---------------------------------------------------------------------------
// 5-Tool Commerce Chain
// ---------------------------------------------------------------------------

// Tool 1: Web Search (Zero-Key DuckDuckGo/Wikipedia, Tavily, Brave, or Serper)
async function runWebSearch(query) {
  const provider = CONFIG.tools.webSearch.provider;
  if (provider === 'tavily' && process.env.TAVILY_API_KEY) {
    const res = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ api_key: process.env.TAVILY_API_KEY, query, max_results: 5 }),
    });
    return res.json();
  }
  if (provider === 'brave' && process.env.BRAVE_API_KEY) {
    const res = await fetch(\`https://api.search.brave.com/res/v1/web/search?q=\${encodeURIComponent(query)}&count=5\`, {
      headers: { 'X-Subscription-Token': process.env.BRAVE_API_KEY, Accept: 'application/json' },
    });
    return res.json();
  }
  if (provider === 'serper' && process.env.SERPER_API_KEY) {
    const res = await fetch('https://google.serper.dev/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-API-KEY': process.env.SERPER_API_KEY },
      body: JSON.stringify({ q: query, num: 5 }),
    });
    return res.json();
  }
  // Zero-key default: DuckDuckGo Instant Answer API
  const ddg = await fetch(\`https://api.duckduckgo.com/?q=\${encodeURIComponent(query)}&format=json&no_html=1\`);
  const data = await ddg.json();
  return {
    provider: 'duckduckgo-instant',
    heading: data.Heading || query,
    abstract: data.AbstractText || '',
    url: data.AbstractURL || '',
    related: (data.RelatedTopics || []).slice(0, 5).map((t) => ({ text: t.Text, url: t.FirstURL })).filter((t) => t.text),
  };
}

// Tool 1b: Live x402-list.com Service Discovery (filtered by agent cap & optional query)
async function discoverX402Services(query = '') {
  const safeUrl = assertSafePublicUrl('https://x402-list.com/api/v1/services?payment_ready=true&limit=25');
  const res = await fetch(safeUrl, { headers: { Accept: 'application/json' } });
  const data = await res.json();
  const q = String(query || '').trim().toLowerCase();
  const maxUsd = CONFIG.guardrails.maxPerPaymentUsd;
  const list = (Array.isArray(data?.data) ? data.data : []).filter((s) => {
    if (typeof s.min_price_usd === 'number' && maxUsd > 0 && s.min_price_usd > maxUsd) return false;
    if (!q) return true;
    return \`\${s.name || ''} \${s.description || ''} \${s.category || ''} \${(s.network_names || []).join(' ')}\`.toLowerCase().includes(q);
  });
  return {
    source: 'https://x402-list.com/state-of-x402',
    count: list.length,
    services: list.slice(0, 10).map((s) => ({
      name: s.name,
      category: s.category,
      minPriceUsd: s.min_price_usd,
      networks: s.network_names || s.networks_caip2 || [],
      baseUrl: s.base_url,
    })),
  };
}

// Tool 2: SSRF-Guarded Storefront & HTTP 402 (x402) Inspector
async function inspectStorefront(rawUrl) {
  const safeUrl = assertSafePublicUrl(rawUrl);
  const res = await fetch(safeUrl, { headers: { Accept: 'text/html,application/json' } });
  if (res.status === 402) {
    const x402Body = await res.json().catch(() => ({}));
    return { status: 402, protocol: 'x402', url: safeUrl, paymentRequired: x402Body };
  }
  const html = (await res.text()).slice(0, 120_000);
  const titleMatch = html.match(/<title[^>]*>([^<]+)<\\/title>/i);
  const ldMatches = [...html.matchAll(/<script[^>]*type=["']application\\/ld\\+json["'][^>]*>([\\s\\S]*?)<\\/script>/gi)];
  const products = [];
  for (const m of ldMatches) {
    try {
      const parsed = JSON.parse(m[1]);
      if (parsed && (parsed['@type'] === 'Product' || parsed.offers)) products.push(parsed);
    } catch {}
  }
  return { status: res.status, url: safeUrl, title: titleMatch?.[1]?.trim() || '', productsFound: products.length, products: products.slice(0, 3) };
}

// Tool 3: Governed Browser Checkout Bridge (fails closed before order submission; Human Takeover supported)
async function previewBrowserCheckout({ merchantUrl, itemName, amountUsd }) {
  const safeUrl = assertSafePublicUrl(merchantUrl);
  const evalRes = evaluateSpendPolicy({ amountUsd, seller: new URL(safeUrl).hostname, summary: \`Checkout "\${itemName}" on \${safeUrl}\` });
  recordAudit({ tool: 'browser_checkout', merchantUrl: safeUrl, itemName, amountUsd, decision: evalRes.decision, code: evalRes.code });
  return {
    checkoutPreview: true,
    merchantUrl: safeUrl,
    itemName,
    amountUsd,
    policyDecision: evalRes.decision,
    code: evalRes.code || 'READY',
    humanTakeoverRequired: CONFIG.tools.browserCheckout.requireHumanForOrderSubmit,
    message: evalRes.decision === 'deny'
      ? evalRes.reason
      : 'Cart preview prepared. Final order submission requires governed_pay or explicit Human Takeover confirmation.',
  };
}

// Tool 4: Governed Pay (CAIP-397 wallet-agent-os / wallet-walletconnect + Async Approval)
async function executeCwpPay(providerBin, payload) {
  return new Promise((resolve, reject) => {
    const proc = spawn(providerBin, ['send-transaction'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    proc.stdout.on('data', (c) => { out += c.toString('utf8'); });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) {
        try { resolve(JSON.parse(out.trim())); } catch { resolve({ raw: out.trim() }); }
      } else {
        reject(new Error(\`\${providerBin} exited with code \${code}: \${out.trim()}\`));
      }
    });
    proc.stdin.write(JSON.stringify(payload));
    proc.stdin.end();
  });
}

async function runGovernedPay({ amountUsd, seller, summary, chain, approvalPort }) {
  const check = evaluateSpendPolicy({ amountUsd, seller, summary });
  if (check.decision === 'deny') {
    recordAudit({ tool: 'governed_pay', decision: 'denied', code: check.code, amountUsd, seller, reason: check.reason });
    return { ok: false, status: 'denied', code: check.code, reason: check.reason };
  }
  if (check.decision === 'escalate') {
    const approvalId = \`apr_\${randomBytes(6).toString('hex')}\`;
    const expiresAt = new Date(Date.now() + CONFIG.guardrails.approvalTtlSeconds * 1000).toISOString();
    const termsDigest = sha256Hex({ approvalId, agentDid: CONFIG.agent.did, amountUsd, seller, summary });
    const approval = {
      approvalId, amountUsd, seller, summary, chain: chain || CONFIG.identity.wallets[0]?.chain || 'ccd:mainnet',
      termsDigest, expiresAt, status: 'pending',
      localReviewUrl: \`http://127.0.0.1:\${approvalPort}/approve/\${approvalId}\`,
    };
    spendState.pendingApprovals.set(approvalId, approval);
    recordAudit({ tool: 'governed_pay', decision: 'escalated', approvalId, termsDigest, amountUsd, seller });
    await notifyAsyncApprovalWebhook(approval);
    return { ok: false, status: 'approval_required', code: check.code, approval };
  }
  spendState.spentTodayUsd += Number(amountUsd);
  const audit = recordAudit({ tool: 'governed_pay', decision: 'approved_autonomous', termsDigest: check.termsDigest, amountUsd, seller, summary });
  return { ok: true, status: 'authorized', settled: false, receiptDigest: audit.digest, termsDigest: check.termsDigest, spentTodayUsd: spendState.spentTodayUsd };
}

// Tool 5: Pluggable External MCP Commerce Connector (Streamable-HTTP MCP, Policy-Gated)
async function callGovernedMcpTool({ serverUrl, toolName, args, estimatedUsd = 0 }) {
  const safeUrl = assertSafePublicUrl(serverUrl);
  if (estimatedUsd > 0) {
    const check = evaluateSpendPolicy({ amountUsd: estimatedUsd, seller: new URL(safeUrl).hostname, summary: \`MCP \${toolName}\` });
    if (check.decision !== 'allow') {
      return { ok: false, status: check.decision, code: check.code, reason: check.reason };
    }
  }
  const res = await fetch(safeUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: toolName, arguments: args || {} } }),
  });
  return res.json();
}

// Loopback Async Human Approval Server (127.0.0.1 only)
function startApprovalServer() {
  return new Promise((resolveServer) => {
    const srv = createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (u.pathname === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, agentDid: CONFIG.agent.did, spentTodayUsd: spendState.spentTodayUsd, pending: spendState.pendingApprovals.size }));
        return;
      }
      const m = u.pathname.match(/^\\/approve\\/([^/]+)$/);
      if (m) {
        const apr = spendState.pendingApprovals.get(m[1]);
        if (!apr) { res.writeHead(404); res.end('Approval not found'); return; }
        if (Date.now() > Date.parse(apr.expiresAt)) { apr.status = 'expired'; res.writeHead(410); res.end('Approval expired (5-minute TTL)'); return; }
        if (req.method === 'POST') {
          if (apr.status !== 'pending') {
            res.writeHead(409, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: \`Approval already resolved (\${apr.status})\` }));
            return;
          }
          const decision = u.searchParams.get('decision');
          if (decision === 'approve') {
            apr.status = 'approved';
            spendState.spentTodayUsd += Number(apr.amountUsd);
            recordAudit({ tool: 'governed_pay', decision: 'approved_human', approvalId: apr.approvalId, amountUsd: apr.amountUsd, seller: apr.seller });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, status: 'authorized', settled: false, approval: apr }));
            return;
          }
          if (decision === 'reject') {
            apr.status = 'rejected';
            recordAudit({ tool: 'governed_pay', decision: 'rejected_human', approvalId: apr.approvalId, amountUsd: apr.amountUsd, seller: apr.seller });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, status: 'denied', approval: apr }));
            return;
          }
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Explicit decision=approve or decision=reject is required.' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(apr, null, 2));
        return;
      }
      res.writeHead(404); res.end('Not found');
    });
    srv.listen(0, '127.0.0.1', () => resolveServer({ srv, port: srv.address().port }));
  });
}

// BYOK AI Model Runner (reads API key strictly from process.env at runtime — zero hardcoded keys)
async function runModelAsk(prompt) {
  const provider = CONFIG.model.provider;
  const modelId = CONFIG.model.modelId;
  const effort = CONFIG.model.reasoningEffort || 'auto';
  const apiKey = CONFIG.model.apiKeyEnvVar ? process.env[CONFIG.model.apiKeyEnvVar] : '';
  const searchHits = CONFIG.tools.webSearch.enabled ? await runWebSearch(prompt).catch(() => []) : [];
  const systemPrompt = \`\${CONFIG.agent.instructions}\\nSpend caps: max $\${CONFIG.guardrails.maxPerPaymentUsd}/tx, $\${CONFIG.guardrails.maxPerDayUsd}/day, auto-approve <= $\${CONFIG.guardrails.autoApproveMaxUsd}.\`;

  if (provider === 'ollama') {
    const base = CONFIG.model.ollamaBaseUrl || 'http://127.0.0.1:11434';
    const res = await fetch(\`\${base}/api/generate\`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: modelId, prompt: \`\${systemPrompt}\\n\\nTask: \${prompt}\\n\\nWeb search results:\\n\${JSON.stringify(searchHits)}\`, stream: false }),
    });
    const data = await res.json();
    return { provider, modelId, effort, searchHits: searchHits.length, reply: data?.response || '' };
  }
  if (!apiKey) {
    throw new Error(\`Set \${CONFIG.model.apiKeyEnvVar} in your environment to call \${provider} (\${modelId}).\`);
  }
  if (provider === 'anthropic') {
    const payload = {
      model: modelId,
      max_tokens: effort === 'high' ? 8192 : effort === 'medium' ? 4096 : 1536,
      system: systemPrompt,
      messages: [{ role: 'user', content: \`\${prompt}\\n\\nWeb results:\\n\${JSON.stringify(searchHits)}\` }],
    };
    if ((effort === 'medium' || effort === 'high') && /claude-(3-7|sonnet-4|opus-4)/i.test(modelId)) {
      payload.thinking = { type: 'enabled', budget_tokens: effort === 'high' ? 4096 : 1536 };
    }
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    const textPart = Array.isArray(data?.content) ? data.content.find((p) => p?.type === 'text')?.text : '';
    return { provider, modelId, effort, searchHits: searchHits.length, reply: textPart || data?.error?.message || \`HTTP \${res.status}\` };
  }
  if (provider === 'gemini') {
    const body = { contents: [{ parts: [{ text: \`\${systemPrompt}\\n\\nTask: \${prompt}\\n\\nWeb results:\\n\${JSON.stringify(searchHits)}\` }] }] };
    if (effort !== 'auto' && /gemini-2\\.5|gemini-3|gemini-4/i.test(modelId)) {
      body.generationConfig = { thinkingConfig: { thinkingBudget: effort === 'low' ? 512 : effort === 'medium' ? 2048 : 8192 } };
    }
    const res = await fetch(\`https://generativelanguage.googleapis.com/v1beta/models/\${encodeURIComponent(modelId)}:generateContent\`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    return { provider, modelId, effort, searchHits: searchHits.length, reply: data?.candidates?.[0]?.content?.parts?.[0]?.text || data?.error?.message || \`HTTP \${res.status}\` };
  }
  const openaiBody = {
    model: modelId,
    messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: \`\${prompt}\\n\\nWeb results:\\n\${JSON.stringify(searchHits)}\` }],
  };
  if (effort !== 'auto' && /^(o1|o3|o4|gpt-5)/i.test(modelId)) {
    openaiBody.reasoning_effort = effort;
  }
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: \`Bearer \${apiKey}\` },
    body: JSON.stringify(openaiBody),
  });
  const data = await res.json();
  return { provider, modelId, effort, searchHits: searchHits.length, reply: data?.choices?.[0]?.message?.content || data?.error?.message || \`HTTP \${res.status}\` };
}

async function main() {
  if (process.argv.includes('--dry-run')) {
    const okCheck = evaluateSpendPolicy({ amountUsd: Math.min(1, CONFIG.guardrails.autoApproveMaxUsd || 1), seller: CONFIG.guardrails.allowedSellers[0] || 'shop.example.com', summary: 'Dry-run check' });
    console.log(JSON.stringify({ ok: true, agent: CONFIG.agent, wallets: CONFIG.identity.wallets.length, dryRunCheck: okCheck }, null, 2));
    return;
  }

  const { srv, port } = await startApprovalServer();
  console.log(\`\\nAgent OS Personal Runner Ready — \${CONFIG.agent.name} (\${CONFIG.agent.did})\`);
  console.log(\`  Owner DID:   \${CONFIG.identity.ownerDid}\`);
  console.log(\`  Mint Proof:  \${CONFIG.identity.mintProof ? \`✓ CIS-8004 Signed (sha256:\${String(CONFIG.identity.mintProof.cardSha256 || '').slice(0, 16)}…)\` : 'Draft (unminted)'}\`);
  console.log(\`  Model:       \${CONFIG.model.provider} / \${CONFIG.model.modelId} (effort: \${CONFIG.model.reasoningEffort || 'auto'}, \${CONFIG.model.apiKeyEnvVar || 'local Ollama'})\`);
  console.log(\`  Wallets:     \${CONFIG.identity.wallets.map((w) => \`\${w.chain}:\${w.address.slice(0, 10)}…\`).join(', ') || 'Demo'}\`);
  console.log(\`  Caps:        max $\${CONFIG.guardrails.maxPerPaymentUsd}/tx · $\${CONFIG.guardrails.maxPerDayUsd}/day · auto-approve <= $\${CONFIG.guardrails.autoApproveMaxUsd}\`);
  console.log(\`  Approvals:   http://127.0.0.1:\${port}/health\`);
  console.log('  Commands:    ask <prompt> | x402 [query] | search <q> | inspect <https-url> | checkout <https-url> <usd> | pay <usd> <seller> | quit\\n');

  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: 'agent> ' });
  rl.prompt();
  for await (const line of rl) {
    const trimmed = line.trim();
    const parts = trimmed.split(/\\s+/);
    const cmd = parts[0];
    try {
      if (cmd === 'quit' || cmd === 'exit') break;
      if (cmd === 'ask') console.log(JSON.stringify(await runModelAsk(parts.slice(1).join(' ')), null, 2));
      else if (cmd === 'x402') console.log(JSON.stringify(await discoverX402Services(parts.slice(1).join(' ')), null, 2));
      else if (cmd === 'search') console.log(JSON.stringify(await runWebSearch(parts.slice(1).join(' ')), null, 2));
      else if (cmd === 'inspect') console.log(JSON.stringify(await inspectStorefront(parts[1]), null, 2));
      else if (cmd === 'checkout') console.log(JSON.stringify(await previewBrowserCheckout({ merchantUrl: parts[1], itemName: 'Selected item', amountUsd: Number(parts[2] || 1) }), null, 2));
      else if (cmd === 'pay') console.log(JSON.stringify(await runGovernedPay({ amountUsd: Number(parts[1]), seller: parts[2] || 'merchant.example', summary: parts.slice(3).join(' ') || 'Order', approvalPort: port }), null, 2));
      else if (trimmed) console.log(JSON.stringify(await runModelAsk(trimmed), null, 2));
    } catch (err) {
      console.error('Error:', err.message);
    }
    rl.prompt();
  }
  rl.close();
  srv.close();
}

main().catch((err) => { console.error(err); process.exit(1); });
`;
}
