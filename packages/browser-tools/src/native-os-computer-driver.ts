// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Native OS Computer Controller driver (`AGENT_OS_COMPUTER_DRIVER=native-os`).
 *
 * A real window/accessibility bridge per platform, driven only through fixed-argv child processes
 * (never a shell), each with a timeout, abort support and process(-group) kill:
 *  - Linux (X11): `xdotool` (focus, pointer, keyboard), `xprop` (window identity), optional
 *    ImageMagick `import` (window screenshot) and AT-SPI via `python3` + `gi.repository.Atspi`
 *    (accessibility tree, element-by-name). Wayland-only sessions are refused honestly.
 *  - macOS: `osascript -l JavaScript` (JXA: CoreGraphics window list, NSWorkspace front app,
 *    System Events accessibility, CGEvent input) and `screencapture -l`.
 *  - Windows: Windows PowerShell + `System.Windows.Automation` (UIAutomation) and user32 P/Invoke.
 *
 * The app/window allowlist is enforced against the REAL window identity the OS reports (X11
 * WM_CLASS + `/proc/<pid>/comm`, macOS owner process + bundle id, Windows process name) for the
 * window that is actually focused immediately before any input — never against a caller-supplied
 * name or a window title. A capability probe runs up front: when a required tool or OS permission
 * is missing the driver reports itself unavailable and the manager refuses `computer` sessions
 * with `501 COMPUTER_DRIVER_UNAVAILABLE` (sessions never start only to fail every action).
 *
 * Typed text is passed on stdin, never on argv (argv is visible to other local processes).
 * OS screenshots cannot mask sensitive fields, so they are returned with `alreadyMasked: false`
 * and the manager refuses to persist them.
 */

import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ComputerActionKind,
  ComputerDriver,
  ComputerDriverAvailability,
  ComputerDriverRequest,
  ComputerDriverResult,
} from './target-controllers.js';

export const COMPUTER_WINDOW_NOT_FOUND_CODE = 'COMPUTER_WINDOW_NOT_FOUND' as const;
export const COMPUTER_FOCUS_MISMATCH_CODE = 'COMPUTER_FOCUS_MISMATCH' as const;
export const COMPUTER_NATIVE_APP_NOT_ALLOWLISTED_CODE = 'COMPUTER_APP_NOT_ALLOWLISTED' as const;
export const COMPUTER_SELECTOR_INVALID_CODE = 'COMPUTER_SELECTOR_INVALID' as const;
export const COMPUTER_SELECTOR_UNSUPPORTED_CODE = 'COMPUTER_SELECTOR_UNSUPPORTED' as const;
export const COMPUTER_SHORTCUT_UNSUPPORTED_CODE = 'COMPUTER_SHORTCUT_UNSUPPORTED' as const;
export const COMPUTER_SCREENSHOT_UNAVAILABLE_CODE = 'COMPUTER_SCREENSHOT_UNAVAILABLE' as const;
export const COMPUTER_NATIVE_COMMAND_FAILED_CODE = 'COMPUTER_NATIVE_COMMAND_FAILED' as const;
export const COMPUTER_ACTION_ABORTED_CODE = 'COMPUTER_ACTION_ABORTED' as const;
export const COMPUTER_NATIVE_UNAVAILABLE_CODE = 'COMPUTER_DRIVER_UNAVAILABLE' as const;

const DEFAULT_COMMAND_TIMEOUT_MS = 8_000;
const PROBE_TIMEOUT_MS = 5_000;
const PROBE_TTL_MS = 60_000;
const MAX_STDOUT_BYTES = 24 * 1024 * 1024;
const MAX_STDERR_CHARS = 8 * 1024;
const MAX_TREE_CHARS = 64 * 1024;
const MAX_TYPED_CHARS = 32_768;

// ---------------------------------------------------------------------------
// Command runner seam
// ---------------------------------------------------------------------------

export interface NativeCommandOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  /** Written to stdin then closed (used for typed text and JSON parameters). */
  input?: string;
  env: Record<string, string>;
}

export interface NativeCommandResult {
  exitCode: number | null;
  signal: string | null;
  stdout: Buffer;
  stderr: string;
  /** Set when the process could not run to completion. */
  error?: 'not_found' | 'timeout' | 'aborted' | 'spawn_failed' | 'output_too_large';
}

export type NativeCommandRunner = (file: string, args: readonly string[], options: NativeCommandOptions) => Promise<NativeCommandResult>;

/** Default runner: `spawn` with `shell: false`, fixed argv, timeout + abort → kill the process group. */
export const defaultNativeCommandRunner: NativeCommandRunner = (file, args, options) =>
  new Promise<NativeCommandResult>((resolve) => {
    if (options.signal?.aborted) {
      resolve({ exitCode: null, signal: null, stdout: Buffer.alloc(0), stderr: '', error: 'aborted' });
      return;
    }
    const posix = process.platform !== 'win32';
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, [...args], {
        shell: false,
        windowsHide: true,
        detached: posix,
        env: options.env,
        stdio: [options.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
    } catch {
      resolve({ exitCode: null, signal: null, stdout: Buffer.alloc(0), stderr: '', error: 'spawn_failed' });
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = '';
    let settled = false;
    let forced: NativeCommandResult['error'];
    const killTree = () => {
      try {
        if (posix && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
      }
    };
    const finish = (r: NativeCommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve(r);
    };
    const onAbort = () => {
      forced = 'aborted';
      killTree();
    };
    const timer = setTimeout(() => {
      forced = 'timeout';
      killTree();
    }, options.timeoutMs);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_STDOUT_BYTES) {
        forced = 'output_too_large';
        killTree();
        return;
      }
      chunks.push(c);
    });
    child.stderr?.on('data', (c: Buffer) => {
      if (stderr.length < MAX_STDERR_CHARS) stderr += c.toString('utf8');
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
      finish({ exitCode: null, signal: null, stdout: Buffer.alloc(0), stderr: '', error: err.code === 'ENOENT' ? 'not_found' : 'spawn_failed' });
    });
    child.on('close', (code, sig) => {
      finish({ exitCode: code, signal: sig ?? null, stdout: Buffer.concat(chunks), stderr: stderr.slice(0, MAX_STDERR_CHARS), ...(forced ? { error: forced } : {}) });
    });
    if (options.input !== undefined && child.stdin) {
      child.stdin.on('error', () => undefined);
      child.stdin.end(options.input, 'utf8');
    }
  });

// ---------------------------------------------------------------------------
// Shared types
// ---------------------------------------------------------------------------

export interface NativeWindow {
  /** Platform window id (X11 window id, CGWindowNumber, HWND) as a decimal string. */
  id: string;
  pid: number | null;
  /** Real process name (`/proc/<pid>/comm`, NSRunningApplication name, Process.ProcessName). */
  processName: string;
  /** X11 WM_CLASS class / macOS owner name / Windows process name. */
  appId: string;
  /** X11 WM_CLASS instance, macOS bundle identifier. */
  altIds: string[];
  /** Display only: titles are page/document controlled and are NEVER used for allowlist matching. */
  title: string;
  bounds: { x: number; y: number; width: number; height: number } | null;
}

export interface NativeOsCapabilities {
  screenshot: boolean;
  accessibilityTree: boolean;
  elementNames: boolean;
}

class NativeFailure extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

class NativeAbort extends Error {}

export interface NativeBackendContext {
  run: (file: string, args: readonly string[], opts?: { timeoutMs?: number; input?: string; signal?: AbortSignal }) => Promise<NativeCommandResult>;
  readTextFile: (path: string) => Promise<string>;
  readBinaryFile: (path: string) => Promise<Buffer>;
  makeTempDir: () => Promise<string>;
  removeDir: (path: string) => Promise<void>;
  env: Record<string, string | undefined>;
}

