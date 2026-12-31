'use strict';
/* SwapFace — browser-only photo head/face swap.
   Default mode is Full Head: the whole head from the neck up (hair, ears,
   face, jaw, neck) is cut out with person segmentation, aligned by
   landmarks and pasted over the target, whose original head is erased and
   inpainted first. Face Only mode warps just the inner face: detection/
   landmarks from @vladmandic/face-api (CDN), Delaunay triangles
   (d3-delaunay) with affine mapping, hull mask feathering and color match.
   Photos never leave the device. */

const MODEL_URL = 'https://cdn.jsdelivr.net/npm/@vladmandic/face-api/model/';
const SAMPLES = [
  'https://images.unsplash.com/photo-1500648767791-00dcc994a43e?w=1600&q=85',
  'https://images.unsplash.com/photo-1494790108377-be9c29b29330?w=1600&q=85',
  'https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?w=1600&q=85',
  'https://images.unsplash.com/photo-1438761681033-6461ffad8d80?w=1600&q=85'
];
const TEMPLATES = [
  'https://images.unsplash.com/photo-1529626455594-4ff0802cfb7e?w=1600&q=85',
  'https://images.unsplash.com/photo-1517841905240-472988babdf9?w=1600&q=85',
  'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=1600&q=85',
  'https://images.unsplash.com/photo-1506794778202-cad84cf45f1d?w=1600&q=85'
];
const MAX_DIM = 2560; // working resolution cap (Full HD and above stay detailed)

const $ = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;

const state = {
  mode: 'single',
  toggles: { enhance: true, skin: true, lighting: true, hd: false, hair: false,
             glasses: false, restore: false, blurOthers: false, blurFace: false, dark: false },
  segs: { swapMode: 'full', faces: 'selected', expression: 'target', output: '1920',
          background: 'keep', crop: 'original', filter: 'none' },
  ranges: { blend: 100, faceSize: 100, feather: 35, sharp: 50, color: 50,
            posX: 0, posY: 0, rotation: 0, widthScale: 100, heightScale: 100,
            neckFade: 40, maskExpand: 0 },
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
  lastSide: 'source',
  headCache: null // cached Full Head plate + cutouts for live manual adjust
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
    x: center.x + (p.x - center.x) * scale + state.ranges.posX,
    y: center.y + (p.y - center.y) * scale + state.ranges.posY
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

/* Person mask via MODNet matting (soft alpha), ellipse fallback.
   (MediaPipe Selfie Segmentation was dropped: its wasm init can block the
   main thread in some browsers, and MODNet hair edges look better.) */
async function personMaskInfo(canvas, faceBox) {
  try {
    const mask = await modnetAlpha(canvas);
    if (mask) return { mask, ok: true };
    throw new Error('matting unavailable');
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
    return { mask: featherMask(c, Math.max(4, canvas.width / 90)), ok: false };
  }
}
async function personMask(canvas, faceBox) {
  return (await personMaskInfo(canvas, faceBox)).mask;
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
    if (k > 1) sharpen(out, 0.18); // keep Full HD upscale crisp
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

/* ---------- ONNX head parsing + matting ----------
   Primary Full Head mask source, chosen after comparing options:
   - SegFormer-B0 face parsing (19 classes: hair, ears, neck, cloth...)
     gives the cleanest head-vs-clothes boundary at 512px crop resolution.
   - MODNet portrait matting gives soft alpha for hair strands.
   Combined: parsing decides WHAT is head, MODNet decides soft edge alpha.
   MediaPipe Selfie Multiclass was the runner-up (256px, heavier runtime);
   BiSeNet parsing is larger (53MB); RMBG/BiRefNet are far larger and do
   not separate head from clothes. Fallbacks: parsing only -> MediaPipe
   Selfie Segmentation -> ellipse. Models load lazily on first Full Head
   swap and are cached by the browser/service worker. */
const ORT_URL = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort.wasm.min.js';
const ORT_WASM_PATH = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/';
const PARSE_MODEL_URL = 'https://huggingface.co/yakhyo/face-parsing-segformer-b0/resolve/main/onnx/segformer_b0.onnx';
const MODNET_MODEL_URL = 'https://huggingface.co/Xenova/modnet/resolve/main/onnx/model_fp16.onnx';
let ortPromise = null;
const ortSessions = {};
function withTimeout(promise, ms, label) {
  return Promise.race([promise, new Promise((_, reject) =>
    setTimeout(() => reject(new Error(label + ' timed out')), ms))]);
}
function loadOrt() {
  if (ortPromise) return ortPromise;
  ortPromise = withTimeout(new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = ORT_URL;
    script.onload = () => {
      try {
        ort.env.wasm.wasmPaths = ORT_WASM_PATH;
        ort.env.wasm.numThreads = 1; // GitHub Pages has no COOP/COEP for threads
        resolve(ort);
      } catch (e) { reject(e); }
    };
    script.onerror = reject;
    document.head.appendChild(script);
  }), 60000, 'AI runtime load');
  ortPromise.catch(() => { ortPromise = null; });
  return ortPromise;
}
async function ortSession(key, url) {
  if (!ortSessions[key]) {
    const o = await loadOrt();
    ortSessions[key] = withTimeout(
      o.InferenceSession.create(url, { executionProviders: ['wasm'] }),
      180000, 'Model download');
    ortSessions[key].catch(() => { delete ortSessions[key]; });
  }
  return ortSessions[key];
}
function canvasTensor(canvas, mean, std) {
  const w = canvas.width, h = canvas.height;
  const d = canvas.getContext('2d').getImageData(0, 0, w, h).data;
  const data = new Float32Array(3 * w * h);
  for (let i = 0; i < w * h; i++) {
    for (let ch = 0; ch < 3; ch++) {
      data[ch * w * h + i] = (d[i * 4 + ch] / 255 - mean[ch]) / std[ch];
    }
  }
  return data;
}
/* SegFormer face parsing on a head crop. Returns a full-size alpha mask of
   head classes (hair/ears/neck/face...), or null on failure. */
