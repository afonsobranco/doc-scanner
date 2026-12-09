import * as C from './core.js';
import * as DB from './db.js';

/* ---------- Small helpers ---------- */
const K = { theme: 'doc-scanner-theme', ui: 'doc-scanner-ui' }; // prefixed: the origin is shared with other tools
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const icon = id => `<svg class="i" aria-hidden="true"><use href="#i-${id}"/></svg>`;
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
// Lets the page paint before heavy work. requestAnimationFrame doesn't run in background tabs, hence the timer.
const nextFrame = () => new Promise(r => { let done = false; const go = () => { if (!done) { done = true; setTimeout(r, 0); } }; requestAnimationFrame(go); setTimeout(go, 60); });
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
function lsDel(k) { try { localStorage.removeItem(k); } catch (e) {} }
const mobile = matchMedia('(pointer: coarse)').matches;

/* ---------- State ---------- */
let pages = [];
let ui = { filter: 'clean', weight: 50, paper: 'a4', quality: 'standard', name: '' };
let canStore = true;
try { ui = { ...ui, ...JSON.parse(lsGet(K.ui) || '{}') }; } catch (e) {}
if (!C.FILTERS[ui.filter]) ui.filter = 'clean';
if (!C.PAPER[ui.paper]) ui.paper = 'a4';
if (!C.QUALITY[ui.quality]) ui.quality = 'standard';
const saveUI = () => lsSet(K.ui, JSON.stringify(ui));
const byId = id => pages.find(p => p.id === id);

/* ---------- Images ---------- */
function canvas(w, h) { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; }
const ctx = c => c.getContext('2d', { willReadFrequently: true });
function toBlob(c, type, q) { return new Promise((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error('Could not encode the image'))), type, q)); }
function toCanvas(img) { const c = canvas(img.width, img.height); c.getContext('2d').putImageData(new ImageData(img.data, img.width, img.height), 0, 0); return c; }
const dims = b => [b.naturalWidth || b.videoWidth || b.width, b.naturalHeight || b.videoHeight || b.height];

/** Decodes a photo, turned upright from its EXIF orientation. */
async function decode(blob) {
  if ('createImageBitmap' in window) {
    try { return await createImageBitmap(blob, { imageOrientation: 'from-image' }); } catch (e) {}
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
}

function drawScaled(src, maxLong, into) {
  const [w, h] = dims(src);
  const k = Math.min(1, maxLong / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * k)), chh = Math.max(1, Math.round(h * k));
  const c = into || canvas(cw, chh);
  if (c.width !== cw || c.height !== chh) { c.width = cw; c.height = chh; }
  const x = ctx(c);
  x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
  x.drawImage(src, 0, 0, cw, chh);
  return c;
}

/* Decoded sources are cached briefly: two canvases (keyed by page, source version and size) and the
   pixels of the last one used. Evicted canvases are shrunk to nothing, which frees their memory on iOS. */
const srcCache = new Map();
let lastPixels = { key: '', data: null };
function srcKey(p, maxLong) { return `${p.id}:${p.srcRev}:${Math.min(Math.max(p.w, p.h), Math.ceil(maxLong / 256) * 256)}`; }
async function sourceCanvas(p, maxLong) {
  const key = srcKey(p, maxLong);
  if (srcCache.has(key)) { const v = srcCache.get(key); srcCache.delete(key); srcCache.set(key, v); return v; }
  const bmp = await decode(p.blob);
  const c = drawScaled(bmp, +key.split(':')[2]);
  bmp.close?.();
  srcCache.set(key, c);
  while (srcCache.size > 2) {
    const k = srcCache.keys().next().value, old = srcCache.get(k);
    srcCache.delete(k);
    if (old !== ed.src) { old.width = old.height = 0; }
    if (lastPixels.key === k) lastPixels = { key: '', data: null };
  }
  return c;
}
async function sourcePixels(p, maxLong) {
  const key = srcKey(p, maxLong);
  if (lastPixels.key === key) return lastPixels.data;
  const c = await sourceCanvas(p, maxLong);
  lastPixels = { key, data: ctx(c).getImageData(0, 0, c.width, c.height) };
  return lastPixels.data;
}

/** The flattened, filtered page as RGBA, with its long side at most `long` (bwLong for B&W). */
async function renderPage(p, long, bwLong) {
  const quad = p.quad.map(([x, y]) => [x * p.w, y * p.h]);
  const nat = C.pageSize(quad, p.w, p.h);
  const t = p.filter === 'bw' ? C.fitLong(nat.w, nat.h, bwLong, 1.6) : C.fitLong(nat.w, nat.h, long, 1);
  const need = Math.min(1, (t.w / nat.w) * 1.25);
  const src = await sourcePixels(p, Math.max(64, Math.round(Math.max(p.w, p.h) * need)));
  // A 0.5% inset keeps the thin line of desk that bilinear sampling picks up at the page edge out of the scan.
  const q = C.rotateQuad(C.insetQuad(quad.map(([x, y]) => [x * src.width / p.w, y * src.height / p.h]), 0.005), p.rot);
  const odd = (p.rot / 90) % 2 !== 0;
  const out = C.warp(src, q, odd ? t.h : t.w, odd ? t.w : t.h);
  return C.applyFilter(out, p.filter, p.weight);
}

/* ---------- Pages ---------- */
const thumbs = new Map(); // id → { rev, url }
function thumbURL(p) {
  if (!p.thumb) return '';
  const t = thumbs.get(p.id);
  if (t && t.rev === p.rev) return t.url;
  if (t) URL.revokeObjectURL(t.url);
  const url = URL.createObjectURL(p.thumb);
  thumbs.set(p.id, { rev: p.rev, url });
  return url;
}
async function refreshThumb(p) {
  const out = await renderPage(p, 720, 960);
  p.thumb = await toBlob(drawScaled(toCanvas(out), 360), 'image/jpeg', 0.82);
}

/* Tells Tuna Sync (Google Drive) that the scan changed. Thumbnail refreshes and pulls from Drive persist with sync = false. */
function syncChanged() { try { window.TunaSync?.changed('doc-scanner'); } catch (e) {} }
async function persist(list, sync = true) {
  if (canStore) { try { await DB.putPages(list); } catch (e) { storageFailed(); } }
  if (sync) syncChanged();
}
function storageFailed() { canStore = false; $('#storage-banner').hidden = false; }
function renumber() { pages.forEach((p, i) => { p.order = i; }); }

