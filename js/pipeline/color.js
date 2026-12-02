// pipeline/color.js
// Step 2: color separation.
//
// Runs inside the Web Worker (see js/worker.js). Written as a "module function" so the same source
// can be loaded as a normal <script> (for testing) and copied into the worker with Function.toString().
//
// Pipeline:
//   1. resize to the working resolution (only ever smaller; detail below ~0.1 mm cannot be stitched)
//   2. sRGB -> CIE Lab (perceptual distances)
//   3. smoothing in mm (removes stipple, paper grain, JPEG noise)
//   4. gradient -> keep only "flat" pixels for the histogram (edge pixels create fake in-between colors)
//   5. 3D Lab histogram of flat pixels -> weighted k-means -> merge similar colors
//   6. assign every pixel to the nearest palette color, then a majority filter to remove specks
//   Tones mode replaces 5 with lightness levels (multi-level Otsu, thresholds can be dragged).

(self.EVTModules = self.EVTModules || []).push(function colorModule(EVT) {
  "use strict";

  // ---------------------------------------------------------------------------
  // Color conversion
  // ---------------------------------------------------------------------------
  const SRGB_TO_LINEAR = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    SRGB_TO_LINEAR[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }
  const XN = 0.95047, YN = 1.0, ZN = 1.08883;
  const EPS = 216 / 24389, KAPPA = 24389 / 27;

  function fLab(t) {
    return t > EPS ? Math.cbrt(t) : (KAPPA * t + 16) / 116;
  }

  function rgbToLab(r, g, b) {
    const R = SRGB_TO_LINEAR[r], G = SRGB_TO_LINEAR[g], B = SRGB_TO_LINEAR[b];
    const x = (R * 0.4124564 + G * 0.3575761 + B * 0.1804375) / XN;
    const y = (R * 0.2126729 + G * 0.7151522 + B * 0.072175) / YN;
    const z = (R * 0.0193339 + G * 0.119192 + B * 0.9503041) / ZN;
    const fx = fLab(x), fy = fLab(y), fz = fLab(z);
    return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
  }

  function labToRgb(L, a, b) {
    const fy = (L + 16) / 116;
    const fx = fy + a / 500;
    const fz = fy - b / 200;
    const inv = (f) => (f * f * f > EPS ? f * f * f : (116 * f - 16) / KAPPA);
    const x = inv(fx) * XN, y = inv(fy) * YN, z = inv(fz) * ZN;
    let R = x * 3.2404542 + y * -1.5371385 + z * -0.4985314;
    let G = x * -0.969266 + y * 1.8760108 + z * 0.041556;
    let B = x * 0.0556434 + y * -0.2040259 + z * 1.0572252;
    const enc = (c) => {
      c = Math.min(1, Math.max(0, c));
      c = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
      return Math.round(c * 255);
    };
    return [enc(R), enc(G), enc(B)];
  }

  // RGBA bytes -> three Float32 Lab planes. Transparent pixels are composited on white.
  function rgbaToLabPlanes(rgba, n) {
    const L = new Float32Array(n), A = new Float32Array(n), B = new Float32Array(n);
    // Cache per 15-bit color: photos have many repeated colors, this saves most of the cbrt calls.
    const cache = new Map();
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      let r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
      const alpha = rgba[p + 3];
      if (alpha < 255) {
        const t = alpha / 255;
        r = Math.round(r * t + 255 * (1 - t));
        g = Math.round(g * t + 255 * (1 - t));
        b = Math.round(b * t + 255 * (1 - t));
      }
      const key = (r << 16) | (g << 8) | b;
      let lab = cache.get(key);
      if (!lab) {
        lab = rgbToLab(r, g, b);
        if (cache.size < 400000) cache.set(key, lab);
      }
      L[i] = lab[0]; A[i] = lab[1]; B[i] = lab[2];
    }
    return { L, A, B };
  }

  // ---------------------------------------------------------------------------
  // Resampling (area average, downscale only)
  // ---------------------------------------------------------------------------
  function areaWeights(srcSize, dstSize) {
    const scale = srcSize / dstSize;
    const out = [];
    for (let d = 0; d < dstSize; d++) {
      const s0 = d * scale, s1 = (d + 1) * scale;
      const i0 = Math.floor(s0), i1 = Math.min(srcSize - 1, Math.ceil(s1) - 1);
      const idx = [], w = [];
      for (let i = i0; i <= i1; i++) {
        const cover = Math.min(s1, i + 1) - Math.max(s0, i);
        if (cover > 1e-6) { idx.push(i); w.push(cover / scale); }
      }
      out.push({ idx, w });
    }
    return out;
  }

  function resizeRGBA(rgba, w, h, nw, nh) {
    if (nw === w && nh === h) return rgba;
    const wx = areaWeights(w, nw), wy = areaWeights(h, nh);
    const tmp = new Float32Array(nw * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < nw; x++) {
        const { idx, w: ww } = wx[x];
        let r = 0, g = 0, b = 0, a = 0;
        for (let k = 0; k < idx.length; k++) {
          const p = (y * w + idx[k]) * 4, f = ww[k];
          r += rgba[p] * f; g += rgba[p + 1] * f; b += rgba[p + 2] * f; a += rgba[p + 3] * f;
        }
        const q = (y * nw + x) * 4;
        tmp[q] = r; tmp[q + 1] = g; tmp[q + 2] = b; tmp[q + 3] = a;
      }
    }
    const out = new Uint8ClampedArray(nw * nh * 4);
    for (let y = 0; y < nh; y++) {
      const { idx, w: ww } = wy[y];
      for (let x = 0; x < nw; x++) {
        let r = 0, g = 0, b = 0, a = 0;
        for (let k = 0; k < idx.length; k++) {
          const p = (idx[k] * nw + x) * 4, f = ww[k];
          r += tmp[p] * f; g += tmp[p + 1] * f; b += tmp[p + 2] * f; a += tmp[p + 3] * f;
        }
        const q = (y * nw + x) * 4;
        out[q] = r; out[q + 1] = g; out[q + 2] = b; out[q + 3] = a;
      }
    }
    return out;
  }

  // Upscaling with a Catmull-Rom (bicubic) filter. Used for low-resolution images: thin features
  // (grass blades, whiskers, fine lines) get smooth, tapering edges instead of 1-pixel stairs, so they
  // survive color separation as thin shapes with pointed tips.
  function cubicWeights(t) {
    const t2 = t * t, t3 = t2 * t;
    return [
      -0.5 * t3 + t2 - 0.5 * t,
      1.5 * t3 - 2.5 * t2 + 1,
      -1.5 * t3 + 2 * t2 + 0.5 * t,
      0.5 * t3 - 0.5 * t2,
    ];
  }
  function upscaleRGBA(rgba, w, h, nw, nh) {
    const sx = w / nw, sy = h / nh;
    // horizontal pass
    const tmp = new Float32Array(nw * h * 4);
    const xi = new Int32Array(nw * 4), xw = new Float32Array(nw * 4);
    for (let x = 0; x < nw; x++) {
      const fx = (x + 0.5) * sx - 0.5, x0 = Math.floor(fx);
      const wts = cubicWeights(fx - x0);
      for (let k = 0; k < 4; k++) { xi[x * 4 + k] = Math.min(w - 1, Math.max(0, x0 - 1 + k)); xw[x * 4 + k] = wts[k]; }
    }
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < nw; x++) {
        let r = 0, g = 0, b = 0, a = 0;
        for (let k = 0; k < 4; k++) {
          const p = (y * w + xi[x * 4 + k]) * 4, f = xw[x * 4 + k];
          r += rgba[p] * f; g += rgba[p + 1] * f; b += rgba[p + 2] * f; a += rgba[p + 3] * f;
        }
        const q = (y * nw + x) * 4;
        tmp[q] = r; tmp[q + 1] = g; tmp[q + 2] = b; tmp[q + 3] = a;
      }
    }
    // vertical pass
    const out = new Uint8ClampedArray(nw * nh * 4);
    for (let y = 0; y < nh; y++) {
      const fy = (y + 0.5) * sy - 0.5, y0 = Math.floor(fy);
      const wts = cubicWeights(fy - y0);
      const ys = [0, 1, 2, 3].map((k) => Math.min(h - 1, Math.max(0, y0 - 1 + k)));
      for (let x = 0; x < nw; x++) {
        let r = 0, g = 0, b = 0, a = 0;
        for (let k = 0; k < 4; k++) {
          const p = (ys[k] * nw + x) * 4, f = wts[k];
          r += tmp[p] * f; g += tmp[p + 1] * f; b += tmp[p + 2] * f; a += tmp[p + 3] * f;
        }
        const q = (y * nw + x) * 4;
        out[q] = r; out[q + 1] = g; out[q + 2] = b; out[q + 3] = a;
      }
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Gaussian blur approximated by three box blurs (cost does not depend on radius)
  // ---------------------------------------------------------------------------
  function boxesForGauss(sigma, n) {
    const wIdeal = Math.sqrt((12 * sigma * sigma) / n + 1);
    let wl = Math.floor(wIdeal);
    if (wl % 2 === 0) wl--;
    const wu = wl + 2;
    const mIdeal = (12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4);
    const m = Math.round(mIdeal);
    const sizes = [];
    for (let i = 0; i < n; i++) sizes.push(i < m ? wl : wu);
    return sizes;
  }

  function boxBlurH(src, dst, w, h, r) {
    const iarr = 1 / (r + r + 1);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      const fv = src[row];
      let val = (r + 1) * fv;
      for (let j = 0; j < r; j++) val += src[row + Math.min(j, w - 1)];
      for (let x = 0; x < w; x++) {
        val += src[row + Math.min(x + r, w - 1)] - (x - r - 1 >= 0 ? src[row + x - r - 1] : fv);
        dst[row + x] = val * iarr;
      }
    }
  }

  function boxBlurV(src, dst, w, h, r) {
    const iarr = 1 / (r + r + 1);
    for (let x = 0; x < w; x++) {
      const fv = src[x];
      let val = (r + 1) * fv;
      for (let j = 0; j < r; j++) val += src[Math.min(j, h - 1) * w + x];
      for (let y = 0; y < h; y++) {
        val += src[Math.min(y + r, h - 1) * w + x] - (y - r - 1 >= 0 ? src[(y - r - 1) * w + x] : fv);
        dst[y * w + x] = val * iarr;
      }
    }
  }

  function gaussianBlur(plane, w, h, sigma) {
    if (!(sigma > 0.3)) return plane.slice();
    const boxes = boxesForGauss(sigma, 3);
    let a = plane.slice();
    let b = new Float32Array(plane.length);
    for (const size of boxes) {
      const r = (size - 1) / 2;
      boxBlurH(a, b, w, h, r);
      boxBlurV(b, a, w, h, r);
    }
    return a;
  }

  // ---------------------------------------------------------------------------
  // Edge-preserving smoothing: Domain Transform, recursive filter (Gastal & Oliveira 2011).
  // Smooths inside areas (fur blotches, uneven shading) but stops at real edges, so colors do not
  // bleed across a boundary and no "ring" of in-between color forms along it.
  //   sigmaS: how far to smooth, in pixels
  //   sigmaR: edge sensitivity in ΔE: steps in color much bigger than this are treated as edges
  // Cost is linear in the number of pixels, independent of sigmaS.
  // ---------------------------------------------------------------------------
  // guide (optional): edges are taken from this image instead of the input (joint filtering)
  const DT_Q = 8; // color differences are quantised to 1/8 ΔE for a lookup table of weights
  const DT_MAX = 4095;
  function edgeAwareSmooth(L, A, B, w, h, sigmaS, sigmaR, iterations, guide) {
    iterations = iterations || 3;
    const n = w * h;
    const outL = L.slice(), outA = A.slice(), outB = B.slice();
    if (!(sigmaS > 0.5)) return { L: outL, A: outA, B: outB };
    const ratio = sigmaS / Math.max(1, sigmaR);
    const G = guide || { L, A, B };
    const gL = G.L, gA = G.A, gB = G.B;
    // Color step between neighbours in the guide, horizontal and vertical (quantised)
    const qH = new Uint16Array(n), qV = new Uint16Array(n);
    for (let y = 0; y < h; y++) {
      for (let x = 1; x < w; x++) {
        const i = y * w + x;
        const d = Math.abs(gL[i] - gL[i - 1]) + Math.abs(gA[i] - gA[i - 1]) + Math.abs(gB[i] - gB[i - 1]);
        qH[i] = Math.min(DT_MAX, Math.round(d * DT_Q));
      }
    }
    for (let i = w; i < n; i++) {
      const d = Math.abs(gL[i] - gL[i - w]) + Math.abs(gA[i] - gA[i - w]) + Math.abs(gB[i] - gB[i - w]);
      qV[i] = Math.min(DT_MAX, Math.round(d * DT_Q));
    }
    const planes = [outL, outA, outB];
    const lut = new Float32Array(DT_MAX + 1);
    for (let it = 0; it < iterations; it++) {
      const sigmaH = (sigmaS * Math.sqrt(3) * Math.pow(2, iterations - (it + 1))) / Math.sqrt(Math.pow(4, iterations) - 1);
      const lnA = -Math.SQRT2 / sigmaH;
      // weight = a^(1 + ratio * diff)
      for (let q = 0; q <= DT_MAX; q++) lut[q] = Math.exp(lnA * (1 + (ratio * q) / DT_Q));
      for (const P of planes) {
        // horizontal: left->right, right->left
        for (let y = 0; y < h; y++) {
          const row = y * w;
          for (let x = 1; x < w; x++) { const i = row + x; P[i] += lut[qH[i]] * (P[i - 1] - P[i]); }
          for (let x = w - 2; x >= 0; x--) { const i = row + x; P[i] += lut[qH[i + 1]] * (P[i + 1] - P[i]); }
        }
        // vertical: top->bottom, bottom->top
        for (let i = w; i < n; i++) P[i] += lut[qV[i]] * (P[i - w] - P[i]);
        for (let i = n - w - 1; i >= 0; i--) P[i] += lut[qV[i + w]] * (P[i + w] - P[i]);
      }
    }
    return { L: outL, A: outA, B: outB };
  }

  // ---------------------------------------------------------------------------
  // Flow smoothing ("follow strokes"): blur only ALONG the local direction of texture, never across it.
  // Grass blades, hair, wood grain and brush strokes alternate light and dark along their length; plain
  // color separation cuts them into dashes and blobs. Smoothing along the stroke joins each blade into
  // one long shape while neighbouring blades stay apart.
  //   lengthPx: how far to smooth along the stroke (half length, in pixels)
  //   rhoPx:    size of the area used to measure the direction
  // Direction comes from the structure tensor; where there is no clear direction the blur is shorter.
  // ---------------------------------------------------------------------------
  function flowSmooth(L, A, B, w, h, lengthPx, rhoPx) {
    const n = w * h;
    if (!(lengthPx >= 1)) return { L: L.slice(), A: A.slice(), B: B.slice() };
    // structure tensor from all three channels
    const J11 = new Float32Array(n), J12 = new Float32Array(n), J22 = new Float32Array(n);
    for (const P of [L, A, B]) {
      for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
          const i = y * w + x;
          const gx = (P[i - w + 1] + 2 * P[i + 1] + P[i + w + 1] - P[i - w - 1] - 2 * P[i - 1] - P[i + w - 1]) / 8;
          const gy = (P[i + w - 1] + 2 * P[i + w] + P[i + w + 1] - P[i - w - 1] - 2 * P[i - w] - P[i - w + 1]) / 8;
          J11[i] += gx * gx; J12[i] += gx * gy; J22[i] += gy * gy;
        }
      }
    }
    const S11 = gaussianBlur(J11, w, h, rhoPx), S12 = gaussianBlur(J12, w, h, rhoPx), S22 = gaussianBlur(J22, w, h, rhoPx);
    const tx = new Float32Array(n), ty = new Float32Array(n), reach = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const a = S11[i], b = S12[i], c = S22[i];
      const tr = a + c, det = Math.sqrt((a - c) * (a - c) + 4 * b * b);
      const l1 = (tr + det) / 2, l2 = (tr - det) / 2;
      // tangent = eigenvector of the smaller eigenvalue (along the stroke)
      let vx = b, vy = l2 - a;
      if (Math.abs(vx) + Math.abs(vy) < 1e-9) { vx = l2 - c; vy = b; }
      if (Math.abs(vx) + Math.abs(vy) < 1e-9) { vx = 1; vy = 0; }
      const len = Math.hypot(vx, vy);
      tx[i] = vx / len; ty[i] = vy / len;
      const anis = tr > 1e-6 ? (l1 - l2) / (l1 + l2 + 1e-6) : 0;
      reach[i] = lengthPx * Math.min(1, anis * 1.5); // clear direction: full length
    }
    const steps = Math.ceil(lengthPx);
    const sample = (P, x, y) => {
      x = Math.min(w - 1.001, Math.max(0, x)); y = Math.min(h - 1.001, Math.max(0, y));
      const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0, i = y0 * w + x0;
      return (P[i] * (1 - fx) + P[i + 1] * fx) * (1 - fy) + (P[i + w] * (1 - fx) + P[i + w + 1] * fx) * fy;
    };
    const out = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
    const planes = [L, A, B];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const r = reach[i];
        if (r < 0.75) { out[0][i] = L[i]; out[1][i] = A[i]; out[2][i] = B[i]; continue; }
        const sig2 = 2 * (r / 2) * (r / 2);
        let wsum = 0, s0 = 0, s1 = 0, s2 = 0;
        // follow the flow in both directions (re-reading the direction at every step: curved strokes)
        for (const dir of [1, -1]) {
          let px = x, py = y, dx = tx[i] * dir, dy = ty[i] * dir;
          for (let k = dir === 1 ? 0 : 1; k <= steps && k <= r; k++) {
            if (k > 0) {
              const j = (Math.round(py) | 0) * w + (Math.round(px) | 0);
              let nx = tx[j], ny = ty[j];
              if (nx * dx + ny * dy < 0) { nx = -nx; ny = -ny; }
              dx = nx; dy = ny;
              px += dx; py += dy;
              if (px < 0 || py < 0 || px > w - 1 || py > h - 1) break;
            }
            const wt = Math.exp(-(k * k) / sig2);
            s0 += sample(planes[0], px, py) * wt; s1 += sample(planes[1], px, py) * wt; s2 += sample(planes[2], px, py) * wt;
            wsum += wt;
          }
        }
        out[0][i] = s0 / wsum; out[1][i] = s1 / wsum; out[2][i] = s2 / wsum;
      }
    }
    return { L: out[0], A: out[1], B: out[2] };
  }

  // ---------------------------------------------------------------------------
  // Rolling guidance filter (Zhang et al. 2014) built on the domain transform above.
  //   1. a Gaussian blur of size sigmaS wipes out every structure smaller than that
  //      (stipple dots, fur strands, blotches, grain)
  //   2. the ORIGINAL image is then filtered again and again using the previous result as the guide:
  //      only edges that survive in the guide (large shapes) are kept, and they come back sharp.
  // Result: calm areas, crisp outlines, no band of in-between color, soft shading kept.
  // ---------------------------------------------------------------------------
  function rollingGuidanceSmooth(L, A, B, w, h, sigmaS, sigmaR, rounds) {
    rounds = rounds || 4;
    if (!(sigmaS > 0.5)) return { L: L.slice(), A: A.slice(), B: B.slice() };
    let guide = { L: gaussianBlur(L, w, h, sigmaS), A: gaussianBlur(A, w, h, sigmaS), B: gaussianBlur(B, w, h, sigmaS) };
    for (let r = 0; r < rounds; r++) {
      guide = edgeAwareSmooth(L, A, B, w, h, sigmaS, sigmaR, 2, guide);
    }
    return guide;
  }

  // ---------------------------------------------------------------------------
  // Ring removal. A boundary between two areas still has a thin band of in-between color. When the
  // palette has a color close to that blend (e.g. lavender between cream and blue), the band becomes
  // a ring around the shape. For each pixel on an edge, walk across the edge (along the gradient) to
  // the calm area on each side. If the pixel's color is a blend of those two sides, it joins the side
  // it is closer to, so the boundary becomes one clean cut. Real thin lines are not a blend of their
  // two sides (an orange line between cream and cream) and stay.
  // ---------------------------------------------------------------------------
  function removeEdgeRings(labels, L, A, B, w, h, palette, grad, flatLimit, maxWalk) {
    const out = Uint8Array.from(labels);
    const k = palette.length;
    if (k < 3) return out;
    maxWalk = maxWalk || 8;
    const P = [L, A, B];
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        if (grad[i] <= flatLimit) continue;
        // gradient direction from the channel with the strongest change
        let gx = 0, gy = 0, best = -1;
        for (const C of P) {
          const cx = C[i + 1] - C[i - 1], cy = C[i + w] - C[i - w];
          const m = cx * cx + cy * cy;
          if (m > best) { best = m; gx = cx; gy = cy; }
        }
        const len = Math.hypot(gx, gy);
        if (len < 1e-6) continue;
        const dx = gx / len, dy = gy / len;
        const side = (sign) => {
          for (let s = 1; s <= maxWalk; s++) {
            const xx = Math.round(x + sign * dx * s), yy = Math.round(y + sign * dy * s);
            if (xx < 0 || yy < 0 || xx >= w || yy >= h) return -1;
            const q = yy * w + xx;
            if (grad[q] <= flatLimit) return labels[q];
          }
          return -1;
        };
        const s1 = side(1), s2 = side(-1);
        const j = labels[i];
        if (s1 < 0 || s2 < 0 || s1 === s2 || j === s1 || j === s2) continue;
        const pa = palette[s1], pb = palette[s2];
        if (deltaE(pa, pb) < 12) continue;
        if (!isBlendOf(palette[j], pa, pb, 0.05)) continue;
        const c = [L[i], A[i], B[i]];
        out[i] = deltaE(c, pa) <= deltaE(c, pb) ? s1 : s2;
      }
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Transition bands. Where one color fades into another over a few millimetres (stipple thinning
  // out over a background, soft fur edges), the fade becomes its own narrow band of in-between color
  // around the shape. An area is treated as such a band when it
  //   - is narrow (average width = 2 x area / border length, below maxWidthPx),
  //   - touches mainly two other colors a and b (each at least 20 % of its border),
  //   - and its color is a blend of a and b.
  // Its pixels then go to a or b, whichever color they are closer to, which places one clean cut in
  // the middle of the fade. Wide areas (a real grey shadow) and locked colors are left alone.
  // ---------------------------------------------------------------------------
  function dissolveBlendBands(labels, L, A, B, w, h, palette, locked, maxWidthPx) {
    const n = w * h, k = palette.length;
    if (k < 3) return labels;
    const region = new Int32Array(n).fill(-1);
    const stack = new Int32Array(n);
    const out = Uint8Array.from(labels);
    const border = new Float64Array(k);
    let changed = 0;
    for (let s0 = 0; s0 < n; s0++) {
      if (region[s0] >= 0) continue;
      const j = labels[s0];
      // flood fill this area, counting its border against each other color
      const pixels = [];
      let top = 0;
      stack[top++] = s0;
      region[s0] = s0;
      border.fill(0);
      let perimeter = 0;
      while (top > 0) {
        const p = stack[--top];
        pixels.push(p);
        const x = p % w;
        const nb = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p >= w ? p - w : -1, p < n - w ? p + w : -1];
        for (const q of nb) {
          if (q < 0) continue;
          if (labels[q] === j) {
            if (region[q] < 0) { region[q] = s0; stack[top++] = q; }
          } else {
            border[labels[q]]++;
            perimeter++;
          }
        }
      }
      if (locked && locked[j]) continue;
      if (perimeter === 0) continue;
      const width = (2 * pixels.length) / perimeter;
      if (width > maxWidthPx) continue;
      // two main neighbouring colors
      let a = -1, b = -1;
      for (let c = 0; c < k; c++) {
        if (c === j) continue;
        if (a < 0 || border[c] > border[a]) { b = a; a = c; }
        else if (b < 0 || border[c] > border[b]) b = c;
      }
      if (a < 0 || b < 0) continue;
      if (border[a] < 0.2 * perimeter || border[b] < 0.2 * perimeter) continue;
      if (deltaE(palette[a], palette[b]) < 12) continue;
      if (!isOpticalBlend(palette[j], palette[a], palette[b], 0.2)) continue;
      const pa = palette[a], pb = palette[b];
      for (const p of pixels) {
        const c = [L[p], A[p], B[p]];
        out[p] = deltaE(c, pa) <= deltaE(c, pb) ? a : b;
        changed++;
      }
    }
    return changed ? out : labels;
  }

  // ---------------------------------------------------------------------------
  // Gradient magnitude (Sobel on all three Lab channels)
  // ---------------------------------------------------------------------------
  function gradientMagnitude(L, A, B, w, h) {
    const g = new Float32Array(w * h);
    const planes = [L, A, B];
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        let sum = 0;
        for (const P of planes) {
          const gx = P[i - w + 1] + 2 * P[i + 1] + P[i + w + 1] - P[i - w - 1] - 2 * P[i - 1] - P[i + w - 1];
          const gy = P[i + w - 1] + 2 * P[i + w] + P[i + w + 1] - P[i - w - 1] - 2 * P[i - w] - P[i - w + 1];
          sum += gx * gx + gy * gy;
        }
        g[i] = Math.sqrt(sum) / 8;
      }
    }
    return g;
  }

  function percentile(arr, p, sampleStep) {
    const step = sampleStep || Math.max(1, Math.floor(arr.length / 200000));
    const sample = [];
    for (let i = 0; i < arr.length; i += step) sample.push(arr[i]);
    sample.sort((a, b) => a - b);
    return sample[Math.min(sample.length - 1, Math.floor(p * sample.length))];
  }

  // ---------------------------------------------------------------------------
  // Lab histogram of flat pixels
  // ---------------------------------------------------------------------------
  const L_STEP = 2.5, AB_STEP = 3, AB_OFF = 128;
  const NL = Math.ceil(101 / L_STEP), NAB = Math.ceil(256 / AB_STEP);

  function labHistogram(L, A, B, mask) {
    const size = NL * NAB * NAB;
    const count = new Float64Array(size);
    const sumL = new Float64Array(size), sumA = new Float64Array(size), sumB = new Float64Array(size);
    for (let i = 0; i < L.length; i++) {
      if (mask && !mask[i]) continue;
      const li = Math.min(NL - 1, Math.max(0, Math.floor(L[i] / L_STEP)));
      const ai = Math.min(NAB - 1, Math.max(0, Math.floor((A[i] + AB_OFF) / AB_STEP)));
      const bi = Math.min(NAB - 1, Math.max(0, Math.floor((B[i] + AB_OFF) / AB_STEP)));
      const k = (li * NAB + ai) * NAB + bi;
      count[k]++; sumL[k] += L[i]; sumA[k] += A[i]; sumB[k] += B[i];
    }
    const pts = [], wts = [];
    for (let k = 0; k < size; k++) {
      if (count[k] > 0) {
        pts.push(sumL[k] / count[k], sumA[k] / count[k], sumB[k] / count[k]);
        wts.push(count[k]);
      }
    }
    return { points: Float32Array.from(pts), weights: Float64Array.from(wts) };
  }

  // ---------------------------------------------------------------------------
  // Weighted k-means on histogram bins (deterministic)
  // ---------------------------------------------------------------------------
  function mulberry32(seed) {
    return function () {
      seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function dist2(p, i, c, j) {
    const dl = p[i] - c[j], da = p[i + 1] - c[j + 1], db = p[i + 2] - c[j + 2];
    return dl * dl + da * da + db * db;
  }

  // fixed: array of [L,a,b] that stay where they are (locked / picked colors)
  function kmeans(points, weights, k, fixed, seed) {
    const n = weights.length;
    fixed = fixed || [];
    k = Math.max(k, fixed.length);
    if (n === 0) return { centers: fixed.map((c) => c.slice()), weights: fixed.map(() => 0) };
    const rand = mulberry32(seed || 12345);
    const C = new Float64Array(k * 3);
    fixed.forEach((c, j) => { C[j * 3] = c[0]; C[j * 3 + 1] = c[1]; C[j * 3 + 2] = c[2]; });

    // k-means++ seeding, weighted by bin counts
    const d2 = new Float64Array(n).fill(Infinity);
    let chosen = fixed.length;
    if (chosen === 0) {
      let best = 0;
      for (let i = 1; i < n; i++) if (weights[i] > weights[best]) best = i;
      C[0] = points[best * 3]; C[1] = points[best * 3 + 1]; C[2] = points[best * 3 + 2];
      chosen = 1;
    }
    for (let j = 0; j < chosen; j++) {
      for (let i = 0; i < n; i++) d2[i] = Math.min(d2[i], dist2(points, i * 3, C, j * 3));
    }
    while (chosen < k) {
      let total = 0;
      for (let i = 0; i < n; i++) total += d2[i] * weights[i];
      if (total <= 0) break;
      let r = rand() * total, pick = n - 1;
      for (let i = 0; i < n; i++) { r -= d2[i] * weights[i]; if (r <= 0) { pick = i; break; } }
      C[chosen * 3] = points[pick * 3]; C[chosen * 3 + 1] = points[pick * 3 + 1]; C[chosen * 3 + 2] = points[pick * 3 + 2];
      for (let i = 0; i < n; i++) d2[i] = Math.min(d2[i], dist2(points, i * 3, C, chosen * 3));
      chosen++;
    }
    k = chosen;

    const assign = new Int32Array(n);
    const W = new Float64Array(k);
    for (let iter = 0; iter < 30; iter++) {
      let moved = 0;
      for (let i = 0; i < n; i++) {
        let best = 0, bd = Infinity;
        for (let j = 0; j < k; j++) {
          const d = dist2(points, i * 3, C, j * 3);
          if (d < bd) { bd = d; best = j; }
        }
        if (assign[i] !== best) { assign[i] = best; moved++; }
      }
      const S = new Float64Array(k * 3);
      W.fill(0);
      for (let i = 0; i < n; i++) {
        const j = assign[i], w = weights[i];
        S[j * 3] += points[i * 3] * w; S[j * 3 + 1] += points[i * 3 + 1] * w; S[j * 3 + 2] += points[i * 3 + 2] * w;
        W[j] += w;
      }
      for (let j = fixed.length; j < k; j++) {
        if (W[j] > 0) { C[j * 3] = S[j * 3] / W[j]; C[j * 3 + 1] = S[j * 3 + 1] / W[j]; C[j * 3 + 2] = S[j * 3 + 2] / W[j]; }
      }
      if (iter > 0 && moved === 0) break;
    }
    const centers = [], cw = [];
    for (let j = 0; j < k; j++) {
      if (W[j] > 0 || j < fixed.length) { centers.push([C[j * 3], C[j * 3 + 1], C[j * 3 + 2]]); cw.push(W[j]); }
    }
    return { centers, weights: cw };
  }

  function deltaE(a, b) {
    const dl = a[0] - b[0], da = a[1] - b[1], db = a[2] - b[2];
    return Math.sqrt(dl * dl + da * da + db * db);
  }

  // Merge clusters bottom-up.
  //   mode "auto":  merge while the two closest colors are closer than `similarity` (ΔE)
  //   mode "count": merge until `target` colors remain
  // Merge cost favours keeping small-but-distinct colors (eyes, highlights): cost = ΔE * (small share)^0.25
  function mergeClusters(centers, weights, opts) {
    const items = centers.map((c, i) => ({ c: c.slice(), w: weights[i], locked: i < (opts.lockedCount || 0) }));
    const total = items.reduce((s, it) => s + it.w, 0) || 1;
    function cost(a, b) {
      const share = Math.min(a.w, b.w) / total;
      return deltaE(a.c, b.c) * Math.pow(Math.max(share, 1e-6), 0.25);
    }
    for (;;) {
      if (opts.mode === "count" && items.length <= opts.target) break;
      let bi = -1, bj = -1, best = Infinity, bestDE = Infinity;
      for (let i = 0; i < items.length; i++) {
        for (let j = i + 1; j < items.length; j++) {
          if (items[i].locked && items[j].locked) continue;
          const de = deltaE(items[i].c, items[j].c);
          const c = opts.mode === "auto" ? de : cost(items[i], items[j]);
          if (c < best) { best = c; bi = i; bj = j; bestDE = de; }
        }
      }
      if (bi < 0) break;
      if (opts.mode === "auto" && bestDE >= opts.similarity) break;
      const a = items[bi], b = items[bj];
      let merged;
      if (a.locked) merged = { c: a.c, w: a.w + b.w, locked: true };
      else if (b.locked) merged = { c: b.c, w: a.w + b.w, locked: true };
      else {
        const w = a.w + b.w || 1;
        merged = {
          c: [(a.c[0] * a.w + b.c[0] * b.w) / w, (a.c[1] * a.w + b.c[1] * b.w) / w, (a.c[2] * a.w + b.c[2] * b.w) / w],
          w: a.w + b.w,
          locked: false,
        };
      }
      items.splice(bj, 1);
      items[bi] = merged;
    }
    // Auto mode: drop tiny clusters unless they are clearly different from everything else
    if (opts.mode === "auto") {
      for (let i = items.length - 1; i >= 0; i--) {
        const it = items[i];
        if (it.locked || items.length <= 2) continue;
        if (it.w / total >= (opts.minShare || 0.002)) continue;
        let nearest = Infinity;
        for (let j = 0; j < items.length; j++) if (j !== i) nearest = Math.min(nearest, deltaE(it.c, items[j].c));
        if (nearest < (opts.distinctDE || 25)) items.splice(i, 1);
      }
    }
    return items;
  }

  // ---------------------------------------------------------------------------
  // Assignment + cleanup
  // ---------------------------------------------------------------------------
  function assignNearest(L, A, B, palette) {
    const n = L.length, k = palette.length;
    const labels = new Uint8Array(n);
    const pl = palette.map((p) => p[0]), pa = palette.map((p) => p[1]), pb = palette.map((p) => p[2]);
    for (let i = 0; i < n; i++) {
      let best = 0, bd = Infinity;
      const l = L[i], a = A[i], b = B[i];
      for (let j = 0; j < k; j++) {
        const dl = l - pl[j], da = a - pa[j], db = b - pb[j];
        const d = dl * dl + da * da + db * db;
        if (d < bd) { bd = d; best = j; }
      }
      labels[i] = best;
    }
    return labels;
  }

  // Edge pixels are usually a blend of the two colors on either side of the edge. Their nearest
  // palette color can be an unrelated third color (grey-ish blend of brown and cream -> light blue),
  // which leaves a dotted line of wrong color along edges. For every pixel that does not match its
  // color well, try to explain it as a blend of two colors found around it; if that fits better,
  // give it the closer of those two colors. Real thin lines match their own color well and stay.
  function refineEdgeLabels(labels, L, A, B, w, h, palette, tolerance) {
    const k = palette.length;
    if (k < 3) return labels;
    tolerance = tolerance || 5;
    const out = Uint8Array.from(labels);
    const present = new Uint8Array(k);
    const list = new Int32Array(k);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const j = labels[i];
        const c = [L[i], A[i], B[i]];
        const dj = deltaE(c, palette[j]);
        if (dj <= tolerance) continue;
        // colors in the 5x5 neighbourhood
        present.fill(0);
        let n = 0;
        for (let dy = -2; dy <= 2; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= h) continue;
          for (let dx = -2; dx <= 2; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= w) continue;
            const q = labels[yy * w + xx];
            if (!present[q]) { present[q] = 1; list[n++] = q; }
          }
        }
        if (n < 2) continue;
        let best = -1, bestRes = dj * 0.7;
        for (let a = 0; a < n; a++) {
          const pa = palette[list[a]];
          for (let b = a + 1; b < n; b++) {
            const pb = palette[list[b]];
            const ab0 = pb[0] - pa[0], ab1 = pb[1] - pa[1], ab2 = pb[2] - pa[2];
            const len2 = ab0 * ab0 + ab1 * ab1 + ab2 * ab2;
            if (len2 < 1) continue;
            let t = ((c[0] - pa[0]) * ab0 + (c[1] - pa[1]) * ab1 + (c[2] - pa[2]) * ab2) / len2;
            t = Math.min(1, Math.max(0, t));
            const r0 = pa[0] + t * ab0 - c[0], r1 = pa[1] + t * ab1 - c[1], r2 = pa[2] + t * ab2 - c[2];
            const res = Math.sqrt(r0 * r0 + r1 * r1 + r2 * r2);
            // If the current color itself lies between a and b (a real middle tone, e.g. in photos),
            // the pixel is consistent with it: leave it.
            if (res < bestRes && list[a] !== j && list[b] !== j && !isBlendOf(palette[j], pa, pb)) {
              bestRes = res; best = t < 0.5 ? list[a] : list[b];
            }
          }
        }
        if (best >= 0) out[i] = best;
      }
    }
    return out;
  }

  function assignByLightness(L, thresholds) {
    const labels = new Uint8Array(L.length);
    for (let i = 0; i < L.length; i++) {
      let band = 0;
      while (band < thresholds.length && L[i] >= thresholds[band]) band++;
      labels[i] = band;
    }
    return labels;
  }

  // Majority (mode) filter: each pixel takes the most common label of its 3x3 neighbourhood
  // when that label wins clearly. Removes isolated specks without moving real edges much.
  function majorityFilter(labels, w, h, k, passes) {
    let src = Uint8Array.from(labels), dst = new Uint8Array(labels.length);
    const counts = new Uint8Array(Math.max(k, 1));
    for (let pass = 0; pass < passes; pass++) {
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = y * w + x;
          counts.fill(0);
          for (let dy = -1; dy <= 1; dy++) {
            const yy = Math.min(h - 1, Math.max(0, y + dy));
            for (let dx = -1; dx <= 1; dx++) {
              const xx = Math.min(w - 1, Math.max(0, x + dx));
              counts[src[yy * w + xx]]++;
            }
          }
          const own = counts[src[i]];
          let best = src[i], bc = own;
          for (let j = 0; j < k; j++) if (counts[j] > bc) { bc = counts[j]; best = j; }
          // Change when a clear majority disagrees, or when the pixel is (almost) alone:
          // 2 or fewer of its own color in 3x3.
          let change = bc >= 5 || (own <= 2 && bc >= 3);
          // ...but never cut a thin line: if the pixel has its own color on two opposite sides
          // (left+right, up+down or a diagonal pair) it is part of a line (grass blade, whisker)
          if (change && own >= 3 && x > 0 && y > 0 && x < w - 1 && y < h - 1) {
            const c = src[i];
            if ((src[i - 1] === c && src[i + 1] === c) || (src[i - w] === c && src[i + w] === c) ||
                (src[i - w - 1] === c && src[i + w + 1] === c) || (src[i - w + 1] === c && src[i + w - 1] === c)) {
              change = false;
            }
          }
          dst[i] = change ? best : src[i];
        }
      }
      const t = src; src = dst; dst = t;
    }
    return src;
  }

  function labelAreas(labels, k) {
    const a = new Float64Array(k);
    for (let i = 0; i < labels.length; i++) a[labels[i]]++;
    return Array.from(a, (v) => v / labels.length);
  }

  // Mean Lab color of each label (used for Tones mode and for merged colors)
  function labelMeans(labels, L, A, B, k) {
    const s = new Float64Array(k * 3), c = new Float64Array(k);
    for (let i = 0; i < labels.length; i++) {
      const j = labels[i];
      s[j * 3] += L[i]; s[j * 3 + 1] += A[i]; s[j * 3 + 2] += B[i]; c[j]++;
    }
    const out = [];
    for (let j = 0; j < k; j++) out.push(c[j] ? [s[j * 3] / c[j], s[j * 3 + 1] / c[j], s[j * 3 + 2] / c[j]] : [50, 0, 0]);
    return out;
  }

  // ---------------------------------------------------------------------------
  // Lightness histogram (for the histogram view and Tones mode)
  // ---------------------------------------------------------------------------
  function lightnessHistogram(L, A, B, mask, bins) {
    bins = bins || 100;
    const count = new Float64Array(bins), sa = new Float64Array(bins), sb = new Float64Array(bins);
    for (let i = 0; i < L.length; i++) {
      if (mask && !mask[i]) continue;
      const k = Math.min(bins - 1, Math.max(0, Math.floor((L[i] / 100) * bins)));
      count[k]++; sa[k] += A[i]; sb[k] += B[i];
    }
    const colors = [];
    for (let k = 0; k < bins; k++) {
      const l = ((k + 0.5) / bins) * 100;
      colors.push(labToRgb(l, count[k] ? sa[k] / count[k] : 0, count[k] ? sb[k] / count[k] : 0));
    }
    return { bins, counts: Array.from(count), colors };
  }

  // Multi-level Otsu on a histogram: returns `levels - 1` thresholds in L units (0..100)
  function multiOtsu(counts, levels) {
    const n = counts.length;
    levels = Math.max(2, Math.min(levels, 8));
    const P = new Float64Array(n + 1), S = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) { P[i + 1] = P[i] + counts[i]; S[i + 1] = S[i] + counts[i] * i; }
    // between-class score of bins [a, b)
    const score = (a, b) => { const w = P[b] - P[a]; if (w <= 0) return 0; const m = S[b] - S[a]; return (m * m) / w; };
    // DP: best[c][i] = best score splitting bins [0,i) into c classes
    const best = [], arg = [];
    for (let c = 0; c <= levels; c++) { best.push(new Float64Array(n + 1).fill(-Infinity)); arg.push(new Int32Array(n + 1)); }
    best[0][0] = 0;
    for (let c = 1; c <= levels; c++) {
      for (let i = c; i <= n; i++) {
        for (let j = c - 1; j < i; j++) {
          if (best[c - 1][j] === -Infinity) continue;
          const v = best[c - 1][j] + score(j, i);
          if (v > best[c][i]) { best[c][i] = v; arg[c][i] = j; }
        }
      }
    }
    const cuts = [];
    let i = n;
    for (let c = levels; c > 1; c--) { i = arg[c][i]; cuts.unshift(i); }
    return cuts.map((b) => (b / n) * 100);
  }

  // ---------------------------------------------------------------------------
  // Texture estimate -> automatic smoothing
  // Measures how much fine texture (stipple, paper grain, noise) the image has:
  // the 75th percentile of |L - blur(L)|. Clean graphics ~0.4, photos ~0.5-1, paper texture ~2.5,
  // stipple ~5.6. Returned as a blur sigma in working pixels.
  // ---------------------------------------------------------------------------
  function estimateSmoothingPx(L, w, h) {
    const blurred = gaussianBlur(L, w, h, 2);
    const d = new Float32Array(L.length);
    for (let i = 0; i < d.length; i++) d[i] = Math.abs(L[i] - blurred[i]);
    const texture = percentile(d, 0.75);
    return { texture, sigmaPx: Math.min(3, Math.max(0.5, 0.35 * texture)) };
  }

  // Is color c (roughly) a blend of colors a and b? Edge pixels between two areas look like this.
  // margin: how close to either end the blend may be (0.1 = between 10 % and 90 %)
  // relTol: allowed distance from the a-b line, as a share of the a-b distance (min 6 ΔE)
  function isBlendOf(c, a, b, margin, relTol) {
    margin = margin == null ? 0.1 : margin;
    relTol = relTol == null ? 0.15 : relTol;
    const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const len2 = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2];
    if (len2 < 1) return false;
    const t = ((c[0] - a[0]) * ab[0] + (c[1] - a[1]) * ab[1] + (c[2] - a[2]) * ab[2]) / len2;
    if (t < margin || t > 1 - margin) return false;
    const p = [a[0] + t * ab[0], a[1] + t * ab[1], a[2] + t * ab[2]];
    return deltaE(c, p) < Math.max(6, relTol * Math.sqrt(len2));
  }

  // Transition pixels: anti-aliased edge pixels whose color lies BETWEEN the colors on their two
  // sides (orange | dark red | black). They are not real colors of the design, so they are left out
  // of the palette and take the label of the nearer side. A thin line is darker or lighter than
  // BOTH sides (not between them), so lines are never treated as transitions.
  // grad/calm: sides must have a gradient below `calm` (ΔE per pixel).
  // Returns Int32Array: index of the side pixel to copy the label from, or -1.
  function edgeTransitions(L, A, B, w, h, maxD, minContrast, grad, calm) {
    const n = w * h, side = new Int32Array(n).fill(-1);
    const dirs = [[1, 0], [0, 1], [1, 1], [1, -1]];
    const min2 = minContrast * minContrast;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const cl = L[i], ca = A[i], cb = B[i];
        let best = -1, bestLen = 0;
        for (const [dx, dy] of dirs) {
          for (let d = 1; d <= maxD; d++) {
            const x0 = x - dx * d, y0 = y - dy * d, x1 = x + dx * d, y1 = y + dy * d;
            if (x0 < 0 || x1 < 0 || x0 >= w || x1 >= w || y0 < 0 || y1 < 0 || y0 >= h || y1 >= h) break;
            const i0 = y0 * w + x0, i1 = y1 * w + x1;
            // both sides must be calm (flat color areas, as in illustrations); in photos the
            // in-between colors are usually real (soft focus, texture), so they are kept
            if (grad && (grad[i0] > calm || grad[i1] > calm)) continue;
            const abL = L[i1] - L[i0], abA = A[i1] - A[i0], abB = B[i1] - B[i0];
            const len2 = abL * abL + abA * abA + abB * abB;
            if (len2 < min2 || len2 <= bestLen) continue;
            const t = ((cl - L[i0]) * abL + (ca - A[i0]) * abA + (cb - B[i0]) * abB) / len2;
            if (t < 0.08 || t > 0.92) continue;
            const pl = L[i0] + t * abL - cl, pa = A[i0] + t * abA - ca, pb = B[i0] + t * abB - cb;
            const off = Math.sqrt(pl * pl + pa * pa + pb * pb), len = Math.sqrt(len2);
            let ok = off < Math.max(5, 0.18 * len);
            if (!ok && off < 0.5 * len) {
              // sRGB anti-aliasing mixes in linear light: curved path in Lab
              ok = isOpticalBlend([cl, ca, cb], [L[i0], A[i0], B[i0]], [L[i1], A[i1], B[i1]], 0.2);
            }
            if (ok) { best = t < 0.5 ? i0 : i1; bestLen = len2; }
          }
        }
        side[i] = best;
      }
    }
    return side;
  }

  // Give transition pixels the label of their nearer side (following up to 4 hops)
  function relabelTransitions(labels, side) {
    const out = Uint8Array.from(labels);
    for (let i = 0; i < out.length; i++) {
      let j = side[i];
      if (j < 0) continue;
      for (let hop = 0; hop < 4 && side[j] >= 0 && side[j] !== i; hop++) j = side[j];
      out[i] = labels[j];
    }
    return out;
  }

  // Optical blend: dots or fibres of two colors seen together mix in LINEAR light, not along a
  // straight line in Lab. Is c (Lab) close to some mix of a and b (Lab) in linear light?
  // Measured on the samples: real fades are 9-13 % of the a-b distance off the mix line, a saturated
  // orange line between cream and brown is 49 % off. Threshold 20 % (at least 6 ΔE).
  function toLinear(lab) {
    const rgb = labToRgb(lab[0], lab[1], lab[2]);
    return rgb.map((v) => SRGB_TO_LINEAR[v]);
  }
  function isOpticalBlend(c, a, b, maxShare) {
    maxShare = maxShare == null ? 0.2 : maxShare;
    const A = toLinear(a), Bv = toLinear(b), X = toLinear(c);
    const ab = [Bv[0] - A[0], Bv[1] - A[1], Bv[2] - A[2]];
    const len2 = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2];
    if (len2 < 1e-6) return false;
    let t = ((X[0] - A[0]) * ab[0] + (X[1] - A[1]) * ab[1] + (X[2] - A[2]) * ab[2]) / len2;
    if (t < 0.05 || t > 0.95) return false;
    const enc = (v) => {
      v = Math.min(1, Math.max(0, v));
      return Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055));
    };
    const mix = rgbToLab(enc(A[0] + t * ab[0]), enc(A[1] + t * ab[1]), enc(A[2] + t * ab[2]));
    return deltaE(c, mix) < Math.max(6, maxShare * deltaE(a, b));
  }

  // Colors whose pixels sit mostly on edges AND that look like a blend of two other colors
  // are halos (e.g. the light ring around white stars on olive). Returns their indexes.
  function findHaloColors(labels, edgeMask, palette, locked) {
    const k = palette.length;
    const total = new Float64Array(k), onEdge = new Float64Array(k);
    for (let i = 0; i < labels.length; i++) { total[labels[i]]++; if (edgeMask[i]) onEdge[labels[i]]++; }
    const halos = [];
    for (let j = 0; j < k; j++) {
      if (locked[j] || total[j] === 0) continue;
      if (onEdge[j] / total[j] < 0.55) continue;
      let blend = false;
      for (let a = 0; a < k && !blend; a++) {
        if (a === j || halos.includes(a)) continue;
        for (let b = a + 1; b < k && !blend; b++) {
          if (b === j || halos.includes(b)) continue;
          if (isBlendOf(palette[j], palette[a], palette[b])) blend = true;
        }
      }
      if (blend) halos.push(j);
    }
    return halos;
  }

  EVT.color = {
    estimateSmoothingPx, isBlendOf, edgeTransitions, relabelTransitions, findHaloColors, refineEdgeLabels, edgeAwareSmooth, rollingGuidanceSmooth, flowSmooth, removeEdgeRings, dissolveBlendBands, isOpticalBlend,
    rgbToLab, labToRgb, rgbaToLabPlanes, resizeRGBA, upscaleRGBA, gaussianBlur, gradientMagnitude, percentile,
    labHistogram, kmeans, mergeClusters, deltaE, assignNearest, assignByLightness, majorityFilter,
    labelAreas, labelMeans, lightnessHistogram, multiOtsu,
  };
});
