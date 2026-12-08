/* Doc Scanner core: page detection, perspective correction, filters and a small PDF writer.
   No DOM, so it runs in the browser and in Node (see test/core.test.mjs).
   Images are plain { data, width, height } objects holding RGBA bytes, like ImageData.
   Quads are four [x, y] points in the order top-left, top-right, bottom-right, bottom-left. */

export const MAX_SOURCE = 4000;   // longest side kept from a photo (fits the iOS canvas limit)
export const DETECT_SIZE = 480;   // longest side used for edge detection
export const FILTERS = {
  color: 'Original',
  clean: 'Clean',
  gray: 'Greyscale',
  bw: 'B&W',
};
export const PAPER = {
  a4: { label: 'A4', w: 595.28, h: 841.89 },
  letter: { label: 'Letter', w: 612, h: 792 },
};
/* Output resolution per quality. long = longest side in pixels for colour and greyscale pages
   (A4 at 2200 px is about 190 dpi), bwLong the same for black-and-white pages, which are stored
   as 1-bit images and stay small even at 300 dpi. */
export const QUALITY = {
  small: { label: 'Small', long: 1600, bwLong: 2200, jpeg: 0.6 },
  standard: { label: 'Standard', long: 2200, bwLong: 2900, jpeg: 0.72 },
  high: { label: 'High', long: 3300, bwLong: 3508, jpeg: 0.86 },
};

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/* ---------- Geometry ---------- */

/** Orders four points as top-left, top-right, bottom-right, bottom-left (image y points down). */
export function orderQuad(pts) {
  const cx = (pts[0][0] + pts[1][0] + pts[2][0] + pts[3][0]) / 4;
  const cy = (pts[0][1] + pts[1][1] + pts[2][1] + pts[3][1]) / 4;
  const s = pts.map(p => [p[0], p[1]]).sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
  let k = 0;
  for (let i = 1; i < 4; i++) if (s[i][0] + s[i][1] < s[k][0] + s[k][1]) k = i;
  return [0, 1, 2, 3].map(i => s[(k + i) % 4]);
}

export function quadArea(q) {
  let s = 0;
  for (let i = 0; i < q.length; i++) { const a = q[i], b = q[(i + 1) % q.length]; s += a[0] * b[1] - b[0] * a[1]; }
  return Math.abs(s) / 2;
}

export function isConvex(q) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
    const cr = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (Math.abs(cr) < 1e-9) return false;
    if (!sign) sign = Math.sign(cr);
    else if (Math.sign(cr) !== sign) return false;
  }
  return true;
}

/** Interior angles in degrees. */
export function quadAngles(q) {
  return q.map((p, i) => {
    const a = q[(i + 3) % 4], b = q[(i + 1) % 4];
    const v1 = [a[0] - p[0], a[1] - p[1]], v2 = [b[0] - p[0], b[1] - p[1]];
    const c = (v1[0] * v2[0] + v1[1] * v2[1]) / (Math.hypot(...v1) * Math.hypot(...v2) || 1);
    return Math.acos(clamp(c, -1, 1)) * 180 / Math.PI;
  });
}

function solve(A, b) {
  const n = b.length, M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = c + 1; r < n; r++) {
      const f = M[r][c] / M[c][c];
      if (f) for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  const x = new Array(n);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r][n];
    for (let k = r + 1; k < n; k++) s -= M[r][k] * x[k];
    x[r] = s / M[r][r];
  }
  return x;
}

/** 3×3 homography (row-major, 9 numbers) mapping the four `from` points onto the four `to` points. */
export function homography(from, to) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = from[i], [u, v] = to[i];
    A.push([x, y, 1, 0, 0, 0, -x * u, -y * u]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -x * v, -y * v]); b.push(v);
  }
  const h = solve(A, b);
  return h ? [...h, 1] : null;
}

export function applyH(H, x, y) {
  const w = H[6] * x + H[7] * y + H[8];
  return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w];
}

/** Rotates the output by quarter turns clockwise by starting the quad at another corner. */
export function rotateQuad(q, rot) {
  const k = (((Math.round(rot / 90) % 4) + 4) % 4);
  return [0, 1, 2, 3].map(i => q[(i - k + 4) % 4]);
}

/**
 * Size of the flattened page in source pixels. The width/height ratio comes from the camera geometry
 * (Zhang & He, "Whiteboard scanning and image enhancement", 2007), which undoes the foreshortening
 * of a page photographed at an angle; when that is unreliable it falls back to the mean side lengths.
 */