/** Prepares a photo: kept as is when small enough, otherwise shrunk; then the page edges are looked for. */
async function prepareSource(blob) {
  const bmp = await decode(blob);
  const [w0, h0] = dims(bmp);
  if (!w0 || !h0) throw new Error('Empty image');
  let keep = blob, w = w0, h = h0;
  if (Math.max(w0, h0) > C.MAX_SOURCE || !/^image\/(jpeg|png|webp)$/.test(blob.type)) {
    const c = drawScaled(bmp, C.MAX_SOURCE);
    keep = await toBlob(c, 'image/jpeg', 0.92);
    [w, h] = [c.width, c.height];
  }
  const small = drawScaled(bmp, C.DETECT_SIZE);
  bmp.close?.();
  const r = C.detectQuad(ctx(small).getImageData(0, 0, small.width, small.height));
  return { blob: keep, w, h, quad: r.quad.map(([x, y]) => [x / small.width, y / small.height]), found: r.found };
}

async function createPage(blob) {
  const s = await prepareSource(blob);
  const p = {
    id: uid(), order: pages.length, created: Date.now(), blob: s.blob, w: s.w, h: s.h, srcRev: 1,
    quad: s.quad, autoQuad: s.quad, found: s.found, edited: false,
    filter: ui.filter, weight: ui.weight, rot: 0, rev: 1, thumb: null,
  };
  pages.push(p);
  render();
  await refreshThumb(p);
  render();
  await persist([p]);
  return p;
}

async function replacePage(id, blob) {
  const p = byId(id);
  if (!p) return;
  const s = await prepareSource(blob);
  Object.assign(p, { blob: s.blob, w: s.w, h: s.h, quad: s.quad, autoQuad: s.quad, found: s.found, edited: false, srcRev: p.srcRev + 1, rev: p.rev + 1 });
  await refreshThumb(p);
  render();
  await persist([p]);
}

const isImage = f => f.type.startsWith('image/') || /\.(jpe?g|png|webp|heic|heif|avif|gif|bmp)$/i.test(f.name || '');
async function addFiles(files) {
  const list = files.filter(isImage);
  if (!list.length) { toast('Choose photos (JPG, PNG, …).'); return; }
  if (list.length > 1) toast(`Adding ${plural(list.length, 'photo')}…`);
  const added = [];
  for (const f of list) {
    try { added.push(await createPage(f)); } catch (e) { toast(`Couldn't open ${f.name || 'that photo'}.`); }
  }
  if (added.length === 1) openEditor(added[0].id);
  else if (added.length) toast(`${plural(added.length, 'page')} added. Tap one to check its corners.`);
}

/* ---------- Page grid ---------- */
function render() {
  const has = pages.length > 0;
  $('#empty').hidden = has;
  $('#doc').hidden = !has;
  $('#actionbar').hidden = !has;
  $('#doc-count').textContent = plural(pages.length, 'page');
  const last = pages.length - 1;
  $('#pages').innerHTML = pages.map((p, i) => {
    const n = i + 1, url = thumbURL(p);
    return `<li class="pg" data-id="${p.id}">
      <button type="button" class="pg-img" data-edit aria-label="Page ${n}: adjust corners and filter">${url ? `<img src="${url}" alt="">` : '<span class="busy">Processing…</span>'}</button>
      <span class="pg-num" aria-hidden="true">${n}</span>
      ${!p.found && !p.edited ? `<span class="pg-warn" title="No page edges found: check the corners">${icon('alert')}Check</span>` : ''}
      <div class="pg-bar">
        <button type="button" class="grip" aria-label="Move page ${n}: drag, or use the arrow keys">${icon('grip')}</button>
        <button type="button" data-move="-1" aria-label="Move page ${n} earlier" ${i === 0 ? 'disabled' : ''}>${icon('left')}</button>
        <button type="button" data-move="1" aria-label="Move page ${n} later" ${i === last ? 'disabled' : ''}>${icon('right')}</button>
        <button type="button" data-del aria-label="Delete page ${n}">${icon('trash')}</button>
      </div>
    </li>`;
  }).join('') + `<li><button type="button" class="pg-add" data-action="scan">${icon('plus')}Add page</button></li>`;
}

function movePage(id, to, focusSel) {
  const from = pages.findIndex(p => p.id === id);
  if (from < 0 || to < 0 || to >= pages.length || to === from) return;
  pages = C.moveItem(pages, from, to);
  renumber();
  render();
  persist(pages);
  if (focusSel) ($(`#pages li[data-id="${CSS.escape(id)}"] ${focusSel}:not(:disabled)`) || $(`#pages li[data-id="${CSS.escape(id)}"] .grip`))?.focus();
}

function deletePage(id) {
  const i = pages.findIndex(p => p.id === id);
  if (i < 0) return;
  const [p] = pages.splice(i, 1);
  renumber();
  render();
  if (canStore) DB.delPage(id).then(syncChanged, storageFailed); else syncChanged();
  toast(`Page ${i + 1} deleted.`, {
    undo: () => { pages.splice(Math.min(i, pages.length), 0, p); renumber(); render(); persist(pages); },
  });
}

$('#pages').addEventListener('click', e => {
  const li = e.target.closest('.pg');
  if (!li) return;
  const id = li.dataset.id;
  if (e.target.closest('[data-edit]')) openEditor(id);
  else if (e.target.closest('[data-del]')) deletePage(id);
  else {
    const m = e.target.closest('[data-move]');
    if (m) { const d = +m.dataset.move; movePage(id, pages.findIndex(p => p.id === id) + d, `[data-move="${d}"]`); }
  }
});
$('#pages').addEventListener('keydown', e => {
  if (!e.target.classList.contains('grip')) return;
  const d = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
  if (!d) return;
  e.preventDefault();
  const id = e.target.closest('.pg').dataset.id;
  movePage(id, pages.findIndex(p => p.id === id) + d, '.grip');
});
// Drag to reorder: the tile follows the pointer through the grid; the order is saved on release.
$('#pages').addEventListener('pointerdown', e => {
  const g = e.target.closest('.grip');
  if (!g || e.button > 0) return;
  e.preventDefault();
  const li = g.closest('.pg'), list = $('#pages');
  const before = pages.map(p => p.id).join();
  try { g.setPointerCapture(e.pointerId); } catch (err) {}
  li.classList.add('dragging');
  const move = ev => {
    if (ev.clientY < 70) scrollBy(0, -14); else if (ev.clientY > innerHeight - 110) scrollBy(0, 14);
    const el = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('.pg');
    if (!el || el === li) return;
    const items = $$('.pg', list);
    if (items.indexOf(li) < items.indexOf(el)) el.after(li); else el.before(li);
  };
  const up = () => {
    g.removeEventListener('pointermove', move); g.removeEventListener('pointerup', up); g.removeEventListener('pointercancel', up);
    li.classList.remove('dragging');
    const order = $$('.pg', list).map(x => x.dataset.id);
    if (order.join() === before) return;
    pages = order.map(byId).filter(Boolean);
    renumber();
    render();
    persist(pages);
  };
  g.addEventListener('pointermove', move); g.addEventListener('pointerup', up); g.addEventListener('pointercancel', up);
});

