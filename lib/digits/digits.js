/*
 * digits.js -- tiny handwritten-digit reader (plain JS, no ML runtime).
 * Reads one digit per printed box (e.g. the 10 boxes of a student ID on a scanned
 * exam cover). Works in a window (<script>) and in a Web Worker (importScripts).
 *
 * Data:     MNIST only (Y. LeCun, C. Cortes, C. J. C. Burges), licence CC BY-SA 3.0.
 *           No student data was used for training or tuning.
 * Model:    MLP 784-256-128-10 (ReLU, softmax), int8 weights with per-row float
 *           scales, file digits-mlp.json (318 KB).
 * Training: python3 pipeline/train_digits.py [--data ~/.cache/mnist]
 *           (numpy + opencv; downloads MNIST into --data; fixed seeds; ~5 min;
 *           writes lib/digits/digits-mlp.json)
 *           Every training image is re-rendered as a scanned box (rotation, scale,
 *           shear, shift, stroke width, blur, grey paper/ink, noise, border remnants)
 *           and passed through the same prep() as below.
 * Accuracy: MNIST test set (10 000), int8 model: 98.67% with the raw 28x28
 *           images through prep; 98.88% with each image rendered as a 40x40 grey
 *           box with 1-2 px border remnants on some edges (this JS file: 98.88%,
 *           identical predictions). Commonest errors: 7->2, 9->7, 5->3, 9->4.
 *
 * API (self.Digits):
 *   load(url) -> Promise<void>       fetch and decode digits-mlp.json (call once)
 *   prep(gray, w, h) -> {x: Float32Array(784), ink: number} | null
 *       gray: Uint8Array/Uint8ClampedArray, w*h row-major, ONE box interior,
 *             255 = paper, 0 = ink (thin box-border remnants on the edges are ok).
 *       null = blank box (or no contrast). ink = fraction of box pixels kept as ink.
 *       x = 28x28 MNIST-style input (longest side 20 px, centred by centre of mass).
 *   predict(x) -> Float32Array(10)   softmax probabilities for digits 0..9
 *
 * prep() must stay identical to prep() in pipeline/train_digits.py.
 */