export function pageSize(q, imgW, imgH) {
  const [tl, tr, br, bl] = q;
  const top = dist(tl, tr), bottom = dist(bl, br), left = dist(tl, bl), right = dist(tr, br);
  const W0 = Math.max(top, bottom), H0 = Math.max(left, right);
  const simple = (top + bottom) / Math.max(1e-9, left + right);
  let ratio = simple, f = null;
  const u0 = imgW / 2, v0 = imgH / 2;
  const m1 = [tl[0] - u0, tl[1] - v0, 1], m2 = [tr[0] - u0, tr[1] - v0, 1];
  const m3 = [bl[0] - u0, bl[1] - v0, 1], m4 = [br[0] - u0, br[1] - v0, 1];
  const d2 = dot3(cross3(m2, m4), m3), d3 = dot3(cross3(m3, m4), m2);
  if (Math.abs(d2) > 1e-9 && Math.abs(d3) > 1e-9) {
    const k2 = dot3(cross3(m1, m4), m3) / d2, k3 = dot3(cross3(m1, m4), m2) / d3;
    const n2 = [k2 * m2[0] - m1[0], k2 * m2[1] - m1[1], k2 - 1];
    const n3 = [k3 * m3[0] - m1[0], k3 * m3[1] - m1[1], k3 - 1];
    const longSide = Math.max(imgW, imgH);
    // Measured focal length when both pairs of sides converge; otherwise a typical phone main
    // camera (about 26 mm equivalent, f ≈ 0.75 × the long side).
    let f2 = NaN;
    if (Math.abs(n2[2]) > 1e-4 && Math.abs(n3[2]) > 1e-4) {
      const m = -(n2[0] * n3[0] + n2[1] * n3[1]) / (n2[2] * n3[2]);
      if (m > 0 && Math.sqrt(m) > 0.3 * longSide && Math.sqrt(m) < 6 * longSide) { f2 = m; f = Math.sqrt(m); }
    }
    if (!(f2 > 0)) f2 = (0.75 * longSide) ** 2;
    const r = Math.sqrt((n2[0] ** 2 + n2[1] ** 2 + f2 * n2[2] ** 2) / (n3[0] ** 2 + n3[1] ** 2 + f2 * n3[2] ** 2));
    if (Number.isFinite(r) && r > 0 && r / simple < 1.6 && simple / r < 1.6) ratio = r;
    else f = null;
  }
  let w, h;
  if (W0 / H0 < ratio) { h = H0; w = H0 * ratio; } else { w = W0; h = W0 / ratio; }
  return { w, h, ratio, f };
}

/** Scales a natural size so its long side is at most maxLong (and at most `upscale` times the natural size). */
export function fitLong(w, h, maxLong, upscale = 1) {
  const long = Math.max(w, h);
  const k = Math.min(maxLong / long, upscale);
  return { w: Math.max(1, Math.round(w * k)), h: Math.max(1, Math.round(h * k)) };
}

/** Shrinks a quad by a fraction of its size in page space, so a hair of desk along the edges is left out. */
export function insetQuad(q, f) {
  const H = homography([[0, 0], [1, 0], [1, 1], [0, 1]], q);
  return [[f, f], [1 - f, f], [1 - f, 1 - f], [f, 1 - f]].map(([u, v]) => applyH(H, u, v));
}

export const fullQuad = (w, h, inset = 0) => [[w * inset, h * inset], [w * (1 - inset), h * inset], [w * (1 - inset), h * (1 - inset)], [w * inset, h * (1 - inset)]];

/* ---------- Image helpers for detection ---------- */

function gauss5(a, w, h) {
  const t = new Float32Array(a.length), o = new Float32Array(a.length);
  for (let y = 0; y < h; y++) {
    const r = y * w;
    for (let x = 0; x < w; x++) {
      const x1 = x > 0 ? x - 1 : 0, x2 = x > 1 ? x - 2 : x1, x3 = x < w - 1 ? x + 1 : x, x4 = x < w - 2 ? x + 2 : x3;
      t[r + x] = (a[r + x2] + 4 * a[r + x1] + 6 * a[r + x] + 4 * a[r + x3] + a[r + x4]) / 16;
    }
  }
  for (let y = 0; y < h; y++) {
    const y1 = y > 0 ? y - 1 : 0, y2 = y > 1 ? y - 2 : y1, y3 = y < h - 1 ? y + 1 : y, y4 = y < h - 2 ? y + 2 : y3;
    for (let x = 0; x < w; x++) {
      o[y * w + x] = (t[y2 * w + x] + 4 * t[y1 * w + x] + 6 * t[y * w + x] + 4 * t[y3 * w + x] + t[y4 * w + x]) / 16;
    }
  }
  return o;
}

function sobel(a, w, h) {
  const gx = new Float32Array(w * h), gy = new Float32Array(w * h), mag = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const tl = a[i - w - 1], t = a[i - w], tr = a[i - w + 1], l = a[i - 1], r = a[i + 1], bl = a[i + w - 1], b = a[i + w], br = a[i + w + 1];
      const X = tr + 2 * r + br - tl - 2 * l - bl, Y = bl + 2 * b + br - tl - 2 * t - tr;
      gx[i] = X; gy[i] = Y; mag[i] = Math.hypot(X, Y);
    }
  }
  return { gx, gy, mag };
}

function percentile(a, p) {
  const step = Math.max(1, Math.floor(a.length / 20000)), s = [];
  for (let i = 0; i < a.length; i += step) s.push(a[i]);
  s.sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))] || 0;
}

function otsu(a) {
  const hist = new Float64Array(256);
  for (let i = 0; i < a.length; i++) hist[clamp(a[i] | 0, 0, 255)]++;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, t = 128;
  for (let i = 0; i < 256; i++) {
    wB += hist[i];
    if (!wB) continue;
    const wF = a.length - wB;
    if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB, mF = (sum - sumB) / wF, v = wB * wF * (mB - mF) ** 2;
    if (v > best) { best = v; t = i; }
  }
  return t;
}

