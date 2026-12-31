'use strict';
/* SwapFace — browser-only photo face swap.
   Detection/landmarks: @vladmandic/face-api (CDN). Warp: Delaunay triangles
   (d3-delaunay) with affine mapping, hull mask feathering and color match.
   Photos never leave the device. */

const MODEL_URL = 'https://cdn.jsdelivr.net/npm/@vladmandic/face-api/model/';
const SAMPLES = [
  'https://images.unsplash.com/photo-1500648767791-00dcc994a43e?w=800&q=80',
  'https://images.unsplash.com/photo-1494790108377-be9c29b29330?w=800&q=80',
  'https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?w=800&q=80',
  'https://images.unsplash.com/photo-1438761681033-6461ffad8d80?w=800&q=80'
];
const TEMPLATES = [
  'https://images.unsplash.com/photo-1529626455594-4ff0802cfb7e?w=800&q=80',
  'https://images.unsplash.com/photo-1517841905240-472988babdf9?w=800&q=80',
  'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=800&q=80',
  'https://images.unsplash.com/photo-1506794778202-cad84cf45f1d?w=800&q=80'
];
const MAX_DIM = 1600; // working resolution cap, keeps phones fast

const $ = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;

const state = {
  mode: 'single',
  toggles: { enhance: true, skin: true, lighting: true, hd: false, hair: false,
             glasses: false, restore: false, blurOthers: false, blurFace: false, dark: false },
  segs: { faces: 'selected', expression: 'target', output: 'original',
          background: 'keep', crop: 'original', filter: 'none' },
  ranges: { blend: 80, faceSize: 100, feather: 50, sharp: 50, color: 50, fineX: 0, fineY: 0 },
  sides: {
    source: { img: null, faces: [], selected: 0, sampleIdx: 0 },
    target: { img: null, faces: [], selected: 0, sampleIdx: 1 }
  },
  pairs: [{ s: 0, t: 0 }],
  result: null,          // base swapped canvas (before edit options)
  resultFaces: [],       // target faces used, for Blur Face
  edited: null,          // canvas after crop/filter/text/blur
  textOverlay: '',
  batch: [],             // {img, name, out}
  busy: false,
  cancelled: false,
  modelsReady: null,
  installPrompt: null,
  lastSide: 'source'
};

/* ---------- small UI helpers ---------- */
let toastTimer = null;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
}
function setProgress(pct, label) {
  const box = $('#progress');
  if (pct === null) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  $('#progress-bar').style.width = pct + '%';
  $('#progress-pct').textContent = Math.round(pct) + '%';
  if (label) $('#progress-label').textContent = label;
}
function openModal(title, bodyHtml) {
  $('#modal-title').textContent = title;
  $('#modal-body').innerHTML = bodyHtml;
  $('#modal').classList.remove('hidden');
}
function closeModal() {
  const v = $('#modal-body video');
  if (v && v.srcObject) v.srcObject.getTracks().forEach(t => t.stop());
  $('#modal').classList.add('hidden');
  $('#modal-body').innerHTML = '';
}
$('#modal-close').addEventListener('click', closeModal);
$('#modal').addEventListener('click', e => { if (e.target.id === 'modal') closeModal(); });

/* ---------- local storage strips ---------- */
const store = {
  get(key) { try { return JSON.parse(localStorage.getItem('swapface-' + key) || '[]'); } catch (e) { return []; } },
  set(key, val) { try { localStorage.setItem('swapface-' + key, JSON.stringify(val.slice(0, 12))); } catch (e) { /* quota */ } }
};
function thumbDataUrl(canvasOrImg, max) {
  const w = canvasOrImg.naturalWidth || canvasOrImg.width;
  const h = canvasOrImg.naturalHeight || canvasOrImg.height;
  const scale = Math.min(1, (max || 320) / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * scale));
  c.height = Math.max(1, Math.round(h * scale));
  c.getContext('2d').drawImage(canvasOrImg, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.82);
}
function renderStrip(elId, key, square, onPick) {
  const el = $('#' + elId);
  const items = store.get(key);
  el.innerHTML = '';
  if (!items.length) { el.innerHTML = '<span class="empty-note">None yet</span>'; return; }
  items.forEach((src, i) => {
    const wrap = document.createElement('span');
    wrap.className = 'thumbwrap';
    const img = document.createElement('img');
    img.src = src;
    img.className = 'thumb' + (square ? ' sq' : '');
    img.alt = 'Saved photo';
    img.title = 'Tap to use';
    img.addEventListener('click', () => onPick(src));
    const del = document.createElement('button');
    del.className = 'thumbdel'; del.type = 'button'; del.textContent = '×'; del.title = 'Delete';
    del.addEventListener('click', ev => {
      ev.stopPropagation();
      const arr = store.get(key); arr.splice(i, 1); store.set(key, arr); renderAllStrips();
    });
    wrap.appendChild(img); wrap.appendChild(del);
    el.appendChild(wrap);
  });
}
function renderAllStrips() {
  renderStrip('saved-faces', 'saved', false, src => loadImageInto('source', src));
  renderStrip('recent-uploads', 'uploads', true, src => loadImageInto(state.lastSide, src));
  renderStrip('recent-results', 'results', true, src => showStoredResult(src));
  renderStrip('favorites', 'favorites', true, src => showStoredResult(src));
}
function pushStore(key, dataUrl) {
  const arr = store.get(key).filter(x => x !== dataUrl);
  arr.unshift(dataUrl);
  store.set(key, arr);
  renderAllStrips();
}

