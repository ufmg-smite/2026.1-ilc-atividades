#!/usr/bin/env python3
"""Train the small handwritten-digit MLP used in the browser by lib/digits/digits.js.

Purpose: read the 10 digits of a student ID ("matrícula"), written one digit per
printed box on scanned exam covers, entirely in the browser (plain JS inference).

Data: MNIST only (Y. LeCun, C. Cortes, C. Burges; CC BY-SA 3.0). The four idx
files are downloaded on first run into --data (default: ~/.cache/mnist). No other
data is used; in particular never train or tune on student scans (public repo).

Pipeline (must stay identical to Digits.prep in lib/digits/digits.js):
  every training image is re-rendered as a scanned "box" (random resolution,
  rotation +-12 deg, scale 0.85-1.15, shear, shift +-2 px, stroke thinner/thicker,
  slight blur, grey paper, grey ink, noise, occasional thin border remnants and
  specks) and then goes through `prep` -- the same function the browser runs --
  so the train and inference input distributions match.

Model: 784 -> 256 -> 128 -> 10, ReLU, softmax; numpy, Adam, dropout, fixed seeds.
Export: weights int8 with per-row float32 scales, biases float32, base64 in JSON.

Usage:
  /home/dap/miniconda3/bin/python3 pipeline/train_digits.py \
      [--data DIR] [--out lib/digits/digits-mlp.json] [--copies 5] [--epochs 20] \
      [--eval-boxes FILE]   # also write 40x40 MNIST-test boxes for the JS test
"""
import argparse
import base64
import gzip
import json
import os
import sys
import time
import urllib.request

for _v in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS"):
    os.environ.setdefault(_v, "4")  # small matrices: many BLAS threads only thrash

import cv2
import numpy as np

SEED = 1234
MNIST_URL = "https://storage.googleapis.com/cvdf-datasets/mnist/"
MNIST_FILES = {
    "xtr": "train-images-idx3-ubyte.gz", "ytr": "train-labels-idx1-ubyte.gz",
    "xte": "t10k-images-idx3-ubyte.gz", "yte": "t10k-labels-idx1-ubyte.gz",
}


# ---------------------------------------------------------------- data

def load_mnist(data_dir):
    os.makedirs(data_dir, exist_ok=True)
    out = {}
    for key, name in MNIST_FILES.items():
        path = os.path.join(data_dir, name)
        if not os.path.exists(path):
            print("downloading", name, file=sys.stderr)
            urllib.request.urlretrieve(MNIST_URL + name, path)
        with gzip.open(path, "rb") as f:
            raw = f.read()
        if key.startswith("x"):
            n = int.from_bytes(raw[4:8], "big")
            out[key] = np.frombuffer(raw, np.uint8, offset=16).reshape(n, 28, 28)
        else:
            out[key] = np.frombuffer(raw, np.uint8, offset=8).astype(np.int64)
    return out


# ---------------------------------------------------------------- prep
# Keep in sync with lib/digits/digits.js (same constants, same arithmetic).

def _otsu(hist, n):
    total = 0.0
    for i in range(256):
        total += i * hist[i]
    sum_b = 0.0
    w_b = 0
    best = -1.0
    thr = 127
    for t in range(256):
        w_b += hist[t]
        if w_b == 0:
            continue
        w_f = n - w_b
        if w_f == 0:
            break
        sum_b += t * hist[t]
        m_b = sum_b / w_b
        m_f = (total - sum_b) / w_f
        between = w_b * w_f * (m_b - m_f) ** 2
        if between > best:
            best = between
            thr = t
    return thr


def _percentile(hist, n, q):
    target = q * n
    c = 0
    for v in range(256):
        c += hist[v]
        if c >= target:
            return v
    return 255


def _area_matrix(m, n):
    """n x m matrix averaging source pixels [0,m) into n output pixels."""
    r = np.zeros((n, m), np.float64)
    step = m / n
    for i in range(n):
        a = i * step
        b = (i + 1) * step
        j0 = int(np.floor(a))
        j1 = min(m, int(np.ceil(b)))
        for j in range(j0, j1):
            ov = min(b, j + 1) - max(a, j)
            if ov > 0:
                r[i, j] = ov / step
    return r