/** Two thresholds splitting the values into three classes (ink, desk, paper on a light desk). */
function otsu3(a) {
  const hist = new Float64Array(256);
  for (let i = 0; i < a.length; i++) hist[clamp(a[i] | 0, 0, 255)]++;
  const P = new Float64Array(257), S = new Float64Array(257);
  for (let i = 0; i < 256; i++) { P[i + 1] = P[i] + hist[i]; S[i + 1] = S[i] + i * hist[i]; }
  const N = P[256], mu = S[256] / N;
  const term = (a0, b0) => { const w = P[b0] - P[a0]; if (!w) return 0; const m = (S[b0] - S[a0]) / w; return w * (m - mu) ** 2; };
  let best = -1, t1 = 85, t2 = 170;
  for (let i = 1; i < 255; i += 1) for (let j = i + 1; j < 256; j += 1) {
    const v = term(0, i) + term(i, j) + term(j, 256);
    if (v > best) { best = v; t1 = i; t2 = j; }
  }
  return [t1, t2];
}

function morph(m, w, h, grow) {
  const t = new Uint8Array(m.length), o = new Uint8Array(m.length);
  for (let y = 0; y < h; y++) {
    const r = y * w;
    for (let x = 0; x < w; x++) {
      const a = m[r + (x > 0 ? x - 1 : x)], b = m[r + x], c = m[r + (x < w - 1 ? x + 1 : x)];
      t[r + x] = grow ? (a | b | c) : (a & b & c);
    }
  }
  for (let y = 0; y < h; y++) {
    const u = (y > 0 ? y - 1 : y) * w, d = (y < h - 1 ? y + 1 : y) * w, r = y * w;
    for (let x = 0; x < w; x++) o[r + x] = grow ? (t[u + x] | t[r + x] | t[d + x]) : (t[u + x] & t[r + x] & t[d + x]);
  }
  return o;
}

/** Connected regions of a mask, largest first, with their boundary pixels. */
function regions(mask, w, h, minArea, max) {
  const n = w * h, label = new Uint8Array(n), stack = new Int32Array(n), out = [];
  for (let s = 0; s < n; s++) {
    if (!mask[s] || label[s]) continue;
    let sp = 0, area = 0;
    const pts = [];
    stack[sp++] = s; label[s] = 1;
    while (sp) {
      const i = stack[--sp], x = i % w, y = (i - x) / w;
      area++;
      let edge = false;
      if (x > 0) { const j = i - 1; if (mask[j]) { if (!label[j]) { label[j] = 1; stack[sp++] = j; } } else edge = true; } else edge = true;
      if (x < w - 1) { const j = i + 1; if (mask[j]) { if (!label[j]) { label[j] = 1; stack[sp++] = j; } } else edge = true; } else edge = true;
      if (y > 0) { const j = i - w; if (mask[j]) { if (!label[j]) { label[j] = 1; stack[sp++] = j; } } else edge = true; } else edge = true;
      if (y < h - 1) { const j = i + w; if (mask[j]) { if (!label[j]) { label[j] = 1; stack[sp++] = j; } } else edge = true; } else edge = true;
      if (edge) pts.push(x + 0.5, y + 0.5);
    }
    if (area >= minArea) out.push({ area, pts });
  }
  return out.sort((a, b) => b.area - a.area).slice(0, max);
}

