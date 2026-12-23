// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Phase 38 Sprint 38.0.7 — Shared Orders, Orthogonal Payment/Delivery/Recovery State Machine
 * & Buyer-Only Delivery Recovery (`apps/website/shared/orders-client.js`).
 *
 * Security & UX invariants:
 *  - Separates `paymentStatus`, `deliveryStatus`, and `recoveryStatus` orthogonally.
 *  - NEVER offers or triggers a replacement payment when `paymentStatus` is `submitted_uncertain` or `finalized`.
 *  - Recovers buyer deliverables at `0 CCD` additional cost via authenticated header-only Bearer proof.
 *  - Handles `202` delayed-hold cleanly with calm amber banner + secret-free support reference.
 *  - Handles `404` sponsor/unauthorized denial fail-closed.
 *  - Uses `textContent` / DOM builders strictly (zero `innerHTML` injection).
 */

export const PAYMENT_STATUSES = Object.freeze({
  UNPAID: 'unpaid',
  SUBMITTED_UNCERTAIN: 'submitted_uncertain',
  FINALIZED: 'finalized',
  FAILED_BEFORE_SUBMIT: 'failed_before_submit',
});

export const DELIVERY_STATUSES = Object.freeze({
  NOT_STARTED: 'not_started',
  PENDING: 'pending',
  DELAYED_HOLD: 'delayed_hold',
  DELIVERED: 'delivered',
});

export const RECOVERY_STATUSES = Object.freeze({
  NONE: 'none',
  RECONCILING: 'reconciling',
  AVAILABLE_BUYER_ONLY: 'available_buyer_only',
  DELAYED_HOLD: 'delayed_hold',
  COMPLETED: 'completed',
});

/**
 * R-23 defensive pagination unwrap for order lists across all 4 surfaces.
 */
export function unwrapOrdersResponse(payload) {
  if (Array.isArray(payload)) {
    return { orders: payload, total: payload.length };
  }
  if (Array.isArray(payload?.budgets)) {
    const orders = payload.budgets.flatMap(b => unwrapOrdersResponse(b.orders).orders);
    return { orders, total: orders.length };
  }
  const rawList = payload?.orders ?? payload?.data ?? payload?.items ?? [];
  const orders = Array.isArray(rawList) ? rawList : [];
  const total = Number.isFinite(Number(payload?.total)) ? Number(payload.total) : orders.length;
  return { orders, total };
}

/**
 * Projects any backend or local order record onto the orthogonal Phase 38 state machine
 * and Experience Lab screen (`waiting` | `recover` | `hold` | `done` | `unpaid`).
 */