def prep(gray):
    """gray: uint8 HxW, 255 = paper, 0 = ink. Returns (x[784] float32, ink) or None."""
    gray = np.asarray(gray, np.uint8)
    h, w = gray.shape
    n = h * w
    if h < 8 or w < 8:
        return None
    hist = np.bincount(gray.ravel(), minlength=256)
    paper = _percentile(hist, n, 0.5)
    dark = _percentile(hist, n, 0.02)
    if paper - dark < 60:
        return None
    thr = min(_otsu(hist, n), paper - 40)
    mask = (gray <= thr)

    # 1) clear straight border lines (rows/cols near an edge that are mostly ink)
    m = min(h, w)
    band_line = max(2, int(np.floor(0.08 * m + 0.5)))
    rows = mask.sum(axis=1)
    cols = mask.sum(axis=0)
    for r in list(range(band_line)) + list(range(h - band_line, h)):
        if rows[r] >= 0.6 * w:
            mask[r, :] = False
    for c in list(range(band_line)) + list(range(w - band_line, w)):
        if cols[c] >= 0.6 * h:
            mask[:, c] = False

    # 2) connected components (8-connectivity)
    ncomp, lab, stats, _ = cv2.connectedComponentsWithStats(mask.astype(np.uint8), connectivity=8)
    if ncomp <= 1:
        return None
    band = max(3, int(np.floor(0.15 * m + 0.5)))
    bandmask = np.zeros((h, w), bool)
    bandmask[:band, :] = True
    bandmask[h - band:, :] = True
    bandmask[:, :band] = True
    bandmask[:, w - band:] = True
    in_band = np.bincount(lab[bandmask], minlength=ncomp)
    area = stats[:, cv2.CC_STAT_AREA]
    x0 = stats[:, cv2.CC_STAT_LEFT]
    y0 = stats[:, cv2.CC_STAT_TOP]
    x1 = x0 + stats[:, cv2.CC_STAT_WIDTH] - 1
    y1 = y0 + stats[:, cv2.CC_STAT_HEIGHT] - 1
    keep = np.zeros(ncomp, bool)
    for k in range(1, ncomp):
        # "touches" the edge: within the line band (lines cleared above may have
        # detached a remnant from the very edge)
        touches = (x0[k] < band_line or y0[k] < band_line
                   or x1[k] >= w - band_line or y1[k] >= h - band_line)
        if touches and in_band[k] >= 0.85 * area[k]:
            continue  # border remnant
        keep[k] = True
    if not keep.any():
        return None
    largest = area[keep].max()
    min_area = max(3.0, 0.002 * n, 0.04 * largest)
    for k in range(1, ncomp):
        if keep[k] and area[k] < min_area:
            keep[k] = False  # speck
    total = int(area[keep].sum())
    if total < max(10.0, 0.006 * n):
        return None
    km = keep[lab]
    ys = np.nonzero(km.any(axis=1))[0]
    xs = np.nonzero(km.any(axis=0))[0]
    by0, by1, bx0, bx1 = ys[0], ys[-1], xs[0], xs[-1]
    bh = by1 - by0 + 1
    bw = bx1 - bx0 + 1
    L = max(bh, bw)
    if L < 0.18 * m:
        return None
    nh = max(1, int(np.floor(bh * 20.0 / L + 0.5)))
    nw = max(1, int(np.floor(bw * 20.0 / L + 0.5)))
    crop = km[by0:by1 + 1, bx0:bx1 + 1].astype(np.float64)
    patch = _area_matrix(bh, nh) @ crop @ _area_matrix(bw, nw).T
    patch = np.clip(patch, 0.0, 1.0)
    s = patch.sum()
    cy = float((patch.sum(axis=1) * (np.arange(nh) + 0.5)).sum() / s)
    cx = float((patch.sum(axis=0) * (np.arange(nw) + 0.5)).sum() / s)
    # +1e-6: exact .5 ties are common (symmetric shapes); keep them off the
    # rounding boundary so Python and JS (different summation order) agree
    oy = int(np.floor(14.0 - cy + 0.5 + 1e-6))
    ox = int(np.floor(14.0 - cx + 0.5 + 1e-6))
    oy = min(max(oy, 0), 28 - nh)
    ox = min(max(ox, 0), 28 - nw)
    out = np.zeros((28, 28), np.float32)
    out[oy:oy + nh, ox:ox + nw] = patch
    return out.ravel(), total / n


# ---------------------------------------------------------------- rendering

def _add_border(g, rng, prob_edge, ink_lo=40, ink_hi=170):
    h, w = g.shape
    for edge in range(4):
        if rng.random() >= prob_edge:
            continue
        t0 = int(rng.integers(1, 3))            # thickness at one end
        t1 = max(0, t0 + int(rng.integers(-1, 2)))  # slight skew
        val = rng.uniform(ink_lo, ink_hi)
        length = h if edge < 2 else w
        for i in range(length):
            t = int(round(t0 + (t1 - t0) * i / max(1, length - 1)))
            for d in range(t):
                if edge == 0:
                    g[i, d] = min(g[i, d], val)           # left
                elif edge == 1:
                    g[i, w - 1 - d] = min(g[i, w - 1 - d], val)  # right
                elif edge == 2:
                    g[d, i] = min(g[d, i], val)           # top
                else:
                    g[h - 1 - d, i] = min(g[h - 1 - d, i], val)  # bottom
    return g