/** Convex hull (monotone chain) of a flat [x0, y0, x1, y1, …] list. */
export function convexHull(flat) {
  const p = [];
  for (let i = 0; i < flat.length; i += 2) p.push([flat[i], flat[i + 1]]);
  p.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cr = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = [], up = [];
  for (const q of p) { while (lo.length >= 2 && cr(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (up.length >= 2 && cr(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop(); up.push(q); }
  lo.pop(); up.pop();
  return lo.concat(up);
}

/** Drops the corners of a convex polygon that cut off the least area until `max` are left. */
function reduce(hull, max) {
  const p = hull.slice();
  while (p.length > max) {
    let k = 0, best = Infinity;
    for (let i = 0; i < p.length; i++) {
      const a = p[(i + p.length - 1) % p.length], b = p[i], c = p[(i + 1) % p.length];
      const ar = Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
      if (ar < best) { best = ar; k = i; }
    }
    p.splice(k, 1);
  }
  return p;
}

const clampQuad = (q, w, h) => q.map(p => [clamp(p[0], 0, w), clamp(p[1], 0, h)]);

/** Largest-area quadrilateral with corners on a convex polygon (reduced to 16 corners first). */
export function maxQuad(hull) {
  const p = reduce(hull, 16);
  if (p.length < 4) return null;
  let best = -1, q = null;
  const n = p.length;
  for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) for (let c = b + 1; c < n; c++) for (let d = c + 1; d < n; d++) {
    const ar = quadArea([p[a], p[b], p[c], p[d]]);
    if (ar > best) { best = ar; q = [p[a], p[b], p[c], p[d]]; }
  }
  return q;
}

const inImage = (G, x, y) => x >= 1 && y >= 1 && x < G.w - 1 && y < G.h - 1;

/** Strength of the edge across a segment: mean normalised gradient and the share of samples on an edge. */
/**
 * The four longest sides of the simplified outline, extended until they meet. Recovers corners that are
 * folded, covered by a finger or outside the photo (those are pulled back onto the photo's border).
 * Sides running along the photo's border are skipped.
 */
function quadFromSides(hull, w, h) {
  const p = reduce(hull, 8), m = 2;
  if (p.length < 4) return null;
  const onFrame = (a, b) => (a[0] < m && b[0] < m) || (a[1] < m && b[1] < m) || (a[0] > w - m && b[0] > w - m) || (a[1] > h - m && b[1] > h - m);
  const sides = p.map((a, i) => ({ a, b: p[(i + 1) % p.length], i })).filter(e => !onFrame(e.a, e.b));
  if (sides.length < 4) return null;
  const top = sides.sort((x, y) => dist(y.a, y.b) - dist(x.a, x.b)).slice(0, 4).sort((x, y) => x.i - y.i);
  const lines = top.map(({ a, b }) => { const l = dist(a, b); return { x: a[0], y: a[1], nx: -(b[1] - a[1]) / l, ny: (b[0] - a[0]) / l }; });
  const q = [];
  for (let i = 0; i < 4; i++) {
    const pt = intersect(lines[i], lines[(i + 1) % 4]);
    if (!pt || pt[0] < -0.5 * w || pt[1] < -0.5 * h || pt[0] > 1.5 * w || pt[1] > 1.5 * h) return null;
    q.push(pt);
  }
  return isConvex(q) ? clampQuad(q, w, h) : null;
}

function sideEvidence(G, a, b) {
  const len = dist(a, b);
  if (len < 4) return 0;
  const nx = -(b[1] - a[1]) / len, ny = (b[0] - a[0]) / len;
  const N = 40;
  let sum = 0, hits = 0, count = 0;
  for (let k = 0; k < N; k++) {
    const t = 0.05 + 0.9 * (k + 0.5) / N;
    const px = a[0] + (b[0] - a[0]) * t, py = a[1] + (b[1] - a[1]) * t;
    count++;
    // Along the photo's border there is no edge to see: half credit (a page running off the photo).
    if (px < 2.5 || py < 2.5 || px > G.w - 2.5 || py > G.h - 2.5) { sum += 0.5; hits += 0.5; continue; }
    let g = 0;
    for (let s = -1.5; s <= 1.5; s += 1) {
      const x = Math.round(px + nx * s), y = Math.round(py + ny * s);
      if (!inImage(G, x, y)) continue;
      const i = y * G.w + x;
      g = Math.max(g, Math.abs(G.gx[i] * nx + G.gy[i] * ny));
    }
    const v = Math.min(1, g / G.ref);
    sum += v; if (v > 0.22) hits++;
  }
  return count ? 0.5 * sum / count + 0.5 * hits / count : 0;
}

function scoreQuad(G, q) {
  if (!q || !isConvex(q)) return 0;
  const ang = quadAngles(q);
  if (ang.some(a => a < 35 || a > 145)) return 0;
  const af = quadArea(q) / (G.w * G.h);
  if (af < 0.06) return 0;
  const s = [0, 1, 2, 3].map(i => sideEvidence(G, q[i], q[(i + 1) % 4]));
  const mean = (s[0] + s[1] + s[2] + s[3]) / 4, min = Math.min(...s);
  let score = mean * (0.5 + 0.5 * min / Math.max(mean, 1e-6));
  score *= 0.8 + 0.2 * Math.sqrt(af);
  // A quad hugging the whole frame is usually the frame itself, not a page.
  const m = 0.012 * Math.max(G.w, G.h);
  const onFrame = q.filter(p => p[0] < m || p[1] < m || p[0] > G.w - m || p[1] > G.h - m).length;
  if (onFrame === 4) score *= 0.5;
  return score;
}

/** Moves each side onto the strongest nearby edge (least-squares line fit) and intersects the sides. */
function refineQuad(G, q) {
  const R = Math.max(3, Math.round(0.03 * Math.min(G.w, G.h)));
  const lines = [];
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4], len = dist(a, b);
    const dx = (b[0] - a[0]) / len, dy = (b[1] - a[1]) / len, nx = -dy, ny = dx;
    let pts = [];
    const N = Math.max(12, Math.min(60, Math.round(len / 3)));
    for (let k = 0; k < N; k++) {
      const t = 0.08 + 0.84 * k / (N - 1);
      const px = a[0] + (b[0] - a[0]) * t, py = a[1] + (b[1] - a[1]) * t;
      let best = 0, bs = 0;
      const vals = [];
      for (let s = -R; s <= R; s++) {
        const x = Math.round(px + nx * s), y = Math.round(py + ny * s);
        let g = 0;
        if (inImage(G, x, y)) { const j = y * G.w + x; g = Math.abs(G.gx[j] * nx + G.gy[j] * ny); }
        vals.push(g);
        if (g > best) { best = g; bs = s; }
      }
      if (best < 0.18 * G.ref) continue;
      // Sub-pixel peak from a parabola through the best sample and its neighbours.
      const k0 = bs + R, gm = vals[k0 - 1] ?? best, gp = vals[k0 + 1] ?? best, den = gm - 2 * best + gp;
      const off = den < 0 ? clamp(0.5 * (gm - gp) / den, -0.5, 0.5) : 0;
      pts.push([px + nx * (bs + off), py + ny * (bs + off)]);
    }
    let line = null;
    for (let pass = 0; pass < 2 && pts.length >= 6; pass++) {
      line = fitLine(pts);
      const tol = Math.max(1.2, 0.004 * (G.w + G.h));
      const kept = pts.filter(p => Math.abs((p[0] - line.x) * line.nx + (p[1] - line.y) * line.ny) <= tol);
      if (kept.length < 6) break;
      pts = kept;
    }
    if (pts.length >= 6) line = fitLine(pts);
    else line = { x: a[0], y: a[1], nx, ny };
    lines.push(line);
  }
  const out = [];
  for (let i = 0; i < 4; i++) {
    const p = intersect(lines[(i + 3) % 4], lines[i]);
    if (!p) return q;
    out.push(p);
  }
  const diag = Math.hypot(G.w, G.h);
  if (!isConvex(out) || out.some((p, i) => dist(p, q[i]) > 0.08 * diag)) return q;
  return clampQuad(out, G.w, G.h);
}

function fitLine(pts) {
  let mx = 0, my = 0;
  for (const p of pts) { mx += p[0]; my += p[1]; }
  mx /= pts.length; my /= pts.length;
  let sxx = 0, syy = 0, sxy = 0;
  for (const p of pts) { const dx = p[0] - mx, dy = p[1] - my; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; }
  const th = 0.5 * Math.atan2(2 * sxy, sxx - syy); // direction of the line
  return { x: mx, y: my, nx: -Math.sin(th), ny: Math.cos(th) };
}

function intersect(l1, l2) {
  // Lines given by a point and a normal: n·p = n·p0.
  const c1 = l1.nx * l1.x + l1.ny * l1.y, c2 = l2.nx * l2.x + l2.ny * l2.y;
  const det = l1.nx * l2.ny - l1.ny * l2.nx;
  if (Math.abs(det) < 1e-6) return null;
  return [(c1 * l2.ny - l1.ny * c2) / det, (l1.nx * c2 - c1 * l2.nx) / det];
}

/**
 * Finds the page in a small photo (longest side about DETECT_SIZE).
 * Candidates come from bright, low-saturation regions (paper on a desk) at a few thresholds and from
 * regions closed off by strong edges (paper on a light desk). Each is scored by how much edge lies
 * along its four sides, and the best one is snapped onto those edges.
 * Returns { quad, score, found } with the quad in the image's pixel coordinates.
 */
export function detectQuad(img) {
  const { data, width: w, height: h } = img;
  const n = w * h;
  const lum = new Float32Array(n), paper = new Float32Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const r = data[j], g = data[j + 1], b = data[j + 2];
    const l = 0.299 * r + 0.587 * g + 0.114 * b;
    lum[i] = l;
    paper[i] = l - 0.8 * (Math.max(r, g, b) - Math.min(r, g, b));
  }
  const L = gauss5(gauss5(lum, w, h), w, h), P = gauss5(gauss5(paper, w, h), w, h);
  const { gx, gy, mag } = sobel(L, w, h);
  // Edge strength is measured on a fixed scale: a step of about 30 grey levels counts as a full edge.
  const G = { gx, gy, w, h, ref: 64 };
  const minArea = 0.06 * n;
  const cands = [];
  const addFrom = mask => {
    for (const r of regions(mask, w, h, minArea, 2)) {
      const hull = convexHull(r.pts);
      if (hull.length < 4) continue;
      const q = maxQuad(hull);
      if (q) cands.push(orderQuad(q));
      const q2 = quadFromSides(hull, w, h);
      if (q2) cands.push(orderQuad(q2));
    }
  };
  for (const f of [P, L]) {
    const t = otsu(f), [t1, t2] = otsu3(f);
    const ts = [t, t - 14, t + 14, t1, t2].filter((v, i, all) => all.findIndex(u => Math.abs(u - v) < 4) === i);
    for (const th of ts) {
      let m = new Uint8Array(n);
      for (let i = 0; i < n; i++) m[i] = f[i] > th ? 1 : 0;
      m = morph(morph(m, w, h, false), w, h, false);
      m = morph(morph(m, w, h, true), w, h, true);
      addFrom(m);
    }
  }
  // Regions enclosed by edges, for pages on light desks where brightness alone can't tell them apart.
  for (const et of [22, 40]) {
    let e = new Uint8Array(n);
    for (let i = 0; i < n; i++) e[i] = mag[i] > et ? 1 : 0;
    e = morph(e, w, h, true);
    const outside = new Uint8Array(n), stack = new Int32Array(n);
    let sp = 0;
    const seed = i => { if (!e[i] && !outside[i]) { outside[i] = 1; stack[sp++] = i; } };
    for (let x = 0; x < w; x++) { seed(x); seed((h - 1) * w + x); }
    for (let y = 0; y < h; y++) { seed(y * w); seed(y * w + w - 1); }
    while (sp) {
      const i = stack[--sp], x = i % w;
      if (x > 0) seed(i - 1);
      if (x < w - 1) seed(i + 1);
      if (i >= w) seed(i - w);
      if (i < n - w) seed(i + w);
    }
    const inside = new Uint8Array(n);
    for (let i = 0; i < n; i++) inside[i] = !e[i] && !outside[i] ? 1 : 0;
    addFrom(morph(inside, w, h, true));
  }

  let best = null, bestScore = 0;
  for (const c of cands) {
    const s0 = scoreQuad(G, c);
    if (s0 <= 0) continue;
    const r = orderQuad(refineQuad(G, c));
    const s1 = scoreQuad(G, r);
    // The refined quad sits on fitted edge lines, so keep it unless it clearly lost the edges.
    const [q, s] = s1 >= 0.9 * s0 ? [r, Math.max(s1, s0)] : [c, s0];
    if (s > bestScore) { bestScore = s; best = q; }
  }
  const found = !!best && bestScore >= 0.42;
  return { quad: found ? best : fullQuad(w, h, 0.06), score: bestScore, found };
}

