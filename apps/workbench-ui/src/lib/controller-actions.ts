// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Pure (DOM-free) Live Viewport action builder and capability helpers.
 *
 * The field rules mirror the controller validation in
 * `packages/browser-tools/src/target-controllers.ts` (`normalizeAction`), which is authoritative:
 * every action sends ONLY the fields it accepts, so switching from `type` to `screenshot` can never
 * carry stale text into a request. Each action keeps its own drafts; only the field every action of
 * a controller needs (browser URL, computer target, terminal command/args) is shared per controller.
 *
 * No imports: this module is also loaded by the Node verification suites (`verify-phase37-controller-capabilities`).
 */

export type ControllerKind = 'computer' | 'browser' | 'terminal';
export type ActionFieldName = 'url' | 'target' | 'command' | 'args' | 'selector' | 'text' | 'shortcut';

export const ACTIONS_BY_CONTROLLER: Readonly<Record<ControllerKind, readonly string[]>> = {
  terminal: ['exec'],
  browser: ['navigate', 'click', 'type', 'select', 'assert', 'screenshot'],
  computer: ['inspect_tree', 'screenshot', 'focus', 'click', 'type', 'shortcut', 'submit', 'delete'],
};

export interface ActionFieldSpec {
  name: ActionFieldName;
  label: string;
  required: boolean;
  /** `controller`: shared by every action of the controller; `action`: this action's own draft. */
  scope: 'controller' | 'action';
  placeholder?: string;
  hint?: string;
}

const SHARED_FIELDS: Readonly<Record<ControllerKind, readonly ActionFieldSpec[]>> = {
  browser: [{ name: 'url', label: 'URL', required: true, scope: 'controller', placeholder: 'https://example.org/', hint: 'https only, on one of the session’s allowed origins.' }],
  computer: [{ name: 'target', label: 'Target app / window', required: true, scope: 'controller', hint: 'Must be in the session app allowlist.' }],
  terminal: [
    { name: 'command', label: 'Command', required: true, scope: 'controller', placeholder: 'git' },
    { name: 'args', label: 'Arguments (space-separated)', required: false, scope: 'controller', placeholder: 'status --short' },
  ],
};

const selector = (required: boolean, label = 'CSS selector', placeholder = '#submit'): ActionFieldSpec => ({ name: 'selector', label: required ? label : `${label} (optional)`, required, scope: 'action', placeholder });
const element = (required: boolean): ActionFieldSpec =>
  selector(required, 'Element (accessible name or "x,y" window point)', 'Save  or  120,48');

const ACTION_FIELDS: Readonly<Record<string, readonly ActionFieldSpec[]>> = {
  'browser.navigate': [],
  'browser.screenshot': [],
  'browser.click': [selector(true)],
  'browser.type': [selector(true, 'CSS selector', '#email'), { name: 'text', label: 'Text to type', required: true, scope: 'action' }],
  'browser.select': [selector(true, 'CSS selector', '#plan'), { name: 'text', label: 'Option value or label', required: true, scope: 'action' }],
  'browser.assert': [
    selector(false, 'CSS selector', 'h1'),
    { name: 'text', label: 'Expected text (optional)', required: false, scope: 'action', hint: 'Checked inside the selector (or the page body).' },
  ],
  'computer.inspect_tree': [],
  'computer.screenshot': [],
  'computer.focus': [element(false)],
  'computer.click': [element(true)],
  'computer.type': [element(false), { name: 'text', label: 'Text to type', required: true, scope: 'action' }],
  'computer.shortcut': [{ name: 'shortcut', label: 'Key combination', required: true, scope: 'action', placeholder: 'ctrl+s' }],
  'computer.submit': [element(false)],
  'computer.delete': [element(false)],
  'terminal.exec': [],
};

export function isKnownAction(controller: ControllerKind, action: string): boolean {
  return ACTIONS_BY_CONTROLLER[controller].includes(action);
}

