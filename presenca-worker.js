// ============================================================
//  Web Worker (OpenCV.js) — reads ONE scanned attendance sheet ("Lista para Assinaturas",
//  the official UFMG list) at a time, in the browser. Port of pipeline/attendance.py.
//
//  The page is rendered at 150 dpi by the caller. Steps:
//    1. blank back? (almost no dark pixels)
//    2. skew (projection profile), upright or upside down (the printed matrículas read
//       better one way), then the skew is refined until the matrícula column is vertical;
//    3. every printed 10-digit matrícula: a score per position and digit (template
//       matching against printed-digit glyphs, below); the caller matches them to the class
//       list, so a row is identified only when every digit agrees;
//    4. per row, ink in the "Assinatura" box (handwriting mask = dark strokes minus the
//       printed rules), measured in the nominal box and in a slightly larger one.
//  Returns numbers and the straightened page image (WebP, for the teacher's review only).
//
//  Message: {cmd:"sheet", w, h, rgba} -> {ok, blank, flip, angle, X0, W, sx, ex, top, med,
//            rows:[{y, h, y0, y1, S:[100], dl, ic, cc, icw, ccw}], image:Blob|null, iw, ih}
//  ic/cc: ink fraction and largest stroke (px) in the nominal box; icw/ccw: the same over the
//  nominal + enlarged box (a box is "empty" only if both are).
// ============================================================
importScripts("lib/opencv/opencv.js");
const ready = new Promise((res) => {
  if (cv.getBuildInformation) res(); else cv.onRuntimeInitialized = res;
});

// Mean glyphs of the printed digits 0-9 (24x32 px each, ink = bright), learned from the
// 2026/2 scans (averages of thousands of printed digits: no personal data).
const TPL_B64 = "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GFVgipq91tzkyl1dra1zZDAQDw8QEREWHGdzoLDM4OHhxldXsrJ3ZzAOCAEBAQUeJpOiz+Dr9O3hxlVVsLB3aDEPCAAAAQQZH32LtsXY5ublzWlpqal8bzYSDAQEAwQKDDg/XWiOqsTq3J6epaWBdj0YFhQTDw0GBxkcLTRaeKPi2ra2o6OIgEkoNEVCNS8IBgQDBwkqQ33V1MrKpaWJgVc/Yo+JdWgVEQIBAgMeM3DOz8/PpqaBd1hKfb26q5stJggEBAUjO3bS0s7OqalzZVBIhNHU1cVWThkTExQ8Wo7e2sXFrq5mVD43cb7L5t2YkVpUVVZ8mbnn3KqqsLBdSTEnXaa77urNyZyWmJm2zNjp142NjY1EMx0UNGJ+xMne3tbV1dXX2cqznkpKeno5KRYMI0RgqrLa3OPj4+LZ0rqUgC4uKioTDgcECA8aNz1kZ3Z3dXRlWkgsJQkJHR0NCgUDBAgPJCpNUGBiX11PRDMbFgQEAgICAgICAgMDAwMCAgICAgICAgICAgICAgICAgICAwMDAwMCAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICBAQDAwICAgICAgICAgICAwMFBwYGBQICBAQDAwICAgICAgICAgICAwMGCAcGBQICExMJBgQCAgICAgICAgMDDxQnNC4lHgUFHh4OCgUDAgICAgICAgMEFx9AWE49MgcHR0ceFQoDAgICAQICAwwPPE5zjn5jUQwMbm4tHQ0EAwEBAQECAxEXYX602cGXfBISj49DMRUEAwEBAQIHCzlEk7DR6MyfghISq6tTPRkEAwEBAQIKD09cttfr+NmoihMTsLBhTSAFAwECBQovOJel2u71+dmlhxIStLRpVSQGBAECBg08R7TD6vj5+dikhhERqalpWCYIBQMKITCRmtvi5+jx9tekhhERp6dpWSYIBQMMJziiq+Pp5+bv9takhhERpqZmVSYKDRYxe4ne3rGplI7E69GlhxERp6dmVScLER89jJne256VhYG96dClhxERq6tmVCoULlZ60tLAtko9Tlep5M2lhxMTqaloVzAcP3KQ3NernzouSlep5c+pjBkZo6NxZEU3a7LD6t6HfDErW26369u+pD4+oKB5blVMg8vW7uOZkFxZhJbL8efUwHFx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";
let TPL = null;                     // [cv.Mat CV_32F 32x24] x 10
function templates() {
  if (TPL) return TPL;
  const raw = Uint8Array.from(atob(TPL_B64), (c) => c.charCodeAt(0));
  TPL = [];
  for (let d = 0; d < 10; d++) {
    const m = new cv.Mat(32, 24, cv.CV_32F), f = m.data32F;
    for (let i = 0; i < 32 * 24; i++) f[i] = raw[d * 768 + i];
    TPL.push(m);
  }
  return TPL;
}