$('#new-btn').onclick = async () => {
  const synced = !!window.TunaSync?.status?.('doc-scanner')?.connected;
  if (!(await confirmBox('Start a new scan?', `This removes the ${plural(pages.length, 'page')} from this device${synced ? ' and from the Google Drive copy (sync is on)' : ''}. Save the PDF first if you need it.`, 'Start over'))) return;
  pages = [];
  for (const t of thumbs.values()) URL.revokeObjectURL(t.url);
  thumbs.clear(); srcCache.clear(); encCache.clear(); lastPixels = { key: '', data: null };
  ui.name = ''; saveUI();
  render();
  if (canStore) DB.clearPages().then(syncChanged, storageFailed); else syncChanged();
};

/* ---------- Dialogs with the back button ----------
   Each open dialog adds a history entry, so Android's back gesture closes it. Closing goes through
   history (one history.go(-n) for several, since several back() calls in one tick are not all performed). */
const stack = [];
function openDialog(d) {
  if (d.open) return;
  d.showModal();
  stack.push(d);
  history.pushState({ depth: stack.length }, '');
}
function closeDialogs(n = 1) { n = Math.min(n, stack.length); if (n > 0) history.go(-n); }
const afterPop = () => new Promise(r => { const t = setTimeout(r, 600); addEventListener('popstate', () => { clearTimeout(t); setTimeout(r, 0); }, { once: true }); });
addEventListener('popstate', () => {
  const depth = history.state?.depth || 0;
  while (stack.length > depth) stack.pop().close();
  const t = $('#toast');
  if (!t.hidden && t.parentElement !== (stack.at(-1) || document.body)) (stack.at(-1) || document.body).appendChild(t);
});
for (const d of $$('dialog')) {
  d.addEventListener('cancel', e => { e.preventDefault(); if (stack.at(-1) === d) closeDialogs(1); });
  d.addEventListener('click', e => { if (e.target.closest('[data-close]') && stack.at(-1) === d) closeDialogs(1); });
}

/* ---------- Toast (moved into the top dialog, which sits in the top layer) ---------- */
let toastTimer = null, toastUndo = null;
function toast(text, { undo } = {}) {
  const t = $('#toast');
  const host = stack.at(-1) || document.body;
  if (t.parentElement !== host) host.appendChild(t);
  $('#toast-text').textContent = text;
  $('#toast-btn').hidden = !undo;
  toastUndo = undo || null;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; toastUndo = null; }, undo ? 8000 : 3600);
}
$('#toast-btn').onclick = () => { const f = toastUndo; $('#toast').hidden = true; toastUndo = null; if (f) f(); };

function confirmBox(title, text, go) {
  return new Promise(resolve => {
    const d = $('#confirm-dlg');
    $('#cf-title').textContent = title; $('#cf-text').textContent = text; $('#cf-go').textContent = go;
    let answered = false;
    $('#cf-go').onclick = () => { answered = true; closeDialogs(1); };
    d.addEventListener('close', () => resolve(answered), { once: true });
    openDialog(d);
  });
}

/* ---------- Saving files ---------- */
function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
function canShareFile(type) {
  try { return !!navigator.canShare?.({ files: [new File([new Blob(['x'], { type })], 'x', { type })] }); } catch (e) { return false; }
}
async function shareOrDownload(blob, name, type) {
  if (mobile && canShareFile(type)) {
    try { await navigator.share({ files: [new File([blob], name, { type })], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  download(blob, name);
}

/* ---------- Camera ---------- */
const cam = { stream: null, track: null, timer: null, replace: null, pickReplace: null, ids: [], taken: 0, busy: Promise.resolve(), prev: null, live: null };
const canCamera = () => !!navigator.mediaDevices?.getUserMedia && window.isSecureContext;

function scan(replaceId = null) {
  if (canCamera()) openCamera(replaceId);
  else { cam.pickReplace = replaceId; $('#capture-in').click(); }
}

async function openCamera(replaceId) {
  cam.replace = replaceId;
  cam.ids = []; cam.taken = 0;
  const n = replaceId ? pages.findIndex(p => p.id === replaceId) + 1 : 0;
  $('#cam-title').textContent = replaceId ? `Retake page ${n}` : 'Scan';
  $('#cam-thumb').hidden = true;
  updateCamDone();
  openDialog($('#cam-dlg'));
  await startStream();
}
function updateCamDone() {
  $('#cam-count').textContent = cam.taken ? `Done (${cam.taken})` : 'Done';
}
async function startStream() {
  const msg = $('#cam-msg');
  msg.textContent = 'Starting the camera…';
  $('#shutter').disabled = true;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 3840 }, height: { ideal: 2160 } } });
    if (!$('#cam-dlg').open) { stream.getTracks().forEach(t => t.stop()); return; }
    cam.stream = stream;
    cam.track = stream.getVideoTracks()[0];
    const v = $('#cam-video');
    v.srcObject = stream;
    await v.play().catch(() => {});
    msg.textContent = '';
    $('#shutter').disabled = false;
    const caps = cam.track.getCapabilities?.() || {};
    $('#torch-btn').hidden = !caps.torch;
    $('#torch-btn').setAttribute('aria-pressed', 'false');
    liveLoop();
  } catch (e) {
    const denied = e?.name === 'NotAllowedError' || e?.name === 'SecurityError';
    const none = e?.name === 'NotFoundError' || e?.name === 'OverconstrainedError';
    msg.innerHTML = `<p>${denied ? 'Camera access is blocked. Allow it in the browser settings, or use one of these instead.' : none ? 'No camera found. Choose photos instead.' : "The camera couldn't start. Try one of these instead."}</p>
      <div class="btn-row">
        <label class="d-btn">${icon('camera')}Camera app<input type="file" class="file-in" accept="image/*" capture="environment"></label>
        <label class="d-btn">${icon('image')}Choose photos<input type="file" class="file-in" accept="image/*" multiple></label>
      </div>`;
  }
}
function stopStream() {
  clearTimeout(cam.timer); cam.timer = null;
  if (cam.stream) cam.stream.getTracks().forEach(t => t.stop());
  cam.stream = null; cam.track = null; cam.prev = null;
  $('#cam-video').srcObject = null;
  const o = $('#cam-overlay');
  o.getContext('2d').clearRect(0, 0, o.width, o.height);
}