/** The fields the chosen action accepts, in display order (shared controller fields first). */
export function actionFields(controller: ControllerKind, action: string): readonly ActionFieldSpec[] {
  if (!isKnownAction(controller, action)) return [];
  return [...SHARED_FIELDS[controller], ...(ACTION_FIELDS[`${controller}.${action}`] ?? [])];
}

/** Drafts keyed `controller.*` (shared fields) or `controller.action` (that action's own fields). */
export type ActionDrafts = Readonly<Record<string, Readonly<Partial<Record<ActionFieldName, string>>>>>;

function draftKey(controller: ControllerKind, action: string, field: ActionFieldSpec): string {
  return field.scope === 'controller' ? `${controller}.*` : `${controller}.${action}`;
}

export function readField(drafts: ActionDrafts, controller: ControllerKind, action: string, name: ActionFieldName): string {
  const spec = actionFields(controller, action).find((f) => f.name === name);
  if (!spec) return '';
  return drafts[draftKey(controller, action, spec)]?.[name] ?? '';
}

/** Immutable update of one field of the chosen action (fields the action does not accept are ignored). */
export function writeField(drafts: ActionDrafts, controller: ControllerKind, action: string, name: ActionFieldName, value: string): ActionDrafts {
  const spec = actionFields(controller, action).find((f) => f.name === name);
  if (!spec) return drafts;
  const key = draftKey(controller, action, spec);
  return { ...drafts, [key]: { ...(drafts[key] ?? {}), [name]: value } };
}

export interface BuiltControllerAction {
  controller: ControllerKind;
  action: string;
  target?: string;
  url?: string;
  selector?: string;
  text?: string;
  shortcut?: string;
  command?: string;
  args?: string[];
}

export interface BuildContext {
  /** The session's https origin allowlist; a browser URL must be on it. */
  allowedOrigins?: readonly string[];
  /** The session's app allowlist; a computer target must be on it. */
  appAllowlist?: readonly string[];
}

export type BuildResult = { ok: true; input: BuiltControllerAction; errors: [] } | { ok: false; errors: string[] };

/** Validate a browser URL: absolute https, no credentials, on the session's allowed origins (when given). */
export function validateBrowserUrl(raw: string, allowedOrigins?: readonly string[]): string | null {
  const value = raw.trim();
  if (!value) return 'Enter the page URL.';
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return `'${value.slice(0, 80)}' is not an absolute URL (e.g. https://example.org/).`;
  }
  if (u.protocol !== 'https:') return 'The URL must use https.';
  if (u.username || u.password) return 'The URL must not contain credentials.';
  if (allowedOrigins && allowedOrigins.length > 0 && !allowedOrigins.includes(u.origin)) {
    return `${u.origin} is not one of this session’s allowed origins (${allowedOrigins.join(', ')}).`;
  }
  return null;
}

/**
 * Build the request body for the chosen action from its own drafts. Only fields the action accepts
 * are read, so a value typed for another action is never sent.
 */
export function buildControllerAction(controller: ControllerKind, action: string, drafts: ActionDrafts, ctx: BuildContext = {}): BuildResult {
  if (!isKnownAction(controller, action)) return { ok: false, errors: [`Unknown ${controller} action '${action}'.`] };
  const errors: string[] = [];
  const input: BuiltControllerAction = { controller, action };
  for (const f of actionFields(controller, action)) {
    const raw = readField(drafts, controller, action, f.name);
    // Typed text is sent verbatim; every other field is trimmed.
    const value = f.name === 'text' ? raw : raw.trim();
    if (!value) {
      if (f.required) errors.push(`${f.label.replace(/ \(optional\)$/, '')} is required for ${controller}.${action}.`);
      continue;
    }
    switch (f.name) {
      case 'url': {
        const problem = validateBrowserUrl(value, ctx.allowedOrigins);
        if (problem) errors.push(problem);
        else input.url = new URL(value).toString();
        break;
      }
      case 'target':
        if (ctx.appAllowlist && ctx.appAllowlist.length > 0 && !ctx.appAllowlist.some((a) => a.toLowerCase() === value.toLowerCase())) {
          errors.push(`'${value.slice(0, 64)}' is not in this session’s app allowlist (${ctx.appAllowlist.join(', ')}).`);
        } else input.target = value;
        break;
      case 'command':
        if (/\s/.test(value)) errors.push('Enter a single binary name as the command; put arguments in Arguments.');
        else input.command = value;
        break;
      case 'args':
        input.args = value.split(/\s+/).filter(Boolean);
        break;
      case 'selector':
        input.selector = value;
        break;
      case 'text':
        input.text = value;
        break;
      case 'shortcut':
        input.shortcut = value;
        break;
    }
  }
  if (controller === 'terminal' && input.command !== undefined && input.args === undefined) input.args = [];
  return errors.length > 0 ? { ok: false, errors } : { ok: true, input, errors: [] };
}