const ROW_DL = 0.65;                // mean best-digit score of a real printed matrícula (header words are lower)
const SIG_FROM = 8.55, SIG_TO = 11.55;   // "Assinatura" box, in matrícula-string widths from the column's left edge
const CORE = 0.9 * 1.48;            // ink band around the row centre, in digit heights (= ±0.9 OCR box heights)
const WIDE_Y = 0.065, WIDE_X = 0.13;     // enlarged box (in string widths): a stroke just outside the box is not "empty"

function grayFrom(w, h, buf) {
  const rgba = new cv.Mat(h, w, cv.CV_8UC4);
  rgba.data.set(new Uint8Array(buf));
  const g = new cv.Mat();
  cv.cvtColor(rgba, g, cv.COLOR_RGBA2GRAY);
  rgba.delete();
  return g;
}
function otsuInv(g) {
  const b = new cv.Mat();
  cv.threshold(g, b, 0, 255, cv.THRESH_BINARY_INV + cv.THRESH_OTSU);
  return b;
}
function rot(m, a, border) {
  const M = cv.getRotationMatrix2D(new cv.Point(m.cols / 2, m.rows / 2), a, 1), o = new cv.Mat();
  cv.warpAffine(m, o, M, new cv.Size(m.cols, m.rows), cv.INTER_LINEAR, cv.BORDER_CONSTANT,
                new cv.Scalar(border, border, border, 255));
  M.delete();
  return o;
}
function openRect(m, w, h) {
  const k = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(w, h)), o = new cv.Mat();
  cv.morphologyEx(m, o, cv.MORPH_OPEN, k);
  k.delete();
  return o;
}

// Angle (degrees) that makes the text lines horizontal: max variance of the row profile.
function deskewAngle(bw) {
  const small = new cv.Mat();
  cv.resize(bw, small, new cv.Size(Math.round(bw.cols * 0.5), Math.round(bw.rows * 0.5)), 0, 0, cv.INTER_AREA);
  const sums = new cv.Mat(), r = new cv.Mat();
  let best = -1, ang = 0;
  for (let i = -40; i <= 40; i++) {
    const a = i / 10;
    const M = cv.getRotationMatrix2D(new cv.Point(small.cols / 2, small.rows / 2), a, 1);
    cv.warpAffine(small, r, M, new cv.Size(small.cols, small.rows));
    M.delete();
    cv.reduce(r, sums, 1, cv.REDUCE_SUM, cv.CV_32S);
    const s = sums.data32S; let v = 0;
    for (let k = 0; k < s.length; k++) v += s[k] * s[k];
    if (v > best) { best = v; ang = a; }
  }
  small.delete(); sums.delete(); r.delete();
  return ang;
}

function components(bin, minArea) {
  const lab = new cv.Mat(), st = new cv.Mat(), cen = new cv.Mat();
  const n = cv.connectedComponentsWithStats(bin, lab, st, cen, 8, cv.CV_32S);
  const S = st.data32S, out = [];
  for (let i = 1; i < n; i++) {
    const c = [S[5 * i], S[5 * i + 1], S[5 * i + 2], S[5 * i + 3], S[5 * i + 4]];
    if (!minArea || c[4] >= minArea) out.push(c);
  }
  lab.delete(); st.delete(); cen.delete();
  return out;
}
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; };