/* ---------- image loading ---------- */
function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (/^https?:/i.test(src)) img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not load that image.'));
    img.src = src;
  });
}
function imageToCanvas(img) {
  const scale = Math.min(1, MAX_DIM / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement('canvas');
  c.width = Math.round(img.naturalWidth * scale);
  c.height = Math.round(img.naturalHeight * scale);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return c;
}
async function loadImageInto(side, src, opts) {
  opts = opts || {};
  try {
    const img = typeof src === 'string' ? await loadImage(src) : src;
    const canvas = imageToCanvas(img);
    const S = state.sides[side];
    S.img = canvas; S.faces = []; S.selected = 0;
    state.lastSide = side;
    drawSide(side);
    $('#' + side + '-status').textContent = 'Finding faces...';
    if (!opts.skipRecent) pushStore('uploads', thumbDataUrl(canvas));
    await detectSide(side);
  } catch (e) {
    toast(e.message || 'Could not load that image.');
  }
}
function drawSide(side) {
  const S = state.sides[side];
  const canvas = $('#canvas-' + side);
  const ph = $('#ph-' + side);
  if (!S.img) { canvas.width = 0; canvas.height = 0; ph.classList.remove('hidden'); return; }
  ph.classList.add('hidden');
  canvas.width = S.img.width; canvas.height = S.img.height;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(S.img, 0, 0);
  S.faces.forEach((f, i) => {
    const b = f.box;
    const active = i === S.selected;
    ctx.lineWidth = Math.max(2, S.img.width / 220);
    ctx.strokeStyle = active ? '#22c55e' : 'rgba(255,255,255,.85)';
    ctx.strokeRect(b.x, b.y, b.width, b.height);
    const r = Math.max(11, S.img.width / 46);
    ctx.beginPath();
    ctx.fillStyle = active ? '#22c55e' : 'rgba(0,0,0,.55)';
    ctx.arc(b.x, b.y, r, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.font = 'bold ' + Math.round(r * 1.15) + 'px system-ui, sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(String(i + 1), b.x, b.y + 1);
  });
}

/* ---------- face detection ---------- */
function ensureModels() {
  if (!state.modelsReady) {
    state.modelsReady = (async () => {
      if (typeof faceapi === 'undefined') throw new Error('Face library failed to load. Check your connection.');
      try {
        if (faceapi.tf.wasm && faceapi.tf.wasm.setWasmPaths) {
          faceapi.tf.wasm.setWasmPaths('https://cdn.jsdelivr.net/npm/@tensorflow/tfjs-backend-wasm/dist/');
        }
      } catch (e) { /* wasm path is optional */ }
      try {
        await faceapi.tf.setBackend('webgl');
        await faceapi.tf.ready();
      } catch (e) {
        await faceapi.tf.setBackend('cpu');
        await faceapi.tf.ready();
      }
      await faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL);
      await faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL);
    })();
    state.modelsReady.catch(() => { state.modelsReady = null; });
  }
  return state.modelsReady;
}
async function detectFaces(canvas) {
  await ensureModels();
  const opts = new faceapi.TinyFaceDetectorOptions({ inputSize: 512, scoreThreshold: 0.35 });
  const dets = await faceapi.detectAllFaces(canvas, opts).withFaceLandmarks();
  return dets.map(d => ({
    box: { x: d.detection.box.x, y: d.detection.box.y, width: d.detection.box.width, height: d.detection.box.height },
    points: d.landmarks.positions.map(p => ({ x: p.x, y: p.y }))
  })).sort((a, b) => a.box.x - b.box.x);
}
async function detectSide(side) {
  const S = state.sides[side];
  if (!S.img) return;
  try {
    S.faces = await detectFaces(S.img);
    S.selected = 0;
    drawSide(side);
    renderMapping();
    $('#' + side + '-status').textContent =
      S.faces.length ? S.faces.length + (S.faces.length === 1 ? ' face found' : ' faces found')
                     : 'No face found';
    if (!S.faces.length) toast('No face found. Try another photo.');
  } catch (e) {
    $('#' + side + '-status').textContent = 'Detection failed';
    toast(e.message || 'Face detection failed.');
  }
}

/* ---------- geometry ---------- */
const avg = pts => pts.reduce((a, p) => ({ x: a.x + p.x / pts.length, y: a.y + p.y / pts.length }), { x: 0, y: 0 });
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

function convexHull(points) {
  const pts = points.slice().sort((a, b) => a.x - b.x || a.y - b.y);
  if (pts.length < 3) return pts;
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower = [], upper = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop(); upper.pop();
  return lower.concat(upper);
}

/* 68 landmarks + generated forehead arc + slightly widened jaw sides,
   so forehead skin is part of the swap, not just the inner face. */
function extendedPoints(points, keepHair) {
  const browL = avg(points.slice(17, 22));
  const browR = avg(points.slice(22, 27));
  const browC = avg([browL, browR]);
  const chin = points[8];
  const faceH = Math.max(10, dist(browC, chin));
  let up = { x: browC.x - chin.x, y: browC.y - chin.y };
  const len = Math.hypot(up.x, up.y) || 1;
  up = { x: up.x / len, y: up.y / len };
  const side = { x: -up.y, y: up.x };
  const lift = (keepHair ? 0.30 : 0.52) * faceH;
  const arc = [-0.95, -0.5, 0, 0.5, 0.95].map(t => {
    const base = { x: lerp(browL.x, browR.x, (t + 1) / 2), y: lerp(browL.y, browR.y, (t + 1) / 2) };
    const h = lift * (1 - 0.38 * Math.abs(t));
    return { x: base.x + up.x * h + side.x * t * faceH * 0.10,
             y: base.y + up.y * h + side.y * t * faceH * 0.10 };
  });
  const center = avg(points);
  const widen = p => ({ x: center.x + (p.x - center.x) * 1.10, y: center.y + (p.y - center.y) * 1.06 });
  return points.concat(arc, [widen(points[0]), widen(points[16])]);
}

/* Similarity-align source landmarks onto target (for Expression: Source). */
function alignPoints(srcPts, tgtPts) {
  const sEye = avg([avg(srcPts.slice(36, 42)), avg(srcPts.slice(42, 48))]);
  const tEye = avg([avg(tgtPts.slice(36, 42)), avg(tgtPts.slice(42, 48))]);
  const sD = dist(avg(srcPts.slice(36, 42)), avg(srcPts.slice(42, 48))) || 1;
  const tD = dist(avg(tgtPts.slice(36, 42)), avg(tgtPts.slice(42, 48))) || 1;
  const k = tD / sD;
  return srcPts.map(p => ({ x: tEye.x + (p.x - sEye.x) * k, y: tEye.y + (p.y - sEye.y) * k }));
}

function prepareTargetPoints(srcFace, tgtFace) {
  let pts = tgtFace.points.map(p => ({ x: p.x, y: p.y }));
  if (state.segs.expression === 'source') {
    const aligned = alignPoints(srcFace.points, pts);
    for (let i = 17; i < 68; i++) {
      if (i >= 27 && i <= 35) continue; // keep target nose bridge shape
      pts[i] = { x: lerp(pts[i].x, aligned[i].x, 0.55), y: lerp(pts[i].y, aligned[i].y, 0.55) };
    }
  }
  const center = avg(pts);
  const scale = state.ranges.faceSize / 100;
  pts = pts.map(p => ({
    x: center.x + (p.x - center.x) * scale + state.ranges.fineX,
    y: center.y + (p.y - center.y) * scale + state.ranges.fineY
  }));
  return pts;
}

