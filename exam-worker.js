// ============================================================
//  Web Worker (OpenCV.js) — analyses ONE scanned exam page at a time, in the browser.
//  Port of pipeline/exam3_layout.py (ORB + RANSAC against the pages of the clean exam
//  PDF, both orientations) and exam2_build.enhance (background flattening + linear ink
//  stretch, WebP 1400 px q60). On a cover page it also rectifies the header onto the
//  clean PDF (homography) and reads the 10 matrícula boxes with lib/digits.
//
//  Messages (all coordinates of the clean PDF are in pixels at RENDER_DPI):
//    {cmd:"template", pages:[{w,h,rgba}], regions:{matricula,nome} (fractions of page 1) | null}
//        -> {ok, boxes:[{x,y,w,h}], pages}
//    {cmd:"page", id, w, h, rgba} -> {ok, id, type, flip, score, second, ink, image:Blob,
//        head:Blob|null, digits:[{p:[10]|null}]|null}
//    {cmd:"align", orig:{w,h,rgba}, photo:{w,h,rgba}} -> {ok, inliers, matches, corr, pass, image:Blob|null}
//        page replacement (correcao.html): a new photo/scan of ONE page warped onto the student's
//        current page image (port of pipeline/examesp_rescan.py align: same handwriting, so it
//        also proves it is the same page), then the same enhancement.
// ============================================================
importScripts("lib/opencv/opencv.js");
let DIGITS = null;
try { importScripts("lib/digits/digits.js"); DIGITS = self.Digits || null; } catch { DIGITS = null; }

const ANA = 0.45;
const NFEAT = 1500;               // ORB keypoints per page (the pipeline used 3000; 1500 is 4x cheaper to match)                  // analysis scale: 200 dpi render -> 90 dpi (as the pipeline)
const MIN_SCORE = 25;              // RANSAC inliers for a confident page identification
const OUT_W = 1400, OUT_Q = 0.6;   // page image sent to the correction page
const ready = new Promise((res) => {
  if (cv.getBuildInformation) res(); else cv.onRuntimeInitialized = res;
});
let orb = null, bf = null;
let T = null;                       // template: [{pts, des}] per page, + page-1 geometry
let TW = 0, TH = 0;                 // page-1 size at RENDER_DPI
let REG = null, BOXES = [];
let digitsReady = null;

function grayFrom(w, h, buf) {
  const rgba = new cv.Mat(h, w, cv.CV_8UC4);
  rgba.data.set(new Uint8Array(buf));
  const g = new cv.Mat();
  cv.cvtColor(rgba, g, cv.COLOR_RGBA2GRAY);
  rgba.delete();
  return g;
}

// ORB on the printed part of the page (statements are at the top): drop margins, keep the upper 45 %.
function feat(m) {
  const x0 = Math.round(m.cols * 0.04), y0 = Math.round(m.rows * 0.03);
  const roi = m.roi(new cv.Rect(x0, y0, Math.round(m.cols * 0.92), Math.round(m.rows * 0.42)));
  const kp = new cv.KeyPointVector(), des = new cv.Mat(), none = new cv.Mat();
  orb.detectAndCompute(roi, none, kp, des);
  const n = kp.size(), pts = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) { const p = kp.get(i).pt; pts[2 * i] = p.x + x0; pts[2 * i + 1] = p.y + y0; }
  roi.delete(); kp.delete(); none.delete();
  return { pts, des };
}

// Template page `a` vs scan page `b`: RANSAC inliers, and the homography a -> b when asked.
function score(a, b, wantH) {
  if (!a.des.rows || !b.des.rows) return { n: 0 };
  const mv = new cv.DMatchVectorVector();
  bf.knnMatch(a.des, b.des, mv, 2);
  const src = [], dst = [];
  for (let i = 0; i < mv.size(); i++) {
    const pair = mv.get(i);
    if (pair.size() === 2) {
      const m0 = pair.get(0), m1 = pair.get(1);
      if (m0.distance < 0.72 * m1.distance) {
        src.push(a.pts[2 * m0.queryIdx], a.pts[2 * m0.queryIdx + 1]);
        dst.push(b.pts[2 * m0.trainIdx], b.pts[2 * m0.trainIdx + 1]);
      }
    }
    pair.delete();
  }
  mv.delete();
  const good = src.length / 2;
  if (good < 8) return { n: good };
  const sm = cv.matFromArray(good, 1, cv.CV_32FC2, src), dm = cv.matFromArray(good, 1, cv.CV_32FC2, dst);
  const mask = new cv.Mat();
  const H = cv.findHomography(sm, dm, cv.RANSAC, 5.0, mask);
  let n = 0; for (let i = 0; i < mask.rows; i++) n += mask.data[i] ? 1 : 0;
  let h = null;
  if (wantH && !H.empty()) h = Array.from(H.data64F);
  sm.delete(); dm.delete(); mask.delete(); H.delete();
  return { n, H: h };
}