// Candidate printed matrículas: horizontal strings of digit-sized components, then the
// matrícula column (leftmost group sharing left edge and width), then any line inside that
// column missed by the grouping (digits touching a rule, broken glyphs).
function runs(bw) {
  const h = bw.rows, w = bw.cols;
  const comps = components(bw, 0).filter((c) => c[3] >= 7 && c[3] <= 22 && c[2] >= 1 && c[2] <= 30 && c[0] < w * 0.4)
    .sort((a, b) => a[0] - b[0]);
  const used = new Array(comps.length).fill(false), out = [];
  for (let i = 0; i < comps.length; i++) {
    if (used[i]) continue;
    const c = comps[i], grp = [c]; used[i] = true;
    for (let j = i + 1; j < comps.length; j++) {
      if (used[j]) continue;
      const d = comps[j], last = grp[grp.length - 1];
      if (d[0] - (last[0] + last[2]) > 0.9 * Math.max(last[3], d[3])) {
        if (d[0] > last[0] + 40) break;
        continue;
      }
      const yc = c[1] + c[3] / 2, yd = d[1] + d[3] / 2;
      if (Math.abs(yc - yd) < 0.4 * c[3] && Math.abs(d[3] - c[3]) <= 3) { grp.push(d); used[j] = true; }
    }
    const x0 = Math.min(...grp.map((g) => g[0])), x1 = Math.max(...grp.map((g) => g[0] + g[2]));
    const y0 = Math.min(...grp.map((g) => g[1])), y1 = Math.max(...grp.map((g) => g[1] + g[3]));
    const r = (x1 - x0) / (y1 - y0);
    if (r >= 6.0 && r <= 9.5) out.push([x0, y0, x1, y1, grp.map((g) => [g[0] + g[2] / 2, g[2]])]);
  }
  out.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let best = null;
  for (const r of out) {
    const grp = out.filter((s) => Math.abs(s[0] - r[0]) <= 8 && Math.abs((s[2] - s[0]) - (r[2] - r[0])) <= 0.08 * (r[2] - r[0]));
    if (grp.length >= 3 && (!best || grp.length > best.length * 1.5)) {
      best = grp;
      if (grp.length >= 0.5 * out.filter((s) => s[0] < r[0] + 40).length) break;
    }
  }
  if (!best) return [];
  const W = median(best.map((s) => s[2] - s[0])), H = median(best.map((s) => s[3] - s[1]));
  const X0 = Math.trunc(median(best.map((s) => s[0])));
  const a = Math.max(0, X0 - 6), b = Math.min(w, Math.trunc(X0 + W + 6));
  const band = bw.roi(new cv.Rect(a, 0, b - a, h)), prof = new cv.Mat();
  cv.reduce(band, prof, 1, cv.REDUCE_SUM, cv.CV_32S);
  const P = prof.data32S, res = [...best];
  let y = 0;
  while (y < h) {
    if (P[y] === 0) { y++; continue; }
    let y1 = y;
    while (y1 < h && P[y1] > 0) y1++;
    const covered = best.some((s) => Math.min(y1, s[3]) - Math.max(y, s[1]) > 0.5 * H);
    if (y1 - y >= 0.6 * H && y1 - y <= 1.6 * H && !covered) {
      const sub = band.roi(new cv.Rect(0, y, b - a, y1 - y)), cs = new cv.Mat();
      cv.reduce(sub, cs, 0, cv.REDUCE_SUM, cv.CV_32S);
      const C = cs.data32S; let lo = -1, hi = -1;
      for (let k = 0; k < C.length; k++) if (C[k] > 0) { if (lo < 0) lo = k; hi = k; }
      if (lo >= 0 && Math.abs((hi - lo + 1) - W) <= 0.1 * W) {
        const cl = sub.clone();
        const cc = components(cl, 3).map((c) => [a + c[0] + c[2] / 2, c[2]]);
        cl.delete();
        res.push([a + lo, y, a + hi + 1, y1, cc]);
      }
      cs.delete(); sub.delete();
    }
    y = y1;
  }
  band.delete(); prof.delete();
  return res.sort((p, q) => p[1] - q[1]);
}