(function (root) {
  'use strict';

  var layers = null; // [{n_in, n_out, W: Float32Array(out*in), b: Float32Array(out), act}]

  function b64bytes(s) {
    var bin = atob(s);
    var u = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return u;
  }

  function f32le(bytes) {
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var out = new Float32Array(bytes.byteLength / 4);
    for (var i = 0; i < out.length; i++) out[i] = dv.getFloat32(i * 4, true);
    return out;
  }

  function init(model) {
    if (!model || model.format !== 'digits-mlp-int8-v1') throw new Error('digits: unknown model format');
    layers = model.layers.map(function (L) {
      var q = new Int8Array(b64bytes(L.w_int8).buffer);
      var sc = f32le(b64bytes(L.w_scale_f32));
      var b = f32le(b64bytes(L.b_f32));
      if (q.length !== L.in * L.out || sc.length !== L.out || b.length !== L.out) {
        throw new Error('digits: bad layer sizes');
      }
      var W = new Float32Array(L.in * L.out);
      for (var o = 0; o < L.out; o++) {
        var s = sc[o], off = o * L.in;
        for (var i = 0; i < L.in; i++) W[off + i] = q[off + i] * s;
      }
      return { n_in: L.in, n_out: L.out, W: W, b: b, act: L.act };
    });
  }

  function load(url) {
    return fetch(url).then(function (r) {
      if (!r.ok) throw new Error('digits: HTTP ' + r.status + ' loading ' + url);
      return r.json();
    }).then(init);
  }

  // ------------------------------------------------------------------ prep

  function otsu(hist, n) {
    var total = 0, t;
    for (t = 0; t < 256; t++) total += t * hist[t];
    var sumB = 0, wB = 0, best = -1, thr = 127;
    for (t = 0; t < 256; t++) {
      wB += hist[t];
      if (wB === 0) continue;
      var wF = n - wB;
      if (wF === 0) break;
      sumB += t * hist[t];
      var mB = sumB / wB, mF = (total - sumB) / wF;
      var between = wB * wF * (mB - mF) * (mB - mF);
      if (between > best) { best = between; thr = t; }
    }
    return thr;
  }

  function percentile(hist, n, q) {
    var target = q * n, c = 0;
    for (var v = 0; v < 256; v++) { c += hist[v]; if (c >= target) return v; }
    return 255;
  }

  // Resample a src (sh x sw, float) to (nh x nw) by area averaging (separable).
  function areaWeights(m, n) {
    // returns list per output i of [j, weight] pairs
    var step = m / n, out = [];
    for (var i = 0; i < n; i++) {
      var a = i * step, b = (i + 1) * step;
      var j0 = Math.floor(a), j1 = Math.min(m, Math.ceil(b)), ws = [];
      for (var j = j0; j < j1; j++) {
        var ov = Math.min(b, j + 1) - Math.max(a, j);
        if (ov > 0) ws.push(j, ov / step);
      }
      out.push(ws);
    }
    return out;
  }

  function prep(gray, w, h) {
    var n = w * h, i, x, y, k;
    if (w < 8 || h < 8 || !gray || gray.length < n) return null;
    var hist = new Float64Array(256);
    for (i = 0; i < n; i++) hist[gray[i]]++;
    var paper = percentile(hist, n, 0.5), dark = percentile(hist, n, 0.02);
    if (paper - dark < 60) return null;
    var thr = Math.min(otsu(hist, n), paper - 40);
    var mask = new Uint8Array(n);
    for (i = 0; i < n; i++) mask[i] = gray[i] <= thr ? 1 : 0;

    // 1) clear straight border lines (rows/cols near an edge that are mostly ink)
    var m = Math.min(w, h);
    var bandLine = Math.max(2, Math.floor(0.08 * m + 0.5));
    var rows = new Int32Array(h), cols = new Int32Array(w);
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) if (mask[y * w + x]) { rows[y]++; cols[x]++; }
    for (y = 0; y < h; y++) {
      if ((y < bandLine || y >= h - bandLine) && rows[y] >= 0.6 * w) {
        for (x = 0; x < w; x++) mask[y * w + x] = 0;
      }
    }
    for (x = 0; x < w; x++) {
      if ((x < bandLine || x >= w - bandLine) && cols[x] >= 0.6 * h) {
        for (y = 0; y < h; y++) mask[y * w + x] = 0;
      }
    }

    // 2) connected components, 8-connectivity
    var band = Math.max(3, Math.floor(0.15 * m + 0.5));
    var lab = new Int32Array(n); // 0 = background, comps 1..
    var comps = [null], stack = new Int32Array(n);
    for (i = 0; i < n; i++) {
      if (!mask[i] || lab[i]) continue;
      var id = comps.length, sp = 0;
      var c = { area: 0, inBand: 0, x0: w, y0: h, x1: -1, y1: -1, keep: false };
      lab[i] = id; stack[sp++] = i;
      while (sp > 0) {
        var p = stack[--sp], py = (p / w) | 0, px = p - py * w;
        c.area++;
        if (py < band || py >= h - band || px < band || px >= w - band) c.inBand++;
        if (px < c.x0) c.x0 = px; if (px > c.x1) c.x1 = px;
        if (py < c.y0) c.y0 = py; if (py > c.y1) c.y1 = py;
        for (var dy = -1; dy <= 1; dy++) {
          var qy = py + dy;
          if (qy < 0 || qy >= h) continue;
          for (var dx = -1; dx <= 1; dx++) {
            var qx = px + dx;
            if (qx < 0 || qx >= w) continue;
            var q = qy * w + qx;
            if (mask[q] && !lab[q]) { lab[q] = id; stack[sp++] = q; }
          }
        }
      }
      comps.push(c);
    }
    if (comps.length <= 1) return null;
    var largest = 0, anyKept = false;
    for (k = 1; k < comps.length; k++) {
      var C = comps[k];
      var touches = C.x0 < bandLine || C.y0 < bandLine || C.x1 >= w - bandLine || C.y1 >= h - bandLine;
      if (touches && C.inBand >= 0.85 * C.area) continue; // border remnant
      C.keep = true; anyKept = true;
      if (C.area > largest) largest = C.area;
    }
    if (!anyKept) return null;
    var minArea = Math.max(3, 0.002 * n, 0.04 * largest), total = 0;
    for (k = 1; k < comps.length; k++) {
      if (comps[k].keep && comps[k].area < minArea) comps[k].keep = false; // speck
      if (comps[k].keep) total += comps[k].area;
    }
    if (total < Math.max(10, 0.006 * n)) return null;

    var bx0 = w, by0 = h, bx1 = -1, by1 = -1;
    for (k = 1; k < comps.length; k++) {
      var K = comps[k];
      if (!K.keep) continue;
      if (K.x0 < bx0) bx0 = K.x0; if (K.x1 > bx1) bx1 = K.x1;
      if (K.y0 < by0) by0 = K.y0; if (K.y1 > by1) by1 = K.y1;
    }
    var bh = by1 - by0 + 1, bw = bx1 - bx0 + 1, L = Math.max(bh, bw);
    if (L < 0.18 * m) return null;
    var nh = Math.max(1, Math.floor(bh * 20 / L + 0.5));
    var nw = Math.max(1, Math.floor(bw * 20 / L + 0.5));

    // kept-ink crop -> area-resampled patch (nh x nw)
    var wx = areaWeights(bw, nw), wy = areaWeights(bh, nh);
    var tmp = new Float64Array(bh * nw); // horizontal pass
    for (y = 0; y < bh; y++) {
      var rowOff = (by0 + y) * w + bx0;
      for (x = 0; x < nw; x++) {
        var ws = wx[x], s = 0;
        for (k = 0; k < ws.length; k += 2) {
          var li = lab[rowOff + ws[k]];
          if (li && comps[li].keep) s += ws[k + 1];
        }
        tmp[y * nw + x] = s;
      }
    }
    var patch = new Float64Array(nh * nw), sum = 0, sy = 0, sx = 0;
    for (y = 0; y < nh; y++) {
      var wv = wy[y];
      for (x = 0; x < nw; x++) {
        var v = 0;
        for (k = 0; k < wv.length; k += 2) v += wv[k + 1] * tmp[wv[k] * nw + x];
        v = v < 0 ? 0 : (v > 1 ? 1 : v);
        patch[y * nw + x] = v;
        sum += v; sy += v * (y + 0.5); sx += v * (x + 0.5);
      }
    }
    // +1e-6 keeps exact .5 ties off the rounding boundary (same as the Python prep)
    var oy = Math.floor(14 - sy / sum + 0.5 + 1e-6), ox = Math.floor(14 - sx / sum + 0.5 + 1e-6);
    oy = Math.min(Math.max(oy, 0), 28 - nh);
    ox = Math.min(Math.max(ox, 0), 28 - nw);
    var out = new Float32Array(784);
    for (y = 0; y < nh; y++) for (x = 0; x < nw; x++) out[(oy + y) * 28 + ox + x] = patch[y * nw + x];
    return { x: out, ink: total / n };
  }

  // ------------------------------------------------------------------ predict

  function predict(x) {
    if (!layers) throw new Error('digits: model not loaded (call Digits.load first)');
    var h = x;
    for (var li = 0; li < layers.length; li++) {
      var Ly = layers[li], z = new Float32Array(Ly.n_out), W = Ly.W, nin = Ly.n_in;
      for (var o = 0; o < Ly.n_out; o++) {
        var s = Ly.b[o], off = o * nin;
        for (var i = 0; i < nin; i++) s += W[off + i] * h[i];
        z[o] = (Ly.act === 'relu' && s < 0) ? 0 : s;
      }
      h = z;
    }
    var mx = -Infinity, j, tot = 0;
    for (j = 0; j < h.length; j++) if (h[j] > mx) mx = h[j];
    var p = new Float32Array(h.length);
    for (j = 0; j < h.length; j++) { p[j] = Math.exp(h[j] - mx); tot += p[j]; }
    for (j = 0; j < h.length; j++) p[j] /= tot;
    return p;
  }

  root.Digits = { load: load, init: init, prep: prep, predict: predict };
})(typeof self !== 'undefined' ? self : this);