export function deriveOrthogonalOrderState(order) {
  const status = String(order?.status || '').trim().toLowerCase();
  let paymentStatus = String(order?.paymentStatus || '').trim().toLowerCase();
  let deliveryStatus = String(order?.deliveryStatus || '').trim().toLowerCase();
  let recoveryStatus = String(order?.recoveryStatus || '').trim().toLowerCase();

  const refund = status === 'refunded' || status === 'refund_pending';
  if (refund || status === 'delayed_hold' || order?.settlement || order?.delivery?.artifactSha256) {
    paymentStatus = PAYMENT_STATUSES.FINALIZED;
  }
  if (!paymentStatus) {
    if (status === 'delivered' || status === 'settled' || status === 'paid_delivery_pending') {
      paymentStatus = PAYMENT_STATUSES.FINALIZED;
    } else if (status === 'submitted' || status === 'recovery_pending' || status === 'submitted_uncertain') {
      paymentStatus = PAYMENT_STATUSES.SUBMITTED_UNCERTAIN;
    } else if (status === 'failed_before_submit' || status === 'rejected' || status === 'cancelled') {
      paymentStatus = PAYMENT_STATUSES.FAILED_BEFORE_SUBMIT;
    } else if (['quoted', 'reserved', 'approval_pending', 'authorized', 'unpaid', 'denied', 'expired'].includes(status)) {
      paymentStatus = PAYMENT_STATUSES.UNPAID;
    } else {
      paymentStatus = PAYMENT_STATUSES.SUBMITTED_UNCERTAIN;
    }
  }

  if (paymentStatus !== 'finalized' && (order?.submissionAttempt || order?.txHash || status === 'submitted')) {
    paymentStatus = PAYMENT_STATUSES.SUBMITTED_UNCERTAIN;
  }
  if (!deliveryStatus) {
    if (status === 'delivered') deliveryStatus = DELIVERY_STATUSES.DELIVERED;
    else if (order?.delayedHold || status === 'delayed_hold') deliveryStatus = DELIVERY_STATUSES.DELAYED_HOLD;
    else if (paymentStatus === PAYMENT_STATUSES.FINALIZED) deliveryStatus = DELIVERY_STATUSES.PENDING;
    else deliveryStatus = DELIVERY_STATUSES.NOT_STARTED;
  }

  if (!recoveryStatus) {
    if (paymentStatus === PAYMENT_STATUSES.SUBMITTED_UNCERTAIN) {
      recoveryStatus = RECOVERY_STATUSES.RECONCILING;
    } else if (paymentStatus === PAYMENT_STATUSES.FINALIZED && deliveryStatus === DELIVERY_STATUSES.DELAYED_HOLD) {
      recoveryStatus = RECOVERY_STATUSES.DELAYED_HOLD;
    } else if (paymentStatus === PAYMENT_STATUSES.FINALIZED && deliveryStatus !== DELIVERY_STATUSES.DELIVERED) {
      recoveryStatus = RECOVERY_STATUSES.AVAILABLE_BUYER_ONLY;
    } else if (paymentStatus === PAYMENT_STATUSES.FINALIZED && deliveryStatus === DELIVERY_STATUSES.DELIVERED) {
      recoveryStatus = RECOVERY_STATUSES.COMPLETED;
    } else {
      recoveryStatus = RECOVERY_STATUSES.NONE;
    }
  }

  // Never allow offering or triggering a second payment once broadcast is uncertain or finalized!
  const canOfferPayAgain = ['quoted', 'unpaid', 'failed_before_submit'].includes(status)
    && ['unpaid', 'failed_before_submit'].includes(paymentStatus);

  let labScreen = 'unpaid';
  if (paymentStatus === PAYMENT_STATUSES.SUBMITTED_UNCERTAIN) labScreen = 'waiting';
  else if (recoveryStatus === RECOVERY_STATUSES.DELAYED_HOLD) labScreen = 'hold';
  else if (recoveryStatus === RECOVERY_STATUSES.AVAILABLE_BUYER_ONLY) labScreen = 'recover';
  else if (deliveryStatus === DELIVERY_STATUSES.DELIVERED) labScreen = 'done';

  if (refund) labScreen = status;
  const orderId = String(order?.orderId || order?.orderRef || 'order-unknown').trim();
  const supportReference = String(order?.supportReference || `SUP-${orderId.slice(0, 12).toUpperCase()}`);

  return {
    orderId,
    status,
    direct: Boolean(order?.direct),
    network: order?.network,
    origin: order?.origin,
    slug: order?.slug,
    payer: order?.payerAddress || order?.payer,
    artifactSha256: order?.delivery?.artifactSha256 || order?.artifactSha256 || '',
    serviceTitle: String(order?.serviceTitle || order?.serviceSlug || order?.quote?.serviceSlug || order?.slug || 'Agent Service'),
    paymentStatus,
    deliveryStatus,
    recoveryStatus,
    canOfferPayAgain,
    labScreen,
    txHash: String(order?.txHash || order?.submissionAttempt?.txHash || order?.settlement?.txHash || ''),
    artifactId: String(order?.artifactId || ''),
    recoveryChargeDisplay: '0 CCD',
    transferCount: order?.transferCount,
    providerRunCount: order?.providerRunCount,
    supportReference,
  };
}

/**
 * Shared read-only reconciliation & buyer-only `0 CCD` recovery client.
 */