// ---------------------------------------------------------------------------
// Capabilities (from GET /api/controllers/capabilities)
// ---------------------------------------------------------------------------

export type CapabilityKind = 'live' | 'simulated' | 'recording-only' | 'unavailable';

export interface ActionCapabilityView {
  action: string;
  enabled: boolean;
  reason: string | null;
}

export interface ControllerCapabilityView {
  controller: ControllerKind;
  kind: CapabilityKind;
  driver: string;
  reason: string | null;
  actions: ActionCapabilityView[];
}

export interface BackendCapabilityView {
  targetBackend: string;
  configured: boolean;
  reason: string | null;
  controllers: ControllerCapabilityView[];
}

export const CAPABILITY_KIND_LABELS: Readonly<Record<CapabilityKind, string>> = {
  live: 'Live',
  simulated: 'Simulated — nothing executes',
  'recording-only': 'Recording only — nothing executes',
  unavailable: 'Unavailable',
};

export const CAPABILITIES_LOADING_REASON = 'Checking what this backend can really do…';

export function backendCapability(backends: readonly BackendCapabilityView[] | null | undefined, targetBackend: string): BackendCapabilityView | null {
  return backends?.find((b) => b.targetBackend === targetBackend) ?? null;
}

export function controllerCapability(
  backends: readonly BackendCapabilityView[] | null | undefined,
  targetBackend: string,
  controller: ControllerKind,
): ControllerCapabilityView | null {
  return backendCapability(backends, targetBackend)?.controllers.find((c) => c.controller === controller) ?? null;
}

/**
 * Is `action` enabled on this controller? Unknown capability (not loaded yet / failed) is treated as
 * disabled, never assumed live.
 */
export function actionAvailability(cap: ControllerCapabilityView | null | undefined, action: string): { enabled: boolean; reason: string | null } {
  if (!cap) return { enabled: false, reason: CAPABILITIES_LOADING_REASON };
  const a = cap.actions.find((x) => x.action === action);
  if (!a) return { enabled: false, reason: `The Panel does not report ${cap.controller}.${action}.` };
  return { enabled: a.enabled, reason: a.enabled ? a.reason : (a.reason ?? cap.reason ?? `${cap.controller}.${action} is not available.`) };
}

/** First enabled action of a controller (falls back to the first vocabulary action). */
export function firstEnabledAction(cap: ControllerCapabilityView | null | undefined, controller: ControllerKind): string {
  return ACTIONS_BY_CONTROLLER[controller].find((a) => actionAvailability(cap, a).enabled) ?? ACTIONS_BY_CONTROLLER[controller][0];
}

/** One line for a controller's capability: `Live · cdp`, `Unavailable — <reason>`. */
export function describeCapability(cap: ControllerCapabilityView | null | undefined): string {
  if (!cap) return CAPABILITIES_LOADING_REASON;
  const head = `${CAPABILITY_KIND_LABELS[cap.kind]}${cap.driver && cap.driver !== 'none' ? ` · ${cap.driver}` : ''}`;
  return cap.reason ? `${head} — ${cap.reason}` : head;
}