// S[j][d]: best normalised correlation of digit d at the j-th position of one string.
function scores(inv, box) {
  const [x0, y0b, x1, y1b, cs] = box;
  const yc = (y0b + y1b) / 2;
  let p = (x1 - x0) / 9.94, c0 = x0 + 0.47 * p;
  const single = cs.filter(([, w]) => w <= 0.95 * p);
  if (single.length >= 5) {
    const pts = [];
    for (const [c] of single) {
      const k = Math.round((c - c0) / p);
      if (k >= 0 && k <= 9 && Math.abs(c - (c0 + k * p)) < 0.35 * p) pts.push([k, c]);
    }
    if (pts.length >= 5 && new Set(pts.map((t) => t[0])).size >= 4) {
      const n = pts.length, sk = pts.reduce((s, t) => s + t[0], 0), sc = pts.reduce((s, t) => s + t[1], 0);
      const skk = pts.reduce((s, t) => s + t[0] * t[0], 0), skc = pts.reduce((s, t) => s + t[0] * t[1], 0);
      const slope = (n * skc - sk * sc) / (n * skk - sk * sk), icpt = (sc - slope * sk) / n;
      if (slope >= 0.95 * p && slope <= 1.05 * p) { c0 = icpt; p = slope; }
    }
  }
  const hh = y1b - y0b, tw = Math.max(4, Math.round(p * 1.15)), th = hh + 4, pad = 4;
  const sx = Math.max(0, x0 - 8), sy = Math.max(0, y0b - pad - 2);
  const ex = Math.min(inv.cols, x1 + 8), ey = Math.min(inv.rows, y1b + pad + 2);
  if (ex - sx < tw + 2 || ey - sy < th) return null;
  const roi = inv.roi(new cv.Rect(sx, sy, ex - sx, ey - sy)), strip = new cv.Mat();
  roi.convertTo(strip, cv.CV_32F); roi.delete();
  const T = templates(), t = new cv.Mat(), res = new cv.Mat(), colMax = new cv.Mat();
  const R = [];
  for (let d = 0; d < 10; d++) {
    cv.resize(T[d], t, new cv.Size(tw, th), 0, 0, cv.INTER_AREA);
    cv.matchTemplate(strip, t, res, cv.TM_CCOEFF_NORMED);
    cv.reduce(res, colMax, 0, cv.REDUCE_MAX, cv.CV_32F);
    R.push(Float32Array.from(colMax.data32F));
  }
  strip.delete(); t.delete(); res.delete(); colMax.delete();
  const X = R[0].length, ox = sx + tw / 2, S = [];
  for (let j = 0; j < 10; j++) {
    const x = c0 + j * p - ox;
    const a = Math.max(0, Math.floor(x - 1.5)), b = Math.min(X, Math.ceil(x + 1.5) + 1);
    for (let d = 0; d < 10; d++) {
      let m = 0;                       // (no position -> 0)
      if (b > a) { m = -1; for (let k = a; k < b; k++) if (R[d][k] > m) m = R[d][k]; }
      S.push(Math.round(m * 1000) / 1000);
    }
  }
  let dl = 0;
  for (let j = 0; j < 10; j++) dl += Math.max(...S.slice(10 * j, 10 * j + 10));
  return { S, dl: dl / 10, y: yc, h: hh, x: x0, x1 };
}

function readAt(g, flip, a) {
  let gg = g;
  if (flip) { gg = new cv.Mat(); cv.rotate(g, gg, cv.ROTATE_180); }
  const r = rot(gg, a, 255);
  if (flip) gg.delete();
  const bb = otsuInv(r), hor = openRect(bb, 40, 1), bb2 = new cv.Mat();
  cv.subtract(bb, hor, bb2);
  const boxes = runs(bb2);
  bb.delete(); hor.delete(); bb2.delete();
  const inv = new cv.Mat();
  cv.bitwise_not(r, inv);
  const rows = [];
  for (const box of boxes) { const s = scores(inv, box); if (s) rows.push(s); }
  inv.delete();
  return { rows, img: r };
}

function colSlope(rows) {
  const good = rows.filter((r) => r.dl >= 0.75);
  if (good.length < 4) return 0;
  const n = good.length, ys = good.map((r) => r.y), xs = good.map((r) => (r.x + r.x1) / 2);
  const my = ys.reduce((s, v) => s + v, 0) / n, mx = xs.reduce((s, v) => s + v, 0) / n;
  let num = 0, den = 0;
  for (let i = 0; i < n; i++) { num += (ys[i] - my) * (xs[i] - mx); den += (ys[i] - my) ** 2; }
  return den ? num / den : 0;
}

function handwritingMask(gray) {
  const bw = new cv.Mat();
  cv.adaptiveThreshold(gray, bw, 255, cv.ADAPTIVE_THRESH_MEAN_C, cv.THRESH_BINARY_INV, 31, 15);
  const hor = openRect(bw, 60, 1), ver = openRect(bw, 1, 45), mx = new cv.Mat(), m = new cv.Mat();
  cv.max(hor, ver, mx);
  cv.subtract(bw, mx, m);
  const k = cv.Mat.ones(2, 2, cv.CV_8U), out = new cv.Mat();
  cv.morphologyEx(m, out, cv.MORPH_OPEN, k);
  bw.delete(); hor.delete(); ver.delete(); mx.delete(); m.delete(); k.delete();
  return out;
}
function boxInk(hw, x0, y0, x1, y1) {        // fraction of ink pixels, largest stroke (px)
  x0 = Math.max(0, x0); y0 = Math.max(0, y0); x1 = Math.min(hw.cols, x1); y1 = Math.min(hw.rows, y1);
  if (x1 <= x0 || y1 <= y0) return { ink: 0, cc: 0 };
  const roi = hw.roi(new cv.Rect(x0, y0, x1 - x0, y1 - y0)), c = roi.clone();
  const ink = cv.countNonZero(c) / ((x1 - x0) * (y1 - y0));
  const comps = components(c, 0);
  roi.delete(); c.delete();
  return { ink, cc: comps.length ? Math.max(...comps.map((q) => q[4])) : 0 };
}