/* ---------- Perspective warp ---------- */

/**
 * Flattens the quad of `src` into an outW × outH image with bilinear sampling.
 * The quad is in continuous pixel coordinates (0…width, 0…height).
 */
export function warp(src, quad, outW, outH) {
  const H = homography([[0, 0], [outW, 0], [outW, outH], [0, outH]], quad);
  const out = new Uint8ClampedArray(outW * outH * 4);
  const sd = src.data, sw = src.width, sh = src.height;
  for (let y = 0; y < outH; y++) {
    const yy = y + 0.5;
    let X = H[0] * 0.5 + H[1] * yy + H[2], Y = H[3] * 0.5 + H[4] * yy + H[5], W = H[6] * 0.5 + H[7] * yy + H[8];
    let o = y * outW * 4;
    for (let x = 0; x < outW; x++, o += 4) {
      let sx = X / W - 0.5, sy = Y / W - 0.5;
      X += H[0]; Y += H[3]; W += H[6];
      if (sx < 0) sx = 0; else if (sx > sw - 1) sx = sw - 1;
      if (sy < 0) sy = 0; else if (sy > sh - 1) sy = sh - 1;
      const x0 = sx | 0, y0 = sy | 0, fx = sx - x0, fy = sy - y0;
      const x1 = x0 < sw - 1 ? x0 + 1 : x0, y1 = y0 < sh - 1 ? y0 + 1 : y0;
      const i00 = (y0 * sw + x0) * 4, i10 = (y0 * sw + x1) * 4, i01 = (y1 * sw + x0) * 4, i11 = (y1 * sw + x1) * 4;
      const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
      out[o] = sd[i00] * w00 + sd[i10] * w10 + sd[i01] * w01 + sd[i11] * w11;
      out[o + 1] = sd[i00 + 1] * w00 + sd[i10 + 1] * w10 + sd[i01 + 1] * w01 + sd[i11 + 1] * w11;
      out[o + 2] = sd[i00 + 2] * w00 + sd[i10 + 2] * w10 + sd[i01 + 2] * w01 + sd[i11 + 2] * w11;
      out[o + 3] = 255;
    }
  }
  return { data: out, width: outW, height: outH };
}