def render_train(img28, rng):
    """Augmented MNIST digit rendered as a scanned box (uint8, 255 = paper)."""
    src = img28.astype(np.float32) / 255.0
    res = rng.uniform(1.2, 2.8)                   # scan pixels per MNIST pixel
    B = int(round(28 * res * rng.uniform(1.0, 1.3)))
    ang = np.deg2rad(rng.uniform(-12, 12))
    sc = rng.uniform(0.85, 1.15) * res
    sh = rng.uniform(-0.25, 0.25)
    asp = rng.uniform(0.9, 1.1)
    rot = np.array([[np.cos(ang), -np.sin(ang)], [np.sin(ang), np.cos(ang)]])
    lin = sc * rot @ np.array([[asp, sh], [0.0, 1.0 / asp]])
    shift = rng.uniform(-2, 2, size=2) * res
    c_src = np.array([13.5, 13.5])
    c_dst = np.array([(B - 1) / 2.0, (B - 1) / 2.0]) + shift
    t = c_dst - lin @ c_src
    M = np.hstack([lin, t[:, None]]).astype(np.float32)
    img = cv2.warpAffine(src, M, (B, B), flags=cv2.INTER_LINEAR, borderValue=0)
    # stroke thickness
    k = int(rng.integers(0, 5))
    ks = max(2, int(round(res)))
    ker = np.ones((ks, ks), np.uint8)
    if k == 0:
        img = cv2.erode(img, ker)
    elif k == 3:
        img = cv2.dilate(img, ker)
    elif k == 4:
        img = cv2.dilate(img, np.ones((ks + 1, ks + 1), np.uint8))
    sig = rng.uniform(0.0, 0.6) * res
    if sig > 0.3:
        img = cv2.GaussianBlur(img, (0, 0), sig)
    paper = rng.uniform(205, 255)
    ink = rng.uniform(0, 110)
    g = paper - (paper - ink) * np.clip(img, 0, 1)
    if rng.random() < 0.5:
        g = _add_border(g, rng, 0.4)
    if rng.random() < 0.2:                         # a few specks
        for _ in range(int(rng.integers(1, 4))):
            y, x = rng.integers(0, B, size=2)
            g[y:y + 2, x:x + 2] = min(paper - 90, 150)
    g = g + rng.normal(0, rng.uniform(0, 8), size=g.shape)
    return np.clip(np.round(g), 0, 255).astype(np.uint8)


def render_eval(img28, rng, B=40):
    """MNIST test digit as a plain 40x40 box with border remnants on some edges."""
    src = img28.astype(np.float32) / 255.0
    S = 34
    big = cv2.resize(src, (S, S), interpolation=cv2.INTER_LINEAR)
    img = np.zeros((B, B), np.float32)
    o = (B - S) // 2
    img[o:o + S, o:o + S] = big
    paper = rng.uniform(225, 250)
    ink = rng.uniform(20, 70)
    g = paper - (paper - ink) * np.clip(img, 0, 1)
    g = _add_border(g, rng, 0.35, 90, 180)       # 1-2 px grey remnants
    g = g + rng.normal(0, 3, size=g.shape)
    return np.clip(np.round(g), 0, 255).astype(np.uint8)


def render_blank(rng, B=40):
    g = np.full((B, B), rng.uniform(225, 250))
    g = _add_border(g, rng, 0.6, 90, 180)
    g = g + rng.normal(0, 4, size=g.shape)
    return np.clip(np.round(g), 0, 255).astype(np.uint8)


def prep_or_zero(g):
    r = prep(g)
    return (np.zeros(784, np.float32), False) if r is None else (r[0], True)


# ---------------------------------------------------------------- model