const HEAD_CLASSES = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 17, 18]);
async function parseHeadMask(canvas, face, keepHair) {
  const o = await loadOrt();
  const session = await ortSession('parse', PARSE_MODEL_URL);
  const f = faceFrame(face);
  const side = Math.max(f.faceW * 3.4, f.faceH * 3.9);
  const cx = f.browC.x, cy = f.browC.y + f.faceH * 0.35;
  const x0 = cx - side / 2, y0 = cy - side / 2;
  const crop = document.createElement('canvas');
  crop.width = 512; crop.height = 512;
  const cctx = crop.getContext('2d');
  cctx.fillStyle = '#808080'; cctx.fillRect(0, 0, 512, 512);
  cctx.drawImage(canvas, x0, y0, side, side, 0, 0, 512, 512);
  const input = new o.Tensor('float32',
    canvasTensor(crop, [0.485, 0.456, 0.406], [0.229, 0.224, 0.225]), [1, 3, 512, 512]);
  const out = await withTimeout(session.run({ input }), 120000, 'Head parsing');
  const scores = out[Object.keys(out)[0]];
  const [, classes, oh, ow] = scores.dims;
  const sd = scores.data;
  const maskSmall = document.createElement('canvas');
  maskSmall.width = ow; maskSmall.height = oh;
  const mctx = maskSmall.getContext('2d');
  const img = mctx.createImageData(ow, oh);
  for (let i = 0; i < ow * oh; i++) {
    let best = 0, bestV = -Infinity;
    for (let c = 0; c < classes; c++) {
      const v = sd[c * ow * oh + i];
      if (v > bestV) { bestV = v; best = c; }
    }
    const isHead = HEAD_CLASSES.has(best) && !(keepHair && (best === 17 || best === 18));
    img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = 255;
    img.data[i * 4 + 3] = isHead ? 255 : 0;
  }
  mctx.putImageData(img, 0, 0);
  const mask = document.createElement('canvas');
  mask.width = canvas.width; mask.height = canvas.height;
  const ctx = mask.getContext('2d');
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(maskSmall, 0, 0, ow, oh, x0, y0, side, side);
  return mask;
}
/* MODNet soft alpha matte for the whole photo, or null on failure. */
async function modnetAlpha(canvas) {
  const o = await loadOrt();
  const session = await ortSession('modnet', MODNET_MODEL_URL);
  const short = Math.min(canvas.width, canvas.height);
  const k = 512 / short;
  const w = Math.max(32, Math.round(canvas.width * k / 32) * 32);
  const h = Math.max(32, Math.round(canvas.height * k / 32) * 32);
  const small = document.createElement('canvas');
  small.width = w; small.height = h;
  small.getContext('2d').drawImage(canvas, 0, 0, w, h);
  const input = new o.Tensor('float32',
    canvasTensor(small, [0.5, 0.5, 0.5], [0.5, 0.5, 0.5]), [1, 3, h, w]);
  const out = await withTimeout(session.run({ input }), 120000, 'Hair matting');
  const matte = out[Object.keys(out)[0]];
  const md = matte.data;
  const maskSmall = document.createElement('canvas');
  maskSmall.width = w; maskSmall.height = h;
  const mctx = maskSmall.getContext('2d');
  const img = mctx.createImageData(w, h);
  for (let i = 0; i < w * h; i++) {
    img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = 255;
    img.data[i * 4 + 3] = clamp(md[i], 0, 1) * 255;
  }
  mctx.putImageData(img, 0, 0);
  const mask = document.createElement('canvas');
  mask.width = canvas.width; mask.height = canvas.height;
  const ctx = mask.getContext('2d');
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(maskSmall, 0, 0, canvas.width, canvas.height);
  return mask;
}
function multiplyMaskAlpha(mask, alphaMask) {
  const c = document.createElement('canvas');
  c.width = mask.width; c.height = mask.height;
  const ctx = c.getContext('2d');
  ctx.drawImage(mask, 0, 0);
  ctx.globalCompositeOperation = 'destination-in';
  ctx.drawImage(alphaMask, 0, 0);
  return c;
}
/* Best available head mask for one face. Returns {mask, quality} where
   quality is 'parsing+matting' | 'parsing' | 'segmentation' | 'ellipse'. */