/* Live outline: the edge finder runs on small frames a few times a second. */
function liveLoop() {
  const v = $('#cam-video');
  const tick = () => {
    if (!cam.stream) return;
    const t0 = performance.now();
    if (v.readyState >= 2 && v.videoWidth) {
      cam.live = drawScaled(v, 320, cam.live);
      const r = C.detectQuad(ctx(cam.live).getImageData(0, 0, cam.live.width, cam.live.height));
      drawOverlay(r.found ? r.quad.map(([x, y]) => [x / cam.live.width, y / cam.live.height]) : null);
    }
    cam.timer = setTimeout(tick, Math.max(260, (performance.now() - t0) * 3));
  };
  cam.timer = setTimeout(tick, 300);
}
function drawOverlay(qn) {
  const o = $('#cam-overlay'), st = $('#cam-stage'), v = $('#cam-video');
  const dpr = Math.min(2, devicePixelRatio || 1), W = st.clientWidth, H = st.clientHeight;
  if (o.width !== Math.round(W * dpr) || o.height !== Math.round(H * dpr)) { o.width = Math.round(W * dpr); o.height = Math.round(H * dpr); }
  const x = o.getContext('2d');
  x.setTransform(1, 0, 0, 1, 0, 0);
  x.clearRect(0, 0, o.width, o.height);
  if (!qn) { cam.prev = null; return; }
  if (cam.prev) qn = qn.map((p, i) => [cam.prev[i][0] * 0.4 + p[0] * 0.6, cam.prev[i][1] * 0.4 + p[1] * 0.6]);
  cam.prev = qn;
  const [vw, vh] = dims(v), s = Math.min(W / vw, H / vh), ox = (W - vw * s) / 2, oy = (H - vh * s) / 2;
  x.setTransform(dpr, 0, 0, dpr, 0, 0);
  x.beginPath();
  qn.forEach(([px, py], i) => { const X = ox + px * vw * s, Y = oy + py * vh * s; if (i) x.lineTo(X, Y); else x.moveTo(X, Y); });
  x.closePath();
  x.fillStyle = 'rgba(145, 167, 255, 0.18)'; x.fill();
  x.lineWidth = 3; x.lineJoin = 'round'; x.strokeStyle = '#91a7ff'; x.stroke();
}

$('#shutter').onclick = () => {
  const v = $('#cam-video');
  const [vw, vh] = dims(v);
  if (!cam.stream || !vw) return;
  const c = canvas(vw, vh);
  c.getContext('2d').drawImage(v, 0, 0, vw, vh);
  const f = $('#cam-flash');
  f.classList.remove('on'); void f.offsetWidth; f.classList.add('on');
  navigator.vibrate?.(30);
  const replace = cam.replace;
  cam.taken++;
  updateCamDone();
  if (replace) $('#shutter').disabled = true;
  cam.busy = cam.busy.then(async () => {
    const blob = await toBlob(c, 'image/jpeg', 0.92);
    if (replace) {
      await replacePage(replace, blob);
      cam.ids = [replace];
      if (stack.at(-1) === $('#cam-dlg')) closeDialogs(1);
    } else {
      const p = await createPage(blob);
      cam.ids.push(p.id);
      const th = $('#cam-thumb');
      th.src = thumbURL(p); th.hidden = false;
    }
  }).catch(() => toast("Couldn't keep that photo. Try again."));
};
$('#cam-done').onclick = () => closeDialogs(1);
$('#torch-btn').onclick = async () => {
  const b = $('#torch-btn'), on = b.getAttribute('aria-pressed') !== 'true';
  try { await cam.track.applyConstraints({ advanced: [{ torch: on }] }); b.setAttribute('aria-pressed', String(on)); } catch (e) {}
};
$('#cam-dlg').addEventListener('close', () => {
  stopStream();
  cam.busy.then(() => {
    // One photo: straight to its corners. Several: back to the pages.
    const ids = cam.ids.filter(byId);
    const replaced = cam.replace;
    cam.ids = []; cam.replace = null;
    if (replaced && ids.length) { openEditor(replaced); return; }
    if (ids.length === 1) openEditor(ids[0]);
    else if (ids.length > 1) toast(`${plural(ids.length, 'page')} added. Tap one to check its corners.`);
  });
});
document.addEventListener('visibilitychange', () => {
  if (!$('#cam-dlg').open) return;
  if (document.hidden) stopStream(); else if (!cam.stream) startStream();
});

/* File pickers: photos, the camera app, and those inside the camera view. */
document.addEventListener('change', async e => {
  const inp = e.target;
  if (!(inp instanceof HTMLInputElement) || inp.type !== 'file') return;
  const files = [...(inp.files || [])];
  inp.value = '';
  if (!files.length) return;
  let replace = null;
  if (inp.id === 'capture-in') { replace = cam.pickReplace; cam.pickReplace = null; }
  if (inp.closest('#cam-dlg')) {
    replace = cam.replace;
    cam.replace = null;
    if (stack.at(-1) === $('#cam-dlg')) { closeDialogs(1); await afterPop(); }
  }
  if (replace) {
    try { await replacePage(replace, files[0]); openEditor(replace); } catch (err) { toast("Couldn't open that photo."); }
  } else addFiles(files);
});
document.addEventListener('click', e => {
  const b = e.target.closest('[data-action="scan"]');
  if (b) scan();
});

/* ---------- Page editor ---------- */
const ed = { orig: null, page: null, step: 'crop', src: null, disp: null, drag: null, gen: 0, els: null };
const CORNERS = ['Top-left', 'Top-right', 'Bottom-right', 'Bottom-left'];
const SVGNS = 'http://www.w3.org/2000/svg';