/* ---------- Filters (in place) ---------- */

/**
 * Evens out the light: estimates the paper colour across the page (a high percentile per cell, spread
 * and smoothed), divides it out per channel so the paper turns white and shadows and colour casts fade,
 * then deepens the ink a little.
 */
export function cleanPage(img) {
  const { data, width: w, height: h } = img;
  const cell = Math.max(8, Math.round(Math.min(w, h) / 20));
  const gw = Math.ceil(w / cell), gh = Math.ceil(h / cell), cells = gw * gh;
  const BINS = 32, hist = new Uint32Array(cells * 3 * BINS), cnt = new Uint32Array(cells);
  const cx = new Int32Array(w);
  for (let x = 0; x < w; x++) cx[x] = (x / cell) | 0;
  for (let y = 0; y < h; y++) {
    const row = ((y / cell) | 0) * gw;
    for (let x = 0, o = y * w * 4; x < w; x++, o += 4) {
      const c = row + cx[x], base = c * 3 * BINS;
      cnt[c]++;
      hist[base + (data[o] >> 3)]++;
      hist[base + BINS + (data[o + 1] >> 3)]++;
      hist[base + 2 * BINS + (data[o + 2] >> 3)]++;
    }
  }
  const bg = [new Float32Array(cells), new Float32Array(cells), new Float32Array(cells)];
  const globalMax = [0, 0, 0];
  for (let c = 0; c < cells; c++) {
    for (let ch = 0; ch < 3; ch++) {
      const base = (c * 3 + ch) * BINS, target = cnt[c] * 0.9;
      let acc = 0, b = 0;
      for (; b < BINS - 1; b++) { acc += hist[base + b]; if (acc >= target) break; }
      bg[ch][c] = (b + 0.5) * 8;
      if (bg[ch][c] > globalMax[ch]) globalMax[ch] = bg[ch][c];
    }
  }
  for (let ch = 0; ch < 3; ch++) {
    let g = bg[ch];
    // Spread the brightest nearby paper over dark content (photos, headings), then smooth.
    const m = new Float32Array(cells);
    for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
      let v = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx >= 0 && yy >= 0 && xx < gw && yy < gh) v = Math.max(v, g[yy * gw + xx]);
      }
      m[y * gw + x] = v;
    }
    g = m;
    for (let pass = 0; pass < 2; pass++) {
      const s = new Float32Array(cells);
      for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
        let v = 0, k = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx >= 0 && yy >= 0 && xx < gw && yy < gh) { v += g[yy * gw + xx]; k++; }
        }
        s[y * gw + x] = v / k;
      }
      g = s;
    }
    const floor = Math.max(24, 0.35 * globalMax[ch]);
    for (let c = 0; c < cells; c++) g[c] = Math.max(floor, g[c]);
    bg[ch] = g;
  }
  // Tone curve applied after dividing by the paper colour (value in 0…255 → 0…255).
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) {
    const t = clamp((v / 255 - 0.06) / (0.93 - 0.06), 0, 1);
    lut[v] = Math.round(255 * Math.pow(t, 1.35));
  }
  const fx = new Float32Array(w), x0s = new Int32Array(w), x1s = new Int32Array(w);
  for (let x = 0; x < w; x++) {
    const g = clamp((x + 0.5) / cell - 0.5, 0, gw - 1), x0 = Math.floor(g);
    x0s[x] = x0; x1s[x] = Math.min(gw - 1, x0 + 1); fx[x] = g - x0;
  }
  const rowBg = [new Float32Array(gw), new Float32Array(gw), new Float32Array(gw)];
  for (let y = 0; y < h; y++) {
    const g = clamp((y + 0.5) / cell - 0.5, 0, gh - 1), y0 = Math.floor(g), y1 = Math.min(gh - 1, y0 + 1), fy = g - y0;
    for (let ch = 0; ch < 3; ch++) for (let x = 0; x < gw; x++) rowBg[ch][x] = bg[ch][y0 * gw + x] * (1 - fy) + bg[ch][y1 * gw + x] * fy;
    for (let x = 0, o = y * w * 4; x < w; x++, o += 4) {
      const a = x0s[x], b = x1s[x], f = fx[x];
      for (let ch = 0; ch < 3; ch++) {
        const bgv = rowBg[ch][a] * (1 - f) + rowBg[ch][b] * f;
        const v = data[o + ch] * 255 / bgv;
        data[o + ch] = lut[v > 255 ? 255 : v | 0];
      }
    }
  }
  return img;
}