/* Affine transform mapping triangle s -> t, as canvas setTransform args. */
function affineFromTriangles(s, t) {
  const d = (s[1].x - s[0].x) * (s[2].y - s[0].y) - (s[2].x - s[0].x) * (s[1].y - s[0].y);
  if (Math.abs(d) < 1e-6) return null;
  const a = ((t[1].x - t[0].x) * (s[2].y - s[0].y) - (t[2].x - t[0].x) * (s[1].y - s[0].y)) / d;
  const b = ((t[1].y - t[0].y) * (s[2].y - s[0].y) - (t[2].y - t[0].y) * (s[1].y - s[0].y)) / d;
  const c = ((t[2].x - t[0].x) * (s[1].x - s[0].x) - (t[1].x - t[0].x) * (s[2].x - s[0].x)) / d;
  const dd = ((t[2].y - t[0].y) * (s[1].x - s[0].x) - (t[1].y - t[0].y) * (s[2].x - s[0].x)) / d;
  const e = t[0].x - a * s[0].x - c * s[0].y;
  const f = t[0].y - b * s[0].x - dd * s[0].y;
  return [a, b, c, dd, e, f];
}

function warpFace(srcCanvas, srcPts, tgtPts, w, h) {
  const out = document.createElement('canvas');
  out.width = w; out.height = h;
  const ctx = out.getContext('2d');
  const delaunay = d3.Delaunay.from(srcPts.map(p => [p.x, p.y]));
  const tris = delaunay.triangles;
  for (let i = 0; i < tris.length; i += 3) {
    const idx = [tris[i], tris[i + 1], tris[i + 2]];
    const s = idx.map(j => srcPts[j]);
    const t = idx.map(j => tgtPts[j]);
    const m = affineFromTriangles(s, t);
    if (!m) continue;
    const cx = (t[0].x + t[1].x + t[2].x) / 3, cy = (t[0].y + t[1].y + t[2].y) / 3;
    const grow = p => {
      const dx = p.x - cx, dy = p.y - cy, d = Math.hypot(dx, dy) || 1;
      return { x: p.x + dx / d * 1.6, y: p.y + dy / d * 1.6 };
    };
    const tg = t.map(grow);
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(tg[0].x, tg[0].y); ctx.lineTo(tg[1].x, tg[1].y); ctx.lineTo(tg[2].x, tg[2].y);
    ctx.closePath(); ctx.clip();
    ctx.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]);
    ctx.drawImage(srcCanvas, 0, 0);
    ctx.restore();
  }
  return out;
}

function hullMask(points, w, h, expand) {
  const center = avg(points);
  const hull = convexHull(points).map(p => ({
    x: center.x + (p.x - center.x) * expand,
    y: center.y + (p.y - center.y) * expand
  }));
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  ctx.beginPath();
  hull.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y));
  ctx.closePath();
  ctx.fillStyle = '#fff'; ctx.fill();
  return { mask: c, hull };
}

function featherMask(mask, radius) {
  if (radius < 0.5) return mask;
  const c = document.createElement('canvas');
  c.width = mask.width; c.height = mask.height;
  const ctx = c.getContext('2d');
  ctx.filter = 'blur(' + radius.toFixed(1) + 'px)';
  ctx.drawImage(mask, 0, 0);
  ctx.filter = 'none';
  return c;
}

/* Mean/std per channel inside a mask (sampled). */
function colorStats(canvas, mask) {
  const w = canvas.width, h = canvas.height;
  const img = canvas.getContext('2d').getImageData(0, 0, w, h).data;
  const m = mask.getContext('2d').getImageData(0, 0, w, h).data;
  const sum = [0, 0, 0], sq = [0, 0, 0];
  let n = 0;
  const step = Math.max(1, Math.floor(Math.sqrt(w * h) / 220));
  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step) {
      const i = (y * w + x) * 4;
      if (m[i + 3] < 200) continue;
      n++;
      for (let ch = 0; ch < 3; ch++) { sum[ch] += img[i + ch]; sq[ch] += img[i + ch] * img[i + ch]; }
    }
  }
  if (!n) return null;
  const mean = sum.map(s => s / n);
  const std = sq.map((s, ch) => Math.sqrt(Math.max(1, s / n - mean[ch] * mean[ch])));
  return { mean, std };
}

function colorCorrect(canvas, mask, targetCanvas) {
  const strength = state.ranges.color / 100;
  if (strength <= 0 || (!state.toggles.skin && !state.toggles.lighting)) return;
  const src = colorStats(canvas, mask);
  const tgt = colorStats(targetCanvas, mask);
  if (!src || !tgt) return;
  const ctx = canvas.getContext('2d');
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = img.data;
  const m = mask.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
  for (let i = 0; i < d.length; i += 4) {
    if (m[i + 3] < 8) continue;
    for (let ch = 0; ch < 3; ch++) {
      let v = d[i + ch];
      if (state.toggles.lighting) v = (v - src.mean[ch]) * (tgt.std[ch] / src.std[ch]) + src.mean[ch];
      if (state.toggles.skin) v += (tgt.mean[ch] - src.mean[ch]);
      d[i + ch] = clamp(lerp(d[i + ch], v, strength), 0, 255);
    }
  }
  ctx.putImageData(img, 0, 0);
}

function applyMaskAlpha(canvas, mask) {
  const ctx = canvas.getContext('2d');
  ctx.globalCompositeOperation = 'destination-in';
  ctx.drawImage(mask, 0, 0);
  ctx.globalCompositeOperation = 'source-over';
}

/* Preserve a feathered horizontal strip of the target (hairline / glasses). */
function preserveStrip(base, targetCanvas, y0, y1, feather) {
  const strip = document.createElement('canvas');
  strip.width = base.width; strip.height = base.height;
  const sctx = strip.getContext('2d');
  sctx.drawImage(targetCanvas, 0, 0);
  const grad = sctx.createLinearGradient(0, y0 - feather, 0, y1 + feather);
  grad.addColorStop(0, 'rgba(0,0,0,0)');
  grad.addColorStop(clamp(feather / Math.max(1, (y1 - y0 + 2 * feather)), 0, 0.45), 'rgba(0,0,0,1)');
  grad.addColorStop(clamp(1 - feather / Math.max(1, (y1 - y0 + 2 * feather)), 0.55, 1), 'rgba(0,0,0,1)');
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  sctx.globalCompositeOperation = 'destination-in';
  sctx.fillStyle = grad;
  sctx.fillRect(0, Math.max(0, y0 - feather), strip.width, (y1 - y0) + 2 * feather);
  base.getContext('2d').drawImage(strip, 0, 0);
}