export interface NativePlatformBackend {
  readonly name: 'linux-x11' | 'macos' | 'windows' | 'unsupported';
  probe(signal: AbortSignal): Promise<{ available: boolean; reason: string; capabilities: NativeOsCapabilities }>;
  /** Windows whose REAL identity matches `app` (case-insensitive exact on appId / processName / altIds). */
  findWindows(app: string, signal: AbortSignal): Promise<NativeWindow[]>;
  activeWindow(signal: AbortSignal): Promise<NativeWindow | null>;
  focus(w: NativeWindow, signal: AbortSignal): Promise<void>;
  /** Window-relative point. `expectedActiveId` is re-checked inside the same process where the platform allows it. */
  clickAt(w: NativeWindow, x: number, y: number, signal: AbortSignal): Promise<void>;
  clickElement(w: NativeWindow, name: string, signal: AbortSignal): Promise<void>;
  typeText(w: NativeWindow, text: string, signal: AbortSignal): Promise<void>;
  pressKeys(w: NativeWindow, canonicalShortcut: string, signal: AbortSignal): Promise<void>;
  screenshot(w: NativeWindow, signal: AbortSignal): Promise<Buffer>;
  inspectTree(w: NativeWindow, signal: AbortSignal): Promise<string>;
  readonly screenshotNeedsFocus: boolean;
}

export function windowMatchesApp(w: Pick<NativeWindow, 'appId' | 'processName' | 'altIds'>, app: string): boolean {
  const raw = app.trim().toLowerCase();
  if (!raw) return false;
  // Windows process names have no `.exe`; accept the allowlist entry with or without it.
  const want = raw.endsWith('.exe') ? raw.slice(0, -4) : raw;
  const ids = [w.appId, w.processName, ...w.altIds]
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .map((v) => {
      const l = v.toLowerCase();
      return l.endsWith('.exe') ? l.slice(0, -4) : l;
    });
  return ids.includes(want);
}

function failCmd(what: string, r: NativeCommandResult): never {
  if (r.error === 'aborted') throw new NativeAbort();
  if (r.error === 'not_found') throw new NativeFailure(COMPUTER_NATIVE_UNAVAILABLE_CODE, `${what}: required OS tool is not installed.`);
  if (r.error === 'timeout') throw new NativeFailure(COMPUTER_NATIVE_COMMAND_FAILED_CODE, `${what}: timed out.`);
  throw new NativeFailure(COMPUTER_NATIVE_COMMAND_FAILED_CODE, `${what}: failed (exit ${r.exitCode ?? r.signal ?? r.error}): ${r.stderr.trim().slice(0, 200)}`);
}

async function runOk(ctx: NativeBackendContext, what: string, file: string, args: readonly string[], signal: AbortSignal, opts: { timeoutMs?: number; input?: string } = {}): Promise<NativeCommandResult> {
  const r = await ctx.run(file, args, { ...opts, signal });
  if (r.error || r.exitCode !== 0) failCmd(what, r);
  return r;
}

function parseJson<T>(what: string, buf: Buffer): T {
  try {
    return JSON.parse(buf.toString('utf8').trim()) as T;
  } catch {
    throw new NativeFailure(COMPUTER_NATIVE_COMMAND_FAILED_CODE, `${what}: unparseable output.`);
  }
}

// ---------------------------------------------------------------------------
// Key mapping
// ---------------------------------------------------------------------------

const PUNCT_X11: Record<string, string> = {
  '-': 'minus', '=': 'equal', ',': 'comma', '.': 'period', '/': 'slash', ';': 'semicolon', "'": 'apostrophe',
  '[': 'bracketleft', ']': 'bracketright', '\\': 'backslash', '`': 'grave',
};
const NAMED_X11: Record<string, string> = {
  enter: 'Return', escape: 'Escape', delete: 'Delete', backspace: 'BackSpace', tab: 'Tab', space: 'space',
  up: 'Up', down: 'Down', left: 'Left', right: 'Right', home: 'Home', end: 'End', pageup: 'Prior', pagedown: 'Next', insert: 'Insert',
};

/** Canonical `alt+ctrl+meta+shift+key` → xdotool keysym chord. */
export function shortcutToXdotool(canonical: string): string {
  const parts = canonical.split('+');
  const key = parts.pop() ?? '';
  const mods = parts.map((m) => (m === 'meta' ? 'super' : m));
  let sym: string | undefined;
  if (/^[a-z0-9]$/.test(key)) sym = key;
  else if (/^f([1-9]|1[0-9]|2[0-4])$/.test(key)) sym = key.toUpperCase();
  else sym = NAMED_X11[key] ?? PUNCT_X11[key];
  if (!sym || mods.some((m) => !['alt', 'ctrl', 'super', 'shift'].includes(m))) {
    throw new NativeFailure(COMPUTER_SHORTCUT_UNSUPPORTED_CODE, `Shortcut '${canonical}' cannot be mapped to an X11 keysym.`);
  }
  return [...mods, sym].join('+');
}

const MAC_KEYCODES: Record<string, number> = {
  enter: 36, tab: 48, space: 49, backspace: 51, escape: 53, delete: 117, home: 115, end: 119, pageup: 116, pagedown: 121,
  left: 123, right: 124, down: 125, up: 126,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
};

/** Canonical shortcut → `{ char | keyCode, modifiers }` for System Events. */
export function shortcutToMac(canonical: string): { char?: string; keyCode?: number; modifiers: string[] } {
  const parts = canonical.split('+');
  const key = parts.pop() ?? '';
  const map: Record<string, string> = { meta: 'command down', ctrl: 'control down', alt: 'option down', shift: 'shift down' };
  const modifiers = parts.map((m) => map[m]).filter((m): m is string => !!m);
  if (modifiers.length !== parts.length) throw new NativeFailure(COMPUTER_SHORTCUT_UNSUPPORTED_CODE, `Shortcut '${canonical}' has an unsupported modifier.`);
  if (MAC_KEYCODES[key] !== undefined) return { keyCode: MAC_KEYCODES[key], modifiers };
  if (key.length === 1) return { char: key, modifiers };
  throw new NativeFailure(COMPUTER_SHORTCUT_UNSUPPORTED_CODE, `Shortcut '${canonical}' cannot be mapped to a macOS key.`);
}

const WIN_NAMED: Record<string, string> = {
  enter: '{ENTER}', escape: '{ESC}', delete: '{DEL}', backspace: '{BACKSPACE}', tab: '{TAB}', space: ' ',
  up: '{UP}', down: '{DOWN}', left: '{LEFT}', right: '{RIGHT}', home: '{HOME}', end: '{END}', pageup: '{PGUP}', pagedown: '{PGDN}', insert: '{INSERT}',
};

/** Escape literal text for `SendKeys` (`+^%~(){}[]` are metacharacters; newline → `{ENTER}`). */
export function escapeSendKeys(text: string): string {
  let out = '';
  for (const ch of text.replace(/\r\n|\r/g, '\n')) {
    if (ch === '\n') out += '{ENTER}';
    else if ('+^%~(){}[]'.includes(ch)) out += `{${ch}}`;
    else out += ch;
  }
  return out;
}

/** Canonical shortcut → SendKeys chord (`^` ctrl, `+` shift, `%` alt). The Windows key is not supported by SendKeys. */
export function shortcutToSendKeys(canonical: string): string {
  const parts = canonical.split('+');
  const key = parts.pop() ?? '';
  if (parts.includes('meta')) throw new NativeFailure(COMPUTER_SHORTCUT_UNSUPPORTED_CODE, 'The Windows/meta key cannot be sent through SendKeys.');
  const prefix = parts.map((m) => (m === 'ctrl' ? '^' : m === 'shift' ? '+' : m === 'alt' ? '%' : '?')).join('');
  if (prefix.includes('?')) throw new NativeFailure(COMPUTER_SHORTCUT_UNSUPPORTED_CODE, `Shortcut '${canonical}' has an unsupported modifier.`);
  let k: string | undefined;
  if (/^[a-z0-9]$/.test(key)) k = key;
  else if (/^f([1-9]|1[0-6])$/.test(key)) k = `{${key.toUpperCase()}}`;
  else if (WIN_NAMED[key]) k = WIN_NAMED[key];
  else if (key.length === 1) k = escapeSendKeys(key);
  if (!k) throw new NativeFailure(COMPUTER_SHORTCUT_UNSUPPORTED_CODE, `Shortcut '${canonical}' cannot be mapped to SendKeys.`);
  return `${prefix}${k}`;
}