async function headMaskFor(canvas, face, keepHair, wantSoft) {
  let parsed = null;
  try { parsed = await parseHeadMask(canvas, face, keepHair); } catch (e) { parsed = null; }
  if (parsed) {
    if (wantSoft) {
      try {
        const alpha = await modnetAlpha(canvas);
        if (alpha) return { mask: multiplyMaskAlpha(parsed, alpha), quality: 'parsing+matting' };
      } catch (e) { /* parsing alone is still good */ }
    }
    return { mask: parsed, quality: 'parsing' };
  }
  const region = headRegionMask(face, canvas.width, canvas.height,
    keepHair ? HEAD_PROFILE_KEEP_HAIR : HEAD_PROFILE);
  try {
    const info = await withTimeout(personMaskInfo(canvas, face.box), 30000, 'Segmentation');
    return { mask: intersectMasks(info.mask, region), quality: info.ok ? 'segmentation' : 'ellipse' };
  } catch (e) {
    return { mask: region, quality: 'ellipse' };
  }
}

/* ---------- full head swap ----------
   The whole head from the neck up changes: hair, ears, face, jaw and neck.
   Source head = person segmentation intersected with a tapered head region
   around the landmarks. The target's original head is erased and filled by
   diffusion inpainting, then the source head is aligned (eye line, head
   size) and pasted with a feathered edge and a neck fade at the bottom. */

function faceFrame(face) {
  const pts = face.points;
  const browC = avg([avg(pts.slice(17, 22)), avg(pts.slice(22, 27))]);
  const chin = pts[8];
  const faceH = Math.max(10, dist(browC, chin));
  const faceW = Math.max(10, dist(pts[0], pts[16]));
  let up = { x: browC.x - chin.x, y: browC.y - chin.y };
  const len = Math.hypot(up.x, up.y) || 1;
  up = { x: up.x / len, y: up.y / len };
  const side = { x: -up.y, y: up.x };
  const eyeL = avg(pts.slice(36, 42)), eyeR = avg(pts.slice(42, 48));
  return {
    browC, chin, faceH, faceW, up, side,
    eyeMid: avg([eyeL, eyeR]),
    eyeAngle: Math.atan2(eyeR.y - eyeL.y, eyeR.x - eyeL.x)
  };
}

/* Tapered head-shaped region in face-local coords. Profile rows are
   [v, halfWidth] with v in faceH units above the brow (chin is about -1)
   and halfWidth in faceW units. */
function headRegionMask(face, w, h, profile) {
  const f = faceFrame(face);
  const pt = (u, v) => ({
    x: f.browC.x + f.side.x * u * f.faceW + f.up.x * v * f.faceH,
    y: f.browC.y + f.side.y * u * f.faceW + f.up.y * v * f.faceH
  });
  const left = profile.map(([v, hw]) => pt(-hw, v));
  const right = profile.slice().reverse().map(([v, hw]) => pt(hw, v));
  const poly = left.concat(right);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  ctx.beginPath();
  poly.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y));
  ctx.closePath();
  ctx.fillStyle = '#fff'; ctx.fill();
  return c;
}

/* Source head: hair top down to below the collar line, neck tapered. */
const HEAD_PROFILE = [
  [1.08, 0.58], [0.75, 0.78], [0.35, 0.86], [0.0, 0.87], [-0.4, 0.82],
  [-0.8, 0.66], [-1.0, 0.54], [-1.25, 0.40], [-1.55, 0.42], [-1.85, 0.50]
];
/* Keep Hair: face + neck only, nothing above the hairline or at the sides. */
const HEAD_PROFILE_KEEP_HAIR = [
  [0.28, 0.52], [0.0, 0.60], [-0.4, 0.60], [-0.8, 0.52],
  [-1.0, 0.46], [-1.25, 0.38], [-1.55, 0.40], [-1.85, 0.48]
];
/* Target erase: wider and longer, so long/wide target hair goes too. */
const ERASE_PROFILE = [
  [1.18, 0.72], [0.8, 0.95], [0.35, 1.04], [0.0, 1.05], [-0.4, 1.0],
  [-0.8, 0.88], [-1.0, 0.78], [-1.3, 0.74], [-1.6, 0.70], [-1.95, 0.66]
];
/* Keep Hair erase: only jaw/neck area below the hair. */
const ERASE_PROFILE_KEEP_HAIR = [
  [0.05, 0.66], [-0.4, 0.68], [-0.8, 0.60], [-1.0, 0.56],
  [-1.3, 0.50], [-1.6, 0.52], [-1.95, 0.58]
];

function intersectMasks(a, b) {
  const c = document.createElement('canvas');
  c.width = a.width; c.height = a.height;
  const ctx = c.getContext('2d');
  ctx.drawImage(a, 0, 0);
  ctx.globalCompositeOperation = 'destination-in';
  ctx.drawImage(b, 0, 0);
  return c;
}
function dilateMask(mask, radius) {
  const blurred = featherMask(mask, radius);
  const ctx = blurred.getContext('2d');
  const img = ctx.getImageData(0, 0, blurred.width, blurred.height);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const on = d[i + 3] > 24;
    d[i] = d[i + 1] = d[i + 2] = 255;
    d[i + 3] = on ? 255 : 0;
  }
  ctx.putImageData(img, 0, 0);
  return blurred;
}