function scaled(m, s) {
  const o = new cv.Mat();
  cv.resize(m, o, new cv.Size(Math.round(m.cols * s), Math.round(m.rows * s)), 0, 0, cv.INTER_AREA);
  return o;
}

// exam2_build.enhance: e = 1 - clip((1 - clip(a / (bg + 1))) / 0.7), bg = blur(max-filter(a)).
function enhance(g) {
  const bg = new cv.Mat(), k = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(19, 19));
  cv.dilate(g, bg, k);
  // PIL GaussianBlur(25) = sigma 25; on a 4x smaller copy (same result, far cheaper)
  const small = scaled(bg, 0.25), sb = new cv.Mat();
  cv.GaussianBlur(small, sb, new cv.Size(0, 0), 25 / 4);
  cv.resize(sb, bg, new cv.Size(g.cols, g.rows), 0, 0, cv.INTER_LINEAR);
  const out = new cv.Mat(g.rows, g.cols, cv.CV_8UC1);
  const a = g.data, b = bg.data, o = out.data;
  for (let i = 0; i < a.length; i++) {
    const r = Math.min(1, a[i] / (b[i] + 1));
    o[i] = Math.round(255 * Math.max(0, 1 - (1 - r) / 0.7));
  }
  k.delete(); small.delete(); sb.delete(); bg.delete();
  return out;
}

async function toBlob(m, type, q) {
  const c = new OffscreenCanvas(m.cols, m.rows), ctx = c.getContext("2d");
  const img = ctx.createImageData(m.cols, m.rows), d = img.data, s = m.data;
  if (m.channels() === 1) for (let i = 0, j = 0; i < s.length; i++, j += 4) { d[j] = d[j + 1] = d[j + 2] = s[i]; d[j + 3] = 255; }
  else d.set(s);
  ctx.putImageData(img, 0, 0);
  return await c.convertToBlob({ type, quality: q });
}