// ---------------------------------------------------------------------------
// Linux / X11 backend
// ---------------------------------------------------------------------------

const ATSPI_PROBE = 'import gi\ngi.require_version("Atspi", "2.0")\nfrom gi.repository import Atspi\nprint("ok")';

/** Dumps the AT-SPI tree of the application owning argv[1] (pid). Fixed script; data only via argv. */
const ATSPI_TREE = `import sys, json
import gi
gi.require_version("Atspi", "2.0")
from gi.repository import Atspi
pid = int(sys.argv[1]); mode = sys.argv[2]; wanted = sys.argv[3] if len(sys.argv) > 3 else ""
desk = Atspi.get_desktop(0)
app = None
for i in range(desk.get_child_count()):
    a = desk.get_child_at_index(i)
    try:
        if a is not None and a.get_process_id() == pid:
            app = a; break
    except Exception:
        pass
if app is None:
    print(json.dumps({"error": "no accessible application for pid"})); sys.exit(4)
out = []; found = None; count = 0
def walk(node, depth):
    global count, found
    if node is None or depth > 8 or count >= 500: return
    count += 1
    try:
        role = node.get_role_name(); name = node.get_name() or ""
    except Exception:
        return
    if mode == "tree": out.append("  " * depth + role + (": " + name[:120] if name else ""))
    elif found is None and name == wanted:
        try:
            ext = node.get_extents(Atspi.CoordType.SCREEN)
            found = {"x": ext.x, "y": ext.y, "width": ext.width, "height": ext.height}
        except Exception:
            pass
    for j in range(min(node.get_child_count(), 200)):
        try: walk(node.get_child_at_index(j), depth + 1)
        except Exception: pass
walk(app, 0)
print(json.dumps({"tree": "\\n".join(out)} if mode == "tree" else {"element": found}))
`;

export function createLinuxX11Backend(ctx: NativeBackendContext): NativePlatformBackend {
  let caps: NativeOsCapabilities = { screenshot: false, accessibilityTree: false, elementNames: false };

  async function identity(id: string, signal: AbortSignal): Promise<NativeWindow | null> {
    if (!/^\d{1,12}$/.test(id)) return null;
    const r = await ctx.run('xprop', ['-id', id, 'WM_CLASS', '_NET_WM_PID', '_NET_WM_NAME'], { signal });
    if (r.error === 'aborted') throw new NativeAbort();
    if (r.error || r.exitCode !== 0) return null;
    const text = r.stdout.toString('utf8');
    const cls = /WM_CLASS\([^)]*\)\s*=\s*"((?:[^"\\]|\\.)*)"\s*,\s*"((?:[^"\\]|\\.)*)"/.exec(text);
    const pidM = /_NET_WM_PID\([^)]*\)\s*=\s*(\d+)/.exec(text);
    const nameM = /_NET_WM_NAME\([^)]*\)\s*=\s*"((?:[^"\\]|\\.)*)"/.exec(text);
    const pid = pidM ? Number(pidM[1]) : null;
    let processName = '';
    if (pid && Number.isSafeInteger(pid)) {
      try {
        processName = (await ctx.readTextFile(`/proc/${pid}/comm`)).trim();
      } catch {
        processName = '';
      }
    }
    if (!cls && !processName) return null;
    return {
      id,
      pid,
      processName,
      appId: cls ? cls[2]! : '',
      altIds: cls ? [cls[1]!] : [],
      title: nameM ? nameM[1]! : '',
      bounds: null,
    };
  }

  async function geometry(w: NativeWindow, signal: AbortSignal): Promise<NativeWindow> {
    const r = await runOk(ctx, 'xdotool getwindowgeometry', 'xdotool', ['getwindowgeometry', '--shell', w.id], signal);
    const kv = Object.fromEntries(
      r.stdout
        .toString('utf8')
        .split(/\r?\n/)
        .map((l) => l.split('='))
        .filter((p) => p.length === 2)
        .map(([k, v]) => [k!.trim(), Number(v)]),
    ) as Record<string, number>;
    const ok = ['X', 'Y', 'WIDTH', 'HEIGHT'].every((k) => Number.isFinite(kv[k]));
    return { ...w, bounds: ok ? { x: kv.X!, y: kv.Y!, width: kv.WIDTH!, height: kv.HEIGHT! } : null };
  }

  async function search(args: string[], signal: AbortSignal): Promise<string[]> {
    const r = await ctx.run('xdotool', ['search', '--onlyvisible', ...args], { signal });
    if (r.error === 'aborted') throw new NativeAbort();
    if (r.error && r.error !== 'timeout') failCmd('xdotool search', r);
    // exit 1 = no match
    return r.stdout
      .toString('utf8')
      .split(/\s+/)
      .filter((s) => /^\d{1,12}$/.test(s))
      .slice(0, 64);
  }

  function regexEscape(s: string): string {
    return s.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  }

  async function atspi(mode: 'tree' | 'find', pid: number, wanted: string, signal: AbortSignal): Promise<Record<string, unknown>> {
    const r = await ctx.run('python3', ['-I', '-c', ATSPI_TREE, String(pid), mode, ...(mode === 'find' ? [wanted] : [])], { signal, timeoutMs: 10_000 });
    if (r.error === 'aborted') throw new NativeAbort();
    if (r.error || (r.exitCode !== 0 && r.exitCode !== 4)) failCmd('AT-SPI', r);
    return parseJson<Record<string, unknown>>('AT-SPI', r.stdout);
  }

  return {
    name: 'linux-x11',
    screenshotNeedsFocus: false,
    async probe(signal) {
      const display = ctx.env.DISPLAY?.trim();
      if (!display) {
        const wayland = ctx.env.WAYLAND_DISPLAY?.trim() || ctx.env.XDG_SESSION_TYPE?.trim().toLowerCase() === 'wayland';
        return {
          available: false,
          reason: wayland
            ? 'Wayland session without an X11 DISPLAY: no supported window-control bridge (xdotool needs X11/XWayland).'
            : 'No graphical session (DISPLAY is not set).',
          capabilities: caps,
        };
      }
      const ver = await ctx.run('xdotool', ['version'], { signal, timeoutMs: PROBE_TIMEOUT_MS });
      if (ver.error === 'aborted') throw new NativeAbort();
      if (ver.error === 'not_found') return { available: false, reason: 'xdotool is not installed (required for X11 window control).', capabilities: caps };
      if (ver.error || ver.exitCode !== 0) return { available: false, reason: 'xdotool could not run.', capabilities: caps };
      const xp = await ctx.run('xprop', ['-root', '_NET_ACTIVE_WINDOW'], { signal, timeoutMs: PROBE_TIMEOUT_MS });
      if (xp.error === 'not_found') return { available: false, reason: 'xprop is not installed (required to read real window identity).', capabilities: caps };
      if (xp.error || xp.exitCode !== 0) return { available: false, reason: `Cannot reach the X server on DISPLAY ${display} (permission/XAUTHORITY).`, capabilities: caps };
      const act = await ctx.run('xdotool', ['getactivewindow'], { signal, timeoutMs: PROBE_TIMEOUT_MS });
      if (act.error || act.exitCode !== 0) {
        return { available: false, reason: 'The window manager does not expose the active window (_NET_ACTIVE_WINDOW); focus cannot be verified.', capabilities: caps };
      }
      const imp = await ctx.run('import', ['-version'], { signal, timeoutMs: PROBE_TIMEOUT_MS });
      const py = await ctx.run('python3', ['-I', '-c', ATSPI_PROBE], { signal, timeoutMs: PROBE_TIMEOUT_MS });
      const hasAtspi = !py.error && py.exitCode === 0 && py.stdout.toString('utf8').includes('ok');
      caps = { screenshot: !imp.error && imp.exitCode === 0, accessibilityTree: hasAtspi, elementNames: hasAtspi };
      return { available: true, reason: `X11 (${display}) via xdotool + xprop${caps.screenshot ? ' + import' : ''}${hasAtspi ? ' + AT-SPI' : ''}.`, capabilities: caps };
    },
    async findWindows(app, signal) {
      const pattern = `^${regexEscape(app)}$`;
      const ids = new Set<string>([...(await search(['--class', pattern], signal)), ...(await search(['--classname', pattern], signal))]);
      // Process-name matches: X11 search by pid for processes whose real comm equals the app.
      const pg = await ctx.run('pgrep', ['-x', '--', app.slice(0, 15)], { signal });
      if (pg.error === 'aborted') throw new NativeAbort();
      if (!pg.error) {
        for (const pid of pg.stdout.toString('utf8').split(/\s+/).filter((s) => /^\d+$/.test(s)).slice(0, 16)) {
          for (const id of await search(['--pid', pid], signal)) ids.add(id);
        }
      }
      const out: NativeWindow[] = [];
      for (const id of [...ids].slice(0, 64)) {
        const w = await identity(id, signal);
        // Re-verified: the X server's regex search is only a pre-filter.
        if (w && windowMatchesApp(w, app)) out.push(w);
      }
      return out;
    },
    async activeWindow(signal) {
      const r = await ctx.run('xdotool', ['getactivewindow'], { signal });
      if (r.error === 'aborted') throw new NativeAbort();
      if (r.error || r.exitCode !== 0) return null;
      const id = r.stdout.toString('utf8').trim();
      return identity(id, signal);
    },
    async focus(w, signal) {
      await runOk(ctx, 'xdotool windowactivate', 'xdotool', ['windowactivate', '--sync', w.id], signal, { timeoutMs: 5_000 });
    },
    async clickAt(w, x, y, signal) {
      await runOk(ctx, 'xdotool click', 'xdotool', ['mousemove', '--window', w.id, '--sync', String(x), String(y), 'click', '1'], signal);
    },
    async clickElement(w, name, signal) {
      if (!caps.elementNames || !w.pid) throw new NativeFailure(COMPUTER_SELECTOR_UNSUPPORTED_CODE, 'Element-by-name needs AT-SPI (python3-gi); use "x,y" window coordinates.');
      const res = await atspi('find', w.pid, name, signal);
      const el = res.element as { x: number; y: number; width: number; height: number } | null | undefined;
      if (!el || !(el.width > 0) || !(el.height > 0)) throw new NativeFailure(COMPUTER_WINDOW_NOT_FOUND_CODE, `No accessible element named ${JSON.stringify(name.slice(0, 80))} in the target window.`);
      const g = (await geometry(w, signal)).bounds;
      const cx = Math.round(el.x + el.width / 2);
      const cy = Math.round(el.y + el.height / 2);
      if (!g || cx < g.x || cy < g.y || cx >= g.x + g.width || cy >= g.y + g.height) {
        throw new NativeFailure(COMPUTER_SELECTOR_INVALID_CODE, 'The named element is outside the verified target window.');
      }
      await runOk(ctx, 'xdotool click', 'xdotool', ['mousemove', '--window', w.id, '--sync', String(cx - g.x), String(cy - g.y), 'click', '1'], signal);
    },
    async typeText(_w, text, signal) {
      // Text on stdin (`--file -`), never argv.
      await runOk(ctx, 'xdotool type', 'xdotool', ['type', '--clearmodifiers', '--delay', '8', '--file', '-'], signal, { input: text, timeoutMs: 15_000 + text.length * 20 });
    },
    async pressKeys(_w, canonical, signal) {
      await runOk(ctx, 'xdotool key', 'xdotool', ['key', '--clearmodifiers', shortcutToXdotool(canonical)], signal);
    },
    async screenshot(w, signal) {
      if (!caps.screenshot) throw new NativeFailure(COMPUTER_SCREENSHOT_UNAVAILABLE_CODE, 'ImageMagick `import` is not installed; window screenshots are unavailable.');
      const r = await runOk(ctx, 'import -window', 'import', ['-window', w.id, 'png:-'], signal, { timeoutMs: 15_000 });
      return r.stdout;
    },
    async inspectTree(w, signal) {
      const g = await geometry(w, signal);
      const header = `window ${w.appId || w.processName} pid=${w.pid ?? '?'} ${g.bounds ? `${g.bounds.width}x${g.bounds.height}` : ''}`.trim();
      if (!caps.accessibilityTree || !w.pid) return `${header}\n(AT-SPI unavailable: install python3-gi + at-spi2-core for the accessibility tree)`;
      const res = await atspi('tree', w.pid, '', signal);
      return `${header}\n${typeof res.tree === 'string' ? res.tree : '(no accessible tree for this process)'}`;
    },
  };
}