export function toGray(img) {
  const d = img.data;
  for (let o = 0; o < d.length; o += 4) {
    const l = Math.round(0.299 * d[o] + 0.587 * d[o + 1] + 0.114 * d[o + 2]);
    d[o] = d[o + 1] = d[o + 2] = l;
  }
  return img;
}

/**
 * Black and white for text: each pixel is compared with the mean of its neighbourhood (Bradley's
 * adaptive threshold, summed-area table), so uneven light doesn't blacken whole areas.
 * weight 0…100: higher keeps more ink (bolder text). Expects a cleaned page.
 */
export function binarize(img, weight = 50) {
  const { data, width: w, height: h } = img;
  const n = w * h, lum = new Float32Array(n);
  for (let i = 0, o = 0; i < n; i++, o += 4) lum[i] = 0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2];
  const W = w + 1, sat = new Float64Array(W * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) { row += lum[y * w + x]; sat[(y + 1) * W + x + 1] = sat[y * W + x + 1] + row; }
  }
  const r = Math.max(4, Math.round(Math.min(w, h) / 20));
  const t = 0.3 - clamp(weight, 0, 100) / 100 * 0.24; // 0.30 (thin) … 0.06 (bold)
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
      const area = (x1 - x0) * (y1 - y0);
      const sum = sat[y1 * W + x1] - sat[y0 * W + x1] - sat[y1 * W + x0] + sat[y0 * W + x0];
      const v = lum[y * w + x];
      const black = v * area < sum * (1 - t) || v < 60;
      const o = (y * w + x) * 4;
      data[o] = data[o + 1] = data[o + 2] = black ? 0 : 255;
    }
  }
  return img;
}

/** Applies a filter (one of FILTERS) in place. */
export function applyFilter(img, filter, weight) {
  if (filter === 'clean') cleanPage(img);
  else if (filter === 'gray') toGray(cleanPage(img));
  else if (filter === 'bw') binarize(cleanPage(img), weight);
  return img;
}

/** Packs a black-and-white image into 1-bit rows (1 = white), as a PDF DeviceGray image expects. */
export function packBits(img) {
  const { data, width: w, height: h } = img;
  const stride = (w + 7) >> 3, out = new Uint8Array(stride * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0, o = y * w * 4; x < w; x++, o += 4) if (data[o] >= 128) out[y * stride + (x >> 3)] |= 0x80 >> (x & 7);
  }
  return out;
}

/* ---------- PDF ---------- */

/** Width, height and colour components of a JPEG, read from its SOF marker. */
export function jpegInfo(b) {
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m === 0xff) { i++; continue; }
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { i += 2; continue; }
    if ((m >= 0xc0 && m <= 0xcf) && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      return { height: (b[i + 5] << 8) | b[i + 6], width: (b[i + 7] << 8) | b[i + 8], comps: b[i + 9] };
    }
    i += 2 + ((b[i + 2] << 8) | b[i + 3]);
  }
  return null;
}

/** Where an image goes on the paper: page turned to match the image, filled when the shapes are
    within 6% of each other, otherwise fitted and centred. Points (1/72 inch). */