export function createSharedOrderRecoveryClient({
  fetchImpl = globalThis.fetch?.bind(globalThis),
  lobbyOrigin = 'https://lobby.agent-os-protocol.com',
  getAuthHeaders = () => ({}),
} = {}) {
  const base = String(lobbyOrigin || '').replace(/\/+$/, '');
  const safeFetch = fetchImpl;

  return {
    async listOrders() {
      const res = await safeFetch(`${base}/api/v1/spend-control/budgets`, {
        method: 'GET', redirect: 'error', cache: 'no-store',
        headers: { accept: 'application/json', ...getAuthHeaders() },
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(json?.error || `Could not load orders (HTTP ${res.status}).`);
      }
      if (!Array.isArray(json.budgets) && !Array.isArray(json.orders) && !Array.isArray(json.data) && !Array.isArray(json.items) && !Array.isArray(json)) {
        throw new Error('Order history unavailable. Reconnect your buyer account.');
      }
      const { orders, total } = unwrapOrdersResponse(json);
      return { orders: orders.map(deriveOrthogonalOrderState), total };
    },

    async reconcileOrder(orderId) {
      const cleanId = encodeURIComponent(String(orderId || '').trim());
      if (!cleanId) throw new Error('ORDER_ID_REQUIRED: Order reference is required to reconcile.');
      const res = await safeFetch(`${base}/api/v1/spend-control/orders/${cleanId}`, {
        method: 'GET', redirect: 'error', cache: 'no-store',
        headers: { accept: 'application/json', ...getAuthHeaders() },
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(json?.error || `Order status check failed (HTTP ${res.status}).`);
      }
      return deriveOrthogonalOrderState(json.order || json);
    },

    async downloadOrder(order) {
      if (!order.orderId || !order.artifactSha256) throw new Error('No private result for this order yet.');
      const res = await safeFetch(`${base}/api/v1/spend-control/orders/${encodeURIComponent(order.orderId)}/artifact`, {
        method: 'GET', redirect: 'error', cache: 'no-store', headers: getAuthHeaders(),
      });
      if (res.status === 202) throw new Error(`Result delayed. Keep reference ${order.supportReference}. Do not pay again.`);
      if (res.status !== 200) throw new Error('Original result unavailable. Check your buyer session.');
      return verifiedBytes(new Uint8Array(await res.arrayBuffer()), order.artifactSha256);
    },

    async recoverBuyerArtifact({ artifactId, bearerToken, callerRole = 'buyer' }) {
      const cleanId = encodeURIComponent(String(artifactId || '').trim());
      if (!cleanId) throw new Error('ARTIFACT_ID_REQUIRED: Artifact identifier is required.');
      const headers = {
        ...getAuthHeaders(),
        'x-agent-os-caller-role': String(callerRole || 'buyer'),
      };
      if (bearerToken) headers.authorization = `Bearer ${bearerToken}`;
      const res = await safeFetch(`${base}/x402/artifacts/${cleanId}`, {
        method: 'GET', redirect: 'error', cache: 'no-store',
        headers,
      });

      if (res.status === 404) {
        return {
          ok: false,
          status: 404,
          code: 'BUYER_ONLY_ACCESS_DENIED',
          recoveryChargeDisplay: '0 CCD',
          error: 'Deliverable is available only to the authenticated buyer.',
        };
      }
      if (res.status === 202) {
        const holdJson = await res.json().catch(() => ({}));
        return {
          ok: false,
          status: 202,
          code: 'DELIVERY_DELAYED_HOLD',
          paymentStatus: PAYMENT_STATUSES.FINALIZED,
          deliveryStatus: DELIVERY_STATUSES.DELAYED_HOLD,
          recoveryStatus: RECOVERY_STATUSES.DELAYED_HOLD,
          canOfferPayAgain: false,
          recoveryChargeDisplay: '0 CCD',
          supportReference: String(holdJson?.supportReference || `HOLD-${cleanId.slice(0, 10).toUpperCase()}`),
          error: holdJson?.error || 'Payment confirmed, result delayed. Do not pay again — check back shortly.',
        };
      }
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson?.error || `Artifact recovery failed (HTTP ${res.status}).`);
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (!bytes.length) throw new Error('Empty result. Keep your original order reference.');
      return {
        ok: true,
        status: 200,
        bytes,
        contentType: res.headers?.get?.('content-type') || 'application/octet-stream',
        sha256: res.headers?.get?.('x-agent-os-artifact-sha256') || '',
        recoveryChargeDisplay: '0 CCD',
        providerRerun: false,
      };
    },
  };
}

/**
 * Phase 42 A31: Produces a sanitized, secret-free JSON receipt that keeps payment settlement,
 * delivery completion, support-case status, and confirmed credits strictly distinct.
 */
export function buildSanitizedOrderReceipt(rawOrder) {
  const o = deriveOrthogonalOrderState(rawOrder);
  const supportStatus = o.status === 'refunded'
    ? 'confirmed_credit'
    : o.status === 'refund_pending'
      ? 'support_request_open'
      : 'none';
  return {
    schema: 'agent-os-sanitized-order-receipt/v1',
    orderId: o.orderId,
    serviceTitle: o.serviceTitle,
    network: o.network || '',
    paymentStatus: o.paymentStatus,
    deliveryStatus: o.deliveryStatus,
    recoveryStatus: o.recoveryStatus,
    supportStatus,
    confirmedCredit: supportStatus === 'confirmed_credit',
    supportReference: o.supportReference,
    txHash: o.txHash,
    artifactSha256: o.artifactSha256,
    recoveryChargeDisplay: o.recoveryChargeDisplay,
    exportedAt: new Date().toISOString(),
  };
}

/**
 * Renders the shared Experience Lab Orders panel cleanly into any surface mount using safe DOM APIs.
 */
export function renderSharedOrdersPanel(mountEl, { orders = [], total, onCheckStatus, onRecoverArtifact, onExportReceipt } = {}) {
  if (!mountEl || typeof document === 'undefined') return;
  mountEl.textContent = '';

  const header = document.createElement('div');
  header.style.display = 'flex';
  header.style.justifyContent = 'space-between';
  header.style.alignItems = 'center';
  header.style.gap = '10px';
  header.style.flexWrap = 'wrap';

  const headingWrap = document.createElement('div');
  const eyebrow = document.createElement('span');
  eyebrow.className = 'p38-eyebrow';
  eyebrow.textContent = 'Shared Orders & Recovery';
  const h2 = document.createElement('h2');
  h2.className = 'p38-h2';
  const count = Number.isFinite(Number(total)) ? Number(total) : orders.length;
  h2.textContent = `Your orders (${count})`;
  headingWrap.appendChild(eyebrow);
  headingWrap.appendChild(h2);
  header.appendChild(headingWrap);
  mountEl.appendChild(header);

  const statusLive = document.createElement('div');
  statusLive.className = 'p38-muted';
  statusLive.setAttribute('role', 'status');
  statusLive.setAttribute('aria-live', 'polite');
  statusLive.style.marginBottom = '10px';
  mountEl.appendChild(statusLive);

  if (orders.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'p38-muted';
    empty.textContent = 'No paid orders yet. Free previews and Browse-Only exploration cost $0.';
    mountEl.appendChild(empty);
    return;
  }

  for (const raw of orders) {
    const o = deriveOrthogonalOrderState(raw);
    const box = document.createElement('div');
    box.style.overflowWrap = 'anywhere';
    box.className = o.labScreen === 'hold' || o.labScreen === 'waiting' ? 'p38-hold' : 'p38-inside';
    box.style.marginTop = '10px';

    const title = document.createElement('h3');
    title.className = 'p38-h3';
    if (o.labScreen === 'waiting') title.textContent = `${o.orderId} · Checking payment after disconnect`;
    else if (o.labScreen === 'recover') title.textContent = `${o.orderId} · Paid. Delivery pending. Do not pay again.`;
    else if (o.labScreen === 'hold') title.textContent = `${o.orderId} · Payment confirmed, result delayed`;
    else if (o.labScreen === 'done') title.textContent = `${o.orderId} · Delivered (${o.serviceTitle})`;
    else title.textContent = `${o.orderId} · ${o.serviceTitle} · ${o.status.replaceAll('_', ' ')}`;
    box.appendChild(title);

    const summary = document.createElement('p');
    summary.style.margin = '4px 0 8px';
    summary.textContent =
      o.labScreen === 'done' && Number.isInteger(o.transferCount) && Number.isInteger(o.providerRunCount)
        ? `${o.transferCount} transfer · ${o.providerRunCount} provider run · ${o.recoveryChargeDisplay} recovery charge`
        : `Payment · ${o.paymentStatus.replaceAll('_', ' ')}   |   Delivery · ${o.deliveryStatus.replaceAll('_', ' ')}   |   Recovery · ${o.recoveryStatus.replaceAll('_', ' ')}`;
    box.appendChild(summary);

    const actions = document.createElement('div');
    actions.style.display = 'flex';
    actions.style.gap = '8px';
    actions.style.flexWrap = 'wrap';

    if (onCheckStatus && o.labScreen !== 'done') {
      const checkBtn = document.createElement('button');
      checkBtn.type = 'button';
      checkBtn.className = 'p38-btn-secondary';
      checkBtn.textContent = 'Check original order';
      checkBtn.addEventListener('click', async () => {
        checkBtn.disabled = true;
        checkBtn.setAttribute('aria-busy', 'true');
        try {
          await onCheckStatus(o);
          statusLive.textContent = `Checked original order ${o.orderId}. No new payment initiated.`;
        } catch (err) {
          statusLive.textContent = err instanceof Error ? err.message : String(err);
        } finally {
          checkBtn.disabled = false;
          checkBtn.removeAttribute('aria-busy');
        }
      });
      actions.appendChild(checkBtn);
    }

    if (onRecoverArtifact && ['recover', 'done'].includes(o.labScreen) && (o.artifactId || o.artifactSha256 || o.direct)) {
      const recBtn = document.createElement('button');
      recBtn.type = 'button';
      recBtn.className = 'p38-btn-primary';
      recBtn.textContent = 'Recover result (0 CCD)';
      recBtn.addEventListener('click', async () => {
        recBtn.disabled = true;
        recBtn.setAttribute('aria-busy', 'true');
        try {
          await onRecoverArtifact(o);
          statusLive.textContent = `Recovered original bytes for ${o.orderId} at 0 CCD.`;
        } catch (err) {
          statusLive.textContent = err instanceof Error ? err.message : String(err);
        } finally {
          recBtn.disabled = false;
          recBtn.removeAttribute('aria-busy');
        }
      });
      actions.appendChild(recBtn);
    }
    const receiptBtn = document.createElement('button');
    receiptBtn.type = 'button';
    receiptBtn.className = 'p38-btn-secondary';
    receiptBtn.textContent = 'Export sanitized receipt';
    receiptBtn.addEventListener('click', async () => {
      if (receiptBtn.disabled) return;
      receiptBtn.disabled = true;
      try {
        const receipt = buildSanitizedOrderReceipt(o);
        if (typeof onExportReceipt === 'function') {
          await onExportReceipt(receipt, o);
        } else if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
          const blob = new Blob([JSON.stringify(receipt, null, 2)], { type: 'application/json;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `${o.orderId.replace(/[^a-zA-Z0-9_-]/g, '_')}-receipt.json`;
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 5000);
        } else {
          statusLive.textContent = 'Receipt export is unavailable in this browser. Keep your order reference.';
          return;
        }
        statusLive.textContent = `Started receipt export for ${o.orderId}.`;
      } catch {
        statusLive.textContent = 'Could not export the receipt. Keep your order reference and try again.';
      } finally {
        receiptBtn.disabled = false;
      }
    });
    actions.appendChild(receiptBtn);
    box.appendChild(actions);

    const details = document.createElement('details');
    details.className = 'p38-details';
    details.style.marginTop = '8px';
    const sum = document.createElement('summary');
    sum.textContent = 'Transaction & support reference';
    const refP = document.createElement('div');
    refP.className = 'p38-code';
    refP.textContent = `Support ref: ${o.supportReference}${o.txHash ? ` · txHash: ${o.txHash}` : ''}`;
    details.appendChild(sum);
    details.appendChild(refP);
    box.appendChild(details);

    mountEl.appendChild(box);
  }
}

// Use the same receipt checks on initial delivery and on a later buyer recovery.
export async function verifyDirectDelivery(result, order) {
  const receipt = result?.deliveryReceipt;
  const output = result?.output;
  const digest = receipt?.outputSha256;
  const canonical = value => /^(ccd|eip155):/.test(order.network) ? value?.toLowerCase() : value;
  const payer = value => order.network?.startsWith('eip155:') ? value?.toLowerCase() : value;
  if (!output || receipt?.dryRun !== false || receipt.serviceSlug !== order.slug ||
      receipt.paymentId !== order.orderId || receipt.network !== order.network ||
      !receipt.txHash || (order.txHash && canonical(receipt.txHash) !== canonical(order.txHash)) ||
      !receipt.payer || payer(receipt.payer) !== payer(order.payer) || !/^[a-f0-9]{64}$/i.test(digest) ||
      (order.artifactSha256 && order.artifactSha256 !== digest) || (output.sha256 && output.sha256 !== digest)) {
    throw new Error('Receipt does not match the original order. Do not pay again.');
  }
  if (output.privateArtifactId) {
    if (!output.privateAccessToken) throw new Error('Private result unavailable. Keep your order reference.');
  } else {
    await verifiedBytes(new TextEncoder().encode(output.text || ''), digest);
  }
  return digest;
}

export async function verifiedBytes(bytes, expected) {
  if (!bytes.length || !/^[a-f0-9]{64}$/i.test(expected)) throw new Error('Missing result or receipt.');
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const actual = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  if (actual !== expected.toLowerCase()) throw new Error('Result does not match the original receipt. Keep your order reference.');
  return bytes;
}