async function openEditor(id, step = 'crop') {
  const p = byId(id);
  if (!p) return;
  ed.orig = p;
  ed.page = { ...p, quad: p.quad.map(q => q.slice()) };
  ed.src = null;
  $('#ed-title').textContent = `Page ${pages.indexOf(p) + 1} of ${pages.length}`;
  $('#crop-wrap').hidden = $('#prev-wrap').hidden = true;
  if (!$('#editor').open) openDialog($('#editor'));
  spin(true);
  ed.src = await sourceCanvas(p, 1600);
  if (ed.orig !== p) return;
  spin(false);
  setStep(step);
}
function spin(on, light) { const s = $('#ed-spin'); s.hidden = !on; s.classList.toggle('dark', !!light); }
function setStep(step) {
  ed.step = step;
  const crop = step === 'crop';
  $('#crop-wrap').hidden = !crop; $('#crop-tools').hidden = !crop; $('#crop-bottom').hidden = !crop;
  $('#prev-wrap').hidden = crop; $('#enh-tools').hidden = crop; $('#enh-bottom').hidden = crop;
  $('#loupe').hidden = true;
  if (crop) { layoutCrop(); cropNote(); } else { syncFilters(); renderPreview(); }
}
function cropNote() {
  const n = $('#crop-note'), miss = !ed.page.found && !ed.page.edited;
  n.textContent = miss ? "No page edges found: drag the corners onto the page's corners." : 'Drag the corners onto the page\'s corners.';
  n.classList.toggle('warn', miss);
}

function layoutCrop() {
  if (!ed.src || ed.step !== 'crop') return;
  const st = $('#ed-stage'), pad = 28;
  const W = Math.max(40, st.clientWidth - pad * 2), H = Math.max(40, st.clientHeight - pad * 2);
  const s = Math.min(W / ed.src.width, H / ed.src.height);
  const dw = Math.max(1, Math.floor(ed.src.width * s)), dh = Math.max(1, Math.floor(ed.src.height * s));
  ed.disp = { w: dw, h: dh };
  const wrap = $('#crop-wrap');
  wrap.style.width = dw + 'px'; wrap.style.height = dh + 'px';
  const dpr = Math.min(2, devicePixelRatio || 1), cv = $('#crop-canvas');
  cv.width = Math.round(dw * dpr); cv.height = Math.round(dh * dpr);
  const x = cv.getContext('2d');
  x.imageSmoothingQuality = 'high';
  x.drawImage(ed.src, 0, 0, cv.width, cv.height);
  buildCropSvg();
  drawCrop();
}
function buildCropSvg() {
  const svg = $('#crop-svg');
  svg.textContent = '';
  const el = (name, attrs, parent = svg) => { const n = document.createElementNS(SVGNS, name); for (const k in attrs) n.setAttribute(k, attrs[k]); parent.appendChild(n); return n; };
  const mask = el('path', { fill: 'rgba(0,0,0,0.5)', 'fill-rule': 'evenodd' });
  const poly = el('polygon', { fill: 'none', 'stroke-width': 2.5, 'stroke-linejoin': 'round' });
  const mids = [0, 1, 2, 3].map(() => el('circle', { r: 8, fill: 'rgba(145,167,255,0.45)', stroke: '#fff', 'stroke-width': 2 }));
  const corners = [0, 1, 2, 3].map(i => {
    const g = el('g', { class: 'h', tabindex: 0, role: 'button', 'data-c': i, 'aria-label': `${CORNERS[i]} corner. Drag it, or use the arrow keys.` });
    el('circle', { r: 22, fill: 'transparent' }, g);
    el('circle', { class: 'ring', r: 12, fill: 'rgba(145,167,255,0.3)', stroke: '#fff', 'stroke-width': 2.5 }, g);
    return g;
  });
  ed.els = { mask, poly, mids, corners };
}
const dispQuad = () => ed.page.quad.map(([x, y]) => [x * ed.disp.w, y * ed.disp.h]);
function drawCrop() {
  if (!ed.els) return;
  const { w, h } = ed.disp, q = dispQuad();
  $('#crop-svg').setAttribute('viewBox', `0 0 ${w} ${h}`);
  ed.els.mask.setAttribute('d', `M0 0H${w}V${h}H0Z M${q.map(p => p.map(v => v.toFixed(1)).join(' ')).join(' L')}Z`);
  ed.els.poly.setAttribute('points', q.map(p => p.map(v => v.toFixed(1)).join(',')).join(' '));
  ed.els.poly.setAttribute('stroke', C.isConvex(q) ? '#91a7ff' : '#f87171');
  q.forEach((p, i) => {
    const n = q[(i + 1) % 4];
    ed.els.mids[i].setAttribute('cx', ((p[0] + n[0]) / 2).toFixed(1));
    ed.els.mids[i].setAttribute('cy', ((p[1] + n[1]) / 2).toFixed(1));
    for (const c of ed.els.corners[i].children) { c.setAttribute('cx', p[0].toFixed(1)); c.setAttribute('cy', p[1].toFixed(1)); }
  });
}
/** Applies a new quad (normalised) if it is still a proper four-sided shape. */
function setQuad(q) {
  const cl = q.map(([x, y]) => [clamp(x, 0, 1), clamp(y, 0, 1)]);
  const d = cl.map(([x, y]) => [x * ed.disp.w, y * ed.disp.h]);
  if (!C.isConvex(d) || C.quadArea(d) < 400) return false;
  ed.page.quad = cl;
  ed.page.edited = true;
  drawCrop();
  return true;
}