export function placeOnPage(iw, ih, paper) {
  const P = PAPER[paper] || PAPER.a4;
  const land = iw > ih;
  const pw = land ? P.h : P.w, ph = land ? P.w : P.h;
  const ir = iw / ih, pr = pw / ph;
  if (Math.abs(ir / pr - 1) <= 0.06) return { pw, ph, x: 0, y: 0, w: pw, h: ph };
  let w, h;
  if (ir > pr) { w = pw; h = pw / ir; } else { h = ph; w = ph * ir; }
  return { pw, ph, x: (pw - w) / 2, y: (ph - h) / 2, w, h };
}

const latin1 = s => { const a = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i) & 0xff; return a; };
const num = v => (Math.round(v * 100) / 100).toString();

/** A PDF text string: plain ASCII as a literal, anything else as UTF-16BE hex. */
export function pdfString(s) {
  s = String(s ?? '');
  if (/^[\x20-\x7e]*$/.test(s)) return '(' + s.replace(/[\\()]/g, c => '\\' + c) + ')';
  let hex = 'FEFF';
  for (let i = 0; i < s.length; i++) hex += s.charCodeAt(i).toString(16).padStart(4, '0').toUpperCase();
  return '<' + hex + '>';
}

export function pdfDate(d) {
  const p = (v, n = 2) => String(v).padStart(n, '0');
  return `D:${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

/**
 * Builds a PDF with one image per page.
 * images: [{ kind: 'jpeg', bytes, width, height, comps } | { kind: 'bits', bytes, width, height, flate }]
 * ('bits' is 1-bit black and white, FlateDecode-compressed when flate is true).
 */
export function buildPdf(images, { paper = 'a4', title = '', date = new Date() } = {}) {
  const chunks = [], offsets = [];
  let size = 0;
  const put = d => { const b = typeof d === 'string' ? latin1(d) : d; chunks.push(b); size += b.length; };
  const obj = (id, body) => { offsets[id] = size; put(`${id} 0 obj\n${body}\nendobj\n`); };
  const stream = (id, dict, bytes) => {
    offsets[id] = size;
    put(`${id} 0 obj\n<< ${dict} /Length ${bytes.length} >>\nstream\n`);
    put(bytes);
    put('\nendstream\nendobj\n');
  };
  put('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n');
  const kids = images.map((_, i) => `${4 + i * 3} 0 R`).join(' ');
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, `<< /Type /Pages /Kids [${kids}] /Count ${images.length} >>`);
  obj(3, `<< /Title ${pdfString(title)} /Producer (Doc Scanner) /Creator (Doc Scanner) /CreationDate (${pdfDate(date)}) >>`);
  images.forEach((im, i) => {
    const id = 4 + i * 3;
    const at = placeOnPage(im.width, im.height, paper);
    const content = `q ${num(at.w)} 0 0 ${num(at.h)} ${num(at.x)} ${num(at.y)} cm /Im0 Do Q`;
    obj(id, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(at.pw)} ${num(at.ph)}] /Resources << /XObject << /Im0 ${id + 2} 0 R >> /ProcSet [/PDF /ImageB /ImageC] >> /Contents ${id + 1} 0 R >>`);
    stream(id + 1, '', latin1(content));
    let dict;
    if (im.kind === 'jpeg') {
      const cs = im.comps === 1 ? '/DeviceGray' : im.comps === 4 ? '/DeviceCMYK' : '/DeviceRGB';
      dict = `/Type /XObject /Subtype /Image /Width ${im.width} /Height ${im.height} /ColorSpace ${cs} /BitsPerComponent 8 /Filter /DCTDecode`;
    } else {
      dict = `/Type /XObject /Subtype /Image /Width ${im.width} /Height ${im.height} /ColorSpace /DeviceGray /BitsPerComponent 1${im.flate ? ' /Filter /FlateDecode' : ''}`;
    }
    stream(id + 2, dict, im.bytes);
  });
  const count = 4 + images.length * 3;
  const xref = size;
  let x = `xref\n0 ${count}\n0000000000 65535 f\r\n`;
  for (let i = 1; i < count; i++) x += String(offsets[i]).padStart(10, '0') + ' 00000 n\r\n';
  put(x + `trailer\n<< /Size ${count} /Root 1 0 R /Info 3 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  const out = new Uint8Array(size);
  let p = 0;
  for (const c of chunks) { out.set(c, p); p += c.length; }
  return out;
}

/* ---------- Names, sizes, order ---------- */

export function defaultName(d = new Date()) {
  const p = v => String(v).padStart(2, '0');
  return `Scan ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}`;
}

/** A safe file name with the given extension. */
export function fileName(name, ext) {
  let s = String(name ?? '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(new RegExp(`\\.${ext}$`, 'i'), '').replace(/^\.+/, '').slice(0, 80).trim();
  return (s || 'Scan') + '.' + ext;
}

const nf1 = new Intl.NumberFormat('pt-PT', { maximumFractionDigits: 1 });
export function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${nf1.format(n / 1024 / 1024)} MB`;
}

export function moveItem(arr, from, to) {
  const a = arr.slice();
  if (from < 0 || from >= a.length) return a;
  to = clamp(to, 0, a.length - 1);
  const [x] = a.splice(from, 1);
  a.splice(to, 0, x);
  return a;
}