class MLP:
    def __init__(self, sizes, rng):
        self.W, self.b = [], []
        for i, o in zip(sizes[:-1], sizes[1:]):
            self.W.append((rng.standard_normal((o, i)) * np.sqrt(2.0 / i)).astype(np.float32))
            self.b.append(np.zeros(o, np.float32))

    def forward(self, x, train=False, rng=None, drop=0.0):
        acts, masks = [x], []
        h = x
        for li, (W, b) in enumerate(zip(self.W, self.b)):
            z = h @ W.T + b
            if li < len(self.W) - 1:
                h = np.maximum(z, 0)
                if train and drop > 0:
                    mk = (rng.random(h.shape, dtype=np.float32) >= drop).astype(np.float32) / np.float32(1 - drop)
                    h = h * mk
                    masks.append(mk)
                else:
                    masks.append(None)
                acts.append(h)
            else:
                h = z
        return h, acts, masks

    def predict(self, x, bs=4096):
        out = []
        for i in range(0, len(x), bs):
            out.append(self.forward(x[i:i + bs])[0].argmax(1))
        return np.concatenate(out)


def softmax(z):
    z = z - z.max(1, keepdims=True)
    e = np.exp(z)
    return e / e.sum(1, keepdims=True)


def train(X, y, Xv, yv, epochs, seed):
    rng = np.random.default_rng(seed)
    net = MLP([784, 256, 128, 10], rng)
    params = net.W + net.b
    m = [np.zeros_like(p) for p in params]
    v = [np.zeros_like(p) for p in params]
    b1, b2, eps, wd = 0.9, 0.999, 1e-8, 1e-5
    bs = 128
    steps_per = len(X) // bs
    total = epochs * steps_per
    step = 0
    lr0 = 1e-3
    for ep in range(epochs):
        t0 = time.time()
        perm = rng.permutation(len(X))
        loss_sum = 0.0
        for s in range(steps_per):
            idx = perm[s * bs:(s + 1) * bs]
            xb, yb = X[idx], y[idx]
            logits, acts, masks = net.forward(xb, True, rng, 0.2)
            p = softmax(logits)
            # label smoothing 0.05
            tgt = np.full_like(p, 0.05 / 10)
            tgt[np.arange(len(yb)), yb] += 0.95
            loss_sum += -np.sum(tgt * np.log(p + 1e-9)) / len(yb)
            d = (p - tgt) / len(yb)
            gW, gb = [None] * 3, [None] * 3
            for li in range(2, -1, -1):
                gW[li] = d.T @ acts[li] + wd * net.W[li]
                gb[li] = d.sum(0)
                if li > 0:
                    d = d @ net.W[li]
                    d = d * (acts[li] > 0)
                    if masks[li - 1] is not None:
                        d = d * masks[li - 1]
            grads = gW + gb
            step += 1
            lr = lr0 * 0.5 * (1 + np.cos(np.pi * step / total))
            for i, (pp, g) in enumerate(zip(params, grads)):
                m[i] = b1 * m[i] + (1 - b1) * g
                v[i] = b2 * v[i] + (1 - b2) * g * g
                mh = m[i] / (1 - b1 ** step)
                vh = v[i] / (1 - b2 ** step)
                pp -= (lr * mh / (np.sqrt(vh) + eps)).astype(np.float32)
        acc = (net.predict(Xv) == yv).mean()
        print(f"epoch {ep + 1}/{epochs} loss {loss_sum / steps_per:.4f} "
              f"test(prep) {acc * 100:.2f}% ({time.time() - t0:.0f}s)", file=sys.stderr)
    return net


def quantize(net):
    layers, qnet = [], MLP([784, 256, 128, 10], np.random.default_rng(0))
    for li, (W, b) in enumerate(zip(net.W, net.b)):
        scale = np.abs(W).max(1) / 127.0
        scale[scale == 0] = 1.0
        q = np.clip(np.round(W / scale[:, None]), -127, 127).astype(np.int8)
        qnet.W[li] = (q.astype(np.float32) * scale[:, None]).astype(np.float32)
        qnet.b[li] = b.copy()
        layers.append({
            "in": int(W.shape[1]), "out": int(W.shape[0]),
            "act": "relu" if li < len(net.W) - 1 else "softmax",
            "w_int8": base64.b64encode(q.tobytes()).decode(),
            "w_scale_f32": base64.b64encode(scale.astype("<f4").tobytes()).decode(),
            "b_f32": base64.b64encode(b.astype("<f4").tobytes()).decode(),
        })
    return layers, qnet


# ---------------------------------------------------------------- main

def _render_chunk(args):
    images, labels, seed_key = args
    rng = np.random.default_rng(np.random.SeedSequence(seed_key))
    X, Y = [], []
    for img, lab in zip(images, labels):
        r = prep(render_train(img, rng))
        if r is not None:
            X.append(r[0])
            Y.append(lab)
    return np.asarray(X, np.float32).reshape(-1, 784), np.asarray(Y, np.int64)


