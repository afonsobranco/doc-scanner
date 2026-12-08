// Run: node test/core.test.mjs
import assert from 'node:assert/strict';
import * as C from '../core.js';

let passed = 0;
const t = (name, fn) => { try { fn(); passed++; } catch (e) { console.error('FAIL', name, '\n ', e.message); process.exitCode = 1; } };
const close = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} ${a} vs ${b} (tol ${tol})`);
const maxCornerErr = (q, truth) => Math.max(...q.map((p, i) => Math.hypot(p[0] - truth[i][0], p[1] - truth[i][1])));

/* Seeded random numbers so the synthetic photos are the same on every run. */
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

function inQuad(q, x, y) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4];
    const c = (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
    if (c === 0) continue;
    if (!sign) sign = Math.sign(c); else if (Math.sign(c) !== sign) return false;
  }
  return true;
}

/** A fake photo: textured background, a lit page (with lines of "text") at the given quad. */
function photo(w, h, quad, { bg = [120, 86, 58], page = [236, 234, 226], noise = 14, seed = 1, shade = 0.18 } = {}) {
  const r = rng(seed), d = new Uint8ClampedArray(w * h * 4);
  const H = C.homography(quad, [[0, 0], [1, 0], [1, 1], [0, 1]]);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let cover = 0, ink = 0;
    for (const [ox, oy] of [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]) {
      const px = x + ox, py = y + oy;
      if (inQuad(quad, px, py)) {
        cover++;
        const [u, v] = C.applyH(H, px, py);
        // text lines between 12% and 88% of the page
        if (u > 0.12 && u < 0.88 && v > 0.12 && v < 0.88 && (v * 40) % 1 < 0.35 && ((u * 13) % 1 < 0.8)) ink++;
      }
    }
    const light = 1 - shade * (x / w); // light falls off to the right
    const o = (y * w + x) * 4;
    for (let c = 0; c < 3; c++) {
      const back = bg[c] + (r() - 0.5) * 2 * noise + 10 * Math.sin(y / 7 + c);
      const pg = (ink ? 40 : page[c]) * light;
      d[o + c] = (back * (4 - cover) + (pg * (cover - ink) + 40 * light * ink)) / 4;
    }
    d[o + 3] = 255;
  }
  return { data: d, width: w, height: h };
}

/* Geometry */
t('orderQuad: any order → TL, TR, BR, BL', () => {
  const q = [[300, 20], [40, 260], [20, 30], [320, 280]];
  assert.deepEqual(C.orderQuad(q), [[20, 30], [300, 20], [320, 280], [40, 260]]);
  assert.deepEqual(C.orderQuad([[1, 1], [0, 1], [0, 0], [1, 0]]), [[0, 0], [1, 0], [1, 1], [0, 1]]);
});
t('quadArea, isConvex, angles', () => {
  const sq = [[0, 0], [10, 0], [10, 10], [0, 10]];
  assert.equal(C.quadArea(sq), 100);
  assert.ok(C.isConvex(sq));
  assert.ok(!C.isConvex([[0, 0], [10, 0], [2, 2], [0, 10]]));
  assert.ok(!C.isConvex([[0, 0], [10, 10], [10, 0], [0, 10]])); // bow tie
  C.quadAngles(sq).forEach(a => close(a, 90, 1e-9));
});
t('homography maps the corners and keeps straight lines straight', () => {
  const from = [[0, 0], [100, 0], [100, 140], [0, 140]], to = [[12, 30], [210, 8], [240, 300], [5, 260]];
  const H = C.homography(from, to);
  from.forEach((p, i) => { const q = C.applyH(H, ...p); close(q[0], to[i][0], 1e-6); close(q[1], to[i][1], 1e-6); });
  const a = C.applyH(H, 0, 0), m = C.applyH(H, 50, 70), b = C.applyH(H, 100, 140);
  close((m[0] - a[0]) * (b[1] - a[1]) - (m[1] - a[1]) * (b[0] - a[0]), 0, 1e-6, 'collinear');
});
t('insetQuad shrinks towards the middle in page space', () => {
  const q = C.insetQuad([[0, 0], [100, 0], [100, 200], [0, 200]], 0.1);
  assert.deepEqual(q.map(p => p.map(v => Math.round(v * 1e6) / 1e6)), [[10, 20], [90, 20], [90, 180], [10, 180]]);
});
t('rotateQuad turns the output clockwise', () => {
  const q = ['TL', 'TR', 'BR', 'BL'];
  assert.deepEqual(C.rotateQuad(q, 0), q);
  assert.deepEqual(C.rotateQuad(q, 90), ['BL', 'TL', 'TR', 'BR']);
  assert.deepEqual(C.rotateQuad(q, 180), ['BR', 'BL', 'TL', 'TR']);
  assert.deepEqual(C.rotateQuad(q, 270), ['TR', 'BR', 'BL', 'TL']);
  assert.deepEqual(C.rotateQuad(q, -90), C.rotateQuad(q, 270));
});

/* Projects a flat page (in mm) seen by a pinhole camera; returns the image quad. */
function camera(pageW, pageH, { f = 3000, rx = 0, ry = 0, rz = 0, z = 400, imgW = 4000, imgH = 3000 } = {}) {
  const pts = [[-pageW / 2, -pageH / 2], [pageW / 2, -pageH / 2], [pageW / 2, pageH / 2], [-pageW / 2, pageH / 2]];
  const [cx, sx] = [Math.cos(rx), Math.sin(rx)], [cy, sy] = [Math.cos(ry), Math.sin(ry)], [cz, sz] = [Math.cos(rz), Math.sin(rz)];
  return pts.map(([X, Y]) => {
    let x = X * cz - Y * sz, y = X * sz + Y * cz, zz = 0;
    [y, zz] = [y * cx - zz * sx, y * sx + zz * cx];
    [x, zz] = [x * cy + zz * sy, -x * sy + zz * cy];
    zz += z;
    return [f * x / zz + imgW / 2, f * y / zz + imgH / 2];
  });
}
t('pageSize recovers the page shape from a tilted photo', () => {
  for (const [rx, ry, rz] of [[0.5, 0.1, 0.05], [0.35, -0.3, -0.1], [0.6, 0, 0], [0, 0.45, 0.2]]) {
    const q = camera(210, 297, { rx, ry, rz });
    const s = C.pageSize(q, 4000, 3000);
    close(s.ratio, 210 / 297, 0.012, `ratio for ${rx},${ry}`);
    if (s.f) close(s.f, 3000, 150, 'focal length');
  }
  // Square-on photo: simple ratio.
  const s = C.pageSize([[100, 100], [310, 100], [310, 397], [100, 397]], 1000, 800);
  close(s.ratio, 210 / 297, 1e-6);
  close(s.w, 210, 1e-6); close(s.h, 297, 1e-6);
});
t('fitLong limits the long side and upscaling', () => {
  assert.deepEqual(C.fitLong(3000, 2000, 1500), { w: 1500, h: 1000 });
  assert.deepEqual(C.fitLong(1000, 500, 4000), { w: 1000, h: 500 });
  assert.deepEqual(C.fitLong(1000, 500, 4000, 1.5), { w: 1500, h: 750 });
});
t('convexHull and maxQuad', () => {
  const pts = [];
  for (let i = 0; i < 200; i++) { const a = i / 200 * Math.PI * 2; pts.push(50 + 40 * Math.cos(a), 50 + 40 * Math.sin(a)); }
  pts.push(50, 50, 60, 60);
  const hull = C.convexHull(pts);
  assert.ok(hull.length >= 150 && hull.length <= 200);
  const q = C.maxQuad(hull);
  close(C.quadArea(q), 2 * 40 * 40, 60); // a square inscribed in the circle
});

/* Detection on synthetic photos */
t('detectQuad: page on a dark wooden desk', () => {
  const truth = [[92, 38], [372, 61], [351, 330], [70, 301]];
  const r = C.detectQuad(photo(480, 360, truth));
  assert.ok(r.found, 'found');
  assert.ok(maxCornerErr(r.quad, truth) < 2.5, 'corner error ' + maxCornerErr(r.quad, truth).toFixed(2));
});
t('detectQuad: strong perspective, page rotated', () => {
  const truth = C.orderQuad([[160, 30], [420, 120], [300, 340], [40, 220]]);
  const r = C.detectQuad(photo(480, 360, truth, { seed: 7 }));
  assert.ok(r.found);
  assert.ok(maxCornerErr(r.quad, truth) < 2.5, 'corner error ' + maxCornerErr(r.quad, truth).toFixed(2));
});
t('detectQuad: white page on a light grey desk', () => {
  const truth = [[60, 50], [300, 40], [320, 440], [50, 430]];
  const r = C.detectQuad(photo(360, 480, truth, { bg: [196, 196, 192], page: [240, 240, 236], noise: 6, seed: 3 }));
  assert.ok(r.found, 'found, score ' + r.score.toFixed(2));
  assert.ok(maxCornerErr(r.quad, truth) < 3, 'corner error ' + maxCornerErr(r.quad, truth).toFixed(2));
});
t('detectQuad: page on a blue table, strong shading', () => {
  const truth = [[40, 70], [440, 40], [460, 330], [30, 345]];
  const r = C.detectQuad(photo(480, 360, truth, { bg: [40, 70, 150], shade: 0.45, seed: 11 }));
  assert.ok(r.found);
  assert.ok(maxCornerErr(r.quad, truth) < 2.5, 'corner error ' + maxCornerErr(r.quad, truth).toFixed(2));
});
t('detectQuad: page filling most of the frame', () => {
  const truth = [[14, 12], [348, 18], [352, 470], [8, 464]];
  const r = C.detectQuad(photo(360, 480, truth, { seed: 21 }));
  assert.ok(r.found);
  assert.ok(maxCornerErr(r.quad, truth) < 3, 'corner error ' + maxCornerErr(r.quad, truth).toFixed(2));
});
t('detectQuad: one corner outside the photo → nearest point on the frame', () => {
  const truth = [[80, 40], [420, 20], [520, 300], [60, 330]];
  const r = C.detectQuad(photo(480, 360, truth, { seed: 4 }));
  assert.ok(r.found);
  assert.ok(maxCornerErr(r.quad.slice(0, 2).concat(r.quad.slice(3)), [truth[0], truth[1], truth[3]]) < 3);
  assert.ok(r.quad[2][0] >= 470 && r.quad[2][0] <= 480, 'cut corner at the frame edge ' + r.quad[2]);
});
t('detectQuad: no page → not found, default inset quad', () => {
  const w = 320, h = 240, r0 = rng(5), d = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < d.length; i += 4) { const v = 100 + r0() * 40; d[i] = v; d[i + 1] = v * 0.9; d[i + 2] = v * 0.8; d[i + 3] = 255; }
  const r = C.detectQuad({ data: d, width: w, height: h });
  assert.equal(r.found, false, 'score ' + r.score.toFixed(2));
  close(r.quad[0][0], w * 0.06, 1e-9);
});

/* Warp */
t('warp flattens a known quad back to the original pattern', () => {
  // Source: a checkerboard drawn through a homography.
  const sw = 300, sh = 240, quad = [[40, 30], [260, 50], [240, 220], [60, 200]];
  const Hinv = C.homography(quad, [[0, 0], [8, 0], [8, 8], [0, 8]]);
  const d = new Uint8ClampedArray(sw * sh * 4);
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
    const [u, v] = C.applyH(Hinv, x + 0.5, y + 0.5);
    const on = ((Math.floor(u) + Math.floor(v)) & 1) === 0;
    const o = (y * sw + x) * 4; d[o] = d[o + 1] = d[o + 2] = on ? 230 : 20; d[o + 3] = 255;
  }
  const out = C.warp({ data: d, width: sw, height: sh }, quad, 160, 160);
  assert.equal(out.width, 160); assert.equal(out.height, 160);
  let wrong = 0, total = 0;
  for (let cy = 0; cy < 8; cy++) for (let cx = 0; cx < 8; cx++) {
    const x = cx * 20 + 10, y = cy * 20 + 10, v = out.data[(y * 160 + x) * 4];
    total++; if ((v > 128) !== (((cx + cy) & 1) === 0)) wrong++;
  }
  assert.equal(wrong, 0, `${wrong}/${total} squares wrong`);
});

/* Filters */
function flat(w, h, fn) {
  const d = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = (y * w + x) * 4, c = fn(x, y); d[o] = c[0]; d[o + 1] = c[1]; d[o + 2] = c[2]; d[o + 3] = 255; }
  return { data: d, width: w, height: h };
}
t('cleanPage whitens shaded paper and keeps ink dark', () => {
  // Paper lit from the left (230 → 120) with a warm cast, dark ink squares.
  const img = flat(400, 300, (x, y) => {
    const light = 1 - 0.48 * x / 400;
    const ink = (x % 50 < 8) && (y % 40 < 6);
    return ink ? [35 * light, 30 * light, 30 * light] : [235 * light, 222 * light, 200 * light];
  });
  C.cleanPage(img);
  const px = (x, y) => [...img.data.slice((y * 400 + x) * 4, (y * 400 + x) * 4 + 3)];
  for (const [x, y] of [[20, 20], [380, 280], [200, 150]]) px(x, y).forEach(v => assert.ok(v >= 235, `paper at ${x},${y} = ${px(x, y)}`));
  for (const [x, y] of [[2, 2], [352, 282]]) px(x, y).forEach(v => assert.ok(v <= 60, `ink at ${x},${y} = ${px(x, y)}`));
});
t('binarize gives pure black and white and keeps text', () => {
  const img = flat(200, 200, (x, y) => (x > 50 && x < 150 && y % 20 < 4) ? [60, 60, 60] : [215 - x / 4, 215 - x / 4, 215 - x / 4]);
  C.binarize(C.cleanPage(img), 50);
  let black = 0, other = 0;
  for (let i = 0; i < img.data.length; i += 4) { if (img.data[i] === 0) black++; else if (img.data[i] !== 255) other++; }
  assert.equal(other, 0);
  close(black / (200 * 200), 100 * 4 * 10 / (200 * 200), 0.02, 'ink share');
  assert.equal(img.data[(2 * 200 + 100) * 4], 0, 'line pixel black');
  assert.equal(img.data[(10 * 200 + 100) * 4], 255, 'gap pixel white');
  assert.equal(img.data[(10 * 200 + 10) * 4], 255, 'margin white');
});
t('packBits: 1 = white, rows padded to bytes', () => {
  const img = flat(10, 2, (x, y) => (x === 0 || (y === 1 && x === 9)) ? [0, 0, 0] : [255, 255, 255]);
  const b = C.packBits(img);
  assert.deepEqual([...b], [0b01111111, 0b11000000, 0b01111111, 0b10000000]);
});
t('toGray', () => {
  const img = flat(1, 1, () => [255, 0, 0]);
  C.toGray(img);
  assert.deepEqual([...img.data], [76, 76, 76, 255]);
});

/* PDF */
const fakeJpeg = (w, h, comps = 3) => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, h >> 8, h & 255, w >> 8, w & 255, comps, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9]);
t('jpegInfo reads the SOF marker', () => {
  assert.deepEqual(C.jpegInfo(fakeJpeg(1240, 1754)), { width: 1240, height: 1754, comps: 3 });
  assert.equal(C.jpegInfo(new Uint8Array([1, 2, 3])), null);
});
t('placeOnPage: fill, fit and landscape', () => {
  const a4 = C.placeOnPage(2100, 2970, 'a4');
  assert.deepEqual([a4.x, a4.y, a4.w, a4.h], [0, 0, 595.28, 841.89]);
  const receipt = C.placeOnPage(800, 3000, 'a4');
  close(receipt.h, 841.89, 1e-9); close(receipt.x, (595.28 - 841.89 * 800 / 3000) / 2, 1e-9);
  const land = C.placeOnPage(3000, 2000, 'letter');
  assert.equal(land.pw, 792); assert.equal(land.ph, 612);
});
t('pdfString escapes and encodes', () => {
  assert.equal(C.pdfString('Scan (1)\\x'), '(Scan \\(1\\)\\\\x)');
  assert.equal(C.pdfString('Fatura nº1'), '<FEFF0046006100740075007200610020006E00BA0031>');
});
t('buildPdf: valid structure and cross-reference table', () => {
  const jpeg = fakeJpeg(1240, 1754);
  const bits = new Uint8Array([120, 156, 1, 2, 3]);
  const pdf = C.buildPdf([
    { kind: 'jpeg', bytes: jpeg, width: 1240, height: 1754, comps: 3 },
    { kind: 'bits', bytes: bits, width: 1700, height: 2200, flate: true },
  ], { paper: 'letter', title: 'Fatura março', date: new Date(Date.UTC(2026, 11, 8, 14, 32, 5)) });
  const s = Buffer.from(pdf).toString('latin1');
  assert.ok(s.startsWith('%PDF-1.4\n'));
  assert.ok(s.endsWith('%%EOF\n'));
  assert.match(s, /\/Count 2/);
  assert.match(s, /\/CreationDate \(D:20261208143205Z\)/);
  assert.match(s, /\/Filter \/DCTDecode/);
  assert.match(s, /\/BitsPerComponent 1 \/Filter \/FlateDecode/);
  assert.match(s, /\/MediaBox \[0 0 612 792\]/);
  const startxref = +s.match(/startxref\n(\d+)\n%%EOF/)[1];
  assert.ok(s.slice(startxref).startsWith('xref\n0 10\n'));
  const entries = s.slice(startxref).split('\n').slice(3, 12);
  entries.forEach((e, i) => {
    const off = +e.slice(0, 10);
    assert.ok(s.slice(off).startsWith(`${i + 1} 0 obj`), `object ${i + 1} at ${off}`);
    assert.equal(e.length, 19); // 18 chars + \r (the \n was the split)
  });
  // The image bytes are embedded unchanged.
  const at = s.indexOf('stream\n', s.indexOf('/DCTDecode')) + 7;
  assert.deepEqual([...pdf.slice(at, at + jpeg.length)], [...jpeg]);
});

/* Names */
t('defaultName and fileName', () => {
  assert.equal(C.defaultName(new Date(2026, 11, 8, 9, 5)), 'Scan 2026-12-08 09.05');
  assert.equal(C.fileName('Fatura: EDP / março?', 'pdf'), 'Fatura EDP março.pdf');
  assert.equal(C.fileName('  ', 'pdf'), 'Scan.pdf');
  assert.equal(C.fileName('Contract.PDF', 'pdf'), 'Contract.pdf');
  assert.equal(C.fileName('...hidden', 'jpg'), 'hidden.jpg');
});
t('fmtBytes', () => {
  assert.equal(C.fmtBytes(900), '900 B');
  assert.equal(C.fmtBytes(420 * 1024), '420 KB');
  assert.equal(C.fmtBytes(1.25 * 1024 * 1024), '1,3 MB');
});
t('moveItem', () => {
  assert.deepEqual(C.moveItem(['a', 'b', 'c', 'd'], 0, 2), ['b', 'c', 'a', 'd']);
  assert.deepEqual(C.moveItem(['a', 'b', 'c'], 2, 0), ['c', 'a', 'b']);
  assert.deepEqual(C.moveItem(['a', 'b', 'c'], 1, 9), ['a', 'c', 'b']);
});

console.log(`${passed} passed${process.exitCode ? ', some failed' : ''}`);