/* ---------- image effects ---------- */
function sharpen(canvas, amount) {
  if (amount <= 0.01) return canvas;
  const w = canvas.width, h = canvas.height;
  const ctx = canvas.getContext('2d');
  const src = ctx.getImageData(0, 0, w, h);
  const out = ctx.createImageData(w, h);
  const s = src.data, o = out.data;
  const k = amount;
  const kernel = [0, -k, 0, -k, 1 + 4 * k, -k, 0, -k, 0];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      for (let ch = 0; ch < 3; ch++) {
        let v = 0, ki = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++, ki++) {
            const xx = clamp(x + dx, 0, w - 1), yy = clamp(y + dy, 0, h - 1);
            v += s[(yy * w + xx) * 4 + ch] * kernel[ki];
          }
        }
        o[i + ch] = clamp(v, 0, 255);
      }
      o[i + 3] = s[i + 3];
    }
  }
  ctx.putImageData(out, 0, 0);
  return canvas;
}
function adjustCanvas(canvas, filter) {
  const c = document.createElement('canvas');
  c.width = canvas.width; c.height = canvas.height;
  const ctx = c.getContext('2d');
  ctx.filter = filter;
  ctx.drawImage(canvas, 0, 0);
  return c;
}
function blurRegion(canvas, box, radius) {
  const ctx = canvas.getContext('2d');
  const x = clamp(box.x, 0, canvas.width), y = clamp(box.y, 0, canvas.height);
  const w = clamp(box.width, 1, canvas.width - x), h = clamp(box.height, 1, canvas.height - y);
  const tmp = document.createElement('canvas');
  tmp.width = Math.max(1, Math.round(w)); tmp.height = Math.max(1, Math.round(h));
  const tctx = tmp.getContext('2d');
  tctx.filter = 'blur(' + radius + 'px)';
  tctx.drawImage(canvas, x - radius, y - radius, w + radius * 2, h + radius * 2,
                 -radius, -radius, w + radius * 2, h + radius * 2);
  ctx.save();
  ctx.beginPath();
  ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
  ctx.clip();
  ctx.drawImage(tmp, x, y);
  ctx.restore();
}

/* Person mask via MediaPipe Selfie Segmentation, ellipse fallback. */
let segPromise = null;
function loadSegmentation() {
  if (segPromise) return segPromise;
  segPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/@mediapipe/selfie_segmentation/selfie_segmentation.js';
    script.onload = () => {
      try {
        const seg = new SelfieSegmentation({
          locateFile: f => 'https://cdn.jsdelivr.net/npm/@mediapipe/selfie_segmentation/' + f
        });
        seg.setOptions({ modelSelection: 1 });
        resolve(seg);
      } catch (e) { reject(e); }
    };
    script.onerror = reject;
    document.head.appendChild(script);
  });
  segPromise.catch(() => { segPromise = null; });
  return segPromise;
}
async function personMask(canvas, faceBox) {
  try {
    const seg = await loadSegmentation();
    const mask = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('segmentation timeout')), 20000);
      seg.onResults(res => {
        clearTimeout(timer);
        const c = document.createElement('canvas');
        c.width = canvas.width; c.height = canvas.height;
        c.getContext('2d').drawImage(res.segmentationMask, 0, 0, c.width, c.height);
        resolve(c);
      });
      seg.send({ image: canvas }).catch(reject);
    });
    return mask;
  } catch (e) {
    // Fallback: feathered ellipse around the person (face + body below).
    const c = document.createElement('canvas');
    c.width = canvas.width; c.height = canvas.height;
    const ctx = c.getContext('2d');
    const cx = faceBox ? faceBox.x + faceBox.width / 2 : canvas.width / 2;
    const cy = faceBox ? faceBox.y + faceBox.height * 1.15 : canvas.height / 2;
    const rx = faceBox ? faceBox.width * 1.15 : canvas.width * 0.32;
    const ry = faceBox ? faceBox.height * 2.1 : canvas.height * 0.45;
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.fillStyle = '#fff'; ctx.fill();
    return featherMask(c, Math.max(4, canvas.width / 90));
  }
}
async function applyBackground(canvas, faceBox) {
  const mode = state.segs.background;
  if (mode === 'keep') return canvas;
  const mask = await personMask(canvas, faceBox);
  const person = document.createElement('canvas');
  person.width = canvas.width; person.height = canvas.height;
  const pctx = person.getContext('2d');
  pctx.drawImage(canvas, 0, 0);
  pctx.globalCompositeOperation = 'destination-in';
  pctx.drawImage(mask, 0, 0);
  if (mode === 'remove') return person;
  const out = adjustCanvas(canvas, 'blur(' + Math.max(6, canvas.width / 60) + 'px)');
  out.getContext('2d').drawImage(person, 0, 0);
  return out;
}

function resizeOutput(canvas) {
  let out = canvas;
  const target = state.segs.output === 'original' ? 0 : parseInt(state.segs.output, 10);
  if (target && Math.max(out.width, out.height) !== target) {
    const k = target / Math.max(out.width, out.height);
    const c = document.createElement('canvas');
    c.width = Math.round(out.width * k); c.height = Math.round(out.height * k);
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(out, 0, 0, c.width, c.height);
    out = c;
  }
  if (state.toggles.hd) {
    const c = document.createElement('canvas');
    c.width = out.width * 2; c.height = out.height * 2;
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(out, 0, 0, c.width, c.height);
    out = c;
  }
  return out;
}

/* ---------- core swap ---------- */
async function swapOnto(srcCanvas, srcFaces, tgtCanvas, tgtFaces, onStep) {
  const pairs = state.segs.faces === 'all'
    ? tgtFaces.map((_, t) => ({ s: state.sides.source.selected, t }))
    : state.pairs.filter(p => srcFaces[p.s] && tgtFaces[p.t]);
  if (!pairs.length) throw new Error('No face pair selected. Tap a face in each photo.');
  let base = document.createElement('canvas');
  base.width = tgtCanvas.width; base.height = tgtCanvas.height;
  base.getContext('2d').drawImage(tgtCanvas, 0, 0);

  for (let n = 0; n < pairs.length; n++) {
    if (state.cancelled) throw new Error('Cancelled.');
    const srcFace = srcFaces[pairs[n].s];
    const tgtFace = tgtFaces[pairs[n].t];
    const srcPts = extendedPoints(srcFace.points, state.toggles.hair);
    const tgtRaw = prepareTargetPoints(srcFace, tgtFace);
    const tgtPts = extendedPoints(tgtRaw, state.toggles.hair);
    if (onStep) onStep(20 + 55 * (n / pairs.length), 'Swapping face ' + (n + 1) + ' of ' + pairs.length + '...');
    await new Promise(r => setTimeout(r, 10));

    const warped = warpFace(srcCanvas, srcPts, tgtPts, base.width, base.height);
    const { mask } = hullMask(tgtPts, base.width, base.height, 1.04);
    colorCorrect(warped, mask, base);
    const feather = (state.ranges.feather / 100) * Math.max(2, tgtFace.box.width * 0.09);
    applyMaskAlpha(warped, featherMask(mask, feather));
    const bctx = base.getContext('2d');
    bctx.save();
    bctx.globalAlpha = state.ranges.blend / 100;
    bctx.drawImage(warped, 0, 0);
    bctx.restore();

    const browY = avg(tgtRaw.slice(17, 27)).y;
    const eyeY = avg(tgtRaw.slice(36, 48)).y;
    if (state.toggles.hair) {
      preserveStrip(base, tgtCanvas, 0, browY - tgtFace.box.height * 0.16,
                    Math.max(4, tgtFace.box.height * 0.10));
    }
    if (state.toggles.glasses) {
      preserveStrip(base, tgtCanvas, eyeY - tgtFace.box.height * 0.10,
                    eyeY + tgtFace.box.height * 0.10,
                    Math.max(3, tgtFace.box.height * 0.05));
    }
  }

  if (state.toggles.blurOthers) {
    const used = new Set(pairs.map(p => p.t));
    tgtFaces.forEach((f, i) => {
      if (!used.has(i)) blurRegion(base, f.box, Math.max(8, f.box.width / 7));
    });
  }
  if (state.toggles.restore) {
    base = adjustCanvas(base, 'contrast(1.14) saturate(1.22) brightness(1.04)');
    sharpen(base, 0.35);
  }
  if (state.toggles.enhance) {
    base = adjustCanvas(base, 'contrast(1.05) saturate(1.06)');
    sharpen(base, 0.22 + (state.ranges.sharp / 100) * 0.5);
  } else if (state.ranges.sharp !== 50) {
    sharpen(base, (state.ranges.sharp / 100) * 0.6);
  }
  if (onStep) onStep(82, 'Finishing...');
  const mainBox = tgtFaces[pairs[0].t] ? tgtFaces[pairs[0].t].box : null;
  base = await applyBackground(base, mainBox);
  return { canvas: resizeOutput(base), faces: pairs.map(p => tgtFaces[p.t]) };
}