// ---------------------------------------------------------------------------
// macOS backend (JXA)
// ---------------------------------------------------------------------------

const OSASCRIPT = '/usr/bin/osascript';
const SCREENCAPTURE = '/usr/sbin/screencapture';

const JXA_PRELUDE = `ObjC.import('AppKit'); ObjC.import('CoreGraphics');
function windows() {
  const raw = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, $.kCGNullWindowID))) || [];
  return raw.filter((w) => w.kCGWindowLayer === 0).map((w) => {
    const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(w.kCGWindowOwnerPID);
    const b = w.kCGWindowBounds || {};
    return { id: String(w.kCGWindowNumber), pid: w.kCGWindowOwnerPID, processName: (app && !app.isNil() && app.localizedName.js) || w.kCGWindowOwnerName || '',
      appId: w.kCGWindowOwnerName || '', altIds: (app && !app.isNil() && app.bundleIdentifier.js) ? [app.bundleIdentifier.js] : [],
      title: w.kCGWindowName || '', bounds: { x: b.X || 0, y: b.Y || 0, width: b.Width || 0, height: b.Height || 0 } };
  });
}
function front() {
  const app = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  if (!app || app.isNil()) return null;
  const pid = app.processIdentifier;
  const w = windows().find((x) => x.pid === pid);
  return w || { id: '', pid, processName: app.localizedName.js || '', appId: app.localizedName.js || '', altIds: app.bundleIdentifier.js ? [app.bundleIdentifier.js] : [], title: '', bounds: null };
}
function readStdin() {
  const d = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  return $.NSString.alloc.initWithDataEncoding(d, $.NSUTF8StringEncoding).js;
}
function assertFront(pid) {
  const f = front();
  if (!f || f.pid !== pid) { throw new Error('FOCUS_MISMATCH'); }
}
`;

const JXA_SCRIPTS = {
  probe: `${JXA_PRELUDE}
function run() {
  let ax = false; try { ax = Application('System Events').uiElementsEnabled(); } catch (e) { ax = false; }
  let rec = false; try { rec = !!$.CGPreflightScreenCaptureAccess(); } catch (e) { rec = false; }
  return JSON.stringify({ ax: ax, screenRecording: rec, front: front() });
}`,
  list: `${JXA_PRELUDE}
function run() { return JSON.stringify(windows()); }`,
  front: `${JXA_PRELUDE}
function run() { return JSON.stringify(front()); }`,
  focus: `${JXA_PRELUDE}
function run(argv) {
  const p = JSON.parse(argv[0]);
  const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(p.pid);
  if (!app || app.isNil()) throw new Error('NO_APP');
  app.activateWithOptions($.NSApplicationActivateIgnoringOtherApps);
  delay(0.15);
  return JSON.stringify(front());
}`,
  click: `${JXA_PRELUDE}
function run(argv) {
  const p = JSON.parse(argv[0]);
  assertFront(p.pid);
  const pt = $.CGPointMake(p.x, p.y);
  $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, pt, $.kCGMouseButtonLeft));
  $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDown, pt, $.kCGMouseButtonLeft));
  $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseUp, pt, $.kCGMouseButtonLeft));
  return 'ok';
}`,
  clickElement: `${JXA_PRELUDE}
function run(argv) {
  const p = JSON.parse(argv[0]);
  assertFront(p.pid);
  const proc = Application('System Events').processes.whose({ unixId: p.pid })[0];
  const win = proc.windows[0];
  const els = win.entireContents();
  for (let i = 0; i < els.length && i < 2000; i++) {
    let n = ''; let d = '';
    try { n = els[i].name() || ''; } catch (e) {}
    try { d = els[i].description() || ''; } catch (e) {}
    if (n === p.name || d === p.name) { els[i].click(); return 'ok'; }
  }
  throw new Error('NO_ELEMENT');
}`,
  type: `${JXA_PRELUDE}
function run(argv) {
  const p = JSON.parse(argv[0]);
  const text = readStdin();
  assertFront(p.pid);
  Application('System Events').keystroke(text);
  return 'ok';
}`,
  keys: `${JXA_PRELUDE}
function run(argv) {
  const p = JSON.parse(argv[0]);
  assertFront(p.pid);
  const se = Application('System Events');
  if (typeof p.keyCode === 'number') se.keyCode(p.keyCode, { using: p.modifiers });
  else se.keystroke(p.char, { using: p.modifiers });
  return 'ok';
}`,
  tree: `${JXA_PRELUDE}
function run(argv) {
  const p = JSON.parse(argv[0]);
  const proc = Application('System Events').processes.whose({ unixId: p.pid })[0];
  const out = []; let count = 0;
  function walk(el, depth) {
    if (depth > 6 || count >= 400) return; count++;
    let role = ''; let name = '';
    try { role = el.role(); } catch (e) {}
    try { name = el.name() || el.description() || ''; } catch (e) {}
    out.push('  '.repeat(depth) + role + (name ? ': ' + String(name).slice(0, 120) : ''));
    let kids = []; try { kids = el.uiElements(); } catch (e) {}
    for (let i = 0; i < kids.length && i < 200; i++) walk(kids[i], depth + 1);
  }
  const wins = proc.windows();
  for (let i = 0; i < wins.length && i < 4; i++) walk(wins[i], 0);
  return JSON.stringify({ tree: out.join('\\n') });
}`,
} as const;