def build_set(images, labels, copies, seed, workers):
    """copies x len(images) augmented renders; deterministic (one seed per chunk)."""
    chunk = 2500
    tasks = [(images[i:i + chunk], labels[i:i + chunk], [seed, c, i])
             for c in range(copies) for i in range(0, len(images), chunk)]
    t0 = time.time()
    if workers > 1:
        import multiprocessing as mp
        with mp.get_context("fork").Pool(workers) as pool:
            res = pool.map(_render_chunk, tasks)
    else:
        res = [_render_chunk(t) for t in tasks]
    X = np.concatenate([r[0] for r in res])
    Y = np.concatenate([r[1] for r in res])
    print(f"  {len(X)} samples ({time.time() - t0:.0f}s)", file=sys.stderr)
    return X, Y


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default=os.path.expanduser("~/.cache/mnist"))
    ap.add_argument("--out", default=os.path.join(here, "..", "lib", "digits", "digits-mlp.json"))
    ap.add_argument("--copies", type=int, default=5)
    ap.add_argument("--epochs", type=int, default=20)
    ap.add_argument("--workers", type=int, default=max(1, (os.cpu_count() or 2) - 2))
    ap.add_argument("--cache", default=None, help="optional .npz cache of the augmented set")
    ap.add_argument("--eval-boxes", default=None,
                    help="write rendered 40x40 MNIST-test boxes + blanks here (binary) for the JS test")
    a = ap.parse_args()

    d = load_mnist(a.data)
    if a.cache and os.path.exists(a.cache):
        z = np.load(a.cache)
        X, Y = z["X"], z["Y"]
    else:
        print("rendering augmented training set ...", file=sys.stderr)
        X, Y = build_set(d["xtr"], d["ytr"], a.copies, SEED, a.workers)
        if a.cache:
            np.savez(a.cache, X=X, Y=Y)
    # plain MNIST test images, through prep (28x28, paper/ink inverted)
    Xv = np.stack([prep_or_zero(255 - im)[0] for im in d["xte"]])
    yv = d["yte"]

    net = train(X, Y, Xv, yv, a.epochs, SEED)
    layers, qnet = quantize(net)

    acc_f = (net.predict(Xv) == yv).mean()
    acc_q = (qnet.predict(Xv) == yv).mean()
    # boxed rendering of the test set (same as the JS test)
    rng = np.random.default_rng(SEED + 7)
    boxes = [render_eval(im, rng) for im in d["xte"]]
    blanks = [render_blank(rng) for _ in range(200)]
    Xb = np.stack([prep_or_zero(b)[0] for b in boxes])
    acc_box = (qnet.predict(Xb) == yv).mean()
    blank_ok = sum(prep(b) is None for b in blanks)
    pred = qnet.predict(Xb)
    conf = np.zeros((10, 10), int)
    for t, p in zip(yv, pred):
        conf[t, p] += 1
    print(f"MNIST test via prep: float {acc_f * 100:.2f}%  int8 {acc_q * 100:.2f}%", file=sys.stderr)
    print(f"MNIST test as 40x40 boxes with border remnants (int8): {acc_box * 100:.2f}%", file=sys.stderr)
    print(f"blank boxes -> null: {blank_ok}/{len(blanks)}", file=sys.stderr)
    print("confusion (rows=true, cols=pred):\n" + str(conf), file=sys.stderr)

    model = {
        "format": "digits-mlp-int8-v1",
        "input": "28x28 from Digits.prep, row-major, 0..1 (1 = ink)",
        "data": "MNIST (LeCun, Cortes, Burges), CC BY-SA 3.0",
        "test_accuracy": {"mnist_prep_float": round(float(acc_f), 4),
                          "mnist_prep_int8": round(float(acc_q), 4),
                          "mnist_boxes40_int8": round(float(acc_box), 4)},
        "layers": layers,
    }
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    with open(a.out, "w") as f:
        json.dump(model, f, separators=(",", ":"))
    print("wrote", a.out, os.path.getsize(a.out), "bytes", file=sys.stderr)

    if a.eval_boxes:
        # layout: u32 count, u32 B, then count*(B*B) bytes, then count label bytes (255 = blank)
        allb = boxes + blanks
        labs = list(yv) + [255] * len(blanks)
        with open(a.eval_boxes, "wb") as f:
            f.write(np.array([len(allb), 40], "<u4").tobytes())
            f.write(np.stack(allb).astype(np.uint8).tobytes())
            f.write(np.array(labs, np.uint8).tobytes())
            np.save(a.eval_boxes + ".pyprobs.npy",
                    softmax(np.concatenate([qnet.forward(Xb)[0]])).astype(np.float32))
        print("wrote", a.eval_boxes, file=sys.stderr)


if __name__ == "__main__":
    main()