function drawLoupe(pn) {
  const L = $('#loupe'), st = $('#ed-stage').getBoundingClientRect(), wrap = $('#crop-wrap').getBoundingClientRect();
  const px = wrap.left - st.left + pn[0] * ed.disp.w;
  // Keep the loupe away from the finger: top-left normally, top-right when the corner is there.
  const left = px < st.width / 2 && pn[1] * ed.disp.h + (wrap.top - st.top) < 180;
  L.style.left = left ? '' : '12px';
  L.style.right = left ? '12px' : '';
  L.hidden = false;
  const x = L.getContext('2d'), S = L.width, zoom = 3;
  const k = (ed.disp.w / ed.src.width) * zoom * (S / 124); // source px → loupe px
  const cx = pn[0] * ed.src.width, cy = pn[1] * ed.src.height;
  x.setTransform(1, 0, 0, 1, 0, 0);
  x.fillStyle = '#000'; x.fillRect(0, 0, S, S);
  x.setTransform(k, 0, 0, k, S / 2 - cx * k, S / 2 - cy * k);
  x.imageSmoothingQuality = 'high';
  x.drawImage(ed.src, 0, 0);
  x.setTransform(1, 0, 0, 1, 0, 0);
  const q = ed.page.quad.map(([qx, qy]) => [S / 2 + (qx * ed.src.width - cx) * k, S / 2 + (qy * ed.src.height - cy) * k]);
  x.beginPath(); q.forEach((p, i) => (i ? x.lineTo(...p) : x.moveTo(...p))); x.closePath();
  x.lineWidth = 3; x.strokeStyle = '#91a7ff'; x.stroke();
  x.strokeStyle = '#fff'; x.lineWidth = 2;
  x.beginPath(); x.moveTo(S / 2 - 14, S / 2); x.lineTo(S / 2 + 14, S / 2); x.moveTo(S / 2, S / 2 - 14); x.lineTo(S / 2, S / 2 + 14); x.stroke();
}

$('#ed-stage').addEventListener('pointerdown', e => {
  if (ed.step !== 'crop' || !ed.disp || e.button > 0) return;
  const r = $('#crop-wrap').getBoundingClientRect();
  const x = e.clientX - r.left, y = e.clientY - r.top, q = dispQuad();
  let best = null, bd = 44;
  q.forEach((p, i) => { const d = Math.hypot(p[0] - x, p[1] - y); if (d < bd) { bd = d; best = { c: i, off: [p[0] - x, p[1] - y] }; } });
  if (!best) {
    bd = 30;
    q.forEach((p, i) => {
      const n = q[(i + 1) % 4], d = Math.hypot((p[0] + n[0]) / 2 - x, (p[1] + n[1]) / 2 - y);
      if (d < bd) { bd = d; best = { m: i, last: [x, y] }; }
    });
  }
  if (!best) return;
  e.preventDefault();
  try { $('#ed-stage').setPointerCapture(e.pointerId); } catch (err) {}
  ed.drag = best;
  if (best.c !== undefined) drawLoupe(ed.page.quad[best.c]);
});
$('#ed-stage').addEventListener('pointermove', e => {
  if (!ed.drag) return;
  const r = $('#crop-wrap').getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
  const q = ed.page.quad.map(p => p.slice()), d = ed.drag;
  if (d.c !== undefined) {
    q[d.c] = [(x + d.off[0]) / ed.disp.w, (y + d.off[1]) / ed.disp.h];
    setQuad(q);
    drawLoupe(ed.page.quad[d.c]);
  } else {
    const dx = (x - d.last[0]) / ed.disp.w, dy = (y - d.last[1]) / ed.disp.h;
    for (const i of [d.m, (d.m + 1) % 4]) q[i] = [q[i][0] + dx, q[i][1] + dy];
    if (setQuad(q)) d.last = [x, y];
  }
});
const endDrag = () => { if (!ed.drag) return; ed.drag = null; $('#loupe').hidden = true; cropNote(); };
$('#ed-stage').addEventListener('pointerup', endDrag);
$('#ed-stage').addEventListener('pointercancel', endDrag);
$('#crop-svg').addEventListener('keydown', e => {
  const g = e.target.closest('.h');
  const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
  if (!g || !dir) return;
  e.preventDefault();
  const i = +g.dataset.c, step = e.shiftKey ? 10 : 2, q = ed.page.quad.map(p => p.slice());
  q[i] = [q[i][0] + dir[0] * step / ed.disp.w, q[i][1] + dir[1] * step / ed.disp.h];
  setQuad(q);
  cropNote();
});
$('#ed-auto').onclick = () => {
  setQuad(ed.page.autoQuad.map(p => p.slice()));
  if (!ed.page.found) toast('No page edges found in this photo. Drag the corners instead.');
};
$('#ed-full').onclick = () => setQuad([[0, 0], [1, 0], [1, 1], [0, 1]]);
$('#ed-next').onclick = () => setStep('enhance');
$('#ed-back').onclick = () => setStep('crop');