export function createMacOsBackend(ctx: NativeBackendContext): NativePlatformBackend {
  let caps: NativeOsCapabilities = { screenshot: false, accessibilityTree: false, elementNames: false };
  const jxa = async (script: keyof typeof JXA_SCRIPTS, signal: AbortSignal, param?: Record<string, unknown>, input?: string, timeoutMs?: number) => {
    const args = ['-l', 'JavaScript', '-e', JXA_SCRIPTS[script], ...(param ? [JSON.stringify(param)] : [])];
    const r = await ctx.run(OSASCRIPT, args, { signal, ...(input !== undefined ? { input } : {}), ...(timeoutMs ? { timeoutMs } : {}) });
    if (r.error === 'aborted') throw new NativeAbort();
    if (r.exitCode !== 0 && /FOCUS_MISMATCH/.test(r.stderr)) {
      throw new NativeFailure(COMPUTER_FOCUS_MISMATCH_CODE, 'The frontmost application changed before input; nothing was sent.');
    }
    if (r.exitCode !== 0 && /NO_ELEMENT/.test(r.stderr)) throw new NativeFailure(COMPUTER_WINDOW_NOT_FOUND_CODE, 'No accessible element with that name in the target window.');
    if (r.error || r.exitCode !== 0) failCmd(`osascript ${script}`, r);
    return r;
  };
  return {
    name: 'macos',
    screenshotNeedsFocus: false,
    async probe(signal) {
      let r: NativeCommandResult;
      try {
        r = await jxa('probe', signal, undefined, undefined, PROBE_TIMEOUT_MS);
      } catch (err) {
        if (err instanceof NativeAbort) throw err;
        return { available: false, reason: `osascript (JXA) is not usable: ${err instanceof Error ? err.message : String(err)}`, capabilities: caps };
      }
      const p = parseJson<{ ax?: boolean; screenRecording?: boolean }>('probe', r.stdout);
      if (p.ax !== true) {
        return { available: false, reason: 'macOS Accessibility permission is not granted to this process (System Settings → Privacy & Security → Accessibility).', capabilities: caps };
      }
      caps = { screenshot: p.screenRecording === true, accessibilityTree: true, elementNames: true };
      return { available: true, reason: `macOS System Events + CoreGraphics${caps.screenshot ? ' + screencapture' : ' (Screen Recording not granted: screenshots unavailable)'}.`, capabilities: caps };
    },
    async findWindows(app, signal) {
      const list = parseJson<NativeWindow[]>('window list', (await jxa('list', signal)).stdout);
      return (Array.isArray(list) ? list : []).filter((w) => w && typeof w.id === 'string' && windowMatchesApp(w, app));
    },
    async activeWindow(signal) {
      return parseJson<NativeWindow | null>('front', (await jxa('front', signal)).stdout);
    },
    async focus(w, signal) {
      await jxa('focus', signal, { pid: w.pid });
    },
    async clickAt(w, x, y, signal) {
      if (!w.bounds) throw new NativeFailure(COMPUTER_SELECTOR_INVALID_CODE, 'Target window has no bounds.');
      await jxa('click', signal, { pid: w.pid, x: w.bounds.x + x, y: w.bounds.y + y });
    },
    async clickElement(w, name, signal) {
      await jxa('clickElement', signal, { pid: w.pid, name }, undefined, 15_000);
    },
    async typeText(w, text, signal) {
      await jxa('type', signal, { pid: w.pid }, text, 15_000 + text.length * 20);
    },
    async pressKeys(w, canonical, signal) {
      await jxa('keys', signal, { pid: w.pid, ...shortcutToMac(canonical) });
    },
    async screenshot(w, signal) {
      if (!caps.screenshot) throw new NativeFailure(COMPUTER_SCREENSHOT_UNAVAILABLE_CODE, 'Screen Recording permission is not granted; window screenshots are unavailable.');
      if (!/^\d+$/.test(w.id)) throw new NativeFailure(COMPUTER_SCREENSHOT_UNAVAILABLE_CODE, 'Target window has no CGWindowID.');
      const dir = await ctx.makeTempDir();
      try {
        const file = join(dir, 'window.png');
        await runOk(ctx, 'screencapture', SCREENCAPTURE, ['-x', '-o', '-l', w.id, '-t', 'png', file], signal, { timeoutMs: 15_000 });
        return await ctx.readBinaryFile(file);
      } finally {
        await ctx.removeDir(dir).catch(() => undefined);
      }
    },
    async inspectTree(w, signal) {
      const r = parseJson<{ tree?: string }>('tree', (await jxa('tree', signal, { pid: w.pid }, undefined, 20_000)).stdout);
      return `window ${w.appId} pid=${w.pid ?? '?'}\n${r.tree ?? ''}`;
    },
  };
}

// ---------------------------------------------------------------------------
// Windows backend (PowerShell + UIAutomation)
// ---------------------------------------------------------------------------

const PS_PRELUDE = `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -Namespace AgentOs -Name User32 -MemberDefinition @'
[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr hWnd, out uint pid);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr hWnd, int cmd);
[DllImport("user32.dll")] public static extern bool IsIconic(System.IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
[DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, System.UIntPtr e);
'@
$P = [Console]::In.ReadToEnd() | ConvertFrom-Json
function Win($el) {
  $c = $el.Current; $wpid = [int]$c.ProcessId; $pn = ''
  try { $pn = [System.Diagnostics.Process]::GetProcessById($wpid).ProcessName } catch {}
  $r = $c.BoundingRectangle
  [pscustomobject]@{ id = [string]$c.NativeWindowHandle; pid = $wpid; processName = $pn; appId = $pn; altIds = @(); title = [string]$c.Name;
    bounds = [pscustomobject]@{ x = [int]$r.X; y = [int]$r.Y; width = [int]$r.Width; height = [int]$r.Height } }
}
function Front() {
  $h = [AgentOs.User32]::GetForegroundWindow()
  if ($h -eq [System.IntPtr]::Zero) { return $null }
  try { return Win([System.Windows.Automation.AutomationElement]::FromHandle($h)) } catch { return $null }
}
function AssertFront($hwnd) {
  $f = Front
  if ($f -eq $null -or $f.id -ne [string]$hwnd) { [Console]::Error.WriteLine('FOCUS_MISMATCH'); exit 3 }
}
`;

