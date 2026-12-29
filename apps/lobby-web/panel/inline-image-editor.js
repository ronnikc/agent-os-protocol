// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

// Shared by the offline Workbench bundle and hosted panel. No external images, styles or scripts.
export function openInlineEditor({ root, threadId, source, validate, attach, cancel, hosted = false }) {
  const dialog = document.createElement('dialog');
  dialog.className = 'p54-editor wb-panel rounded-xl p-4 max-w-full';
  dialog.dataset.testid = hosted ? 'hosted-inline-markup-dialog' : 'inline-image-markup-modal';
  dialog.setAttribute('aria-label', 'Annotate screenshot');
  dialog.innerHTML = '<h2>Annotate screenshot</h2>' +
    '<p>Choose or paste an image, then drag to draw. The last crop sets the output area.</p>' +
    '<input type="file" accept="image/png,image/jpeg,image/webp" data-testid="markup-source" aria-label="Choose screenshot">' +
    '<div class="p39-hosted-actions flex gap-2 flex-wrap" data-tools></div>' +
    '<label>Callout <input class="wb-input" maxlength="200" data-testid="hosted-markup-callout"></label>' +
    '<canvas class="p54-markup-canvas max-w-full" hidden aria-label="Screenshot canvas"></canvas>' +
    '<p role="status">PNG, JPEG or WebP up to 8 MiB. Check for sensitive information before sharing.</p>' +
    '<div class="p39-hosted-actions flex gap-2" data-actions></div>';
  const canvas = dialog.querySelector('canvas');
  canvas.dataset.testid = hosted ? 'hosted-markup-canvas' : 'markup-canvas';
  const ctx = canvas.getContext('2d');
  const input = dialog.querySelector('input[type=file]');
  const note = dialog.querySelector('input[maxlength]');
  const status = dialog.querySelector('[role=status]');
  const tools = dialog.querySelector('[data-tools]');
  const actions = dialog.querySelector('[data-actions]');
  const controller = new AbortController();
  let image, digest, mime, start, tool = 'arrow', busy = false, seq = 0, closed = false;
  const marks = [];
  const button = (parent, label, id, run) => {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = label; b.className = 'p39-btn-secondary wb-btn';
    b.dataset.testid = id;
    b.addEventListener('click', run);
    parent.append(b);
    return b;
  };
  function dispose() {
    if (closed) return;
    closed = true;
    controller.abort();
    image?.close();
    dialog.close();
    dialog.remove();
  }
  function dismiss() { dispose(); cancel(); }
  function fail(err) {
    status.textContent = err instanceof Error ? err.message : 'Unable to edit the image.';
  }
  function ready() {
    apply.disabled = busy || !image || marks.length === 0;
    input.disabled = busy;
    for (const el of tools.children) el.disabled = busy;
  }
  function draw(preview) {
    if (!image) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0);
    const scale = Math.max(1, canvas.width / 600);
    for (const op of preview ? [...marks, preview] : marks) {
      ctx.strokeStyle = op.kind === 'crop' ? '#ffdb67' : '#00e5d4';
      ctx.fillStyle = ctx.strokeStyle;
      ctx.lineWidth = 2.5 * scale;
      if (op.kind === 'arrow') {
        const angle = Math.atan2(op.y2 - op.y1, op.x2 - op.x1);
        ctx.beginPath(); ctx.moveTo(op.x1, op.y1); ctx.lineTo(op.x2, op.y2); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(op.x2, op.y2);
        for (const delta of [-0.45, 0.45]) ctx.lineTo(op.x2 - 14*scale*Math.cos(angle+delta), op.y2 - 14*scale*Math.sin(angle+delta));
        ctx.closePath(); ctx.fill();
      } else if (op.kind === 'callout') {
        ctx.font = 'bold ' + Math.round(15*scale) + 'px system-ui';
        ctx.fillStyle = '#071219'; ctx.fillRect(op.x, op.y-16*scale, ctx.measureText(op.text).width+6*scale, 21*scale);
        ctx.fillStyle = '#fff'; ctx.fillText(op.text, op.x+3*scale, op.y);
      } else if (op.kind === 'box' || preview) ctx.strokeRect(op.x, op.y, op.width, op.height);
    }
    const crop = marks.find(m => m.kind === 'crop');
    if (crop && !preview) {
      ctx.fillStyle = '#05080a99'; ctx.beginPath(); ctx.rect(0,0,canvas.width,canvas.height);
      ctx.rect(crop.x,crop.y,crop.width,crop.height); ctx.fill('evenodd');
    }
    status.textContent = marks.length + ' marks · ' + (crop?.width ?? canvas.width) + ' × ' + (crop?.height ?? canvas.height);
    ready();
  }
  async function load(file) {
    if (!file || closed || busy) return;
    const id = ++seq;
    try {
      if (!file.size || file.size > 8*1024*1024 || !['image/png','image/jpeg','image/webp'].includes(file.type)) throw new Error('Choose a PNG, JPEG or WebP up to 8 MiB.');
      const bytes = new Uint8Array(await file.arrayBuffer());
      const sig = String.fromCharCode(...bytes.subarray(0,12));
      if (file.type === 'image/png' ? !sig.startsWith('\x89PNG\r\n\x1a\n') :
          file.type === 'image/jpeg' ? !sig.startsWith('\xff\xd8\xff') : !sig.startsWith('RIFF') || sig.slice(8) !== 'WEBP') throw new Error('Image type mismatch.');
      const hash = await crypto.subtle.digest('SHA-256', bytes);
      const next = await createImageBitmap(file);
      if (closed || seq !== id) { next.close(); return; }
      if (next.width * next.height > 16777216 || next.width > 8192 || next.height > 8192) {
        next.close(); throw new Error('Choose a smaller image (16 megapixels maximum).');
      }
      digest = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2,'0')).join('');
      mime = file.type;
      image?.close(); image = next; marks.length = 0;
      canvas.width = next.width; canvas.height = next.height; canvas.hidden = false;
      draw();
    } catch (err) { if (seq === id) fail(err); }
  }
  function shape(a,b) {
    if (tool === 'arrow') return {kind:tool, x1:a.x,y1:a.y,x2:b.x,y2:b.y};
    if (tool === 'callout') return {kind:tool,x:a.x,y:a.y,text:note.value.trim()};
    return {kind:tool,x:Math.min(a.x,b.x),y:Math.min(a.y,b.y),width:Math.abs(a.x-b.x),height:Math.abs(a.y-b.y)};
  }
  async function add(op) {
    if (!image || busy || closed) return;
    if (marks.length >= 64) { status.textContent = 'Maximum 64 marks.'; return; }
    if (op.kind === 'crop' && (op.width < 8 || op.height < 8)) { status.textContent = 'Crop at least 8 × 8 pixels.'; return; }
    if (op.kind === 'box' && (!op.width || !op.height)) return;
    if (op.kind === 'callout') {
      if (!op.text) { status.textContent = 'Enter a callout first.'; return; }
      busy = true; ready();
      try {
        // Redact before any text is painted into the output image.
        const safe = await validate({callout: op.text}, controller.signal);
        if (closed || !safe?.text) return;
        op.text = safe.text;
        note.value = '';
      } catch (err) { fail(err); return; }
      finally { busy = false; ready(); }
    }
    if (op.kind === 'crop') {
      const prior = marks.findIndex(m => m.kind === 'crop');
      if (prior >= 0) marks.splice(prior,1);
    }
    marks.push(op); draw();
  }
  const point = ev => {
    const r = canvas.getBoundingClientRect();
    return {x:Math.round(Math.min(1,Math.max(0,(ev.clientX-r.left)/r.width))*canvas.width),
      y:Math.round(Math.min(1,Math.max(0,(ev.clientY-r.top)/r.height))*canvas.height)};
  };
  canvas.onpointerdown = ev => {
    if (busy || !image || !ev.isPrimary) return;
    start = point(ev); canvas.setPointerCapture(ev.pointerId);
  };
  canvas.onpointermove = ev => { if (start && tool !== 'callout') draw(shape(start,point(ev))); };
  canvas.onpointercancel = () => { start = null; draw(); };
  canvas.onpointerup = ev => { if (!start) return; const op = shape(start,point(ev)); start = null; void add(op); };
  for (const id of ['arrow','box','callout','crop']) {
    const b = button(tools, id[0].toUpperCase()+id.slice(1),'markup-tool-'+id,() => {
      tool = id;
      for (const item of tools.querySelectorAll('[aria-pressed]')) item.setAttribute('aria-pressed',String(item === b));
      if (id === 'callout') note.focus();
    });
    b.setAttribute('aria-pressed',String(tool === id));
  }
  button(tools, 'Quick mark', 'markup-quick-add-btn', () => {
    if (!image) { status.textContent = 'Choose or paste a screenshot first.'; return; }
    void add(shape({x:Math.floor(canvas.width/4),y:Math.floor(canvas.height/4)},
      {x:Math.ceil(canvas.width*.75),y:Math.ceil(canvas.height*.75)}));
  });
  button(tools, 'Undo', 'markup-undo', () => { marks.pop(); draw(); });
  button(actions, 'Cancel', hosted ? 'hosted-markup-cancel-btn' : 'markup-cancel-btn', dismiss);
  const apply = button(actions, 'Attach annotated PNG', hosted ? 'hosted-markup-apply-btn' : 'markup-submit-btn', async () => {
    if (busy || !image || !marks.length) return;
    busy = true; ready();
    try {
      draw();
      const crop = marks.find(m => m.kind === 'crop');
      const output = document.createElement('canvas');
      output.width = crop?.width ?? canvas.width; output.height = crop?.height ?? canvas.height;
      output.getContext('2d').drawImage(canvas, -(crop?.x ?? 0), -(crop?.y ?? 0));
      const png = output.toDataURL('image/png').split(',')[1];
      if (!png || atob(png).length > 524288) throw new Error('Crop to a smaller area to fit a 512 KiB thread attachment.');
      const payload = { threadId, sourceArtifactId: 'image-'+digest, sourceSha256: digest, sourceMimeType: mime,
        imageWidth: canvas.width, imageHeight: canvas.height, operations: marks, annotatedPngBase64: png };
      const {artifact} = await validate(payload, controller.signal);
      if (closed) return;
      if (!artifact?.bindingSha256 || artifact.threadId !== threadId || artifact.sourceSha256 !== digest ||
          artifact.redactionsApplied || artifact.injectionWarnings?.length) throw new Error('Review the screenshot and callouts.');
      attach({ ...payload, operations: artifact.operations, bindingSha256: artifact.bindingSha256 });
      dispose();
    } catch (err) { fail(err); }
    finally { busy = false; ready(); }
  });
  input.onchange = () => { void load(input.files?.[0]); };
  dialog.addEventListener('paste', ev => {
    const file = ev.clipboardData?.files?.[0];
    if (file) { ev.preventDefault(); void load(file); }
  });
  dialog.addEventListener('cancel', ev => { ev.preventDefault(); dismiss(); });
  dialog.addEventListener('keydown', ev => { if (ev.key === 'Enter' && ev.target instanceof HTMLInputElement) ev.preventDefault(); });
  root.appendChild(dialog); dialog.showModal(); ready();
  if (source instanceof Blob) void load(source);
  else if (source && /^[a-zA-Z0-9+/]+={0,2}$/.test(source)) {
    void load(new Blob([Uint8Array.from(atob(source), c => c.charCodeAt(0))], {type:'image/png'}));
  }
  return dispose;
}