function syncFilters() {
  $$('#ed-filters button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.f === ed.page.filter)));
  $('#ed-weight-row').hidden = ed.page.filter !== 'bw';
  $('#ed-weight').value = ed.page.weight;
}
async function renderPreview() {
  const gen = ++ed.gen;
  spin(true, !$('#prev-wrap').hidden && !!$('#prev-canvas').width);
  await nextFrame();
  if (gen !== ed.gen || ed.step !== 'enhance') return;
  const st = $('#ed-stage'), dpr = Math.min(2, devicePixelRatio || 1);
  const long = clamp(Math.round(Math.max(st.clientWidth, st.clientHeight) * dpr), 600, 2000);
  let out;
  try { out = await renderPage(ed.page, long, Math.round(long * 1.3)); } catch (e) { spin(false); toast("Couldn't process this page."); return; }
  if (gen !== ed.gen || ed.step !== 'enhance') return;
  const pad = 18, W = st.clientWidth - pad * 2, H = st.clientHeight - pad * 2;
  const s = Math.min(W / out.width, H / out.height, 1 / dpr * 2);
  const wrap = $('#prev-wrap'), cv = $('#prev-canvas');
  wrap.style.width = Math.floor(out.width * s) + 'px'; wrap.style.height = Math.floor(out.height * s) + 'px';
  cv.width = out.width; cv.height = out.height;
  cv.getContext('2d').putImageData(new ImageData(out.data, out.width, out.height), 0, 0);
  spin(false);
}
$('#ed-filters').addEventListener('click', e => {
  const b = e.target.closest('[data-f]');
  if (!b || b.dataset.f === ed.page.filter) return;
  ed.page.filter = ui.filter = b.dataset.f;
  saveUI();
  syncFilters();
  renderPreview();
});
let weightRaf = 0;
$('#ed-weight').addEventListener('input', e => {
  ed.page.weight = ui.weight = +e.target.value;
  saveUI();
  cancelAnimationFrame(weightRaf);
  weightRaf = requestAnimationFrame(renderPreview);
});
const rotate = d => { ed.page.rot = (((ed.page.rot + d) % 360) + 360) % 360; renderPreview(); };
$('#ed-rotl').onclick = () => rotate(-90);
$('#ed-rotr').onclick = () => rotate(90);

$('#ed-save').onclick = async () => {
  const p = ed.orig, w = ed.page;
  if (!p) return;
  const changed = JSON.stringify([w.quad, w.filter, w.weight, w.rot]) !== JSON.stringify([p.quad, p.filter, p.weight, p.rot]);
  const wasUnchecked = !p.found && !p.edited;
  closeDialogs(1);
  if (!changed && !wasUnchecked) return;
  Object.assign(p, { quad: w.quad, filter: w.filter, weight: w.weight, rot: w.rot, edited: true });
  if (changed) { p.rev++; await refreshThumb(p); }
  render();
  persist([p]);
};
$('#ed-retake').onclick = () => {
  const id = ed.orig?.id;
  if (!id) return;
  if (canCamera()) openCamera(id);
  else { cam.pickReplace = id; $('#capture-in').click(); }
};
$('#ed-jpg').onclick = async () => {
  const p = ed.orig;
  if (!p) return;
  spin(true, ed.step === 'enhance');
  try {
    const out = await renderPage(ed.page, C.QUALITY.high.long, C.QUALITY.high.bwLong);
    const blob = await toBlob(toCanvas(out), 'image/jpeg', 0.9);
    const n = pages.indexOf(p) + 1;
    await shareOrDownload(blob, C.fileName(`${ui.name || C.defaultName(new Date(pages[0]?.created || Date.now()))} p${n}`, 'jpg'), 'image/jpeg');
  } catch (e) { toast("Couldn't save the JPG."); }
  spin(false);
};
$('#ed-del').onclick = async () => {
  const id = ed.orig?.id;
  closeDialogs(1);
  await afterPop();
  if (id) deletePage(id);
};
$('#editor').addEventListener('close', () => { ed.orig = null; ed.gen++; ed.drag = null; });
new ResizeObserver(() => {
  if (!$('#editor').open || !ed.src) return;
  if (ed.step === 'crop') layoutCrop(); else renderPreview();
}).observe($('#ed-stage'));

/* ---------- Export ---------- */
const encCache = new Map(); // `${id}:${rev}:${quality}` → encoded image for the PDF
async function deflate(bytes) {
  if (typeof CompressionStream === 'undefined') return null;
  try { return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer()); } catch (e) { return null; }
}
async function encodePage(p, quality) {
  const key = `${p.id}:${p.rev}:${quality}`;
  if (encCache.has(key)) return encCache.get(key);
  const Q = C.QUALITY[quality];
  const out = await renderPage(p, Q.long, Q.bwLong);
  let res;
  if (p.filter === 'bw') {
    const bits = C.packBits(out), z = await deflate(bits);
    res = { kind: 'bits', bytes: z || bits, flate: !!z, width: out.width, height: out.height };
  } else {
    const bytes = new Uint8Array(await (await toBlob(toCanvas(out), 'image/jpeg', Q.jpeg)).arrayBuffer());
    const info = C.jpegInfo(bytes) || { width: out.width, height: out.height, comps: 3 };
    res = { kind: 'jpeg', bytes, ...info };
  }
  encCache.set(key, res);
  while (encCache.size > 40) encCache.delete(encCache.keys().next().value);
  return res;
}

const ex = { gen: 0, blob: null, url: null };
const Q_HINT = {
  small: 'Smallest file: fine for email and reading on screen.',
  standard: 'Sharp enough to print. Good for most documents.',
  high: 'Sharpest, for small print and fine detail. Bigger file.',
};
function syncSeg(sel, v) { $$(`${sel} button`).forEach(b => b.setAttribute('aria-pressed', String(b.dataset.v === v))); }
function openExport() {
  if (!pages.length) return;
  if (!ui.name) { ui.name = C.defaultName(new Date(pages[0].created || Date.now())); saveUI(); }
  $('#ex-name').value = ui.name;
  syncSeg('#ex-paper', ui.paper);
  syncSeg('#ex-quality', ui.quality);
  $('#ex-q-hint').textContent = Q_HINT[ui.quality];
  $('#ex-share').hidden = !(mobile && canShareFile('application/pdf'));
  $('#ex-download').classList.toggle('primary', $('#ex-share').hidden);
  openDialog($('#export-dlg'));
  buildPdf();
}
function setReady(ok) { for (const id of ['#ex-preview', '#ex-download', '#ex-share']) $(id).disabled = !ok; }
function exStatus(text, frac) {
  $('#ex-status').textContent = text;
  $('#ex-progress').hidden = frac >= 1;
  $('#ex-progress span').style.width = Math.round(frac * 100) + '%';
}
async function buildPdf() {
  const gen = ++ex.gen, list = pages.slice();
  setReady(false);
  try {
    const imgs = [];
    for (let i = 0; i < list.length; i++) {
      exStatus(`Preparing page ${i + 1} of ${list.length}…`, i / list.length);
      await nextFrame();
      if (gen !== ex.gen) return;
      imgs.push(await encodePage(list[i], ui.quality));
    }
    if (gen !== ex.gen) return;
    const bytes = C.buildPdf(imgs, { paper: ui.paper, title: ui.name });
    ex.blob = new Blob([bytes], { type: 'application/pdf' });
    if (ex.url) URL.revokeObjectURL(ex.url);
    ex.url = URL.createObjectURL(ex.blob);
    exStatus(`${plural(list.length, 'page')} · ${C.PAPER[ui.paper].label} · ${C.fmtBytes(bytes.length)}`, 1);
    setReady(true);
  } catch (e) {
    if (gen === ex.gen) exStatus("Couldn't make the PDF. Try a smaller quality.", 1);
  }
}
const pdfName = () => C.fileName(ui.name, 'pdf');
$('#export-btn').onclick = openExport;
$('#ex-paper').addEventListener('click', e => { const b = e.target.closest('[data-v]'); if (!b) return; ui.paper = b.dataset.v; saveUI(); syncSeg('#ex-paper', ui.paper); buildPdf(); });
$('#ex-quality').addEventListener('click', e => {
  const b = e.target.closest('[data-v]');
  if (!b) return;
  ui.quality = b.dataset.v; saveUI();
  syncSeg('#ex-quality', ui.quality);
  $('#ex-q-hint').textContent = Q_HINT[ui.quality];
  buildPdf();
});
$('#ex-name').addEventListener('input', e => { ui.name = e.target.value.trim(); saveUI(); });
$('#ex-name').addEventListener('change', () => { if (!ui.name) { ui.name = C.defaultName(); $('#ex-name').value = ui.name; saveUI(); } buildPdf(); });
$('#ex-download').onclick = () => { if (ex.blob) download(ex.blob, pdfName()); };
$('#ex-preview').onclick = () => { if (ex.url) window.open(ex.url, '_blank'); };
$('#ex-share').onclick = async () => {
  if (!ex.blob) return;
  try { await navigator.share({ files: [new File([ex.blob], pdfName(), { type: 'application/pdf' })], title: ui.name }); }
  catch (e) { if (e.name !== 'AbortError') download(ex.blob, pdfName()); }
};
$('#export-dlg').addEventListener('close', () => { ex.gen++; });