const PS_SCRIPTS = {
  probe: `${PS_PRELUDE}
$fg = [AgentOs.User32]::GetForegroundWindow()
@{ interactive = [Environment]::UserInteractive; desktop = ($fg -ne [System.IntPtr]::Zero); uia = $true } | ConvertTo-Json -Compress`,
  list: `${PS_PRELUDE}
$root = [System.Windows.Automation.AutomationElement]::RootElement
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
$out = @(); $i = 0
foreach ($e in $all) { if ($i -ge 64) { break }; $i++; try { $out += Win $e } catch {} }
ConvertTo-Json -Compress -Depth 4 -InputObject @($out)`,
  front: `${PS_PRELUDE}
$f = Front
if ($f -eq $null) { 'null' } else { $f | ConvertTo-Json -Compress -Depth 4 }`,
  focus: `${PS_PRELUDE}
$h = [System.IntPtr][long]$P.hwnd
if ([AgentOs.User32]::IsIconic($h)) { [void][AgentOs.User32]::ShowWindow($h, 9) }
[void][AgentOs.User32]::SetForegroundWindow($h)
try { [System.Windows.Automation.AutomationElement]::FromHandle($h).SetFocus() } catch {}
Start-Sleep -Milliseconds 100
'ok'`,
  click: `${PS_PRELUDE}
AssertFront $P.hwnd
[void][AgentOs.User32]::SetCursorPos([int]$P.x, [int]$P.y)
[AgentOs.User32]::mouse_event(0x0002, 0, 0, 0, [System.UIntPtr]::Zero)
[AgentOs.User32]::mouse_event(0x0004, 0, 0, 0, [System.UIntPtr]::Zero)
'ok'`,
  clickElement: `${PS_PRELUDE}
AssertFront $P.hwnd
$win = [System.Windows.Automation.AutomationElement]::FromHandle([System.IntPtr][long]$P.hwnd)
$cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, [string]$P.name)
$el = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond)
if ($el -eq $null) { [Console]::Error.WriteLine('NO_ELEMENT'); exit 4 }
$pat = $null
if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) { $pat.Invoke(); 'ok'; exit 0 }
$r = $el.Current.BoundingRectangle
[void][AgentOs.User32]::SetCursorPos([int]($r.X + $r.Width / 2), [int]($r.Y + $r.Height / 2))
[AgentOs.User32]::mouse_event(0x0002, 0, 0, 0, [System.UIntPtr]::Zero)
[AgentOs.User32]::mouse_event(0x0004, 0, 0, 0, [System.UIntPtr]::Zero)
'ok'`,
  keys: `${PS_PRELUDE}
Add-Type -AssemblyName System.Windows.Forms
AssertFront $P.hwnd
[System.Windows.Forms.SendKeys]::SendWait([string]$P.keys)
'ok'`,
  screenshot: `${PS_PRELUDE}
Add-Type -AssemblyName System.Drawing
$b = $P.bounds
$bmp = New-Object System.Drawing.Bitmap([int]$b.width, [int]$b.height)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen([int]$b.x, [int]$b.y, 0, 0, $bmp.Size)
$ms = New-Object System.IO.MemoryStream
$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
[Convert]::ToBase64String($ms.ToArray())`,
  tree: `${PS_PRELUDE}
$win = [System.Windows.Automation.AutomationElement]::FromHandle([System.IntPtr][long]$P.hwnd)
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$sb = New-Object System.Text.StringBuilder; $script:n = 0
function Walk($el, $d) {
  if ($el -eq $null -or $d -gt 6 -or $script:n -ge 400) { return }
  $script:n++
  $c = $el.Current
  [void]$sb.AppendLine(('  ' * $d) + $c.ControlType.ProgrammaticName + ': ' + ([string]$c.Name).Substring(0, [Math]::Min(120, ([string]$c.Name).Length)))
  $k = $walker.GetFirstChild($el); $i = 0
  while ($k -ne $null -and $i -lt 200) { Walk $k ($d + 1); $k = $walker.GetNextSibling($k); $i++ }
}
Walk $win 0
@{ tree = $sb.ToString() } | ConvertTo-Json -Compress`,
} as const;

