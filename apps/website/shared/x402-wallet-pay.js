// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Shared real browser-wallet x402 payment executor for `/marketplace/` and `/launch/`.
 *
 * Executes REAL on-chain transfers through the user's connected browser wallet
 * (Concordium Browser Wallet for CCD, MetaMask / EIP-1193 for ETH/BNB/Base/Polygon/Arbitrum/Optimism
 * native & ERC-20 USDC/USDT) and waits for on-chain confirmation/finality BEFORE calling
 * `POST /x402/services/:slug/invoke` with the real `Payment-Signature` header.
 */

const CCD_SDK_URL = 'https://esm.sh/@concordium/web-sdk@12.0.2';
import { concordiumChainId, resolveConcordiumProvider } from './concordium-mobile-wc.js?v=6.0.0-wc3';
const SOLANA_WEB3_URL = 'https://esm.sh/@solana/web3.js@1.98.0';
const CCD_WALLET_PROXY_MAINNET = 'https://wallet-proxy.mainnet.concordium.software';
const CCD_WALLET_PROXY_TESTNET = 'https://wallet-proxy.testnet.concordium.com';
const SOLANA_PUBLIC_RPCS = ['https://solana-rpc.publicnode.com', 'https://api.mainnet-beta.solana.com'];
const SOLANA_USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOLANA_TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const SOLANA_ASSOC_TOKEN_PROGRAM_ID = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';