/* ---------- edit pipeline (crop / filter / text / blur) ---------- */
const CROP_RATIOS = { profile: 1, cover: 820 / 312, post: 4 / 5, story: 9 / 16 };
const FILTERS = {
  none: 'none',
  warm: 'sepia(0.32) saturate(1.25) hue-rotate(-8deg) brightness(1.03)',
  cool: 'saturate(1.1) hue-rotate(14deg) brightness(1.02) contrast(1.04)',
  mono: 'grayscale(1) contrast(1.08)',
  vivid: 'saturate(1.55) contrast(1.12)'
};
function renderEdited() {
  if (!state.result) return;
  let c = state.result;
  const ratio = CROP_RATIOS[state.segs.crop];
  if (ratio) {
    const cur = c.width / c.height;
    let w = c.width, h = c.height;
    if (cur > ratio) w = Math.round(c.height * ratio); else h = Math.round(c.width / ratio);
    const cropped = document.createElement('canvas');
    cropped.width = w; cropped.height = h;
    cropped.getContext('2d').drawImage(c, (c.width - w) / 2, (c.height - h) / 2, w, h, 0, 0, w, h);
    c = cropped;
  }
  if (state.segs.filter !== 'none') c = adjustCanvas(c, FILTERS[state.segs.filter]);
  if (state.toggles.blurFace && state.resultFaces.length) {
    const copy = document.createElement('canvas');
    copy.width = c.width; copy.height = c.height;
    copy.getContext('2d').drawImage(c, 0, 0);
    const kx = c.width / state.sides.target.img.width;
    const ky = c.height / state.sides.target.img.height;
    state.resultFaces.forEach(f => blurRegion(copy, {
      x: f.box.x * kx, y: f.box.y * ky, width: f.box.width * kx, height: f.box.height * ky
    }, Math.max(10, f.box.width * kx / 6)));
    c = copy;
  }
  if (state.textOverlay) {
    const copy = document.createElement('canvas');
    copy.width = c.width; copy.height = c.height;
    const ctx = copy.getContext('2d');
    ctx.drawImage(c, 0, 0);
    const size = Math.max(20, Math.round(c.width / 16));
    ctx.font = '800 ' + size + 'px system-ui, Arial, sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
    ctx.lineWidth = Math.max(3, size / 9);
    ctx.strokeStyle = 'rgba(0,0,0,.65)';
    ctx.fillStyle = '#fff';
    const y = c.height - size * 0.45;
    ctx.strokeText(state.textOverlay, c.width / 2, y, c.width * 0.94);
    ctx.fillText(state.textOverlay, c.width / 2, y, c.width * 0.94);
    c = copy;
  }
  state.edited = c;
  const after = $('#canvas-after');
  after.width = c.width; after.height = c.height;
  after.getContext('2d').drawImage(c, 0, 0);
  updateCompare();
}
function showResult() {
  const tgt = state.sides.target.img;
  const before = $('#canvas-before');
  before.width = state.result.width; before.height = state.result.height;
  const bctx = before.getContext('2d');
  if (tgt) bctx.drawImage(tgt, 0, 0, before.width, before.height);
  $('#result-box').classList.remove('hidden');
  renderEdited();
  $('#result-box').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}
function showStoredResult(src) {
  loadImage(src).then(img => {
    state.result = imageToCanvas(img);
    state.resultFaces = [];
    showResult();
    toast('Loaded from history. Swap again for full quality.');
  }).catch(() => toast('Could not load that photo.'));
}
function updateCompare() {
  const v = Number($('#compare-range').value);
  $('#canvas-after').style.clipPath = 'inset(0 0 0 ' + v + '%)';
  $('#compare-line').style.left = 'calc(' + v + '% - 1px)';
}
$('#compare-range').addEventListener('input', updateCompare);

function downloadCanvas(canvas, name, type) {
  canvas.toBlob(blob => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }, type, 0.94);
}
function needResult() {
  if (!state.edited) { toast('Swap a face first.'); return false; }
  return true;
}
$('#act-png').addEventListener('click', () => { if (needResult()) downloadCanvas(state.edited, 'swapface.png', 'image/png'); });
$('#act-jpg').addEventListener('click', () => { if (needResult()) downloadCanvas(state.edited, 'swapface.jpg', 'image/jpeg'); });
$('#act-copy').addEventListener('click', async () => {
  if (!needResult()) return;
  try {
    const blob = await new Promise(r => state.edited.toBlob(r, 'image/png'));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    toast('Copied. Paste it anywhere.');
  } catch (e) { toast('Copy is not allowed here. Use PNG download.'); }
});
$('#act-share').addEventListener('click', async () => {
  if (!needResult()) return;
  try {
    const blob = await new Promise(r => state.edited.toBlob(r, 'image/png'));
    const file = new File([blob], 'swapface.png', { type: 'image/png' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: 'SwapFace' });
    } else if (navigator.share) {
      await navigator.share({ title: 'SwapFace', text: 'Made with SwapFace', url: location.href });
    } else {
      downloadCanvas(state.edited, 'swapface.png', 'image/png');
      toast('Sharing is not supported here, so the photo was downloaded.');
    }
  } catch (e) { if (e.name !== 'AbortError') toast('Share failed.'); }
});
$('#act-fav').addEventListener('click', () => {
  if (!needResult()) return;
  pushStore('favorites', thumbDataUrl(state.edited, 640));
  toast('Saved to Favorites.');
});
$('#act-full').addEventListener('click', () => {
  const el = $('#compare');
  if (el.requestFullscreen) el.requestFullscreen().catch(() => toast('Fullscreen is not available.'));
});
$('#act-again').addEventListener('click', () => runSwap());
$('#act-reset').addEventListener('click', resetAll);
function resetAll() {
  state.result = null; state.edited = null; state.resultFaces = []; state.textOverlay = '';
  $('#result-box').classList.add('hidden');
  toast('Result cleared. Photos kept.');
}