/* ---------- Theme ---------- */
const darkMQ = matchMedia('(prefers-color-scheme: dark)');
function effectiveDark() { const t = document.documentElement.dataset.theme; return t ? t === 'dark' : darkMQ.matches; }
function syncTheme() {
  const dark = effectiveDark(), b = $('#theme-btn');
  const label = dark ? 'Switch to light mode' : 'Switch to dark mode';
  b.setAttribute('aria-label', label); b.title = label;
  b.innerHTML = icon(dark ? 'sun' : 'moon');
  const explicit = document.documentElement.dataset.theme;
  for (const m of $$('meta[name="theme-color"]')) m.content = explicit ? (explicit === 'dark' ? '#0b0f17' : '#f6f7f9') : (m.media.includes('dark') ? '#0b0f17' : '#f6f7f9');
}
$('#theme-btn').onclick = () => {
  const next = effectiveDark() ? 'light' : 'dark';
  // Back to following the system when the choice matches it again.
  if ((next === 'dark') === darkMQ.matches) { delete document.documentElement.dataset.theme; lsDel(K.theme); }
  else { document.documentElement.dataset.theme = next; lsSet(K.theme, next); }
  syncTheme();
};
darkMQ.addEventListener?.('change', syncTheme);

/* ---------- Drive sync (Tuna Sync) ----------
   Synced: the pages of the current scan, each with its source photo as a Blob plus corners, filter,
   rotation and order. Tuna Sync stores every Blob once in Drive, keyed by its SHA-256, so moving a corner,
   changing a filter or reordering uploads only the small JSON; a new or retaken page uploads its photo once.
   Thumbnails are not synced: each device draws its own. The PDF settings and file name stay per device. */
const SYNC_FIELDS = ['id', 'order', 'created', 'blob', 'w', 'h', 'srcRev', 'quad', 'autoQuad', 'found', 'edited', 'filter', 'weight', 'rot', 'rev'];
function syncExport() {
  return { app: 'doc-scanner', version: 1, pages: pages.map(p => Object.fromEntries(SYNC_FIELDS.map(k => [k, p[k] ?? null]))) };
}
const isQuad = q => Array.isArray(q) && q.length === 4 && q.every(pt => Array.isArray(pt) && pt.length === 2 && pt.every(Number.isFinite));
function normalizeSyncedPage(r, i) {
  if (!r || typeof r !== 'object' || typeof r.id !== 'string' || !(r.blob instanceof Blob) || !isQuad(r.quad)) return null;
  const num = (v, d) => (Number.isFinite(v) ? v : d);
  return {
    id: r.id.slice(0, 64), order: i, created: num(r.created, Date.now()), blob: r.blob, w: num(r.w, 0), h: num(r.h, 0), srcRev: num(r.srcRev, 1),
    quad: r.quad, autoQuad: isQuad(r.autoQuad) ? r.autoQuad : r.quad, found: !!r.found, edited: !!r.edited,
    filter: C.FILTERS[r.filter] ? r.filter : 'clean', weight: num(r.weight, 50), rot: [0, 90, 180, 270].includes(r.rot) ? r.rot : 0, rev: num(r.rev, 1), thumb: null,
  };
}
async function syncImport(d) {
  if (d && d.app !== 'doc-scanner') throw new Error('Not a Doc Scanner copy'); // keep local pages untouched
  const next = (d && Array.isArray(d.pages) ? d.pages.slice().sort((a, b) => num0(a.order) - num0(b.order)) : []).map(normalizeSyncedPage).filter(Boolean);
  next.forEach((p, i) => { p.order = i; });
  if (canStore) { try { await DB.replacePages(next); } catch (e) { storageFailed(); } }
  // Pages under the screen were replaced: close the editor and export sheet, drop cached renders.
  const cam = $('#cam-dlg').open ? stack.indexOf($('#cam-dlg')) + 1 : 0;
  if (stack.length > cam) closeDialogs(stack.length - cam);
  pages = next;
  for (const t of thumbs.values()) URL.revokeObjectURL(t.url);
  thumbs.clear(); srcCache.clear(); encCache.clear(); lastPixels = { key: '', data: null };
  render();
  (async () => { for (const p of next) { if (p.thumb || !pages.includes(p)) continue; try { await refreshThumb(p); render(); persist([p], false); } catch (e) {} } })();
}
const num0 = v => (Number.isFinite(v) ? v : 0);
function registerSync() {
  const ts = window.TunaSync;
  if (!ts || !ts.register) return; // the shared script didn't load (offline first visit, blocked): the app works as before
  ts.register({
    app: 'doc-scanner', title: 'Doc Scanner', schemaVersion: 1,
    exportData: syncExport,
    importData: syncImport,
    isEmpty: d => !d || !Array.isArray(d.pages) || d.pages.length === 0,
    summarize: d => plural(Array.isArray(d.pages) ? d.pages.length : 0, 'page'),
  });
}

/* ---------- Start ---------- */
async function init() {
  syncTheme();
  try {
    pages = (await DB.allPages()).filter(p => p && p.blob && p.quad).sort((a, b) => a.order - b.order);
  } catch (e) { storageFailed(); }
  render();
  registerSync();
  for (const p of pages) {
    if (p.thumb) continue;
    try { await refreshThumb(p); render(); persist([p], false); } catch (e) {}
  }
  if (new URLSearchParams(location.search).has('scan')) {
    history.replaceState(null, '', location.pathname);
    if (canCamera()) openCamera(null);
  }
}
init();

if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
}