/* Fill the erased head area by diffusion inpainting on a downscaled grid:
   unknown pixels repeatedly take the average of their neighbours, so
   background and clothing colours melt into the hole. */
function inpaintErase(base, eraseMask, personMask, splitY) {
  const w = base.width, h = base.height;
  const scale = Math.min(1, 256 / Math.max(w, h));
  const gw = Math.max(8, Math.round(w * scale)), gh = Math.max(8, Math.round(h * scale));
  const small = document.createElement('canvas');
  small.width = gw; small.height = gh;
  const sctx = small.getContext('2d');
  sctx.drawImage(base, 0, 0, gw, gh);
  const mSmall = document.createElement('canvas');
  mSmall.width = gw; mSmall.height = gh;
  mSmall.getContext('2d').drawImage(eraseMask, 0, 0, gw, gh);
  const img = sctx.getImageData(0, 0, gw, gh).data;
  const m = mSmall.getContext('2d').getImageData(0, 0, gw, gh).data;
  let person = null;
  if (personMask) {
    const pSmall = document.createElement('canvas');
    pSmall.width = gw; pSmall.height = gh;
    pSmall.getContext('2d').drawImage(personMask, 0, 0, gw, gh);
    person = pSmall.getContext('2d').getImageData(0, 0, gw, gh).data;
  }
  const splitRow = splitY ? Math.round(splitY * scale) : gh;
  const n = gw * gh;
  const known = new Uint8Array(n);
  const buf = new Float32Array(n * 3);
  let sr = 0, sg = 0, sb = 0, sn = 0;
  for (let i = 0; i < n; i++) {
    const y = Math.floor(i / gw);
    // Above the shoulders, fill only from background pixels so clothing
    // colour does not bleed up into a halo around the new head.
    const bgOnly = person && y < splitRow;
    known[i] = (m[i * 4 + 3] < 128 && (!bgOnly || person[i * 4 + 3] < 110)) ? 1 : 0;
    buf[i * 3] = img[i * 4]; buf[i * 3 + 1] = img[i * 4 + 1]; buf[i * 3 + 2] = img[i * 4 + 2];
    if (known[i]) { sr += buf[i * 3]; sg += buf[i * 3 + 1]; sb += buf[i * 3 + 2]; sn++; }
  }
  if (sn) for (let i = 0; i < n; i++) if (!known[i]) {
    buf[i * 3] = sr / sn; buf[i * 3 + 1] = sg / sn; buf[i * 3 + 2] = sb / sn;
  }
  const next = new Float32Array(buf);
  for (let iter = 0; iter < 500; iter++) {
    let changed = 0;
    for (let y = 0; y < gh; y++) {
      for (let x = 0; x < gw; x++) {
        const i = y * gw + x;
        if (known[i]) continue;
        let r = 0, g = 0, b = 0, cnt = 0;
        if (x > 0) { const j = (i - 1) * 3; r += buf[j]; g += buf[j + 1]; b += buf[j + 2]; cnt++; }
        if (x < gw - 1) { const j = (i + 1) * 3; r += buf[j]; g += buf[j + 1]; b += buf[j + 2]; cnt++; }
        if (y > 0) { const j = (i - gw) * 3; r += buf[j]; g += buf[j + 1]; b += buf[j + 2]; cnt++; }
        if (y < gh - 1) { const j = (i + gw) * 3; r += buf[j]; g += buf[j + 1]; b += buf[j + 2]; cnt++; }
        if (!cnt) continue;
        next[i * 3] = r / cnt; next[i * 3 + 1] = g / cnt; next[i * 3 + 2] = b / cnt;
        changed += Math.abs(next[i * 3] - buf[i * 3]);
      }
    }
    buf.set(next);
    if (changed < n * 0.02) break;
  }
  const fillSmall = document.createElement('canvas');
  fillSmall.width = gw; fillSmall.height = gh;
  const fctx = fillSmall.getContext('2d');
  const fimg = fctx.createImageData(gw, gh);
  for (let i = 0; i < n; i++) {
    fimg.data[i * 4] = buf[i * 3];
    fimg.data[i * 4 + 1] = buf[i * 3 + 1];
    fimg.data[i * 4 + 2] = buf[i * 3 + 2];
    fimg.data[i * 4 + 3] = 255;
  }
  fctx.putImageData(fimg, 0, 0);
  const fill = document.createElement('canvas');
  fill.width = w; fill.height = h;
  const ctx = fill.getContext('2d');
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  ctx.filter = 'blur(' + Math.max(2, w / 240).toFixed(1) + 'px)';
  ctx.drawImage(fillSmall, 0, 0, w, h);
  ctx.filter = 'none';
  ctx.globalCompositeOperation = 'destination-in';
  ctx.drawImage(featherMask(eraseMask, Math.max(2, w / 220)), 0, 0);
  base.getContext('2d').drawImage(fill, 0, 0);

  // Above the shoulders, diffusion pulls clothing colour up into a halo.
  // Instead stretch each row's background colours across the hole, which
  // keeps the backdrop (bokeh, wall, sky) looking continuous.
  if (personMask && splitY) {
    const imgD = base.getContext('2d').getImageData(0, 0, w, h);
    const orig = document.createElement('canvas');
    orig.width = w; orig.height = h;
    // base already has diffusion fill; sample background from it is fine
    // because background pixels were never erased.
    const bd = imgD.data;
    const em = eraseMask.getContext('2d').getImageData(0, 0, w, h).data;
    const pm = personMask.getContext('2d').getImageData(0, 0, w, h).data;
    const top = Math.min(h, Math.round(splitY));
    const leftCol = [], rightCol = [];
    let lastL = null, lastR = null;
    for (let y = 0; y < top; y++) {
      // Hole span in this row, then nearest background colour on each side.
      let ex0 = -1, ex1 = -1;
      for (let x = 0; x < w; x++) {
        if (em[(y * w + x) * 4 + 3] >= 128) { if (ex0 < 0) ex0 = x; ex1 = x; }
      }
      let l = null, r = null;
      if (ex0 >= 0) {
        for (let x = ex0 - 4; x >= 0; x--) {
          const i = (y * w + x) * 4;
          if (pm[i + 3] < 110) { l = [bd[i], bd[i + 1], bd[i + 2], ex0]; break; }
        }
        for (let x = ex1 + 4; x < w; x++) {
          const i = (y * w + x) * 4;
          if (pm[i + 3] < 110) { r = [bd[i], bd[i + 1], bd[i + 2], ex1]; break; }
        }
      }
      leftCol[y] = l || lastL; rightCol[y] = r || lastR;
      if (l) lastL = l;
      if (r) lastR = r;
    }
    const smooth = (cols) => cols.map((c, y) => {
      if (!c) return null;
      let sr = 0, sg = 0, sb = 0, n = 0;
      for (let yy = Math.max(0, y - 12); yy <= Math.min(top - 1, y + 12); yy++) {
        if (!cols[yy]) continue;
        sr += cols[yy][0]; sg += cols[yy][1]; sb += cols[yy][2]; n++;
      }
      return [sr / n, sg / n, sb / n, c[3]];
    });
    const L = smooth(leftCol), Rr = smooth(rightCol);
    const out = document.createElement('canvas');
    out.width = w; out.height = h;
    const octx = out.getContext('2d');
    const oimg = octx.createImageData(w, h);
    const od = oimg.data;
    for (let y = 0; y < top; y++) {
      const l = L[y], r = Rr[y];
      if (!l && !r) continue;
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        if (em[i + 3] < 40) continue;
        let col;
        if (l && r && r[3] > l[3]) {
          const t = clamp((x - l[3]) / (r[3] - l[3]), 0, 1);
          const tt = t * t * (3 - 2 * t);
          col = [lerp(l[0], r[0], tt), lerp(l[1], r[1], tt), lerp(l[2], r[2], tt)];
        } else col = (l || r).slice(0, 3);
        od[i] = col[0]; od[i + 1] = col[1]; od[i + 2] = col[2];
        od[i + 3] = em[i + 3];
      }
    }
    octx.putImageData(oimg, 0, 0);
    const soft = document.createElement('canvas');
    soft.width = w; soft.height = h;
    const sctx2 = soft.getContext('2d');
    sctx2.filter = 'blur(' + Math.max(3, w / 160).toFixed(1) + 'px)';
    sctx2.drawImage(out, 0, 0);
    sctx2.filter = 'none';
    sctx2.globalCompositeOperation = 'destination-in';
    sctx2.drawImage(featherMask(eraseMask, Math.max(2, w / 220)), 0, 0);
    base.getContext('2d').drawImage(soft, 0, 0);
  }
}