export function windowsPowerShellPath(env: Record<string, string | undefined>): string {
  const root = env.SystemRoot || env.SYSTEMROOT || env.windir || 'C:\\Windows';
  return `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
}

/** UTF-16LE base64 for `-EncodedCommand` (the script itself is a fixed constant). */
export function encodePowerShell(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

export function createWindowsBackend(ctx: NativeBackendContext): NativePlatformBackend {
  let caps: NativeOsCapabilities = { screenshot: false, accessibilityTree: false, elementNames: false };
  const ps = async (script: keyof typeof PS_SCRIPTS, signal: AbortSignal, param: Record<string, unknown> = {}, timeoutMs?: number) => {
    const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePowerShell(PS_SCRIPTS[script])];
    // Parameters (incl. typed text) go on stdin as JSON, never on argv.
    const r = await ctx.run(windowsPowerShellPath(ctx.env), args, { signal, input: JSON.stringify(param), ...(timeoutMs ? { timeoutMs } : {}) });
    if (r.error === 'aborted') throw new NativeAbort();
    if (r.exitCode === 3 || /FOCUS_MISMATCH/.test(r.stderr)) throw new NativeFailure(COMPUTER_FOCUS_MISMATCH_CODE, 'The foreground window changed before input; nothing was sent.');
    if (r.exitCode === 4 || /NO_ELEMENT/.test(r.stderr)) throw new NativeFailure(COMPUTER_WINDOW_NOT_FOUND_CODE, 'No UI Automation element with that name in the target window.');
    if (r.error || r.exitCode !== 0) failCmd(`powershell ${script}`, r);
    return r;
  };
  return {
    name: 'windows',
    screenshotNeedsFocus: true,
    async probe(signal) {
      let r: NativeCommandResult;
      try {
        r = await ps('probe', signal, {}, 20_000);
      } catch (err) {
        if (err instanceof NativeAbort) throw err;
        return { available: false, reason: `Windows PowerShell UI Automation is not usable: ${err instanceof Error ? err.message : String(err)}`, capabilities: caps };
      }
      const p = parseJson<{ interactive?: boolean; desktop?: boolean; uia?: boolean }>('probe', r.stdout);
      if (p.uia !== true) return { available: false, reason: 'UI Automation assemblies could not be loaded.', capabilities: caps };
      if (p.interactive !== true || p.desktop !== true) {
        return { available: false, reason: 'No interactive desktop session (service/CI session without a foreground window).', capabilities: caps };
      }
      caps = { screenshot: true, accessibilityTree: true, elementNames: true };
      return { available: true, reason: 'Windows UI Automation + user32 via Windows PowerShell.', capabilities: caps };
    },
    async findWindows(app, signal) {
      const list = parseJson<NativeWindow[] | NativeWindow>('window list', (await ps('list', signal, {}, 20_000)).stdout);
      const arr = Array.isArray(list) ? list : list ? [list] : [];
      return arr
        .filter((w) => w && typeof w.id === 'string' && w.id !== '0')
        .map((w) => ({ ...w, altIds: Array.isArray(w.altIds) ? w.altIds : [] }))
        .filter((w) => windowMatchesApp(w, app));
    },
    async activeWindow(signal) {
      const w = parseJson<NativeWindow | null>('front', (await ps('front', signal)).stdout);
      return w ? { ...w, altIds: Array.isArray(w.altIds) ? w.altIds : [] } : null;
    },
    async focus(w, signal) {
      await ps('focus', signal, { hwnd: w.id });
    },
    async clickAt(w, x, y, signal) {
      if (!w.bounds) throw new NativeFailure(COMPUTER_SELECTOR_INVALID_CODE, 'Target window has no bounds.');
      await ps('click', signal, { hwnd: w.id, x: w.bounds.x + x, y: w.bounds.y + y });
    },
    async clickElement(w, name, signal) {
      await ps('clickElement', signal, { hwnd: w.id, name }, 20_000);
    },
    async typeText(w, text, signal) {
      await ps('keys', signal, { hwnd: w.id, keys: escapeSendKeys(text) }, 15_000 + text.length * 20);
    },
    async pressKeys(w, canonical, signal) {
      await ps('keys', signal, { hwnd: w.id, keys: shortcutToSendKeys(canonical) });
    },
    async screenshot(w, signal) {
      if (!w.bounds || w.bounds.width <= 0 || w.bounds.height <= 0) throw new NativeFailure(COMPUTER_SCREENSHOT_UNAVAILABLE_CODE, 'Target window has no visible bounds.');
      const r = await ps('screenshot', signal, { bounds: w.bounds }, 20_000);
      return Buffer.from(r.stdout.toString('utf8').trim(), 'base64');
    },
    async inspectTree(w, signal) {
      const r = parseJson<{ tree?: string }>('tree', (await ps('tree', signal, { hwnd: w.id }, 20_000)).stdout);
      return `window ${w.processName} pid=${w.pid ?? '?'}\n${r.tree ?? ''}`;
    },
  };
}

function unsupportedBackend(platform: string): NativePlatformBackend {
  const no = async (): Promise<never> => {
    throw new NativeFailure(COMPUTER_NATIVE_UNAVAILABLE_CODE, `No native OS bridge for platform '${platform}'.`);
  };
  return {
    name: 'unsupported',
    screenshotNeedsFocus: false,
    async probe() {
      return { available: false, reason: `No native OS computer bridge for platform '${platform}'.`, capabilities: { screenshot: false, accessibilityTree: false, elementNames: false } };
    },
    findWindows: no,
    activeWindow: no,
    focus: no,
    clickAt: no,
    clickElement: no,
    typeText: no,
    pressKeys: no,
    screenshot: no,
    inspectTree: no,
  };
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

/** Child-process env: only what window tools need (no credentials). */
const CHILD_ENV_KEYS = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'DISPLAY', 'XAUTHORITY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR',
  'XDG_SESSION_TYPE', 'DBUS_SESSION_BUS_ADDRESS', 'AT_SPI_BUS_ADDRESS', 'TMPDIR', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP',
  'USERPROFILE', 'ComSpec', 'PATHEXT', 'LOCALAPPDATA', 'APPDATA', 'PSModulePath',
];

export function buildNativeToolEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of CHILD_ENV_KEYS) {
    const v = env[k];
    if (typeof v === 'string' && v.length > 0 && v.length < 4096) out[k] = v;
  }
  return out;
}

export interface NativeOsComputerDriverOptions {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  runner?: NativeCommandRunner;
  readTextFile?: (path: string) => Promise<string>;
  readBinaryFile?: (path: string) => Promise<Buffer>;
  commandTimeoutMs?: number;
  /** Re-probe after this long (default 60 s). */
  probeTtlMs?: number;
  /** Start the capability probe immediately (default true). */
  probeOnCreate?: boolean;
  now?: () => number;
  /** Override the platform backend (tests). */
  backendFactory?: (ctx: NativeBackendContext) => NativePlatformBackend;
}

export interface NativeOsComputerDriver extends ComputerDriver {
  readonly kind: 'os';
  readonly backendName: NativePlatformBackend['name'];
  probe(): Promise<ComputerDriverAvailability>;
  availability(): ComputerDriverAvailability;
  capabilities(): NativeOsCapabilities;
}

/** `x,y` (optionally prefixed `@` or `xy:`) window-relative integer pixel coordinates. */
export function parseWindowPoint(selector: string): { x: number; y: number } | null {
  const m = /^(?:@|xy:)?\s*(\d{1,5})\s*,\s*(\d{1,5})\s*$/i.exec(selector.trim());
  return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
}

export function createNativeOsComputerDriver(options: NativeOsComputerDriverOptions = {}): NativeOsComputerDriver {
  const platform = options.platform ?? process.platform;
  const hostEnv = options.env ?? process.env;
  const toolEnv = buildNativeToolEnv(hostEnv);
  const runner = options.runner ?? defaultNativeCommandRunner;
  const commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const ttl = options.probeTtlMs ?? PROBE_TTL_MS;
  const now = options.now ?? (() => Date.now());
  const ctx: NativeBackendContext = {
    run: (file, args, o = {}) =>
      runner(file, args, { timeoutMs: o.timeoutMs ?? commandTimeoutMs, env: toolEnv, ...(o.signal ? { signal: o.signal } : {}), ...(o.input !== undefined ? { input: o.input } : {}) }),
    readTextFile: options.readTextFile ?? ((p) => readFile(p, 'utf8')),
    readBinaryFile: options.readBinaryFile ?? ((p) => readFile(p)),
    makeTempDir: () => mkdtemp(join(tmpdir(), 'aos-native-shot-')),
    removeDir: (p) => rm(p, { recursive: true, force: true }),
    env: hostEnv,
  };
  const backend = options.backendFactory
    ? options.backendFactory(ctx)
    : platform === 'linux'
      ? createLinuxX11Backend(ctx)
      : platform === 'darwin'
        ? createMacOsBackend(ctx)
        : platform === 'win32'
          ? createWindowsBackend(ctx)
          : unsupportedBackend(platform);

  let state: ComputerDriverAvailability = { available: false, state: 'probing', reason: 'Native OS capability probe has not finished yet.', platform, backend: backend.name };
  let caps: NativeOsCapabilities = { screenshot: false, accessibilityTree: false, elementNames: false };
  let probedAt = 0;
  let inflight: Promise<ComputerDriverAvailability> | null = null;

  const probe = (): Promise<ComputerDriverAvailability> => {
    if (inflight) return inflight;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), PROBE_TIMEOUT_MS * 6);
    inflight = backend
      .probe(ac.signal)
      .then(
        (r) => {
          caps = r.capabilities;
          return { available: r.available, state: r.available ? 'available' : 'unavailable', reason: r.reason, platform, backend: backend.name } as ComputerDriverAvailability;
        },
        (err: unknown) => ({
          available: false,
          state: 'unavailable',
          reason: err instanceof NativeAbort ? 'Native OS capability probe timed out.' : `Native OS capability probe failed: ${err instanceof Error ? err.message : String(err)}`,
          platform,
          backend: backend.name,
        }) as ComputerDriverAvailability,
      )
      .then((a) => {
        clearTimeout(timer);
        state = { ...a, probedAt: new Date(now()).toISOString() };
        probedAt = now();
        inflight = null;
        return state;
      });
    return inflight;
  };
  if (options.probeOnCreate !== false) void probe();

  async function assertFocused(target: NativeWindow, allowlist: readonly string[], signal: AbortSignal): Promise<NativeWindow> {
    const active = await backend.activeWindow(signal);
    if (!active) throw new NativeFailure(COMPUTER_FOCUS_MISMATCH_CODE, 'No focused window could be read; nothing was sent.');
    const sameWindow = active.id === target.id || (backend.name === 'macos' && active.pid === target.pid);
    const allowlisted = allowlist.some((a) => windowMatchesApp(active, a));
    if (!sameWindow || !allowlisted) {
      throw new NativeFailure(
        COMPUTER_FOCUS_MISMATCH_CODE,
        `The focused window is ${active.appId || active.processName || 'unknown'} (pid ${active.pid ?? '?'}), not the verified allowlisted target; nothing was sent.`,
      );
    }
    return active;
  }

  function checkAbort(signal: AbortSignal): void {
    if (signal.aborted) throw new NativeAbort();
  }

  async function perform(req: ComputerDriverRequest): Promise<ComputerDriverResult> {
    const signal = req.signal;
    const allowlist = [...(req.appAllowlist ?? [])];
    if (!allowlist.some((a) => a.toLowerCase() === req.targetApp.toLowerCase())) {
      throw new NativeFailure(COMPUTER_NATIVE_APP_NOT_ALLOWLISTED_CODE, `'${req.targetApp}' is not in the session appAllowlist.`);
    }
    const candidates = await backend.findWindows(req.targetApp, signal);
    checkAbort(signal);
    if (candidates.length === 0) {
      throw new NativeFailure(COMPUTER_WINDOW_NOT_FOUND_CODE, `No visible window whose real process/class identity is '${req.targetApp}'.`);
    }
    const active = await backend.activeWindow(signal);
    let target = (active && candidates.find((c) => c.id === active.id)) ?? candidates[0]!;
    const label = `${target.appId || target.processName} (pid ${target.pid ?? '?'})`;

    if (req.action === 'inspect_tree') {
      const tree = await backend.inspectTree(target, signal);
      return { ok: true, summary: `Read the accessibility tree of ${label}.`, accessibilityTree: tree.slice(0, MAX_TREE_CHARS) };
    }
    if (req.action === 'screenshot' && !backend.screenshotNeedsFocus) {
      const png = await backend.screenshot(target, signal);
      return screenshotResult(png, label);
    }

    if (!active || active.id !== target.id) {
      await backend.focus(target, signal);
      checkAbort(signal);
    }
    // Verify the REAL focused window before anything else happens.
    target = { ...(await assertFocused(target, allowlist, signal)), bounds: target.bounds };
    if (req.action === 'focus') return { ok: true, summary: `Focused ${label}; verified as the active window.` };
    if (req.action === 'screenshot') return screenshotResult(await backend.screenshot(target, signal), label);

    const resolveBounds = async (): Promise<NativeWindow> => {
      if (target.bounds) return target;
      const fresh = (await backend.findWindows(req.targetApp, signal)).find((c) => c.id === target.id);
      return fresh?.bounds ? { ...target, bounds: fresh.bounds } : target;
    };

    const clickSelector = async (selector: string): Promise<string> => {
      const pt = parseWindowPoint(selector);
      if (pt) {
        let w = target;
        if (backend.name === 'linux-x11') {
          // xdotool moves relative to the window itself; bounds only needed for the range check.
          w = await resolveLinuxBounds(w);
        } else {
          w = await resolveBounds();
        }
        if (w.bounds && (pt.x >= w.bounds.width || pt.y >= w.bounds.height)) {
          throw new NativeFailure(COMPUTER_SELECTOR_INVALID_CODE, `Point (${pt.x}, ${pt.y}) is outside the ${w.bounds.width}x${w.bounds.height} target window.`);
        }
        await assertFocused(target, allowlist, signal);
        checkAbort(signal);
        await backend.clickAt(w, pt.x, pt.y, signal);
        return `clicked (${pt.x}, ${pt.y}) in ${label}`;
      }
      if (!selector.trim() || selector.length > 256 || /[\0\r\n]/.test(selector)) throw new NativeFailure(COMPUTER_SELECTOR_INVALID_CODE, 'Invalid element selector.');
      await assertFocused(target, allowlist, signal);
      checkAbort(signal);
      await backend.clickElement(target, selector, signal);
      return `clicked element ${JSON.stringify(selector.slice(0, 80))} in ${label}`;
    };

    const resolveLinuxBounds = async (w: NativeWindow): Promise<NativeWindow> => {
      const r = await ctx.run('xdotool', ['getwindowgeometry', '--shell', w.id], { signal });
      if (r.error === 'aborted') throw new NativeAbort();
      if (r.error || r.exitCode !== 0) return w;
      const kv = Object.fromEntries(r.stdout.toString('utf8').split(/\r?\n/).map((l) => l.split('=')).filter((p) => p.length === 2).map(([k, v]) => [k!.trim(), Number(v)]));
      return Number.isFinite(kv.WIDTH) && Number.isFinite(kv.HEIGHT) ? { ...w, bounds: { x: kv.X ?? 0, y: kv.Y ?? 0, width: kv.WIDTH!, height: kv.HEIGHT! } } : w;
    };

    let note = '';
    switch (req.action) {
      case 'click': {
        if (!req.selector) throw new NativeFailure(COMPUTER_SELECTOR_INVALID_CODE, 'click requires a selector ("x,y" window coordinates or an accessible element name).');
        note = await clickSelector(req.selector);
        break;
      }
      case 'type': {
        const text = req.text ?? '';
        if (!text || text.length > MAX_TYPED_CHARS) throw new NativeFailure(COMPUTER_SELECTOR_INVALID_CODE, 'type requires 1..32768 characters.');
        if (req.selector) await clickSelector(req.selector);
        await assertFocused(target, allowlist, signal);
        checkAbort(signal);
        await backend.typeText(target, text, signal);
        note = `typed ${text.length} chars into ${label}`;
        break;
      }
      case 'shortcut': {
        if (!req.shortcut) throw new NativeFailure(COMPUTER_SHORTCUT_UNSUPPORTED_CODE, 'shortcut is required.');
        await assertFocused(target, allowlist, signal);
        checkAbort(signal);
        await backend.pressKeys(target, req.shortcut, signal);
        note = `pressed ${req.shortcut} in ${label}`;
        break;
      }
      case 'submit':
      case 'delete': {
        if (req.selector) await clickSelector(req.selector);
        await assertFocused(target, allowlist, signal);
        checkAbort(signal);
        await backend.pressKeys(target, req.action === 'submit' ? 'enter' : 'delete', signal);
        note = `${req.action === 'submit' ? 'submitted (Enter)' : 'pressed Delete'} in ${label}`;
        break;
      }
      default:
        throw new NativeFailure(COMPUTER_SELECTOR_INVALID_CODE, `Unsupported computer action '${String(req.action)}'.`);
    }
    // Report (never hide) a focus change caused by the action itself.
    const after = await backend.activeWindow(signal).catch(() => null);
    const drift = after && !allowlist.some((a) => windowMatchesApp(after, a)) ? ` Focus is now on non-allowlisted ${after.appId || after.processName}; further actions will be refused.` : '';
    return { ok: true, summary: `Native OS ${note}.${drift}` };
  }

  function screenshotResult(png: Buffer, label: string): ComputerDriverResult {
    if (png.length === 0) throw new NativeFailure(COMPUTER_SCREENSHOT_UNAVAILABLE_CODE, 'The window screenshot was empty.');
    return {
      ok: true,
      summary: `Captured a screenshot of ${label}; OS-level screenshots cannot mask sensitive fields, so it is not attested as masked.`,
      screenshot: { mimeType: 'image/png', imageBase64: png.toString('base64'), alreadyMasked: false },
    };
  }

  return {
    kind: 'os',
    backendName: backend.name,
    probe,
    availability() {
      if (state.state !== 'probing' && now() - probedAt > ttl) void probe();
      return state;
    },
    capabilities: () => ({ ...caps }),
    actionSupport: () => {
      const all: ComputerActionKind[] = ['inspect_tree', 'screenshot', 'focus', 'click', 'type', 'shortcut', 'submit', 'delete'];
      const unsupported: Partial<Record<ComputerActionKind, string>> = {};
      if (!caps.screenshot) unsupported.screenshot = `No window screenshot tool was found on this host (${backend.name}); screenshots are unavailable.`;
      const notes: string[] = [];
      if (!caps.elementNames) notes.push('element names are not available (no accessibility bridge): click/type selectors must be "x,y" window coordinates');
      if (!caps.accessibilityTree) notes.push('inspect_tree returns window-level information only');
      return {
        supported: all.filter((a) => !unsupported[a]),
        unsupported,
        ...(notes.length ? { note: `Native OS (${backend.name}): ${notes.join('; ')}.` } : {}),
      };
    },
    async run(req) {
      if (req.signal.aborted) return { ok: false, aborted: true, code: COMPUTER_ACTION_ABORTED_CODE, summary: 'Computer action aborted before dispatch.' };
      if (!state.available) {
        return { ok: false, code: COMPUTER_NATIVE_UNAVAILABLE_CODE, summary: `${COMPUTER_NATIVE_UNAVAILABLE_CODE}: ${state.reason}` };
      }
      if (!req.targetApp || /[\0\r\n]/.test(req.targetApp) || req.targetApp.length > 256) {
        return { ok: false, code: COMPUTER_SELECTOR_INVALID_CODE, summary: 'Invalid target application name.' };
      }
      try {
        return await perform(req);
      } catch (err) {
        if (err instanceof NativeAbort || req.signal.aborted) {
          return { ok: false, aborted: true, code: COMPUTER_ACTION_ABORTED_CODE, summary: `${COMPUTER_ACTION_ABORTED_CODE}: computer action aborted; the OS helper process was killed.` };
        }
        if (err instanceof NativeFailure) {
          if (err.code === COMPUTER_NATIVE_UNAVAILABLE_CODE) void probe();
          return { ok: false, code: err.code, summary: `${err.code}: ${err.message}` };
        }
        return { ok: false, code: COMPUTER_NATIVE_COMMAND_FAILED_CODE, summary: `${COMPUTER_NATIVE_COMMAND_FAILED_CODE}: ${err instanceof Error ? err.message : String(err)}` };
      }
    },
  };
}