const EVM_TOKENS = {
  'eip155:1': {
    USDC: { address: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', decimals: 6 },
    USDT: { address: '0xdac17f958d2ee523a2206206994597c13d831ec7', decimals: 6 },
  },
  'eip155:56': {
    USDC: { address: '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', decimals: 18 },
    USDT: { address: '0x55d398326f99059ff775485246999027b3197955', decimals: 18 },
  },
  'eip155:8453': {
    USDC: { address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', decimals: 6 },
  },
  'eip155:137': {
    USDC: { address: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', decimals: 6 },
    USDT: { address: '0xc2132d05d31c914a87c6611c10748aeb04b58e8f', decimals: 6 },
  },
  'eip155:42161': {
    USDC: { address: '0xaf88d065e77c8cc2239327c5edb3a432268e5831', decimals: 6 },
    USDT: { address: '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', decimals: 6 },
  },
  'eip155:10': {
    USDC: { address: '0x0b2c639c533813f4aa9d7837caf62653d097ff85', decimals: 6 },
    USDT: { address: '0x94b008aa00579c1307b0ef2c499ad98a8ce58e58', decimals: 6 },
  },
};

let _ccdSdkPromise = null;
function loadConcordiumWebSdk() {
  if (!_ccdSdkPromise) {
    _ccdSdkPromise = import(/* @vite-ignore */ CCD_SDK_URL).catch((err) => {
      _ccdSdkPromise = null;
      throw new Error(`Could not load Concordium Web SDK (${err instanceof Error ? err.message : String(err)})`);
    });
  }
  return _ccdSdkPromise;
}

let _solWeb3Promise = null;
function loadSolanaWeb3() {
  if (!_solWeb3Promise) {
    _solWeb3Promise = import(/* @vite-ignore */ SOLANA_WEB3_URL).catch((err) => {
      _solWeb3Promise = null;
      throw new Error(`Could not load Solana Web3 SDK (${err instanceof Error ? err.message : String(err)})`);
    });
  }
  return _solWeb3Promise;
}

async function solanaRpcCall(method, params) {
  for (const rpcUrl of SOLANA_PUBLIC_RPCS) {
    try {
      const res = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      if (!res.ok) continue;
      const data = await res.json().catch(() => null);
      if (data && !data.error) return data.result;
    } catch {}
  }
  throw new Error(`Solana RPC "${method}" unavailable across public endpoints.`);
}

async function waitForSolanaFinality(signature, onStatus) {
  const maxAttempts = 45;
  for (let i = 1; i <= maxAttempts; i++) {
    try {
      const statusRes = await solanaRpcCall('getSignatureStatuses', [[signature], { searchTransactionHistory: true }]);
      const st = statusRes?.value?.[0];
      if (st?.err) {
        throw new Error(`Solana transaction ${signature.slice(0, 12)}… failed on-chain (${JSON.stringify(st.err)}).`);
      }
      if (st?.confirmationStatus === 'finalized') {
        return st;
      }
      onStatus?.(`Solana tx ${signature.slice(0, 12)}… status: ${st?.confirmationStatus || 'processed'} (waiting for finality, ${i * 2}s)…`);
    } catch (err) {
      if (err instanceof Error && err.message.includes('failed on-chain')) throw err;
    }
    await sleep(2000);
  }
  throw new Error(`Timed out waiting for Solana finality on signature ${signature}.`);
}

function encodeSplTransferCheckedData(amountBigInt, decimals) {
  const buf = new Uint8Array(10);
  buf[0] = 12; // SPL Token TransferChecked instruction index
  let v = amountBigInt;
  for (let i = 0; i < 8; i++) {
    buf[1 + i] = Number(v & 0xffn);
    v >>= 8n;
  }
  buf[9] = decimals;
  return buf;
}

export function decimalToAtomicBigInt(amountDisplay, decimals) {
  const cleaned = String(amountDisplay || '').trim();
  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) {
    throw new Error(`Invalid payment amount "${amountDisplay}".`);
  }
  const [intPart, fracRaw = ''] = cleaned.split('.');
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 255 || /[1-9]/.test(fracRaw.slice(decimals))) {
    throw new Error('Amount exceeds payment asset precision.');
  }
  const fracPadded = fracRaw.slice(0, decimals).padEnd(decimals, '0');
  return BigInt(intPart + fracPadded);
}

export function buildExplorerTxUrl(network, txHash) {
  if (!txHash) return '';
  let net = String(network || '').toLowerCase();
  if (net.startsWith('ccd:')) net = concordiumChainId(net);
  if (net === 'ccd:mainnet') return `https://ccdexplorer.io/mainnet/transaction/${encodeURIComponent(txHash)}`;
  if (net === 'ccd:testnet') return `https://ccdexplorer.io/testnet/transaction/${encodeURIComponent(txHash)}`;
  if (net === 'eip155:1') return `https://etherscan.io/tx/${encodeURIComponent(txHash)}`;
  if (net === 'eip155:56') return `https://bscscan.com/tx/${encodeURIComponent(txHash)}`;
  if (net === 'eip155:8453') return `https://basescan.org/tx/${encodeURIComponent(txHash)}`;
  if (net === 'eip155:137') return `https://polygonscan.com/tx/${encodeURIComponent(txHash)}`;
  if (net === 'eip155:42161') return `https://arbiscan.io/tx/${encodeURIComponent(txHash)}`;
  if (net === 'eip155:10') return `https://optimistic.etherscan.io/tx/${encodeURIComponent(txHash)}`;
  if (net.startsWith('solana:')) return `https://solscan.io/tx/${encodeURIComponent(txHash)}`;
  return '';
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForConcordiumFinality(network, txHash, onStatus) {
  const proxy = concordiumChainId(network) === 'ccd:testnet' ? CCD_WALLET_PROXY_TESTNET : CCD_WALLET_PROXY_MAINNET;
  const maxAttempts = 40;
  for (let i = 1; i <= maxAttempts; i++) {
    try {
      const res = await fetch(`${proxy}/v0/submissionStatus/${encodeURIComponent(txHash)}`);
      if (res.ok) {
        const data = await res.json();
        if (data?.status === 'finalized') {
          if (data?.outcome !== 'success') {
            throw new Error(`Concordium transaction ${txHash.slice(0, 12)}… failed on-chain (outcome: ${data?.outcome || 'reject'}).`);
          }
          return data;
        }
        onStatus?.(`Concordium tx ${txHash.slice(0, 12)}… status: ${data?.status || 'received'} (waiting for finality, ${i * 1.5}s)…`);
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('failed on-chain')) throw err;
    }
    await sleep(1500);
  }
  throw new Error(`Timed out waiting for Concordium finality on tx ${txHash}. Check the original transfer in CCDExplorer before taking further action. Do not pay again.`);
}

async function waitForEvmReceipt(eth, txHash, onStatus) {
  const maxAttempts = 45;
  for (let i = 1; i <= maxAttempts; i++) {
    try {
      const receipt = await eth.request({ method: 'eth_getTransactionReceipt', params: [txHash] });
      if (receipt) {
        if (receipt.status !== '0x1') {
          throw new Error(`EVM transaction ${txHash.slice(0, 12)}… reverted on-chain (status ${receipt.status}).`);
        }
        return receipt;
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('reverted on-chain')) throw err;
    }
    onStatus?.(`EVM tx ${txHash.slice(0, 12)}… pending confirmation (${i * 2}s)…`);
    await sleep(2000);
  }
  throw new Error(`Timed out waiting for EVM confirmation on tx ${txHash}.`);
}

function encodeErc20TransferData(toAddress, amountBigInt) {
  const cleanTo = String(toAddress || '').toLowerCase().replace(/^0x/, '');
  if (!/^[a-f0-9]{40}$/.test(cleanTo)) throw new Error(`Invalid EVM recipient address "${toAddress}".`);
  const paddedTo = cleanTo.padStart(64, '0');
  const paddedAmt = amountBigInt.toString(16).padStart(64, '0');
  return `0xa9059cbb${paddedTo}${paddedAmt}`;
}

/**
 * Executes a real Concordium `TransferWithMemo` deposit from the connected browser wallet
 * directly to the verified hosted treasury with the owner's exact `aos:...` memo attached,
 * waits for on-chain finality, and returns the finalized tx hash & actual chain fee.
 */
export async function sendConcordiumDepositWithMemo({
  network = 'ccd:mainnet',
  toAddress,
  amountDisplay,
  memoText,
  expectedPayer = '',
  onStatus,
}) {
  const cleanTo = String(toAddress || '').trim();
  const cleanMemo = String(memoText || '').trim();
  const cleanAmt = String(amountDisplay || '').trim();
  if (!cleanTo || !cleanMemo || !cleanAmt) {
    throw new Error('Treasury address, deposit amount, and personal memo reference are all required.');
  }
  const provider = await resolveConcordiumProvider({
    network,
    preferredAccount: expectedPayer,
    interactive: true,
    onStatus,
  });
  const account = provider.account;
  if (!account) throw new Error('Concordium Wallet connection was cancelled.');
  if (expectedPayer && account !== expectedPayer) {
    throw new Error(
      `Connected Concordium account (${account}) does not match your signed-in owner wallet (${expectedPayer}). Switch account in Concordium Wallet and retry.`,
    );
  }

  onStatus?.(`Preparing Concordium TransferWithMemo (${cleanAmt} CCD + memo "${cleanMemo}")…`);
  const { AccountAddress, AccountTransactionType, CborMemo, CcdAmount, DataBlob } = await loadConcordiumWebSdk();
  const microCcd = decimalToAtomicBigInt(cleanAmt, 6);
  if (microCcd <= 0n) throw new Error('Deposit amount must be greater than 0 CCD.');
  const cborMemo = CborMemo.fromString(cleanMemo);
  const memoBlob = new DataBlob(cborMemo.content);

  const txHashRaw = await provider.sendTransaction(account, AccountTransactionType.TransferWithMemo, {
    amount: CcdAmount.fromMicroCcd(microCcd),
    toAddress: AccountAddress.fromBase58(cleanTo),
    memo: memoBlob,
  });
  const txHash = typeof txHashRaw === 'string' ? txHashRaw.trim() : String(txHashRaw?.hash || txHashRaw || '').trim();
  if (!/^[a-fA-F0-9]{64}$/.test(txHash)) {
    throw new Error(`Concordium Wallet did not return a valid 64-hex transaction hash (got "${txHash}").`);
  }
  onStatus?.(`Deposit broadcasted (tx ${txHash.slice(0, 12)}…) — waiting for Concordium finality…`);
  const finalized = await waitForConcordiumFinality(network, txHash, onStatus);
  return {
    txHash,
    payer: account,
    explorerUrl: buildExplorerTxUrl(network, txHash),
    actualFeeAtomic: finalized?.cost !== undefined ? String(finalized.cost) : undefined,
  };
}

/**
 * Executes a real browser-wallet payment for a quoted x402 rail (`accepts[i]`), waits for
 * on-chain confirmation/finality, and returns the exact `PAYMENT-SIGNATURE` header object.
 */
export async function payX402RailWithWallet({ rail, paymentId, preferredAccount = '', expectedPayer = '', onStatus, beforeSend, onBroadcast }) {
  if (!rail || !rail.network || !rail.payTo) {
    throw new Error('Missing x402 payment rail details.');
  }
  const network = String(rail.network || rail.chain || '').toLowerCase();
  const asset = String(rail.asset || '').toUpperCase();
  const amountDisplay = String(rail.amountDisplay || '').trim();
  const payTo = String(rail.payTo || '').trim();
  const requiredPayer = String(expectedPayer || '').trim();

  if (network.startsWith('ccd:')) {
    if (asset !== 'CCD') {
      throw new Error(`Browser direct settlement currently supports native CCD on Concordium (selected asset: ${asset}). Switch to CCD or an EVM rail.`);
    }
    const provider = await resolveConcordiumProvider({
      network,
      preferredAccount,
      interactive: true,
      onStatus,
    });
    const account = provider.account;
    if (!account) throw new Error('Concordium Wallet connection was cancelled.');
    if (requiredPayer && account !== requiredPayer) {
      throw new Error(`PAYER_MISMATCH: Connected Concordium account (${account}) does not match expected payer (${requiredPayer}). Switch account in Concordium Wallet and retry.`);
    }

    onStatus?.(`Loading Concordium SDK & opening wallet approval for ${amountDisplay} CCD → ${payTo.slice(0, 8)}…`);
    const { AccountAddress, AccountTransactionType, CcdAmount } = await loadConcordiumWebSdk();
    const microCcd = decimalToAtomicBigInt(amountDisplay, 6);
    if (microCcd <= 0n) throw new Error('Payment must be greater than 0 CCD.');
    const transfer = { amount: CcdAmount.fromMicroCcd(microCcd), toAddress: AccountAddress.fromBase58(payTo) };
    await beforeSend?.(account, microCcd);
    const txHashRaw = await provider.sendTransaction(account, AccountTransactionType.Transfer, transfer);
    const txHash = typeof txHashRaw === 'string' ? txHashRaw.trim() : String(txHashRaw?.hash || txHashRaw || '').trim();
    if (!/^[a-fA-F0-9]{64}$/.test(txHash)) {
      throw new Error(`Concordium Wallet did not return a valid 64-hex transaction hash (got "${txHash}").`);
    }
    onBroadcast?.(txHash);
    onStatus?.(`Broadcasted ${amountDisplay} CCD (tx ${txHash.slice(0, 12)}…) — waiting for Concordium finality (~4s)…`);
    await waitForConcordiumFinality(network, txHash, onStatus);

    return {
      x402Version: 2,
      paymentId,
      network,
      asset,
      amountDisplay,
      payTo,
      payer: account,
      txHash,
      explorerUrl: buildExplorerTxUrl(network, txHash),
    };
  }

  if (network.startsWith('eip155:')) {
    const eth = window.ethereum;
    if (!eth?.request) {
      throw new Error('No EVM browser wallet (MetaMask / Rabby / Coinbase Wallet) detected.');
    }
    onStatus?.('Connecting EVM browser wallet…');
    const accounts = await eth.request({ method: 'eth_requestAccounts' });
    const from = accounts?.[0];
    if (!from) throw new Error('EVM wallet connection was cancelled.');
    if (requiredPayer && from.toLowerCase() !== requiredPayer.toLowerCase()) {
      throw new Error(`PAYER_MISMATCH: Connected EVM account (${from}) does not match expected payer (${requiredPayer}). Switch account in your EVM wallet and retry.`);
    }

    const chainDec = Number(network.split(':')[1]);
    const targetChainHex = `0x${chainDec.toString(16)}`;
    const currentChainHex = await eth.request({ method: 'eth_chainId' }).catch(() => '');
    if (String(currentChainHex).toLowerCase() !== targetChainHex.toLowerCase()) {
      onStatus?.(`Switching EVM wallet to ${rail.networkName || network}…`);
      await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: targetChainHex }] });
    }

    const isNative = asset === 'ETH' || asset === 'BNB' || asset === 'POL' || asset === 'MATIC';
    let txParams;
    if (isNative) {
      const wei = decimalToAtomicBigInt(amountDisplay, 18);
      txParams = { from, to: payTo, value: `0x${wei.toString(16)}` };
    } else {
      const spec = EVM_TOKENS[network]?.[asset];
      if (!spec) throw new Error(`Unsupported ERC-20 asset "${asset}" on ${network}.`);
      const atomic = decimalToAtomicBigInt(amountDisplay, spec.decimals);
      txParams = {
        from,
        to: spec.address,
        value: '0x0',
        data: encodeErc20TransferData(payTo, atomic),
      };
    }

    onStatus?.(`Opening wallet prompt to send ${amountDisplay} ${asset} on ${rail.networkName || network}…`);
    await beforeSend?.(from, decimalToAtomicBigInt(amountDisplay, isNative ? 18 : EVM_TOKENS[network][asset].decimals));
    const txHash = await eth.request({ method: 'eth_sendTransaction', params: [txParams] });
    if (!txHash || !/^0x[a-fA-F0-9]{64}$/.test(txHash)) {
      throw new Error('EVM wallet did not return a valid transaction hash.');
    }
    onBroadcast?.(txHash);
    onStatus?.(`Broadcasted ${amountDisplay} ${asset} (tx ${txHash.slice(0, 12)}…) — waiting for confirmation…`);
    await waitForEvmReceipt(eth, txHash, onStatus);

    return {
      x402Version: 2,
      paymentId,
      network,
      asset,
      amountDisplay,
      payTo,
      payer: from,
      txHash,
      explorerUrl: buildExplorerTxUrl(network, txHash),
    };
  }

  if (network.startsWith('solana:')) {
    const sol = window.phantom?.solana || window.solflare || window.solana;
    if (!sol?.connect) {
      throw new Error('No Solana browser wallet (Phantom / Solflare / Backpack) detected. Install or unlock a Solana wallet to pay in SOL or USDC.');
    }
    if (asset !== 'SOL' && asset !== 'USDC') {
      throw new Error(`Unsupported Solana asset "${asset}" (supported: SOL, USDC).`);
    }
    onStatus?.('Connecting Solana browser wallet…');
    const connRes = await sol.connect();
    const payerStr = connRes?.publicKey?.toString?.() || sol.publicKey?.toString?.() || '';
    if (!payerStr) throw new Error('Solana wallet connection was cancelled.');
    if (requiredPayer && payerStr !== requiredPayer) {
      throw new Error(`PAYER_MISMATCH: Connected Solana account (${payerStr}) does not match expected payer (${requiredPayer}). Switch account in your Solana wallet and retry.`);
    }

    onStatus?.(`Loading Solana Web3 SDK & preparing ${amountDisplay} ${asset} transfer…`);
    const { PublicKey, SystemProgram, Transaction, TransactionInstruction } = await loadSolanaWeb3();
    const fromPubkey = new PublicKey(payerStr);
    const destPubkey = new PublicKey(payTo);

    const bhResult = await solanaRpcCall('getLatestBlockhash', [{ commitment: 'finalized' }]);
    const blockhash = bhResult?.value?.blockhash;
    if (!blockhash) throw new Error('Could not fetch latest Solana blockhash.');

    const tx = new Transaction({ feePayer: fromPubkey, recentBlockhash: blockhash });

    if (asset === 'SOL') {
      const lamports = decimalToAtomicBigInt(amountDisplay, 9);
      tx.add(
        SystemProgram.transfer({
          fromPubkey,
          toPubkey: destPubkey,
          lamports: Number(lamports),
        }),
      );
    } else {
      const tokenProg = new PublicKey(SOLANA_TOKEN_PROGRAM_ID);
      const assocProg = new PublicKey(SOLANA_ASSOC_TOKEN_PROGRAM_ID);
      const usdcMint = new PublicKey(SOLANA_USDC_MINT);
      const [sourceAta] = PublicKey.findProgramAddressSync(
        [fromPubkey.toBytes(), tokenProg.toBytes(), usdcMint.toBytes()],
        assocProg,
      );
      const destInfo = await solanaRpcCall('getAccountInfo', [payTo, { encoding: 'base64' }]).catch(() => null);
      const isAlreadyTokenAccount = destInfo?.value?.owner === SOLANA_TOKEN_PROGRAM_ID;
      let destAta = destPubkey;
      if (!isAlreadyTokenAccount) {
        [destAta] = PublicKey.findProgramAddressSync(
          [destPubkey.toBytes(), tokenProg.toBytes(), usdcMint.toBytes()],
          assocProg,
        );
        const destAtaInfo = await solanaRpcCall('getAccountInfo', [destAta.toBase58(), { encoding: 'base64' }]).catch(() => null);
        if (!destAtaInfo?.value) {
          // CreateAssociatedTokenAccountIdempotent (instruction byte 1)
          tx.add(
            new TransactionInstruction({
              programId: assocProg,
              keys: [
                { pubkey: fromPubkey, isSigner: true, isWritable: true },
                { pubkey: destAta, isSigner: false, isWritable: true },
                { pubkey: destPubkey, isSigner: false, isWritable: false },
                { pubkey: usdcMint, isSigner: false, isWritable: false },
                { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
                { pubkey: tokenProg, isSigner: false, isWritable: false },
              ],
              data: new Uint8Array([1]),
            }),
          );
        }
      }
      const usdcAtomic = decimalToAtomicBigInt(amountDisplay, 6);
      tx.add(
        new TransactionInstruction({
          programId: tokenProg,
          keys: [
            { pubkey: sourceAta, isSigner: false, isWritable: true },
            { pubkey: usdcMint, isSigner: false, isWritable: false },
            { pubkey: destAta, isSigner: false, isWritable: true },
            { pubkey: fromPubkey, isSigner: true, isWritable: false },
          ],
          data: encodeSplTransferCheckedData(usdcAtomic, 6),
        }),
      );
    }

    onStatus?.(`Opening Solana wallet to sign & send ${amountDisplay} ${asset}…`);
    await beforeSend?.(payerStr, decimalToAtomicBigInt(amountDisplay, asset === 'SOL' ? 9 : 6));
    let sig = '';
    if (typeof sol.signAndSendTransaction === 'function') {
      const sent = await sol.signAndSendTransaction(tx);
      sig = typeof sent === 'string' ? sent : String(sent?.signature || '');
    } else if (typeof sol.signTransaction === 'function') {
      const signed = await sol.signTransaction(tx);
      const rawBytes = signed.serialize();
      let bin = '';
      for (let i = 0; i < rawBytes.length; i++) bin += String.fromCharCode(rawBytes[i]);
      sig = await solanaRpcCall('sendTransaction', [btoa(bin), { encoding: 'base64', preflightCommitment: 'confirmed' }]);
    } else {
      throw new Error('Connected Solana wallet does not support signAndSendTransaction.');
    }
    if (!sig) throw new Error('Solana wallet did not return a transaction signature.');

    onBroadcast?.(sig);
    onStatus?.(`Broadcasted ${amountDisplay} ${asset} (sig ${sig.slice(0, 12)}…) — waiting for Solana finality…`);
    await waitForSolanaFinality(sig, onStatus);

    return {
      x402Version: 2,
      paymentId,
      network,
      asset,
      amountDisplay,
      payTo,
      payer: payerStr,
      txHash: sig,
      explorerUrl: buildExplorerTxUrl(network, sig),
    };
  }

  throw new Error(`Direct browser wallet checkout supports Concordium (CCD), EVM (ETH / BNB / Base / Polygon / Arbitrum / Optimism), and Solana (SOL / USDC). Selected network: ${network}.`);
}