/* ---------- mapping chips ---------- */
function renderMapping() {
  const wrap = $('#mapping-chips');
  wrap.innerHTML = '';
  state.pairs.forEach((p, i) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip on';
    chip.textContent = 'Source ' + (p.s + 1) + ' → Target ' + (p.t + 1);
    chip.title = 'Tap to remove this pair';
    chip.addEventListener('click', () => {
      if (state.pairs.length <= 1) { toast('Keep at least one pair.'); return; }
      state.pairs.splice(i, 1); renderMapping();
    });
    wrap.appendChild(chip);
  });
}
$('#btn-add-pair').addEventListener('click', () => {
  const sCount = state.sides.source.faces.length;
  const tCount = state.sides.target.faces.length;
  if (!sCount || !tCount) { toast('Add both photos first, then map faces.'); return; }
  const used = new Set(state.pairs.map(p => p.t));
  let t = 0;
  while (t < tCount && used.has(t)) t++;
  if (t >= tCount) { toast('Every target face is already mapped.'); return; }
  state.pairs.push({ s: state.sides.source.selected, t });
  renderMapping();
  toast('Pair added: Source ' + (state.sides.source.selected + 1) + ' → Target ' + (t + 1));
});

/* ---------- run swap ---------- */
async function runSwap() {
  if (state.busy) return;
  const src = state.sides.source, tgt = state.sides.target;
  if (!src.img) { toast('Add a Source Face photo first.'); return; }
  if (state.mode === 'batch') return runBatch();
  if (!tgt.img) { toast('Add a Target Photo first.'); return; }
  state.busy = true; state.cancelled = false;
  $('#btn-swap').disabled = true;
  try {
    setProgress(8, 'Finding faces...');
    if (!src.faces.length) src.faces = await detectFaces(src.img);
    if (!tgt.faces.length) tgt.faces = await detectFaces(tgt.img);
    drawSide('source'); drawSide('target');
    if (!src.faces.length) throw new Error('No face found in the Source photo. Try another photo.');
    if (!tgt.faces.length) throw new Error('No face found in the Target photo. Try another photo.');
    const { canvas, faces } = await swapOnto(src.img, src.faces, tgt.img, tgt.faces, setProgress);
    if (state.cancelled) throw new Error('Cancelled.');
    state.result = canvas;
    state.resultFaces = faces;
    setProgress(100, 'Done');
    showResult();
    pushStore('results', thumbDataUrl(state.edited || canvas, 640));
    toast('Done. Download PNG or JPG below.');
  } catch (e) {
    toast(e.message || 'Swap failed. Try clearer photos.');
  } finally {
    state.busy = false;
    $('#btn-swap').disabled = false;
    setTimeout(() => setProgress(null), 600);
  }
}
$('#btn-swap').addEventListener('click', runSwap);
$('#btn-cancel').addEventListener('click', () => { state.cancelled = true; toast('Cancelling...'); });