/* Color-correct a cutout toward precomputed target skin stats. */
function colorCorrectTo(canvas, mask, srcStats, tgtStats) {
  const strength = (state.ranges.color / 100) * 0.7;
  if (strength <= 0 || (!state.toggles.skin && !state.toggles.lighting)) return;
  if (!srcStats || !tgtStats) return;
  const ctx = canvas.getContext('2d');
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = img.data;
  const m = mask.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
  for (let i = 0; i < d.length; i += 4) {
    if (m[i + 3] < 8) continue;
    for (let ch = 0; ch < 3; ch++) {
      let v = d[i + ch];
      if (state.toggles.lighting) {
        const ratio = clamp(tgtStats.std[ch] / srcStats.std[ch], 0.6, 1.6);
        v = (v - srcStats.mean[ch]) * ratio + srcStats.mean[ch];
      }
      if (state.toggles.skin) v += (tgtStats.mean[ch] - srcStats.mean[ch]);
      d[i + ch] = clamp(lerp(d[i + ch], v, strength), 0, 255);
    }
  }
  ctx.putImageData(img, 0, 0);
}

/* Prepare one pair: erase target head into the plate, build source cutout.
   Cached so manual adjustment can recomposite instantly. */
async function prepareFullHeadPair(cache, srcCanvas, srcFace, tgtCanvas, tgtFace) {
  const keepHair = state.toggles.hair;
  const sf = faceFrame(srcFace), tf = faceFrame(tgtFace);
  const plate = cache.plate;

  // 1) Erase the target's original head (hair included) and inpaint.
  const tgtHead = await headMaskFor(tgtCanvas, tgtFace, keepHair, false);
  cache.qualities.push(tgtHead.quality);
  let eraseMask = dilateMask(tgtHead.mask, Math.max(3, tgtFace.box.width * 0.045));
  if (!keepHair) {
    // Catch long-hair strands parsing may miss, above the shoulders.
    const upperRegion = headRegionMask(tgtFace, plate.width, plate.height, [
      [1.18, 0.72], [0.8, 0.95], [0.35, 1.04], [0.0, 1.05],
      [-0.4, 1.0], [-0.8, 0.88], [-1.05, 0.70]
    ]);
    const person = await personMaskInfo(tgtCanvas, tgtFace.box).catch(() => null);
    if (person && person.ok) {
      const extra = intersectMasks(person.mask, upperRegion);
      eraseMask.getContext('2d').drawImage(extra, 0, 0);
      cache.tgtPersonMask = person.mask;
    }
  }
  if (!cache.tgtPersonMask) {
    const person = await personMaskInfo(tgtCanvas, tgtFace.box).catch(() => null);
    if (person && person.ok) cache.tgtPersonMask = person.mask;
  }
  const splitY = tf.chin.y + tf.faceH * 0.85;
  inpaintErase(plate, eraseMask, cache.tgtPersonMask || null, splitY);

  // 2) Cut out the source head + neck (soft hair alpha when available).
  const srcHead = await headMaskFor(srcCanvas, srcFace, keepHair, true);
  cache.qualities.push(srcHead.quality);
  const headRegion = headRegionMask(srcFace, srcCanvas.width, srcCanvas.height,
    keepHair ? HEAD_PROFILE_KEEP_HAIR : HEAD_PROFILE);
  const headMask = intersectMasks(srcHead.mask, dilateMask(headRegion, Math.max(2, srcFace.box.width * 0.03)));
  const cutoutImg = document.createElement('canvas');
  cutoutImg.width = srcCanvas.width; cutoutImg.height = srcCanvas.height;
  cutoutImg.getContext('2d').drawImage(srcCanvas, 0, 0);

  // 3) Match colour toward the target's skin so the neck join melts in.
  const srcSkinMask = hullMask(extendedPoints(srcFace.points, true),
    srcCanvas.width, srcCanvas.height, 0.92).mask;
  const tgtSkinMask = hullMask(extendedPoints(tgtFace.points, true),
    tgtCanvas.width, tgtCanvas.height, 0.92).mask;
  colorCorrectTo(cutoutImg, headMask,
    colorStats(srcCanvas, srcSkinMask), colorStats(tgtCanvas, tgtSkinMask));

  cache.items.push({
    img: cutoutImg, mask: headMask, sf, tf, srcFace, tgtFace,
    autoScale: Math.sqrt((tf.faceW / sf.faceW) * (tf.faceH / sf.faceH)) * 1.04,
    autoRot: tf.eyeAngle - sf.eyeAngle
  });
}

