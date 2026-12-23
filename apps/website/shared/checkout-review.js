// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { buildCheckoutReviewModel } from './phase38-storefront.js?review=38';

function ccd(value) {
  const units = String(value).padStart(7, '0');
  return units.slice(0, -6) + '.' + units.slice(-6) + ' CCD';
}

async function currentFee(origin, network, payer) {
  const params = new URLSearchParams({ network, address: payer });
  const res = await fetch(origin + '/api/v1/spend-control/concordium/account-state?' + params,
    { cache: 'no-store', redirect: 'error' });
  const data = await res.json();
  if (!res.ok || !data.ok || data.network !== network || data.address !== payer ||
      !/^\d+$/.test(String(data.simpleTransferFeeAtomic))) throw new Error('Cannot verify the network fee. Refresh the quote.');
  return BigInt(data.simpleTransferFeeAtomic);
}

export async function reviewCheckout({ origin, slug, quote, rail, payer, priceAtomic }) {
  const isCcd = rail.network.startsWith('ccd:') && rail.asset === 'CCD';
  const price = rail.amountDisplay + ' ' + rail.asset;
  if (!payer || !rail.payTo || !quote.expiresAt || priceAtomic <= 0n ||
      (rail.maxAmountRequired != null && String(priceAtomic) !== String(rail.maxAmountRequired))) {
    throw new Error('Incomplete or inconsistent payment terms. Refresh the quote.');
  }
  if (rail.sponsor || quote.sponsor) throw new Error('Sponsored checkout requires a separate, verified sponsor offer.');
  const fee = isCcd ? await currentFee(origin, rail.network, payer) : null;
  // A browser wallet chooses its own final network fee. Never invent a zero cap.
  const review = buildCheckoutReviewModel({
    payer, recipient: rail.payTo, servicePrice: price, expiresAt: quote.expiresAt,
    networkFeeCap: isCcd ? ccd(fee) + ' at handoff' : 'Set in your wallet',
    maxTotalExpenditure: isCcd ? ccd(priceAtomic + fee) : price + ' plus the fee shown in your wallet',
  });
  const dialog = document.createElement('dialog');
  dialog.className = 'p38-panel';
  dialog.style.cssText = 'background:#102036;color:#f6faff;width:min(92vw,510px);max-height:90dvh;overflow:auto;overflow-wrap:anywhere;margin:auto;box-sizing:border-box';
  dialog.setAttribute('aria-labelledby', 'checkout-title');
  function append(tag, value) {
    const el = document.createElement(tag);
    el.textContent = value;
    dialog.appendChild(el);
    return el;
  }
  append('h2', 'Review ' + (quote.service?.title || slug)).id = 'checkout-title';
  for (const [field, value] of [
    ['Payer', payer], ['Recipient', review.recipient], ['Network', rail.network],
    ['Service price', review.servicePrice], ['Network fee cap', review.networkFeeCap],
    ['Sponsor', review.sponsor], ['Maximum total', review.maxTotalExpenditure],
    ['Quote expires', new Date(quote.expiresAt).toLocaleString()],
  ]) {
    append('strong', field);
    append('div', value).style.marginBottom = '8px';
  }
  append('p', 'Check the final fee in your wallet. Decline there if the total increases. This review does not send funds.');
  const countdown = append('p', '');
  const error = append('p', '');
  error.setAttribute('role', 'alert');
  error.setAttribute('aria-live', 'assertive');
  const cancel = append('button', 'Decline');
  const confirm = append('button', 'Continue to wallet');
  cancel.type = confirm.type = 'button';
  cancel.className = 'p38-btn-secondary';
  confirm.className = 'p38-btn-primary';
  const deadline = Date.parse(quote.expiresAt);
  function tick() {
    const remaining = Math.ceil((deadline - Date.now()) / 1000);
    countdown.textContent = remaining > 0 ? 'Expires in ' + remaining + ' seconds' : '';
    if (remaining <= 0) {
      confirm.disabled = true;
      error.textContent = 'Quote expired. Close and request a fresh review.';
    }
  }
  const prior = document.activeElement;
  document.body.appendChild(dialog);
  const timer = setInterval(tick, 500);
  try {
    tick();
    const accepted = await new Promise(resolve => {
      dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirmed'), { once: true });
      cancel.onclick = () => dialog.close('declined');
      confirm.onclick = () => { confirm.disabled = true; confirm.setAttribute('aria-busy', 'true'); dialog.close('confirmed'); };
      dialog.showModal();
      cancel.focus();
    });
    if (!accepted) throw new Error('Review declined. No payment requested.');
    if (isCcd && await currentFee(origin, rail.network, payer) > fee) throw new Error('Network fee increased. Review again.');
    if (Date.now() >= deadline) throw new Error('Quote expired. Review a new quote.');
  } finally {
    clearInterval(timer);
    dialog.remove();
    prior?.focus();
  }
}
