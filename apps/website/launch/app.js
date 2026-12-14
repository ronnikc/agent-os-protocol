// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import {
  buildLauncherBlueprint,
  generatePersonalAgentRunnerSource,
  sanitizeAgentSlug,
} from './runner-template.js?v=4.5.0-ux3';

const $ = (id) => document.getElementById(id);

const launcherState = {
  ownerDid: '',
  ownerAddress: '',
  agentDid: '',
  network: 'mainnet',
  isDemoIdentity: false,
  wallets: [],
  mintProof: null,
  spentTodayUsd: 0,
  pendingApproval: null,
  ephemeralKeyPair: null,
};

const CAP_PRESETS = {
  safe: { maxTx: 0, maxDay: 0, autoMax: 0, label: 'Safe ($0 Read-Only)' },
  standard: { maxTx: 5, maxDay: 25, autoMax: 2, label: 'Standard ($5/tx · $25/day)' },
  power: { maxTx: 25, maxDay: 100, autoMax: 10, label: 'Power ($25/tx · $100/day)' },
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
  const c = String(chain || '').trim();
  if (c === 'ccd:mainnet') return 'Concordium Mainnet';
  if (c === 'ccd:testnet') return 'Concordium Testnet';
  if (SOLANA_CHAIN_NAMES[c]) return SOLANA_CHAIN_NAMES[c];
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
  const noop = () => {};
  const connector = await BrowserWalletConnector.create({
    onChainChanged: noop,
    onAccountChanged: noop,
    onConnected: noop,
    onDisconnected: noop,
  });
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
        }
        setMintFeedback(`⚠ On-chain mint for ${agentDid} was rejected (reason ${reason}). Check Tx ${txHash.slice(0, 16)}… on CCDExplorer.`, true);
        logLine(`⚠ On-chain CIS-8004 mint rejected (reason ${reason}) — tx=${txHash}`);
        return;
      }
      if (launcherState.mintProof && launcherState.mintProof.txHash === txHash) {
        launcherState.mintProof.onChainStatus = 'finalized';
        renderMintPanel();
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
      mintBtn.textContent = mp.txHash
        ? '✓ Minted On-Chain (Update / Re-Mint)'
        : 'Retry Step 2: Anchor On-Chain (<10082,0>)';
      mintBtn.classList.toggle('secondary', Boolean(mp.txHash));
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
    agentDid: launcherState.agentDid,
    template: $('agent-template')?.value || 'research-shopping',
    instructions: $('agent-instructions')?.value?.trim() || '',
    ownerDid: launcherState.ownerDid || 'did:ccd:mainnet:demo-owner',
    ownerAddress: launcherState.ownerAddress || '4FmiTW2L4RvCsSVTjFAavYvrgnPLGNj43eiwPYmbhNqtAcMbWW',
    network: launcherState.network,
    wallets: launcherState.wallets,
    mintProof: launcherState.mintProof,
    maxPerPaymentUsd: Number($('cap-per-tx')?.value ?? 5),
    maxPerDayUsd: Number($('cap-per-day')?.value ?? 25),
    autoApproveMaxUsd: Number($('cap-auto-max')?.value ?? 2),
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
  const cfg = readConfigFromForm();
  if (launcherState.wallets.length === 0) {
    $('btn-demo-wallet')?.click();
  }
  logLine(`1) web_search("best verified offer at ${merchant}") -> matched product listing ($${amountUsd.toFixed(2)})`);
  logLine(`2) inspect_storefront("https://${merchant}/checkout") -> HTTP 402 x402 + WalletConnect CAIP-397 accepted`);

  if (cfg.maxPerPaymentUsd <= 0) {
    logLine(`3) governed_pay($${amountUsd.toFixed(2)}) -> REFUSED [READ_ONLY_AGENT]: agent has $0 spending cap.`);
    return;
  }
  if (amountUsd > cfg.maxPerPaymentUsd) {
    logLine(`3) governed_pay($${amountUsd.toFixed(2)}) -> REFUSED [OVER_PAYMENT_LIMIT]: exceeds $${cfg.maxPerPaymentUsd} per-order cap.`);
    return;
  }
  if (launcherState.spentTodayUsd + amountUsd > cfg.maxPerDayUsd) {
    logLine(`3) governed_pay($${amountUsd.toFixed(2)}) -> REFUSED [OVER_DAY_LIMIT]: exceeds $${cfg.maxPerDayUsd} daily cap.`);
    return;
  }

  if (amountUsd > cfg.autoApproveMaxUsd) {
    const approvalId = `apr_${Math.random().toString(16).slice(2, 10)}`;
    launcherState.pendingApproval = { approvalId, amountUsd, merchant, expiresAt: new Date(Date.now() + 300_000).toISOString() };
    const card = $('async-approval-card');
    const txt = $('async-approval-text');
    if (txt) {
      txt.textContent = `Async Human Approval Required (${approvalId}, 5-min TTL): ${cfg.agentName} wants to place a $${amountUsd.toFixed(2)} order at ${merchant} (above $${cfg.autoApproveMaxUsd} autonomous threshold). Chat alerts notify only (CHAT_NOTIFICATION_CANNOT_SIGN) — cryptographic approval happens here.`;
    }
    if (card) card.style.display = 'block';
    logLine(`3) governed_pay($${amountUsd.toFixed(2)}) -> PAUSED [APPROVAL_REQUIRED]: sent 5-minute async human approval card (${approvalId}; CHAT_NOTIFICATION_CANNOT_SIGN enforced).`);
    return;
  }

  launcherState.spentTodayUsd += amountUsd;
  const receipt = await signWebCryptoReceipt({
    version: 1,
    agent_id: cfg.agentDid,
    owner_did: cfg.ownerDid,
    merchant,
    amount_usd: amountUsd,
    decision: 'approved',
    mode: 'autonomous_under_cap',
    decided_at: new Date().toISOString(),
  });
  logLine(`3) governed_pay($${amountUsd.toFixed(2)}) -> EXECUTED AUTONOMOUSLY! DecisionReceipt signed (digest=${receipt.termsDigest.slice(0, 16)}…, spent today=$${launcherState.spentTodayUsd.toFixed(2)}/$${cfg.maxPerDayUsd}).`);
}