/* Grow/shrink a soft mask by a few px (Mask Expand slider). */
function adjustMask(mask, expand) {
  if (!expand) return mask;
  const blurred = featherMask(mask, Math.abs(expand) * 0.7 + 1);
  const ctx = blurred.getContext('2d');
  const img = ctx.getImageData(0, 0, blurred.width, blurred.height);
  const d = img.data;
  const shift = expand * 16;
  for (let i = 0; i < d.length; i += 4) {
    d[i + 3] = clamp((d[i + 3] - 128) * 1.6 + 128 + shift, 0, 255);
  }
  ctx.putImageData(img, 0, 0);
  return blurred;
}

/* Composite cached cutouts over the erased plate using current manual
   values (position, size, rotation, width/height, neck fade, mask
   expand, feather, blend). No detection/segmentation re-runs. */
function compositeFullHead(cache) {
  const base = document.createElement('canvas');
  base.width = cache.plate.width; base.height = cache.plate.height;
  base.getContext('2d').drawImage(cache.plate, 0, 0);
  const R = state.ranges;
  for (const item of cache.items) {
    const { sf, tf } = item;
    const cutout = document.createElement('canvas');
    cutout.width = item.img.width; cutout.height = item.img.height;
    cutout.getContext('2d').drawImage(item.img, 0, 0);
    let mask = adjustMask(item.mask, R.maskExpand - 3);
    const feather = (R.feather / 100) * Math.max(2, item.srcFace.box.width * 0.05);
    applyMaskAlpha(cutout, featherMask(mask, feather));
    // Neck fade: slider controls how much neck is included before fading.
    const fadeStartV = -(1.02 + (R.neckFade / 100) * 0.55);
    const fadeEndV = fadeStartV - 0.55;
    const cctx = cutout.getContext('2d');
    const from = { x: sf.browC.x + sf.up.x * fadeStartV * sf.faceH,
                   y: sf.browC.y + sf.up.y * fadeStartV * sf.faceH };
    const to = { x: sf.browC.x + sf.up.x * fadeEndV * sf.faceH,
                 y: sf.browC.y + sf.up.y * fadeEndV * sf.faceH };
    const grad = cctx.createLinearGradient(from.x, from.y, to.x, to.y);
    grad.addColorStop(0, 'rgba(0,0,0,1)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    cctx.globalCompositeOperation = 'destination-in';
    cctx.fillStyle = grad;
    cctx.fillRect(0, 0, cutout.width, cutout.height);
    cctx.globalCompositeOperation = 'source-over';

    const scale = item.autoScale * (R.faceSize / 100);
    const bctx = base.getContext('2d');
    bctx.save();
    bctx.globalAlpha = R.blend / 100;
    bctx.translate(tf.eyeMid.x + R.posX, tf.eyeMid.y + R.posY);
    bctx.rotate(item.autoRot + R.rotation * Math.PI / 180);
    bctx.scale(scale * R.widthScale / 100, scale * R.heightScale / 100);
    bctx.translate(-sf.eyeMid.x, -sf.eyeMid.y);
    bctx.imageSmoothingEnabled = true; bctx.imageSmoothingQuality = 'high';
    bctx.drawImage(cutout, 0, 0);
    bctx.restore();

    if (state.toggles.hair) {
      const browY = avg(item.tgtFace.points.slice(17, 27)).y;
      preserveStrip(base, cache.tgtCanvas, 0, browY - item.tgtFace.box.height * 0.16,
                    Math.max(4, item.tgtFace.box.height * 0.10));
    }
    if (state.toggles.glasses) {
      const eyeY = avg(item.tgtFace.points.slice(36, 48)).y;
      preserveStrip(base, cache.tgtCanvas, eyeY - item.tgtFace.box.height * 0.10,
                    eyeY + item.tgtFace.box.height * 0.10,
                    Math.max(3, item.tgtFace.box.height * 0.05));
    }
  }
  return base;
}

/* Post effects shared by the first swap and manual recomposites. */
async function finishSwap(base, tgtFaces, pairs, onStep, light) {
  if (state.toggles.blurOthers) {
    const used = new Set(pairs.map(p => p.t));
    tgtFaces.forEach((f, i) => {
      if (!used.has(i)) blurRegion(base, f.box, Math.max(8, f.box.width / 7));
    });
  }
  if (light) return base;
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
  return resizeOutput(base);
}

/* ---------- core swap ---------- */
async function swapOnto(srcCanvas, srcFaces, tgtCanvas, tgtFaces, onStep) {
  const pairs = state.segs.faces === 'all'
    ? tgtFaces.map((_, t) => ({ s: state.sides.source.selected, t }))
    : state.pairs.filter(p => srcFaces[p.s] && tgtFaces[p.t]);
  if (!pairs.length) throw new Error('No face pair selected. Tap a face in each photo.');

  if (state.segs.swapMode === 'full') {
    if (onStep) onStep(10, 'Downloading head model (first time)...');
    const plate = document.createElement('canvas');
    plate.width = tgtCanvas.width; plate.height = tgtCanvas.height;
    plate.getContext('2d').drawImage(tgtCanvas, 0, 0);
    const cache = { plate, items: [], tgtCanvas, tgtFaces, pairs, qualities: [] };
    for (let n = 0; n < pairs.length; n++) {
      if (state.cancelled) throw new Error('Cancelled.');
      if (onStep) onStep(18 + 55 * (n / pairs.length),
        'Swapping full head ' + (n + 1) + ' of ' + pairs.length + '...');
      await new Promise(r => setTimeout(r, 10));
      await prepareFullHeadPair(cache, srcCanvas, srcFaces[pairs[n].s],
        tgtCanvas, tgtFaces[pairs[n].t]);
    }
    state.headCache = cache;
    if (cache.qualities.includes('ellipse')) {
      toast('Head detection is limited on this photo. Result may be rough.');
    }
    const base = compositeFullHead(cache);
    const done = await finishSwap(base, tgtFaces, pairs, onStep, false);
    return { canvas: done, faces: pairs.map(p => tgtFaces[p.t]) };
  }

  state.headCache = null;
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
  const done = await finishSwap(base, tgtFaces, pairs, onStep, false);
  return { canvas: done, faces: pairs.map(p => tgtFaces[p.t]) };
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
function showResult(scroll) {
  const tgt = state.sides.target.img;
  const before = $('#canvas-before');
  if (before.width !== state.result.width || before.height !== state.result.height) {
    before.width = state.result.width; before.height = state.result.height;
    const bctx = before.getContext('2d');
    if (tgt) bctx.drawImage(tgt, 0, 0, before.width, before.height);
  }
  $('#result-box').classList.remove('hidden');
  renderEdited();
  if (scroll !== false) {
    $('#result-box').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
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
const MANUAL_KEYS = ['posX', 'posY', 'rotation', 'widthScale', 'heightScale',
  'neckFade', 'maskExpand', 'faceSize', 'blend', 'feather'];
function rangeLabel(key, value) {
  if (key === 'rotation') return value + '°';
  if (['posX', 'posY', 'maskExpand'].includes(key)) return String(value);
  return value + '%';
}
function syncRangeUI() {
  $$('[data-range]').forEach(input => {
    const key = input.dataset.range;
    input.value = state.ranges[key];
    const label = document.querySelector('[data-valfor="' + key + '"]');
    if (label) label.textContent = rangeLabel(key, state.ranges[key]);
  });
}
let recompositeQueued = false;
async function recompositeManual(full) {
  if (!state.headCache || state.segs.swapMode !== 'full' || !state.result) return;
  if (recompositeQueued && !full) return;
  recompositeQueued = true;
  requestAnimationFrame(async () => {
    recompositeQueued = false;
    const cache = state.headCache;
    const base = compositeFullHead(cache);
    state.result = await finishSwap(base, cache.tgtFaces, cache.pairs, null, !full);
    renderEdited();
    showResult(false);
    positionHeadOutline();
  });
}
$$('[data-range]').forEach(input => {
  input.addEventListener('input', () => {
    const key = input.dataset.range;
    state.ranges[key] = Number(input.value);
    const label = document.querySelector('[data-valfor="' + key + '"]');
    if (label) label.textContent = rangeLabel(key, input.value);
    if (MANUAL_KEYS.includes(key)) { showHeadOutline(); recompositeManual(false); }
  });
  input.addEventListener('change', () => {
    if (MANUAL_KEYS.includes(input.dataset.range)) recompositeManual(true);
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
const MANUAL_DEFAULTS = { posX: 0, posY: 0, rotation: 0, widthScale: 100,
  heightScale: 100, faceSize: 100, neckFade: 40, maskExpand: 0, blend: 100, feather: 50 };
$('#btn-autofit').addEventListener('click', () => {
  ['posX', 'posY', 'rotation', 'widthScale', 'heightScale', 'faceSize']
    .forEach(k => { state.ranges[k] = MANUAL_DEFAULTS[k]; });
  syncRangeUI(); showHeadOutline(); recompositeManual(true);
  toast('Auto Fit: head placement reset to automatic.');
});
$('#btn-reset-adjust').addEventListener('click', () => {
  Object.assign(state.ranges, MANUAL_DEFAULTS);
  syncRangeUI(); showHeadOutline(); recompositeManual(true);
  toast('Manual adjustments reset.');
});

/* Drag the placed head directly on the result preview. */
let outlineTimer = null;
function headOutlineBox() {
  const cache = state.headCache;
  if (!cache || !cache.items.length || !state.result) return null;
  const item = cache.items[0];
  const R = state.ranges;
  const scale = item.autoScale * (R.faceSize / 100);
  const cx = item.tf.eyeMid.x + R.posX;
  const cy = item.tf.eyeMid.y + R.posY - item.tf.faceH * 0.25;
  const w = item.tf.faceW * 2.1 * scale * R.widthScale / 100;
  const h = item.tf.faceH * 3.1 * scale * R.heightScale / 100;
  const kx = state.result.width / cache.plate.width;
  const ky = state.result.height / cache.plate.height;
  return { x: (cx - w / 2) * kx, y: (cy - h / 2) * ky, w: w * kx, h: h * ky };
}
function positionHeadOutline() {
  const el = $('#head-outline');
  const box = headOutlineBox();
  const after = $('#canvas-after');
  if (!box || !after.width) { el.classList.add('hidden'); return; }
  el.style.left = (box.x / after.width * 100) + '%';
  el.style.top = (box.y / after.height * 100) + '%';
  el.style.width = (box.w / after.width * 100) + '%';
  el.style.height = (box.h / after.height * 100) + '%';
}
function showHeadOutline() {
  if (!state.headCache) return;
  positionHeadOutline();
  $('#head-outline').classList.remove('hidden');
  clearTimeout(outlineTimer);
  outlineTimer = setTimeout(() => $('#head-outline').classList.add('hidden'), 2200);
}
(function dragHead() {
  const compare = $('#compare');
  let drag = null;
  compare.addEventListener('pointerdown', e => {
    if (!state.headCache || state.segs.swapMode !== 'full' || !state.result) return;
    if (e.target.id === 'compare-range') return;
    drag = { x: e.clientX, y: e.clientY, posX: state.ranges.posX, posY: state.ranges.posY };
    compare.setPointerCapture(e.pointerId);
    showHeadOutline();
    e.preventDefault();
  });
  compare.addEventListener('pointermove', e => {
    if (!drag) return;
    const rect = compare.getBoundingClientRect();
    const kx = state.headCache.plate.width / rect.width;
    const ky = state.headCache.plate.height / rect.height;
    state.ranges.posX = Math.round(clamp(drag.posX + (e.clientX - drag.x) * kx, -400, 400));
    state.ranges.posY = Math.round(clamp(drag.posY + (e.clientY - drag.y) * ky, -400, 400));
    syncRangeUI(); showHeadOutline(); recompositeManual(false);
  });
  const end = () => {
    if (!drag) return;
    drag = null;
    recompositeManual(true);
  };
  compare.addEventListener('pointerup', end);
  compare.addEventListener('pointercancel', end);
})();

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
window.__swapface = { state, loadImageInto, runSwap, detectFaces, setMode, personMaskInfo, headMaskFor, parseHeadMask, modnetAlpha, loadOrt };
