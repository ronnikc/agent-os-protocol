// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

/**
 * Drop-in Zero-Framework `<agent-os-assist>` Web Component (Phase 7 Sprint 7.4.0).
 *
 * Embed in any React, Next.js, Vue, WordPress, or static HTML app with a single tag:
 *   <script type="module" src="/ui-assist-widget.js"></script>
 *   <agent-os-assist relay-url="ws://127.0.0.1:4722" agent-id="ui-assist"></agent-os-assist>
 */

export class AgentOsAssistElement extends (typeof HTMLElement !== 'undefined' ? HTMLElement : class {}) {
  constructor() {
    super();
    this._open = false;
    this._consoleErrors = [];
    this._mode = 'suggest';
    this._sandboxTaskId = null;
    this._undoId = null;
  }

  connectedCallback() {
    if (!this.shadowRoot && typeof this.attachShadow === 'function') {
      this.attachShadow({ mode: 'open' });
    }
    this._installErrorCapture();
    this._render();
  }

  _installErrorCapture() {
    if (typeof window === 'undefined' || this._errorHookInstalled) return;
    this._errorHookInstalled = true;
    window.addEventListener('error', (ev) => {
      this._consoleErrors.push({ level: 'error', message: String(ev.message || 'Window error') });
      if (this._consoleErrors.length > 15) this._consoleErrors.shift();
    });
  }

  collectDiagnostics(selector = '') {
    const a11yViolations = [];
    if (typeof document !== 'undefined') {
      document.querySelectorAll('img:not([alt])').forEach((img, idx) => {
        if (idx < 10) {
          a11yViolations.push({
            ruleId: 'image-alt',
            impact: 'serious',
            selector: img.id ? `#${img.id}` : 'img',
            summary: 'Image element missing alt attribute.',
          });
        }
      });
    }
    return {
      url: typeof location !== 'undefined' ? location.href : '',
      selector,
      viewport: typeof window !== 'undefined' ? { width: window.innerWidth, height: window.innerHeight } : undefined,
      consoleErrors: [...this._consoleErrors],
      a11yViolations,
    };
  }

  _render() {
    if (!this.shadowRoot) return;
    const relayUrl = this.getAttribute('relay-url') || 'ws://127.0.0.1:4722';
    const agentId = this.getAttribute('agent-id') || 'ui-assist';
    this.shadowRoot.innerHTML = `
      <style>
        :host { position: fixed; right: 18px; bottom: 18px; z-index: 2147483000; font-family: system-ui, sans-serif; }
        .fab { background: #111827; color: #f9fafb; border: 1px solid #374151; border-radius: 999px; padding: 10px 14px; cursor: pointer; font-weight: 600; font-size: 13px; box-shadow: 0 8px 24px rgba(0,0,0,0.3); }
        .panel { width: 340px; background: #0f172a; color: #e2e8f0; border: 1px solid #334155; border-radius: 12px; padding: 12px; margin-bottom: 10px; box-shadow: 0 12px 32px rgba(0,0,0,0.45); display: ${this._open ? 'block' : 'none'}; }
        .row { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
        .meta { font-size: 11px; color: #94a3b8; margin-top: 4px; }
        textarea { width: 100%; box-sizing: border-box; margin-top: 8px; border-radius: 8px; border: 1px solid #334155; background: #1e293b; color: #f8fafc; padding: 8px; font-size: 12px; min-height: 64px; }
        .actions { display: flex; gap: 6px; margin-top: 8px; flex-wrap: wrap; }
        button.act { background: #2563eb; color: #fff; border: 0; border-radius: 6px; padding: 6px 10px; cursor: pointer; font-size: 12px; }
        button.sec { background: #334155; color: #e2e8f0; border: 0; border-radius: 6px; padding: 6px 10px; cursor: pointer; font-size: 12px; }
      </style>
      <div class="panel" role="dialog" aria-label="Agent OS UI Assist">
        <div class="row">
          <strong>Agent OS UI Assist</strong>
          <button class="sec" id="aoa-close" aria-label="Close">×</button>
        </div>
        <div class="meta">Mode: <strong>${this._mode}</strong> · Agent: ${agentId} · Relay: ${relayUrl}</div>
        <textarea id="aoa-prompt" placeholder="Ask UI Assist to inspect or suggest a sandboxed change…"></textarea>
        <div class="actions">
          <button class="act" id="aoa-send">Send + Diagnostics</button>
          <button class="sec" id="aoa-preview">Preview Diff</button>
          <button class="sec" id="aoa-undo">1-Click Undo</button>
        </div>
        <div id="aoa-status" class="meta" role="status">Suggest-only by default — edits require Preview Diff approval.</div>
      </div>
      <button class="fab" id="aoa-toggle" aria-expanded="${this._open}">Agent OS Assist</button>
    `;

    this.shadowRoot.getElementById('aoa-toggle')?.addEventListener('click', () => {
      this._open = !this._open;
      this._render();
    });
    this.shadowRoot.getElementById('aoa-close')?.addEventListener('click', () => {
      this._open = false;
      this._render();
    });
    this.shadowRoot.getElementById('aoa-send')?.addEventListener('click', () => {
      const prompt = this.shadowRoot.getElementById('aoa-prompt')?.value?.trim() || '';
      const diag = this.collectDiagnostics();
      this.dispatchEvent(new CustomEvent('agent-os-assist-request', {
        detail: { agentId, relayUrl, prompt, diagnostics: diag, mode: this._mode },
        bubbles: true,
        composed: true,
      }));
      const status = this.shadowRoot.getElementById('aoa-status');
      if (status) status.textContent = `Sent request with ${diag.consoleErrors.length} console & ${diag.a11yViolations.length} a11y diagnostic(s).`;
    });
  }
}

if (typeof customElements !== 'undefined' && !customElements.get('agent-os-assist')) {
  customElements.define('agent-os-assist', AgentOsAssistElement);
}
