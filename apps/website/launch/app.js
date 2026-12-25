// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import {
  buildLauncherBlueprint,
  generatePersonalAgentRunnerSource,
  sanitizeAgentSlug,
} from './runner-template.js?v=5.0.0-rc1';
import { bindCheckoutDraft } from '/shared/phase38-storefront.js?review=38';
import { createSharedOrderRecoveryClient, verifiedBytes } from '/shared/orders-client.js?review=38';
import { bindConcordiumSession } from '/shared/concordium-mobile-wc.js?v=6.0.0-wc3';
import { executeLivePaidX402Service, sendConcordiumDepositWithMemo } from '/shared/x402-wallet-pay.js?v=6.0.0-wc3&review=38';
import {
  bindGlobalDevicePasskey,
  clearSellerSessionToken,
  ensureSellerAuthToken,
  initMobileNavToggle,
  initSelectedMarketplacePackBanner,
  isWebAuthnSupported,
  readGlobalWalletSession,
  readSellerSessionToken,
  saveGlobalWalletSession,
  silentReconnectWallets,
  subscribeLiveWalletChanges,
  syncLiveWalletAccounts,
  unlockGlobalDevicePasskey,
} from '/shared/wallet-session.js?v=6.0.0-wc3';

const $ = (id) => document.getElementById(id);

const PROFILE_STORAGE_KEY = 'agent_os_personal_agent_profile_v2';
const HOSTED_COMMERCE_MCP_URL = 'https://lobby.agent-os-protocol.com/mcp/commerce';
const X402_LIST_SERVICES_URL = 'https://x402-list.com/api/v1/services?payment_ready=true&limit=40';
const X402_LIST_STATS_URL = 'https://x402-list.com/api/v1/stats';

const FALLBACK_X402_SERVICES = [
  {
    slug: 'fizzl-x402-doctor',
    name: 'Fizzl x402 Doctor & Verifier',
    description: 'Preflight x402 payment rails, verify Concordium buyer proofs, and audit Solana upgrade-key posture.',
    base_url: 'https://x402-doctor.fizzl.eu',
    category: 'Infrastructure',
    verified: true,
    payment_ready: true,
    min_price_usd: 0.01,
    networks_caip2: ['ccd:9dd9ca4d19e9393877d2c44b70f89acb', 'ccd:mainnet', 'eip155:8453', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'],
    network_names: ['Concordium', 'Base', 'Solana'],
    uptime_24h: 99.8,
  },
  {
    slug: 'logolark-api-by-cybermax',
    name: 'Logolark Brand & Logo API',
    description: 'Verified company logos, icons, and brand colors per domain via pay-per-call x402 USDC on Base.',
    base_url: 'https://logolark.cybermaxtools.com',
    category: 'Data',
    verified: true,
    payment_ready: true,
    min_price_usd: 0.012,
    networks_caip2: ['eip155:8453'],
    network_names: ['Base'],
    uptime_24h: 99.1,
  },
  {
    slug: 'x402-endpoint-preflight',
    name: 'x402 Endpoint Preflight',
    description: 'Check liveness, HTTP 402 pricing terms, and safe-to-pay verdicts before settling an x402 endpoint.',
    base_url: 'https://data-bot.my.id',
    category: 'Data',
    verified: true,
    payment_ready: true,
    min_price_usd: 0.003,
    networks_caip2: ['eip155:8453'],
    network_names: ['Base'],
    uptime_24h: 98.4,
  },
  {
    slug: 'sol-market-signals',
    name: 'Solana & Multi-Chain Price Feed',
    description: 'Real-time token prices and liquidity quotes settled per query in USDC on Solana or Base.',
    base_url: 'https://x402-list.com/state-of-x402',
    category: 'Crypto',
    verified: true,
    payment_ready: true,
    min_price_usd: 0.02,
    networks_caip2: ['solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', 'eip155:8453'],
    network_names: ['Solana', 'Base'],
    uptime_24h: 97.5,
  },
];

const launcherState = {
  ownerDid: '',
  ownerAddress: '',
  agentDid: '',
  network: 'mainnet',
  isDemoIdentity: false,
  wallets: [],
  mintProof: null,
  spentTodayUsd: 0,
  spentUtcDay: new Date().toISOString().slice(0, 10),
  frozen: false,
  desiredFrozen: false,
  acknowledgedFrozen: false,
  verifiedHostedTreasuryAddress: '',
  verifiedPairedDevices: [],
  aiMode: 'browser-free',
  cart: [],
  receipts: [],
  x402Services: FALLBACK_X402_SERVICES.slice(),
  x402Stats: null,
  hasChatted: false,
  wizardFocusedMode: false,
  activeWizardStep: 1,
  wcProjectId: '',
  activeWcConnector: null,
  pendingApproval: null,
  ephemeralKeyPair: null,
};

// v5.0.0: Never pre-fill paid presets; Spend Control is the sole source of authority.
const CAP_PRESETS = {
  safe: { maxTx: 0, maxDay: 0, autoMax: 0, label: 'Browse Only (Spending Off)' },
};

const MODEL_CATALOG = {
  openai: [
    { id: 'gpt-4o-mini', label: 'gpt-4o-mini (Recommended · Fast)' },
    { id: 'gpt-4o', label: 'gpt-4o' },
    { id: 'gpt-4.1', label: 'gpt-4.1' },
    { id: 'gpt-4.1-mini', label: 'gpt-4.1-mini' },
    { id: 'o4-mini', label: 'o4-mini (Reasoning)' },
    { id: 'o3-mini', label: 'o3-mini (Reasoning)' },
    { id: 'o3', label: 'o3 (Reasoning)' },
    { id: 'gpt-5', label: 'gpt-5' },
  ],
  anthropic: [
    { id: 'claude-sonnet-4-5', label: 'claude-sonnet-4-5 (Recommended)' },
    { id: 'claude-opus-4-1', label: 'claude-opus-4-1 (Flagship)' },
    { id: 'claude-3-7-sonnet-latest', label: 'claude-3-7-sonnet-latest (Reasoning)' },
    { id: 'claude-3-5-haiku-latest', label: 'claude-3-5-haiku-latest (Fast)' },
  ],
  gemini: [
    { id: 'gemini-2.5-flash', label: 'gemini-2.5-flash (Recommended · Fast)' },
    { id: 'gemini-2.5-pro', label: 'gemini-2.5-pro (Reasoning)' },
    { id: 'gemini-2.0-flash', label: 'gemini-2.0-flash' },
  ],
  ollama: [
    { id: 'llama3.2', label: 'llama3.2 (Local Default)' },
    { id: 'qwen3-coder:30b', label: 'qwen3-coder:30b' },
    { id: 'deepseek-r1:14b', label: 'deepseek-r1:14b (Reasoning)' },
    { id: 'mistral', label: 'mistral' },
  ],
};

const EVM_CHAIN_NAMES = {
  1: 'Ethereum Mainnet',
  10: 'Optimism',
  56: 'BNB Smart Chain',
  97: 'BNB Testnet',
  100: 'Gnosis Chain',
  137: 'Polygon',
  324: 'zkSync Era',
  8453: 'Base',
  42161: 'Arbitrum One',
  43114: 'Avalanche C-Chain',
  59144: 'Linea',
  80002: 'Polygon Amoy',
  84532: 'Base Sepolia',
  534352: 'Scroll',
  11155111: 'Ethereum Sepolia',
};

const SOLANA_CHAIN_NAMES = {
  'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp': 'Solana Mainnet',
  'solana:mainnet': 'Solana Mainnet',
  'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1': 'Solana Devnet',
  'solana:devnet': 'Solana Devnet',
  'solana:4uhcVJyU9pJkvQyS88uRDiswHXSCkY3z': 'Solana Testnet',
  'solana:testnet': 'Solana Testnet',
};

const EVM_SWITCH_PARAMS = {
  1: { chainId: '0x1', chainName: 'Ethereum Mainnet' },
  10: { chainId: '0xa', chainName: 'Optimism', rpcUrls: ['https://mainnet.optimism.io'], nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, blockExplorerUrls: ['https://optimistic.etherscan.io'] },
  56: { chainId: '0x38', chainName: 'BNB Smart Chain', rpcUrls: ['https://bsc-dataseed.binance.org'], nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 }, blockExplorerUrls: ['https://bscscan.com'] },
  137: { chainId: '0x89', chainName: 'Polygon', rpcUrls: ['https://polygon-rpc.com'], nativeCurrency: { name: 'POL', symbol: 'POL', decimals: 18 }, blockExplorerUrls: ['https://polygonscan.com'] },
  8453: { chainId: '0x2105', chainName: 'Base', rpcUrls: ['https://mainnet.base.org'], nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, blockExplorerUrls: ['https://basescan.org'] },
  42161: { chainId: '0xa4b1', chainName: 'Arbitrum One', rpcUrls: ['https://arb1.arbitrum.io/rpc'], nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, blockExplorerUrls: ['https://arbiscan.io'] },
};

// Captures Wallet Standard Solana wallets (MetaMask Solana, Phantom, Solflare, Backpack, etc.)
const walletStandardSolanaWallets = [];

function registerWalletStandardDiscovery() {
  const onRegister = (wallet) => {
    if (!wallet || typeof wallet !== 'object') return;
    const chains = Array.isArray(wallet.chains) ? wallet.chains : [];
    const isSolana = chains.some((c) => typeof c === 'string' && c.startsWith('solana:'));
    if (!isSolana) return;
    if (!walletStandardSolanaWallets.some((w) => w.name === wallet.name)) {
      walletStandardSolanaWallets.push(wallet);
    }
  };
  try {
    window.addEventListener('wallet-standard:register-wallet', (event) => {
      if (typeof event?.detail === 'function') {
        event.detail({ register: onRegister });
      }
    });
    window.dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: { register: onRegister } }));
  } catch {}
}

function getNetworkDisplayName(chain) {
  const c = String(chain || '').trim().toLowerCase();
  if (c === 'ccd:mainnet' || c === 'ccd:9dd9ca4d19e9393877d2c44b70f89acb') return 'Concordium Mainnet';
  if (c === 'ccd:testnet' || c === 'ccd:4221332d34e1694168c2a0c0b3fd0f27') return 'Concordium Testnet';
  if (SOLANA_CHAIN_NAMES[chain]) return SOLANA_CHAIN_NAMES[chain];
  if (c.startsWith('solana:')) return 'Solana';
  const evmMatch = c.match(/^eip155:(\d+)$/);
  if (evmMatch) {
    const id = Number(evmMatch[1]);
    return EVM_CHAIN_NAMES[id] || `EVM Chain #${id}`;
  }
  return c || 'Unknown Network';
}

function detectEvmWalletName(eth) {
  if (!eth) return 'EVM Wallet';
  if (eth.isRabby) return 'Rabby';
  if (eth.isCoinbaseWallet) return 'Coinbase Wallet';
  if (eth.isBraveWallet) return 'Brave Wallet';
  if (eth.isMetaMask) return 'MetaMask';
  return 'EVM Wallet';
}

function upsertWallet(entry) {
  const normAddr = String(entry.address || '').trim();
  const normChain = String(entry.chain || '').trim();
  const idx = launcherState.wallets.findIndex(
    (w) => w.chain === normChain && String(w.address || '').toLowerCase() === normAddr.toLowerCase(),
  );
  if (idx >= 0) {
    launcherState.wallets[idx] = { ...launcherState.wallets[idx], ...entry };
  } else if (entry.primary) {
    launcherState.wallets = [entry, ...launcherState.wallets.filter((w) => !w.primary)];
  } else {
    launcherState.wallets.push(entry);
  }
}

function logLine(text) {
  const out = $('launch-output');
  if (!out) return;
  const stamp = new Date().toISOString().slice(11, 19);
  out.textContent = `[${stamp}] ${text}\n${out.textContent === 'Ready. Connect your Concordium Wallet above (optional: add ETH/Base or Solana), enter a task above and click "Run Live Agent Task", or download your 1-file zero-npm local runner.' ? '' : out.textContent}`;
}

async function sha256Hex(str) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function signWebCryptoReceipt(payload) {
  if (!launcherState.ephemeralKeyPair) {
    launcherState.ephemeralKeyPair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify'],
    );
  }
  const canonical = JSON.stringify(payload);
  const termsDigest = await sha256Hex(canonical);
  const sigBuf = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    launcherState.ephemeralKeyPair.privateKey,
    new TextEncoder().encode(`agent-os-decision-receipt-v1:${termsDigest}`),
  );
  const sigHex = Array.from(new Uint8Array(sigBuf), (b) => b.toString(16).padStart(2, '0')).join('');
  return { payload, termsDigest, signatureHex: sigHex };
}

function setStep1Feedback(msg, isError = false) {
  const el = $('ccd-connect-feedback');
  if (!el) return;
  el.textContent = msg;
  el.style.color = isError ? '#fca5a5' : 'var(--color-cyan)';
}

function setMintFeedback(msg, isError = false) {
  const el = $('mint-feedback');
  if (!el) return;
  el.textContent = msg;
  el.style.color = isError ? '#fca5a5' : '#4ade80';
}

function normalizeConcordiumAddress(raw) {
  if (!raw) return '';
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'object') {
    const candidate = raw.address || raw.accountAddress || raw.account || (typeof raw.toString === 'function' ? raw.toString() : '');
    return typeof candidate === 'string' && candidate !== '[object Object]' ? candidate.trim() : '';
  }
  return '';
}

function formatBoundNetworksSummary() {
  if (launcherState.wallets.length === 0) return 'No wallets linked yet';
  const names = [];
  for (const w of launcherState.wallets) {
    const baseName = w.networkName || getNetworkDisplayName(w.chain);
    if (!names.includes(baseName)) names.push(baseName);
    if (Array.isArray(w.additionalNetworks)) {
      for (const extra of w.additionalNetworks) {
        if (extra && !names.includes(extra)) names.push(extra);
      }
    }
  }
  return names.join(' · ');
}

const LOBBY_API_BASE = 'https://lobby.agent-os-protocol.com';
const CCD_WALLET_PROXY_BASE = 'https://wallet-proxy.mainnet.concordium.software';
const CCD_SCAN_GRAPHQL_URL = 'https://api-ccdscan.mainnet.concordium.software/api/graphql';
const CCD_MAINNET_GENESIS_HASH = '9dd9ca4d19e9393877d2c44b70f89acbfc0883c2243e5eeaecc0d1cd0503f478';
const CCD_SDK_VERSION = '12.0.2';
const CCD_SDK_URL = `https://esm.sh/@concordium/web-sdk@${CCD_SDK_VERSION}`;
const CCD_CONNECTORS_URL = `https://esm.sh/@concordium/wallet-connectors@0.9.0-alpha.0?deps=@concordium/web-sdk@${CCD_SDK_VERSION}`;

let _ccdSdkPromise = null;
function loadConcordiumSdk() {
  if (!_ccdSdkPromise) {
    _ccdSdkPromise = import(/* @vite-ignore */ CCD_SDK_URL).catch((err) => {
      _ccdSdkPromise = null;
      throw new Error(`Could not load Concordium SDK (${CCD_SDK_URL}): ${err?.message || err}`);
    });
  }
  return _ccdSdkPromise;
}

let _ccdConnectorsPromise = null;
function loadConcordiumConnectors() {
  if (!_ccdConnectorsPromise) {
    _ccdConnectorsPromise = import(/* @vite-ignore */ CCD_CONNECTORS_URL).catch((err) => {
      _ccdConnectorsPromise = null;
      throw new Error(`Could not load Concordium wallet-connectors: ${err?.message || err}`);
    });
  }
  return _ccdConnectorsPromise;
}

function normalizeConcordiumSignature(signature) {
  if (typeof signature === 'string') return signature;
  if (signature && typeof signature === 'object') {
    const firstKey = Object.keys(signature)[0];
    if (firstKey !== undefined) {
      const inner = signature[firstKey];
      if (typeof inner === 'string') return inner;
      const innerKey = inner && Object.keys(inner)[0];
      if (innerKey !== undefined) return inner[innerKey];
    }
    return JSON.stringify(signature);
  }
  return null;
}

async function lobbyFetchJson(path) {
  const res = await fetch(`${LOBBY_API_BASE}${path}`);
  if (!res.ok) throw new Error(`Lobby API HTTP ${res.status} on ${path}`);
  return res.json();
}

async function lobbyPostJson(path, body) {
  const res = await fetch(`${LOBBY_API_BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || `Lobby API HTTP ${res.status} on ${path}`);
  return data;
}

function deepFindHexString(obj, pred, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 5) return null;
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string') {
      if (pred(k, v)) return v;
    } else if (v && typeof v === 'object') {
      const found = deepFindHexString(v, pred, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function mapRegistryBuilderArgs(inputSchema, fields) {
  const props = inputSchema?.properties || {};
  const required = Array.isArray(inputSchema?.required) ? inputSchema.required : [];
  const args = {};
  const typeOf = (p) => {
    const t = p?.type;
    if (Array.isArray(t)) return t.filter((x) => x !== 'null');
    return t ? [t] : [];
  };
  const isStringy = (p) => {
    const t = typeOf(p);
    return t.length === 0 || t.includes('string');
  };

  for (const key of Object.keys(props)) {
    const prop = props[key];
    if (/hash/i.test(key)) args[key] = fields.cardHash;
    else if (/network/i.test(key)) args[key] = fields.network;
    else if (isStringy(prop) && /(uri|url)/i.test(key)) args[key] = fields.metadataUrl;
    else if (/sender|owner|account/i.test(key) || /^address$/i.test(key)) args[key] = fields.owner;
    else if (isStringy(prop) && /agent.*(id|key|ref|reference|token|address|did)|external.*ref|^reference$|^token(_?id)?$|^did$/i.test(key)) args[key] = fields.agentDid;
    else if (isStringy(prop) && /name$/i.test(key)) args[key] = fields.agentName;
  }
  const unmapped = required.filter((k) => args[k] === undefined);
  if (unmapped.length > 0) {
    throw new Error(`Registry builder requires unmapped parameters: ${unmapped.join(', ')}`);
  }
  return args;
}

async function fetchConcordiumAccountNonce(address) {
  const res = await fetch(`${CCD_WALLET_PROXY_BASE}/v0/accNonce/${encodeURIComponent(address)}`);
  if (!res.ok) throw new Error(`Could not fetch Concordium account nonce (HTTP ${res.status})`);
  const data = await res.json();
  const nonce = Number(data?.nonce);
  if (!Number.isInteger(nonce) || nonce <= 0) throw new Error(`Wallet proxy returned invalid nonce: ${data?.nonce}`);
  return nonce;
}

async function anchorAgentOnChainSponsored(fields) {
  const status = await lobbyFetchJson(`/api/v1/agent-lobby/registry/status?network=${encodeURIComponent(fields.network)}`);
  if (!status?.configured) return null;
  if (status.error) throw new Error(`Concordium Registry MCP unreachable: ${status.error}`);
  if (!status.sponsored) throw new Error('Sponsored gasless minting is not currently enabled on the registry relay.');

  const toolsRes = await lobbyFetchJson('/api/v1/agent-lobby/registry/tools');
  const tools = toolsRes?.tools || [];
  const names = new Set(tools.map((t) => t.name));

  let exists = false;
  try {
    const lookup = await lobbyPostJson('/api/v1/agent-lobby/registry/call', {
      tool: 'agent_by_external_reference',
      arguments: { network: fields.network, external_reference: fields.agentDid, reference: fields.agentDid },
    });
    const r = lookup?.result;
    exists = Boolean(lookup?.ok && r && (r.token_id || r.agent || r.owner || r.exists === true));
  } catch {}

  const builder = (exists && names.has('build_set_agent_uri'))
    ? tools.find((t) => t.name === 'build_set_agent_uri')
    : tools.find((t) => t.name === 'build_register');
  if (!builder) throw new Error('Registry MCP does not expose build_register');
  const mode = builder.name === 'build_set_agent_uri' ? 'update' : 'register';

  const args = mapRegistryBuilderArgs(builder.inputSchema, fields);
  const call = await lobbyPostJson('/api/v1/agent-lobby/registry/call', { tool: builder.name, arguments: args });
  if (!call?.ok) throw new Error(call?.error || `${builder.name} failed`);
  const payload = call.result || {};

  const looksHex = (v) => typeof v === 'string' && v.length > 0 && v.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(v);
  const hex = [payload.hex, payload.parameter_hex, payload.payload_hex, payload.message_hex].find(looksHex)
    || deepFindHexString(payload, (k, v) => /hex|param/i.test(k) && looksHex(v))
    || null;
  if (!hex) throw new Error(`${builder.name} did not return pre-encoded parameter hex.`);

  let index = payload.contract_index ?? payload.contract?.index ?? payload.contract_address?.index;
  let subindex = payload.contract_subindex ?? payload.contract?.subindex ?? payload.contract_address?.subindex;
  let receiveName = payload.receive_name ?? payload.receiveName;
  if (index === undefined || !receiveName) {
    const infoCall = await lobbyPostJson('/api/v1/agent-lobby/registry/call', {
      tool: 'contract_info',
      arguments: { network: fields.network },
    });
    const info = infoCall?.result || {};
    const cis = info.cis8004 || info['cis-8004'] || info;
    index = index ?? cis.index ?? cis.contract_index ?? cis.contract_address?.index ?? 10082;
    subindex = subindex ?? cis.subindex ?? cis.contract_subindex ?? cis.contract_address?.subindex ?? 0;
    const entrypoint = builder.name === 'build_set_agent_uri' ? 'setAgentURI' : 'register';
    receiveName = receiveName || cis.receive_name || (cis.contract_name ? `${cis.contract_name}.${entrypoint}` : `cis_8004_registry.${entrypoint}`);
  }

  const maxEnergy = Number(payload.max_energy ?? payload.energy ?? 30000);
  const sdk = await loadConcordiumSdk();
  const connectors = await loadConcordiumConnectors();
  const { Transaction, AccountAddress, Parameter } = sdk;
  const BrowserWalletConnector = connectors.BrowserWalletConnector;
  if (!BrowserWalletConnector) throw new Error('Concordium wallet-connectors did not export BrowserWalletConnector');

  const paramBytes = Parameter.toBuffer(Parameter.fromHexString(hex));
  if (!paramBytes || paramBytes.length === 0) {
    throw new Error(`Refusing to submit empty ${builder.name} parameter.`);
  }

  const nonce = await fetchConcordiumAccountNonce(fields.owner);
  const unsignedTx = {
    header: { executionEnergyAmount: maxEnergy },
    payload: {
      type: 'update',
      amount: 0,
      address: { index: Number(index), subindex: Number(subindex ?? 0) },
      receiveName,
      message: hex,
    },
  };

  const sponsorRes = await lobbyPostJson('/api/v1/agent-lobby/registry/sponsor', {
    genesisHash: CCD_MAINNET_GENESIS_HASH,
    sender: fields.owner,
    nonce,
    payload: unsignedTx,
  });
  if (!sponsorRes?.ok || !sponsorRes?.transaction) {
    throw new Error(sponsorRes?.error || 'Concordium sponsor service did not return a co-signed transaction.');
  }

  const signable = Transaction.signableFromJSON(sponsorRes.transaction);
  let connector = launcherState.activeWcConnector;
  if (!connector) {
    const noop = () => {};
    connector = await BrowserWalletConnector.create({
      onChainChanged: noop,
      onAccountChanged: noop,
      onConnected: noop,
      onDisconnected: noop,
    });
  }
  const txHash = await connector.signAndSendSponsoredTransaction(AccountAddress.fromBase58(fields.owner), signable);
  return {
    txHash: String(txHash),
    contract: { index: Number(index), subindex: Number(subindex ?? 0) },
    receiveName,
    mode,
    sponsored: true,
  };
}

async function pollOnChainMintFinalization(txHash, agentDid) {
  const query = `{ transactionByTransactionHash(transactionHash:"${txHash}"){ result{ __typename ... on Rejected{ reason{ __typename ... on RejectedReceive{ rejectReason receiveName } } } } } }`;
  for (let attempt = 0; attempt < 12; attempt++) {
    await new Promise((r) => setTimeout(r, 5000));
    try {
      const res = await fetch(CCD_SCAN_GRAPHQL_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query }),
      });
      if (!res.ok) continue;
      const data = await res.json();
      const result = data?.data?.transactionByTransactionHash?.result;
      if (!result) continue;
      if (result.__typename === 'Rejected') {
        const reason = result.reason?.rejectReason ?? result.reason?.__typename ?? 'unknown';
        if (launcherState.mintProof && launcherState.mintProof.txHash === txHash) {
          launcherState.mintProof.onChainStatus = 'rejected';
          launcherState.mintProof.onChainError = `Rejected on-chain (${reason})`;
          renderMintPanel();
      updateBudgetAndStepperUi();
      saveProfileToLocalStorage();
        }
        setMintFeedback(`⚠ On-chain mint for ${agentDid} was rejected (reason ${reason}). Check Tx ${txHash.slice(0, 16)}… on CCDExplorer.`, true);
        logLine(`⚠ On-chain CIS-8004 mint rejected (reason ${reason}) — tx=${txHash}`);
        return;
      }
      if (launcherState.mintProof && launcherState.mintProof.txHash === txHash) {
        launcherState.mintProof.onChainStatus = 'finalized';
        renderMintPanel();
      updateBudgetAndStepperUi();
      saveProfileToLocalStorage();
      }
      setMintFeedback(`✓ Finalized On-Chain in Concordium Agent Registry (<10082,0>)! Tx ${txHash.slice(0, 16)}… (0 CCD gas).`, false);
      logLine(`✓ Concordium Agent Registry <10082,0> mint FINALIZED on-chain for ${agentDid} (tx=${txHash}).`);
      return;
    } catch {}
  }
}

function renderMintPanel() {
  const panel = $('agent-mint-panel');
  const pill = $('pill-mint-status');
  const didEl = $('agent-did-preview');
  const hashEl = $('agent-card-sha256');
  const proofEl = $('agent-mint-owner-proof');
  const explorerEl = $('mint-explorer-link');
  const txLinkEl = $('mint-tx-link');
  const mintBtn = $('btn-mint-agent-id');

  if (didEl) didEl.textContent = launcherState.agentDid || 'did:ccd:mainnet:agent:my-shopping-agent-preview';

  const mp = launcherState.mintProof;
  if (mp && mp.agentDid === launcherState.agentDid) {
    if (panel) panel.classList.add('minted');
    if (pill) {
      if (mp.onChainStatus === 'finalized') {
        pill.textContent = '✓ Finalized On-Chain (<10082,0>)';
      } else if (mp.txHash) {
        pill.textContent = '✓ Submitted On-Chain (<10082,0> · Pending)';
      } else if (mp.signatureType === 'concordium-wallet') {
        pill.textContent = '✓ Signed Off-Chain (Card Hosted)';
      } else {
        pill.textContent = '✓ Minted (Demo Proof)';
      }
      pill.classList.add('ok');
    }
    if (mintBtn) {
      if (mp.txHash) {
        mintBtn.textContent = '✓ Minted On-Chain (Update / Re-Mint)';
        mintBtn.classList.add('secondary');
      } else if (mp.signatureType === 'webcrypto-demo') {
        mintBtn.textContent = '✓ Demo Agent ID Signed (Re-Sign)';
        mintBtn.classList.add('secondary');
      } else {
        mintBtn.textContent = 'Retry Step 2: Anchor On-Chain (<10082,0>)';
        mintBtn.classList.remove('secondary');
      }
    }
    if (hashEl) hashEl.textContent = `sha256:${mp.cardSha256}`;
    if (proofEl) {
      if (mp.txHash) {
        const stateTag = mp.onChainStatus === 'finalized'
          ? '✓ Finalized on Concordium Mainnet <10082,0>'
          : mp.onChainStatus === 'rejected'
            ? `⚠ Rejected (${mp.onChainError || 'check explorer'})`
            : '⏳ Submitted on Concordium Mainnet <10082,0> (finalizing…)';
        proofEl.textContent = `${stateTag} · Tx ${mp.txHash.slice(0, 16)}… · Networks: ${formatBoundNetworksSummary()}`;
        proofEl.style.color = mp.onChainStatus === 'rejected' ? '#fca5a5' : '#86efac';
      } else {
        const signerLabel = mp.signatureType === 'concordium-wallet'
          ? `✓ Signed by Concordium Wallet (${mp.ownerAddress.slice(0, 8)}…${mp.ownerAddress.slice(-6)})`
          : '✓ Signed by Local WebCrypto Key (Demo)';
        proofEl.textContent = `${signerLabel} · Networks: ${formatBoundNetworksSummary()}`;
        proofEl.style.color = '#86efac';
      }
    }
    if (txLinkEl) {
      if (mp.txHash) {
        txLinkEl.href = `https://ccdexplorer.io/${launcherState.network}/transaction/${encodeURIComponent(mp.txHash)}`;
        txLinkEl.hidden = false;
      } else {
        txLinkEl.hidden = true;
      }
    }
    if (explorerEl && mp.ownerAddress && !launcherState.isDemoIdentity) {
      explorerEl.href = `https://ccdexplorer.io/${launcherState.network}/account/${encodeURIComponent(mp.ownerAddress)}`;
      explorerEl.hidden = false;
    }
  } else {
    if (panel) panel.classList.remove('minted');
    if (pill) {
      pill.textContent = mp ? 'Settings Changed — Re-Mint' : 'Unminted Draft';
      pill.classList.remove('ok');
    }
    if (mintBtn) {
      mintBtn.textContent = 'Mint Agent ID On-Chain (2-Step Gasless · <10082,0>)';
      mintBtn.classList.remove('secondary');
    }
    if (txLinkEl) txLinkEl.hidden = true;
    if (hashEl) hashEl.textContent = 'Not minted yet — click Mint On-Chain below (2 wallet prompts, 0 CCD gas)';
    if (proofEl) {
      proofEl.textContent = launcherState.ownerAddress
        ? `Owner ready (${launcherState.ownerAddress.slice(0, 8)}…${launcherState.ownerAddress.slice(-6)}) · Networks: ${formatBoundNetworksSummary()}`
        : 'Connect Concordium Wallet in Step 1 first';
      proofEl.style.color = 'var(--color-text-muted)';
    }
    if (explorerEl) explorerEl.hidden = true;
  }
}

let spendRevision = 0;

// Keep the previous signed policy and its history on the signer. A different
// agent starts with an empty local draft and must explicitly select a policy.
function detachSpendDraft() {
  spendRevision++;
  launcherState.spendDetached = true;
  launcherState.activeBudgetId = '';
  launcherState.activePolicyVersion = 0;
  launcherState.activeSignedPolicy = null;
  launcherState.mintProof = null;
  for (const id of ['cap-per-tx', 'cap-per-day', 'cap-auto-max', 'cap-max-fee']) {
    if ($(id)) $(id).value = '0';
  }
  for (const id of ['allowed-sellers', 'allowed-services', 'cap-total', 'cap-max-orders', 'spend-expiry-days', 'spend-expiry-custom']) {
    if ($(id)) $(id).value = '';
  }
  for (const id of ['cap-total-unlimited', 'cap-orders-unlimited']) {
    if ($(id)) $(id).checked = false;
  }
  for (const id of ['spend-seller-scope', 'spend-service-scope']) {
    if ($(id)) $(id).value = 'allowlist';
  }
  if ($('spend-approval-mode')) $('spend-approval-mode').value = 'browse_only';
  if ($('spend-expiry-keep-opt')) $('spend-expiry-keep-opt').hidden = true;
  if ($('spend-expiry-custom')) $('spend-expiry-custom').hidden = true;
  if ($('spend-expiry-preview')) $('spend-expiry-preview').textContent = 'Select an expiry before signing.';
  const pill = $('spend-policy-status-pill');
  if (pill) {
    pill.textContent = 'Unsigned Draft (Browse Only)';
    pill.classList.remove('ok');
  }
  if ($('spend-policy-feedback')) {
    $('spend-policy-feedback').textContent = 'Agent changed. Browse Only is active. Refresh a matching signed budget or sign new limits. Previous policies remain on the signer.';
  }
}

function updateAgentDid() {
  const slug = sanitizeAgentSlug($('agent-slug')?.value || $('agent-name')?.value);
  if ($('agent-slug')) $('agent-slug').value = slug;
  const provider = $('model-provider')?.value || 'openai';
  const envPrefix = provider === 'anthropic'
    ? 'ANTHROPIC_API_KEY=sk-ant-... '
    : provider === 'gemini'
      ? 'GEMINI_API_KEY=AIza... '
      : provider === 'ollama'
        ? ''
        : 'OPENAI_API_KEY=sk-... ';
  if ($('runner-cli-hint')) $('runner-cli-hint').textContent = `${envPrefix}node ${slug}-runner.mjs`;
  const suffix = launcherState.ownerAddress ? launcherState.ownerAddress.slice(0, 10).toLowerCase() : 'preview';
  launcherState.agentDid = `did:ccd:${launcherState.network}:agent:${slug}-${suffix}`;
  renderMintPanel();
  updateBudgetAndStepperUi();
}

function updateBudgetAndStepperUi() {
  const maxTx = Number($('cap-per-tx')?.value || 0);
  const maxDay = Number($('cap-per-day')?.value || 0);
  const autoMax = Number($('cap-auto-max')?.value || 0);

  const plainEl = $('budget-plain-english');
  const railParts = String($('spend-asset-rail')?.value || 'ccd:mainnet|CCD|6').split('|');
  const assetSym = String(railParts[1] || 'CCD').replace(/^PLT:/i, '').toUpperCase();
  const isPaused = Boolean(launcherState.frozen || launcherState.desiredFrozen);
  const needsRetryFreeze = Boolean(launcherState.desiredFrozen && !launcherState.acknowledgedFrozen);

  if (plainEl) {
    plainEl.textContent = maxTx <= 0 || maxDay <= 0
      ? `Your Guardrail: Browse-only mode (Autonomous Spending Off — 0 ${assetSym}). Manual 1-order browser wallet checkout remains available; your agent cannot spend autonomously until you sign explicit limits.`
      : autoMax <= 0
        ? `Your Guardrail: Ask-every-time mode up to ${maxTx} ${assetSym} per order and ${maxDay} ${assetSym} per day. Every positive autonomous order pauses for your explicit out-of-band approval.`
        : `Your Guardrail: This agent can spend up to ${maxTx} ${assetSym} per order and ${maxDay} ${assetSym} per day. Orders up to ${autoMax} ${assetSym} at explicitly allowed sellers & services can auto-authorize; everything else pauses for your approval.`;
  }

  const meterLabel = $('spend-meter-label');
  const meterSub = $('spend-meter-sub');
  const meterFill = $('spend-meter-fill');
  const meterBar = $('spend-meter-bar');
  // Section 3: Authoritative committed + open-hold daily usage in the signed asset (never local USD counter!)
  const authDec = Number(launcherState.authorityAssetDecimals ?? railParts[2] ?? 6);
  const authSym = String(launcherState.authorityAssetSymbol || assetSym);
  const authScale = 10 ** authDec;
  const committedHuman = Number(BigInt(launcherState.authorityDailyCommittedAtomic || '0')) / authScale;
  const heldHuman = Number(BigInt(launcherState.authorityOpenHoldsAtomic || '0')) / authScale;
  const usedHuman = committedHuman + heldHuman;
  const fmtAsset = (n) => (Number.isFinite(n) ? Number(n.toFixed(Math.min(6, authDec))).toString() : '0');
  const pct = maxDay > 0 ? Math.min(100, Math.round((usedHuman / maxDay) * 100)) : 0;
  if (meterLabel) {
    meterLabel.textContent = heldHuman > 0
      ? `Autonomous Daily Usage: ${fmtAsset(committedHuman)} committed + ${fmtAsset(heldHuman)} held / ${maxDay} ${authSym} daily cap`
      : `Autonomous Daily Usage: ${fmtAsset(committedHuman)} / ${maxDay} ${authSym} daily cap`;
  }
  if (meterSub) meterSub.textContent = `Per-order max: ${maxTx} ${authSym} · Auto-approve ≤ ${autoMax} ${authSym}`;
  if (meterFill) meterFill.style.width = `${pct}%`;
  if (meterBar) meterBar.setAttribute('aria-valuenow', String(pct));

  const activePill = $('agent-active-pill');
  const freezeBtn = $('btn-freeze-agent');
  if (activePill) {
    activePill.textContent = needsRetryFreeze
      ? 'Paused Locally (Freeze Unconfirmed)'
      : isPaused
        ? 'Frozen (Spending Paused)'
        : 'Active';
    activePill.classList.toggle('frozen', isPaused);
    activePill.classList.toggle('ok', !isPaused);
  }
  if (freezeBtn) {
    // v5.0.0: Never invert an unconfirmed freeze into "Unfreeze Agent" — keep showing "Retry Freeze" until authority confirms!
    freezeBtn.textContent = needsRetryFreeze
      ? 'Retry Freeze'
      : launcherState.acknowledgedFrozen
        ? 'Unfreeze Agent'
        : 'Freeze Agent';
  }

  const stepStates = [
    { el: $('stepper-1'), num: '1', done: launcherState.wallets.length > 0 },
    { el: $('stepper-2'), num: '2', done: Boolean(launcherState.mintProof && launcherState.mintProof.agentDid === launcherState.agentDid) },
    { el: $('stepper-3'), num: '3', done: Boolean(($('allowed-sellers')?.value?.trim()) || ($('byok-temp-key')?.value?.trim()) || launcherState.hasChatted) },
    { el: $('stepper-4'), num: '4', done: launcherState.hasChatted || launcherState.receipts.length > 0 },
  ];
  // Highlight the first incomplete step as active (or step 4 once all done), unless user explicitly stepped in focused wizard mode
  const firstPendingIdx = stepStates.findIndex((s) => !s.done);
  const activeIdx = launcherState.wizardFocusedMode
    ? Math.max(0, Math.min(3, (launcherState.activeWizardStep || 1) - 1))
    : (firstPendingIdx === -1 ? 3 : firstPendingIdx);
  stepStates.forEach((s, idx) => {
    if (!s.el) return;
    s.el.classList.toggle('done', s.done);
    s.el.classList.toggle('active', idx === activeIdx);
    const numEl = s.el.querySelector('.stepper-num');
    if (numEl) numEl.textContent = s.done ? '✓' : s.num;
  });
}

function applyWizardLayoutMode() {
  const grid = document.querySelector('.launch-grid');
  const toggleBtn = $('btn-toggle-wizard-mode');
  const hint = $('wizard-mode-hint');
  if (grid) grid.classList.toggle('wizard-focused', launcherState.wizardFocusedMode);
  if (toggleBtn) {
    toggleBtn.textContent = launcherState.wizardFocusedMode ? 'Show All 4 Steps' : 'Focus 1 Step at a Time';
  }
  if (hint) {
    hint.textContent = launcherState.wizardFocusedMode
      ? `Step ${launcherState.activeWizardStep} of 4 (Step-by-Step Mode)`
      : 'Viewing all 4 steps';
  }
  for (let i = 1; i <= 4; i++) {
    const card = $(`launch-step-${i}`);
    if (card) card.classList.toggle('wizard-step-visible', i === launcherState.activeWizardStep);
  }
  updateBudgetAndStepperUi();
}

function goToWizardStep(stepNum, scrollTop = true) {
  const n = Math.max(1, Math.min(4, Number(stepNum) || 1));
  launcherState.activeWizardStep = n;
  applyWizardLayoutMode();
  if (scrollTop) {
    const target = $(`launch-step-${n}`);
    target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

let _qrModulePromise = null;
function loadQrCodeModule() {
  if (!_qrModulePromise) {
    _qrModulePromise = import(/* @vite-ignore */ 'https://esm.sh/qrcode@1.5.4').catch(() => null);
  }
  return _qrModulePromise;
}

async function renderQrSvgInto(container, text) {
  if (!container || !text) return;
  container.textContent = 'Generating QR…';
  try {
    const mod = await loadQrCodeModule();
    const toStringFn = mod?.toString || mod?.default?.toString;
    if (typeof toStringFn !== 'function') {
      container.textContent = 'Use Deep Link or Copy URI';
      return;
    }
    const svgText = await toStringFn(text, { type: 'svg', margin: 1, width: 160, color: { dark: '#040914', light: '#ffffff' } });
    const parsed = new DOMParser().parseFromString(svgText, 'image/svg+xml');
    const svgEl = parsed.documentElement;
    if (svgEl && svgEl.tagName.toLowerCase() === 'svg') {
      container.textContent = '';
      container.appendChild(document.importNode(svgEl, true));
    } else {
      container.textContent = 'Use Deep Link or Copy URI';
    }
  } catch {
    container.textContent = 'Use Deep Link or Copy URI';
  }
}

let _wcSignClientModulePromise = null;
function loadWalletConnectSignClientModule() {
  if (!_wcSignClientModulePromise) {
    _wcSignClientModulePromise = import(/* @vite-ignore */ 'https://esm.sh/@walletconnect/sign-client@2.20.2').catch((err) => {
      _wcSignClientModulePromise = null;
      throw new Error(`Could not load @walletconnect/sign-client: ${err?.message || err}`);
    });
  }
  return _wcSignClientModulePromise;
}

function syncWcProjectIdUi() {
  const hasServerId = Boolean(launcherState.wcProjectId);
  if ($('wc-project-id-input') && hasServerId) $('wc-project-id-input').value = launcherState.wcProjectId;
  if ($('wc-universal-project-input') && hasServerId) $('wc-universal-project-input').value = launcherState.wcProjectId;
  if ($('wc-project-id-row')) $('wc-project-id-row').hidden = hasServerId;
  if ($('wc-relay-ready-badge')) $('wc-relay-ready-badge').hidden = !hasServerId;
  if ($('wc-server-restart-row')) $('wc-server-restart-row').hidden = !hasServerId;
  if ($('wc-universal-project-row')) $('wc-universal-project-row').hidden = hasServerId;
  if ($('wc-universal-relay-badge')) $('wc-universal-relay-badge').hidden = !hasServerId;
  if ($('wc-universal-restart-row')) $('wc-universal-restart-row').hidden = !hasServerId;
}

async function fetchPublicLaunchConfig() {
  try {
    const res = await fetch('/api/public-config.json');
    if (!res.ok) return;
    const data = await res.json();
    if (typeof data?.walletConnectProjectId === 'string' && data.walletConnectProjectId.trim()) {
      launcherState.wcProjectId = data.walletConnectProjectId.trim();
      syncWcProjectIdUi();
    }
  } catch {}
}

async function getOrInitWcSignClient(projectId) {
  const mod = await loadWalletConnectSignClientModule();
  const SignClient = mod?.SignClient || mod?.default;
  if (!SignClient || typeof SignClient.init !== 'function') {
    throw new Error('SignClient.init not available in @walletconnect/sign-client');
  }
  if (!_universalWcClient || _universalWcClientProjectId !== projectId) {
    _universalWcClient = await SignClient.init({
      projectId,
      metadata: {
        name: 'Agent OS Protocol — Personal Agent Launcher',
        description: 'Launch and govern your verified personal AI shopping agent (Concordium ID + x402 + WalletConnect CAIP-397).',
        url: 'https://agent-os-protocol.com/launch/',
        icons: ['https://agent-os-protocol.com/favicon.svg'],
      },
    });
    _universalWcClientProjectId = projectId;
  }
  return _universalWcClient;
}

async function startConcordiumWalletConnectPairing() {
  const statusEl = $('wc-pairing-status');
  const uriContainer = $('wc-uri-container');
  const uriText = $('wc-uri-text');
  const deepLinkBtn = $('wc-deeplink-btn');
  const qrBox = $('ccd-wc-qr-box');
  const projectId = ($('wc-project-id-input')?.value?.trim() || launcherState.wcProjectId || '').trim();

  if (!projectId) {
    if (statusEl) {
      statusEl.textContent = 'WalletConnect v2 relay needs a free Reown Project ID (paste one above from dashboard.reown.com, or link your 50-char Concordium address directly below without any Project ID).';
      statusEl.style.color = '#fde68a';
    }
    return;
  }

  if (statusEl) {
    statusEl.style.color = 'var(--color-cyan)';
    statusEl.textContent = 'Generating Concordium WalletConnect v2 QR & deep link…';
  }
  try {
    const signClient = await getOrInitWcSignClient(projectId);
    const { uri, approval } = await signClient.connect({
      requiredNamespaces: {
        ccd: {
          chains: ['ccd:mainnet'],
          methods: [
            'sign_and_send_transaction',
            'sign_and_send_sponsored_transaction',
            'sign_message',
            'request_verifiable_presentation',
          ],
          events: ['chain_changed', 'accounts_changed'],
        },
      },
    });
    if (uri) {
      if (uriText) uriText.textContent = uri;
      if (deepLinkBtn) deepLinkBtn.href = `concordiumwallet://wc?uri=${encodeURIComponent(uri)}`;
      if (uriContainer) uriContainer.hidden = false;
      void renderQrSvgInto(qrBox, uri);
      if (statusEl) statusEl.textContent = '✓ QR code & deep link ready! Scan with Concordium Mobile / CryptoX or tap "Open Concordium Mobile App".';
    }
    const session = await approval();
    const { account: addr, connector } = await bindConcordiumSession(signClient, session, 'ccd:mainnet');
    launcherState.activeWcConnector = connector;
    bindConcordiumMobileAccount(addr, 'Concordium Mobile (WalletConnect)', true);
    if (uriContainer) uriContainer.hidden = true;
    if (statusEl) statusEl.textContent = `✓ Connected Concordium Mobile account ${addr.slice(0, 8)}…${addr.slice(-6)} via WalletConnect v2!`;
  } catch (err) {
    if (statusEl) {
      statusEl.style.color = '#fca5a5';
      statusEl.textContent = `WalletConnect pairing did not complete: ${err instanceof Error ? err.message : String(err)}. You can still link your 50-char Concordium address directly below.`;
    }
  }
}

let _universalWcClient = null;
let _universalWcClientProjectId = '';

async function startUniversalWalletConnectPairing() {
  const statusEl = $('wc-universal-status');
  const uriContainer = $('wc-universal-uri-container');
  const uriText = $('wc-universal-uri-text');
  const qrBox = $('wc-universal-qr-box');
  const projectId = ($('wc-universal-project-input')?.value?.trim() || launcherState.wcProjectId || '').trim();

  if (!projectId) {
    if (statusEl) {
      statusEl.style.color = '#fde68a';
      statusEl.textContent = 'Enter a free Reown / WalletConnect Project ID above (from dashboard.reown.com) to generate a QR code & deep links for 700+ wallets.';
    }
    return;
  }

  if (statusEl) {
    statusEl.style.color = 'var(--color-cyan)';
    statusEl.textContent = 'Initializing WalletConnect v2 relay for 700+ EVM & Solana wallets…';
  }
  try {
    const signClient = await getOrInitWcSignClient(projectId);
    const { uri, approval } = await signClient.connect({
      optionalNamespaces: {
        eip155: {
          chains: ['eip155:1', 'eip155:8453', 'eip155:56', 'eip155:137', 'eip155:42161', 'eip155:10'],
          methods: ['personal_sign', 'eth_sendTransaction', 'wallet_grantPermissions'],
          events: ['chainChanged', 'accountsChanged'],
        },
        solana: {
          chains: ['solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'],
          methods: ['solana_signMessage', 'solana_signTransaction'],
          events: [],
        },
      },
    });

    if (uri) {
      const enc = encodeURIComponent(uri);
      if (uriText) uriText.textContent = uri;
      if ($('wc-uni-link-native')) $('wc-uni-link-native').href = uri;
      if ($('wc-uni-link-metamask')) $('wc-uni-link-metamask').href = `https://metamask.app.link/wc?uri=${enc}`;
      if ($('wc-uni-link-phantom')) $('wc-uni-link-phantom').href = `https://phantom.app/ul/v1/wc?uri=${enc}`;
      if ($('wc-uni-link-trust')) $('wc-uni-link-trust').href = `https://link.trustwallet.com/wc?uri=${enc}`;
      if ($('wc-uni-link-rainbow')) $('wc-uni-link-rainbow').href = `https://rnbwapp.com/wc?uri=${enc}`;
      if ($('wc-uni-link-coinbase')) $('wc-uni-link-coinbase').href = `https://go.cb-w.com/wc?uri=${enc}`;
      if (uriContainer) uriContainer.hidden = false;
      void renderQrSvgInto(qrBox, uri);
      if (statusEl) statusEl.textContent = '✓ Scan the QR code with any WalletConnect v2 wallet (MetaMask, Phantom, Trust, Rainbow, Coinbase, Ledger, Safe…) or tap a mobile app button below.';
    }

    const session = await approval();
    const peerName = session?.peer?.metadata?.name || 'WalletConnect Wallet';
    const boundSummary = [];
    const evmAccounts = session?.namespaces?.eip155?.accounts || [];
    for (const caip10 of evmAccounts) {
      const parts = String(caip10).split(':');
      if (parts.length < 3) continue;
      const chainId = Number(parts[1]);
      const addr = parts.slice(2).join(':');
      const caip2 = `eip155:${chainId}`;
      const netName = EVM_CHAIN_NAMES[chainId] || `EVM Chain #${chainId}`;
      upsertWallet({
        family: 'evm',
        chain: caip2,
        networkName: netName,
        walletName: `${peerName} (WalletConnect)`,
        address: addr,
        label: `${peerName} — ${netName}`,
        primary: false,
        proofSigned: true,
      });
      boundSummary.push(`${netName} (${addr.slice(0, 6)}…${addr.slice(-4)})`);
    }
    const solAccounts = session?.namespaces?.solana?.accounts || [];
    for (const caip10 of solAccounts) {
      const parts = String(caip10).split(':');
      if (parts.length < 3) continue;
      const addr = parts.slice(2).join(':');
      upsertWallet({
        family: 'solana',
        chain: 'solana:mainnet',
        networkName: 'Solana',
        walletName: `${peerName} (WalletConnect)`,
        address: addr,
        label: `${peerName} — Solana`,
        primary: false,
        proofSigned: true,
      });
      boundSummary.push(`Solana (${addr.slice(0, 6)}…${addr.slice(-4)})`);
    }

    if (boundSummary.length > 0) {
      renderWallets();
      saveProfileToLocalStorage();
      if (uriContainer) uriContainer.hidden = true;
      if ($('wc-universal-panel')) $('wc-universal-panel').hidden = true;
      const msg = `✓ Linked ${peerName} via WalletConnect v2: ${boundSummary.join(', ')}.`;
      if (statusEl) statusEl.textContent = msg;
      setStep1Feedback(msg);
      logLine(msg);
    } else if (statusEl) {
      statusEl.style.color = '#fde68a';
      statusEl.textContent = `Connected ${peerName}, but no EVM or Solana accounts were shared. Approve at least one chain account in your wallet.`;
    }
  } catch (err) {
    if (statusEl) {
      statusEl.style.color = '#fca5a5';
      statusEl.textContent = `WalletConnect pairing did not complete: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
}

function bindConcordiumMobileAccount(addr, walletLabel, proofSigned) {
  launcherState.ownerAddress = addr;
  launcherState.ownerDid = `did:ccd:mainnet:${addr}`;
  launcherState.network = 'mainnet';
  launcherState.isDemoIdentity = false;
  upsertWallet({
    family: 'concordium',
    chain: 'ccd:mainnet',
    networkName: 'Concordium Mainnet',
    walletName: walletLabel,
    address: addr,
    label: walletLabel,
    primary: true,
    proofSigned,
  });
  renderWallets();
  if ($('ccd-missing-banner')) $('ccd-missing-banner').hidden = true;
  if ($('ccd-mobile-wc-panel')) $('ccd-mobile-wc-panel').hidden = true;
  setStep1Feedback(`✓ Connected ${walletLabel} (${addr.slice(0, 8)}…${addr.slice(-6)}). Next: continue to Step 2.`);
  logLine(`Connected ${walletLabel}: ${addr} -> ${launcherState.agentDid}.`);
  saveProfileToLocalStorage();
}

const DEFAULT_AGENT_AVATAR_PATH = '/assets/default-agent-avatar.svg';
const DEFAULT_AGENT_AVATAR_PUBLIC_URL = 'https://agent-os-protocol.com/assets/default-agent-avatar.svg';

function updateAgentAvatarPreview(url) {
  const clean = String(url || '').trim();
  const img = $('agent-avatar-preview-img');
  const ph = $('agent-avatar-placeholder');
  if (img) {
    img.hidden = false;
    if (!img.dataset.errorBound) {
      img.dataset.errorBound = '1';
      img.addEventListener('error', () => {
        if (img.getAttribute('src') !== DEFAULT_AGENT_AVATAR_PATH) {
          img.src = DEFAULT_AGENT_AVATAR_PATH;
          launcherState.avatarBrokenFallback = true;
          if ($('agent-avatar-status')) {
            $('agent-avatar-status').textContent = 'Previous avatar URL could not be loaded — showing default Agent OS emblem. Upload or generate a new avatar anytime.';
          }
        }
      });
    }
    launcherState.avatarBrokenFallback = false;
    img.src = clean && /^https?:\/\//i.test(clean) ? clean : DEFAULT_AGENT_AVATAR_PATH;
  }
  if (ph) ph.hidden = true;
}

function saveProfileToLocalStorage() {
  try {
    // v5.0.0 Allowlist-Only Browser Storage: persists ONLY harmless UI preferences, budget reference,
    // mint proof, receipts, and freeze-retry flags. NEVER persists unsigned active spending limits,
    // approval modes, Unlimited checkboxes, or seller/service allowlists (hydrated strictly from signed policy!).
    const profile = {
      agentName: $('agent-name')?.value || '',
      agentSlug: $('agent-slug')?.value || '',
      avatarUrl: $('agent-avatar-url')?.value?.trim() || '',
      template: $('agent-template')?.value || 'research-shopping',
      instructions: $('agent-instructions')?.value || '',
      spendAssetRail: $('spend-asset-rail')?.value || 'ccd:mainnet|CCD|6',
      activeBudgetId: launcherState.activeBudgetId || '',
      activePolicyVersion: Number(launcherState.activePolicyVersion || 0),
      spendDetached: Boolean(launcherState.spendDetached),
      modelProvider: $('model-provider')?.value || 'openai',
      modelId: $('model-id')?.value || 'gpt-4o-mini',
      reasoningEffort: $('model-effort')?.value || 'auto',
      aiMode: launcherState.aiMode,
      desiredFrozen: Boolean(launcherState.desiredFrozen),
      acknowledgedFrozen: Boolean(launcherState.acknowledgedFrozen),
      mintProof: launcherState.mintProof,
      receipts: launcherState.receipts.slice(0, 30),
      updatedAt: new Date().toISOString(),
    };
    localStorage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(profile));
  } catch {}
}

function restoreProfileFromLocalStorage() {
  try {
    const raw = localStorage.getItem(PROFILE_STORAGE_KEY);
    if (!raw) return false;
    const p = JSON.parse(raw);
    if (!p || typeof p !== 'object') return false;
    // Restore ONLY allowlisted harmless UI preferences (NEVER unsigned limits, Unlimited flags, or active permissions!)
    if (p.agentName && $('agent-name')) $('agent-name').value = p.agentName;
    if (p.agentSlug && $('agent-slug')) $('agent-slug').value = p.agentSlug;
    if (typeof p.avatarUrl === 'string' && p.avatarUrl && $('agent-avatar-url')) {
      $('agent-avatar-url').value = p.avatarUrl;
      updateAgentAvatarPreview(p.avatarUrl);
    }
    if (p.template && $('agent-template')) $('agent-template').value = p.template;
    if (p.instructions && $('agent-instructions')) $('agent-instructions').value = p.instructions;
    if (typeof p.spendAssetRail === 'string' && $('spend-asset-rail')) $('spend-asset-rail').value = p.spendAssetRail;
    launcherState.spendDetached = p.spendDetached === true;
    if (!launcherState.spendDetached && typeof p.activeBudgetId === 'string' && p.activeBudgetId) launcherState.activeBudgetId = p.activeBudgetId;
    if (Number.isFinite(Number(p.activePolicyVersion)) && Number(p.activePolicyVersion) > 0) {
      launcherState.activePolicyVersion = Number(p.activePolicyVersion);
    }
    if (p.modelProvider && $('model-provider')) $('model-provider').value = p.modelProvider;
    populateModelSelect($('model-provider')?.value || 'openai', null, p.modelId || '');
    if (p.reasoningEffort && $('model-effort')) $('model-effort').value = p.reasoningEffort;
    if (typeof p.aiMode === 'string') launcherState.aiMode = p.aiMode;
    launcherState.desiredFrozen = Boolean(p.desiredFrozen || p.frozen);
    launcherState.acknowledgedFrozen = Boolean(p.acknowledgedFrozen);
    launcherState.frozen = Boolean(launcherState.desiredFrozen || launcherState.acknowledgedFrozen);
    if (p.mintProof && typeof p.mintProof === 'object') {
      launcherState.mintProof = p.mintProof;
    }
    if (Array.isArray(p.receipts)) {
      launcherState.receipts = p.receipts.slice(0, 30);
    }
    const banner = $('saved-profile-banner');
    const titleEl = $('saved-profile-title');
    const metaEl = $('saved-profile-meta');
    if (banner && p.agentName) {
      const railParts = String(p.spendAssetRail || 'ccd:mainnet|CCD|6').split('|');
      const assetSym = String(railParts[1] || 'CCD').replace(/^PLT:/i, '').toUpperCase();
      if (titleEl) titleEl.textContent = `Welcome back — "${p.agentName}" is ready.`;
      if (metaEl) {
        const mintNote = p.mintProof?.txHash ? ` · On-chain <10082,0> Tx ${String(p.mintProof.txHash).slice(0, 12)}…` : '';
        const budgetNote = p.activeBudgetId ? `Active signed budget: ${p.activeBudgetId} (${assetSym})` : `Browse Only (0 ${assetSym} autonomous cap · manual wallet checkout available)`;
        metaEl.textContent = `${budgetNote} · ${launcherState.receipts.length} saved receipt(s)${mintNote}`;
      }
      banner.hidden = false;
    }
    return true;
  } catch {
    return false;
  }
}

function buildHostedCommerceMcpUrlFromForm() {
  const cfg = readConfigFromForm();
  // v5.0.0: Never encode live spending authority or limits into unauthenticated query URLs.
  // Discovery hints only — live spending requires a signed Spend Control policy bound to an authenticated budget.
  const u = new URL(HOSTED_COMMERCE_MCP_URL);
  u.searchParams.set('agentDid', cfg.agentDid);
  const chains = cfg.wallets.map((w) => w.chain).filter(Boolean);
  if (chains.length > 0) u.searchParams.set('chains', [...new Set(chains)].join(','));
  return u.toString();
}

function buildClaudeMcpbJsonFromForm() {
  const cfg = readConfigFromForm();
  const remoteUrl = buildHostedCommerceMcpUrlFromForm();
  return {
    dxt_version: '0.2',
    mcpb_version: '1.0',
    name: `agent-os-${cfg.agentSlug}`,
    display_name: `${cfg.agentName} (Agent OS Protocol)`,
    version: '4.7.0',
    description: `Non-custodial read-only discovery & x402 quote tools for ${cfg.agentDid} (zero private keys or embedded paid limits).`,
    author: { name: 'Agent OS Protocol', url: 'https://agent-os-protocol.com/launch/' },
    license: 'Apache-2.0',
    server: {
      type: 'streamable-http',
      url: remoteUrl,
    },
    security: {
      custodialKeys: false,
      embedsApiKeys: false,
      embedsSpendLimits: false,
      chatNotificationCannotSign: true,
    },
  };
}

function renderReceiptsHistory() {
  const list = $('receipts-history-list');
  const countEl = $('receipts-count');
  if (countEl) countEl.textContent = String(launcherState.receipts.length);
  if (!list) return;
  list.textContent = '';
  if (launcherState.receipts.length === 0) {
    const empty = document.createElement('span');
    empty.style.fontSize = '12px';
    empty.style.color = 'var(--color-text-muted)';
    empty.textContent = 'No orders approved or blocked yet. Every wallet approval or guardrail refusal is recorded here with a verifiable SHA-256 digest.';
    list.appendChild(empty);
    return;
  }
  for (const r of launcherState.receipts) {
    const row = document.createElement('div');
    row.className = 'receipt-item';
    const left = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = `${r.status === 'approved' ? '✓' : '✗'} ${r.itemName || r.merchant} — $${Number(r.amountUsd || 0).toFixed(2)}`;
    const meta = document.createElement('div');
    meta.style.fontSize = '11px';
    meta.style.color = 'var(--color-text-muted)';
    meta.textContent = `${r.merchant} · ${r.mode} · digest=${String(r.digest || '').slice(0, 16)}… · ${String(r.at || '').slice(0, 19).replace('T', ' ')}`;
    left.appendChild(title);
    left.appendChild(meta);
    row.appendChild(left);
    list.appendChild(row);
  }
}

function recordReceiptEntry(entry) {
  launcherState.receipts.unshift({
    ...entry,
    at: new Date().toISOString(),
  });
  launcherState.receipts = launcherState.receipts.slice(0, 30);
  renderReceiptsHistory();
  updateBudgetAndStepperUi();
  saveProfileToLocalStorage();
}

function renderCartBar() {
  const bar = $('shopping-cart-bar');
  const summary = $('shopping-cart-summary');
  if (!bar || !summary) return;
  if (launcherState.cart.length === 0) {
    bar.hidden = true;
    return;
  }
  const total = launcherState.cart.reduce((s, item) => s + Number(item.amountUsd || 0), 0);
  bar.hidden = false;
  summary.textContent = `Cart: ${launcherState.cart.length} item(s) · Total $${total.toFixed(3)} USD (${launcherState.cart.map((i) => i.name).join(', ')})`;
}

function getAllowedSellersList() {
  const raw = $('allowed-sellers')?.value?.trim() || '';
  return raw ? raw.split(',').map((s) => s.trim()).filter(Boolean) : [];
}

function toggleAllowedSellerHost(host) {
  const cleanHost = String(host || '').trim().toLowerCase();
  if (!cleanHost) return false;
  const current = getAllowedSellersList();
  const exists = current.some((s) => s.toLowerCase() === cleanHost);
  const next = exists
    ? current.filter((s) => s.toLowerCase() !== cleanHost)
    : [...current, cleanHost];
  if ($('allowed-sellers')) $('allowed-sellers').value = next.join(', ');
  saveProfileToLocalStorage();
  updateBudgetAndStepperUi();
  return !exists;
}

function appendChatMessage(role, text, cards = []) {
  const stream = $('shopping-chat-stream');
  if (!stream) return;
  const bubble = document.createElement('div');
  bubble.className = `chat-msg ${role === 'user' ? 'user' : 'agent'}`;
  const body = document.createElement('div');
  body.textContent = text;
  bubble.appendChild(body);

  if (Array.isArray(cards) && cards.length > 0) {
    const grid = document.createElement('div');
    grid.className = 'chat-cards-grid';
    for (const svc of cards) {
      grid.appendChild(createServiceCardElement(svc, true));
    }
    bubble.appendChild(grid);
  }
  stream.appendChild(bubble);
  stream.scrollTop = stream.scrollHeight;
}

// Draw locally so the service directory does not need an icon font or a remote script.
function serviceActionIcon(kind) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  for (const [key, value] of Object.entries({
    viewBox: '0 0 24 24', width: '21', height: '21', fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  })) svg.setAttribute(key, value);
  const path = document.createElementNS(ns, 'path');
  const shield = 'M12 2 21 5.6V11C21 16.4 16.3 20.1 12 22 7.7 20.1 3 16.4 3 11V5.6Z';
  path.setAttribute('d', kind === 'cart'
    ? 'M2 3H5L8 15H19L22 7H6 M11 20a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0 M20 20a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0'
    : shield + (kind === 'allowed' ? ' M8 11.8 10.6 14.4 16.3 8.7' : ' M8.5 11.5H15.5 M12 8V15'));
  svg.appendChild(path);
  return svg;
}

function updateStoreButton(button) {
  const store = button.dataset.store;
  const allowed = getAllowedSellersList().some(s => s.toLowerCase() === store.toLowerCase());
  button.setAttribute('aria-pressed', String(allowed));
  button.setAttribute('aria-label', 'Allow store ' + store);
  button.title = allowed ? 'Remove ' + store + ' from allowed stores' : 'Allow store ' + store;
  button.replaceChildren(serviceActionIcon(allowed ? 'allowed' : 'allow'));
}

function createServiceCardElement(svc, compact = false) {
  const card = document.createElement('div');
  card.className = 'x402-service-card';

  const head = document.createElement('div');
  head.className = 'x402-service-head';
  const nameEl = document.createElement('strong');
  nameEl.textContent = svc.name || 'x402 Service';
  const priceEl = document.createElement('span');
  priceEl.className = 'x402-price-pill';
  const priceNum = typeof svc.min_price_usd === 'number' ? svc.min_price_usd : 0.01;
  priceEl.textContent = priceNum > 0 ? `$${priceNum < 0.01 ? priceNum.toFixed(4) : priceNum.toFixed(3)}` : 'Quote';
  head.appendChild(nameEl);
  head.appendChild(priceEl);

  const descEl = document.createElement('div');
  descEl.style.color = 'var(--color-text-muted)';
  descEl.style.lineHeight = '1.4';
  const rawDesc = String(svc.description || '');
  descEl.textContent = rawDesc.length > (compact ? 110 : 140) ? `${rawDesc.slice(0, compact ? 107 : 137)}…` : rawDesc;

  const tags = document.createElement('div');
  tags.className = 'x402-tags';
  const catTag = document.createElement('span');
  catTag.className = 'x402-tag';
  catTag.textContent = svc.category || 'x402';
  tags.appendChild(catTag);
  const nets = Array.isArray(svc.network_names) && svc.network_names.length > 0
    ? svc.network_names
    : (Array.isArray(svc.networks_caip2) ? svc.networks_caip2.map(getNetworkDisplayName) : ['Base']);
  for (const net of nets.slice(0, 3)) {
    const nTag = document.createElement('span');
    nTag.className = 'x402-tag';
    nTag.textContent = net;
    tags.appendChild(nTag);
  }
  if (typeof svc.uptime_24h === 'number') {
    const uTag = document.createElement('span');
    uTag.className = 'x402-tag';
    uTag.textContent = `${svc.uptime_24h.toFixed(1)}% up`;
    tags.appendChild(uTag);
  }

  let host = '';
  try { host = new URL(svc.base_url).hostname.toLowerCase(); } catch {}
  const actions = document.createElement('div');
  actions.className = 'launch-actions x402-actions';
  actions.style.marginTop = '4px';

  const allowBtn = document.createElement('button');
  allowBtn.type = 'button';
  allowBtn.className = 'launch-btn secondary sm x402-icon';
  allowBtn.dataset.store = host || svc.name || '';
  updateStoreButton(allowBtn);
  allowBtn.addEventListener('click', () => {
    toggleAllowedSellerHost(allowBtn.dataset.store);
    // Update every listing for this seller in place, retaining keyboard focus.
    document.querySelectorAll('.x402-icon[data-store]').forEach(updateStoreButton);
  });

  const cartBtn = document.createElement('button');
  cartBtn.type = 'button';
  cartBtn.className = 'launch-btn secondary sm x402-icon';
  cartBtn.title = 'Add to cart';
  cartBtn.setAttribute('aria-label', 'Add ' + (svc.name || 'service') + ' to cart');
  cartBtn.appendChild(serviceActionIcon('cart'));
  cartBtn.addEventListener('click', () => {
    launcherState.cart.push({
      name: svc.name,
      merchant: host || svc.name,
      merchantUrl: svc.base_url,
      amountUsd: priceNum > 0 ? priceNum : 0.01,
      supportsX402: true,
      serviceSlug: svc.serviceSlug || '',
      isAgentOsHosted: Boolean(svc.isAgentOsHosted),
      serviceCategory: svc.serviceCategory || '',
      paymentRails: Array.isArray(svc.paymentRails) ? svc.paymentRails : [],
      sampleInput: svc.sampleInput || {},
    });
    renderCartBar();
    appendChatMessage('agent', `Added "${svc.name}" ($${(priceNum > 0 ? priceNum : 0.01).toFixed(3)}) to your shopping cart. Click "Review & Checkout Cart" in Step 4 to enter your instructions and pay with your wallet.`);
  });

  const buyBtn = document.createElement('button');
  buyBtn.type = 'button';
  buyBtn.className = 'launch-btn sm';
  buyBtn.textContent = svc.isAgentOsHosted ? 'Order & Pay (Wallet)' : 'Check Policy & Quote';
  buyBtn.addEventListener('click', () => {
    goToWizardStep(4, true);
    if (svc.isAgentOsHosted && svc.serviceSlug) {
      openLiveOrderComposer(svc);
    } else {
      void proposeGovernedPurchase({
        itemName: svc.name,
        merchant: host || svc.name,
        merchantUrl: svc.base_url,
        amountUsd: priceNum > 0 ? priceNum : 0.01,
        supportsX402: true,
        policyPreflightOnly: true,
      });
    }
  });

  actions.appendChild(buyBtn);
  actions.appendChild(cartBtn);
  if (!compact) actions.appendChild(allowBtn);

  const topWrap = document.createElement('div');
  topWrap.style.display = 'flex';
  topWrap.style.flexDirection = 'column';
  topWrap.style.gap = '6px';
  topWrap.appendChild(head);
  topWrap.appendChild(descEl);
  topWrap.appendChild(tags);

  card.appendChild(topWrap);
  card.appendChild(actions);
  return card;
}

function getFilteredX402Services(queryOverride = null) {
  const q = (queryOverride !== null ? queryOverride : ($('x402-search-input')?.value || '')).trim().toLowerCase();
  const cat = ($('x402-category-select')?.value || 'all').toLowerCase();
  const filterBudget = Boolean($('x402-filter-budget')?.checked);
  const filterChains = Boolean($('x402-filter-chains')?.checked);
  const maxTx = Number($('cap-per-tx')?.value ?? 0);
  const linkedChains = new Set(launcherState.wallets.map((w) => String(w.chain || '').toLowerCase()));

  return launcherState.x402Services.filter((s) => {
    if (cat !== 'all' && String(s.category || '').toLowerCase() !== cat) return false;
    if (filterBudget && maxTx > 0 && typeof s.min_price_usd === 'number' && s.min_price_usd > maxTx) return false;
    if (filterChains && linkedChains.size > 0) {
      const svcChains = Array.isArray(s.networks_caip2) ? s.networks_caip2.map((c) => String(c).toLowerCase()) : [];
      const matches = svcChains.some((c) => linkedChains.has(c) || (c.startsWith('solana:') && [...linkedChains].some((l) => l.startsWith('solana:'))));
      if (!matches) return false;
    }
    if (q) {
      const hay = `${s.name || ''} ${s.description || ''} ${s.category || ''} ${s.base_url || ''} ${(s.network_names || []).join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function renderX402Directory() {
  const grid = $('x402-directory-grid');
  const status = $('x402-directory-status');
  if (!grid) return;
  const list = getFilteredX402Services();
  grid.textContent = '';
  if (list.length === 0) {
    if (status) status.textContent = 'No x402 services match your current filters — try clearing the search box or unchecking "Match my linked wallets".';
    return;
  }
  if (status) {
    status.textContent = `Showing ${Math.min(6, list.length)} of ${list.length} payment-ready x402 services. Use the cart to save a service or the shield to edit allowed stores.`;
  }
  for (const svc of list.slice(0, 6)) {
    grid.appendChild(createServiceCardElement(svc, false));
  }
}

async function loadLiveX402Directory() {
  const status = $('x402-directory-status');
  if (status) status.textContent = 'Refreshing live Concordium & multi-chain x402 services from Agent OS Marketplace + x402-list.com…';
  try {
    const [statsRes, svcRes, mktRes] = await Promise.all([
      fetch(X402_LIST_STATS_URL, { headers: { Accept: 'application/json' } }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetch(X402_LIST_SERVICES_URL, { headers: { Accept: 'application/json' } }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetch(`${LOBBY_API_BASE}/api/v1/marketplace/services`, { headers: { Accept: 'application/json' } }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);
    if (statsRes?.data) {
      const d = statsRes.data;
      launcherState.x402Stats = d;
      if ($('x402-stat-services') && d.total_services) $('x402-stat-services').textContent = `${Number(d.total_services).toLocaleString()} Services`;
      if ($('x402-stat-endpoints') && d.total_endpoints) $('x402-stat-endpoints').textContent = `${Number(d.total_endpoints).toLocaleString()} Endpoints`;
      if ($('x402-stat-uptime') && d.avg_uptime_24h) $('x402-stat-uptime').textContent = `${Number(d.avg_uptime_24h).toFixed(1)}% Uptime`;
      if ($('x402-stat-median') && d.pricing?.median_price_usd !== undefined) $('x402-stat-median').textContent = `$${Number(d.pricing.median_price_usd).toFixed(2)} Median`;
    }
    const agentOsVerified = Array.isArray(mktRes?.services)
      ? mktRes.services
          .filter((s) => s && s.backendReady === true && s.status !== 'paused')
          .map((s) => ({
            slug: s.slug,
            serviceSlug: s.slug,
            isAgentOsHosted: true,
            serviceCategory: s.category || 'custom',
            paymentRails: Array.isArray(s.paymentRails) ? s.paymentRails : [],
            sampleInput: s.sampleInput || {},
            name: s.title,
            description: s.description,
            base_url: s.quoteUrl || `${LOBBY_API_BASE}/x402/services/${encodeURIComponent(s.slug)}`,
            category: s.category === 'image-avatars' ? 'AI' : 'Data',
            verified: Boolean(s.verified),
            payment_ready: true,
            min_price_usd: Math.min(...(s.paymentRails || [{ amountUsdEstimate: 0.05 }]).map((r) => Number(r.amountUsdEstimate || 0.05))),
            networks_caip2: [...new Set((s.paymentRails || []).map((r) => r.chain))],
            network_names: [...new Set((s.paymentRails || []).map((r) => r.networkName))],
            uptime_24h: 100,
          }))
      : [];
    const safeLive = Array.isArray(svcRes?.data)
      ? svcRes.data.filter((s) => typeof s?.base_url === 'string' && s.base_url.startsWith('https://') && s.name)
      : [];
    if (agentOsVerified.length > 0 || safeLive.length > 0) {
      const seen = new Set(agentOsVerified.map((s) => s.slug));
      launcherState.x402Services = [
        ...agentOsVerified,
        ...FALLBACK_X402_SERVICES.slice(0, 1).filter((s) => !seen.has(s.slug)),
        ...safeLive.filter((s) => !seen.has(s.slug)),
      ];
    }
    const taskSel = $('hosted-task-service');
    if (taskSel) {
      const prevVal = taskSel.value;
      taskSel.textContent = '';
      for (const s of agentOsVerified) {
        const ccdRail = (s.paymentRails || []).find((r) => String(r.chain || '').startsWith('ccd:') && String(r.asset || '').toUpperCase() === 'CCD');
        if (!ccdRail) continue;
        const opt = document.createElement('option');
        opt.value = s.slug;
        opt.textContent = `${s.name} (${ccdRail.amountDisplay} CCD · ${ccdRail.networkName})`;
        taskSel.appendChild(opt);
      }
      // Section 3: Include server-verified external x402 catalog entries (resolved strictly server-side by slug!)
      try {
        const catRes = await fetch(`${LOBBY_API_BASE}/api/v1/hosted-tasks/catalog`);
        if (catRes.ok) {
          const catData = await catRes.json().catch(() => ({}));
          const extList = Array.isArray(catData?.verifiedExternalServices) ? catData.verifiedExternalServices : [];
          for (const ext of extList) {
            if (!ext?.serviceSlug) continue;
            const opt = document.createElement('option');
            opt.value = ext.serviceSlug;
            opt.dataset.verifiedExternal = '1';
            opt.textContent = `${ext.serviceName || ext.serviceSlug} [Verified External · ${ext.network || 'ccd:mainnet'}]`;
            taskSel.appendChild(opt);
          }
        }
      } catch {
        // optional external catalog
      }
      if (taskSel.options.length === 0) {
        const opt = document.createElement('option');
        opt.value = 'my-avatar-studio';
        opt.textContent = 'My Avatar Studio (Concordium Mainnet CCD)';
        taskSel.appendChild(opt);
      } else if (prevVal && [...taskSel.options].some((o) => o.value === prevVal)) {
        taskSel.value = prevVal;
      }
    }
  } catch {
    // Keep graceful fallback list
  }
  renderX402Directory();
}

function updateOrderComposerPolicyAndButton() {
  const svc = launcherState.activeOrderService;
  const badgeEl = $('order-policy-badge');
  const execBtn = $('btn-execute-live-order');
  const railSel = $('order-rail-select');
  if (!svc || !badgeEl || !execBtn || !railSel) return;

  const cfg = readConfigFromForm();
  const rails = Array.isArray(svc.paymentRails) ? svc.paymentRails : [];
  const railIdx = Number(railSel.value);
  const rail = Number.isInteger(railIdx) ? rails[railIdx] : undefined;
  if (!rail) {
    badgeEl.style.color = '#fca5a5';
    badgeEl.textContent = '✗ Blocked [QUOTE_RAIL_REQUIRED]: Select a valid payment rail first.';
    execBtn.disabled = true;
    return;
  }
  const railParts = String($('spend-asset-rail')?.value || 'ccd:mainnet|CCD|6').split('|');
  const spendAssetSym = String(railParts[1] || 'CCD').replace(/^PLT:/i, '').toUpperCase();
  const rawEstimate = rail.amountUsdEstimate ?? svc.min_price_usd;
  const amtUsd = rawEstimate !== undefined && rawEstimate !== null && Number.isFinite(Number(rawEstimate)) ? Number(rawEstimate) : NaN;
  const amtAsset = Number(rail.amountDisplay);
  const sameAssetAsSpend = String(rail.asset || '').toUpperCase() === spendAssetSym;

  if (launcherState.frozen || launcherState.desiredFrozen) {
    badgeEl.style.color = '#fca5a5';
    badgeEl.textContent = '✗ Blocked [AGENT_FROZEN]: Spending is paused. Confirm unfreeze above before paying.';
    execBtn.disabled = true;
    return;
  }
  // Mode 1 (Manual Browser Wallet Checkout) is intentionally usable even when autonomous Spend Control
  // is in Browse Only ($0): every order requires an explicit 1-order browser wallet signature and NEVER
  // grants future autonomous spending authority!
  const usdInfo = Number.isFinite(amtUsd) && amtUsd > 0 ? ` (display est. ~$${amtUsd < 0.1 ? amtUsd.toFixed(4) : amtUsd.toFixed(2)})` : '';
  badgeEl.style.color = '#86efac';
  badgeEl.textContent = `Mode 1 · Manual Wallet Checkout (1-Order Direct Wallet Sign): ${rail.amountDisplay} ${rail.asset}${usdInfo}. Works with zero autonomous budget; your browser wallet verifies exact payee, amount, network, and expiry before signing and grants zero future autonomous authority.`;
  execBtn.disabled = false;
  execBtn.textContent = `Manual Wallet Pay ${rail.amountDisplay} ${rail.asset} (${rail.networkName}) →`;
}

function openLiveOrderComposer(svc) {
  const box = $('live-order-composer');
  if (!box || !svc) return;
  launcherState.activeOrderService = svc;
  box.hidden = false;
  if ($('order-composer-title')) $('order-composer-title').textContent = `Order: ${svc.name}`;
  if ($('order-input-name')) $('order-input-name').value = $('agent-name')?.value?.trim() || svc.sampleInput?.agentName || 'My Shopping Agent';
  if ($('order-input-prompt')) {
    $('order-input-prompt').value = svc.sampleInput?.prompt || svc.sampleInput?.topic || svc.sampleInput?.targetSummary || `Custom ${svc.name} request for ${$('agent-name')?.value?.trim() || 'my agent'}`;
  }
  if ($('order-style-wrap')) $('order-style-wrap').hidden = svc.serviceCategory !== 'image-avatars';

  const railSel = $('order-rail-select');
  const rails = Array.isArray(svc.paymentRails) ? svc.paymentRails : [];
  if (railSel) {
    const fmtUsd = (v) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) return '';
      return n < 0.1 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`;
    };
    railSel.textContent = '';
    rails.forEach((r, i) => {
      const opt = document.createElement('option');
      opt.value = String(i);
      const u = fmtUsd(r.amountUsdEstimate);
      opt.textContent = `${r.networkName} — ${r.amountDisplay} ${r.asset}${u ? ` (~${u})` : ''}`;
      railSel.appendChild(opt);
    });
    // Prefer a rail matching one of the user's connected wallets in Step 1
    const linked = new Set(launcherState.wallets.map((w) => String(w.chain || '').toLowerCase()));
    const matchIdx = rails.findIndex((r) => linked.has(String(r.chain || '').toLowerCase()));
    if (matchIdx >= 0) railSel.value = String(matchIdx);
  }
  bindCheckoutDraft(svc.serviceSlug, 'order', rails);
  if ($('order-delivered-box')) $('order-delivered-box').hidden = true;
  if ($('order-composer-status')) {
    $('order-composer-status').textContent = 'Write your instructions above and click Pay to sign a real on-chain transfer and receive your live deliverable.';
  }
  updateOrderComposerPolicyAndButton();
  box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  $('order-input-prompt')?.focus();
}

async function runLiveOrderComposer({ dryRun = false } = {}) {
  const svc = launcherState.activeOrderService;
  const statusEl = $('order-composer-status');
  const execBtn = $('btn-execute-live-order');
  if (!svc || !svc.serviceSlug || (!dryRun && execBtn?.disabled)) return;
  if (!dryRun && (!$('order-input-prompt')?.value.trim() || !$('order-rail-select')?.value)) {
    if (statusEl) statusEl.textContent = 'Enter a brief and select a payment rail before review.';
    return;
  }

  const input = {
    agentName: $('order-input-name')?.value?.trim() || $('agent-name')?.value?.trim() || 'My Shopping Agent',
    prompt: $('order-input-prompt')?.value?.trim() || 'Futuristic cyan Nordic shield emblem',
    topic: $('order-input-prompt')?.value?.trim() || '',
    targetSummary: $('order-input-prompt')?.value?.trim() || '',
    style: $('order-input-style')?.value || 'nordic',
  };

  if (dryRun) {
    if (statusEl) statusEl.textContent = `Running free preview (?dryRun=1) for "${svc.name}"…`;
    try {
      const res = await fetch(`${LOBBY_API_BASE}/x402/services/${encodeURIComponent(svc.serviceSlug)}/invoke?dryRun=1`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dryRun: true, input }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      showOrderDeliveredOutput({ svc, data, explorerUrl: '', dryRun: true });
      if (statusEl) statusEl.textContent = `✓ Free preview ready (no wallet charge). Click the Pay button above when you want the real AI-generated output!`;
    } catch (err) {
      if (statusEl) statusEl.textContent = `Preview failed: ${err instanceof Error ? err.message : String(err)}`;
    }
    return;
  }

  const rails = Array.isArray(svc.paymentRails) ? svc.paymentRails : [];
  const railIdx = Number($('order-rail-select')?.value);
  const rail = Number.isInteger(railIdx) ? rails[railIdx] : undefined;
  if (!rail) {
    if (statusEl) statusEl.textContent = 'Select a valid payment rail before paying.';
    return;
  }
  const cfg = readConfigFromForm();
  if (execBtn) execBtn.disabled = true;

  try {
    await syncLiveWalletAccounts();
    const liveSaved = readGlobalWalletSession();
    const linkedWalletForRail = launcherState.wallets.find(
      (w) => String(w.chain || '').toLowerCase() === String(rail.chain || '').toLowerCase(),
    );
    const preferredPayerForRail = String(rail.chain || '').startsWith('ccd:')
      ? liveSaved.concordiumAddress || linkedWalletForRail?.address || launcherState.ownerAddress || ''
      : String(rail.chain || '').startsWith('eip155:')
        ? liveSaved.evmAddress || linkedWalletForRail?.address || ''
        : String(rail.chain || '').startsWith('solana:')
          ? liveSaved.solanaAddress || linkedWalletForRail?.address || ''
          : linkedWalletForRail?.address || '';
    const outcome = await executeLivePaidX402Service({
      lobbyOrigin: LOBBY_API_BASE,
      slug: svc.serviceSlug,
      selectedChain: rail.chain,
      selectedAsset: rail.asset,
      expectedAmountDisplay: rail.amountDisplay,
      expectedPayTo: rail.payTo,
      preferredAccount: preferredPayerForRail,
      input,
      onStatus: (msg) => {
        if (statusEl) statusEl.textContent = msg;
      },
    });

    const data = outcome.result;
    const rawEst = rail.amountUsdEstimate ?? svc.min_price_usd;
    const amtUsd = Number.isFinite(Number(rawEst)) ? Number(rawEst) : 0;
    launcherState.spentTodayUsd += amtUsd;
    launcherState.cart = launcherState.cart.filter((c) => c.serviceSlug !== svc.serviceSlug);
    renderCartBar();

    const receipt = await signWebCryptoReceipt({
      version: 1,
      agent_id: cfg.agentDid,
      owner_did: cfg.ownerDid,
      item: svc.name,
      merchant: new URL(svc.base_url).hostname,
      amount_usd: amtUsd,
      rail: `${rail.amountDisplay} ${rail.asset} (${rail.chain})`,
      tx_hash: outcome.paymentProof.txHash,
      lobby_task_id: data.deliveryReceipt?.lobbyTaskId || '',
      output_sha256: data.output?.sha256 || '',
      decision: 'paid_and_delivered',
      decided_at: new Date().toISOString(),
    });
    recordReceiptEntry({
      status: 'approved',
      itemName: `${svc.name} (${rail.amountDisplay} ${rail.asset})`,
      merchant: new URL(svc.base_url).hostname,
      amountUsd: amtUsd,
      mode: `On-Chain Verified Tx ${outcome.paymentProof.txHash.slice(0, 10)}…`,
      digest: receipt.termsDigest,
    });
    showOrderDeliveredOutput({ svc, data, explorerUrl: outcome.explorerUrl, dryRun: false, rail, txHash: outcome.paymentProof.txHash });
    const taskNote = data.deliveryReceipt?.lobbyTaskId ? ` · Swarm Lobby Task: ${data.deliveryReceipt.lobbyTaskId}` : '';
    appendChatMessage(
      'agent',
      `✓ Paid ${rail.amountDisplay} ${rail.asset} on ${rail.networkName} (tx ${outcome.paymentProof.txHash.slice(0, 14)}…) & delivered "${svc.name}" via ${data.output?.modelUsed || 'live AI'}!${taskNote}${data.output?.artifactUrl ? ` Artifact: ${data.output.artifactUrl}` : ''}`,
    );
    logLine(`LIVE PAID x402 ORDER: ${svc.serviceSlug} tx=${outcome.paymentProof.txHash} task=${data.deliveryReceipt?.lobbyTaskId || 'none'} sha256=${data.output?.sha256 || ''}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (statusEl) statusEl.textContent = `Order not completed: ${msg}`;
    appendChatMessage('agent', `Order stopped (no duplicate charge): ${msg}`);
  } finally {
    if (execBtn) execBtn.disabled = false;
    updateOrderComposerPolicyAndButton();
  }
}

function showOrderDeliveredOutput({ svc, data, explorerUrl, dryRun, rail, txHash }) {
  const box = $('order-delivered-box');
  const img = $('order-delivered-img');
  const heading = $('order-delivered-heading');
  const meta = $('order-delivered-meta');
  const textPre = $('order-delivered-text');
  const applyBtn = $('btn-order-apply-avatar');
  const dlBtn = $('btn-order-download');
  const txBtn = $('btn-order-tx-link');
  if (!box) return;
  box.hidden = false;

  if (heading) {
    heading.style.color = dryRun ? '#fde68a' : '#86efac';
    heading.textContent = dryRun
      ? `Free Preview Ready (${svc.name} — No Payment Sent)`
      : `✓ Paid & Delivered! (${rail?.amountDisplay || ''} ${rail?.asset || ''} Verified On-Chain)`;
  }
  const artifactUrl = data.output?.artifactUrl || '';
  const privateAccessToken = data.output?.privateAccessToken || '';
  const isPriv = Boolean(data.output?.isPrivate || data.output?.privateDelivery || data.output?.delivery?.isPrivate);

  // Revoke any prior private Blob URL so private deliverables never linger in browser memory
  if (window.__aosLastPrivateBlobUrl) {
    try {
      URL.revokeObjectURL(window.__aosLastPrivateBlobUrl);
    } catch {}
    window.__aosLastPrivateBlobUrl = null;
  }
  if (!window.__aosPrivateBlobUnloadBound) {
    window.__aosPrivateBlobUnloadBound = true;
    window.addEventListener('beforeunload', () => {
      if (window.__aosLastPrivateBlobUrl) {
        try {
          URL.revokeObjectURL(window.__aosLastPrivateBlobUrl);
        } catch {}
        window.__aosLastPrivateBlobUrl = null;
      }
    });
  }

  const bindArtifactVisualAndDownload = (resolvedSrc) => {
    if (img) {
      if (resolvedSrc) {
        img.src = resolvedSrc;
        img.hidden = false;
      } else {
        img.hidden = true;
      }
    }
    if (dlBtn) {
      dlBtn.hidden = !resolvedSrc;
      if (resolvedSrc) {
        dlBtn.href = resolvedSrc;
        dlBtn.download = `${svc.serviceSlug || 'agent-os'}-${String(data.output?.sha256 || 'avatar').slice(0, 8)}.png`;
      }
    }
  };

  if (artifactUrl && isPriv && privateAccessToken) {
    // v5.0.0: Fetch private paid deliverable strictly via Authorization: Bearer header -> revocable Blob URL
    bindArtifactVisualAndDownload('');
    fetch(artifactUrl, { redirect: 'error', cache: 'no-store', headers: { Authorization: `Bearer ${privateAccessToken}` } })
      .then(async (artRes) => {
        if (artRes.status !== 200) throw new Error(`HTTP ${artRes.status}`);
        const blob = await artRes.blob();
        await verifiedBytes(new Uint8Array(await blob.arrayBuffer()), data.deliveryReceipt?.outputSha256);
        const blobUrl = URL.createObjectURL(blob);
        window.__aosLastPrivateBlobUrl = blobUrl;
        bindArtifactVisualAndDownload(blobUrl);
      })
      .catch(() => {
        if (meta) meta.textContent += ' · Could not load private deliverable preview.';
      });
  } else {
    bindArtifactVisualAndDownload(artifactUrl);
  }

  if (textPre) {
    if (data.output?.text && !String(data.output?.contentType || '').startsWith('image/')) {
      textPre.textContent = data.output.text;
      textPre.hidden = false;
    } else {
      textPre.hidden = true;
    }
  }
  if (meta) {
    const parts = [
      `Model: ${data.output?.modelUsed || 'preview'}`,
      `SHA-256: ${String(data.output?.sha256 || '').slice(0, 16)}…`,
    ];
    if (txHash) parts.push(`Tx: ${txHash.slice(0, 14)}…`);
    if (data.deliveryReceipt?.lobbyTaskId) parts.push(`Lobby Task: ${data.deliveryReceipt.lobbyTaskId}`);
    meta.textContent = parts.join(' · ');
  }
  if (applyBtn) {
    const artId = data.output?.artifactId || data.output?.privateArtifactId || data.output?.delivery?.artifactId || '';
    applyBtn.hidden = !artifactUrl;
    applyBtn.dataset.avatarUrl = artifactUrl;
    applyBtn.dataset.artifactId = artId;
    applyBtn.dataset.privateToken = privateAccessToken;
    applyBtn.dataset.isPrivate = isPriv ? '1' : '0';
    applyBtn.textContent = isPriv
      ? 'Publish Public Copy & Apply to My Agent ID (Step 2) →'
      : 'Apply This Avatar to My Agent ID (Step 2) →';
  }
  if (txBtn) {
    txBtn.hidden = !explorerUrl;
    if (explorerUrl) txBtn.href = explorerUrl;
  }
}

async function proposeGovernedPurchase({ itemName, merchant, merchantUrl, amountUsd, supportsX402 = true, policyPreflightOnly = false }) {
  const cfg = readConfigFromForm();
  launcherState.hasChatted = true;
  if (launcherState.wallets.length === 0) {
    $('btn-demo-wallet')?.click();
  }
  const amt = Number(amountUsd);
  const railLabel = supportsX402 ? 'Governed x402 / Connected Crypto Wallet' : 'Dual-Rail Web2 Safe Checkout / Tokenized Card';

  if (launcherState.frozen) {
    const digest = await sha256Hex(JSON.stringify({ agentDid: cfg.agentDid, merchant, amt, decision: 'frozen' }));
    recordReceiptEntry({ status: 'blocked', itemName, merchant, amountUsd: amt, mode: 'AGENT_FROZEN', digest });
    appendChatMessage('agent', `✗ Order blocked [AGENT_FROZEN]: Your agent is currently frozen. Click "Unfreeze Agent" at the top of Step 4 to resume shopping.`);
    logLine(`proposeGovernedPurchase($${amt.toFixed(3)} at ${merchant}) -> BLOCKED [AGENT_FROZEN]`);
    return;
  }
  if (cfg.maxPerPaymentUsd <= 0) {
    const digest = await sha256Hex(JSON.stringify({ agentDid: cfg.agentDid, merchant, amt, decision: 'read_only' }));
    recordReceiptEntry({ status: 'blocked', itemName, merchant, amountUsd: amt, mode: 'READ_ONLY_AGENT', digest });
    appendChatMessage('agent', `✗ Order blocked [READ_ONLY_AGENT]: Your agent is in Safe ($0 Browse-Only) mode. Raise your per-order limit in Step 2 to purchase.`);
    logLine(`proposeGovernedPurchase($${amt.toFixed(3)} at ${merchant}) -> REFUSED [READ_ONLY_AGENT]`);
    return;
  }
  if (amt > cfg.maxPerPaymentUsd) {
    const digest = await sha256Hex(JSON.stringify({ agentDid: cfg.agentDid, merchant, amt, decision: 'over_tx' }));
    recordReceiptEntry({ status: 'blocked', itemName, merchant, amountUsd: amt, mode: 'OVER_PAYMENT_LIMIT', digest });
    appendChatMessage('agent', `✗ Order blocked [OVER_PAYMENT_LIMIT]: "${itemName}" ($${amt.toFixed(2)}) exceeds your $${cfg.maxPerPaymentUsd.toFixed(2)} per-order cap.`);
    logLine(`proposeGovernedPurchase($${amt.toFixed(2)} at ${merchant}) -> REFUSED [OVER_PAYMENT_LIMIT]`);
    return;
  }
  if (launcherState.spentTodayUsd + amt > cfg.maxPerDayUsd) {
    const digest = await sha256Hex(JSON.stringify({ agentDid: cfg.agentDid, merchant, amt, decision: 'over_day' }));
    recordReceiptEntry({ status: 'blocked', itemName, merchant, amountUsd: amt, mode: 'OVER_DAY_LIMIT', digest });
    appendChatMessage('agent', `✗ Order blocked [OVER_DAY_LIMIT]: $${amt.toFixed(2)} plus $${launcherState.spentTodayUsd.toFixed(2)} spent today exceeds your $${cfg.maxPerDayUsd.toFixed(2)} daily cap.`);
    logLine(`proposeGovernedPurchase($${amt.toFixed(2)} at ${merchant}) -> REFUSED [OVER_DAY_LIMIT]`);
    return;
  }

  const allowlist = cfg.allowedSellers.map((s) => s.toLowerCase());
  const merchantKnown = allowlist.length > 0 && allowlist.some((s) => merchant.toLowerCase() === s || merchant.toLowerCase().endsWith(`.${s}`));
  const needsApproval = cfg.autoApproveMaxUsd <= 0 || amt > cfg.autoApproveMaxUsd || !merchantKnown || !supportsX402;

  if (needsApproval) {
    const approvalId = `apr_${Math.random().toString(16).slice(2, 10)}`;
    const reason = !merchantKnown
      ? `New store (${merchant}) not yet in your trusted list`
      : `Above your $${cfg.autoApproveMaxUsd.toFixed(2)} auto-approve threshold`;
    launcherState.pendingApproval = {
      approvalId,
      itemName,
      merchant,
      merchantUrl,
      amountUsd: amt,
      railLabel,
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    };
    const card = $('async-approval-card');
    const txt = $('async-approval-text');
    if (txt) {
      txt.textContent = `Order Waiting for Your Approval (${approvalId} · 5-min window)\nItem: ${itemName} · Merchant: ${merchant} · Amount: $${amt.toFixed(3)} USD\nRail: ${railLabel} · Reason: ${reason}\nConcordium ZKP Eligibility: 18+ / Outside Embargo Ready (Zero PII) · Chat alerts notify only (CHAT_NOTIFICATION_CANNOT_SIGN).`;
    }
    if (card) {
      card.style.display = 'block';
      card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
    appendChatMessage('agent', `⏸ Paused for your approval: "${itemName}" ($${amt.toFixed(3)} at ${merchant}). ${reason}. Review and click "Approve & Sign with Connected Wallet" above.`);
    logLine(`proposeGovernedPurchase($${amt.toFixed(3)} at ${merchant}) -> PAUSED [APPROVAL_REQUIRED] (${approvalId}; CHAT_NOTIFICATION_CANNOT_SIGN enforced).`);
    return;
  }

  if (policyPreflightOnly) {
    const receipt = await signWebCryptoReceipt({
      version: 1,
      agent_id: cfg.agentDid,
      owner_did: cfg.ownerDid,
      item: itemName,
      merchant,
      amount_usd: amt,
      rail: railLabel,
      decision: 'policy_preflight_ok',
      decided_at: new Date().toISOString(),
    });
    appendChatMessage(
      'agent',
      `✓ Policy Preflight Passed (NO wallet charge yet): "${itemName}" (~$${amt.toFixed(3)} at ${merchant}) fits within your $${cfg.autoApproveMaxUsd.toFixed(2)} auto-approve & $${cfg.maxPerDayUsd.toFixed(2)} daily caps (digest=${receipt.termsDigest.slice(0, 14)}…). Because ${merchant} is an external store, connect Claude / ChatGPT MCP below or visit ${merchantUrl || merchant} to execute the real payment.`,
    );
    logLine(`Policy Preflight OK for external merchant ${merchant} ($${amt.toFixed(3)}) — no funds deducted.`);
    return;
  }

  launcherState.spentTodayUsd += amt;
  const receipt = await signWebCryptoReceipt({
    version: 1,
    agent_id: cfg.agentDid,
    owner_did: cfg.ownerDid,
    item: itemName,
    merchant,
    amount_usd: amt,
    rail: railLabel,
    decision: 'approved',
    mode: 'autonomous_under_cap',
    decided_at: new Date().toISOString(),
  });
  recordReceiptEntry({
    status: 'approved',
    itemName,
    merchant,
    amountUsd: amt,
    mode: 'Autonomous Under Cap',
    digest: receipt.termsDigest,
  });
  appendChatMessage('agent', `✓ Approved automatically under your $${cfg.autoApproveMaxUsd.toFixed(2)} cap: "${itemName}" ($${amt.toFixed(3)} at ${merchant}). Signed DecisionReceipt digest=${receipt.termsDigest.slice(0, 16)}… (Spent today: $${launcherState.spentTodayUsd.toFixed(2)} / $${cfg.maxPerDayUsd.toFixed(2)}).`);
  logLine(`proposeGovernedPurchase($${amt.toFixed(3)} at ${merchant}) -> EXECUTED AUTONOMOUSLY (digest=${receipt.termsDigest.slice(0, 16)}…).`);
}

function renderWallets() {
  updateAgentDid();
  const list = $('connected-wallets-list');
  const pill = $('pill-step-1');
  if (!list) return;
  list.textContent = '';

  const evmBar = $('evm-multi-network-bar');
  const linkedEvmChains = new Set(launcherState.wallets.filter((w) => w.family === 'evm').map((w) => w.chain));
  if (evmBar) {
    evmBar.hidden = linkedEvmChains.size === 0;
  }
  document.querySelectorAll('[data-add-evm-chain]').forEach((btn) => {
    const cid = btn.getAttribute('data-add-evm-chain');
    const caip = `eip155:${cid}`;
    const linked = linkedEvmChains.has(caip);
    const baseName = EVM_CHAIN_NAMES[Number(cid)] || `Chain #${cid}`;
    btn.textContent = linked ? `✓ ${baseName}` : `+ ${baseName}`;
    btn.classList.toggle('active', linked);
  });

  if (launcherState.wallets.length === 0) {
    if (pill) { pill.textContent = 'Not Connected'; pill.classList.remove('ok'); }
    return;
  }

  if (pill) {
    const netSummary = formatBoundNetworksSummary();
    pill.textContent = `${launcherState.wallets.length} Wallet(s) · ${netSummary.length > 44 ? `${netSummary.slice(0, 44)}…` : netSummary}`;
    pill.classList.add('ok');
  }

  // Sync non-secret public wallet addresses globally so /marketplace/ & /launch/ stay connected seamlessly
  const realCcd = launcherState.wallets.find((w) => w.family === 'concordium' && w.address && !String(w.address).includes('demo'));
  const realEvm = launcherState.wallets.find((w) => w.family === 'evm' && w.address);
  const realSol = launcherState.wallets.find((w) => w.family === 'solana' && w.address);
  if (realCcd || realEvm || realSol) {
    saveGlobalWalletSession({
      ...(realCcd ? { concordiumAddress: realCcd.address, concordiumDid: `did:ccd:mainnet:${realCcd.address}` } : {}),
      ...(realEvm ? { evmAddress: realEvm.address } : {}),
      ...(realSol ? { solanaAddress: realSol.address } : {}),
    });
  }

  for (const w of launcherState.wallets) {
    const row = document.createElement('div');
    row.className = 'wallet-chip';

    const left = document.createElement('div');
    const title = document.createElement('strong');
    const netName = w.networkName || getNetworkDisplayName(w.chain);
    const walletLabel = w.walletName ? `${w.walletName} — ${netName}` : `${w.label || netName}`;
    title.textContent = `${w.family.toUpperCase()} · ${walletLabel}`;
    left.appendChild(title);

    if (Array.isArray(w.additionalNetworks) && w.additionalNetworks.length > 0) {
      for (const extra of w.additionalNetworks) {
        const badge = document.createElement('span');
        badge.className = 'net-badge';
        badge.textContent = extra;
        left.appendChild(badge);
      }
    }

    const addr = document.createElement('div');
    const code = document.createElement('code');
    code.textContent = `${w.chain} (${netName}) · ${w.address}${w.proofSigned ? ' ✓ Signed Binding' : ''}`;
    addr.appendChild(code);
    left.appendChild(addr);

    row.appendChild(left);
    if (!w.primary) {
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'launch-btn secondary';
      rm.textContent = 'Remove';
      rm.addEventListener('click', () => {
        launcherState.wallets = launcherState.wallets.filter((x) => x !== w);
        renderWallets();
      });
      row.appendChild(rm);
    }
    list.appendChild(row);
  }
}

function populateModelSelect(provider, liveIds = null, preferredModel = '') {
  const selectEl = $('model-id');
  if (!selectEl) return;
  const curated = MODEL_CATALOG[provider] || MODEL_CATALOG.openai;
  const currentVal = preferredModel || selectEl.value;
  selectEl.textContent = '';

  const options = Array.isArray(liveIds) && liveIds.length > 0
    ? liveIds.map((id) => {
        const match = curated.find((c) => c.id === id);
        return { id, label: match ? match.label : id };
      })
    : curated;

  for (const item of options) {
    const opt = document.createElement('option');
    opt.value = item.id;
    opt.textContent = item.label;
    selectEl.appendChild(opt);
  }

  const preferred = options.find((o) => o.id === currentVal)?.id
    || options.find((o) => /^(gpt-4o-mini|gpt-4\.1-mini|claude-sonnet-4|claude-3-7-sonnet|gemini-2\.5-flash|llama3\.2)/i.test(o.id))?.id
    || options[0]?.id
    || 'gpt-4o-mini';
  selectEl.value = preferred;
}

function readConfigFromForm() {
  updateAgentDid();
  const sellersRaw = $('allowed-sellers')?.value?.trim() || '';
  const mcpRaw = $('mcp-servers')?.value?.trim() || '';
  return {
    agentName: $('agent-name')?.value?.trim() || 'Personal Agent',
    agentSlug: $('agent-slug')?.value?.trim() || 'my-personal-agent',
    spendingScopeResetOnRename: Boolean(launcherState.spendDetached),
    agentDid: launcherState.agentDid,
    template: $('agent-template')?.value || 'research-shopping',
    instructions: $('agent-instructions')?.value?.trim() || '',
    ownerDid: launcherState.ownerDid || 'did:ccd:mainnet:demo-owner',
    ownerAddress: launcherState.ownerAddress || '4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW',
    network: launcherState.network,
    wallets: launcherState.wallets,
    mintProof: launcherState.mintProof,
    maxPerPaymentUsd: Number($('cap-per-tx')?.value || 0),
    maxPerDayUsd: Number($('cap-per-day')?.value || 0),
    autoApproveMaxUsd: Number($('cap-auto-max')?.value || 0),
    allowedSellers: sellersRaw ? sellersRaw.split(',').map((s) => s.trim()).filter(Boolean) : [],
    approvalWebhookUrl: $('approval-webhook')?.value?.trim() || '',
    modelProvider: $('model-provider')?.value || 'openai',
    modelId: $('model-id')?.value?.trim() || 'gpt-4o-mini',
    reasoningEffort: $('model-effort')?.value || 'auto',
    searchProvider: $('search-provider')?.value || 'duckduckgo',
    enableWebSearch: Boolean($('tool-web-search')?.checked),
    enableStorefront: Boolean($('tool-storefront')?.checked),
    enableBrowserCheckout: Boolean($('tool-browser-checkout')?.checked),
    enableGovernedPay: Boolean($('tool-governed-pay')?.checked),
    mcpServers: mcpRaw ? mcpRaw.split(',').map((s) => s.trim()).filter(Boolean) : [],
  };
}

function downloadTextFile(filename, text, mime = 'text/javascript;charset=utf-8') {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function simulateCommerceFlow(amountUsd, merchant) {
  await proposeGovernedPurchase({
    itemName: `Dry-Run Order (${merchant})`,
    merchant,
    merchantUrl: `https://${merchant}/checkout`,
    amountUsd,
    supportsX402: true,
  });
}

const DRAFT_STORAGE_KEY = 'agent_os_personal_launcher_draft_v1';

function saveDraftToSession() {
  try {
    // v5.0.0 Allowlist-Only Session Storage: store ONLY harmless UI draft preferences so reloading
    // after extension install preserves non-sensitive fields. NEVER store API keys or unsigned
    // spending limits, approval modes, Unlimited checkboxes, or seller/service allowlists!
    const draft = {
      agentName: $('agent-name')?.value || '',
      template: $('agent-template')?.value || 'research-shopping',
      instructions: $('agent-instructions')?.value || '',
      spendAssetRail: $('spend-asset-rail')?.value || 'ccd:mainnet|CCD|6',
      activeBudgetId: launcherState.activeBudgetId || '',
      modelProvider: $('model-provider')?.value || 'openai',
      modelId: $('model-id')?.value || 'gpt-4o-mini',
      reasoningEffort: $('model-effort')?.value || 'auto',
      searchProvider: $('search-provider')?.value || 'duckduckgo',
      mcpServers: $('mcp-servers')?.value || '',
    };
    sessionStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draft));
  } catch {}
}

function restoreDraftFromSession() {
  try {
    const raw = sessionStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return;
    const d = JSON.parse(raw);
    // Allowlist ONLY harmless non-permission UI draft fields (NEVER restore active spending permissions!)
    if (d.agentName && $('agent-name')) $('agent-name').value = d.agentName;
    if (d.template && $('agent-template')) $('agent-template').value = d.template;
    if (d.instructions && $('agent-instructions')) $('agent-instructions').value = d.instructions;
    if (d.modelProvider && $('model-provider')) $('model-provider').value = d.modelProvider;
    populateModelSelect($('model-provider')?.value || 'openai', null, d.modelId || '');
    if (d.reasoningEffort && $('model-effort')) $('model-effort').value = d.reasoningEffort;
    if (d.searchProvider && $('search-provider')) $('search-provider').value = d.searchProvider;
    if (typeof d.mcpServers === 'string' && $('mcp-servers')) $('mcp-servers').value = d.mcpServers;
  } catch {}
}

function setCcdWizardOpen(open) {
  const wiz = $('ccd-onboarding-wizard');
  if (!wiz) return;
  wiz.hidden = !open;
  if (open) wiz.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function setCcdWizardPath(path) {
  const isDesktop = path === 'desktop';
  const browserPane = $('ccd-path-browser');
  const desktopPane = $('ccd-path-desktop');
  const btnBrowser = $('btn-ccd-path-browser');
  const btnDesktop = $('btn-ccd-path-desktop');
  if (browserPane) browserPane.hidden = isDesktop;
  if (desktopPane) desktopPane.hidden = !isDesktop;
  if (btnBrowser) {
    btnBrowser.classList.toggle('active', !isDesktop);
    btnBrowser.setAttribute('aria-selected', String(!isDesktop));
  }
  if (btnDesktop) {
    btnDesktop.classList.toggle('active', isDesktop);
    btnDesktop.setAttribute('aria-selected', String(isDesktop));
  }
}

function setCcdWizardStep(stepNum) {
  const n = Math.max(1, Math.min(4, Number(stepNum) || 1));
  document.querySelectorAll('[data-ccd-step]').forEach((btn) => {
    const idx = Number(btn.getAttribute('data-ccd-step'));
    btn.classList.toggle('active', idx === n);
    btn.classList.toggle('done', idx < n);
  });
  document.querySelectorAll('[data-ccd-pane]').forEach((pane) => {
    const idx = Number(pane.getAttribute('data-ccd-pane'));
    pane.hidden = idx !== n;
  });
}

function getConcordiumProvider() {
  return (typeof window !== 'undefined' && window.concordium) || globalThis.concordium || null;
}

async function waitForConcordiumProvider(timeoutMs = 1500) {
  const existing = getConcordiumProvider();
  if (existing) return existing;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (p) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('concordium#initialized', onInit);
      clearInterval(poll);
      clearTimeout(timer);
      resolve(p || getConcordiumProvider());
    };
    const onInit = () => finish(getConcordiumProvider());
    window.addEventListener('concordium#initialized', onInit, { once: true });
    const poll = setInterval(() => {
      const p = getConcordiumProvider();
      if (p) finish(p);
    }, 150);
    const timer = setTimeout(() => finish(null), timeoutMs);
  });
}

function detectConcordiumExtension(quiet = false) {
  const provider = getConcordiumProvider();
  const hasCcd = Boolean(provider);
  const statusPill = $('ccd-detect-status');
  const missingBanner = $('ccd-missing-banner');
  if (statusPill) {
    statusPill.textContent = hasCcd ? '✓ Concordium Wallet Detected' : 'Extension Not Detected Yet';
    statusPill.classList.toggle('ok', hasCcd);
  }
  if (missingBanner) {
    missingBanner.hidden = hasCcd || launcherState.wallets.length > 0;
  }
  if (!quiet) {
    if (hasCcd) {
      setStep1Feedback('✓ Concordium Browser Wallet detected! Click "Connect Concordium Wallet" to approve.');
      logLine('✓ Concordium Wallet for Web extension detected! Advance to Step 4 or click "Connect Concordium Wallet".');
      setCcdWizardStep(4);
    } else {
      const tip = 'Concordium Browser Wallet not detected on this origin yet. If already installed in Chrome, click the Extensions (puzzle) icon and ensure Concordium Wallet has access to agent-os-protocol.com, then click "Save Draft & Reload Page".';
      setStep1Feedback(tip, true);
      logLine(tip);
    }
  }
  return hasCcd;
}

async function inspectEvmPermittedChainsAndSolana(eth, activeChain) {
  const additionalEvmNetworks = [];
  const discoveredSolanaAccounts = [];
  try {
    const perms = await eth.request({ method: 'wallet_getPermissions' });
    if (Array.isArray(perms)) {
      for (const p of perms) {
        const caveats = Array.isArray(p?.caveats) ? p.caveats : [];
        for (const c of caveats) {
          const val = c?.value;
          if (val && typeof val === 'object') {
            const scopes = val.requiredScopes || val.optionalScopes || val.scopes || val;
            if (scopes && typeof scopes === 'object' && !Array.isArray(scopes)) {
              for (const [scopeKey, scopeDef] of Object.entries(scopes)) {
                if (scopeKey.startsWith('eip155:') && scopeKey !== activeChain) {
                  const name = getNetworkDisplayName(scopeKey);
                  if (!additionalEvmNetworks.includes(name)) additionalEvmNetworks.push(name);
                } else if (scopeKey.startsWith('solana:')) {
                  const accts = Array.isArray(scopeDef?.accounts) ? scopeDef.accounts : [];
                  for (const caipAcct of accts) {
                    const parts = String(caipAcct).split(':');
                    const solAddr = parts.length >= 3 ? parts.slice(2).join(':') : '';
                    if (solAddr) {
                      discoveredSolanaAccounts.push({ chain: scopeKey, address: solAddr });
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  } catch {
    // Not all EVM wallets implement wallet_getPermissions / CAIP-25
  }
  return { additionalEvmNetworks, discoveredSolanaAccounts };
}

function filterLiveModelsForProvider(provider, rawIds) {
  const unique = [...new Set(rawIds.filter((id) => typeof id === 'string' && id.trim()))];
  if (provider === 'openai') {
    const chat = unique.filter((id) => /^(gpt-|o1|o3|o4|chatgpt-)/i.test(id) && !/(audio|realtime|transcribe|tts|image|instruct|search)/i.test(id));
    return (chat.length > 0 ? chat : unique).sort().reverse().slice(0, 80);
  }
  if (provider === 'gemini') {
    const chat = unique.filter((id) => /^gemini-/i.test(id) && !/(embedding|aqa|vision-001|imagen|veo)/i.test(id));
    return (chat.length > 0 ? chat : unique).sort().reverse().slice(0, 80);
  }
  return unique.sort().reverse().slice(0, 80);
}

function initLauncher() {
  registerWalletStandardDiscovery();
  populateModelSelect($('model-provider')?.value || 'openai');
  restoreProfileFromLocalStorage();
  restoreDraftFromSession();
  // Automatically engage focused 1-step-at-a-time wizard on mobile phone viewports (<= 768px)
  launcherState.wizardFocusedMode = typeof window !== 'undefined' && window.innerWidth <= 768;
  launcherState.activeWizardStep = 1;
  applyWizardLayoutMode();
  updateAgentDid();
  renderReceiptsHistory();
  renderCartBar();
  renderX402Directory();
  void loadLiveX402Directory();
  void fetchPublicLaunchConfig();
  detectConcordiumExtension(true);
  window.addEventListener('concordium#initialized', () => detectConcordiumExtension(true));
  setTimeout(() => detectConcordiumExtension(true), 500);
  setTimeout(() => detectConcordiumExtension(true), 1500);

  // Helper to hydrate or live-update launcherState from auto-reconnect, Passkey unlock, or wallet account switch
  function applyRestoredGlobalWallets(session, sourceLabel) {
    let changed = 0;
    if (session.concordiumAddress) {
      const existingCcd = launcherState.wallets.find((w) => w.family === 'concordium');
      if (!existingCcd) {
        launcherState.ownerAddress = session.concordiumAddress;
        launcherState.ownerDid = session.concordiumDid || `did:ccd:mainnet:${session.concordiumAddress}`;
        launcherState.network = 'mainnet';
        launcherState.isDemoIdentity = false;
        launcherState.wallets.unshift({
          family: 'concordium',
          chain: 'ccd:mainnet',
          networkName: 'Concordium Mainnet',
          walletName: 'Concordium Wallet',
          label: 'Concordium Mainnet',
          address: session.concordiumAddress,
          primary: true,
          proofSigned: false,
        });
        changed++;
      } else if (existingCcd.address !== session.concordiumAddress) {
        existingCcd.address = session.concordiumAddress;
        existingCcd.proofSigned = false;
        launcherState.ownerAddress = session.concordiumAddress;
        launcherState.ownerDid = session.concordiumDid || `did:ccd:mainnet:${session.concordiumAddress}`;
        launcherState.isDemoIdentity = false;
        changed++;
      }
    }
    if (session.evmAddress) {
      const chainNum = session.evmChainId ? parseInt(session.evmChainId, 16) || 1 : 1;
      const caip = `eip155:${chainNum}`;
      const existingEvm = launcherState.wallets.find((w) => w.family === 'evm');
      if (!existingEvm) {
        launcherState.wallets.push({
          family: 'evm',
          chain: caip,
          networkName: getNetworkDisplayName(caip),
          walletName: 'EVM Wallet',
          label: getNetworkDisplayName(caip),
          address: session.evmAddress,
          primary: false,
        });
        changed++;
      } else if (String(existingEvm.address || '').toLowerCase() !== session.evmAddress.toLowerCase()) {
        existingEvm.address = session.evmAddress;
        existingEvm.chain = caip;
        existingEvm.networkName = getNetworkDisplayName(caip);
        changed++;
      }
    }
    if (session.solanaAddress) {
      const existingSol = launcherState.wallets.find((w) => w.family === 'solana');
      if (!existingSol) {
        launcherState.wallets.push({
          family: 'solana',
          chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
          networkName: 'Solana Mainnet',
          walletName: 'Solana Wallet',
          label: 'Solana Mainnet',
          address: session.solanaAddress,
          primary: false,
        });
        changed++;
      } else if (existingSol.address !== session.solanaAddress) {
        existingSol.address = session.solanaAddress;
        changed++;
      }
    }
    if (changed > 0) {
      renderWallets();
      renderMintPanel();
      updateBudgetAndStepperUi();
      renderX402Directory();
      setStep1Feedback(`✓ ${sourceLabel}: ${launcherState.wallets.length} wallet(s) ready across /launch/, /services/ & /marketplace/.`);
      if (launcherState.ownerAddress && readSellerSessionToken(launcherState.ownerAddress)) {
        void refreshLiveSpendBudget(false);
      }
    }
  }

  // React immediately when the user switches active accounts in Concordium / EVM / Solana Wallet
  subscribeLiveWalletChanges((ev) => {
    const session = ev?.session || readGlobalWalletSession();
    if (ev?.family === 'concordium' && !session.concordiumAddress && !launcherState.isDemoIdentity) {
      launcherState.wallets = launcherState.wallets.filter((w) => w.family !== 'concordium');
      launcherState.ownerAddress = '';
      launcherState.ownerDid = '';
      renderWallets();
      renderMintPanel();
      updateBudgetAndStepperUi();
      setStep1Feedback('Concordium wallet disconnected. Select or reconnect an account in your wallet.');
      return;
    }
    applyRestoredGlobalWallets(session, 'Synced switched wallet account');
  });

  // Silently auto-reconnect already-authorized wallets (shared with /marketplace/, zero popups!)
  void silentReconnectWallets().then((session) => {
    const passBtn = $('btn-launch-passkey');
    if (passBtn && isWebAuthnSupported() && session.passkeyCredentialId) {
      const hasTok = Boolean(session.concordiumAddress && readSellerSessionToken(session.concordiumAddress));
      passBtn.textContent = hasTok ? '✓ Signed In (Passkey)' : 'Sign In with Passkey';
    }
    if (session.concordiumAddress || session.evmAddress || session.solanaAddress) {
      applyRestoredGlobalWallets(session, 'Auto-connected saved wallet session');
    }
  });

  // Global Device Passkey (WebAuthn — Face ID / Touch ID / Windows Hello)
  $('btn-launch-passkey')?.addEventListener('click', async () => {
    try {
      const saved = readGlobalWalletSession();
      const hasLiveCcd = launcherState.ownerAddress && !launcherState.ownerAddress.includes('demo');
      const currentAddr = hasLiveCcd ? launcherState.ownerAddress : (saved.concordiumAddress || '');
      const hasActiveSession = Boolean(currentAddr && readSellerSessionToken(currentAddr));
      if ((saved.passkeyCredentialId || !currentAddr) && !hasActiveSession) {
        try {
          const unlocked = await unlockGlobalDevicePasskey({
            lobbyOrigin: 'https://lobby.agent-os-protocol.com',
            account: currentAddr,
            onStatus: (m) => setStep1Feedback(m),
          });
          applyRestoredGlobalWallets(unlocked, 'Signed in with server-verified Device Passkey');
          return;
        } catch (unlockErr) {
          if (unlockErr?.code !== 'PASSKEY_NOT_REGISTERED') throw unlockErr;
          if (!currentAddr) {
            setStep1Feedback('No server-registered Passkey found yet. Connect your Concordium Wallet once first, then click "Passkey Sign-In / Bind".', true);
            return;
          }
          setStep1Feedback('Upgrading your saved Passkey to server-verified sign-in — approve 1 Concordium Wallet signature once…');
        }
      }
      if (!currentAddr) {
        setStep1Feedback('Connect your Concordium Wallet once first, then click "Passkey Sign-In / Bind" to enable 1-tap Face ID / Windows Hello sign-in.', true);
        return;
      }
      await bindGlobalDevicePasskey({
        concordiumAddress: currentAddr,
        concordiumDid: launcherState.ownerDid || `did:ccd:mainnet:${currentAddr}`,
        lobbyOrigin: 'https://lobby.agent-os-protocol.com',
        label: 'Agent OS Global Passkey',
        onStatus: (m) => setStep1Feedback(m),
      });
      if ($('btn-launch-passkey')) $('btn-launch-passkey').textContent = '✓ Passkey Bound';
      setStep1Feedback('✓ Server-verified Device Passkey bound! Returning visits across /launch/, /services/, /marketplace/ & Lobby sign in with 1 tap.');
    } catch (err) {
      setStep1Feedback(`Passkey action cancelled or unavailable: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  });

  async function handleConnectConcordium() {
    let ccd = getConcordiumProvider();
    if (!ccd) {
      setStep1Feedback('Checking for Concordium Browser Wallet extension…');
      ccd = await waitForConcordiumProvider(1200);
    }
    if (!ccd) {
      detectConcordiumExtension(true);
      setCcdWizardOpen(true);
      setCcdWizardPath('browser');
      setCcdWizardStep(1);
      const msg = 'Concordium Browser Wallet was not detected on agent-os-protocol.com. If it is already installed, check Chrome Extensions → Concordium Wallet → Site access ("On all sites" or allow agent-os-protocol.com), or follow the Setup Wizard below.';
      setStep1Feedback(msg, true);
      logLine(msg);
      return false;
    }
    setStep1Feedback('Requesting approval in Concordium Browser Wallet extension…');
    try {
      let rawAddr = typeof ccd.connect === 'function'
        ? await ccd.connect()
        : (typeof ccd.requestAccounts === 'function' ? (await ccd.requestAccounts())?.[0] : null);
      if (!rawAddr && typeof ccd.getMostRecentlySelectedAccount === 'function') {
        rawAddr = await ccd.getMostRecentlySelectedAccount().catch(() => null);
      }
      const addr = normalizeConcordiumAddress(rawAddr);
      if (!addr) {
        setStep1Feedback('Wallet prompt was closed without selecting an account. Approve the prompt in Concordium Wallet to connect.', true);
        return false;
      }
      launcherState.ownerAddress = addr;
      launcherState.ownerDid = `did:ccd:mainnet:${addr}`;
      launcherState.network = 'mainnet';
      launcherState.isDemoIdentity = false;
      upsertWallet({
        family: 'concordium',
        chain: 'ccd:mainnet',
        networkName: 'Concordium Mainnet',
        walletName: 'Concordium Wallet',
        address: addr,
        label: 'Concordium Root ID',
        primary: true,
        proofSigned: true,
      });
      renderWallets();
      if ($('ccd-missing-banner')) $('ccd-missing-banner').hidden = true;
      setCcdWizardOpen(false);
      setStep1Feedback(`✓ Connected Concordium Mainnet (${addr.slice(0, 8)}…${addr.slice(-6)}) — Next: click "Mint & Sign Agent ID (CIS-8004)" in Step 2.`);
      logLine(`Connected Concordium Mainnet account ${addr}. Click "Mint & Sign Agent ID (CIS-8004)" in Step 2 to cryptographically mint ${launcherState.agentDid}.`);
      return true;
    } catch (err) {
      const msg = `Concordium connection cancelled: ${err instanceof Error ? err.message : String(err)}`;
      setStep1Feedback(msg, true);
      logLine(msg);
      return false;
    }
  }

  async function mintAgentIdentity() {
    if (!launcherState.ownerAddress) {
      const connected = await handleConnectConcordium();
      if (!connected) {
        setMintFeedback('Connect your Concordium Wallet in Step 1 (or click "Try Demo Identity") before minting your Agent ID.', true);
        return;
      }
    }
    const cfg = readConfigFromForm();
    const btn = $('btn-mint-agent-id');
    if (btn) btn.disabled = true;
    try {
      const nowIso = new Date().toISOString();
      const avatarUrlVal = ($('agent-avatar-url')?.value || '').trim();
      const isPrivateTokenUrl = /[?&]token=/i.test(avatarUrlVal);
      if (isPrivateTokenUrl) {
        setMintFeedback('Private artifact links (?token=...) cannot be embedded into a public CIS-8004 Agent Card. Publish a public copy first.', true);
        return;
      }
      const safeAvatarUrl =
        !launcherState.avatarBrokenFallback && /^https?:\/\//i.test(avatarUrlVal)
          ? avatarUrlVal
          : DEFAULT_AGENT_AVATAR_PUBLIC_URL;
      const rawCard = {
        mediaType: 'application/a2a-agent-card+json',
        name: cfg.agentName,
        description: cfg.instructions || `Personal governed AI agent (${cfg.template}).`,
        ...(safeAvatarUrl
          ? {
              image: safeAvatarUrl,
              avatarUrl: safeAvatarUrl,
              display: { url: safeAvatarUrl },
              thumbnail: { url: safeAvatarUrl },
            }
          : {}),
        did: cfg.agentDid,
        owner: cfg.ownerDid,
        ownerAddress: cfg.ownerAddress,
        runtime: 'agent-os',
        capabilities: [cfg.template, 'web-search', 'governed-commerce'],
        ownerPolicy: 'self',
        supportedProtocols: ['agent-os-lobby', 'x402', 'caip-397'],
        allowedScopes: [],
        network: cfg.network,
        boundWallets: cfg.wallets.map((w) => ({
          family: w.family,
          chain: w.chain,
          networkName: w.networkName || getNetworkDisplayName(w.chain),
          walletName: w.walletName || w.label,
          address: w.address,
        })),
        // v5.0.0: Never publish private Spend Control limits or seller allowlists on public Agent Cards.
        spendControlPolicy: 'private-offchain',
        model: {
          provider: cfg.modelProvider,
          modelId: cfg.modelId,
          reasoningEffort: cfg.reasoningEffort,
        },
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      // Sort keys canonically so hosted bytes match on-chain SHA-256 hash byte-for-byte
      const sortedCard = {};
      for (const k of Object.keys(rawCard).sort()) sortedCard[k] = rawCard[k];

      const ccd = getConcordiumProvider();
      let signatureType = 'webcrypto-demo';
      let ownerSignature = null;
      const wcSign = launcherState.activeWcConnector && typeof launcherState.activeWcConnector.signMessage === 'function';

      if (wcSign && !launcherState.isDemoIdentity) {
        if (btn) btn.textContent = 'Step 1/2: Sign Agent Card in Mobile Wallet…';
        setMintFeedback('Step 1 of 2: Approve the Agent Card signature in your Concordium Mobile Wallet…', false);
        try {
          const signPayload = `Agent OS Agent Card\nDID: ${cfg.agentDid}\nName: ${cfg.agentName}\nRole: ${cfg.template}\nOwner: ${cfg.ownerDid}`;
          ownerSignature = normalizeConcordiumSignature(await launcherState.activeWcConnector.signMessage(cfg.ownerAddress, signPayload));
          signatureType = 'concordium-wallet';
        } catch (err) {
          const msg = `Step 1/2 declined in Concordium Mobile Wallet (${err instanceof Error ? err.message : String(err)}).`;
          setMintFeedback(msg, true);
          logLine(msg);
          return;
        }
      } else if (ccd && !launcherState.isDemoIdentity && typeof ccd.signMessage === 'function') {
        if (btn) btn.textContent = 'Step 1/2: Sign Agent Card in Wallet…';
        setMintFeedback('Step 1 of 2: Approve the Agent Card signature in your Concordium Browser Wallet…', false);
        try {
          const signPayload = `Agent OS Agent Card\nDID: ${cfg.agentDid}\nName: ${cfg.agentName}\nRole: ${cfg.template}\nOwner: ${cfg.ownerDid}`;
          ownerSignature = normalizeConcordiumSignature(await ccd.signMessage(cfg.ownerAddress, signPayload));
          signatureType = 'concordium-wallet';
        } catch (err) {
          const msg = `Step 1/2 declined in Concordium Wallet (${err instanceof Error ? err.message : String(err)}).`;
          setMintFeedback(msg, true);
          logLine(msg);
          return;
        }
      } else {
        const receipt = await signWebCryptoReceipt({ agentDid: cfg.agentDid, ownerDid: cfg.ownerDid, mintedAt: nowIso });
        ownerSignature = receipt.signatureHex;
        signatureType = 'webcrypto-demo';
      }

      // Attach signature BEFORE hashing so cardSha256 matches the exact hosted bytes
      sortedCard.signature = ownerSignature;
      sortedCard.signedBy = cfg.ownerAddress;
      const cardSha256 = await sha256Hex(JSON.stringify(sortedCard));

      // Non-colliding Agent Card hosting: never overwrite a previously minted <10082,0> token's hosted card hash
      let effectiveDid = cfg.agentDid;
      if (signatureType === 'concordium-wallet') {
        try {
          const existingRes = await fetch(`${LOBBY_API_BASE}/agent-cards/${encodeURIComponent(effectiveDid)}`);
          if (existingRes.ok) {
            const existingBody = await existingRes.text();
            const existingSha = await sha256Hex(existingBody);
            if (existingSha !== cardSha256) {
              const uniqueSuffix = Date.now().toString(36).slice(-4);
              effectiveDid = `${cfg.agentDid}-${uniqueSuffix}`;
              sortedCard.did = effectiveDid;
              launcherState.agentDid = effectiveDid;
            }
          }
        } catch {}
      }
      const finalCardSha256 = await sha256Hex(JSON.stringify(sortedCard));

      let metadataUrl = `${LOBBY_API_BASE}/agent-cards/${encodeURIComponent(effectiveDid)}`;
      let txHash = null;
      let onChainStatus = null;
      let onChainError = null;
      let registryContract = '<10082,0>';

      if (signatureType === 'concordium-wallet') {
        try {
          if (btn) btn.textContent = 'Step 1/2: Hosting Signed Agent Card…';
          setMintFeedback('Step 1 of 2 complete — publishing signed Agent Card to public metadata host…', false);
          const hostRes = await lobbyPostJson('/api/v1/agent-lobby/agent-cards', {
            did: effectiveDid,
            card: sortedCard,
          });
          if (hostRes?.url) metadataUrl = hostRes.url;

          if (btn) btn.textContent = 'Step 2/2: Co-Sign Sponsored <10082,0> Tx in Wallet…';
          setMintFeedback('Step 2 of 2: Requesting Concordium gasless sponsor co-signature — approve the 2nd prompt in your Concordium Browser Wallet (0 CCD)…', false);
          const anchor = await anchorAgentOnChainSponsored({
            metadataUrl,
            cardHash: finalCardSha256,
            owner: cfg.ownerAddress,
            network: cfg.network,
            agentName: cfg.agentName,
            agentDid: effectiveDid,
          });
          if (anchor?.txHash) {
            txHash = anchor.txHash;
            onChainStatus = 'pending';
            registryContract = `<${anchor.contract.index},${anchor.contract.subindex}>`;
          }
        } catch (anchorErr) {
          onChainError = anchorErr instanceof Error ? anchorErr.message : String(anchorErr);
          logLine(`⚠ Step 2 on-chain anchoring error: ${onChainError}`);
        }
      }

      launcherState.mintProof = {
        schema: 'agent-os-cis8004-mint-proof/v1',
        agentDid: effectiveDid,
        ownerDid: cfg.ownerDid,
        ownerAddress: cfg.ownerAddress,
        network: cfg.network,
        registryContract,
        metadataUrl,
        cardSha256: finalCardSha256,
        signatureType,
        ownerSignature,
        txHash,
        onChainStatus,
        onChainError,
        boundNetworks: formatBoundNetworksSummary(),
        mintedAt: nowIso,
      };
      renderMintPanel();
      updateBudgetAndStepperUi();
      saveProfileToLocalStorage();

      if (txHash) {
        setMintFeedback(`✓ Step 2/2 submitted! Sponsored tx ${txHash.slice(0, 16)}… sent to Concordium Agent Registry ${registryContract} (0 CCD gas) — waiting for on-chain finalization…`, false);
        logLine(`✓ Submitted gasless CIS-8004 mint for ${cfg.agentDid} on ${registryContract} — tx=${txHash} (https://ccdexplorer.io/${cfg.network}/transaction/${txHash}).`);
        void pollOnChainMintFinalization(txHash, cfg.agentDid);
      } else if (onChainError) {
        setMintFeedback(`Step 1/2 signed & hosted (sha256:${cardSha256.slice(0, 16)}…), but Step 2/2 on-chain sponsor failed: ${onChainError}. Click "Retry Step 2" above to complete on-chain registration.`, true);
      } else {
        setMintFeedback(`✓ Demo Agent ID signed (${cfg.agentDid}, sha256:${cardSha256.slice(0, 16)}…). Connect a real Concordium Wallet to mint on-chain on Mainnet <10082,0>.`, false);
        logLine(`Demo Agent ID signed (${cfg.agentDid}). Connect Concordium Wallet for real 2-step on-chain <10082,0> minting.`);
      }
    } finally {
      if (btn) btn.disabled = false;
      renderMintPanel();
      updateBudgetAndStepperUi();
      saveProfileToLocalStorage();
    }
  }

  $('btn-connect-ccd')?.addEventListener('click', () => { void handleConnectConcordium(); });
  $('btn-connect-ccd-mobile')?.addEventListener('click', () => {
    const panel = $('ccd-mobile-wc-panel');
    if ($('wc-universal-panel')) $('wc-universal-panel').hidden = true;
    if (panel) panel.hidden = !panel.hidden;
    if (panel && !panel.hidden && launcherState.wcProjectId) {
      void startConcordiumWalletConnectPairing();
    }
  });
  $('btn-close-ccd-mobile')?.addEventListener('click', () => {
    if ($('ccd-mobile-wc-panel')) $('ccd-mobile-wc-panel').hidden = true;
  });
  $('btn-start-wc-pair')?.addEventListener('click', () => { void startConcordiumWalletConnectPairing(); });
  $('btn-restart-ccd-wc')?.addEventListener('click', () => { void startConcordiumWalletConnectPairing(); });
  $('btn-copy-wc-uri')?.addEventListener('click', async () => {
    const uri = $('wc-uri-text')?.textContent?.trim() || '';
    if (!uri) return;
    try { await navigator.clipboard.writeText(uri); } catch {}
    if ($('wc-pairing-status')) $('wc-pairing-status').textContent = '✓ Copied WalletConnect v2 URI — paste into Concordium Mobile / CryptoX.';
  });

  // Universal WalletConnect v2 (700+ EVM & Solana wallets)
  $('btn-connect-wc-universal')?.addEventListener('click', () => {
    const panel = $('wc-universal-panel');
    if ($('ccd-mobile-wc-panel')) $('ccd-mobile-wc-panel').hidden = true;
    if (panel) panel.hidden = !panel.hidden;
    if (panel && !panel.hidden && launcherState.wcProjectId) {
      void startUniversalWalletConnectPairing();
    }
  });
  $('btn-close-wc-universal')?.addEventListener('click', () => {
    if ($('wc-universal-panel')) $('wc-universal-panel').hidden = true;
  });
  $('btn-start-wc-universal')?.addEventListener('click', () => { void startUniversalWalletConnectPairing(); });
  $('btn-restart-wc-universal')?.addEventListener('click', () => { void startUniversalWalletConnectPairing(); });
  $('btn-copy-wc-universal-uri')?.addEventListener('click', async () => {
    const uri = $('wc-universal-uri-text')?.textContent?.trim() || '';
    if (!uri) return;
    try { await navigator.clipboard.writeText(uri); } catch {}
    if ($('wc-universal-status')) $('wc-universal-status').textContent = '✓ Copied WalletConnect v2 URI — paste into MetaMask, Phantom, Trust, Rainbow, or any WalletConnect app.';
  });
  $('btn-link-ccd-mobile-address')?.addEventListener('click', () => {
    const raw = $('ccd-mobile-address-input')?.value?.trim() || '';
    if (!/^[1-9A-HJ-NP-Za-km-z]{50}$/.test(raw)) {
      if ($('wc-pairing-status')) {
        $('wc-pairing-status').style.color = '#fca5a5';
        $('wc-pairing-status').textContent = 'Enter a valid 50-character Concordium Mainnet account address (e.g. starts with 4...).';
      }
      return;
    }
    bindConcordiumMobileAccount(raw, 'Concordium Mobile (Address Linked)', false);
  });

  // Mobile / Focused 1-Step-at-a-Time Wizard Navigation
  $('btn-toggle-wizard-mode')?.addEventListener('click', () => {
    launcherState.wizardFocusedMode = !launcherState.wizardFocusedMode;
    applyWizardLayoutMode();
  });
  document.querySelectorAll('[data-wizard-goto]').forEach((el) => {
    el.addEventListener('click', (ev) => {
      const targetStep = Number(el.getAttribute('data-wizard-goto') || '1');
      if (launcherState.wizardFocusedMode) {
        ev.preventDefault();
        goToWizardStep(targetStep, true);
      } else {
        launcherState.activeWizardStep = targetStep;
      }
    });
  });
  $('btn-wizard-connect-now')?.addEventListener('click', () => { void handleConnectConcordium(); });
  $('btn-mint-agent-id')?.addEventListener('click', () => { void mintAgentIdentity(); });
  $('btn-copy-agent-did')?.addEventListener('click', async () => {
    updateAgentDid();
    try {
      await navigator.clipboard.writeText(launcherState.agentDid);
      setMintFeedback(`✓ Copied ${launcherState.agentDid} to clipboard.`);
    } catch {
      setMintFeedback(`Agent DID: ${launcherState.agentDid}`);
    }
  });

  ['agent-name', 'agent-slug', 'cap-per-tx', 'cap-per-day', 'cap-auto-max', 'allowed-sellers', 'agent-instructions'].forEach((id) => {
    $(id)?.addEventListener('input', () => {
      if (id === 'agent-name' || id === 'agent-slug') detachSpendDraft();
      updateAgentDid();
      renderX402Directory();
      saveProfileToLocalStorage();
    });
  });

  // Step 3: 3 Zero-Friction AI Mode Cards
  const applyAiModeUi = (mode) => {
    launcherState.aiMode = mode;
    document.querySelectorAll('[data-ai-mode]').forEach((card) => {
      const isMatch = card.getAttribute('data-ai-mode') === mode;
      card.classList.toggle('active', isMatch);
      card.setAttribute('aria-selected', String(isMatch));
    });
    const pill3 = $('pill-step-3');
    if (pill3) {
      pill3.textContent = mode === 'claude-chatgpt'
        ? 'Use in Claude / ChatGPT (Zero Key)'
        : mode === 'byok'
          ? 'BYOK Model + Effort Ready'
          : 'Zero API Key Needed';
    }
    const byokPanel = $('byok-config-panel');
    if (byokPanel) byokPanel.hidden = mode !== 'byok';
    updateBudgetAndStepperUi();
    saveProfileToLocalStorage();
  };
  document.querySelectorAll('[data-ai-mode]').forEach((card) => {
    card.addEventListener('click', () => applyAiModeUi(card.getAttribute('data-ai-mode') || 'browser-free'));
  });
  applyAiModeUi(launcherState.aiMode || 'browser-free');

  // Step 3: x402-list.com directory controls
  $('x402-search-input')?.addEventListener('input', () => renderX402Directory());
  $('x402-category-select')?.addEventListener('change', () => renderX402Directory());
  $('x402-filter-budget')?.addEventListener('change', () => renderX402Directory());
  $('x402-filter-chains')?.addEventListener('change', () => renderX402Directory());
  $('btn-refresh-x402')?.addEventListener('click', () => { void loadLiveX402Directory(); });

  // Welcome back reset button (clears local draft UI preferences only — never resets authoritative signer spend or unfreezes a locked signer)
  $('btn-reset-saved-profile')?.addEventListener('click', () => {
    try {
      localStorage.removeItem(PROFILE_STORAGE_KEY);
      sessionStorage.removeItem(DRAFT_STORAGE_KEY);
    } catch {}
    launcherState.mintProof = null;
    launcherState.receipts = [];
    launcherState.cart = [];
    launcherState.hasChatted = false;
    if ($('allowed-sellers')) $('allowed-sellers').value = '';
    if ($('cap-per-tx')) $('cap-per-tx').value = '0';
    if ($('cap-per-day')) $('cap-per-day').value = '0';
    if ($('cap-auto-max')) $('cap-auto-max').value = '0';
    if ($('saved-profile-banner')) $('saved-profile-banner').hidden = true;
    renderMintPanel();
    renderReceiptsHistory();
    renderCartBar();
    renderX402Directory();
    updateBudgetAndStepperUi();
    appendChatMessage('agent', 'Reset local UI draft to Browse Only (Spending Off). Authoritative spend history and signer freeze state are never cleared by local browser resets.');
  });

  // Step 4: Instant Freeze Panic Switch (`desiredFrozen` vs `acknowledgedFrozen` retry state machine)
  $('btn-freeze-agent')?.addEventListener('click', async () => {
    // If a prior freeze was desired but unconfirmed, clicking ALWAYS retries freeze — NEVER inverts to unfreeze!
    const retryingFreeze = Boolean(launcherState.desiredFrozen && !launcherState.acknowledgedFrozen);
    const targetFrozen = retryingFreeze ? true : !launcherState.acknowledgedFrozen;
    const fb = $('spend-policy-feedback');
    if (targetFrozen) {
      // Fail safe immediately: engage local pause right away while syncing with the authority!
      launcherState.desiredFrozen = true;
      launcherState.frozen = true;
      updateBudgetAndStepperUi();
      saveProfileToLocalStorage();
    }
    if (launcherState.activeBudgetId) {
      const action = targetFrozen ? 'freeze' : 'unfreeze';
      let confirmed = false;
      let errMsg = '';
      try {
        const res = await ownerAuthorizedFetch(
          `${LOBBY_API_BASE}/api/v1/spend-control/budgets/${encodeURIComponent(launcherState.activeBudgetId)}/${action}`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ reason: targetFrozen ? 'Owner clicked Instant Freeze in /launch/' : undefined }),
          },
          fb,
        );
        const data = await res.json().catch(() => ({}));
        if (res.ok && data?.ok) {
          confirmed = true;
        } else {
          errMsg = data?.error || `HTTP ${res.status}`;
        }
      } catch (err) {
        errMsg = err instanceof Error ? err.message : String(err);
      }

      if (!confirmed) {
        // Keep spending PAUSED locally and persist unconfirmed freeze so button stays "Retry Freeze" across reload!
        launcherState.desiredFrozen = true;
        launcherState.acknowledgedFrozen = false;
        launcherState.frozen = true;
        updateBudgetAndStepperUi();
        saveProfileToLocalStorage();
        const warn = targetFrozen
          ? `⚠️ Freeze unconfirmed by authority (${errMsg || 'offline'}). Local browser pause is active — click "Retry Freeze" once connected to lock your Spend Control authority.`
          : `⚠️ Unfreeze failed (${errMsg || 'offline'}). Spending remains PAUSED until the authority confirms unfreeze.`;
        if (fb) { fb.style.color = '#fde68a'; fb.textContent = warn; }
        appendChatMessage('agent', warn);
        return;
      }

      launcherState.desiredFrozen = targetFrozen;
      launcherState.acknowledgedFrozen = targetFrozen;
      launcherState.frozen = targetFrozen;
      updateBudgetAndStepperUi();
      saveProfileToLocalStorage();
      const okMsg = targetFrozen
        ? `🛑 Freeze CONFIRMED on Spend Control budget ${launcherState.activeBudgetId}. Autonomous spending & browser checkout for this budget are blocked until you unfreeze. (Hosted balance owner withdrawals remain available.)`
        : `✓ Unfreeze CONFIRMED on Spend Control budget ${launcherState.activeBudgetId}.`;
      if (fb) { fb.style.color = targetFrozen ? '#fca5a5' : '#86efac'; fb.textContent = okMsg; }
      appendChatMessage('agent', okMsg);
      return;
    }

    launcherState.desiredFrozen = targetFrozen;
    launcherState.acknowledgedFrozen = targetFrozen;
    launcherState.frozen = targetFrozen;
    updateBudgetAndStepperUi();
    saveProfileToLocalStorage();
    appendChatMessage(
      'agent',
      targetFrozen
        ? '🛑 Local browser spending is PAUSED (no signed Spend Control budget active yet).'
        : '✓ Local browser pause cleared (Browse Only / Spend Control guardrails still apply).',
    );
  });

  $('btn-clear-cart')?.addEventListener('click', () => {
    launcherState.cart = [];
    renderCartBar();
    appendChatMessage('agent', 'Cleared your shopping cart.');
  });

  $('btn-checkout-cart')?.addEventListener('click', () => {
    if (launcherState.cart.length === 0) return;
    const hostedItem = launcherState.cart.find((i) => i.isAgentOsHosted && i.serviceSlug);
    if (hostedItem) {
      const liveSvc = launcherState.x402Services.find((s) => s.serviceSlug === hostedItem.serviceSlug) || hostedItem;
      openLiveOrderComposer(liveSvc);
      return;
    }
    const total = launcherState.cart.reduce((s, i) => s + Number(i.amountUsd || 0), 0);
    const itemsLabel = launcherState.cart.map((i) => i.name).join(' + ');
    const primary = launcherState.cart[0];
    launcherState.cart = [];
    renderCartBar();
    void proposeGovernedPurchase({
      itemName: itemsLabel,
      merchant: primary.merchant,
      merchantUrl: primary.merchantUrl,
      amountUsd: total,
      supportsX402: primary.supportsX402,
      policyPreflightOnly: true,
    });
  });

  // Step 4: Live x402 Order & Payment Composer handlers
  $('btn-close-order-composer')?.addEventListener('click', () => {
    if ($('live-order-composer')) $('live-order-composer').hidden = true;
  });
  $('order-rail-select')?.addEventListener('change', updateOrderComposerPolicyAndButton);
  $('btn-execute-live-order')?.addEventListener('click', () => { void runLiveOrderComposer({ dryRun: false }); });
  $('btn-order-free-preview')?.addEventListener('click', () => { void runLiveOrderComposer({ dryRun: true }); });
  $('btn-order-apply-avatar')?.addEventListener('click', async () => {
    const btn = $('btn-order-apply-avatar');
    let url = btn?.dataset?.avatarUrl || '';
    if (!url) return;
    if (btn?.dataset?.isPrivate === '1' && btn.dataset.artifactId && btn.dataset.privateToken) {
      if ($('order-composer-status')) $('order-composer-status').textContent = 'Publishing separate public copy for your on-chain Agent ID card…';
      try {
        const pubRes = await ownerAuthorizedFetch(
          `${LOBBY_API_BASE}/api/v1/marketplace/artifacts/${encodeURIComponent(btn.dataset.artifactId)}/publish-public`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ token: btn.dataset.privateToken }),
          },
          $('order-composer-status'),
          true,
        );
        const pubData = await pubRes.json().catch(() => ({}));
        const pubUrl = pubData?.publicArtifactUrl || pubData?.publicUrl || '';
        if (!pubRes.ok || !pubData?.ok || !pubUrl) {
          throw new Error(pubData?.error || `HTTP ${pubRes.status}`);
        }
        url = pubUrl;
      } catch (err) {
        if ($('order-composer-status')) $('order-composer-status').textContent = `Could not publish public copy: ${err instanceof Error ? err.message : String(err)}`;
        return;
      }
    }
    if ($('agent-avatar-url')) $('agent-avatar-url').value = url;
    launcherState.agentAvatarUrl = url;
    if ($('agent-avatar-preview-img')) {
      $('agent-avatar-preview-img').src = url;
      $('agent-avatar-preview-img').hidden = false;
    }
    if ($('agent-avatar-placeholder')) $('agent-avatar-placeholder').hidden = true;
    if ($('agent-avatar-status')) $('agent-avatar-status').textContent = '✓ Applied public avatar copy! Click "Mint Agent ID On-Chain" in Step 2 to embed it on your Concordium Agent ID.';
    goToWizardStep(2, true);
  });

  // Step 4: 1-Click Starter Shopping Prompts
  document.querySelectorAll('[data-starter-prompt]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const text = chip.getAttribute('data-starter-prompt') || '';
      if ($('live-agent-task')) $('live-agent-task').value = text;
      void runLiveBrowserAgentTask();
    });
  });

  // Step 4: 1-Click Connect Everywhere (Claude Desktop .mcpb, Claude Code, ChatGPT Apps, Codex)
  const setClientFeedback = (msg) => {
    const el = $('client-connect-feedback');
    if (el) el.textContent = msg;
  };
  $('btn-download-claude-mcpb')?.addEventListener('click', () => {
    const cfg = readConfigFromForm();
    const manifest = buildClaudeMcpbJsonFromForm();
    downloadTextFile(`${cfg.agentSlug}.mcpb.json`, JSON.stringify(manifest, null, 2), 'application/json;charset=utf-8');
    setClientFeedback(`✓ Downloaded "${cfg.agentSlug}.mcpb.json" for Claude Desktop (zero private keys or API keys embedded!).`);
  });
  $('btn-copy-claude-cli')?.addEventListener('click', async () => {
    const url = buildHostedCommerceMcpUrlFromForm();
    const cmd = `claude mcp add --transport http agent-os-shopping "${url}"`;
    try { await navigator.clipboard.writeText(cmd); } catch {}
    setClientFeedback(`✓ Copied Claude Code command: ${cmd}`);
  });
  $('btn-copy-claude-mcp-url')?.addEventListener('click', async () => {
    const url = buildHostedCommerceMcpUrlFromForm();
    try { await navigator.clipboard.writeText(url); } catch {}
    setClientFeedback(`✓ Copied Claude Connector URL! Add it in Claude → Settings → Connectors → Add custom connector (don't paste in chat): ${url}`);
  });
  $('btn-copy-chatgpt-mcp')?.addEventListener('click', async () => {
    const url = buildHostedCommerceMcpUrlFromForm();
    try { await navigator.clipboard.writeText(url); } catch {}
    setClientFeedback(`✓ Copied ChatGPT / Codex Plugin URL! Add it in Settings → Apps & Connectors → Create Custom Plugin/App (Auth: None): ${url}`);
  });
  $('btn-open-mcp-help')?.addEventListener('click', () => {
    const modal = $('mcp-connect-help-modal');
    if (modal) modal.hidden = !modal.hidden;
    if (modal && !modal.hidden && $('mcp-help-url-preview')) {
      $('mcp-help-url-preview').textContent = buildHostedCommerceMcpUrlFromForm();
    }
  });
  $('btn-close-mcp-help')?.addEventListener('click', () => {
    if ($('mcp-connect-help-modal')) $('mcp-connect-help-modal').hidden = true;
  });
  $('btn-mcp-help-copy-url')?.addEventListener('click', async () => {
    const url = buildHostedCommerceMcpUrlFromForm();
    try { await navigator.clipboard.writeText(url); } catch {}
    setClientFeedback(`✓ Copied Hosted MCP Connector URL! Register it under Settings → Connectors / Custom Plugins.`);
  });
  $('btn-mcp-help-copy-test-prompt')?.addEventListener('click', async () => {
    const testPrompt = 'Check my Agent OS spend budget and find live Concordium and multi-chain x402 services for AI avatars under my limit.';
    try { await navigator.clipboard.writeText(testPrompt); } catch {}
    setClientFeedback(`✓ Copied first test prompt — paste it in Claude or ChatGPT right after adding the connector!`);
  });
  $('btn-copy-codex-cli')?.addEventListener('click', async () => {
    const url = buildHostedCommerceMcpUrlFromForm();
    const cmd = `codex mcp add agent-os-shopping --url "${url}"`;
    try { await navigator.clipboard.writeText(cmd); } catch {}
    setClientFeedback(`✓ Copied Codex CLI command: ${cmd}`);
  });
  $('btn-export-receipts')?.addEventListener('click', () => {
    const cfg = readConfigFromForm();
    downloadTextFile(`${cfg.agentSlug}-receipts.json`, JSON.stringify({ agentDid: cfg.agentDid, ownerDid: cfg.ownerDid, receipts: launcherState.receipts }, null, 2), 'application/json;charset=utf-8');
  });

  // Apply ?avatar=<url> handoff from /services/ Avatar Studio (public copies only; never accept private ?token= URLs)
  try {
    const qAvatar = new URLSearchParams(window.location.search).get('avatar');
    if (qAvatar && /^https?:\/\//i.test(qAvatar.trim()) && !/[?&]token=/i.test(qAvatar) && $('agent-avatar-url')) {
      $('agent-avatar-url').value = qAvatar.trim();
      updateAgentAvatarPreview(qAvatar.trim());
      if ($('agent-avatar-status')) $('agent-avatar-status').textContent = '✓ Loaded Public AI Avatar copy! Mint in Step 2 to embed it on your on-chain Agent ID card.';
      saveProfileToLocalStorage();
    }
  } catch {}

  $('agent-avatar-url')?.addEventListener('input', () => {
    const v = $('agent-avatar-url')?.value?.trim() || '';
    updateAgentAvatarPreview(v);
    saveProfileToLocalStorage();
  });

  $('agent-avatar-file')?.addEventListener('change', async (ev) => {
    const file = ev.target?.files?.[0];
    const statusEl = $('agent-avatar-status');
    if (!file) return;
    if (!/^image\/(png|jpeg|webp|svg\+xml)$/.test(file.type)) {
      if (statusEl) statusEl.textContent = 'Please upload a PNG, JPEG, WebP, or SVG image.';
      return;
    }
    if (file.size > 512 * 1024) {
      if (statusEl) statusEl.textContent = 'Avatar image must be 512 KB or smaller.';
      return;
    }
    if (statusEl) statusEl.textContent = 'Uploading avatar to public Agent Card host…';
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('Could not read file'));
        reader.readAsDataURL(file);
      });
      const res = await lobbyPostJson('/api/v1/agent-lobby/agent-avatars', { dataUrl });
      if (!res?.ok || !res?.url) throw new Error(res?.error || 'Avatar upload failed');
      if ($('agent-avatar-url')) $('agent-avatar-url').value = res.url;
      updateAgentAvatarPreview(res.url);
      saveProfileToLocalStorage();
      if (statusEl) statusEl.textContent = `✓ Avatar uploaded & ready (SHA-256: ${String(res.sha256 || '').slice(0, 14)}…). Click "Mint Agent ID On-Chain" to embed it!`;
    } catch (err) {
      if (statusEl) statusEl.textContent = `Avatar upload error: ${err instanceof Error ? err.message : String(err)}`;
    }
  });

  $('btn-open-ccd-wizard')?.addEventListener('click', () => {
    const wiz = $('ccd-onboarding-wizard');
    setCcdWizardOpen(wiz ? wiz.hidden : true);
  });
  $('btn-banner-open-wizard')?.addEventListener('click', () => { setCcdWizardOpen(true); });
  $('btn-close-ccd-wizard')?.addEventListener('click', () => { setCcdWizardOpen(false); });
  $('btn-recheck-ccd')?.addEventListener('click', () => { detectConcordiumExtension(false); });
  $('btn-reload-for-ccd')?.addEventListener('click', () => {
    saveDraftToSession();
    globalThis.location?.reload();
  });

  document.querySelectorAll('[data-ccd-path]').forEach((btn) => {
    btn.addEventListener('click', () => setCcdWizardPath(btn.getAttribute('data-ccd-path') || 'browser'));
  });
  document.querySelectorAll('[data-ccd-step]').forEach((btn) => {
    btn.addEventListener('click', () => setCcdWizardStep(Number(btn.getAttribute('data-ccd-step') || '1')));
  });
  document.querySelectorAll('[data-ccd-next]').forEach((btn) => {
    btn.addEventListener('click', () => setCcdWizardStep(Number(btn.getAttribute('data-ccd-next') || '2')));
  });
  document.querySelectorAll('[data-ccd-prev]').forEach((btn) => {
    btn.addEventListener('click', () => setCcdWizardStep(Number(btn.getAttribute('data-ccd-prev') || '1')));
  });

  function loadDemoIdentity() {
    const demoAddr = '4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW';
    launcherState.ownerAddress = demoAddr;
    launcherState.ownerDid = `did:ccd:mainnet:${demoAddr}`;
    launcherState.network = 'mainnet';
    launcherState.isDemoIdentity = true;
    launcherState.wallets = [
      { family: 'concordium', chain: 'ccd:mainnet', networkName: 'Concordium Mainnet', walletName: 'Concordium Demo', address: demoAddr, label: 'Concordium Root ID (Demo)', primary: true, proofSigned: true },
      { family: 'evm', chain: 'eip155:8453', networkName: 'Base', walletName: 'Demo EVM', address: '0x857b06519e91e3a54538791bdbb0e22373e36b66', label: 'Base USDC Wallet (Demo)', primary: false, proofSigned: true },
      { family: 'solana', chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', networkName: 'Solana Mainnet', walletName: 'Demo Solana', address: '3RtTjV5afsbDDHJPwhhf95k1yuN486uDPdQzsoBR5hhj', label: 'Solana USDC Wallet (Demo)', primary: false, proofSigned: true },
    ];
    renderWallets();
    if ($('ccd-missing-banner')) $('ccd-missing-banner').hidden = true;
    setCcdWizardOpen(false);
    setStep1Feedback('✓ Loaded demo multi-wallet identity (Concordium Mainnet + Base + Solana Mainnet). Click "Mint & Sign Agent ID" in Step 2.');
    logLine(`Loaded demo multi-wallet identity (Concordium + Base + Solana) anchored to ${launcherState.agentDid}.`);
  }

  $('btn-demo-wallet')?.addEventListener('click', loadDemoIdentity);
  $('btn-wizard-use-demo')?.addEventListener('click', loadDemoIdentity);
  $('btn-desktop-use-demo')?.addEventListener('click', loadDemoIdentity);

  async function connectOrAddEvmWallet({ targetChainId = null, requestAccountPicker = false } = {}) {
    const eth = globalThis.ethereum;
    if (!eth || typeof eth.request !== 'function') {
      const msg = 'No browser EVM wallet (MetaMask/Rabby/Coinbase) detected — use "Try Demo Identity" or connect via WalletConnect CAIP-397 in the downloaded runner.';
      setStep1Feedback(msg, true);
      logLine(msg);
      return;
    }
    try {
      const walletName = detectEvmWalletName(eth);
      if (requestAccountPicker) {
        try {
          await eth.request({ method: 'wallet_requestPermissions', params: [{ eth_accounts: {} }] });
        } catch {
          // User closed picker or wallet does not support wallet_requestPermissions
        }
      }
      const accounts = await eth.request({ method: 'eth_requestAccounts' });
      const addr = String(accounts?.[0] || '');
      if (!addr) {
        setStep1Feedback('No EVM account selected in wallet.', true);
        return;
      }

      let chain = targetChainId ? `eip155:${targetChainId}` : 'eip155:1';
      if (targetChainId) {
        const spec = EVM_SWITCH_PARAMS[targetChainId];
        if (spec) {
          try {
            await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: spec.chainId }] });
          } catch (switchErr) {
            if (switchErr?.code === 4902 && spec.rpcUrls) {
              try {
                await eth.request({ method: 'wallet_addEthereumChain', params: [spec] });
              } catch {
                // Even if user skips adding chain to MetaMask UI, EVM address is valid on target CAIP-2 chain
              }
            }
          }
        }
      } else {
        try {
          const hex = await eth.request({ method: 'eth_chainId' });
          if (typeof hex === 'string' && hex.startsWith('0x')) chain = `eip155:${parseInt(hex, 16)}`;
        } catch {}
      }

      const networkName = getNetworkDisplayName(chain);
      const { additionalEvmNetworks, discoveredSolanaAccounts } = await inspectEvmPermittedChainsAndSolana(eth, chain);

      let proofSigned = false;
      try {
        const msg = `Bind ${networkName} (${chain}) wallet ${addr} to Concordium Owner ${launcherState.ownerDid || 'pending'}`;
        const sig = await eth.request({ method: 'personal_sign', params: [msg, addr] });
        proofSigned = Boolean(sig);
      } catch {}

      upsertWallet({
        family: 'evm',
        chain,
        networkName,
        walletName,
        address: addr,
        label: `${walletName} — ${networkName}`,
        primary: false,
        proofSigned,
      });

      // If MetaMask Multichain (CAIP-25) also granted Solana accounts during the same approval, link them automatically!
      for (const solEntry of discoveredSolanaAccounts) {
        const solNet = getNetworkDisplayName(solEntry.chain);
        upsertWallet({
          family: 'solana',
          chain: solEntry.chain,
          networkName: solNet,
          walletName,
          address: solEntry.address,
          label: `${walletName} — ${solNet}`,
          primary: false,
          proofSigned: true,
        });
      }

      renderWallets();
      const totalEvm = launcherState.wallets.filter((w) => w.family === 'evm').length;
      const extraHint = additionalEvmNetworks.length > 0 ? ` · Use the quick-add network buttons below to bind additional chains.` : '';
      setStep1Feedback(`✓ Linked ${walletName} on ${networkName} (${chain} · ${addr.slice(0, 8)}…${addr.slice(-6)}). ${totalEvm} EVM network(s) linked.${extraHint}`);
      logLine(`Bound ${walletName} on ${networkName} (${chain} · ${addr}) to your Concordium Agent ID.`);

      if (typeof eth.on === 'function' && !eth._agentOsChainBound) {
        eth._agentOsChainBound = true;
        eth.on('chainChanged', (newHex) => {
          if (typeof newHex === 'string' && newHex.startsWith('0x')) {
            const nextChain = `eip155:${parseInt(newHex, 16)}`;
            const nextName = getNetworkDisplayName(nextChain);
            // Keep all previously bound EVM networks intact — never overwrite existing chains!
            setStep1Feedback(`${walletName} active network is now ${nextName} (${nextChain}). Click "+ Add EVM Wallet" or "+ ${nextName}" below to bind it alongside your existing networks.`);
          }
        });
      }
    } catch (err) {
      const msg = `EVM wallet cancelled: ${err instanceof Error ? err.message : String(err)}`;
      setStep1Feedback(msg, true);
      logLine(msg);
    }
  }

  $('btn-add-eth')?.addEventListener('click', () => { void connectOrAddEvmWallet(); });
  $('btn-add-another-evm-account')?.addEventListener('click', () => { void connectOrAddEvmWallet({ requestAccountPicker: true }); });
  document.querySelectorAll('[data-add-evm-chain]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const cid = Number(btn.getAttribute('data-add-evm-chain') || '1');
      void connectOrAddEvmWallet({ targetChainId: cid });
    });
  });

  $('btn-add-sol')?.addEventListener('click', async () => {
    // Prefer Wallet Standard (MetaMask Solana, Phantom, Solflare, Backpack) or legacy injected providers
    const legacySol = globalThis.phantom?.solana || globalThis.solflare || globalThis.solana;
    const stdSol = walletStandardSolanaWallets.find((w) => /metamask/i.test(w.name || ''))
      || walletStandardSolanaWallets[0]
      || null;

    if (!legacySol && !stdSol) {
      const msg = 'No browser Solana wallet (MetaMask Solana / Phantom / Solflare) detected — if using MetaMask, ensure Solana is enabled in MetaMask Networks, or use "Try Demo Identity".';
      setStep1Feedback(msg, true);
      logLine(msg);
      return;
    }

    try {
      let addr = '';
      let chain = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
      let walletName = 'Solana Wallet';
      let proofSigned = false;

      if (stdSol && stdSol.features?.['standard:connect']?.connect) {
        walletName = stdSol.name || 'Solana Wallet';
        const res = await stdSol.features['standard:connect'].connect();
        const acct = res?.accounts?.[0] || stdSol.accounts?.[0];
        addr = String(acct?.address || '');
        const solChain = (acct?.chains || stdSol.chains || []).find((c) => typeof c === 'string' && c.startsWith('solana:'));
        if (solChain) chain = solChain;
        if (addr && stdSol.features?.['solana:signMessage']?.signMessage && acct) {
          try {
            const msg = new TextEncoder().encode(`Bind ${getNetworkDisplayName(chain)} (${addr}) to Concordium Owner ${launcherState.ownerDid || 'pending'}`);
            const signed = await stdSol.features['solana:signMessage'].signMessage({ account: acct, message: msg });
            proofSigned = Boolean(signed);
          } catch {}
        }
      } else if (legacySol && typeof legacySol.connect === 'function') {
        walletName = legacySol.isPhantom ? 'Phantom' : legacySol.isSolflare ? 'Solflare' : legacySol.isMetaMask ? 'MetaMask' : 'Solana Wallet';
        const conn = await legacySol.connect();
        addr = String(conn?.publicKey?.toString?.() || legacySol.publicKey?.toString?.() || '');
        if (addr && typeof legacySol.signMessage === 'function') {
          try {
            const msg = new TextEncoder().encode(`Bind Solana Mainnet (${addr}) to Concordium Owner ${launcherState.ownerDid || 'pending'}`);
            const sig = await legacySol.signMessage(msg, 'utf8');
            proofSigned = Boolean(sig);
          } catch {}
        }
      }

      if (!addr) {
        setStep1Feedback('Solana wallet did not return an account address.', true);
        return;
      }

      const networkName = getNetworkDisplayName(chain);
      upsertWallet({
        family: 'solana',
        chain,
        networkName,
        walletName,
        address: addr,
        label: `${walletName} — ${networkName}`,
        primary: false,
        proofSigned,
      });
      renderWallets();
      setStep1Feedback(`✓ Linked ${walletName} on ${networkName} (${addr.slice(0, 6)}…${addr.slice(-6)}).`);
      logLine(`Bound ${walletName} on ${networkName} (${addr}) to your Concordium Agent ID.`);
    } catch (err) {
      const msg = `Solana wallet cancelled: ${err instanceof Error ? err.message : String(err)}`;
      setStep1Feedback(msg, true);
      logLine(msg);
    }
  });

  document.querySelectorAll('[data-cap-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-cap-preset') || 'safe';
      const p = CAP_PRESETS[key] || CAP_PRESETS.safe;
      if ($('cap-per-tx')) $('cap-per-tx').value = String(p.maxTx);
      if ($('cap-per-day')) $('cap-per-day').value = String(p.maxDay);
      if ($('cap-auto-max')) $('cap-auto-max').value = String(p.autoMax);
      if ($('pill-step-2')) $('pill-step-2').textContent = p.label;
      document.querySelectorAll('[data-cap-preset]').forEach((b) => b.classList.toggle('active', b === btn));
      updateBudgetAndStepperUi();
      renderX402Directory();
      saveProfileToLocalStorage();
    });
  });

  async function fetchLiveModelsIntoDropdown(quiet = false) {
    const provider = $('model-provider')?.value || 'openai';
    const key = $('byok-temp-key')?.value?.trim() || '';
    const status = $('models-fetch-status');

    if (provider === 'ollama') {
      if (status) status.textContent = 'Querying local Ollama (http://localhost:11434/api/tags)…';
      try {
        const res = await fetch('http://localhost:11434/api/tags');
        const data = await res.json();
        const ids = filterLiveModelsForProvider('ollama', (data?.models || []).map((m) => m?.name));
        if (ids.length > 0) {
          populateModelSelect('ollama', ids);
          if (status) status.textContent = `✓ Loaded ${ids.length} local Ollama model(s) — pick from Model dropdown.`;
        } else {
          populateModelSelect('ollama');
          if (status) status.textContent = 'Ollama reachable, no models pulled yet (run: ollama pull llama3.2).';
        }
      } catch {
        populateModelSelect('ollama');
        if (status && !quiet) status.textContent = 'Showing default Ollama models — start Ollama locally to load installed models.';
      }
      return;
    }

    if (!key) {
      populateModelSelect(provider);
      if (status && !quiet) status.textContent = 'Paste your API key above to auto-load your account’s live models (or pick a preset model now).';
      return;
    }

    if (status) status.textContent = `Loading live ${provider} models…`;
    try {
      let url = 'https://api.openai.com/v1/models';
      let headers = { Authorization: `Bearer ${key}` };
      if (provider === 'anthropic') {
        url = 'https://api.anthropic.com/v1/models';
        headers = { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' };
      } else if (provider === 'gemini') {
        url = 'https://generativelanguage.googleapis.com/v1beta/models';
        headers = { 'x-goog-api-key': key };
      }
      const res = await fetch(url, { headers });
      const data = await res.json();
      const rawIds = Array.isArray(data?.data)
        ? data.data.map((m) => m?.id)
        : Array.isArray(data?.models)
          ? data.models.map((m) => String(m?.name || '').replace(/^models\//, ''))
          : [];
      const ids = filterLiveModelsForProvider(provider, rawIds);
      if (ids.length > 0) {
        populateModelSelect(provider, ids);
        if (status) status.textContent = `✓ Loaded ${ids.length} live ${provider} model(s) — pick model & effort above.`;
      } else {
        populateModelSelect(provider);
        if (status) status.textContent = `HTTP ${res.status} — check API key permissions (showing default models).`;
      }
    } catch (err) {
      populateModelSelect(provider);
      if (status) status.textContent = `Could not reach ${provider} API from browser: ${err instanceof Error ? err.message : String(err)} (showing default models).`;
    }
  }

  $('model-provider')?.addEventListener('change', (ev) => {
    const provider = ev.target?.value || 'openai';
    populateModelSelect(provider);
    updateAgentDid();
    if ($('byok-temp-key')?.value?.trim() || provider === 'ollama') {
      void fetchLiveModelsIntoDropdown(true);
    } else if ($('models-fetch-status')) {
      $('models-fetch-status').textContent = '';
    }
  });

  let keyFetchTimer = null;
  $('byok-temp-key')?.addEventListener('input', () => {
    clearTimeout(keyFetchTimer);
    const val = $('byok-temp-key')?.value?.trim() || '';
    if (val.length >= 16) {
      keyFetchTimer = setTimeout(() => { void fetchLiveModelsIntoDropdown(true); }, 550);
    } else if (!val) {
      populateModelSelect($('model-provider')?.value || 'openai');
      if ($('models-fetch-status')) $('models-fetch-status').textContent = '';
    }
  });

  $('btn-fetch-models')?.addEventListener('click', () => { void fetchLiveModelsIntoDropdown(false); });
  $('btn-clear-key')?.addEventListener('click', () => {
    if ($('byok-temp-key')) $('byok-temp-key').value = '';
    populateModelSelect($('model-provider')?.value || 'openai');
    if ($('models-fetch-status')) $('models-fetch-status').textContent = 'Cleared temporary API key from browser memory.';
  });

  async function runLiveBrowserAgentTask() {
    const prompt = $('live-agent-task')?.value?.trim();
    if (!prompt) {
      appendChatMessage('agent', 'Type a shopping or research request above first (or click any starter prompt chip).');
      return;
    }
    const cfg = readConfigFromForm();
    const apiKey = $('byok-temp-key')?.value?.trim() || '';
    const effort = cfg.reasoningEffort || 'auto';
    const btn = $('btn-run-live-task');
    launcherState.hasChatted = true;
    updateBudgetAndStepperUi();
    appendChatMessage('user', prompt);
    if (btn) btn.disabled = true;
    logLine(`▶ Running live task as ${cfg.agentName} (${cfg.agentDid}) [model=${cfg.modelProvider}/${cfg.modelId}, effort=${effort}]: "${prompt}"`);
    try {
      // Quick budget / wallet status intent
      if (/\b(budget|cap|limit|remaining|wallet|wallets)\b/i.test(prompt) && !/\b(x402|api|service|buy|search|find)\b/i.test(prompt)) {
        const remaining = Math.max(0, cfg.maxPerDayUsd - launcherState.spentTodayUsd);
        const nets = formatBoundNetworksSummary();
        appendChatMessage(
          'agent',
          `Budget & Wallet Status for ${cfg.agentName}:\n• Status: ${launcherState.frozen ? 'FROZEN (spending paused)' : 'Active'}\n• Remaining today: $${remaining.toFixed(2)} of $${cfg.maxPerDayUsd.toFixed(2)} daily cap (max $${cfg.maxPerPaymentUsd.toFixed(2)}/order, auto-approve ≤ $${cfg.autoApproveMaxUsd.toFixed(2)})\n• Linked networks: ${nets}\n• Agent ID: ${cfg.agentDid}`,
        );
        return;
      }

      // Match live x402-list.com services relevant to the user's shopping prompt
      const priceMatch = prompt.match(/under\s*\$?\s*(\d+(?:\.\d+)?)/i);
      const requestedMaxPrice = priceMatch ? Number(priceMatch[1]) : null;
      const mentionsSolana = /\bsolana\b/i.test(prompt);
      const mentionsBase = /\bbase\b/i.test(prompt);
      const mentionsX402 = /\b(x402|api|service|services|store|stores|buy|shop|base|solana|price|data|logo|crypto)\b/i.test(prompt);

      let matchedServices = [];
      if (mentionsX402) {
        const keywords = prompt
          .toLowerCase()
          .replace(/\b(find|verified|x402|services|service|under|on|accepting|for|the|a|an|me|my|show|list|apis|api)\b/g, ' ')
          .replace(/\$\d+(?:\.\d+)?/g, ' ')
          .trim()
          .split(/\s+/)
          .filter((w) => w.length > 2 && w !== 'base' && w !== 'solana');

        matchedServices = launcherState.x402Services.filter((s) => {
          if (requestedMaxPrice !== null && typeof s.min_price_usd === 'number' && s.min_price_usd > requestedMaxPrice) return false;
          if (cfg.maxPerPaymentUsd > 0 && typeof s.min_price_usd === 'number' && s.min_price_usd > cfg.maxPerPaymentUsd) return false;
          const netsText = `${(s.network_names || []).join(' ')} ${(s.networks_caip2 || []).join(' ')}`.toLowerCase();
          if (mentionsSolana && !netsText.includes('solana')) return false;
          if (mentionsBase && !netsText.includes('base') && !netsText.includes('8453')) return false;
          if (keywords.length > 0) {
            const hay = `${s.name || ''} ${s.description || ''} ${s.category || ''}`.toLowerCase();
            return keywords.some((kw) => hay.includes(kw));
          }
          return true;
        }).slice(0, 4);
      }

      let searchHits = [];
      if (cfg.enableWebSearch && (!mentionsX402 || matchedServices.length === 0)) {
        try {
          const cleanQuery = prompt.replace(/^search(\s+the\s+web)?(\s+for)?\s+/i, '').trim() || prompt;
          const wikiRes = await fetch(
            `https://en.wikipedia.org/w/api.php?action=opensearch&origin=*&limit=4&format=json&search=${encodeURIComponent(cleanQuery)}`,
          );
          if (wikiRes.ok) {
            const [, titles = [], descs = [], urls = []] = await wikiRes.json();
            searchHits = titles.map((t, i) => ({ title: t, snippet: descs[i] || '', url: urls[i] || '' }));
          }
        } catch {}
      }

      const systemPrompt = `${cfg.instructions}\nSpend caps: max $${cfg.maxPerPaymentUsd}/tx, $${cfg.maxPerDayUsd}/day, auto-approve <= $${cfg.autoApproveMaxUsd}.`;

      if (cfg.modelProvider === 'openai' && apiKey) {
        const body = {
          model: cfg.modelId,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: `${prompt}\n\nMatched live x402 services:\n${JSON.stringify(matchedServices)}\n\nWeb search results:\n${JSON.stringify(searchHits)}` },
          ],
        };
        if (effort !== 'auto' && /^(o1|o3|o4|gpt-5)/i.test(cfg.modelId)) body.reasoning_effort = effort;
        const res = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify(body),
        });
        const data = await res.json();
        const reply = data?.choices?.[0]?.message?.content || data?.error?.message || `HTTP ${res.status}`;
        appendChatMessage('agent', `${reply}`, matchedServices);
      } else if (cfg.modelProvider === 'anthropic' && apiKey) {
        const body = {
          model: cfg.modelId,
          max_tokens: effort === 'high' ? 8192 : effort === 'medium' ? 4096 : 1536,
          system: systemPrompt,
          messages: [{ role: 'user', content: `${prompt}\n\nMatched live x402 services:\n${JSON.stringify(matchedServices)}\n\nWeb results:\n${JSON.stringify(searchHits)}` }],
        };
        if ((effort === 'medium' || effort === 'high') && /claude-(3-7|sonnet-4|opus-4)/i.test(cfg.modelId)) {
          body.thinking = { type: 'enabled', budget_tokens: effort === 'high' ? 4096 : 1536 };
        }
        const res = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
            'anthropic-dangerous-direct-browser-access': 'true',
          },
          body: JSON.stringify(body),
        });
        const data = await res.json();
        const textPart = Array.isArray(data?.content) ? data.content.find((p) => p?.type === 'text')?.text : '';
        appendChatMessage('agent', textPart || data?.error?.message || `HTTP ${res.status}`, matchedServices);
      } else if (cfg.modelProvider === 'gemini' && apiKey) {
        const body = {
          contents: [{ parts: [{ text: `${systemPrompt}\n\nTask: ${prompt}\n\nMatched x402 services:\n${JSON.stringify(matchedServices)}\n\nWeb results:\n${JSON.stringify(searchHits)}` }] }],
        };
        if (effort !== 'auto' && /gemini-2\.5|gemini-3|gemini-4/i.test(cfg.modelId)) {
          body.generationConfig = { thinkingConfig: { thinkingBudget: effort === 'low' ? 512 : effort === 'medium' ? 2048 : 8192 } };
        }
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.modelId)}:generateContent`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
            body: JSON.stringify(body),
          },
        );
        const data = await res.json();
        const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text || data?.error?.message || `HTTP ${res.status}`;
        appendChatMessage('agent', reply, matchedServices);
      } else if (cfg.modelProvider === 'ollama' && launcherState.aiMode === 'byok') {
        const res = await fetch('http://localhost:11434/api/generate', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: cfg.modelId, prompt: `${systemPrompt}\n\nTask: ${prompt}\n\nMatched x402:\n${JSON.stringify(matchedServices)}\n\nWeb results:\n${JSON.stringify(searchHits)}`, stream: false }),
        });
        const data = await res.json();
        appendChatMessage('agent', data?.response || JSON.stringify(data), matchedServices);
      } else if (matchedServices.length > 0) {
        appendChatMessage(
          'agent',
          `Found ${matchedServices.length} live payment-ready x402 service(s) within your $${cfg.maxPerPaymentUsd.toFixed(2)} per-order cap (zero API key needed). Choose a service or use the cart icon below.`,
          matchedServices,
        );
      } else if (searchHits.length > 0) {
        const formatted = searchHits.map((h, i) => `${i + 1}. ${h.title}${h.snippet ? ` — ${h.snippet}` : ''} (${h.url})`).join('\n');
        appendChatMessage('agent', `Live web research results for "${prompt}":\n${formatted}\n\nTip: Connect this agent to Claude Desktop or ChatGPT Apps below (no API key needed) for full conversational synthesis.`);
      } else {
        appendChatMessage('agent', `No direct matches for "${prompt}" within your current filters. Try searching for "Base", "Solana", "data", or "crypto", or browse all live x402 stores in Step 3.`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      appendChatMessage('agent', `Could not complete request: ${msg}`);
      logLine(`Live task error: ${msg}`);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  $('btn-run-live-task')?.addEventListener('click', () => { void runLiveBrowserAgentTask(); });
  $('live-agent-task')?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      void runLiveBrowserAgentTask();
    }
  });
  $('btn-sim-under-cap')?.addEventListener('click', () => { void simulateCommerceFlow(1.5, 'checkout.fizzl.eu'); });
  $('btn-sim-escalate')?.addEventListener('click', () => { void simulateCommerceFlow(4.0, 'shop.nordicgear.example'); });
  $('btn-sim-over-cap')?.addEventListener('click', () => { void simulateCommerceFlow(12.0, 'luxury.example.com'); });

  $('btn-approve-live')?.addEventListener('click', async () => {
    const apr = launcherState.pendingApproval;
    if (!apr) return;
    const cfg = readConfigFromForm();
    let signerMode = 'Human Wallet Approval';
    const ccd = getConcordiumProvider();
    if (ccd && !launcherState.isDemoIdentity && launcherState.ownerAddress && typeof ccd.signMessage === 'function') {
      try {
        await ccd.signMessage(
          launcherState.ownerAddress,
          `Agent OS Order Approval (${apr.approvalId})\nItem: ${apr.itemName || apr.merchant}\nMerchant: ${apr.merchant}\nAmount: $${apr.amountUsd.toFixed(3)} USD\nAgent DID: ${cfg.agentDid}`,
        );
        signerMode = 'Concordium Wallet Signed';
      } catch (err) {
        appendChatMessage('agent', `Approval signature cancelled in Concordium Wallet (${err instanceof Error ? err.message : String(err)}). Order remains paused.`);
        return;
      }
    }

    launcherState.spentTodayUsd += apr.amountUsd;
    const receipt = await signWebCryptoReceipt({
      version: 1,
      request_id: apr.approvalId,
      agent_id: cfg.agentDid,
      owner_did: cfg.ownerDid,
      item: apr.itemName || apr.merchant,
      merchant: apr.merchant,
      amount_usd: apr.amountUsd,
      decision: 'approved',
      mode: signerMode,
      decided_at: new Date().toISOString(),
    });
    launcherState.pendingApproval = null;
    if ($('async-approval-card')) $('async-approval-card').style.display = 'none';
    recordReceiptEntry({
      status: 'approved',
      itemName: apr.itemName || apr.merchant,
      merchant: apr.merchant,
      amountUsd: apr.amountUsd,
      mode: signerMode,
      digest: receipt.termsDigest,
    });
    appendChatMessage('agent', `✓ Order approved & signed (${signerMode})! "${apr.itemName || apr.merchant}" — $${apr.amountUsd.toFixed(3)} at ${apr.merchant}. Receipt digest=${receipt.termsDigest.slice(0, 16)}… (Spent today: $${launcherState.spentTodayUsd.toFixed(2)} / $${cfg.maxPerDayUsd.toFixed(2)}).`);
    logLine(`✓ Human approved ${apr.approvalId} ($${apr.amountUsd.toFixed(3)} at ${apr.merchant})! Signed DecisionReceipt digest=${receipt.termsDigest.slice(0, 16)}….`);
  });

  $('btn-reject-live')?.addEventListener('click', async () => {
    const apr = launcherState.pendingApproval;
    launcherState.pendingApproval = null;
    if ($('async-approval-card')) $('async-approval-card').style.display = 'none';
    if (apr) {
      const digest = await sha256Hex(JSON.stringify({ approvalId: apr.approvalId, decision: 'rejected' }));
      recordReceiptEntry({
        status: 'rejected',
        itemName: apr.itemName || apr.merchant,
        merchant: apr.merchant,
        amountUsd: apr.amountUsd,
        mode: 'Rejected by Human',
        digest,
      });
      appendChatMessage('agent', `✗ Order rejected (${apr.approvalId}): "${apr.itemName || apr.merchant}" — $0.00 spent.`);
      logLine(`✗ Human rejected ${apr.approvalId} ($${apr.amountUsd.toFixed(3)} at ${apr.merchant}) — zero funds spent.`);
    }
  });

  // -------------------------------------------------------------------------
  // Phase 36 Sprint 2: Unified Spend Control Policy, Live Allowance & Out-of-Band Approval
  // -------------------------------------------------------------------------
  function canonicalSortValue(val) {
    if (Array.isArray(val)) return val.map(canonicalSortValue);
    if (val !== null && typeof val === 'object') {
      const out = {};
      for (const k of Object.keys(val).sort()) {
        if (val[k] !== undefined) out[k] = canonicalSortValue(val[k]);
      }
      return out;
    }
    return val;
  }

  function decimalInputToAtomicString(val, decimals = 6) {
    const cleaned = String(val ?? '0').trim();
    if (!/^\d+(?:\.\d+)?$/.test(cleaned)) {
      throw new Error(`INVALID_DECIMAL_AMOUNT: "${cleaned}" is not a valid non-negative number.`);
    }
    const [whole, frac = ''] = cleaned.split('.');
    if (frac.length > decimals) {
      throw new Error(
        `UNSUPPORTED_DECIMAL_PRECISION: Amount "${cleaned}" has ${frac.length} decimal places, exceeding asset precision (${decimals}).`,
      );
    }
    return BigInt(whole + frac.padEnd(decimals, '0')).toString();
  }

  function formatAtomicToDecimalString(atomicVal, decimals = 6) {
    const v = BigInt(String(atomicVal ?? '0').trim());
    if (v < 0n) throw new Error('INVALID_ATOMIC_AMOUNT: Base units must be non-negative.');
    const scale = 10n ** BigInt(decimals);
    const whole = v / scale;
    const frac = (v % scale).toString().padStart(decimals, '0').replace(/0+$/, '');
    return frac ? `${whole.toString()}.${frac}` : whole.toString();
  }

  /**
   * Bug #1 fix: Shared strict quote reader matching BOTH Agent OS merchant quotes (`amountDisplay`)
   * and external x402 v2 quotes (`maxAmountRequired`), rejecting ambiguous units or conflicts!
   */
  function parseQuotedX402RailBrowser(quoteData, network, assetId = 'CCD', decimals = 6) {
    if (!quoteData || typeof quoteData !== 'object') return null;
    const accepts = Array.isArray(quoteData.accepts) ? quoteData.accepts : [];
    const targetNet = String(network || '').trim().toLowerCase();
    const targetAsset = String(assetId || '').trim().toUpperCase();
    const matched = accepts.find(
      (r) =>
        String(r?.network || r?.chain || '').trim().toLowerCase() === targetNet &&
        String(r?.asset || '').trim().toUpperCase() === targetAsset,
    );
    if (!matched || !matched.payTo) return null;
    const rawDisplay =
      matched.amountDisplay !== undefined && matched.amountDisplay !== null ? String(matched.amountDisplay).trim() : '';
    const rawAtomic =
      matched.maxAmountRequired !== undefined && matched.maxAmountRequired !== null
        ? String(matched.maxAmountRequired).trim()
        : '';
    if (!rawDisplay && !rawAtomic) return null;

    let amountAtomic = '';
    if (rawDisplay && rawAtomic) {
      if (!/^\d+$/.test(rawAtomic)) throw new Error(`X402_QUOTE_AMBIGUOUS_UNITS: Invalid maxAmountRequired "${rawAtomic}".`);
      const fromDisplay = decimalInputToAtomicString(rawDisplay, decimals);
      if (BigInt(fromDisplay) !== BigInt(rawAtomic)) {
        throw new Error(`X402_QUOTE_PRICE_CONFLICT: amountDisplay (${rawDisplay}) conflicts with maxAmountRequired (${rawAtomic}).`);
      }
      amountAtomic = BigInt(rawAtomic).toString();
    } else if (rawDisplay) {
      amountAtomic = decimalInputToAtomicString(rawDisplay, decimals);
    } else {
      if (!/^\d+$/.test(rawAtomic)) throw new Error(`X402_QUOTE_AMBIGUOUS_UNITS: Invalid maxAmountRequired "${rawAtomic}".`);
      amountAtomic = BigInt(rawAtomic).toString();
    }
    if (BigInt(amountAtomic) <= 0n) return null;

    const svcObj = quoteData.service && typeof quoteData.service === 'object' ? quoteData.service : null;
    const payTo = String(matched.payTo).trim();
    const sellerDid = String(
      svcObj?.publisherDid || quoteData.sellerDid || `did:ccd:${targetNet.split(':')[1] || 'mainnet'}:${payTo}`,
    ).trim();
    const paymentId = typeof quoteData.paymentId === 'string' && quoteData.paymentId.trim() ? quoteData.paymentId.trim() : undefined;
    let quoteExpiresAt = '';
    if (typeof quoteData.expiresAt === 'string' && quoteData.expiresAt.trim()) {
      const expMs = Date.parse(quoteData.expiresAt);
      if (!Number.isFinite(expMs)) throw new Error(`X402_QUOTE_INVALID_EXPIRY: "${quoteData.expiresAt}"`);
      quoteExpiresAt = new Date(expMs).toISOString();
    } else {
      const timeoutSec = Math.max(30, Math.min(3600, Number(matched.maxTimeoutSeconds || 300)));
      quoteExpiresAt = new Date(Date.now() + timeoutSec * 1000).toISOString();
    }
    return {
      payTo,
      amountAtomic,
      amountDisplay: formatAtomicToDecimalString(amountAtomic, decimals),
      sellerDid,
      paymentId,
      quoteExpiresAt,
      expectedContentType: String(svcObj?.outputType || ''),
    };
  }

  /** Bug #2 fix: Single canonical x402 payment header serializer emitting exact `payTo` + `amountDisplay` + `amountAtomic`! */
  function encodeX402PaymentHeaderBrowser({ paymentId, paymentIdentifier, txEventIndex, network, asset, payTo, amountAtomic, decimals = 6, payer, txHash, settlementKind, orderId }) {
    const cleanOpId = typeof paymentIdentifier === 'string' && paymentIdentifier.trim() ? paymentIdentifier.trim() : '';
    const payload = {
      network,
      asset: String(asset || 'CCD').toUpperCase(),
      payTo: String(payTo || '').trim(),
      amountDisplay: formatAtomicToDecimalString(amountAtomic, decimals),
      amountAtomic: String(amountAtomic),
      payer,
      txHash,
      ...(paymentId ? { paymentId } : {}),
      ...(cleanOpId
        ? {
            paymentIdentifier: cleanOpId,
            extensions: { 'payment-identifier': { info: { id: cleanOpId } } },
          }
        : {}),
      ...(typeof txEventIndex === 'number' && Number.isInteger(txEventIndex) && txEventIndex >= 0
        ? { txEventIndex }
        : {}),
      ...(settlementKind ? { settlementKind } : {}),
      ...(orderId ? { orderId } : {}),
    };
    return btoa(JSON.stringify(payload));
  }

  function bytesToBase64(bytes) {
    let bin = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      bin += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return btoa(bin);
  }

  async function sha256HexBytes(bytes) {
    const hashBuf = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(hashBuf), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  const PNG_CRC_TABLE_BROWSER = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32BytesBrowser(bytes, start, end) {
    let c = 0xffffffff;
    for (let i = start; i < end; i++) {
      c = PNG_CRC_TABLE_BROWSER[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  /** Full PNG integrity check in browser: 8-byte signature + chunk CRC-32 + IHDR + IDAT image data + zero-length IEND. */
  function validatePngBytesBrowser(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length < 33) {
      return { valid: false, error: 'PNG shorter than minimum valid length (33 bytes).' };
    }
    const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    for (let i = 0; i < 8; i++) {
      if (bytes[i] !== sig[i]) return { valid: false, error: 'Invalid 8-byte PNG signature.' };
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 8;
    let ihdrSeen = false;
    let iendSeen = false;
    let idatBytes = 0;
    let width = 0;
    let height = 0;
    while (offset < bytes.length) {
      if (offset + 12 > bytes.length) return { valid: false, error: `Truncated PNG chunk at offset ${offset}.` };
      const len = view.getUint32(offset, false);
      const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
      const dataStart = offset + 8;
      const dataEnd = dataStart + len;
      const crcEnd = dataEnd + 4;
      if (crcEnd > bytes.length) return { valid: false, error: `Truncated PNG chunk "${type}".` };
      const expectedCrc = view.getUint32(dataEnd, false);
      const actualCrc = crc32BytesBrowser(bytes, offset + 4, dataEnd);
      if (actualCrc !== expectedCrc) return { valid: false, error: `PNG chunk "${type}" CRC-32 mismatch.` };
      if (!ihdrSeen) {
        if (type !== 'IHDR' || len !== 13) return { valid: false, error: 'First PNG chunk must be 13-byte IHDR.' };
        width = view.getUint32(dataStart, false);
        height = view.getUint32(dataStart + 4, false);
        if (width <= 0 || height <= 0 || width > 8192 || height > 8192) {
          return { valid: false, error: `Invalid PNG dimensions (${width}x${height}).` };
        }
        ihdrSeen = true;
      } else if (type === 'IDAT') {
        idatBytes += len;
      } else if (type === 'IEND') {
        if (len !== 0) return { valid: false, error: 'PNG IEND chunk must have zero length.' };
        iendSeen = true;
        break;
      }
      offset = crcEnd;
    }
    if (!ihdrSeen || !iendSeen) return { valid: false, error: 'PNG missing required IHDR or IEND chunk.' };
    if (idatBytes <= 0) return { valid: false, error: 'PNG contains no IDAT image data.' };
    return { valid: true, width, height };
  }

  async function downloadAndPreviewOrderArtifact(orderId, contentTypeHint, statusEl, targetContainer, expectedDigest) {
    const artRes = await ownerAuthorizedFetch(
      `${LOBBY_API_BASE}/api/v1/spend-control/orders/${encodeURIComponent(orderId)}/artifact`,
      { method: 'GET' },
      statusEl,
      true,
    );
    if (artRes.status === 202) throw new Error('Delivery delayed. Keep your original order. Do not pay again.');
    if (!artRes.ok) {
      throw new Error(`Private deliverable download failed (HTTP ${artRes.status}).`);
    }
    const ct = artRes.headers.get('content-type') || contentTypeHint || 'application/octet-stream';
    const bytes = new Uint8Array(await artRes.arrayBuffer());
    await verifiedBytes(bytes, expectedDigest);
    const blob = new Blob([bytes], { type: ct });
    const blobUrl = URL.createObjectURL(blob);
    hostedBlobUrls.push(blobUrl);
    if (targetContainer) {
      targetContainer.textContent = '';
      if (ct.startsWith('image/')) {
        const img = document.createElement('img');
        img.src = blobUrl;
        img.alt = `Private result for ${orderId}`;
        img.style.cssText = 'max-width:240px;max-height:240px;border-radius:10px;border:1px solid rgba(56,189,248,0.35);display:block;margin-bottom:6px;';
        targetContainer.appendChild(img);
      }
      const dl = document.createElement('a');
      dl.href = blobUrl;
      dl.download = `${orderId}.${ct.includes('png') ? 'png' : 'json'}`;
      dl.className = 'launch-btn sm';
      dl.textContent = `Download Private Result (${Math.max(1, Math.round(bytes.length / 1024))} KB)`;
      targetContainer.appendChild(dl);
    }
    return { bytes, contentType: ct, blobUrl };
  }

  function renderDurableOrders(orders) {
    const list = $('durable-orders-list');
    if (!list) return;
    list.textContent = '';
    if (!Array.isArray(orders) || orders.length === 0) return;
    const hdr = document.createElement('div');
    hdr.style.cssText = 'font-size:11.5px;font-weight:700;color:var(--color-cyan);margin-bottom:4px;';
    hdr.textContent = `Authoritative Spend Control Orders (${orders.length})`;
    list.appendChild(hdr);
    for (const o of orders.slice(0, 20)) {
      const row = document.createElement('div');
      row.className = 'receipt-item';
      const left = document.createElement('div');
      const strong = document.createElement('strong');
      strong.textContent = `[${String(o.status || 'unknown').toUpperCase()}] ${o.quote?.serviceSlug || o.orderId} — ${o.quote?.purchaseAtomic || '0'} atomic (${o.quote?.assetId || 'CCD'})`;
      const meta = document.createElement('div');
      meta.style.cssText = 'font-size:11px;color:var(--color-text-muted);';
      meta.textContent = `Order: ${o.orderId} · Policy v${o.policyVersion} · ${o.decisionReason || ''}${o.recoveryNote ? ` · Recovery: ${o.recoveryNote}` : ''}`;
      left.appendChild(strong);
      left.appendChild(meta);
      row.appendChild(left);
      if (o.status === 'approval_pending') {
        const revBtn = document.createElement('button');
        revBtn.type = 'button';
        revBtn.className = 'launch-btn sm';
        revBtn.textContent = 'Review & Sign';
        revBtn.addEventListener('click', () => { void openOobApprovalModal(o.orderId); });
        row.appendChild(revBtn);
      } else if (o.status === 'delivered') {
        const dlWrap = document.createElement('div');
        dlWrap.style.marginTop = '6px';
        const dlBtn = document.createElement('button');
        dlBtn.type = 'button';
        dlBtn.className = 'launch-btn sm';
        dlBtn.textContent = 'Restore Private Download';
        dlBtn.addEventListener('click', async () => {
          try {
            await downloadAndPreviewOrderArtifact(o.orderId, o.delivery?.contentType, $('hosted-task-feedback'), dlWrap, o.delivery?.artifactSha256);
          } catch (err) {
            dlWrap.textContent = err?.message || 'Private download unavailable.';
          }
        });
        row.appendChild(dlBtn);
        left.appendChild(dlWrap);
      }
      list.appendChild(row);
    }
  }

  async function ownerAuthorizedFetch(url, options = {}, statusEl = null, allowInteractiveSignIn = true) {
    const account = String(launcherState.ownerAddress || '').replace(/^did:ccd:(?:mainnet|testnet):/, '').trim();
    const railNet = String($('spend-asset-rail')?.value || 'ccd:mainnet|CCD|6').startsWith('ccd:testnet') ? 'testnet' : 'mainnet';
    const buildHeaders = (token) => ({
      ...(options.headers || {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    });

    let token = account ? readSellerSessionToken(account) : '';
    let res = await fetch(url, { ...options, headers: buildHeaders(token) });
    if (res.status === 401) {
      const errData = await res.clone().json().catch(() => ({}));
      const isAuthErr =
        errData?.code === 'OWNER_AUTH_REQUIRED' ||
        errData?.code === 'SELLER_AUTH_REQUIRED' ||
        errData?.code === 'SELLER_AUTH_INVALID';
      if (isAuthErr && token) clearSellerSessionToken();
      if (isAuthErr && allowInteractiveSignIn && account && getConcordiumProvider() && !launcherState.isDemoIdentity) {
        token = await ensureSellerAuthToken({
          lobbyOrigin: LOBBY_API_BASE,
          account,
          network: railNet,
          purposeLabel: 'Spend Control Authority',
          forceRefresh: true,
          onStatus: (msg) => {
            if (statusEl) {
              statusEl.style.color = 'var(--color-cyan)';
              statusEl.textContent = msg;
            }
          },
        });
        if (token) {
          res = await fetch(url, { ...options, headers: buildHeaders(token) });
        }
      }
    }
    return res;
  }

  function applySpendBudgetSummaryUi(data) {
    if (!data?.budget) return;
    const pol = data.budget.policy || {};
    if (!pol.agentDid || pol.agentDid !== launcherState.agentDid) return;
    launcherState.spendDetached = false;
    launcherState.activeBudgetId = data.budget.budgetId || launcherState.activeBudgetId;
    launcherState.activePolicyVersion = Number(pol.version || launcherState.activePolicyVersion || 1);
    const serverFrozen = Boolean(data.budget.frozen);
    launcherState.acknowledgedFrozen = serverFrozen;
    if (serverFrozen) {
      launcherState.desiredFrozen = true;
      launcherState.frozen = true;
    } else if (!launcherState.desiredFrozen) {
      launcherState.frozen = false;
    }

    // Hydrate Spend Control UI controls strictly from the verified signed policy (never unsigned localStorage!)
    const dec = Number(pol.asset?.decimals ?? 6);
    const atomicToHuman = (atomicStr, d = dec) => {
      try {
        const bi = BigInt(String(atomicStr || '0'));
        const scale = 10n ** BigInt(d);
        const whole = bi / scale;
        const frac = (bi % scale).toString().padStart(d, '0').replace(/0+$/, '');
        return frac ? `${whole}.${frac}` : whole.toString();
      } catch {
        return '0';
      }
    };
    if ($('spend-approval-mode') && pol.approvalMode) $('spend-approval-mode').value = pol.approvalMode;
    if ($('spend-funding-source') && pol.fundingSource) $('spend-funding-source').value = pol.fundingSource;
    if ($('spend-dedicated-payer') && pol.payerAddress && pol.payerAddress !== 'DEDICATED_PAYER_UNSET_BROWSE_ONLY') {
      $('spend-dedicated-payer').value = pol.payerAddress;
    }
    if (pol.limits) {
      if ($('cap-per-tx')) $('cap-per-tx').value = atomicToHuman(pol.limits.maxPerOrderAtomic, dec);
      if ($('cap-per-day')) $('cap-per-day').value = atomicToHuman(pol.limits.maxDailyAtomic, dec);
      if ($('cap-auto-max')) $('cap-auto-max').value = pol.limits.autoApproveMaxAtomic ? atomicToHuman(pol.limits.autoApproveMaxAtomic, dec) : '0';
      if ($('cap-max-fee')) $('cap-max-fee').value = atomicToHuman(pol.limits.maxBuyerFeeAtomic, 6);
      if ($('cap-total-unlimited')) $('cap-total-unlimited').checked = pol.limits.maxTotalPolicy?.mode === 'unlimited';
      if ($('cap-total')) $('cap-total').value = pol.limits.maxTotalPolicy?.mode === 'capped' ? atomicToHuman(pol.limits.maxTotalPolicy.atomic, dec) : '';
      if ($('cap-orders-unlimited')) $('cap-orders-unlimited').checked = pol.limits.maxOrderCountPolicy?.mode === 'unlimited';
      if ($('cap-max-orders')) $('cap-max-orders').value = pol.limits.maxOrderCountPolicy?.mode === 'capped' ? String(pol.limits.maxOrderCountPolicy.count) : '';
    }
    if (pol.sellerScope) {
      if ($('spend-seller-scope')) $('spend-seller-scope').value = pol.sellerScope.mode;
      if ($('allowed-sellers') && pol.sellerScope.mode === 'allowlist') {
        $('allowed-sellers').value = (pol.sellerScope.allowedSellers || []).join(', ');
      }
    }
    if (pol.serviceScope) {
      if ($('spend-service-scope')) $('spend-service-scope').value = pol.serviceScope.mode;
      if ($('allowed-services') && pol.serviceScope.mode === 'allowlist') {
        $('allowed-services').value = (pol.serviceScope.allowedServices || []).join(', ');
      }
    }
    // Assign activeSignedPolicy BEFORE refreshing expiry preview so fresh creations & edits never read stale state!
    const sym = String(pol.asset?.symbol || 'CCD');
    launcherState.activeSignedPolicy = pol;
    launcherState.authorityAssetDecimals = dec;
    launcherState.authorityAssetSymbol = sym;
    if (pol.expiresAt) {
      const keepOpt = $('spend-expiry-keep-opt');
      const expSel = $('spend-expiry-days');
      const expCustom = $('spend-expiry-custom');
      if (keepOpt) {
        keepOpt.hidden = false;
        keepOpt.textContent = `Keep current expiry (${String(pol.expiresAt).slice(0, 16).replace('T', ' ')} UTC)`;
      }
      if (expSel) expSel.value = 'keep';
      if (expCustom) expCustom.hidden = true;
    }
    syncFundingSourceUi();
    updateSpendExpiryPreview();

    renderDurableOrders(data.orders || []);
    const pill = $('spend-policy-status-pill');
    if (pill) {
      pill.textContent = serverFrozen
        ? `FROZEN · v${pol.version || 1}`
        : `✓ Active v${pol.version || 1} (${pol.approvalMode || 'browse_only'})`;
      pill.classList.toggle('frozen', serverFrozen);
      pill.classList.toggle('ok', !serverFrozen);
    }
    const fb = $('spend-policy-feedback');
    const maxDailyAtomicBig = BigInt(String(pol.limits?.maxDailyAtomic || '0'));
    const remDailyAtomicBig = BigInt(String(data.remainingDailyAtomic ?? maxDailyAtomicBig));
    const openHoldAtomicBig = BigInt(String(data.openHolds?.purchaseAtomic || '0'));
    const committedDailyBig =
      maxDailyAtomicBig >= remDailyAtomicBig + openHoldAtomicBig
        ? maxDailyAtomicBig - remDailyAtomicBig - openHoldAtomicBig
        : 0n;
    launcherState.authorityDailyCommittedAtomic = committedDailyBig.toString();
    launcherState.authorityOpenHoldsAtomic = openHoldAtomicBig.toString();
    if (fb) {
      fb.style.color = '#86efac';
      fb.textContent = `✓ Live Budget ${data.budget.budgetId} (${pol.fundingSource || 'dedicated_payer'}): Remaining Daily ${atomicToHuman(data.remainingDailyAtomic, dec)} ${sym} · Open Holds ${atomicToHuman(data.openHolds?.purchaseAtomic || '0', dec)} ${sym} (${data.openHolds?.orderCount || 0} order(s)) · Committed Orders: ${data.budget.distinctCommittedOrders || 0}`;
    }
    saveProfileToLocalStorage();
    updateBudgetAndStepperUi();
    void refreshPairedDevicesUi(false);
  }

  function syncFundingSourceUi() {
    const src = $('spend-funding-source')?.value || 'dedicated_payer';
    const isHosted = src === 'hosted_balance';
    const hostedPanel = $('hosted-balance-panel');
    const dedicatedPanel = $('dedicated-web-wallet-panel');
    const payerWrap = $('dedicated-payer-field-wrap');
    const custodyBanner = $('funding-custody-banner');
    if (hostedPanel) hostedPanel.hidden = !isHosted;
    if (dedicatedPanel) dedicatedPanel.hidden = isHosted;
    if (payerWrap) payerWrap.hidden = isHosted;
    if (custodyBanner) {
      custodyBanner.textContent = isHosted
        ? 'Operator Custody (Self-Hosted Only — Disabled on Public Host): Hosted Mainnet Balance is OFF on agent-os-protocol.com (use Dedicated Mainnet Payer for public non-custodial spending). On a self-hosted enterprise instance, funds are held in that operator\'s verified Concordium treasury, your signed Spend Control policy governs spending, and withdrawals return strictly to your pinned originating Concordium account even while frozen.'
        : 'Non-Custodial Dedicated Payer: Your dedicated payer key stays strictly on your device inside the isolated signing origin (wallet.agent-os-protocol.com) or local vault. Manual 1-order browser wallet checkout also works anytime in Browse Only mode.';
    }
    if (isHosted) void refreshHostedBalanceUi(false);
    updateHostedAgentReadinessUi();
  }

  // Single shared expiry validator used by BOTH the live preview and policy signing (zero mismatch, no arbitrary upper cap)!
  function validateAndResolvePolicyExpiry(nowMs = Date.now()) {
    const mode = String($('spend-expiry-days')?.value || '').trim();
    const rawCustom = String($('spend-expiry-custom')?.value || '').trim();
    if (!mode) {
      return {
        ok: false,
        severity: 'warn',
        error: 'POLICY_EXPIRY_REQUIRED: Select an explicit policy authorization expiry (7 / 30 / 90 days, Keep current expiry on edit, or Custom date & time) before signing.',
        previewText: 'Select an explicit policy authorization expiry before signing.',
      };
    }
    if (mode === 'keep') {
      const currentExp = launcherState.activeSignedPolicy?.expiresAt;
      if (!currentExp || !Number.isFinite(Date.parse(currentExp))) {
        return {
          ok: false,
          severity: 'error',
          error: 'POLICY_EXPIRY_REQUIRED: No active policy expiry to keep; select a duration or custom date & time.',
          previewText: 'No active policy expiry to keep — select a new future expiry.',
        };
      }
      if (Date.parse(currentExp) <= nowMs) {
        return {
          ok: false,
          severity: 'error',
          error: `POLICY_EXPIRY_PAST: Current policy expiry (${currentExp}) is already in the past; select a new future expiry.`,
          previewText: 'Current expiry is in the past — choose a new future expiry.',
        };
      }
      return { ok: true, mode, expiresAt: currentExp, label: 'Keeping current expiry' };
    }
    if (mode === 'custom') {
      if (!rawCustom) {
        return {
          ok: false,
          severity: 'warn',
          error: 'POLICY_EXPIRY_REQUIRED: Enter a custom local date & time before signing.',
          previewText: 'Enter a custom future date & time.',
        };
      }
      const parsedMs = Date.parse(rawCustom);
      if (!Number.isFinite(parsedMs)) {
        return {
          ok: false,
          severity: 'error',
          error: `INVALID_POLICY_EXPIRY: Could not parse custom expiry "${rawCustom}".`,
          previewText: 'Invalid custom date & time.',
        };
      }
      if (parsedMs <= nowMs + 60_000) {
        return {
          ok: false,
          severity: 'error',
          error: 'POLICY_EXPIRY_PAST: Custom policy expiry must be in the future (at least 1 minute ahead).',
          previewText: 'Custom expiry must be a valid future date/time (at least 1 minute ahead).',
        };
      }
      return { ok: true, mode, expiresAt: new Date(parsedMs).toISOString(), label: 'Expires' };
    }
    if (mode === '7' || mode === '30' || mode === '90') {
      return {
        ok: true,
        mode,
        expiresAt: new Date(nowMs + Number(mode) * 86_400_000).toISOString(),
        label: `Expires in ${mode} days`,
      };
    }
    return {
      ok: false,
      severity: 'error',
      error: `INVALID_POLICY_EXPIRY: Unsupported expiry selection "${mode}".`,
      previewText: `Unsupported expiry selection "${mode}".`,
    };
  }

  function updateSpendExpiryPreview() {
    const sel = $('spend-expiry-days');
    const customInp = $('spend-expiry-custom');
    const prevEl = $('spend-expiry-preview');
    if (!sel || !prevEl) return;
    const mode = String(sel.value || '').trim();
    if (customInp) customInp.hidden = mode !== 'custom';
    const localTz = (() => {
      try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local'; } catch { return 'Local'; }
    })();
    const fmt = (iso) => {
      const d = new Date(iso);
      if (!Number.isFinite(d.getTime())) return 'Invalid date';
      return `${d.toLocaleString()} (${localTz}) · ${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
    };
    const res = validateAndResolvePolicyExpiry(Date.now());
    if (!res.ok) {
      prevEl.style.color = res.severity === 'warn' ? '#fbbf24' : '#fca5a5';
      prevEl.textContent = mode === 'custom' && !String(customInp?.value || '').trim()
        ? `Enter a custom future date & time (${localTz}).`
        : res.previewText || res.error;
    } else {
      prevEl.style.color = mode === 'keep' || mode === 'custom' ? '#86efac' : '#94a3b8';
      prevEl.textContent = `${res.label}: ${fmt(res.expiresAt)}`;
    }
  }
  $('spend-expiry-days')?.addEventListener('change', updateSpendExpiryPreview);
  $('spend-expiry-custom')?.addEventListener('input', updateSpendExpiryPreview);
  updateSpendExpiryPreview();

  // ── Isolated-Origin Dedicated Self-Custody Web Wallet Bridge (`wallet.agent-os-protocol.com`, PR D2) ──
  const ISOLATED_WALLET_SIGNER_ORIGIN =
    window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost'
      ? 'http://127.0.0.1:4803'
      : 'https://wallet.agent-os-protocol.com';
  let isolatedSignerPopup = null;
  const pendingWalletSignerCalls = new Map();

  function setDedicatedSignerUiStatus(online, text) {
    launcherState.dedicatedWebSignerOnline = Boolean(online);
    const pill = $('dedicated-signer-status-pill');
    const fb = $('dedicated-signer-feedback');
    if (pill) {
      pill.textContent = online ? 'Online & Verified' : 'Wallet offline';
      pill.classList.toggle('ok', Boolean(online));
    }
    if (fb && text) {
      fb.style.color = online ? '#86efac' : '#fde68a';
      fb.textContent = text;
    }
    updateHostedAgentReadinessUi();
  }

  function callIsolatedWalletSigner(type, payload = {}, timeoutMs = 20_000) {
    return new Promise((resolve, reject) => {
      if (!isolatedSignerPopup || isolatedSignerPopup.closed) {
        return reject(new Error('WALLET_OFFLINE: Dedicated wallet window is closed or offline. Click "Connect / Reconnect My Agent Wallet".'));
      }
      const requestId = `wsreq_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      const timer = setTimeout(() => {
        pendingWalletSignerCalls.delete(requestId);
        reject(new Error(`WALLET_TIMEOUT: Isolated wallet signer did not respond to ${type}.`));
      }, timeoutMs);
      pendingWalletSignerCalls.set(requestId, { resolve, reject, timer });
      isolatedSignerPopup.postMessage(
        { channel: 'agent-os-wallet-signer/v1', requestId, type, payload },
        ISOLATED_WALLET_SIGNER_ORIGIN,
      );
    });
  }

  async function verifyDedicatedProofOnChain(proofPayload) {
    const addr = String(proofPayload?.dedicatedAccountAddress || '').trim();
    const pubHex = String(proofPayload?.dedicatedPublicKeyHex || '').trim();
    const challengeNonce = String(proofPayload?.challengeNonce || '').trim();
    const sig = proofPayload?.proofSignature || proofPayload?.signature;
    const net = proofPayload?.network === 'ccd:testnet' ? 'ccd:testnet' : 'ccd:mainnet';
    if (!launcherState.ownerAddress) {
      throw new Error('Connect your Concordium Owner Wallet in Step 1 before verifying a dedicated payer.');
    }
    if (!addr || !pubHex || !challengeNonce || !sig) {
      throw new Error('Incomplete cryptographic proof-of-control response from isolated wallet.');
    }
    if (!proofPayload.backupVerified || proofPayload.accountStatus !== 'confirmed') {
      throw new Error('Complete recovery backup verification and finalized on-chain account confirmation in the isolated wallet first.');
    }
    // W2: Server-side on-chain verification against finalized credentials, 1/1 thresholds & owner-alias rejection!
    const vRes = await ownerAuthorizedFetch(
      `${LOBBY_API_BASE}/api/v1/spend-control/dedicated-payer/verify-proof`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          network: net,
          ownerAccountAddress: launcherState.ownerAddress,
          dedicatedAccountAddress: addr,
          challengeNonce,
          publicKeyHex: pubHex,
          signature: sig,
        }),
      },
      $('dedicated-signer-feedback'),
      false,
    );
    const vJson = await vRes.json().catch(() => ({}));
    if (!vRes.ok || !vJson?.ok || !vJson?.verified) {
      throw new Error(vJson?.error || `On-chain dedicated payer verification failed (HTTP ${vRes.status}).`);
    }
    return vJson;
  }

  function openIsolatedDedicatedWalletPopup() {
    // Preserve the user's safe agent draft (name, slug, instructions, model — never unsigned spend caps)
    // before handing off to the isolated wallet origin, including if popups are blocked or tabs switch!
    saveProfileToLocalStorage();
    const railParts = String($('spend-asset-rail')?.value || 'ccd:mainnet|CCD|6').split('|');
    const network = railParts[0] === 'ccd:testnet' ? 'ccd:testnet' : 'ccd:mainnet';
    // Fresh per-popup pairing challenge + explicit expiry bound to BIND_SESSION_GRANT & SIGN_AUTHORIZED_ORDER!
    const pairingChallenge = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
    const expiresAt = String(Math.floor(Date.now() / 1000) + 900);
    launcherState.isolatedPairingChallenge = pairingChallenge;
    const qs = new URLSearchParams({
      launcherOrigin: window.location.origin,
      network,
      pairingChallenge,
      nonce: pairingChallenge,
      expiresAt,
      ...(launcherState.ownerAddress ? { ownerAddress: launcherState.ownerAddress } : {}),
    });
    const url = `${ISOLATED_WALLET_SIGNER_ORIGIN}/?${qs.toString()}`;
    isolatedSignerPopup = window.open(url, 'agent_os_isolated_wallet_signer', 'width=760,height=860,noopener=no');
    if (!isolatedSignerPopup) {
      setDedicatedSignerUiStatus(
        false,
        'Popup was blocked by browser — your agent draft was saved locally. Allow popups and click Reconnect Wallet, or open the isolated wallet in a new tab:',
      );
      const fb = $('dedicated-signer-feedback');
      if (fb) {
        const link = document.createElement('a');
        link.href = url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.style.marginLeft = '8px';
        link.style.color = '#8cf5e4';
        link.style.textDecoration = 'underline';
        link.textContent = 'Continue in Wallet Tab →';
        fb.appendChild(link);
      }
      return;
    }
    setDedicatedSignerUiStatus(false, `Opened isolated signing origin (${ISOLATED_WALLET_SIGNER_ORIGIN}). Complete setup/unlock there and click "Confirm & Send Verified Payer Proof to /launch/".`);
  }

  window.addEventListener('message', (event) => {
    // W2: Bind strictly to BOTH exact isolated signer origin AND the active popup window reference!
    if (event.origin !== ISOLATED_WALLET_SIGNER_ORIGIN) return;
    if (!isolatedSignerPopup || event.source !== isolatedSignerPopup) return;
    const msg = event.data;
    if (!msg || msg.channel !== 'agent-os-wallet-signer/v1') return;

    if (msg.replyTo && pendingWalletSignerCalls.has(msg.replyTo)) {
      const pending = pendingWalletSignerCalls.get(msg.replyTo);
      pendingWalletSignerCalls.delete(msg.replyTo);
      clearTimeout(pending.timer);
      if (msg.ok) pending.resolve(msg.payload);
      else pending.reject(new Error(msg.payload?.error || msg.payload?.code || 'Isolated wallet request refused.'));
      return;
    }

    if (msg.type === 'WALLET_ORDER_SUMMARY') {
      const address = launcherState.dedicatedWebSignerAddress;
      const owner = launcherState.ownerAddress;
      if (!address || owner !== launcherState.dedicatedWebSignerOwner || address !== msg.payload?.payer) return;
      const orders = createSharedOrderRecoveryClient({
        lobbyOrigin: LOBBY_API_BASE,
        fetchImpl: (url, opts) => ownerAuthorizedFetch(url, opts, null, false),
      });
      void orders.listOrders().then(({ orders }) => {
        if (event.source !== isolatedSignerPopup || address !== launcherState.dedicatedWebSignerAddress ||
            owner !== launcherState.ownerAddress) return;
        // Return only statuses for this proven payer. No tokens, briefs, receipts or artifact bytes.
        const rows = orders.filter(o => o.payer === address).slice(0, 20)
          .map(({ orderId, paymentStatus, deliveryStatus, status }) => ({ orderId, paymentStatus, deliveryStatus, status }));
        event.source.postMessage({ channel: msg.channel, type: 'ORDER_SUMMARY_RESULT',
          payload: { request: msg.payload.request, rows } }, event.origin);
      }).catch(() => {});
      return;
    }

    if (msg.type === 'DEDICATED_PAYER_PROVEN' && msg.payload?.dedicatedAccountAddress) {
      void (async () => {
        try {
          setDedicatedSignerUiStatus(false, 'Verifying fresh Proof-of-Control challenge against finalized on-chain credentials & 1/1 thresholds…');
          // Issue a fresh single-use challenge from /launch/ itself and verify on-chain!
          const freshChallenge = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
          const pop = await callIsolatedWalletSigner('PROVE_CONTROL', { challengeNonce: freshChallenge });
          const verified = await verifyDedicatedProofOnChain({
            ...pop,
            challengeNonce: freshChallenge,
            proofSignature: pop.signature,
          });
          const addr = verified.dedicatedAccountAddress;
          if ($('spend-dedicated-payer')) $('spend-dedicated-payer').value = addr;
          launcherState.dedicatedWebSignerAddress = addr;
          launcherState.dedicatedWebSignerNetwork = verified.network;
          launcherState.dedicatedWebSignerOwner = launcherState.ownerAddress;
          launcherState.dedicatedWebSignerVerifiedAt = verified.verifiedAt;
          setDedicatedSignerUiStatus(
            true,
            `✓ On-chain verified 1/1 dedicated payer ${addr} (${verified.network}, backup confirmed, distinct from owner & aliases). Keep wallet window unlocked while autonomous purchases run.`,
          );
          // Two-way acknowledgement back to isolated wallet signer!
          isolatedSignerPopup?.postMessage(
            {
              channel: 'agent-os-wallet-signer/v1',
              type: 'DEDICATED_PAYER_ACK',
              payload: { ok: true, dedicatedAccountAddress: addr, network: verified.network },
            },
            ISOLATED_WALLET_SIGNER_ORIGIN,
          );
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          setDedicatedSignerUiStatus(false, errMsg);
          isolatedSignerPopup?.postMessage(
            {
              channel: 'agent-os-wallet-signer/v1',
              type: 'DEDICATED_PAYER_ACK',
              payload: { ok: false, error: errMsg },
            },
            ISOLATED_WALLET_SIGNER_ORIGIN,
          );
        }
      })();
    } else if (msg.type === 'RETURN_OF_FUNDS_FINALIZED' && msg.payload?.txHash) {
      setDedicatedSignerUiStatus(
        true,
        `✓ Return of Funds finalized on-chain (${(Number(msg.payload.amountMicroCcd || 0) / 1e6).toFixed(6).replace(/\.?0+$/, '')} CCD → owner · tx ${String(msg.payload.txHash).slice(0, 12)}…).`,
      );
    } else if (msg.type === 'WALLET_OFFLINE') {
      setDedicatedSignerUiStatus(
        false,
        `Wallet offline (${msg.payload?.reason || 'locked or closed'}). Click "Connect / Reconnect My Agent Wallet" to resume dedicated autonomous signing.`,
      );
    }
  });

  $('btn-open-dedicated-create')?.addEventListener('click', () => openIsolatedDedicatedWalletPopup());
  $('btn-open-dedicated-reconnect')?.addEventListener('click', () => openIsolatedDedicatedWalletPopup());

  $('btn-fund-dedicated-wallet')?.addEventListener('click', async () => {
    const fb = $('dedicated-signer-feedback');
    const amtStr = ($('dedicated-fund-amount')?.value || '').trim();
    const inputAddr = ($('spend-dedicated-payer')?.value || '').trim();
    const verifiedAddr = String(launcherState.dedicatedWebSignerAddress || '').trim();
    const verifiedNet = String(launcherState.dedicatedWebSignerNetwork || '').trim();
    const verifiedOwner = String(launcherState.dedicatedWebSignerOwner || '').trim();
    if (!launcherState.ownerAddress) {
      if (fb) { fb.style.color = '#fca5a5'; fb.textContent = 'Connect your Concordium Owner Wallet in Step 1 first.'; }
      return;
    }
    if (!verifiedAddr || !launcherState.dedicatedWebSignerOnline || verifiedOwner !== launcherState.ownerAddress) {
      if (fb) {
        fb.style.color = '#fca5a5';
        fb.textContent = 'Verify & pair your dedicated Concordium payer wallet first so funding is pinned to the freshly verified account.';
      }
      return;
    }
    if (inputAddr && inputAddr !== verifiedAddr) {
      if (fb) {
        fb.style.color = '#fca5a5';
        fb.textContent = `Refusing to fund unverified address: payer field (${inputAddr.slice(0, 12)}…) differs from freshly verified dedicated payer (${verifiedAddr.slice(0, 12)}…). Re-verify your dedicated wallet first.`;
      }
      return;
    }
    const targetAddr = verifiedAddr;
    if (!targetAddr || targetAddr === launcherState.ownerAddress) {
      if (fb) { fb.style.color = '#fca5a5'; fb.textContent = 'Verify a separate dedicated Concordium payer account first (distinct from your owner wallet).'; }
      return;
    }
    if (!amtStr || !/^\d+(?:\.\d{1,6})?$/.test(amtStr) || Number(amtStr) <= 0) {
      if (fb) { fb.style.color = '#fca5a5'; fb.textContent = 'Enter your chosen positive CCD amount to transfer to your dedicated payer.'; }
      return;
    }
    try {
      const railParts = String($('spend-asset-rail')?.value || 'ccd:mainnet|CCD|6').split('|');
      const selectedNet = railParts[0] === 'ccd:testnet' ? 'ccd:testnet' : 'ccd:mainnet';
      if (verifiedNet && verifiedNet !== selectedNet) {
        throw new Error(`Network mismatch: dedicated payer was verified on ${verifiedNet}, but Spend Control is set to ${selectedNet}.`);
      }
      const network = verifiedNet || selectedNet;
      const sent = await sendConcordiumDepositWithMemo({
        network,
        toAddress: targetAddr,
        amountDisplay: amtStr,
        memoText: 'aos:dedicated-fund',
        expectedPayer: launcherState.ownerAddress,
        onStatus: (m) => { if (fb) { fb.style.color = 'var(--color-cyan)'; fb.textContent = m; } },
      });
      if ($('dedicated-fund-amount')) $('dedicated-fund-amount').value = '';
      if (fb) {
        fb.style.color = '#86efac';
        fb.textContent = `✓ Funded dedicated payer ${targetAddr.slice(0, 12)}… with ${amtStr} CCD (finalized tx ${sent.txHash.slice(0, 12)}…).`;
      }
    } catch (err) {
      if (fb) { fb.style.color = '#fca5a5'; fb.textContent = `Funding transfer did not complete: ${err instanceof Error ? err.message : String(err)}`; }
    }
  });

  async function refreshHostedBalanceUi(interactive = false) {
    const fb = $('hosted-balance-feedback');
    const addrEl = $('hosted-treasury-address');
    const memoEl = $('hosted-deposit-memo');
    const sumEl = $('hosted-balance-summary');
    const destEl = $('hosted-withdraw-dest');
    if (!launcherState.ownerAddress) {
      if (addrEl) addrEl.textContent = 'Connect Concordium Wallet in Step 1 first';
      return;
    }
    try {
      const res = await ownerAuthorizedFetch(
        `${LOBBY_API_BASE}/api/v1/hosted-balance/status`,
        { method: 'GET' },
        interactive ? fb : null,
        interactive,
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      if (!data.enabled) {
        launcherState.verifiedHostedTreasuryAddress = '';
        if (addrEl) addrEl.textContent = 'Hosted Mainnet Balance is currently disabled on this host (use Dedicated Mainnet Payer)';
        if (fb) fb.textContent = data.custodyDisclosure || '';
        return;
      }
      if (!data.verifiedDepositReady || !data.treasuryAddress) {
        launcherState.verifiedHostedTreasuryAddress = '';
        if (addrEl) addrEl.textContent = `Awaiting treasury signer startup verification (${data.readinessReason || 'unverified'})`;
        return;
      }
      launcherState.verifiedHostedTreasuryAddress = data.treasuryAddress;
      launcherState.hostedNetwork = data.network || 'ccd:mainnet';
      launcherState.hostedDepositMemo = data.depositMemoCode || '';
      launcherState.hostedBalanceAvailableAtomic = String(data.balances?.availableAtomic || '0');
      launcherState.hostedEstimatedFeeAtomic = data.estimatedWithdrawalFeeAtomic ? String(data.estimatedWithdrawalFeeAtomic) : null;
      launcherState.hostedEstimatedDepositMemoFeeAtomic = data.estimatedDepositMemoFeeAtomic ? String(data.estimatedDepositMemoFeeAtomic) : null;
      if (addrEl) addrEl.textContent = data.treasuryAddress;
      if (memoEl) memoEl.textContent = data.depositMemoCode || 'Auto-matched by pinned sender';
      const fmtCcd = (a) => (Number(a || 0) / 1e6).toFixed(6).replace(/\.?0+$/, '') || '0';
      const avail = fmtCcd(data.balances?.availableAtomic);
      const held = fmtCcd(data.balances?.heldAtomic);
      const wdrPend = fmtCcd(data.balances?.pendingWithdrawalAtomic);
      const feeEst = data.estimatedWithdrawalFeeAtomic ? ` · Est. chain fee: ${fmtCcd(data.estimatedWithdrawalFeeAtomic)} CCD (buyer-paid)` : '';
      if (sumEl) sumEl.textContent = `${avail} CCD available · ${held} CCD held · ${wdrPend} CCD pending withdrawal${feeEst}`;
      if (destEl) destEl.value = data.balances?.pinnedOriginAddress || launcherState.ownerAddress;
      const qBox = $('hosted-quarantine-box');
      if (qBox) {
        const qList = Array.isArray(data.quarantinedDeposits) ? data.quarantinedDeposits : [];
        if (qList.length > 0) {
          qBox.hidden = false;
          qBox.textContent = `⚠ ${qList.length} finalized deposit(s) held in quarantine for reconciliation: ${qList
            .map((q) => `${fmtCcd(q.amountAtomic)} CCD (Ref: ${q.supportReference || q.txHash.slice(0, 10)}, Reason: ${q.quarantineReason || 'UNATTRIBUTED'})`)
            .join(' · ')}`;
        } else {
          qBox.hidden = true;
          qBox.textContent = '';
        }
      }
      updateHostedDepositPreview();
      updateHostedAgentReadinessUi();
      if (fb && interactive) {
        fb.style.color = '#86efac';
        fb.textContent = `✓ Verified Hosted Treasury (${data.network}). Finalized deposits credit automatically.`;
      }
    } catch (err) {
      if (fb && interactive) {
        fb.style.color = '#fca5a5';
        fb.textContent = `Hosted balance status error: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  }

  function updateHostedDepositPreview() {
    const prev = $('hosted-deposit-fee-preview');
    if (!prev) return;
    const amtRaw = ($('hosted-deposit-amount')?.value || '').trim();
    const treasury = launcherState.verifiedHostedTreasuryAddress || '';
    const memo = launcherState.hostedDepositMemo || '';
    // Section 3: Quote actual Concordium transferWithMemo fee (NEVER reuse simple-transfer withdrawal estimate!)
    const estMemoFee = launcherState.hostedEstimatedDepositMemoFeeAtomic
      ? Number(launcherState.hostedEstimatedDepositMemoFeeAtomic) / 1e6
      : null;
    if (!amtRaw || Number(amtRaw) <= 0) {
      prev.textContent = 'Enter a CCD amount to preview recipient, live transferWithMemo network fee, and exact personal memo. Finalized deposits credit automatically — no manual Scan required.';
      return;
    }
    const amtNum = Number(amtRaw);
    const feeTxt = estMemoFee !== null ? `${estMemoFee.toFixed(6).replace(/\.?0+$/, '')} CCD (transferWithMemo)` : 'quoted in wallet confirmation';
    const totalTxt = estMemoFee !== null ? `${(amtNum + estMemoFee).toFixed(6).replace(/\.?0+$/, '')} CCD` : `${amtNum} CCD + wallet-quoted memo fee`;
    prev.textContent = `Recipient: ${treasury ? `${treasury.slice(0, 12)}…` : 'verify treasury first'} · Amount: ${amtNum} CCD · Live fee: ${feeTxt} · Total: ${totalTxt} · Auto Memo: ${memo || 'pending'}`;
  }

  $('hosted-deposit-amount')?.addEventListener('input', () => updateHostedDepositPreview());

  $('btn-hosted-deposit-wallet')?.addEventListener('click', async () => {
    const fb = $('hosted-balance-feedback');
    const btn = $('btn-hosted-deposit-wallet');
    const amtStr = ($('hosted-deposit-amount')?.value || '').trim();
    if (!launcherState.ownerAddress) {
      if (fb) { fb.style.color = '#fca5a5'; fb.textContent = 'Connect your Concordium Owner Wallet in Step 1 first.'; }
      return;
    }
    if (!amtStr || !/^\d+(?:\.\d{1,6})?$/.test(amtStr) || Number(amtStr) <= 0) {
      if (fb) { fb.style.color = '#fca5a5'; fb.textContent = 'Enter a positive CCD amount to deposit.'; }
      return;
    }
    if (!launcherState.verifiedHostedTreasuryAddress || !launcherState.hostedDepositMemo) {
      await refreshHostedBalanceUi(true);
    }
    if (!launcherState.verifiedHostedTreasuryAddress) {
      if (fb) { fb.style.color = '#fca5a5'; fb.textContent = 'Hosted treasury is not verified yet on this host.'; }
      return;
    }
    if (btn) btn.disabled = true;
    try {
      const amountAtomic = decimalInputToAtomicString(amtStr, 6);
      if (fb) { fb.style.color = 'var(--color-cyan)'; fb.textContent = '1/4 Saving deposit intent before wallet handoff…'; }
      const intentRes = await ownerAuthorizedFetch(
        `${LOBBY_API_BASE}/api/v1/hosted-balance/deposit-intent`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ senderAddress: launcherState.ownerAddress, amountAtomic }),
        },
        fb,
        true,
      );
      const intentData = await intentRes.json().catch(() => ({}));
      if (!intentRes.ok || !intentData?.ok || !intentData?.intent) {
        throw new Error(intentData?.error || `HTTP ${intentRes.status}`);
      }
      const intent = intentData.intent;

      const sent = await sendConcordiumDepositWithMemo({
        network: intent.network || launcherState.hostedNetwork || 'ccd:mainnet',
        toAddress: intent.treasuryAddress,
        amountDisplay: amtStr,
        memoText: intent.memoCode,
        expectedPayer: launcherState.ownerAddress,
        onStatus: (m) => { if (fb) { fb.style.color = 'var(--color-cyan)'; fb.textContent = m; } },
      });

      if (fb) { fb.style.color = 'var(--color-cyan)'; fb.textContent = `3/4 Finalized on-chain (tx ${sent.txHash.slice(0, 12)}…) — crediting your hosted balance automatically…`; }
      await ownerAuthorizedFetch(
        `${LOBBY_API_BASE}/api/v1/hosted-balance/deposit-intent/${encodeURIComponent(intent.intentId)}/submitted`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ txHash: sent.txHash }),
        },
        fb,
        true,
      );

      // Wait briefly for automatic scanner credit without requiring user to click Scan
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        await refreshHostedBalanceUi(false);
        if (BigInt(launcherState.hostedBalanceAvailableAtomic || '0') > 0n) break;
      }
      if ($('hosted-deposit-amount')) $('hosted-deposit-amount').value = '';
      if (fb) {
        fb.style.color = '#86efac';
        fb.textContent = `✓ Deposit finalized (tx ${sent.txHash.slice(0, 12)}…) and credited to your Hosted Mainnet Balance automatically!`;
      }
    } catch (err) {
      if (fb) { fb.style.color = '#fca5a5'; fb.textContent = `Deposit did not complete: ${err instanceof Error ? err.message : String(err)}`; }
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  async function refreshPairedDevicesUi(interactive = false) {
    const listEl = $('paired-devices-list');
    const pill = $('paired-mcp-status-pill');
    if (!launcherState.ownerAddress || !listEl) return;
    try {
      const res = await ownerAuthorizedFetch(
        `${LOBBY_API_BASE}/api/v1/spend-control/pair/devices`,
        { method: 'GET' },
        null,
        interactive,
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) return;
      const active = (Array.isArray(data.devices) ? data.devices : []).filter((d) => !d.revokedAt);
      launcherState.verifiedPairedDevices = active;
      if (pill) {
        pill.textContent = active.length > 0 ? `✓ Paired (${active.length} active device${active.length === 1 ? '' : 's'})` : 'Unpaired (Read-Only MCP)';
        pill.classList.toggle('ok', active.length > 0);
      }
      listEl.textContent = '';
      if (active.length === 0) {
        listEl.textContent = 'No paired CLI / MCP devices yet. Generate a 5-minute code above and run `agent-os pay pair` locally.';
        return;
      }
      for (const dev of active) {
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 8px;border-radius:8px;background:rgba(15,23,42,0.6);margin-top:4px;';
        const info = document.createElement('span');
        info.textContent = `${dev.label} (${dev.deviceId}) · Budget ${dev.budgetId} · ${dev.network} (${dev.fundingSource})`;
        const revBtn = document.createElement('button');
        revBtn.type = 'button';
        revBtn.className = 'launch-btn secondary sm';
        revBtn.textContent = 'Revoke';
        revBtn.addEventListener('click', async () => {
          await ownerAuthorizedFetch(
            `${LOBBY_API_BASE}/api/v1/spend-control/pair/revoke`,
            { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deviceId: dev.deviceId }) },
            $('spend-policy-feedback'),
            true,
          );
          await refreshPairedDevicesUi(true);
        });
        row.appendChild(info);
        row.appendChild(revBtn);
        listEl.appendChild(row);
      }
    } catch {
      // ignore passive refresh error
    }
  }

  $('spend-funding-source')?.addEventListener('change', () => syncFundingSourceUi());
  $('btn-hosted-refresh')?.addEventListener('click', () => { void refreshHostedBalanceUi(true); });
  $('btn-hosted-scan')?.addEventListener('click', async () => {
    const fb = $('hosted-balance-feedback');
    if (fb) { fb.style.color = 'var(--color-cyan)'; fb.textContent = 'Scanning finalized Concordium transfers to treasury…'; }
    try {
      const res = await ownerAuthorizedFetch(`${LOBBY_API_BASE}/api/v1/hosted-balance/scan`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }, fb, true);
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      if (fb) {
        fb.style.color = '#86efac';
        fb.textContent = `✓ Deposit scan complete: ${data.scan?.creditedCount ?? 0} credited, ${data.scan?.unmatchedCount ?? 0} unmatched.`;
      }
      await refreshHostedBalanceUi(false);
    } catch (err) {
      if (fb) { fb.style.color = '#fca5a5'; fb.textContent = `Deposit scan failed: ${err instanceof Error ? err.message : String(err)}`; }
    }
  });
  $('btn-hosted-withdraw')?.addEventListener('click', async () => {
    const fb = $('hosted-balance-feedback');
    const amtStr = ($('hosted-withdraw-amount')?.value || '').trim();
    const destAddr = ($('hosted-withdraw-dest')?.value || '').trim();
    if (!amtStr || Number(amtStr) <= 0 || !destAddr) {
      if (fb) { fb.style.color = '#fca5a5'; fb.textContent = 'Enter a positive CCD amount and ensure your pinned return destination is loaded.'; }
      return;
    }
    try {
      const amountAtomic = decimalInputToAtomicString(amtStr, 6);
      // H4: Persist & reuse pending withdrawal idempotencyKey across lost responses & reloads!
      const WDR_INTENT_KEY = 'aos_pending_withdrawal_intent_v1';
      let idempotencyKey = '';
      try {
        const saved = JSON.parse(sessionStorage.getItem(WDR_INTENT_KEY) || 'null');
        if (saved && saved.destAddr === destAddr && saved.amountAtomic === amountAtomic && saved.idempotencyKey) {
          idempotencyKey = saved.idempotencyKey;
        }
      } catch {
        // ignore
      }
      if (!idempotencyKey) {
        idempotencyKey = `wdr_ui_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        try {
          sessionStorage.setItem(WDR_INTENT_KEY, JSON.stringify({ destAddr, amountAtomic, idempotencyKey }));
        } catch {
          // ignore
        }
      }
      const res = await ownerAuthorizedFetch(
        `${LOBBY_API_BASE}/api/v1/hosted-balance/withdraw`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ destinationAddress: destAddr, amountAtomic, idempotencyKey }),
        },
        fb,
        true,
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      try { sessionStorage.removeItem(WDR_INTENT_KEY); } catch {}
      if (fb) {
        fb.style.color = '#86efac';
        const feeDisplay = data.estimatedFeeAtomic ? ` · Live network fee: ${(Number(data.estimatedFeeAtomic) / 1e6).toFixed(6).replace(/\.?0+$/, '')} CCD` : '';
        fb.textContent = `✓ Owner withdrawal ${data.withdrawal?.withdrawalId} (${data.withdrawal?.status}) to pinned origin ${destAddr.slice(0, 12)}…${feeDisplay}`;
      }
      await refreshHostedBalanceUi(false);
    } catch (err) {
      if (fb) { fb.style.color = '#fca5a5'; fb.textContent = `Withdrawal failed: ${err instanceof Error ? err.message : String(err)}`; }
    }
  });

  // ── Durable Website-Only Hosted Agent Task Runner & My Orders (PR D1) ──
  const hostedBlobUrls = [];
  function clearHostedBlobUrls() {
    while (hostedBlobUrls.length > 0) {
      try { URL.revokeObjectURL(hostedBlobUrls.pop()); } catch {}
    }
  }

  function mapTaskStatusBadge(status) {
    const map = {
      queued: { label: 'Queued', color: '#38bdf8' },
      running: { label: 'Payment being verified', color: '#38bdf8' },
      needs_funds: { label: 'Needs funds', color: '#fbbf24' },
      needs_signature: { label: 'Needs signature', color: '#fbbf24' },
      waiting_approval: { label: 'Waiting for your approval', color: '#f59e0b' },
      paused: { label: 'Paused', color: '#f87171' },
      verifying_payment: { label: 'Payment being verified', color: '#38bdf8' },
      paid_retrieving: { label: 'Paid, retrieving result', color: '#a78bfa' },
      delivered: { label: 'Delivered', color: '#4ade80' },
      stopped: { label: 'Stopped', color: '#94a3b8' },
      failed: { label: 'Needs attention', color: '#f87171' },
    };
    return map[status] || { label: String(status || 'Unknown'), color: '#cbd5e1' };
  }

  function updateHostedAgentReadinessUi() {
    const pill = $('hosted-agent-readiness-pill');
    const detail = $('hosted-readiness-detail');
    if (!pill || !detail) return;
    if (!launcherState.ownerAddress) {
      pill.textContent = 'Needs wallet';
      pill.classList.remove('ok');
      detail.textContent = 'Step 1: Connect your Concordium Owner Wallet first.';
      return;
    }
    if (launcherState.frozen || launcherState.desiredFrozen) {
      pill.textContent = 'Paused';
      pill.classList.remove('ok');
      detail.textContent = 'Agent spending is paused (frozen). Unfreeze Spend Control to allow new purchases; unused Hosted CCD remains withdrawable anytime.';
      return;
    }
    if (!launcherState.activeBudgetId) {
      pill.textContent = 'Needs signature';
      pill.classList.remove('ok');
      detail.textContent = 'Step 2: Choose your funding source, enter your Spend Control limits, and sign your policy to activate autonomous purchasing.';
      return;
    }
    const source = $('spend-funding-source')?.value === 'hosted_balance' ? 'hosted_balance' : 'dedicated_payer';
    if (source === 'hosted_balance') {
      const availAtomic = BigInt(launcherState.hostedBalanceAvailableAtomic || '0');
      if (availAtomic <= 0n) {
        pill.textContent = 'Needs funds';
        pill.classList.remove('ok');
        detail.textContent = 'Policy signed! Add CCD via "Deposit from Connected Wallet" in Step 2 so your agent has hosted balance to spend.';
        return;
      }
      pill.textContent = 'Ready to spend';
      pill.classList.add('ok');
      detail.textContent = `Ready to spend from Hosted Mainnet Balance (${(Number(availAtomic) / 1e6).toFixed(4)} CCD available). Tasks run in the background even if you close this browser.`;
      return;
    }
    if (launcherState.dedicatedWebSignerOnline && launcherState.dedicatedWebSignerAddress) {
      pill.textContent = 'Ready to spend';
      pill.classList.add('ok');
      detail.textContent = `Dedicated self-custody signer (${launcherState.dedicatedWebSignerAddress.slice(0, 12)}…) is online & verified in the isolated signing origin.`;
      return;
    }
    pill.textContent = 'Wallet offline';
    pill.classList.remove('ok');
    detail.textContent = 'Dedicated Payer selected: open & unlock your isolated web signer ("Connect / Reconnect My Agent Wallet") or keep your paired local signer online.';
  }

  async function refreshHostedOrdersUi(interactive = false) {
    const listEl = $('hosted-my-orders-list');
    const fb = $('hosted-task-feedback');
    if (!listEl || !launcherState.ownerAddress) return;
    try {
      const res = await ownerAuthorizedFetch(
        `${LOBBY_API_BASE}/api/v1/hosted-tasks`,
        { method: 'GET' },
        interactive ? fb : null,
        interactive,
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) return;
      const tasks = Array.isArray(data.tasks) ? data.tasks : [];
      clearHostedBlobUrls();
      listEl.textContent = '';
      if (tasks.length === 0) {
        listEl.textContent = 'No autonomous orders yet. Giving your agent a task above creates a persistent order tracked here even if you close this tab.';
        return;
      }
      const fmtCcd = (a) => (a !== undefined && a !== null ? `${(Number(a) / 1e6).toFixed(6).replace(/\.?0+$/, '') || '0'} CCD` : '—');
      for (const t of tasks.slice(0, 15)) {
        const badge = mapTaskStatusBadge(t.status);
        const card = document.createElement('div');
        card.style.cssText = 'padding:10px 12px;border-radius:10px;background:rgba(15,23,42,0.78);border:1px solid rgba(148,163,184,0.22);display:flex;flex-direction:column;gap:6px;';

        const head = document.createElement('div');
        head.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;';
        const title = document.createElement('strong');
        title.style.color = '#f8fafc';
        title.textContent = `${t.serviceName || t.serviceSlug} · ${t.taskId}`;
        const pill = document.createElement('span');
        pill.style.cssText = `font-size:11px;font-weight:700;padding:2px 8px;border-radius:999px;border:1px solid ${badge.color};color:${badge.color};`;
        pill.textContent = badge.label;
        head.appendChild(title);
        head.appendChild(pill);
        card.appendChild(head);

        const meta = document.createElement('div');
        meta.style.color = '#cbd5e1';
        meta.textContent = `${t.statusDetail || ''} · Charge: ${fmtCcd(t.actualChargeAtomic)} · Fee: ${fmtCcd(t.actualFeeAtomic)}${t.orderId ? ` · Order: ${t.orderId}` : ''}`;
        card.appendChild(meta);

        const actions = document.createElement('div');
        actions.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;align-items:center;';

        if (t.status === 'queued' || t.status === 'waiting_approval' || t.status === 'needs_funds') {
          const stopBtn = document.createElement('button');
          stopBtn.type = 'button';
          stopBtn.className = 'launch-btn secondary sm';
          stopBtn.textContent = 'Stop Task';
          stopBtn.addEventListener('click', async () => {
            await ownerAuthorizedFetch(
              `${LOBBY_API_BASE}/api/v1/hosted-tasks/${encodeURIComponent(t.taskId)}/stop`,
              { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
              fb,
              true,
            );
            await refreshHostedOrdersUi(false);
          });
          actions.appendChild(stopBtn);
        }

        if (t.status === 'waiting_approval' && t.orderId) {
          const revBtn = document.createElement('button');
          revBtn.type = 'button';
          revBtn.className = 'launch-btn sm';
          revBtn.textContent = 'Review & Approve Order →';
          revBtn.addEventListener('click', () => { void openOobApprovalModal(t.orderId); });
          actions.appendChild(revBtn);
        }

        if (t.status === 'paid_retrieving') {
          const retryBtn = document.createElement('button');
          retryBtn.type = 'button';
          retryBtn.className = 'launch-btn sm';
          retryBtn.textContent = 'Retry Delivery (No Second Charge)';
          retryBtn.addEventListener('click', async () => {
            await ownerAuthorizedFetch(
              `${LOBBY_API_BASE}/api/v1/hosted-tasks/${encodeURIComponent(t.taskId)}/retry-delivery`,
              { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
              fb,
              true,
            );
            await refreshHostedOrdersUi(false);
          });
          actions.appendChild(retryBtn);

          const hasDeliveredReceipt = Boolean(t.deliverySha256);
          if (t.supportCaseId && (hasDeliveredReceipt || !t.refundEligible)) {
            const viewCaseBtn = document.createElement('button');
            viewCaseBtn.type = 'button';
            viewCaseBtn.className = 'launch-btn secondary sm';
            viewCaseBtn.textContent = `View Case ${t.supportCaseId}`;
            viewCaseBtn.addEventListener('click', () => {
              if (fb) {
                fb.style.color = '#fde68a';
                fb.textContent = hasDeliveredReceipt
                  ? `Support case ${t.supportCaseId} (Order ${t.orderId || t.taskId}) — payment & delivery receipt are recorded; use "Retry Delivery (No Second Charge)" to restore the private file or share this case ID with support.`
                  : `Support case ${t.supportCaseId} (Order ${t.orderId || t.taskId}) — ${t.statusDetail || 'tracked for delivery recovery and support follow-up.'}`;
              }
            });
            actions.appendChild(viewCaseBtn);
          }
          if (!hasDeliveredReceipt && (!t.supportCaseId || t.refundEligible)) {
            const refundBtn = document.createElement('button');
            refundBtn.type = 'button';
            refundBtn.className = 'launch-btn secondary sm';
            refundBtn.textContent = t.supportCaseId && t.refundEligible ? `Resolve Refund (${t.supportCaseId})` : 'Open Refund / Support Case';
            refundBtn.addEventListener('click', async () => {
              const refRes = await ownerAuthorizedFetch(
                `${LOBBY_API_BASE}/api/v1/hosted-tasks/${encodeURIComponent(t.taskId)}/refund`,
                {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ reason: 'Owner requested refund/support resolution for undelivered order' }),
                },
                fb,
                true,
              );
              const refJson = await refRes.json().catch(() => ({}));
              if (fb) {
                if (!refRes.ok) {
                  fb.style.color = '#fca5a5';
                  fb.textContent = refJson?.error || `Refund case request failed (HTTP ${refRes.status}).`;
                } else if (refJson.resolution === 'refunded_internal') {
                  fb.style.color = '#86efac';
                  fb.textContent = `✓ Refund completed (Case ${refJson.caseId || ''}) · Credited ${atomicToHuman(refJson.refundedAtomic || '0', 6)} CCD to your hosted balance.`;
                } else if (refJson.resolution === 'case_opened_external') {
                  fb.style.color = '#fde68a';
                  fb.textContent = `Support case ${refJson.caseId || ''} opened (0 CCD credited yet — external merchant payout assigned for operator follow-up).`;
                } else {
                  fb.style.color = '#fde68a';
                  fb.textContent = `Support case ${refJson.caseId || ''} opened (${atomicToHuman(refJson.refundedAtomic || '0', 6)} CCD credited yet — automatic retries active).`;
                }
              }
              await refreshHostedBalanceUi(false);
              await refreshHostedOrdersUi(false);
            });
            actions.appendChild(refundBtn);
          }
        }

        if (t.status === 'delivered' && !t.hasPrivateArtifact) {
          const warnLine = document.createElement('div');
          warnLine.style.cssText = 'font-size:11.5px;color:#fbbf24;margin-bottom:4px;';
          warnLine.textContent = `Paid, download unavailable${t.supportCaseId ? ` (Case ${t.supportCaseId})` : ''} — click Retry Delivery to restore your private file without paying again.`;
          card.appendChild(warnLine);
          const repairBtn = document.createElement('button');
          repairBtn.type = 'button';
          repairBtn.className = 'launch-btn sm';
          repairBtn.textContent = 'Retry Delivery (No Second Charge)';
          repairBtn.addEventListener('click', async () => {
            await ownerAuthorizedFetch(
              `${LOBBY_API_BASE}/api/v1/hosted-tasks/${encodeURIComponent(t.taskId)}/retry-delivery`,
              { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
              fb,
              true,
            );
            await refreshHostedOrdersUi(false);
          });
          actions.appendChild(repairBtn);
          card.appendChild(actions);
        } else if (t.status === 'delivered' && t.hasPrivateArtifact) {
          const viewBtn = document.createElement('button');
          viewBtn.type = 'button';
          viewBtn.className = 'launch-btn sm';
          viewBtn.textContent = 'Open Private Result';
          const previewWrap = document.createElement('div');
          previewWrap.style.marginTop = '6px';
          viewBtn.addEventListener('click', async () => {
            try {
              // Strictly header-authenticated private retrieval — ZERO query-string tokens!
              const artRes = await ownerAuthorizedFetch(
                `${LOBBY_API_BASE}/api/v1/hosted-tasks/${encodeURIComponent(t.taskId)}/artifact`,
                { method: 'GET' },
                fb,
                true,
              );
              if (artRes.status !== 200) throw new Error(`HTTP ${artRes.status}`);
              const blob = await artRes.blob();
              const objUrl = URL.createObjectURL(blob);
              hostedBlobUrls.push(objUrl);
              previewWrap.textContent = '';
              if (blob.type.startsWith('image/')) {
                const img = document.createElement('img');
                img.src = objUrl;
                img.alt = `${t.serviceName} private deliverable`;
                img.style.cssText = 'max-width:220px;border-radius:10px;border:1px solid rgba(0,229,212,0.45);display:block;margin-bottom:6px;';
                previewWrap.appendChild(img);
              }
              const dl = document.createElement('a');
              dl.href = objUrl;
              dl.download = `${t.orderId || t.taskId}.${blob.type.includes('png') ? 'png' : 'json'}`;
              dl.className = 'launch-btn secondary sm';
              dl.textContent = 'Download Private File';
              previewWrap.appendChild(dl);
            } catch (err) {
              previewWrap.textContent = '';
              const errMsg = document.createElement('div');
              errMsg.style.cssText = 'font-size:11.5px;color:#fbbf24;margin-bottom:4px;';
              errMsg.textContent = `Paid, download unavailable (${err instanceof Error ? err.message : String(err)}). Click Retry Delivery to recover without paying again.`;
              const retryMissingBtn = document.createElement('button');
              retryMissingBtn.type = 'button';
              retryMissingBtn.className = 'launch-btn sm';
              retryMissingBtn.textContent = 'Retry Delivery (No Second Charge)';
              retryMissingBtn.addEventListener('click', async () => {
                await ownerAuthorizedFetch(
                  `${LOBBY_API_BASE}/api/v1/hosted-tasks/${encodeURIComponent(t.taskId)}/retry-delivery`,
                  { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
                  fb,
                  true,
                );
                await refreshHostedOrdersUi(false);
              });
              previewWrap.appendChild(errMsg);
              previewWrap.appendChild(retryMissingBtn);
            }
          });
          actions.appendChild(viewBtn);
          card.appendChild(actions);
          card.appendChild(previewWrap);
        } else if (actions.childNodes.length > 0) {
          card.appendChild(actions);
        }

        listEl.appendChild(card);
      }
    } catch {
      // ignore passive polling error
    }
  }

  $('btn-hosted-sample-brief')?.addEventListener('click', () => {
    const inp = $('hosted-task-prompt');
    if (inp) {
      inp.value = 'Buy a Nordic geometric shield avatar for my Agent OS shopping agent.';
      inp.focus();
    }
  });

  $('btn-hosted-readiness-check')?.addEventListener('click', async () => {
    const fb = $('hosted-task-feedback');
    if (fb) { fb.style.color = 'var(--color-cyan)'; fb.textContent = 'Running free readiness check (0 CCD — no funds spent)…'; }
    await refreshHostedBalanceUi(false);
    await refreshLiveSpendBudget(false);
    updateHostedAgentReadinessUi();
    await refreshHostedOrdersUi(false);
    if (fb) {
      fb.style.color = '#86efac';
      fb.textContent = `✓ Readiness check complete (0 CCD charged): ${$('hosted-agent-readiness-pill')?.textContent || 'Checked'}.`;
    }
  });

  $('btn-refresh-hosted-orders')?.addEventListener('click', () => {
    void refreshHostedBalanceUi(false);
    void refreshHostedOrdersUi(true);
  });

  // W3: Full Website-Only Dedicated Wallet Autonomous Order Execution (routes strictly from signed fundingSource!)
  // P0-5 FIX: Owner-scoped durable map keyed by intentSig & orderId (survives tab reloads/reopens without overwriting concurrent tasks!)
  const DED_INTENT_MAP_PREFIX = 'aos_dedicated_task_intents_v2:';

  function dedicatedIntentStoreKey() {
    return `${DED_INTENT_MAP_PREFIX}${String(launcherState.ownerAddress || 'anon').trim()}`;
  }

  function readDedicatedIntentMap() {
    try {
      const raw = localStorage.getItem(dedicatedIntentStoreKey());
      const parsed = raw ? JSON.parse(raw) : null;
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  function writeDedicatedIntentMap(mapObj) {
    try {
      localStorage.setItem(dedicatedIntentStoreKey(), JSON.stringify(mapObj));
    } catch {
      // ignore quota/private-mode errors
    }
  }

  function savePendingDedicatedIntent(rec, removeIntentSigOrOrderId = null) {
    const map = readDedicatedIntentMap();
    if (!rec) {
      if (removeIntentSigOrOrderId) {
        delete map[removeIntentSigOrOrderId];
        for (const [k, v] of Object.entries(map)) {
          if (v && (v.orderId === removeIntentSigOrOrderId || v.intentSig === removeIntentSigOrOrderId)) {
            delete map[k];
          }
        }
        writeDedicatedIntentMap(map);
      }
      return;
    }
    const updated = { ...rec, updatedAt: new Date().toISOString() };
    if (updated.intentSig) map[updated.intentSig] = updated;
    if (updated.orderId) map[`order:${updated.orderId}`] = updated;
    writeDedicatedIntentMap(map);
  }

  function readPendingDedicatedIntent(lookupKey = null) {
    const map = readDedicatedIntentMap();
    if (lookupKey) {
      if (map[`order:${lookupKey}`]) return map[`order:${lookupKey}`];
      if (map[lookupKey]) return map[lookupKey];
      for (const v of Object.values(map)) {
        if (v && (v.orderId === lookupKey || v.intentSig === lookupKey)) return v;
      }
      return null;
    }
    const vals = Object.values(map).filter((v) => v && typeof v === 'object');
    vals.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    return vals[0] || null;
  }

  async function executeWebsiteDedicatedAutonomousTask({ cfg, serviceSlug, promptVal, fb, resumeOrderId = null }) {
    const pol = launcherState.activeSignedPolicy;
    if (!pol || (pol.fundingSource ?? 'dedicated_payer') !== 'dedicated_payer') {
      throw new Error('Active signed Spend Control policy is not bound to dedicated_payer.');
    }

    const intentSig = `${launcherState.activeBudgetId}|${serviceSlug}|${promptVal}`;
    let pendingRec =
      (resumeOrderId ? readPendingDedicatedIntent(resumeOrderId) : null) ||
      readPendingDedicatedIntent(intentSig);
    if (!pendingRec) {
      pendingRec = {
        intentSig,
        intentId: `dedtask_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        serviceSlug,
        promptVal,
        agentName: cfg.agentName,
        orderId: resumeOrderId || null,
        stage: 'init',
        txHash: null,
        nonce: null,
        broadcastConfirmed: false,
        paymentId: null,
        expectedContentType: '',
      };
      savePendingDedicatedIntent(pendingRec);
    }
    const intentId = pendingRec.intentId;
    const network = pol.network === 'ccd:testnet' ? 'ccd:testnet' : 'ccd:mainnet';
    const payerAddress = pol.payerAddress;
    const polExpSec = pol.expiresAt ? Math.floor(Date.parse(pol.expiresAt) / 1000) : Math.floor(Date.now() / 1000) + 3600;

    // P0-5 FIX: Inspect authoritative order state FIRST BEFORE running new-payment fee checks or requiring wallet popup!
    // That way free retrieval of an already-paid order is NEVER blocked by a post-payment fee spike or closed wallet!
    let order = null;
    if (pendingRec.orderId) {
      const ordRes = await ownerAuthorizedFetch(
        `${LOBBY_API_BASE}/api/v1/spend-control/orders/${encodeURIComponent(pendingRec.orderId)}`,
        { method: 'GET' },
        fb,
        true,
      );
      const ordData = await ordRes.json().catch(() => ({}));
      if (ordRes.ok && ordData?.ok && ordData?.order) {
        order = ordData.order;
      }
    }

    if (order?.status === 'delivered') {
      const listEl = $('hosted-my-orders-list');
      const card = document.createElement('div');
      card.style.cssText = 'padding:10px 12px;border-radius:10px;background:rgba(15,23,42,0.85);border:1px solid rgba(74,222,128,0.45);display:flex;flex-direction:column;gap:6px;margin-bottom:8px;';
      const hdr = document.createElement('strong');
      hdr.textContent = `✓ Dedicated Order ${order.orderId} — Private Deliverable Restored`;
      card.appendChild(hdr);
      const dlWrap = document.createElement('div');
      card.appendChild(dlWrap);
      // P0 FIX (PR D7): Confirm private download retrieval BEFORE clearing the pending recovery intent!
      // If retrieval fails (e.g. HTTP 404), keep the pending intent intact and surface "Paid, download unavailable"!
      try {
        await downloadAndPreviewOrderArtifact(order.orderId, order.delivery?.contentType, fb, dlWrap, order.delivery?.artifactSha256);
      } catch (dlErr) {
        if (fb) {
          fb.style.color = '#fbbf24';
          fb.textContent = `Paid, download unavailable for Order ${order.orderId} (${dlErr?.message || 'artifact unavailable'}). Click Retry to re-attempt retrieval without paying again, or contact support with Order ID ${order.orderId}.`;
        }
        throw new Error(`PAID_DOWNLOAD_UNAVAILABLE: Paid, download unavailable for Order ${order.orderId} (${dlErr?.message || 'artifact unavailable'}).`);
      }
      savePendingDedicatedIntent(null, order.orderId);
      savePendingDedicatedIntent(null, intentSig);
      if (listEl) listEl.prepend(card);
      if (fb) {
        fb.style.color = '#86efac';
        fb.textContent = `✓ Dedicated Order ${order.orderId} already delivered — private download restored (SHA-256 ${String(order.delivery?.artifactSha256 || '').slice(0, 12)}…).`;
      }
      await refreshLiveSpendBudget(false);
      return;
    }

    if (order && (order.status === 'denied' || order.status === 'expired' || order.status === 'failed_before_submit' || order.status === 'failed_onchain')) {
      savePendingDedicatedIntent(null, order.orderId);
      savePendingDedicatedIntent(null, intentSig);
      throw new Error(order.decisionReason || `Order ${order.orderId} ended in terminal status "${order.status}".`);
    }

    // P0-5 FIX: Read `order.submissionAttempt.txHash` (NOT non-existent `order.submission?.txHash`!)
    let finalTxHash = order?.settlement?.txHash || order?.submissionAttempt?.txHash || pendingRec.txHash || '';
    let actualFeeAtomic = order?.settlement?.actualBuyerFeeAtomic || '0';
    let alreadyFinalizedOnChain = false;

    const alreadySettledLocally =
      order && (order.status === 'paid_delivery_pending' || order.status === 'settled');

    // If an order already has a recorded txHash and is submitted/recovery_pending, probe live chain finality FIRST!
    let preProbeChainStatus = '';
    if (!alreadySettledLocally && order && (order.status === 'submitted' || order.status === 'recovery_pending') && finalTxHash) {
      const probeRes = await ownerAuthorizedFetch(
        `${LOBBY_API_BASE}/api/v1/spend-control/concordium/tx-status?network=${encodeURIComponent(network)}&txHash=${encodeURIComponent(finalTxHash)}`,
        { method: 'GET' },
        fb,
        false,
      );
      const probeJson = await probeRes.json().catch(() => ({}));
      preProbeChainStatus = String(probeJson?.chainStatus || '').toLowerCase();
      if (probeJson?.status === 'finalized') {
        alreadyFinalizedOnChain = true;
        actualFeeAtomic = probeJson.actualFeeAtomic || actualFeeAtomic;
      } else if (probeJson?.status === 'rejected') {
        await ownerAuthorizedFetch(
          `${LOBBY_API_BASE}/api/v1/spend-control/orders/${encodeURIComponent(order.orderId)}/fail-onchain`,
          { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ txHash: finalTxHash, actualBuyerFeeAtomic: probeJson.actualFeeAtomic || '0', reason: 'Rejected on-chain' }) },
          fb,
          false,
        );
        savePendingDedicatedIntent(null, order.orderId);
        savePendingDedicatedIntent(null, intentSig);
        throw new Error(`Dedicated payment tx ${finalTxHash.slice(0, 12)}… was rejected on-chain.`);
      } else if (
        preProbeChainStatus === 'absent' &&
        order.submissionAttempt?.expiryUnixSec &&
        Number(order.submissionAttempt.expiryUnixSec) <= Math.floor(Date.now() / 1000) - 5
      ) {
        // Transfer is provably expired and absent on-chain -> resolve cleanly without leaving stuck in `submitted` or paying twice!
        const expRes = await ownerAuthorizedFetch(
          `${LOBBY_API_BASE}/api/v1/spend-control/orders/${encodeURIComponent(order.orderId)}/resolve-expired-absent`,
          { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ txHash: finalTxHash }) },
          fb,
          true,
        );
        if (expRes.ok) {
          savePendingDedicatedIntent(null, order.orderId);
          savePendingDedicatedIntent(null, intentSig);
          await refreshLiveSpendBudget(false);
          throw new Error(`Previous transfer ${finalTxHash.slice(0, 12)}… expired provably absent on-chain. Hold released with 0 CCD spent; you may start a fresh order.`);
        }
      }
    }

    const needsSigningOrBroadcast =
      !alreadySettledLocally &&
      !alreadyFinalizedOnChain &&
      preProbeChainStatus !== 'committed' &&
      preProbeChainStatus !== 'received';

    let accState = null;
    if (needsSigningOrBroadcast) {
      if (!isolatedSignerPopup || isolatedSignerPopup.closed || !launcherState.dedicatedWebSignerOnline) {
        setDedicatedSignerUiStatus(
          false,
          'Wallet offline — Dedicated self-custody signing requires your isolated wallet popup to be open and unlocked. Click "Connect / Reconnect My Agent Wallet" (Agent OS will never silently switch custody).',
        );
        throw new Error('WALLET_OFFLINE: Open & unlock your isolated dedicated wallet first.');
      }

      if (fb) { fb.style.color = 'var(--color-cyan)'; fb.textContent = '1/8 Binding verified Spend Control policy grant to isolated wallet…'; }
      await callIsolatedWalletSigner('BIND_SESSION_GRANT', {
        policyDigest: pol.policyDigest,
        maxPerOrderMicroCcd: pol.limits?.maxPerOrderAtomic ?? '0',
        grantExpiresAtSec: polExpSec,
        pairingChallenge: launcherState.isolatedPairingChallenge || undefined,
      });

      if (fb) { fb.style.color = 'var(--color-cyan)'; fb.textContent = `2/8 Reading live Concordium account state & quote for ${serviceSlug}…`; }
      const stateRes = await ownerAuthorizedFetch(
        `${LOBBY_API_BASE}/api/v1/spend-control/concordium/account-state?network=${encodeURIComponent(network)}&address=${encodeURIComponent(payerAddress)}`,
        { method: 'GET' },
        fb,
        false,
      );
      accState = await stateRes.json().catch(() => ({}));
      if (!stateRes.ok || !accState?.ok) {
        throw new Error(accState?.error || `Could not read live Concordium account state for ${payerAddress.slice(0, 12)}….`);
      }

      const maxBuyerFee = BigInt(String(pol.limits?.maxBuyerFeeAtomic || '0'));
      const liveFee = BigInt(String(accState.simpleTransferFeeAtomic || '0'));
      if (liveFee > maxBuyerFee) {
        throw new Error(
          `FEE_EXCEEDS_SIGNED_CEILING: Live Concordium fee (${formatAtomicToDecimalString(liveFee, 6)} CCD) exceeds your signed Max Buyer Fee (${formatAtomicToDecimalString(maxBuyerFee, 6)} CCD). Stopped before signing.`,
        );
      }
      if (!actualFeeAtomic || actualFeeAtomic === '0') {
        actualFeeAtomic = String(accState.simpleTransferFeeAtomic || '0');
      }
    }

    if (!order) {
      const probeRes = await fetch(`${LOBBY_API_BASE}/x402/services/${encodeURIComponent(serviceSlug)}/invoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ prompt: promptVal, agentName: cfg.agentName }),
      });
      const probeData = await probeRes.json().catch(() => ({}));
      const parsedQuote = parseQuotedX402RailBrowser(probeData, network, 'CCD', 6);
      if (!parsedQuote) {
        throw new Error(`Service "${serviceSlug}" did not return a live ${network} CCD x402 quote.`);
      }
      pendingRec.paymentId = parsedQuote.paymentId || null;
      pendingRec.expectedContentType = parsedQuote.expectedContentType || '';

      if (fb) { fb.style.color = 'var(--color-cyan)'; fb.textContent = '3/8 Reserving order centrally with Spend Control Authority…'; }
      const reqDigest = await sha256Hex(JSON.stringify({ serviceSlug, prompt: promptVal, agentName: cfg.agentName }));
      const resvRes = await ownerAuthorizedFetch(
        `${LOBBY_API_BASE}/api/v1/spend-control/orders/reserve`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            budgetId: launcherState.activeBudgetId,
            idempotencyKey: `ded:${intentId}`,
            intentId,
            fundingSource: 'dedicated_payer',
            requestDigest: reqDigest,
            buyerAgentDid: cfg.agentDid,
            connectorId: 'website-isolated-dedicated-signer',
            quote: {
              serviceSlug,
              sellerDid: parsedQuote.sellerDid,
              sellerOrigin: LOBBY_API_BASE,
              network,
              assetId: 'CCD',
              feeAssetId: 'CCD',
              purchaseAtomic: parsedQuote.amountAtomic,
              buyerFeeAtomic: String(accState.simpleTransferFeeAtomic),
              payeeAddress: parsedQuote.payTo,
              operation: 'x402-pay',
              quoteExpiresAt: parsedQuote.quoteExpiresAt,
            },
            payerAvailableAssetAtomic: String(accState.spendableAtDisposalAtomic),
            payerAvailableFeeAtomic: String(accState.spendableAtDisposalAtomic),
          }),
        },
        fb,
        true,
      );
      const resvData = await resvRes.json().catch(() => ({}));
      if (!resvRes.ok || !resvData?.ok || !resvData?.order) {
        throw new Error(resvData?.reason || resvData?.error || `Spend Control refused order (HTTP ${resvRes.status}).`);
      }
      order = resvData.order;
      pendingRec.orderId = order.orderId;
      pendingRec.stage = 'reserved';
      savePendingDedicatedIntent(pendingRec);
    }

    if (order.status === 'approval_pending') {
      if (fb) {
        fb.style.color = '#fde68a';
        fb.textContent = `Order ${order.orderId} requires your explicit approval — opening Out-of-Band Approval modal…`;
      }
      await openOobApprovalModal(order.orderId);
      return;
    }

    if (order.status === 'denied' || order.status === 'expired' || order.status === 'failed_before_submit' || order.status === 'failed_onchain') {
      savePendingDedicatedIntent(null, order.orderId);
      savePendingDedicatedIntent(null, intentSig);
      throw new Error(order.decisionReason || `Order ${order.orderId} ended in terminal status "${order.status}".`);
    }

    // P0-5 FIX: Resume cleanly across `reserved`, `authorized`, `submitted`, AND `recovery_pending`
    // (recovering from lost `/submit` OR lost `/txhash` responses without EVER signing a second transfer!)
    if (needsSigningOrBroadcast && (order.status === 'reserved' || order.status === 'authorized' || order.status === 'submitted' || order.status === 'recovery_pending')) {
      const recordedNonce = order.submissionAttempt?.nonce || pendingRec.nonce || '';
      const recordedServerTxHash = order.submissionAttempt?.txHash || '';
      if (order.status === 'submitted' && !recordedServerTxHash && recordedNonce && accState?.nextNonce) {
        if (BigInt(String(accState.nextNonce)) > BigInt(recordedNonce)) {
          throw new Error(
            `UNCERTAIN_NONCE_CONSUMED: Order ${order.orderId} recorded nonce ${recordedNonce}, but on-chain nextNonce is now ${accState.nextNonce}. Refusing to sign a second transfer; reconcile on-chain first.`,
          );
        }
      }

      const targetNonce = recordedNonce || String(accState.nextNonce);
      if (fb) { fb.style.color = 'var(--color-cyan)'; fb.textContent = `4/8 Obtaining deterministic Ed25519 signature from isolated wallet (${order.orderId})…`; }
      const signed = await callIsolatedWalletSigner('SIGN_AUTHORIZED_ORDER', {
        orderId: order.orderId,
        network,
        payerAddress,
        destination: order.quote.payeeAddress,
        amountMicroCcd: order.quote.purchaseAtomic,
        nonce: targetNonce,
        policyDigest: pol.policyDigest,
        pairingChallenge: launcherState.isolatedPairingChallenge || undefined,
      });

      // Fail-closed duplicate-payment guard: NEVER broadcast a different txHash than the one recorded centrally!
      if (recordedServerTxHash && signed.txHash.toLowerCase() !== recordedServerTxHash.toLowerCase()) {
        finalTxHash = recordedServerTxHash;
      } else {
        finalTxHash = signed.txHash;
        pendingRec.txHash = signed.txHash;
        pendingRec.nonce = signed.nonce;
        pendingRec.stage = 'signed';
        savePendingDedicatedIntent(pendingRec);

        // W3 + P0-5: Require BOTH idempotent `/submit` AND idempotent `/txhash` HTTP 200 acknowledgments BEFORE broadcasting!
        if (fb) { fb.style.color = 'var(--color-cyan)'; fb.textContent = `5/8 Recording submission & deterministic txHash ${signed.txHash.slice(0, 12)}… BEFORE broadcast…`; }
        const attemptId = order.submissionAttempt?.attemptId || `ded_${order.orderId}`;
        const subRes = await ownerAuthorizedFetch(
          `${LOBBY_API_BASE}/api/v1/spend-control/orders/${encodeURIComponent(order.orderId)}/submit`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ attempt: { attemptId, nonce: signed.nonce, txHash: signed.txHash, expiryUnixSec: signed.expiryUnixSec } }),
          },
          fb,
          true,
        );
        const subJson = await subRes.json().catch(() => ({}));
        if (!subRes.ok || !subJson?.ok) {
          throw new Error(subJson?.error || `Spend Control refused submission before broadcast (HTTP ${subRes.status}).`);
        }
        order = subJson.order || order;
        pendingRec.stage = 'submitted';
        savePendingDedicatedIntent(pendingRec);

        const txRes = await ownerAuthorizedFetch(
          `${LOBBY_API_BASE}/api/v1/spend-control/orders/${encodeURIComponent(order.orderId)}/txhash`,
          { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ txHash: signed.txHash, nonce: signed.nonce, expiryUnixSec: signed.expiryUnixSec }) },
          fb,
          true,
        );
        const txJson = await txRes.json().catch(() => ({}));
        if (!txRes.ok || !txJson?.ok) {
          throw new Error(txJson?.error || `Failed to persist deterministic txHash before broadcast (HTTP ${txRes.status}).`);
        }
        order = txJson.order || order;
        pendingRec.stage = 'txhash_recorded';
        savePendingDedicatedIntent(pendingRec);

        // BEFORE any first broadcast: verify live quote validity, live policy authorization, and transfer expiry!
        const nowMsBroadcast = Date.now();
        const nowSec = Math.floor(nowMsBroadcast / 1000);
        if (!pendingRec.broadcastConfirmed && order.quote?.quoteExpiresAt && Date.parse(order.quote.quoteExpiresAt) <= nowMsBroadcast) {
          throw new Error(
            `QUOTE_EXPIRED_BEFORE_BROADCAST: Merchant quote for order ${order.orderId} expired before broadcast. Refusing to send transfer; reconcile chain status or start a new order after transfer expiry.`,
          );
        }
        if (!pendingRec.broadcastConfirmed && pol.expiresAt && Date.parse(pol.expiresAt) <= nowMsBroadcast) {
          throw new Error(
            `POLICY_EXPIRED_BEFORE_BROADCAST: Spend Control policy expired before broadcast. Refusing to send transfer.`,
          );
        }
        if (Number(signed.expiryUnixSec || 0) <= nowSec + 5) {
          let resolvedTerminal = false;
          if (preProbeChainStatus === 'absent') {
            const expRes = await ownerAuthorizedFetch(
              `${LOBBY_API_BASE}/api/v1/spend-control/orders/${encodeURIComponent(order.orderId)}/resolve-expired-absent`,
              { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ txHash: signed.txHash }) },
              fb,
              true,
            ).catch(() => null);
            const expJson = expRes ? await expRes.json().catch(() => ({})) : {};
            // P1 FIX (PR D7): Clear local intent ONLY after a confirmed terminal server response!
            // On HTTP 409 (`TRANSFER_NOT_YET_EXPIRED`), conflict, or timeout, retain orderId & txHash for reconciliation!
            if (expRes && expRes.ok && expJson?.order?.status === 'expired') {
              resolvedTerminal = true;
              savePendingDedicatedIntent(null, order.orderId);
              savePendingDedicatedIntent(null, intentSig);
            }
          }
          throw new Error(
            resolvedTerminal
              ? `Signed transfer ${signed.txHash.slice(0, 12)}… expired provably absent on-chain and hold was released. You may start a fresh order.`
              : `Signed transfer ${signed.txHash.slice(0, 12)}… is near/past expiry and could not yet be resolved as expired-absent; keeping Order ${order.orderId} saved to reconcile chain status safely.`,
          );
        }

        if (!pendingRec.broadcastConfirmed) {
          const bRes = await ownerAuthorizedFetch(
            `${LOBBY_API_BASE}/api/v1/spend-control/concordium/broadcast`,
            {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                network,
                sender: payerAddress,
                destination: order.quote.payeeAddress,
                amountMicroCcd: order.quote.purchaseAtomic,
                nonce: signed.nonce,
                expiryUnixSec: signed.expiryUnixSec,
                expectedTxHash: signed.txHash,
                signature: signed.signature,
              }),
            },
            fb,
            false,
          );
          const bJson = await bRes.json().catch(() => ({}));
          if (!bRes.ok || !bJson?.ok) {
            const bErr = String(bJson?.error || `Concordium broadcast failed (HTTP ${bRes.status}).`);
            // If an earlier attempt already reached Concordium mempool/chain, proceed cleanly to finality polling!
            const checkRes = await ownerAuthorizedFetch(
              `${LOBBY_API_BASE}/api/v1/spend-control/concordium/tx-status?network=${encodeURIComponent(network)}&txHash=${encodeURIComponent(signed.txHash)}`,
              { method: 'GET' },
              fb,
              false,
            ).catch(() => null);
            const checkJson = checkRes ? await checkRes.json().catch(() => ({})) : {};
            const cs = String(checkJson?.chainStatus || '').toLowerCase();
            if (checkJson?.status === 'finalized' || cs === 'committed' || cs === 'received' || /already|duplicate/i.test(bErr)) {
              pendingRec.broadcastConfirmed = true;
              pendingRec.stage = 'broadcasted';
              savePendingDedicatedIntent(pendingRec);
            } else {
              throw new Error(bErr);
            }
          } else {
            finalTxHash = bJson.txHash || signed.txHash;
            pendingRec.txHash = finalTxHash;
            pendingRec.broadcastConfirmed = true;
            pendingRec.stage = 'broadcasted';
            savePendingDedicatedIntent(pendingRec);
          }
        }
      }
    }

    if (order.status !== 'paid_delivery_pending' && order.status !== 'settled' && order.status !== 'delivered') {
      if (!finalTxHash) throw new Error('Missing submitted transaction hash for finality reconciliation.');
      if (!alreadyFinalizedOnChain) {
        if (fb) { fb.style.color = 'var(--color-cyan)'; fb.textContent = `6/8 Awaiting finalized Concordium confirmation for tx ${finalTxHash.slice(0, 12)}……`; }
        let finality = null;
        const deadline = Date.now() + 90_000;
        while (Date.now() < deadline) {
          const fRes = await ownerAuthorizedFetch(
            `${LOBBY_API_BASE}/api/v1/spend-control/concordium/tx-status?network=${encodeURIComponent(network)}&txHash=${encodeURIComponent(finalTxHash)}`,
            { method: 'GET' },
            fb,
            false,
          );
          const fJson = await fRes.json().catch(() => ({}));
          if (fJson?.status === 'finalized') { finality = fJson; break; }
          if (fJson?.status === 'rejected') {
            await ownerAuthorizedFetch(
              `${LOBBY_API_BASE}/api/v1/spend-control/orders/${encodeURIComponent(order.orderId)}/fail-onchain`,
              { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ txHash: finalTxHash, actualBuyerFeeAtomic: fJson.actualFeeAtomic || '0', reason: 'Rejected on-chain' }) },
              fb,
              false,
            );
            savePendingDedicatedIntent(null, order.orderId);
            savePendingDedicatedIntent(null, intentSig);
            throw new Error(`Dedicated payment tx ${finalTxHash.slice(0, 12)}… was rejected on-chain.`);
          }
          await new Promise((r) => setTimeout(r, 3000));
        }
        if (!finality) throw new Error('Timed out waiting for Concordium transaction finality. Click Give Agent This Task again to resume without re-paying.');
        actualFeeAtomic = finality.actualFeeAtomic || actualFeeAtomic || accState?.simpleTransferFeeAtomic || '0';
      }
      pendingRec.stage = 'finalized';
      savePendingDedicatedIntent(pendingRec);

      if (fb) { fb.style.color = 'var(--color-cyan)'; fb.textContent = '7/8 Payment finalized on-chain — settling order & calling merchant…'; }
      const setRes = await ownerAuthorizedFetch(
        `${LOBBY_API_BASE}/api/v1/spend-control/orders/${encodeURIComponent(order.orderId)}/settle`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            kind: 'direct_onchain',
            txHash: finalTxHash,
            verifiedOnChain: true,
            actualPurchaseAtomic: order.quote.purchaseAtomic,
            actualBuyerFeeAtomic: actualFeeAtomic,
            settledAt: new Date().toISOString(),
          }),
        },
        fb,
        true,
      );
      const setJson = await setRes.json().catch(() => ({}));
      if (!setRes.ok || !setJson?.ok) {
        throw new Error(setJson?.error || `Failed to settle finalized order (HTTP ${setRes.status}).`);
      }
      order = setJson.order || order;
    }

    // Bug #2 & #3 + P0-1/P0-3 fix: Canonical payment header + private artifact download + full PNG (sig+IHDR+IEND) & SHA-256 verification + 25 MiB `/deliver`!
    const isDeliveryRecovery = order.status === 'paid_delivery_pending' || order.status === 'settled' || pendingRec.stage === 'invoked';
    pendingRec.stage = 'invoked';
    savePendingDedicatedIntent(pendingRec);
    const paymentHdr = encodeX402PaymentHeaderBrowser({
      paymentId: pendingRec.paymentId,
      paymentIdentifier: pendingRec.intentId,
      txEventIndex: 0,
      network,
      asset: 'CCD',
      payTo: order.quote.payeeAddress,
      amountAtomic: order.quote.purchaseAtomic,
      decimals: 6,
      payer: payerAddress,
      txHash: finalTxHash,
      settlementKind: 'direct_onchain',
      orderId: order.orderId,
    });
    const invHeaders = {
      'content-type': 'application/json',
      Accept: 'application/json',
      'x-payment': paymentHdr,
      ...(pendingRec.intentId ? { 'x-payment-identifier': pendingRec.intentId, 'x-idempotency-key': pendingRec.intentId } : {}),
      ...(pendingRec.providerJobId ? { 'x-provider-job-id': pendingRec.providerJobId } : {}),
      ...(isDeliveryRecovery || pendingRec.providerJobId ? { 'x-agent-os-recovery': '1' } : {}),
    };
    const invRes = await ownerAuthorizedFetch(
      `${LOBBY_API_BASE}/x402/services/${encodeURIComponent(serviceSlug)}/invoke`,
      {
        method: 'POST',
        headers: invHeaders,
        body: JSON.stringify({ prompt: promptVal, agentName: cfg.agentName }),
      },
      fb,
      true,
    );
    const invData = await invRes.json().catch(() => ({}));
    const acceptedJobId = String(
      invRes.headers.get('x-provider-job-id') ||
      invData?.providerJobId ||
      invData?.jobId ||
      invData?.job_id ||
      '',
    ).trim();
    const invStatusNorm = typeof invData?.status === 'string' ? invData.status.trim().toLowerCase() : '';
    const isDocumentedPending =
      invRes.status === 202 ||
      ((invStatusNorm === 'delivery_pending' || invStatusNorm === 'paid_delivery_pending') &&
        !invData?.output &&
        !invData?.artifactUrl &&
        !invData?.privateArtifactUrl);
    if (isDocumentedPending) {
      if (acceptedJobId) {
        pendingRec.providerJobId = acceptedJobId;
        savePendingDedicatedIntent(pendingRec);
      }
      if (invData?.reconciliationRequired) {
        const refLabel = order?.orderId || invData?.orderRef || finalTxHash.slice(0, 12);
        throw new Error(
          `Payment finalized (order ${refLabel}), but the provider job${acceptedJobId ? ` (${acceptedJobId})` : ''} requires manual reconciliation — clicking Retry again will not re-create the job. Check verified job status or contact support with order reference ${refLabel}.`,
        );
      }
      throw new Error(
        `Payment finalized (${finalTxHash.slice(0, 12)}…) and merchant accepted async job${acceptedJobId ? ` (${acceptedJobId})` : ''}; delivery still pending. Click Resume / Retry Delivery without paying again.`,
      );
    }
    if (invRes.status !== 200 || !invData?.ok) {
      if (acceptedJobId) {
        pendingRec.providerJobId = acceptedJobId;
        savePendingDedicatedIntent(pendingRec);
      }
      throw new Error(`Payment finalized (${finalTxHash.slice(0, 12)}…), but merchant fulfillment failed: ${invData?.error || `HTTP ${invRes.status}`}. Retry without paying again.`);
    }

    const outObj = invData.output && typeof invData.output === 'object' ? invData.output : {};
    const artUrl = String(outObj.artifactUrl || outObj.delivery?.retrievalPath || '').trim();
    const artTok = String(outObj.privateAccessToken || '').trim();
    const advertisedSha = String(outObj.sha256 || outObj.delivery?.sha256 || '').trim().toLowerCase();
    const expectsImage =
      String(outObj.contentType || pendingRec.expectedContentType || '').toLowerCase().includes('image/png');

    if (fb) { fb.style.color = 'var(--color-cyan)'; fb.textContent = '8/8 Retrieving & verifying private deliverable (Bearer auth + SHA-256 + full PNG check)…'; }
    let artifactBytes;
    let contentType = String(outObj.contentType || 'application/json');
    if (artUrl) {
      const resolvedUrl = artUrl.startsWith('http') ? artUrl : `${LOBBY_API_BASE}${artUrl.startsWith('/') ? '' : '/'}${artUrl}`;
      const artRes = await fetch(resolvedUrl, {
        headers: artTok ? { Authorization: `Bearer ${artTok}` } : {},
      });
      if (artRes.status === 202) {
        throw new Error('Private deliverable is still processing (HTTP 202); order remains paid for free recovery retry.');
      }
      if (artRes.status !== 200) {
        throw new Error(`Private deliverable retrieval failed (HTTP ${artRes.status}); order remains paid for free recovery retry.`);
      }
      artifactBytes = new Uint8Array(await artRes.arrayBuffer());
      if (artifactBytes.length === 0) {
        throw new Error('Retrieved private deliverable is empty (0 bytes); refusing to mark delivered.');
      }
      contentType = artRes.headers.get('content-type') || contentType;
      if (advertisedSha && /^[0-9a-f]{64}$/.test(advertisedSha)) {
        const computedSha = await sha256HexBytes(artifactBytes);
        if (computedSha !== advertisedSha) {
          throw new Error(`Private deliverable SHA-256 mismatch (expected ${advertisedSha.slice(0, 12)}…, got ${computedSha.slice(0, 12)}…).`);
        }
      }
      if (expectsImage || contentType.toLowerCase().includes('image/png')) {
        const pngCheck = validatePngBytesBrowser(artifactBytes);
        if (!contentType.toLowerCase().includes('image/png') || !pngCheck.valid) {
          throw new Error(`Delivered image failed full PNG integrity check (${pngCheck.error || contentType}); refusing to mark delivered.`);
        }
      }
    } else if (expectsImage) {
      throw new Error('Merchant response omitted private PNG artifact URL; refusing to mark image delivered on receipt alone.');
    } else {
      artifactBytes = new TextEncoder().encode(JSON.stringify(outObj, null, 2));
      contentType = 'application/json';
    }

    // Mark authoritative Spend Control order DELIVERED with verified bytes!
    const delRes = await ownerAuthorizedFetch(
      `${LOBBY_API_BASE}/api/v1/spend-control/orders/${encodeURIComponent(order.orderId)}/deliver`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          artifactBase64: bytesToBase64(artifactBytes),
          expectedSha256: advertisedSha || undefined,
          contentType,
          sellerDid: order.quote.sellerDid,
        }),
      },
      fb,
      true,
    );
    const delJson = await delRes.json().catch(() => ({}));
    if (!delRes.ok || !delJson?.ok) {
      throw new Error(delJson?.error || `Failed to record verified delivery (HTTP ${delRes.status}). Order remains paid for free retry.`);
    }

    // Terminal success: clear persisted dedicated intent & render private Blob preview!
    savePendingDedicatedIntent(null, order.orderId);
    savePendingDedicatedIntent(null, intentSig);
    const listEl = $('hosted-my-orders-list');
    if (listEl) {
      const blob = new Blob([artifactBytes], { type: contentType });
      const blobUrl = URL.createObjectURL(blob);
      hostedBlobUrls.push(blobUrl);
      const card = document.createElement('div');
      card.style.cssText = 'padding:10px 12px;border-radius:10px;background:rgba(15,23,42,0.85);border:1px solid rgba(74,222,128,0.45);display:flex;flex-direction:column;gap:6px;margin-bottom:8px;';
      const hdr = document.createElement('strong');
      hdr.style.color = '#86efac';
      hdr.textContent = `✓ Dedicated Self-Custody Order Delivered · ${order.orderId} · Tx ${finalTxHash.slice(0, 14)}…`;
      card.appendChild(hdr);
      if (contentType.toLowerCase().startsWith('image/')) {
        const img = document.createElement('img');
        img.src = blobUrl;
        img.alt = `${serviceSlug} verified private deliverable`;
        img.style.cssText = 'max-width:220px;border-radius:10px;border:1px solid rgba(0,229,212,0.45);';
        card.appendChild(img);
      }
      const dl = document.createElement('a');
      dl.href = blobUrl;
      dl.download = `${order.orderId}.${contentType.toLowerCase().includes('png') ? 'png' : 'json'}`;
      dl.className = 'launch-btn secondary sm';
      dl.textContent = 'Download Verified Private Result';
      card.appendChild(dl);
      listEl.prepend(card);
    }

    if (fb) {
      fb.style.color = '#86efac';
      fb.textContent = `✓ Dedicated Autonomous Purchase Delivered & Verified! Order ${order.orderId} · Finalized Tx ${finalTxHash.slice(0, 14)}… · Fee ${formatAtomicToDecimalString(actualFeeAtomic, 6)} CCD.`;
    }
    await refreshLiveSpendBudget(false);
  }

  $('btn-create-hosted-task')?.addEventListener('click', async () => {
    const fb = $('hosted-task-feedback');
    const btn = $('btn-create-hosted-task');
    const promptVal = ($('hosted-task-prompt')?.value || '').trim();
    const serviceSlug = ($('hosted-task-service')?.value || 'my-avatar-studio').trim();
    const delaySeconds = Number($('hosted-task-delay')?.value || 0);
    if (!launcherState.ownerAddress) {
      if (fb) { fb.style.color = '#fca5a5'; fb.textContent = 'Connect your Concordium Owner Wallet in Step 1 first.'; }
      return;
    }
    if (!launcherState.activeBudgetId) {
      if (fb) { fb.style.color = '#fca5a5'; fb.textContent = 'Sign & save your Spend Control policy in Step 2 before giving your agent a paid task.'; }
      return;
    }
    if (!promptVal) {
      if (fb) { fb.style.color = '#fca5a5'; fb.textContent = 'Enter instructions for your agent before submitting a task.'; }
      return;
    }
    if (btn) btn.disabled = true;
    try {
      const cfg = readConfigFromForm();
      // W3: Route strictly from the signed Spend Control policy's fundingSource! Never silently switch custody!
      const signedSource =
        launcherState.activeSignedPolicy?.fundingSource ||
        ($('spend-funding-source')?.value === 'hosted_balance' ? 'hosted_balance' : 'dedicated_payer');

      if (signedSource === 'dedicated_payer') {
        await executeWebsiteDedicatedAutonomousTask({ cfg, serviceSlug, promptVal, fb });
        return;
      }

      // H4: Persist & reuse pending hosted task intentId across lost responses and reloads!
      const TASK_INTENT_KEY = 'aos_pending_hosted_task_intent_v1';
      const intentSig = `${launcherState.activeBudgetId}|${serviceSlug}|${promptVal}|${delaySeconds}`;
      let intentId = '';
      try {
        const saved = JSON.parse(sessionStorage.getItem(TASK_INTENT_KEY) || 'null');
        if (saved && saved.intentSig === intentSig && saved.intentId) {
          intentId = saved.intentId;
        }
      } catch {
        // ignore
      }
      if (!intentId) {
        intentId = `webtask_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        try { sessionStorage.setItem(TASK_INTENT_KEY, JSON.stringify({ intentSig, intentId })); } catch {}
      }

      const res = await ownerAuthorizedFetch(
        `${LOBBY_API_BASE}/api/v1/hosted-tasks`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            budgetId: launcherState.activeBudgetId,
            agentDid: cfg.agentDid,
            serviceSlug,
            prompt: promptVal,
            agentName: cfg.agentName,
            intentId,
            delaySeconds,
          }),
        },
        fb,
        true,
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok || !data?.task) throw new Error(data?.error || `HTTP ${res.status}`);
      try { sessionStorage.removeItem(TASK_INTENT_KEY); } catch {}
      if (fb) {
        fb.style.color = '#86efac';
        fb.textContent = delaySeconds > 0
          ? `✓ Task ${data.task.taskId} scheduled (${delaySeconds}s delay). You may close this browser — reopen My Orders to see your delivered result!`
          : `✓ Task ${data.task.taskId} submitted to the hosted autonomous runner (${data.task.status}). Tracking live below…`;
      }
      await refreshHostedOrdersUi(false);
      // Poll briefly to show instant state updates while tab remains open
      setTimeout(() => { void refreshHostedOrdersUi(false); void refreshHostedBalanceUi(false); }, 3000);
      setTimeout(() => { void refreshHostedOrdersUi(false); void refreshHostedBalanceUi(false); }, 8000);
    } catch (err) {
      if (fb) { fb.style.color = '#fca5a5'; fb.textContent = `Could not start task: ${err instanceof Error ? err.message : String(err)}`; }
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  $('btn-generate-pairing-code')?.addEventListener('click', async () => {
    const out = $('pairing-code-output');
    const fb = $('spend-policy-feedback');
    if (!launcherState.activeBudgetId) {
      if (fb) { fb.style.color = '#fca5a5'; fb.textContent = 'Sign & save your Spend Control policy first before generating a pairing code.'; }
      return;
    }
    try {
      const res = await ownerAuthorizedFetch(
        `${LOBBY_API_BASE}/api/v1/spend-control/pair/create`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ budgetId: launcherState.activeBudgetId }) },
        fb,
        true,
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok || !data.code) throw new Error(data?.error || `HTTP ${res.status}`);
      if (out) {
        out.hidden = false;
        out.textContent = `Single-Use 5-Min Pairing Code: ${data.code} (expires ${data.expiresAt}) — Run \`agent-os pay pair\` in your terminal and paste this code at the private prompt (never pass as a CLI flag).`;
      }
    } catch (err) {
      if (fb) { fb.style.color = '#fca5a5'; fb.textContent = `Could not generate pairing code: ${err instanceof Error ? err.message : String(err)}`; }
    }
  });
  $('btn-refresh-paired-devices')?.addEventListener('click', () => { void refreshPairedDevicesUi(true); });

  async function refreshLiveSpendBudget(interactive = true) {
    if (launcherState.spendDetached && !interactive) return;
    const revision = spendRevision;
    const fb = $('spend-policy-feedback');
    const budgetId = launcherState.activeBudgetId || '';
    try {
      if (!budgetId) {
        if (!launcherState.ownerAddress) {
          if (fb && interactive) fb.textContent = 'Connect your Concordium Owner Wallet and sign a Spend Control policy to inspect live authoritative allowance and orders.';
          return;
        }
        const listRes = await ownerAuthorizedFetch(
          `${LOBBY_API_BASE}/api/v1/spend-control/budgets`,
          { method: 'GET' },
          interactive ? fb : null,
          interactive,
        );
        const listData = await listRes.json().catch(() => ({}));
        if (revision !== spendRevision) return;
        if (!listRes.ok || !listData?.ok) {
          if (interactive && fb) {
            fb.style.color = '#fca5a5';
            fb.textContent = listData?.error || `Could not query Spend Control budgets (HTTP ${listRes.status})`;
          }
          return;
        }
        const budgetsList = Array.isArray(listData.budgets) ? listData.budgets : [];
        const cfgNow = readConfigFromForm();
        const desiredPayer = ($('spend-dedicated-payer')?.value || '').trim();
        // Match active budget explicitly by (agentDid, payerAddress) instead of blindly picking budgets[0]!
        const matched =
          budgetsList.find(
            (b) =>
              b?.budget?.policy?.agentDid === cfgNow.agentDid &&
              (!desiredPayer || b?.budget?.policy?.payerAddress === desiredPayer),
          );
        if (!matched) {
          if (interactive && fb) {
            fb.style.color = 'var(--color-text-muted)';
            fb.textContent = budgetsList.length > 1
              ? `Found ${budgetsList.length} budgets for your wallet — select the matching Agent ID and Dedicated Payer address, or sign a fresh Spend Control policy.`
              : 'No signed Spend Control budget yet (Browse Only active). Configure your limits above and click "Sign & Save Spend Control Policy".';
          }
          return;
        }
        applySpendBudgetSummaryUi(matched);
        return;
      }

      const res = await ownerAuthorizedFetch(
        `${LOBBY_API_BASE}/api/v1/spend-control/budgets/${encodeURIComponent(budgetId)}`,
        { method: 'GET' },
        interactive ? fb : null,
        interactive,
      );
      const data = await res.json().catch(() => ({}));
      if (revision !== spendRevision) return;
      if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      applySpendBudgetSummaryUi(data);
    } catch (err) {
      if (interactive && fb) {
        fb.style.color = '#fca5a5';
        fb.textContent = `Could not refresh Spend Control budget: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  }

  $('btn-refresh-spend-budget')?.addEventListener('click', () => { void refreshLiveSpendBudget(true); });

  $('btn-sign-spend-policy')?.addEventListener('click', async () => {
    const fb = $('spend-policy-feedback');
    const cfg = readConfigFromForm();
    const approvalMode = $('spend-approval-mode')?.value || 'browse_only';
    const fundingSource = $('spend-funding-source')?.value === 'hosted_balance' ? 'hosted_balance' : 'dedicated_payer';
    const payerAddr =
      fundingSource === 'hosted_balance'
        ? launcherState.verifiedHostedTreasuryAddress
        : ($('spend-dedicated-payer')?.value || '').trim();
    const railParts = String($('spend-asset-rail')?.value || 'ccd:mainnet|CCD|6').split('|');
    const network = railParts[0] || 'ccd:mainnet';
    const assetId = railParts[1] || 'CCD';
    const decimals = Number(railParts[2] || 6);
    const assetSymbol = assetId.replace(/^PLT:/i, '');

    if (!launcherState.ownerAddress) {
      if (fb) { fb.style.color = '#fca5a5'; fb.textContent = 'Connect your Concordium Owner Wallet in Step 1 first.'; }
      return;
    }
    if (approvalMode !== 'browse_only' && !payerAddr) {
      if (fb) {
        fb.style.color = '#fca5a5';
        fb.textContent =
          fundingSource === 'hosted_balance'
            ? 'Hosted Mainnet Balance treasury is not verified on this host yet. Refresh Hosted Balance status or switch to Dedicated Mainnet Payer.'
            : 'Enter a separate Dedicated Concordium Agent Payer Address (distinct from your main owner wallet) to enable spending.';
      }
      return;
    }
    if (payerAddr && payerAddr === launcherState.ownerAddress) {
      if (fb) { fb.style.color = '#fca5a5'; fb.textContent = 'PAYER_IS_OWNER_ACCOUNT: Your main personal Concordium wallet cannot be used as the dedicated autonomous payer. Use a separate low-balance account.'; }
      return;
    }

    const budgetId = launcherState.activeBudgetId || `bdg_${sanitizeAgentSlug(cfg.agentSlug)}_${launcherState.ownerAddress.slice(0, 8).toLowerCase()}`;
    const nextVersion = Number(launcherState.activePolicyVersion || 0) + 1;
    const rawTotalVal = ($('cap-total')?.value || '').trim();
    const totalUnlimitedChecked = Boolean($('cap-total-unlimited')?.checked);
    const rawOrdersVal = ($('cap-max-orders')?.value || '').trim();
    const ordersUnlimitedChecked = Boolean($('cap-orders-unlimited')?.checked);
    const sellerScopeMode = $('spend-seller-scope')?.value || 'allowlist';
    const serviceScopeMode = $('spend-service-scope')?.value || 'allowlist';
    const allowedServices = ($('allowed-services')?.value || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const resolvedExpiry = validateAndResolvePolicyExpiry(Date.now());
    if (!resolvedExpiry.ok) {
      if (fb) {
        fb.style.color = '#fca5a5';
        fb.textContent = resolvedExpiry.error;
      }
      return;
    }

    // Blocker #3: Require explicit owner choices for optional limits, seller scope, AND service scope!
    if (approvalMode !== 'browse_only') {
      if (totalUnlimitedChecked && rawTotalVal !== '') {
        if (fb) { fb.style.color = '#fca5a5'; fb.textContent = 'Conflicting Lifetime Total choice: clear the numeric value OR uncheck Unlimited.'; }
        return;
      }
      if (!totalUnlimitedChecked && rawTotalVal === '') {
        if (fb) { fb.style.color = '#fca5a5'; fb.textContent = 'Enter a Max Lifetime Total OR explicitly check Unlimited before signing Spend Control.'; }
        return;
      }
      if (ordersUnlimitedChecked && rawOrdersVal !== '') {
        if (fb) { fb.style.color = '#fca5a5'; fb.textContent = 'Conflicting Max Orders choice: clear the numeric count OR uncheck Unlimited.'; }
        return;
      }
      if (!ordersUnlimitedChecked && rawOrdersVal === '') {
        if (fb) { fb.style.color = '#fca5a5'; fb.textContent = 'Enter a Max Orders Count OR explicitly check Unlimited before signing Spend Control.'; }
        return;
      }
      if (sellerScopeMode === 'allowlist' && cfg.allowedSellers.length === 0) {
        if (fb) {
          fb.style.color = '#fca5a5';
          fb.textContent = 'SELLER_ALLOWLIST_EMPTY: An empty allowlist grants zero paid scope. Add at least one trusted store/seller OR explicitly switch Seller Scope Policy to "Any Verified Merchant".';
        }
        return;
      }
      if (serviceScopeMode === 'allowlist' && allowedServices.length === 0) {
        if (fb) {
          fb.style.color = '#fca5a5';
          fb.textContent = 'SERVICE_ALLOWLIST_EMPTY: Specify at least one allowed service slug OR explicitly switch Service Scope Policy to "Any Service From Allowed Sellers".';
        }
        return;
      }
    }

    if (!ordersUnlimitedChecked && rawOrdersVal !== '' && !/^\d+$/.test(rawOrdersVal)) {
      if (fb) {
        fb.style.color = '#fca5a5';
        fb.textContent = `INVALID_ORDER_COUNT: Max Orders Count must be a whole non-negative integer (got "${rawOrdersVal}"). Fractional counts are rejected.`;
      }
      return;
    }

    const totalUnlimited = totalUnlimitedChecked;
    const ordersUnlimited = ordersUnlimitedChecked;
    const parsedOrderCount = !ordersUnlimited && rawOrdersVal !== '' ? Number.parseInt(rawOrdersVal, 10) : 0;
    let maxPerOrderAtomic;
    let maxDailyAtomic;
    let maxBuyerFeeAtomic;
    let autoApproveMaxAtomic;
    let maxTotalCappedAtomic;
    try {
      maxPerOrderAtomic = decimalInputToAtomicString($('cap-per-tx')?.value || '0', decimals);
      maxDailyAtomic = decimalInputToAtomicString($('cap-per-day')?.value || '0', decimals);
      maxBuyerFeeAtomic = decimalInputToAtomicString($('cap-max-fee')?.value || '0', 6);
      autoApproveMaxAtomic = approvalMode === 'auto_within_limits' ? decimalInputToAtomicString($('cap-auto-max')?.value || '0', decimals) : null;
      maxTotalCappedAtomic =
        !totalUnlimited && !(approvalMode === 'browse_only' && rawTotalVal === '')
          ? decimalInputToAtomicString(rawTotalVal || '0', decimals)
          : '0';
    } catch (err) {
      if (fb) {
        fb.style.color = '#fca5a5';
        fb.textContent = err instanceof Error ? err.message : String(err);
      }
      return;
    }
    const nowIso = new Date().toISOString();
    const expiresAt = resolvedExpiry.expiresAt;

    const unsignedPayload = {
      schema: 'agent-os-spend-control-policy/v1',
      policyId: `pol_${budgetId}_v${nextVersion}`,
      budgetId,
      version: nextVersion,
      ownerDid: `did:ccd:${network === 'ccd:testnet' ? 'testnet' : 'mainnet'}:${launcherState.ownerAddress}`,
      ownerAccountAddress: launcherState.ownerAddress,
      agentDid: cfg.agentDid,
      network,
      payerAddress: payerAddr || 'DEDICATED_PAYER_UNSET_BROWSE_ONLY',
      fundingSource,
      bindingNonce: String(launcherState.bindingNonce ?? '0'),
      asset: { assetId, symbol: assetSymbol, decimals },
      feeAsset: { assetId: 'CCD', symbol: 'CCD', decimals: 6 },
      approvalMode,
      limits: {
        maxPerOrderAtomic: approvalMode === 'browse_only' ? '0' : maxPerOrderAtomic,
        maxDailyAtomic: approvalMode === 'browse_only' ? '0' : maxDailyAtomic,
        dailyResetTz: 'UTC',
        maxTotalPolicy:
          approvalMode === 'browse_only' && !totalUnlimited && rawTotalVal === ''
            ? { mode: 'capped', atomic: '0' }
            : totalUnlimited
              ? { mode: 'unlimited' }
              : { mode: 'capped', atomic: maxTotalCappedAtomic },
        maxOrderCountPolicy:
          approvalMode === 'browse_only' && !ordersUnlimited && rawOrdersVal === ''
            ? { mode: 'capped', count: 0 }
            : ordersUnlimited
              ? { mode: 'unlimited' }
              : { mode: 'capped', count: parsedOrderCount },
        maxBuyerFeeAtomic,
        autoApproveMaxAtomic,
        usdLimits: { enabled: false },
      },
      sellerScope:
        sellerScopeMode === 'explicit_any_verified'
          ? { mode: 'explicit_any_verified' }
          : { mode: 'allowlist', allowedSellers: cfg.allowedSellers },
      serviceScope:
        serviceScopeMode === 'explicit_any_for_seller'
          ? { mode: 'explicit_any_for_seller' }
          : { mode: 'allowlist', allowedServices },
      allowedOperations: ['x402-pay'],
      issuedAt: nowIso,
      expiresAt,
    };

    const policyDigest = await sha256Hex(`agent-os-spend-control-policy-v1:${JSON.stringify(canonicalSortValue(unsignedPayload))}`);
    const ccd = getConcordiumProvider();
    if (!ccd || launcherState.isDemoIdentity || typeof ccd.signMessage !== 'function') {
      if (fb) {
        fb.style.color = '#fca5a5';
        fb.textContent = 'CONCORDIUM_WALLET_REQUIRED: Demo preview identities cannot sign a live Spend Control policy. Connect your real Concordium Owner Wallet in Step 1.';
      }
      return;
    }

    let signature = '';
    const expiresDateObj = new Date(expiresAt);
    const localTz = (() => {
      try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local'; } catch { return 'Local'; }
    })();
    const expiresDisplayLocal = expiresDateObj.toLocaleString();
    const expiresDisplayUtc = `${expiresAt.slice(0, 16).replace('T', ' ')} UTC`;
    if (fb) {
      fb.style.color = 'var(--color-cyan)';
      fb.textContent = `Approve Spend Control Policy v${nextVersion} (expires ${expiresDisplayLocal} ${localTz} · ${expiresDisplayUtc}) in your Concordium Wallet…`;
    }
    try {
      // Exact canonical message verified by `buildSpendControlPolicySigningMessage()` (`expiresAt` is cryptographically committed in `policyDigest`!).
      const rawSig = await ccd.signMessage(
        launcherState.ownerAddress,
        `Agent OS Spend Control Policy v${nextVersion}\nBudget: ${budgetId}\nDigest: ${policyDigest}`,
      );
      signature = typeof rawSig === 'string' ? rawSig : JSON.stringify(rawSig);
    } catch (err) {
      if (fb) { fb.style.color = '#fca5a5'; fb.textContent = `Spend Control signing cancelled: ${err instanceof Error ? err.message : String(err)}`; }
      return;
    }

    const signedPolicy = {
      ...unsignedPayload,
      policyDigest,
      ownerSignature: {
        scheme: 'concordium-ed25519',
        signerRef: launcherState.ownerAddress,
        signature,
        signedAt: nowIso,
      },
    };

    try {
      const res = await ownerAuthorizedFetch(
        `${LOBBY_API_BASE}/api/v1/spend-control/policies`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(signedPolicy),
        },
        fb,
        true,
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      if (cfg.agentDid !== launcherState.agentDid || cfg.agentName !== readConfigFromForm().agentName) {
        if (fb) fb.textContent = 'Policy saved for the previous agent. Refresh that agent to inspect its budget.';
        return;
      }
      launcherState.spendDetached = false;
      launcherState.activeBudgetId = budgetId;
      launcherState.activePolicyVersion = nextVersion;
      saveProfileToLocalStorage();
      if ($('spend-policy-status-pill')) {
        $('spend-policy-status-pill').textContent = `✓ Signed v${nextVersion} (${approvalMode})`;
        $('spend-policy-status-pill').classList.add('ok');
      }
      if (fb) {
        fb.style.color = '#86efac';
        fb.textContent = `✓ Spend Control Policy v${nextVersion} signed & active! Budget ID: ${budgetId} · Digest: ${policyDigest.slice(0, 16)}…`;
      }
      await refreshLiveSpendBudget(true);
    } catch (err) {
      if (fb) {
        fb.style.color = '#fca5a5';
        fb.textContent = `Could not register Spend Control policy: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  });

  // Out-of-Band Owner Approval Modal (`/launch/?approve=<orderId>`) — GET only loads details, NEVER approves!
  async function openOobApprovalModal(orderId) {
    const modal = $('oob-approval-modal');
    const details = $('oob-approval-details');
    const statusEl = $('oob-approval-status');
    if (!modal || !orderId) return;
    modal.hidden = false;
    launcherState.activeOobOrderId = orderId;
    if (statusEl) { statusEl.style.color = 'var(--color-cyan)'; statusEl.textContent = `Loading order ${orderId}…`; }
    try {
      const res = await ownerAuthorizedFetch(
        `${LOBBY_API_BASE}/api/v1/spend-control/orders/${encodeURIComponent(orderId)}`,
        { method: 'GET' },
        statusEl,
        true,
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok || !data.order) throw new Error(data?.error || `HTTP ${res.status}`);
      const ord = data.order;
      launcherState.activeOobOrder = ord;
      if (details) {
        details.textContent =
          `Order ID: ${ord.orderId}\nStatus: ${ord.status}\nService: ${ord.quote?.serviceSlug} (${ord.quote?.sellerOrigin})\nPayee: ${ord.quote?.payeeAddress}\nAmount: ${ord.quote?.purchaseAtomic} atomic ${ord.quote?.assetId} · Buyer Fee: ${ord.quote?.buyerFeeAtomic} atomic ${ord.quote?.feeAssetId}\nTerms Digest: ${ord.termsDigest}\nChallenge Expires: ${ord.approvalChallenge?.expiresAt || 'n/a'}`;
      }
      if (statusEl) {
        statusEl.textContent = ord.status === 'approval_pending'
          ? 'Review carefully above and click Approve or Reject with your Concordium Owner Wallet.'
          : `Order is already in status "${ord.status}" (no action needed).`;
      }
      modal.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } catch (err) {
      if (statusEl) { statusEl.style.color = '#fca5a5'; statusEl.textContent = `Could not load order: ${err instanceof Error ? err.message : String(err)}`; }
    }
  }

  async function submitOobApprovalDecision(decision) {
    const ord = launcherState.activeOobOrder;
    const statusEl = $('oob-approval-status');
    if (!ord || !ord.approvalChallenge?.challengeId) return;
    const ccd = getConcordiumProvider();
    if (!ccd || launcherState.isDemoIdentity || !launcherState.ownerAddress || typeof ccd.signMessage !== 'function') {
      if (statusEl) {
        statusEl.style.color = '#fca5a5';
        statusEl.textContent = 'CONCORDIUM_WALLET_REQUIRED: Connect your real Concordium Owner Wallet to sign out-of-band order approvals.';
      }
      return;
    }
    let signature = '';
    const nowIso = new Date().toISOString();
    try {
      const signMsg = [
        `Agent OS Owner ${decision.toUpperCase()}`,
        `Order: ${ord.orderId}`,
        `Challenge: ${ord.approvalChallenge.challengeId}`,
        `Terms: ${ord.termsDigest}`,
        `PolicyVersion: ${ord.approvalChallenge.policyVersion}`,
        `ExpiresAt: ${ord.approvalChallenge.expiresAt}`,
      ].join('\n');
      const rawSig = await ccd.signMessage(launcherState.ownerAddress, signMsg);
      signature = typeof rawSig === 'string' ? rawSig : JSON.stringify(rawSig);
    } catch (err) {
      if (statusEl) { statusEl.style.color = '#fca5a5'; statusEl.textContent = `Signature cancelled: ${err instanceof Error ? err.message : String(err)}`; }
      return;
    }

    try {
      const res = await ownerAuthorizedFetch(
        `${LOBBY_API_BASE}/api/v1/spend-control/orders/${encodeURIComponent(ord.orderId)}/approve`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            decision,
            evidence: {
              challengeId: ord.approvalChallenge.challengeId,
              signerDid: ord.ownerDid,
              scheme: 'concordium-ed25519',
              signature,
              signedAt: nowIso,
              originChannel: 'owner_web_ui',
            },
            // Balance is verified authoritatively on the server against live finalized Concordium state (never spoofed by client!)
          }),
        },
        statusEl,
        true,
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) throw new Error(data?.reason || data?.error || `HTTP ${res.status}`);
      if (statusEl) {
        statusEl.style.color = decision === 'approve' ? '#86efac' : '#fde68a';
        statusEl.textContent = decision === 'approve'
          ? `✓ Approved & reserved! Continuing order ${ord.orderId}…`
          : `✗ Order ${ord.orderId} explicitly rejected — zero funds spent.`;
      }
      await refreshLiveSpendBudget(true);
      // W3/P0-5 recovery: If this approved order belongs to a pending website dedicated task, continue execution immediately!
      const pendingDed = readPendingDedicatedIntent(ord.orderId);
      if (decision === 'approve' && pendingDed && pendingDed.orderId === ord.orderId) {
        try {
          if ($('oob-approval-modal')) $('oob-approval-modal').hidden = true;
          await executeWebsiteDedicatedAutonomousTask({
            cfg: readConfigFromForm(),
            serviceSlug: pendingDed.serviceSlug,
            promptVal: pendingDed.promptVal,
            fb: $('hosted-task-feedback'),
            resumeOrderId: ord.orderId,
          });
        } catch (err) {
          const fbTask = $('hosted-task-feedback');
          if (fbTask) {
            fbTask.style.color = '#fca5a5';
            fbTask.textContent = `Order approved, continuation paused: ${err instanceof Error ? err.message : String(err)}`;
          }
        }
      } else if (decision === 'reject' && pendingDed && pendingDed.orderId === ord.orderId) {
        savePendingDedicatedIntent(null, ord.orderId);
        savePendingDedicatedIntent(null, pendingDed.intentSig);
      }
    } catch (err) {
      if (statusEl) { statusEl.style.color = '#fca5a5'; statusEl.textContent = `Approval submission failed: ${err instanceof Error ? err.message : String(err)}`; }
    }
  }

  $('btn-close-oob-approval')?.addEventListener('click', () => { if ($('oob-approval-modal')) $('oob-approval-modal').hidden = true; });
  $('btn-oob-approve')?.addEventListener('click', () => { void submitOobApprovalDecision('approve'); });
  $('btn-oob-reject')?.addEventListener('click', () => { void submitOobApprovalDecision('reject'); });

  // Install core export/download handlers BEFORE any optional query-driven startup helpers!
  $('btn-download-runner')?.addEventListener('click', () => {
    const cfg = readConfigFromForm();
    const src = generatePersonalAgentRunnerSource(cfg);
    downloadTextFile(`${cfg.agentSlug}-runner.mjs`, src, 'text/javascript;charset=utf-8');
    logLine(`Downloaded zero-npm 1-file runner "${cfg.agentSlug}-runner.mjs" (zero hardcoded API keys — run with: node ${cfg.agentSlug}-runner.mjs).`);
  });

  $('btn-download-blueprint')?.addEventListener('click', () => {
    const cfg = readConfigFromForm();
    const bp = buildLauncherBlueprint(cfg);
    downloadTextFile(`${cfg.agentSlug}.agent-os-launcher.json`, JSON.stringify(bp, null, 2), 'application/json;charset=utf-8');
    logLine(`Downloaded secret-free launcher blueprint "${cfg.agentSlug}.agent-os-launcher.json".`);
  });

  // Handle secret-free return from isolated wallet tab (popup-blocked / mobile resume / expired handoff).
  // Preserves restored safe agent draft while ALWAYS requiring a fresh authorized handoff (never auto-authorizes!).
  try {
    const resumeParams = new URLSearchParams(window.location.search);
    const walletResume = resumeParams.get('walletResume');
    if (walletResume === 'ready' || walletResume === 'expired') {
      resumeParams.delete('walletResume');
      resumeParams.delete('network');
      const cleanQs = resumeParams.toString();
      window.history.replaceState({}, document.title, `${window.location.pathname}${cleanQs ? `?${cleanQs}` : ''}${window.location.hash || ''}`);
      setDedicatedSignerUiStatus(
        false,
        walletResume === 'expired'
          ? 'Your previous wallet pairing request expired. Your agent draft was preserved — click "Connect / Reconnect My Agent Wallet" to start a fresh authorized handoff.'
          : 'Returned from Agent Wallet. Your agent draft was preserved — click "Connect / Reconnect My Agent Wallet" to complete a fresh authorized pairing check.',
      );
    }
  } catch {}

  // Auto-open Out-of-Band Approval modal when visited via `/launch/?approve=<orderId>`
  try {
    const qApprove = new URLSearchParams(window.location.search).get('approve');
    if (qApprove && qApprove.trim()) {
      void openOobApprovalModal(qApprove.trim());
    }
  } catch {}

  // Verify and confirm any signed Marketplace pack passed via `/launch/?pack=<slug>&version=<ver>`
  try {
    void initSelectedMarketplacePackBanner({
      lobbyOrigin: LOBBY_API_BASE,
      destinationLabel: 'Launch Agent',
      onApplyPack: (pack) => {
        const inst = $('agent-instructions');
        if (inst && !inst.value.includes(pack.slug)) {
          const line = `Reference verified Marketplace pack "${pack.title}" (${pack.slug} v${pack.version}): ${pack.description}`.trim();
          inst.value = inst.value.trim() ? `${inst.value.trim()}\n\n${line}` : line;
        }
        logLine(`Prefilled agent instructions from verified Marketplace pack ${pack.slug} v${pack.version} (Spend Control unchanged).`);
      },
    });
  } catch {}
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    initMobileNavToggle();
    initLauncher();
  });
} else {
  initMobileNavToggle();
  initLauncher();
}