/**
 * Full end-to-end live x402 purchase helper:
 *  1. Fetches a fresh HTTP 402 quote from `/x402/services/:slug`
 *  2. Prompts the user's real browser wallet to pay the selected rail & waits for on-chain finality
 *  3. Calls `POST /x402/services/:slug/invoke` with `Payment-Signature` + custom `input`
 *  4. Returns the real delivered output, artifact URL, on-chain explorer URL, and Lobby task receipt
 */
let inCheckout = false;
export async function executeLivePaidX402Service(options) {
  if (inCheckout) throw new Error('Finish the current checkout first.');
  inCheckout = true;
  try {
    if (!globalThis.navigator?.locks) throw new Error('Use a browser with cross-tab checkout locking before paying.');
    return await navigator.locks.request('aos-direct-checkout', { ifAvailable: true }, lock => {
      if (!lock) throw new Error('Checkout already open in another tab.');
      return executeReviewedCheckout(options);
    });
  } finally {
    inCheckout = false;
  }
}

async function executeReviewedCheckout({
  lobbyOrigin,
  slug,
  selectedChain = '',
  selectedAsset = '',
  expectedAmountDisplay,
  expectedPayTo,
  input = {},
  preferredAccount = '',
  expectedPayer = '',
  onStatus,
}) {
  const cleanOrigin = String(lobbyOrigin || 'https://lobby.agent-os-protocol.com').replace(/\/+$/, '');
  onStatus?.(`1/4 Fetching fresh HTTP 402 quote from /x402/services/${slug}…`);
  const quoteRes = await fetch(`${cleanOrigin}/x402/services/${encodeURIComponent(slug)}?format=quote`, { cache: 'no-store', redirect: 'error' });
  const quote = await quoteRes.json().catch(() => ({}));
  if (!quoteRes.ok || quote?.service?.slug !== slug || !quote?.paymentId || !Array.isArray(quote?.accepts) || quote.accepts.length === 0) {
    throw new Error(quote?.error || `Could not fetch HTTP 402 quote for "${slug}".`);
  }
  if (quote.expiresAt && Number.isFinite(Date.parse(quote.expiresAt)) && Date.parse(quote.expiresAt) <= Date.now()) {
    throw new Error('QUOTE_EXPIRED: Merchant quote already expired before wallet signing.');
  }
  if (!quote.service?.backendReady) {
    throw new Error(`"${quote.service?.title || slug}" is currently Draft / Preview Only (no live AI key configured). No payment was requested.`);
  }

  // v5.0.0: Never silently fall back to accepts[0] when the buyer chose a specific chain/asset.
  if (!selectedChain || !selectedAsset) {
    throw new Error('QUOTE_RAIL_REQUIRED: Explicitly select a payment chain and asset before signing.');
  }
  const rail = quote.accepts.find(
    (a) =>
      String(a.network || '').toLowerCase() === String(selectedChain).toLowerCase() &&
      String(a.asset || '').toUpperCase() === String(selectedAsset).toUpperCase(),
  );
  if (!rail) {
    throw new Error(
      `QUOTE_OFFER_MISMATCH: Live quote for "${slug}" no longer offers ${selectedAsset} on ${selectedChain}. Refresh the quote and choose an available rail.`,
    );
  }
  if (expectedAmountDisplay !== undefined && String(rail.amountDisplay) !== String(expectedAmountDisplay)) {
    throw new Error(
      `QUOTE_OFFER_MISMATCH: Quoted price changed from ${expectedAmountDisplay} to ${rail.amountDisplay} ${rail.asset}. Review the updated price before paying.`,
    );
  }
  const destination = value => String(selectedChain).startsWith('eip155:')
    ? String(value || '').trim().toLowerCase() : String(value || '').trim();
  if (expectedPayTo !== undefined && destination(rail.payTo) !== destination(expectedPayTo)) {
    throw new Error(
      `QUOTE_OFFER_MISMATCH: Merchant payee destination changed from ${expectedPayTo} to ${rail.payTo}. Signing aborted.`,
    );
  }

  onStatus?.(`2/4 Opening wallet to pay ${rail.amountDisplay} ${rail.asset} on ${rail.networkName}…`);
  let journal;
  let paymentProof;
  try {
    paymentProof = await payX402RailWithWallet({
      rail, paymentId: quote.paymentId, preferredAccount, expectedPayer,
      onStatus: msg => onStatus?.(`2/4 ${msg}`),
      beforeSend: async (payer, priceAtomic) => {
        const { reviewCheckout } = await import('./checkout-review.js');
        const { beginOrder, localOrders } = await import('./browser-orders.js');
        const { readGlobalWalletSession, saveGlobalWalletSession } = await import('./wallet-session.js?v=6.0.0-wc3');
        const prior = localOrders([payer]).find(o => o.slug === slug && o.status !== 'delivered');
        if (prior) throw new Error(`Check original order ${prior.orderId} in Your orders. Do not pay again.`);
        await reviewCheckout({ origin: cleanOrigin, slug, quote, rail, payer, priceAtomic });
        const field = rail.network.startsWith('ccd:') ? 'concordiumAddress'
          : rail.network.startsWith('eip155:') ? 'evmAddress' : 'solanaAddress';
        const curSaved = readGlobalWalletSession();
        if (String(curSaved[field] || '').toLowerCase() !== String(payer || '').toLowerCase()) {
          saveGlobalWalletSession({
            [field]: payer,
            ...(field === 'concordiumAddress' ? { concordiumDid: `did:ccd:${concordiumChainId(rail.network).slice(4)}:${payer}` } : {}),
          });
        }
        journal = beginOrder({ orderId: quote.paymentId, slug, network: rail.network, payer, origin: cleanOrigin });
      },
      onBroadcast: hash => journal.broadcast(hash),
    });
    journal.confirmed();
  } catch (error) {
    if (!journal) throw error;
    if (error?.code === 4001 || error?.code === 'ACTION_REJECTED') journal.rejected();
    else throw new Error(`Check original order ${quote.paymentId} in Your orders. Do not pay again.`);
    throw error;
  }
  paymentProof.paymentIdentifier = quote.paymentId;
  try {
    onStatus?.(`3/4 Payment finalized on-chain (${paymentProof.txHash.slice(0, 12)}…) — verifying on server & invoking live AI agent…`);
    const invokeRes = await fetch(`${cleanOrigin}/x402/services/${encodeURIComponent(slug)}/invoke`, {
      method: 'POST', redirect: 'error',
      headers: {
        'content-type': 'application/json',
        'payment-signature': JSON.stringify(paymentProof),
        'x-payment-identifier': quote.paymentId,
      },
      body: JSON.stringify({ input, expectedRevision: quote.listingRevision, expectedDisclosureDigest: quote.disclosureDigest }),
    });
    const invokeData = await invokeRes.json().catch(() => ({}));
    if (invokeRes.status !== 200 || !invokeData?.ok || !invokeData.deliveryReceipt) {
      throw new Error(invokeData?.error || `Service execution failed (HTTP ${invokeRes.status}). Tx: ${paymentProof.txHash}`);
    }
    const { verifyDirectDelivery } = await import('./orders-client.js?review=38');
    const digest = await verifyDirectDelivery(invokeData, {
      orderId: quote.paymentId, slug, network: rail.network,
      txHash: paymentProof.txHash, payer: paymentProof.payer,
    });
    journal.delivered(digest);
    onStatus?.(`4/4 ✓ Delivered! Verified on-chain tx ${paymentProof.txHash.slice(0, 12)}…`);

    return {
      quote,
      rail,
      paymentProof,
      result: invokeData,
      explorerUrl: paymentProof.explorerUrl,
    };
  } catch {
    throw new Error(`Payment finalized. Check original order ${quote.paymentId} in Your orders. Do not pay again.`);
  }
}