async function runBatch() {
  const src = state.sides.source;
  if (!state.batch.length) { toast('Add batch target photos first.'); return; }
  state.busy = true; state.cancelled = false;
  $('#btn-swap').disabled = true;
  try {
    setProgress(5, 'Finding source face...');
    if (!src.faces.length) src.faces = await detectFaces(src.img);
    if (!src.faces.length) throw new Error('No face found in the Source photo. Try another photo.');
    let done = 0;
    for (const item of state.batch) {
      if (state.cancelled) throw new Error('Cancelled.');
      setProgress(5 + 90 * (done / state.batch.length),
                  'Batch ' + (done + 1) + ' of ' + state.batch.length + '...');
      await new Promise(r => setTimeout(r, 10));
      try {
        const faces = await detectFaces(item.img);
        if (!faces.length) { item.error = 'No face'; }
        else {
          const { canvas } = await swapOnto(src.img, src.faces, item.img, faces, null);
          item.out = canvas; item.error = '';
        }
      } catch (e) { item.error = 'Failed'; }
      done++;
      renderBatch();
    }
    setProgress(100, 'Batch done');
    const ok = state.batch.filter(b => b.out).length;
    toast('Batch done: ' + ok + ' of ' + state.batch.length + ' swapped. Download ZIP is ready.');
  } catch (e) {
    toast(e.message || 'Batch failed.');
  } finally {
    state.busy = false;
    $('#btn-swap').disabled = false;
    setTimeout(() => setProgress(null), 600);
  }
}
async function downloadZip() {
  const ready = state.batch.filter(b => b.out);
  if (!ready.length) {
    if (state.mode !== 'batch') { setMode('batch'); toast('Batch mode: add photos, swap, then download the ZIP.'); }
    else toast('Nothing to zip yet. Run the batch swap first.');
    return;
  }
  if (typeof JSZip === 'undefined') { toast('ZIP library failed to load. Check your connection.'); return; }
  const zip = new JSZip();
  for (let i = 0; i < ready.length; i++) {
    const blob = await new Promise(r => ready[i].out.toBlob(r, 'image/png'));
    zip.file('swapface-' + (i + 1) + '.png', blob);
  }
  const blob = await zip.generateAsync({ type: 'blob' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'swapface-batch.zip';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
$('#btn-zip').addEventListener('click', downloadZip);
$('#batch-zip').addEventListener('click', downloadZip);

/* ---------- batch + templates UI ---------- */
function renderBatch() {
  const grid = $('#batch-grid');
  grid.innerHTML = '';
  state.batch.forEach(item => {
    const div = document.createElement('div');
    div.className = 'batch-item';
    const img = document.createElement('img');
    img.src = (item.out || item.img).toDataURL('image/jpeg', 0.8);
    img.alt = item.name;
    const tag = document.createElement('span');
    tag.textContent = item.error ? item.error : (item.out ? 'Done' : 'Ready');
    div.appendChild(img); div.appendChild(tag);
    grid.appendChild(div);
  });
  $('#batch-count').textContent = state.batch.length
    ? state.batch.length + ' photo' + (state.batch.length > 1 ? 's' : '') : 'none yet';
}
$('#batch-add').addEventListener('click', () => $('#batch-input').click());
$('#batch-input').addEventListener('change', async e => {
  for (const file of e.target.files) {
    try {
      const img = await loadImage(URL.createObjectURL(file));
      state.batch.push({ img: imageToCanvas(img), name: file.name, out: null, error: '' });
    } catch (err) { /* skip unreadable file */ }
  }
  e.target.value = '';
  renderBatch();
});
$('#batch-clear').addEventListener('click', () => { state.batch = []; renderBatch(); });

function renderTemplates() {
  const grid = $('#tpl-grid');
  grid.innerHTML = '';
  TEMPLATES.forEach(src => {
    const img = document.createElement('img');
    img.src = src; img.alt = 'Template photo'; img.loading = 'lazy';
    img.addEventListener('click', () => { loadImageInto('target', src); toast('Template set as Target Photo.'); });
    grid.appendChild(img);
  });
}
function setMode(mode) {
  state.mode = mode;
  $$('#modes button').forEach(b => b.classList.toggle('on', b.dataset.mode === mode));
  $('#templates-box').classList.toggle('hidden', mode !== 'templates');
  $('#batch-box').classList.toggle('hidden', mode !== 'batch');
  $('#btn-swap').textContent = mode === 'batch' ? 'Swap Batch' : 'Swap Faces';
}
$$('#modes button').forEach(b => b.addEventListener('click', () => setMode(b.dataset.mode)));

/* ---------- side tools: upload / paste / camera / URL / sample ---------- */
async function pasteInto(side) {
  state.lastSide = side;
  try {
    if (!navigator.clipboard || !navigator.clipboard.read) throw new Error('no clipboard read');
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const type = item.types.find(t => t.startsWith('image/'));
      if (type) {
        const blob = await item.getType(type);
        await loadImageInto(side, URL.createObjectURL(blob));
        return;
      }
    }
    toast('No image in the clipboard. Copy a photo first, then Paste.');
  } catch (e) {
    toast('Paste is blocked here. Press Ctrl+V instead.');
  }
}
document.addEventListener('paste', e => {
  const item = Array.from(e.clipboardData.items).find(i => i.type.startsWith('image/'));
  if (!item) return;
  e.preventDefault();
  const side = !state.sides.source.img ? 'source' : (!state.sides.target.img ? 'target' : state.lastSide);
  loadImageInto(side, URL.createObjectURL(item.getAsFile()));
});
async function cameraInto(side) {
  state.lastSide = side;
  openModal('Camera', '<video id="cam-video" autoplay playsinline></video>' +
    '<div class="modal-actions"><button type="button" id="cam-cancel">Cancel</button>' +
    '<button type="button" class="primary" id="cam-shot">Take Photo</button></div>');
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' }, audio: false });
    const video = $('#cam-video');
    video.srcObject = stream;
    $('#cam-cancel').addEventListener('click', closeModal);
    $('#cam-shot').addEventListener('click', async () => {
      const c = document.createElement('canvas');
      c.width = video.videoWidth; c.height = video.videoHeight;
      c.getContext('2d').drawImage(video, 0, 0);
      closeModal();
      await loadImageInto(side, c.toDataURL('image/jpeg', 0.92));
    });
  } catch (e) {
    closeModal();
    toast('Camera is not available or permission was denied.');
  }
}
function urlInto(side) {
  state.lastSide = side;
  openModal('Photo from URL',
    '<input type="url" id="url-input" placeholder="Paste image link here">' +
    '<div class="modal-actions"><button type="button" id="url-cancel">Cancel</button>' +
    '<button type="button" class="primary" id="url-load">Load Photo</button></div>');
  $('#url-cancel').addEventListener('click', closeModal);
  const go = async () => {
    const url = $('#url-input').value.trim();
    if (!url) { toast('Paste an image link first.'); return; }
    closeModal();
    await loadImageInto(side, url);
  };
  $('#url-load').addEventListener('click', go);
  $('#url-input').addEventListener('keydown', e => { if (e.key === 'Enter') go(); });
  $('#url-input').focus();
}
$$('.tools[data-side]').forEach(tools => {
  const side = tools.dataset.side;
  tools.addEventListener('click', e => {
    const act = e.target.dataset && e.target.dataset.act;
    if (!act) return;
    state.lastSide = side;
    if (act === 'upload') $('#input-' + side).click();
    else if (act === 'paste') pasteInto(side);
    else if (act === 'camera') cameraInto(side);
    else if (act === 'url') urlInto(side);
    else if (act === 'sample') {
      const S = state.sides[side];
      loadImageInto(side, SAMPLES[S.sampleIdx % SAMPLES.length]);
      S.sampleIdx++;
    }
  });
});
['source', 'target'].forEach(side => {
  $('#input-' + side).addEventListener('change', e => {
    const file = e.target.files[0];
    if (file) loadImageInto(side, URL.createObjectURL(file));
    e.target.value = '';
  });
  const photo = $('#photo-' + side);
  ['dragenter', 'dragover'].forEach(ev => photo.addEventListener(ev, e => {
    e.preventDefault(); photo.classList.add('dragover');
  }));
  ['dragleave', 'drop'].forEach(ev => photo.addEventListener(ev, e => {
    e.preventDefault(); photo.classList.remove('dragover');
  }));
  photo.addEventListener('drop', e => {
    const file = e.dataTransfer.files && e.dataTransfer.files[0];
    if (file && file.type.startsWith('image/')) loadImageInto(side, URL.createObjectURL(file));
    else toast('Drop an image file.');
  });
  // Tap a detected face to select it.
  $('#canvas-' + side).addEventListener('click', e => {
    const S = state.sides[side];
    if (!S.img || !S.faces.length) return;
    const rect = e.target.getBoundingClientRect();
    const x = (e.clientX - rect.left) * (S.img.width / rect.width);
    const y = (e.clientY - rect.top) * (S.img.height / rect.height);
    let best = -1, bestD = Infinity;
    S.faces.forEach((f, i) => {
      const cx = f.box.x + f.box.width / 2, cy = f.box.y + f.box.height / 2;
      const d = Math.hypot(x - cx, y - cy);
      if (d < bestD) { bestD = d; best = i; }
    });
    if (best >= 0) {
      S.selected = best;
      drawSide(side);
      if (side === 'source') state.pairs = state.pairs.map(p => ({ s: best, t: p.t }));
      else state.pairs = [{ s: state.sides.source.selected, t: best }].concat(
        state.pairs.filter(p => p.t !== best));
      renderMapping();
      toast((side === 'source' ? 'Source' : 'Target') + ' face ' + (best + 1) + ' selected.');
    }
  });
});
$('#btn-exchange').addEventListener('click', () => {
  const a = state.sides.source, b = state.sides.target;
  [a.img, b.img] = [b.img, a.img];
  [a.faces, b.faces] = [b.faces, a.faces];
  [a.selected, b.selected] = [b.selected, a.selected];
  state.pairs = [{ s: a.selected, t: b.selected }];
  drawSide('source'); drawSide('target'); renderMapping();
  $('#source-status').textContent = a.faces.length ? a.faces.length + ' face(s) found' : 'Step 1';
  $('#target-status').textContent = b.faces.length ? b.faces.length + ' face(s) found' : 'Step 2';
  toast('Source and Target exchanged.');
});

/* ---------- options wiring ---------- */
$$('[data-toggle]').forEach(btn => {
  btn.addEventListener('click', () => {
    const key = btn.dataset.toggle;
    state.toggles[key] = !state.toggles[key];
    btn.classList.toggle('on', state.toggles[key]);
    btn.setAttribute('aria-pressed', String(state.toggles[key]));
    if (key === 'blurFace') renderEdited();
  });
});
$$('[data-seg]').forEach(seg => {
  seg.addEventListener('click', e => {
    const btn = e.target.closest('button');
    if (!btn) return;
    $$('button', seg).forEach(b => b.classList.toggle('on', b === btn));
    state.segs[seg.dataset.seg] = btn.dataset.val;
    if (seg.dataset.seg === 'crop' || seg.dataset.seg === 'filter') renderEdited();
  });
});
$$('[data-range]').forEach(input => {
  input.addEventListener('input', () => {
    const key = input.dataset.range;
    state.ranges[key] = Number(input.value);
    const label = document.querySelector('[data-valfor="' + key + '"]');
    if (label) label.textContent = key.startsWith('fine') ? input.value : input.value + '%';
  });
});
$('#btn-panel').addEventListener('click', () => {
  const panel = $('#panel');
  const open = panel.classList.toggle('hidden') === false;
  $('#btn-panel').textContent = open ? 'Hide Options' : 'All Options';
  $('#btn-panel').setAttribute('aria-expanded', String(open));
});
$$('#cats button').forEach(btn => {
  btn.addEventListener('click', () => {
    $$('#cats button').forEach(b => b.classList.toggle('on', b === btn));
    $$('.pane').forEach(p => p.classList.toggle('on', p.dataset.pane === btn.dataset.cat));
  });
});
$('#btn-finetune').addEventListener('click', e => {
  const show = $('#finetune-x-wrap').classList.toggle('hidden') === false;
  $('#finetune-y-wrap').classList.toggle('hidden', !show);
  e.currentTarget.classList.toggle('on', show);
  e.currentTarget.setAttribute('aria-pressed', String(show));
});
$('#btn-save-face').addEventListener('click', () => {
  const S = state.sides.source;
  if (!S.img) { toast('Add a Source Face photo first.'); return; }
  pushStore('saved', thumbDataUrl(S.img, 640));
  toast('Saved. Tap it anytime to reuse this face.');
});
$('#btn-text').addEventListener('click', () => {
  if (!state.result) { toast('Swap a face first, then add text.'); return; }
  openModal('Add Text',
    '<input type="text" id="text-input" placeholder="Type text for the photo" value="">' +
    '<div class="modal-actions"><button type="button" id="text-clear">Remove Text</button>' +
    '<button type="button" class="primary" id="text-apply">Apply</button></div>');
  $('#text-input').value = state.textOverlay;
  $('#text-apply').addEventListener('click', () => {
    state.textOverlay = $('#text-input').value.trim();
    closeModal(); renderEdited();
  });
  $('#text-clear').addEventListener('click', () => {
    state.textOverlay = ''; closeModal(); renderEdited();
  });
  $('#text-input').focus();
});

/* ---------- theme / install / more ---------- */
function setDark(on) {
  state.toggles.dark = on;
  document.documentElement.dataset.theme = on ? 'dark' : 'light';
  ['#btn-dark', '#btn-dark-2'].forEach(sel => {
    const b = $(sel);
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  });
  try { localStorage.setItem('swapface-dark', on ? '1' : '0'); } catch (e) { /* ignore */ }
}
$('#btn-dark').addEventListener('click', () => setDark(!state.toggles.dark));
$('#btn-dark-2').addEventListener('click', () => setDark(!state.toggles.dark));

window.addEventListener('beforeinstallprompt', e => {
  e.preventDefault();
  state.installPrompt = e;
});
async function installApp() {
  if (state.installPrompt) {
    state.installPrompt.prompt();
    const choice = await state.installPrompt.userChoice;
    if (choice.outcome === 'accepted') toast('SwapFace installed.');
    state.installPrompt = null;
  } else {
    toast('To install: open the browser menu and tap "Add to Home screen" / "Install app".');
  }
}
$('#btn-install').addEventListener('click', installApp);
$('#btn-install-2').addEventListener('click', installApp);
$('#chip-offline').addEventListener('click', () => {
  toast(navigator.onLine
    ? 'Offline ready: after the first load, SwapFace opens without internet.'
    : 'You are offline. SwapFace is running from this device.');
});
$('#btn-shortcuts').addEventListener('click', () => {
  openModal('Shortcuts',
    '<p class="note left">Ctrl+V — Paste a copied photo<br>' +
    'Enter — Swap Faces<br>Ctrl+S — Download PNG<br>' +
    'Tap a numbered face box to select that face.</p>' +
    '<div class="modal-actions"><button type="button" class="primary" id="sc-ok">OK</button></div>');
  $('#sc-ok').addEventListener('click', closeModal);
});
$('#btn-clear').addEventListener('click', () => {
  ['saved', 'uploads', 'results', 'favorites'].forEach(k => store.set(k, []));
  renderAllStrips();
  toast('History cleared from this device.');
});
document.addEventListener('keydown', e => {
  const tag = (e.target.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea') return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    if (needResult()) downloadCanvas(state.edited, 'swapface.png', 'image/png');
  } else if (e.key === 'Enter' && $('#modal').classList.contains('hidden')) {
    runSwap();
  }
});

/* ---------- init ---------- */
(function init() {
  let dark = false;
  try { dark = localStorage.getItem('swapface-dark') === '1'; } catch (e) { /* ignore */ }
  setDark(dark);
  renderTemplates();
  renderAllStrips();
  renderMapping();
  renderBatch();
  drawSide('source'); drawSide('target');
  ensureModels().catch(() => { /* will retry on first use, with a toast then */ });
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(() => { /* offline is best-effort */ });
  }
})();

/* Exposed for automated testing only; harmless in production. */
window.__swapface = { state, loadImageInto, runSwap, detectFaces, setMode };