const DRAFT_STORAGE_KEY = 'agent_os_personal_launcher_draft_v1';

function saveDraftToSession() {
  try {
    // Store ONLY non-secret configuration fields so reloading after extension install preserves progress.
    // API keys (#byok-temp-key) are intentionally NEVER persisted.
    const draft = {
      agentName: $('agent-name')?.value || '',
      template: $('agent-template')?.value || 'research-shopping',
      instructions: $('agent-instructions')?.value || '',
      maxTx: $('cap-per-tx')?.value || '5',
      maxDay: $('cap-per-day')?.value || '25',
      autoMax: $('cap-auto-max')?.value || '2',
      allowedSellers: $('allowed-sellers')?.value || '',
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
    if (d.agentName && $('agent-name')) $('agent-name').value = d.agentName;
    if (d.template && $('agent-template')) $('agent-template').value = d.template;
    if (d.instructions && $('agent-instructions')) $('agent-instructions').value = d.instructions;
    if (d.maxTx && $('cap-per-tx')) $('cap-per-tx').value = d.maxTx;
    if (d.maxDay && $('cap-per-day')) $('cap-per-day').value = d.maxDay;
    if (d.autoMax && $('cap-auto-max')) $('cap-auto-max').value = d.autoMax;
    if (typeof d.allowedSellers === 'string' && $('allowed-sellers')) $('allowed-sellers').value = d.allowedSellers;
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
  restoreDraftFromSession();
  updateAgentDid();
  detectConcordiumExtension(true);
  window.addEventListener('concordium#initialized', () => detectConcordiumExtension(true));
  setTimeout(() => detectConcordiumExtension(true), 500);
  setTimeout(() => detectConcordiumExtension(true), 1500);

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
      const rawCard = {
        mediaType: 'application/a2a-agent-card+json',
        name: cfg.agentName,
        description: cfg.instructions || `Personal governed AI agent (${cfg.template}).`,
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
        guardrails: {
          maxPerPaymentUsd: cfg.maxPerPaymentUsd,
          maxPerDayUsd: cfg.maxPerDayUsd,
          autoApproveMaxUsd: cfg.autoApproveMaxUsd,
          allowedSellers: cfg.allowedSellers,
        },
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

      if (ccd && !launcherState.isDemoIdentity && typeof ccd.signMessage === 'function') {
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

      let metadataUrl = `${LOBBY_API_BASE}/agent-cards/${encodeURIComponent(cfg.agentDid)}`;
      let txHash = null;
      let onChainStatus = null;
      let onChainError = null;
      let registryContract = '<10082,0>';

      if (signatureType === 'concordium-wallet') {
        try {
          if (btn) btn.textContent = 'Step 1/2: Hosting Signed Agent Card…';
          setMintFeedback('Step 1 of 2 complete — publishing signed Agent Card to public metadata host…', false);
          const hostRes = await lobbyPostJson('/api/v1/agent-lobby/agent-cards', {
            did: cfg.agentDid,
            card: sortedCard,
          });
          if (hostRes?.url) metadataUrl = hostRes.url;

          if (btn) btn.textContent = 'Step 2/2: Co-Sign Sponsored <10082,0> Tx in Wallet…';
          setMintFeedback('Step 2 of 2: Requesting Concordium gasless sponsor co-signature — approve the 2nd prompt in your Concordium Browser Wallet (0 CCD)…', false);
          const anchor = await anchorAgentOnChainSponsored({
            metadataUrl,
            cardHash: cardSha256,
            owner: cfg.ownerAddress,
            network: cfg.network,
            agentName: cfg.agentName,
            agentDid: cfg.agentDid,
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
        agentDid: cfg.agentDid,
        ownerDid: cfg.ownerDid,
        ownerAddress: cfg.ownerAddress,
        network: cfg.network,
        registryContract,
        metadataUrl,
        cardSha256,
        signatureType,
        ownerSignature,
        txHash,
        onChainStatus,
        onChainError,
        boundNetworks: formatBoundNetworksSummary(),
        mintedAt: nowIso,
      };
      renderMintPanel();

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
    }
  }

  $('btn-connect-ccd')?.addEventListener('click', () => { void handleConnectConcordium(); });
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

  ['agent-name', 'agent-slug'].forEach((id) => {
    $(id)?.addEventListener('input', () => updateAgentDid());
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
      const key = btn.getAttribute('data-cap-preset') || 'standard';
      const p = CAP_PRESETS[key] || CAP_PRESETS.standard;
      if ($('cap-per-tx')) $('cap-per-tx').value = String(p.maxTx);
      if ($('cap-per-day')) $('cap-per-day').value = String(p.maxDay);
      if ($('cap-auto-max')) $('cap-auto-max').value = String(p.autoMax);
      if ($('pill-step-2')) $('pill-step-2').textContent = p.label;
      document.querySelectorAll('[data-cap-preset]').forEach((b) => b.classList.toggle('active', b === btn));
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
      logLine('Enter a task prompt above first.');
      return;
    }
    const cfg = readConfigFromForm();
    const apiKey = $('byok-temp-key')?.value?.trim() || '';
    const effort = cfg.reasoningEffort || 'auto';
    const btn = $('btn-run-live-task');
    if (btn) btn.disabled = true;
    logLine(`▶ Running live task as ${cfg.agentName} (${cfg.agentDid}) [model=${cfg.modelProvider}/${cfg.modelId}, effort=${effort}]: "${prompt}"`);
    try {
      let searchHits = [];
      if (cfg.enableWebSearch) {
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
        logLine(
          searchHits.length
            ? `1) web_search (live): found ${searchHits.length} result(s) — ${searchHits.map((h) => `${h.title} (${h.url})`).join(' | ')}`
            : '1) web_search (live): completed (no direct Wikipedia OpenSearch titles — pass a Tavily/Brave/Serper key in the downloaded runner for full web index).',
        );
      }

      const systemPrompt = `${cfg.instructions}\nSpend caps: max $${cfg.maxPerPaymentUsd}/tx, $${cfg.maxPerDayUsd}/day, auto-approve <= $${cfg.autoApproveMaxUsd}.`;

      if (cfg.modelProvider === 'openai' && apiKey) {
        logLine(`2) Calling live OpenAI model ${cfg.modelId} (effort=${effort})…`);
        const body = {
          model: cfg.modelId,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: `${prompt}\n\nLive web search results:\n${JSON.stringify(searchHits, null, 2)}` },
          ],
        };
        if (effort !== 'auto' && /^(o1|o3|o4|gpt-5)/i.test(cfg.modelId)) {
          body.reasoning_effort = effort;
        }
        const res = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify(body),
        });
        const data = await res.json();
        const reply = data?.choices?.[0]?.message?.content || data?.error?.message || `HTTP ${res.status}`;
        logLine(`3) Live Agent Reply (${cfg.modelId} · effort=${effort}):\n${reply}`);
      } else if (cfg.modelProvider === 'anthropic' && apiKey) {
        logLine(`2) Calling live Anthropic model ${cfg.modelId} (effort=${effort})…`);
        const body = {
          model: cfg.modelId,
          max_tokens: effort === 'high' ? 8192 : effort === 'medium' ? 4096 : 1536,
          system: systemPrompt,
          messages: [{ role: 'user', content: `${prompt}\n\nLive web results:\n${JSON.stringify(searchHits, null, 2)}` }],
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
        logLine(`3) Live Agent Reply (${cfg.modelId} · effort=${effort}):\n${textPart || data?.error?.message || `HTTP ${res.status}`}`);
      } else if (cfg.modelProvider === 'gemini' && apiKey) {
        logLine(`2) Calling live Gemini model ${cfg.modelId} (effort=${effort})…`);
        const body = {
          contents: [{ parts: [{ text: `${systemPrompt}\n\nTask: ${prompt}\n\nLive web results:\n${JSON.stringify(searchHits)}` }] }],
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
        logLine(`3) Live Agent Reply (${cfg.modelId} · effort=${effort}):\n${reply}`);
      } else if (cfg.modelProvider === 'ollama') {
        logLine(`2) Calling local Ollama (${cfg.modelId} @ http://localhost:11434)…`);
        const res = await fetch('http://localhost:11434/api/generate', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: cfg.modelId, prompt: `${systemPrompt}\n\nTask: ${prompt}\n\nLive web results:\n${JSON.stringify(searchHits)}`, stream: false }),
        });
        const data = await res.json();
        logLine(`3) Live Ollama Reply:\n${data?.response || JSON.stringify(data)}`);
      } else {
        const receipt = await signWebCryptoReceipt({
          version: 1,
          agent_id: cfg.agentDid,
          owner_did: cfg.ownerDid || 'did:ccd:mainnet:preview',
          action: 'live_web_search',
          prompt,
          hits: searchHits.length,
          decided_at: new Date().toISOString(),
        });
        logLine(`2) Signed live task receipt (digest=${receipt.termsDigest.slice(0, 16)}…). Tip: paste your OpenAI, Anthropic, or Gemini API key in Step 3 (or choose Ollama) to get a live LLM answer here, or download the 1-file .mjs runner for full 24/7 local execution.`);
      }
    } catch (err) {
      logLine(`Live task error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  $('btn-run-live-task')?.addEventListener('click', () => { void runLiveBrowserAgentTask(); });
  $('btn-sim-under-cap')?.addEventListener('click', () => { void simulateCommerceFlow(1.5, 'checkout.fizzl.eu'); });
  $('btn-sim-escalate')?.addEventListener('click', () => { void simulateCommerceFlow(4.0, 'shop.nordicgear.example'); });
  $('btn-sim-over-cap')?.addEventListener('click', () => { void simulateCommerceFlow(12.0, 'luxury.example.com'); });

  $('btn-approve-live')?.addEventListener('click', async () => {
    const apr = launcherState.pendingApproval;
    if (!apr) return;
    const cfg = readConfigFromForm();
    launcherState.spentTodayUsd += apr.amountUsd;
    const receipt = await signWebCryptoReceipt({
      version: 1,
      request_id: apr.approvalId,
      agent_id: cfg.agentDid,
      owner_did: cfg.ownerDid,
      merchant: apr.merchant,
      amount_usd: apr.amountUsd,
      decision: 'approved',
      mode: 'human_async_approval',
      decided_at: new Date().toISOString(),
    });
    launcherState.pendingApproval = null;
    if ($('async-approval-card')) $('async-approval-card').style.display = 'none';
    logLine(`✓ Human approved ${apr.approvalId} ($${apr.amountUsd.toFixed(2)} at ${apr.merchant})! Signed DecisionReceipt digest=${receipt.termsDigest.slice(0, 16)}…, spent today=$${launcherState.spentTodayUsd.toFixed(2)}/$${cfg.maxPerDayUsd}.`);
  });

  $('btn-reject-live')?.addEventListener('click', () => {
    const apr = launcherState.pendingApproval;
    launcherState.pendingApproval = null;
    if ($('async-approval-card')) $('async-approval-card').style.display = 'none';
    if (apr) logLine(`✗ Human rejected ${apr.approvalId} ($${apr.amountUsd.toFixed(2)} at ${apr.merchant}) — zero funds spent.`);
  });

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
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initLauncher);
} else {
  initLauncher();
}