async function toBlob(m, type, q) {
  const c = new OffscreenCanvas(m.cols, m.rows), ctx = c.getContext("2d");
  const img = ctx.createImageData(m.cols, m.rows), d = img.data, s = m.data;
  for (let i = 0, j = 0; i < s.length; i++, j += 4) { d[j] = d[j + 1] = d[j + 2] = s[i]; d[j + 3] = 255; }
  ctx.putImageData(img, 0, 0);
  return await c.convertToBlob({ type, quality: q });
}

async function readSheet(msg) {
  await ready;
  const g = grayFrom(msg.w, msg.h, msg.rgba);
  try {
    const dark = new cv.Mat();
    cv.threshold(g, dark, 127, 255, cv.THRESH_BINARY_INV);
    const frac = cv.countNonZero(dark) / (g.rows * g.cols);
    dark.delete();
    if (frac < 0.002) return { ok: true, blank: true, rows: [] };
    const bw = otsuInv(g);
    let a = deskewAngle(bw);
    bw.delete();
    let best = null;
    for (const flip of [0, 1]) {
      const r = readAt(g, flip, a);
      const q = r.rows.reduce((s, x) => s + x.dl, 0);
      if (!best || q > best.q) { if (best) best.img.delete(); best = { ...r, q, flip }; }
      else r.img.delete();
    }
    const s = colSlope(best.rows);
    if (Math.abs(s) > 0.0006) {                 // make the matrícula column exactly vertical
      a = a - Math.atan(s) * 180 / Math.PI;
      const r = readAt(g, best.flip, a);
      best.img.delete();
      best = { ...best, ...r };
    }
    const img = best.img;
    const rows = best.rows.filter((r) => r.dl >= ROW_DL).sort((p, q) => p.y - q.y);
    if (rows.length < 3) {
      const out = { ok: true, blank: false, unreadable: true, flip: best.flip, angle: a, rows: [],
                    image: await toBlob(img, "image/webp", 0.6), iw: img.cols, ih: img.rows };
      img.delete();
      return out;
    }
    const X0 = median(rows.map((r) => r.x)), W = median(rows.map((r) => r.x1 - r.x));
    const sx = Math.round(X0 + SIG_FROM * W), ex = Math.min(img.cols, Math.round(X0 + SIG_TO * W));
    const my = Math.round(WIDE_Y * W), mx = Math.round(WIDE_X * W);
    const hw = handwritingMask(img);
    const out = [];
    rows.forEach((r, k) => {
      const hg = 1.48 * r.h;
      const up = k ? rows[k - 1].y : r.y - 1.6 * hg, dn = k + 1 < rows.length ? rows[k + 1].y : r.y + 1.6 * hg;
      const y0 = Math.trunc((up + r.y) / 2), y1 = Math.trunc((r.y + dn) / 2);
      const c0 = Math.trunc(r.y - CORE * r.h), c1 = Math.trunc(r.y + CORE * r.h);
      const core = boxInk(hw, sx, c0, ex, c1), band = boxInk(hw, sx, y0, ex, y1);
      const coreW = boxInk(hw, sx - mx, c0 - my, ex, c1 + my), bandW = boxInk(hw, sx - mx, y0 - my, ex, y1 + my);
      out.push({ y: Math.round(r.y), h: r.h, y0, y1, S: r.S, dl: Math.round(r.dl * 1000) / 1000,
                 ic: Math.round(core.ink * 1e4) / 1e4, cc: band.cc,
                 icw: Math.round(Math.max(core.ink, coreW.ink) * 1e4) / 1e4, ccw: Math.max(band.cc, bandW.cc) });
    });
    hw.delete();
    const med = median(out.map((r) => r.ic));
    const top = Math.max(40, Math.min(...out.map((r) => r.y0)) - 30);
    const image = await toBlob(img, "image/webp", 0.6);
    const res = { ok: true, blank: false, flip: best.flip, angle: Math.round(a * 100) / 100,
                  X0, W, sx, ex, top, med, rows: out, image, iw: img.cols, ih: img.rows };
    img.delete();
    return res;
  } finally { g.delete(); }
}

self.onmessage = async (ev) => {
  const m = ev.data;
  try {
    if (m.cmd === "sheet") postMessage({ rid: m.rid, ...(await readSheet(m)) });
  } catch (e) {
    postMessage({ rid: m.rid, ok: false, error: String(e && e.message || e) });
  }
};
