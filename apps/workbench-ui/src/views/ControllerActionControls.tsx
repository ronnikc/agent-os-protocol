// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Live Viewport action dispatcher (presentational; all rules live in `../lib/controller-actions`).
 *
 * - Each action renders only the fields it accepts and sends only those (per-action drafts).
 * - The controller's capability kind (live / simulated / recording-only / unavailable) is shown
 *   before the first action; actions the running backend cannot perform are disabled, and every
 *   disabled control explains why (`title` + `aria-describedby`).
 */

import { Send } from 'lucide-react';
import {
  ACTIONS_BY_CONTROLLER,
  CAPABILITY_KIND_LABELS,
  actionAvailability,
  actionFields,
  buildControllerAction,
  describeCapability,
  readField,
  type ActionDrafts,
  type ActionFieldName,
  type BuiltControllerAction,
  type ControllerCapabilityView,
  type ControllerKind,
} from '../lib/controller-actions';

export interface ControllerActionControlsProps {
  idPrefix: string;
  /** Controllers enabled in the selected session. */
  controllers: readonly ControllerKind[];
  controller: ControllerKind;
  action: string;
  drafts: ActionDrafts;
  /** Capability of each of the session's controllers on its backend (`null` = not loaded yet). */
  capabilities: Partial<Record<ControllerKind, ControllerCapabilityView | null>>;
  allowedOrigins: readonly string[];
  appAllowlist: readonly string[];
  /** Why the session cannot dispatch right now (no grant, taken over, disconnected…), or null. */
  sessionBlock: string | null;
  loading: boolean;
  saving: boolean;
  lastResult?: string | null;
  onControllerChange: (controller: ControllerKind) => void;
  onActionChange: (action: string) => void;
  onFieldChange: (name: ActionFieldName, value: string) => void;
  onDispatch: (input: BuiltControllerAction) => void;
}

const inputClass = 'wb-input w-full';

export function ControllerActionControls(props: ControllerActionControlsProps) {
  const { idPrefix, controllers, controller, action, drafts, capabilities, sessionBlock, loading, saving } = props;
  const cap = capabilities[controller] ?? null;
  const availability = actionAvailability(cap, action);
  const built = buildControllerAction(controller, action, drafts, { allowedOrigins: props.allowedOrigins, appAllowlist: props.appAllowlist });
  const capabilityId = `${idPrefix}-capability`;
  const blockedId = `${idPrefix}-blocked`;
  const errorsId = `${idPrefix}-errors`;
  const blocked = sessionBlock ?? (availability.enabled ? null : availability.reason ?? 'This action is not available.');
  const fields = actionFields(controller, action);
  const describedBy = blocked ? blockedId : !built.ok ? errorsId : undefined;

  return (
    <form
      className="space-y-2"
      aria-labelledby={`${idPrefix}-heading`}
      data-testid="controller-action-form"
      onSubmit={(e) => {
        e.preventDefault();
        // Re-entry guard instead of disabling while saving, so keyboard focus stays on the button.
        if (!blocked && built.ok && !saving && !loading) props.onDispatch(built.input);
      }}
    >
      <h4 id={`${idPrefix}-heading`} className="text-xs font-semibold">Dispatch a controller action</h4>
      <p id={capabilityId} className={`text-[11px] ${cap?.kind === 'live' ? 'wb-muted' : 'wb-text-warn'}`} data-capability-kind={cap?.kind ?? 'unknown'}>
        <span className="capitalize">{controller}</span> controller: {describeCapability(cap)}
      </p>
      <div className="grid grid-cols-2 gap-2">
        <label className="flex flex-col gap-1 text-xs">
          <span className="wb-muted text-[11px]">Controller</span>
          <select
            id={`${idPrefix}-controller`}
            className={inputClass}
            value={controller}
            aria-describedby={capabilityId}
            onChange={(e) => props.onControllerChange(e.target.value as ControllerKind)}
          >
            {controllers.map((c) => {
              const k = capabilities[c]?.kind;
              return (
                <option key={c} value={c} data-capability-kind={k ?? 'unknown'}>
                  {c}
                  {k ? ` — ${CAPABILITY_KIND_LABELS[k]}` : ''}
                </option>
              );
            })}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs">
          <span className="wb-muted text-[11px]">Action</span>
          <select
            id={`${idPrefix}-action`}
            className={inputClass}
            value={action}
            aria-describedby={blocked && !sessionBlock ? blockedId : capabilityId}
            onChange={(e) => props.onActionChange(e.target.value)}
          >
            {ACTIONS_BY_CONTROLLER[controller].map((a) => {
              const av = actionAvailability(cap, a);
              return (
                <option key={a} value={a} disabled={!av.enabled && a !== action} data-action={a} data-enabled={av.enabled ? 'true' : 'false'}>
                  {a}
                  {av.enabled ? '' : ' (unavailable)'}
                </option>
              );
            })}
          </select>
        </label>
      </div>
      {fields.length > 0 && (
        <div className="grid grid-cols-2 gap-2">
          {fields.map((f) => {
            const id = `${idPrefix}-field-${f.name}`;
            return (
              <label key={`${controller}.${action}.${f.name}`} className={`flex flex-col gap-1 text-xs${f.name === 'text' || f.name === 'url' ? ' col-span-2' : ''}`}>
                <span className="wb-muted text-[11px]">
                  {f.label}
                  {f.required ? ' (required)' : ''}
                </span>
                <input
                  id={id}
                  name={f.name}
                  className={inputClass}
                  value={readField(drafts, controller, action, f.name)}
                  placeholder={f.placeholder}
                  aria-required={f.required}
                  title={f.hint}
                  onChange={(e) => props.onFieldChange(f.name, e.target.value)}
                />
              </label>
            );
          })}
        </div>
      )}
      {blocked && (
        <p id={blockedId} className="wb-text-warn text-[11px]" data-testid="controller-action-blocked">
          {blocked}
        </p>
      )}
      {!built.ok && (
        <ul id={errorsId} className="wb-muted list-disc pl-5 text-[11px]" data-testid="controller-action-errors">
          {built.errors.map((e) => <li key={e}>{e}</li>)}
        </ul>
      )}
      <div className="flex items-center justify-end gap-2">
        <button
          type="submit"
          className="wb-btn wb-btn-accent"
          data-testid="controller-action-dispatch"
          disabled={loading || Boolean(blocked) || !built.ok}
          title={blocked ?? (built.ok ? undefined : built.errors.join(' '))}
          aria-describedby={describedBy}
          aria-busy={saving}
        >
          <Send size={12} aria-hidden="true" /> {saving ? 'Dispatching…' : 'Dispatch'}
        </button>
      </div>
      {props.lastResult && <p className="wb-muted font-mono text-[11px]" aria-label="Last action result">{props.lastResult}</p>}
    </form>
  );
}