// The digit boxes inside the matrícula region of the clean cover: ≥ 8 square contours of the
// same size on one row (letters of the label are smaller and are dropped). None -> [].
function findBoxes(g, reg) {
  const x = Math.round(reg.x * g.cols), y = Math.round(reg.y * g.rows);
  const w = Math.round(reg.w * g.cols), h = Math.round(reg.h * g.rows);
  const roi = g.roi(new cv.Rect(x, y, w, h)), bin = new cv.Mat();
  cv.threshold(roi, bin, 160, 255, cv.THRESH_BINARY_INV);
  const cs = new cv.MatVector(), hier = new cv.Mat();
  cv.findContours(bin, cs, hier, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
  const minSide = Math.round(g.cols * 0.012);               // ≈ 3.5 mm
  let rects = [];
  for (let i = 0; i < cs.size(); i++) {
    const r = cv.boundingRect(cs.get(i));
    if (r.width >= minSide && r.height >= minSide && r.width / r.height > 0.6 && r.width / r.height < 1.6 &&
        r.height < h * 0.9 && r.width < w * 0.2) rects.push({ x: r.x + x, y: r.y + y, w: r.width, h: r.height });
  }
  roi.delete(); bin.delete(); cs.delete(); hier.delete();
  if (rects.length < 8) return [];
  const med = rects.map((r) => r.h).sort((a, b) => a - b)[Math.floor(rects.length / 2)];
  const cy = rects.map((r) => r.y + r.h / 2).sort((a, b) => a - b)[Math.floor(rects.length / 2)];
  rects = rects.filter((r) => Math.abs(r.h - med) < med * 0.3 && Math.abs(r.y + r.h / 2 - cy) < med * 0.4);
  rects.sort((a, b) => a.x - b.x);
  const out = [];
  for (const r of rects) {     // a stroke gives an outer and an inner contour: keep the inner one
    const prev = out[out.length - 1];
    if (prev && Math.abs((prev.x + prev.w / 2) - (r.x + r.w / 2)) < med * 0.5) {
      if (r.w * r.h < prev.w * prev.h) out[out.length - 1] = r;
    } else out.push(r);
  }
  return out.length >= 8 && out.length <= 12 ? out : [];
}

async function setTemplate(msg) {
  await ready;
  if (!orb) { orb = new cv.ORB(NFEAT); bf = new cv.BFMatcher(cv.NORM_HAMMING, false); }
  if (T) for (const t of T) t.des.delete();
  T = []; REG = msg.regions || null; BOXES = [];
  for (let i = 0; i < msg.pages.length; i++) {
    const pg = msg.pages[i], g = grayFrom(pg.w, pg.h, pg.rgba), a = scaled(g, ANA);
    T.push(feat(a));
    if (i === 0) {
      TW = g.cols; TH = g.rows;
      if (REG && REG.matricula) BOXES = findBoxes(g, REG.matricula);
    }
    a.delete(); g.delete();
  }
  if (DIGITS && BOXES.length && !digitsReady) digitsReady = DIGITS.load("lib/digits/digits-mlp.json").then(() => true, () => false);
  return { ok: true, boxes: BOXES, pages: T.length, digits: !!DIGITS };
}

async function processPage(msg) {
  await ready;
  if (!T) throw new Error("modelo não definido");
  const g0 = grayFrom(msg.w, msg.h, msg.rgba);
  const a0 = scaled(g0, ANA);
  let dark = 0; for (let i = 0; i < a0.data.length; i++) if (a0.data[i] < 128) dark++;
  const ink = dark / a0.data.length;
  const a1 = new cv.Mat(); cv.rotate(a0, a1, cv.ROTATE_180);
  const t0 = performance.now();
  const F = [feat(a0), feat(a1)];
  const t1 = performance.now();
  const all = [], scores = [new Array(T.length).fill(0), new Array(T.length).fill(0)];
  // the orientation of the previous page of the same file first; the other one only if needed
  const order = msg.flipHint ? [1, 0] : [0, 1];
  for (const flip of order) {
    for (let k = 0; k < T.length; k++) {
      const n = score(T[k], F[flip], false).n;
      scores[flip][k] = n; all.push({ n, type: k + 1, flip: !!flip });
    }
    if (msg.flipHint !== undefined && Math.max(...scores[flip]) >= 40) break;
  }
  const t2 = performance.now();
  all.sort((x, y) => y.n - x.n);
  const best = all[0], second = all[1] || { n: 0 };
  const ok = best.n >= MIN_SCORE;
  const g = new cv.Mat();
  // unidentified page (blank answer page, scratch paper): oriented like the previous page of its file
  const rotated = ok ? best.flip : !!msg.flipHint;
  if (rotated) cv.rotate(g0, g, cv.ROTATE_180); else g0.copyTo(g);

  let head = null, digits = null;
  if (ok && best.type === 1 && REG) {
    const r = score(T[0], F[best.flip ? 1 : 0], true);
    if (r.H) {
      // analysis-scale homography -> full scale: S^-1 H S, S = diag(ANA, ANA, 1)
      const h = r.H, s = ANA;
      const Hf = cv.matFromArray(3, 3, cv.CV_64F, [h[0], h[1], h[2] / s, h[3], h[4], h[5] / s, h[6] * s, h[7] * s, h[8]]);
      const rect = new cv.Mat();
      cv.warpPerspective(g, rect, Hf, new cv.Size(TW, TH), cv.INTER_LINEAR | cv.WARP_INVERSE_MAP,
                         cv.BORDER_CONSTANT, new cv.Scalar(255));
      // header crop for the identity queue: union of the name and matrícula regions
      const rs = [REG.nome, REG.matricula].filter(Boolean);
      const x0 = Math.max(0, Math.min(...rs.map((q) => q.x)) - 0.01), y0 = Math.max(0, Math.min(...rs.map((q) => q.y)) - 0.01);
      const x1 = Math.min(1, Math.max(...rs.map((q) => q.x + q.w)) + 0.01), y1 = Math.min(1, Math.max(...rs.map((q) => q.y + q.h)) + 0.01);
      const roi = rect.roi(new cv.Rect(Math.round(x0 * TW), Math.round(y0 * TH), Math.round((x1 - x0) * TW), Math.round((y1 - y0) * TH)));
      const hr = roi.clone(); roi.delete();          // a ROI shares the parent's rows: copy before reading .data
      head = await toBlob(hr, "image/webp", 0.8);
      hr.delete();
      if (BOXES.length && digitsReady && await digitsReady) {
        digits = BOXES.map((b) => {
          const ins = 0;   // the inner contour of the box: prep() removes line remnants; any inset cuts strokes off (98.9% vs 89.7% at 12%)
          const bx = rect.roi(new cv.Rect(b.x + ins, b.y + ins, b.w - 2 * ins, b.h - 2 * ins));
          const px = new Uint8Array(bx.rows * bx.cols);
          for (let yy = 0; yy < bx.rows; yy++) for (let xx = 0; xx < bx.cols; xx++) px[yy * bx.cols + xx] = bx.ucharAt(yy, xx);
          const w = bx.cols, hh = bx.rows; bx.delete();
          const pr = DIGITS.prep(px, w, hh);
          return { p: pr ? Array.from(DIGITS.predict(pr.x)) : null };
        });
      }
      rect.delete(); Hf.delete();
    }
  }
  const t3 = performance.now();
  const e = enhance(g);
  const out = scaled(e, OUT_W / e.cols);
  const t4 = performance.now();
  const image = await toBlob(out, "image/webp", OUT_Q);
  const t5 = performance.now();
  for (const f of F) f.des.delete();
  g0.delete(); a0.delete(); a1.delete(); g.delete(); e.delete(); out.delete();
  return { ok: true, id: msg.id, type: ok ? best.type : 0, flip: best.flip, rotated, score: best.n, second: second.n,
           ink: Math.round(ink * 10000) / 10000, scores, image, head, digits,
           ms: { feat: Math.round(t1 - t0), match: Math.round(t2 - t1), head: Math.round(t3 - t2), enh: Math.round(t4 - t3), webp: Math.round(t5 - t4) } };
}

// ---------------------------------------------------------------- page replacement
// Checks of pipeline/examesp_rescan.py: >= 40 RANSAC inliers and a correlation >= 0.25 of the
// blurred ink maps (another student's copy of the same page gives ~0.10-0.17).
const ALIGN_MIN_INLIERS = 40, ALIGN_MIN_CORR = 0.25;
let orb8 = null;
function kpDes(m) {
  const kp = new cv.KeyPointVector(), des = new cv.Mat(), none = new cv.Mat();
  orb8.detectAndCompute(m, none, kp, des);
  const n = kp.size(), pts = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) { const p = kp.get(i).pt; pts[2 * i] = p.x; pts[2 * i + 1] = p.y; }
  kp.delete(); none.delete();
  return { pts, des };
}
function inkMap(m) {                       // GaussianBlur((15,15), 0) of 255 - m, as float
  const inv = new cv.Mat(), f = new cv.Mat(), b = new cv.Mat();
  cv.bitwise_not(m, inv); inv.convertTo(f, cv.CV_32F);
  cv.GaussianBlur(f, b, new cv.Size(15, 15), 0);
  const out = Float32Array.from(b.data32F);
  inv.delete(); f.delete(); b.delete();
  return out;
}
function pearson(a, b) {
  let sa = 0, sb = 0; const n = a.length;
  for (let i = 0; i < n; i++) { sa += a[i]; sb += b[i]; }
  const ma = sa / n, mb = sb / n; let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; num += x * y; da += x * x; db += y * y; }
  return da && db ? num / Math.sqrt(da * db) : 0;
}
async function alignPage(msg) {
  await ready;
  if (!orb8) orb8 = new cv.ORB(8000);
  if (!bf) bf = new cv.BFMatcher(cv.NORM_HAMMING, false);
  const old = grayFrom(msg.orig.w, msg.orig.h, msg.orig.rgba);
  const ph = grayFrom(msg.photo.w, msg.photo.h, msg.photo.rgba);
  const s1 = 1400 / Math.max(ph.cols, ph.rows);
  const phs = scaled(ph, s1);
  const A = kpDes(phs), B = kpDes(old);
  const src = [], dst = [];
  if (A.des.rows && B.des.rows) {
    const mv = new cv.DMatchVectorVector();
    bf.knnMatch(A.des, B.des, mv, 2);
    for (let i = 0; i < mv.size(); i++) {
      const pair = mv.get(i);
      if (pair.size() === 2) {
        const m0 = pair.get(0), m1 = pair.get(1);
        if (m0.distance < 0.75 * m1.distance) {
          src.push(A.pts[2 * m0.queryIdx], A.pts[2 * m0.queryIdx + 1]);
          dst.push(B.pts[2 * m0.trainIdx], B.pts[2 * m0.trainIdx + 1]);
        }
      }
      pair.delete();
    }
    mv.delete();
  }
  A.des.delete(); B.des.delete(); phs.delete();
  const matches = src.length / 2;
  const fail = (why) => { old.delete(); ph.delete(); return { ok: true, pass: false, inliers: 0, matches, corr: 0, why, image: null }; };
  if (matches < 8) return fail("poucos pontos em comum");
  const sm = cv.matFromArray(matches, 1, cv.CV_32FC2, src), dm = cv.matFromArray(matches, 1, cv.CV_32FC2, dst);
  const mask = new cv.Mat(), H = cv.findHomography(sm, dm, cv.RANSAC, 6.0, mask);
  let inliers = 0; for (let i = 0; i < mask.rows; i++) inliers += mask.data[i] ? 1 : 0;
  sm.delete(); dm.delete(); mask.delete();
  if (H.empty()) { H.delete(); return fail("sem alinhamento"); }
  // photo (full size) -> 200 dpi page frame: Hf = diag(k,k,1) . H . diag(s1,s1,1), k = 1654 / old width
  const h = Array.from(H.data64F), k = 1654 / old.cols; H.delete();   // copy before freeing
  const Hf = cv.matFromArray(3, 3, cv.CV_64F, [
    k * h[0] * s1, k * h[1] * s1, k * h[2],
    k * h[3] * s1, k * h[4] * s1, k * h[5],
    h[6] * s1, h[7] * s1, h[8]]);
  const page = new cv.Mat(), W = 1654, Hd = Math.round(old.rows * k);
  cv.warpPerspective(ph, page, Hf, new cv.Size(W, Hd), cv.INTER_AREA, cv.BORDER_CONSTANT, new cv.Scalar(255));
  Hf.delete(); ph.delete();
  const e = enhance(page); page.delete();
  const eo = new cv.Mat(); cv.resize(e, eo, new cv.Size(old.cols, old.rows), 0, 0, cv.INTER_AREA);
  const corr = pearson(inkMap(eo), inkMap(old));
  eo.delete(); old.delete();
  const pass = inliers >= ALIGN_MIN_INLIERS && corr >= ALIGN_MIN_CORR;
  let image = null;
  if (pass) { const out = scaled(e, OUT_W / e.cols); image = await toBlob(out, "image/webp", OUT_Q); out.delete(); }
  e.delete();
  return { ok: true, pass, inliers, matches, corr: Math.round(corr * 1000) / 1000, image,
           why: pass ? "" : inliers < ALIGN_MIN_INLIERS ? "poucos pontos em comum com a página atual" : "a escrita não coincide com a da página atual" };
}

self.onmessage = async (ev) => {
  const m = ev.data;
  try {
    if (m.cmd === "template") postMessage({ rid: m.rid, ...(await setTemplate(m)) });
    else if (m.cmd === "page") postMessage({ rid: m.rid, ...(await processPage(m)) });
    else if (m.cmd === "align") postMessage({ rid: m.rid, ...(await alignPage(m)) });
  } catch (e) {
    postMessage({ rid: m.rid, ok: false, error: String(e && e.message || e) });
  }
};
