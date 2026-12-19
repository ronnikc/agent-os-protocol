// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { useCallback, useEffect, useRef, useState } from 'react';
import { KeyRound, ShieldCheck } from 'lucide-react';
import { OPERATOR_PAIR_PATH, describeApiError, getOperatorStatus, pairOperator } from '../api';

/** True when the SPA was opened on the pairing route (`/workbench/pair`). */
export function isOperatorPairRoute(pathname: string): boolean {
  return pathname.replace(/\/+$/, '') === OPERATOR_PAIR_PATH;
}

/** Read `#code=…` and immediately strip the fragment from the address bar and history entry. */
function takeCodeFromFragment(): string | null {
  const hash = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : window.location.hash;
  const code = new URLSearchParams(hash).get('code');
  if (window.location.hash) window.history.replaceState(null, '', OPERATOR_PAIR_PATH);
  return code && code.trim() ? code.trim() : null;
}

// Module-level guard: the code is single-use, so it is posted at most once per page load
// (React StrictMode double-invokes effects in development).
let pairingCode: string | null | undefined;

type PairState =
  | { kind: 'pairing' }
  | { kind: 'paired' }
  | { kind: 'no-code'; alreadyPaired: boolean | null }
  | { kind: 'error'; message: string };

/** Full-page pairing route: consumes the fragment once, POSTs it and explains the result. */
export function OperatorPairPage() {
  const [state, setState] = useState<PairState>({ kind: 'pairing' });

  useEffect(() => {
    if (pairingCode === undefined) pairingCode = takeCodeFromFragment();
    const code = pairingCode;
    const ctrl = new AbortController();
    if (!code) {
      getOperatorStatus(ctrl.signal)
        .then((st) => setState({ kind: 'no-code', alreadyPaired: st.paired }))
        .catch(() => setState({ kind: 'no-code', alreadyPaired: null }));
      return () => ctrl.abort();
    }
    pairingCode = null; // consumed: never re-posted
    pairOperator(code)
      .then(() => setState({ kind: 'paired' }))
      .catch((err: unknown) => setState({ kind: 'error', message: describeApiError(err) }));
    return () => ctrl.abort();
  }, []);

  return (
    <main className="flex min-h-screen items-center justify-center p-6">
      <section className="wb-panel w-full max-w-lg rounded-xl border p-6" aria-labelledby="operator-pair-heading" aria-live="polite">
        <h1 id="operator-pair-heading" className="flex items-center gap-2 text-base font-semibold">
          <KeyRound size={16} aria-hidden="true" />
          Pair this browser as the human operator
        </h1>
        {state.kind === 'pairing' && <p className="wb-muted mt-3 text-sm">Pairing with the local Panel…</p>}
        {state.kind === 'paired' && (
          <>
            <p className="wb-alert wb-alert-success mt-3 flex items-center gap-2 text-sm">
              <ShieldCheck size={14} aria-hidden="true" />
              This browser is paired. Start Session, Lite confirmations, Hand Back, allowlist widening and audit deletion now work here.
            </p>
            <p className="wb-muted mt-2 text-xs">The pairing link is single use and has been consumed; the code was removed from the address bar.</p>
            <a className="wb-btn mt-4 inline-flex" href="/workbench/">Open the Workbench</a>
          </>
        )}
        {state.kind === 'error' && (
          <>
            <p role="alert" className="wb-alert wb-alert-danger mt-3 text-sm">Pairing failed: {state.message}</p>
            <PairInstructions />
          </>
        )}
        {state.kind === 'no-code' && (
          <>
            {state.alreadyPaired ? (
              <p className="wb-alert wb-alert-success mt-3 text-sm">This browser is already paired with this Panel run.</p>
            ) : (
              <p role="alert" className="wb-alert wb-alert-warn mt-3 text-sm">No pairing code was found in the link.</p>
            )}
            <PairInstructions />
          </>
        )}
      </section>
    </main>
  );
}

function PairInstructions() {
  return (
    <div className="wb-muted mt-3 space-y-1 text-xs">
      <p>
        When the Panel starts it prints a single-use pairing link (valid for 10 minutes) in the terminal you started it from. Open that
        exact link in this browser. Agents cannot fetch the link from the Panel: it is only ever written to that terminal.
      </p>
      <p>To print a new link, restart the Panel (on macOS/Linux you can also run the <code>kill -USR2 &lt;pid&gt;</code> command it shows).</p>
      <p>
        <a className="wb-link-btn" href="/workbench/">Back to the Workbench</a>
      </p>
    </div>
  );
}

/** Whether this browser holds a current operator session (`null` while unknown). A stale stored secret is cleared. */
export function useOperatorStatus(): { paired: boolean | null; refresh: () => Promise<void> } {
  const [paired, setPaired] = useState<boolean | null>(null);
  const seq = useRef(0);
  const refresh = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const st = await getOperatorStatus();
      if (mine === seq.current) setPaired(st.paired);
    } catch {
      if (mine === seq.current) setPaired(null);
    }
  }, []);
  useEffect(() => {
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refresh]);
  return { paired, refresh };
}

/** Banner shown in the Live Viewport while this browser is not paired. */
export function OperatorPairingNotice({ paired, onRecheck }: { paired: boolean | null; onRecheck: () => void }) {
  if (paired === true) return null;
  return (
    <div id="operator-pairing-notice" role="status" className="wb-alert wb-alert-warn mt-3 text-xs">
      <p className="flex items-center gap-2 font-semibold">
        <KeyRound size={13} aria-hidden="true" />
        {paired === null ? 'Operator pairing status unknown' : 'Pair this browser to act as the human operator'}
      </p>
      <p className="mt-1">
        Start Session, Lite confirmations, Hand Back, allowlist widening and audit deletion need a paired browser. Open the single-use pairing
        link the Panel printed in its terminal (<code>http://127.0.0.1:&lt;port&gt;{OPERATOR_PAIR_PATH}#code=…</code>), or attach a trusted-signer
        DecisionReceipt bound to a fresh nonce. Take Over and Emergency Kill always work without pairing.
      </p>
      <button type="button" className="wb-link-btn mt-1" onClick={onRecheck}>
        Check again
      </button>
    </div>
  );
}
