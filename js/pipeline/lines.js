// pipeline/lines.js
// Step 5: thin, long shapes become real lines (open paths with a stroke width) instead of
// narrow closed shapes. For embroidery a line is a run stitch or a narrow satin column; in
// Illustrator it is a stroked path.
//
//   1. Thin parts: pixels in parts of a color narrower than "Max Line Width" (opening, as in Cleanup).
//   2. Centre line: each thin part is thinned to a 1-pixel skeleton (Zhang-Suen), the skeleton is
//      split into branches at junctions, and short side spurs are dropped.
//   3. Joining: branch ends that meet at a junction, or are separated by a short gap (a stem broken
//      into dashes in a low-resolution image), are joined when they point at each other and their
//      colors are close. The longer piece decides the color.
//   4. Kept lines: long compared with their width (a sharp petal tip is narrow but short, so it stays
//      an area) and at least "Min Length".
//   5. The pixels under a kept line go to the neighbouring areas, so the areas close up underneath
//      and the line lies on top (like a running stitch on top of the fill).
//
// Coordinates are in working pixels on the pixel-corner grid (pixel centre = x + 0.5), the same
// grid as vectorize.js.

(self.EVTModules = self.EVTModules || []).push(function linesModule(EVT) {
  "use strict";

  const N8 = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];

  // ---------------------------------------------------------------------------
  // Thin parts, grouped into components (8-connected, same color)
  // ---------------------------------------------------------------------------
  function thinComponents(labels, thin, w, h) {
    const comp = new Int32Array(w * h).fill(-1);
    const comps = [];
    const stack = [];
    for (let i = 0; i < comp.length; i++) {
      if (!thin[i] || comp[i] >= 0) continue;
      const id = comps.length, c = labels[i];
      const pix = [];
      comp[i] = id; stack.push(i);
      while (stack.length) {
        const p = stack.pop();
        pix.push(p);
        const x = p % w, y = (p - x) / w;
        for (const [dx, dy] of N8) {
          const xx = x + dx, yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
          const q = yy * w + xx;
          if (thin[q] && comp[q] < 0 && labels[q] === c) { comp[q] = id; stack.push(q); }
        }
      }
      comps.push({ label: c, pix });
    }
    return { comp, comps };
  }

  // ---------------------------------------------------------------------------
  // Zhang-Suen thinning of all components at once (a pixel only sees pixels of its own component)
  // ---------------------------------------------------------------------------
  function skeletonize(comp, comps, w, h) {
    const sk = new Uint8Array(w * h);
    for (const c of comps) for (const p of c.pix) sk[p] = 1;
    let active = [];
    for (const c of comps) for (const p of c.pix) active.push(p);
    const nb = new Uint8Array(8);
    for (let iter = 0; iter < 200; iter++) {
      let changed = false;
      for (let pass = 0; pass < 2; pass++) {
        const del = [];
        for (const p of active) {
          if (!sk[p]) continue;
          const x = p % w, y = (p - x) / w, id = comp[p];
          // P2..P9 clockwise from north (outside the image or another component = 0)
          const up = y > 0, dn = y < h - 1, lf = x > 0, rt = x < w - 1;
          const g = (q) => (sk[q] && comp[q] === id ? 1 : 0);
          nb[0] = up ? g(p - w) : 0; nb[1] = up && rt ? g(p - w + 1) : 0; nb[2] = rt ? g(p + 1) : 0;
          nb[3] = dn && rt ? g(p + w + 1) : 0; nb[4] = dn ? g(p + w) : 0; nb[5] = dn && lf ? g(p + w - 1) : 0;
          nb[6] = lf ? g(p - 1) : 0; nb[7] = up && lf ? g(p - w - 1) : 0;
          let B = 0, A = 0;
          for (let k = 0; k < 8; k++) { B += nb[k]; if (!nb[k] && nb[(k + 1) % 8]) A++; }
          if (B < 2 || B > 6 || A !== 1) continue;
          if (pass === 0) {
            if (nb[0] && nb[2] && nb[4]) continue;
            if (nb[2] && nb[4] && nb[6]) continue;
          } else {
            if (nb[0] && nb[2] && nb[6]) continue;
            if (nb[0] && nb[4] && nb[6]) continue;
          }
          del.push(p);
        }
        for (const p of del) sk[p] = 0;
        if (del.length) changed = true;
      }
      if (!changed) break;
      active = active.filter((p) => sk[p]);
    }
    return sk;
  }

  // ---------------------------------------------------------------------------
  // Skeleton -> branches (pixel lists between end points and junctions).
  // Diagonal steps are only used when there is no 4-neighbour route (m-adjacency), so a staircase
  // does not look like a junction.
  // ---------------------------------------------------------------------------
  function skeletonBranches(sk, comp, w, h) {
    const n = w * h;
    const neighbours = (p) => {
      const x = p % w, y = (p - x) / w, id = comp[p];
      const out = [];
      const ok = (xx, yy) => xx >= 0 && yy >= 0 && xx < w && yy < h && sk[yy * w + xx] && comp[yy * w + xx] === id;
      for (const [dx, dy] of N8) {
        const xx = x + dx, yy = y + dy;
        if (!ok(xx, yy)) continue;
        if (dx !== 0 && dy !== 0 && (ok(x + dx, y) || ok(x, y + dy))) continue; // reachable via a 4-step
        out.push(yy * w + xx);
      }
      return out;
    };
    const deg = new Uint8Array(n);
    const pts = [];
    for (let p = 0; p < n; p++) if (sk[p]) { deg[p] = neighbours(p).length; pts.push(p); }
    const usedEdge = new Set();
    const key = (a, b) => (a < b ? a * n + b : b * n + a);
    const branches = [];
    const walk = (start, next) => {
      const path = [start];
      let prev = start, cur = next;
      usedEdge.add(key(start, next));
      for (;;) {
        path.push(cur);
        if (deg[cur] !== 2) break;
        const nbs = neighbours(cur);
        const nx = nbs[0] === prev ? nbs[1] : nbs[0];
        if (nx === undefined || usedEdge.has(key(cur, nx))) break;
        usedEdge.add(key(cur, nx));
        prev = cur; cur = nx;
      }
      return path;
    };
    // from end points and junctions
    for (const p of pts) {
      if (deg[p] === 2) continue;
      if (deg[p] === 0) { branches.push([p]); continue; }
      for (const q of neighbours(p)) if (!usedEdge.has(key(p, q))) branches.push(walk(p, q));
    }
    // closed loops (all degree 2)
    for (const p of pts) {
      if (deg[p] !== 2) continue;
      const nbs = neighbours(p);
      if (!usedEdge.has(key(p, nbs[0]))) branches.push(walk(p, nbs[0]));
    }
    return { branches, deg };
  }

  // ---------------------------------------------------------------------------
  // Main
  //   labels: final color map; paletteLab: [[L,a,b]...]
  //   opts: { maxWidthPx, minLengthPx, joinGapPx, joinAngleDeg, joinDeltaE }
  // Returns { labels (areas with the line pixels given to their neighbours), lines, stats }
  //   lines: [{ label, widthPx, lengthPx, pts: [x0,y0,x1,y1,...] }]
  // ---------------------------------------------------------------------------
  function detectLines(labels, w, h, paletteLab, opts) {
    const CL = EVT.cleanup;
    const k = paletteLab.length;
    const maxW = Math.max(1, opts.maxWidthPx);
    const minLen = Math.max(2, opts.minLengthPx || 0);
    const gap = Math.max(0, opts.joinGapPx || 0);
    const cosJoin = Math.cos(((opts.joinAngleDeg || 35) * Math.PI) / 180);
    const joinDE = opts.joinDeltaE == null ? 30 : opts.joinDeltaE;

    const dist = CL.distanceToOtherColor(labels, w, h);
    const thin = CL.findThinPixels(labels, w, h, maxW / 2);
    // a part of one or two pixels cannot be a line
    const { comp, comps } = thinComponents(labels, thin, w, h);
    const sk = skeletonize(comp, comps, w, h);
    const { branches } = skeletonBranches(sk, comp, w, h);

    // segment = branch with points (pixel centres), width samples, color
    let segs = [];
    for (const b of branches) {
      if (!b.length) continue;
      const id = comp[b[0]];
      const pts = [];
      const widths = [];
      for (const p of b) {
        const x = p % w, y = (p - x) / w;
        pts.push(x + 0.5, y + 0.5);
        widths.push(Math.max(1, 2 * dist[p]));
      }
      segs.push({ comp: id, label: comps[id].label, pts, widths, branchPix: b });
    }

    // drop short side spurs: a branch with a free end that is shorter than the line is wide
    const lengthOf = (pts) => {
      let L = 0;
      for (let i = 2; i < pts.length; i += 2) L += Math.hypot(pts[i] - pts[i - 2], pts[i + 1] - pts[i - 1]);
      return L;
    };
    const median = (a) => { const s = a.slice().sort((x, y) => x - y); return s[s.length >> 1] || 1; };
    {
      // how many branches end at each skeleton pixel
      const ends = new Map();
      for (const s of segs) {
        const a = s.branchPix[0], b = s.branchPix[s.branchPix.length - 1];
        ends.set(a, (ends.get(a) || 0) + 1);
        ends.set(b, (ends.get(b) || 0) + 1);
      }
      segs = segs.filter((s) => {
        const a = s.branchPix[0], b = s.branchPix[s.branchPix.length - 1];
        const freeA = ends.get(a) === 1, freeB = ends.get(b) === 1;
        const atJunction = (freeA && !freeB) || (freeB && !freeA);
        if (!atJunction) return true;
        return lengthOf(s.pts) >= 1.5 * median(s.widths) + 1;
      });
    }
    for (const s of segs) { s.length = lengthOf(s.pts); s.wMed = median(s.widths); }

    // -------------------------------------------------------------------------
    // Join ends that meet or face each other across a short gap
    // -------------------------------------------------------------------------
    const dE = (a, b) => Math.hypot(paletteLab[a][0] - paletteLab[b][0], paletteLab[a][1] - paletteLab[b][1], paletteLab[a][2] - paletteLab[b][2]);
    const endInfo = (s, which) => {
      const P = s.pts, n = P.length / 2;
      const i = which === 0 ? 0 : n - 1;
      const x = P[i * 2], y = P[i * 2 + 1];
      // direction out of the end, measured over about two line widths
      const reach = Math.max(3, 2 * s.wMed);
      let j = i, L = 0;
      const step = which === 0 ? 1 : -1;
      while (j + step >= 0 && j + step < n && L < reach) {
        L += Math.hypot(P[(j + step) * 2] - P[j * 2], P[(j + step) * 2 + 1] - P[j * 2 + 1]);
        j += step;
      }
      let dx = x - P[j * 2], dy = y - P[j * 2 + 1];
      const dl = Math.hypot(dx, dy);
      if (dl > 1e-9) { dx /= dl; dy /= dl; } else { dx = dy = 0; }
      return { x, y, dx, dy };
    };
    for (let round = 0; round < 12; round++) {
      const ends = [];
      segs.forEach((s, si) => {
        if (!s.endCache) s.endCache = [endInfo(s, 0), s.pts.length > 2 ? endInfo(s, 1) : null];
        const e0 = s.endCache[0], e1 = s.endCache[1];
        ends.push({ si, which: 0, x: e0.x, y: e0.y, dx: e0.dx, dy: e0.dy });
        if (e1) ends.push({ si, which: 1, x: e1.x, y: e1.y, dx: e1.dx, dy: e1.dy });
      });
      // spatial hash
      const cell = Math.max(2, gap + 1.5);
      const grid = new Map();
      ends.forEach((e, ei) => {
        const kx = Math.floor(e.x / cell), ky = Math.floor(e.y / cell);
        const kk = kx * 65536 + ky;
        if (!grid.has(kk)) grid.set(kk, []);
        grid.get(kk).push(ei);
      });
      const cand = [];
      ends.forEach((a, ai) => {
        const kx = Math.floor(a.x / cell), ky = Math.floor(a.y / cell);
        for (let gx = kx - 1; gx <= kx + 1; gx++) {
          for (let gy = ky - 1; gy <= ky + 1; gy++) {
            const list = grid.get(gx * 65536 + gy);
            if (!list) continue;
            for (const bi of list) {
              if (bi <= ai) continue;
              const b = ends[bi];
              if (a.si === b.si) continue;
              // after the first round only pairs involving a changed piece can be new
              if (round > 0 && !segs[a.si].fresh && !segs[b.si].fresh) continue;
              const vx = b.x - a.x, vy = b.y - a.y, d = Math.hypot(vx, vy);
              const touching = d <= 1.5;
              if (!touching && d > gap) continue;
              const sa = segs[a.si], sb = segs[b.si];
              if (sa.label !== sb.label && dE(sa.label, sb.label) > joinDE) continue;
              // the two ends must continue each other: opposite directions, and (across a gap)
              // both pointing at the other end
              const opp = -(a.dx * b.dx + a.dy * b.dy);
              if (opp < cosJoin) continue;
              if (!touching) {
                const ca = (a.dx * vx + a.dy * vy) / d, cb = -(b.dx * vx + b.dy * vy) / d;
                if (ca < cosJoin || cb < cosJoin) continue;
              }
              // wide and thin pieces only join when their widths are similar
              const wa = sa.wMed, wb = sb.wMed;
              if (Math.max(wa, wb) > 2.5 * Math.min(wa, wb) + 1) continue;
              cand.push({ ai, bi, cost: d + 4 * (1 - opp) * Math.max(wa, wb) });
            }
          }
        }
      });
      if (!cand.length) break;
      cand.sort((p, q) => p.cost - q.cost);
      const usedEnd = new Uint8Array(ends.length), usedSeg = new Uint8Array(segs.length);
      const merged = [];
      for (const s of segs) s.fresh = false;
      for (const c of cand) {
        const a = ends[c.ai], b = ends[c.bi];
        if (usedEnd[c.ai] || usedEnd[c.bi] || usedSeg[a.si] || usedSeg[b.si]) {
          // lost to a better pair this round: look again next round
          segs[a.si].fresh = segs[b.si].fresh = true;
          continue;
        }
        usedEnd[c.ai] = usedEnd[c.bi] = 1;
        usedSeg[a.si] = usedSeg[b.si] = 1;
        merged.push([a, b]);
      }
      const rev = (s) => {
        const P = [];
        for (let i = s.pts.length - 2; i >= 0; i -= 2) P.push(s.pts[i], s.pts[i + 1]);
        return { ...s, pts: P, widths: s.widths.slice().reverse() };
      };
      const next = segs.filter((_, i) => !usedSeg[i]);
      for (const [a, b] of merged) {
        // orient: ...A end] + [B end...
        let A = segs[a.si], B = segs[b.si];
        if (a.which === 0) A = rev(A);
        if (b.which === 1) B = rev(B);
        const touching = Math.hypot(b.x - a.x, b.y - a.y) <= 1.5;
        const pts = A.pts.concat(touching ? B.pts.slice(2) : B.pts);
        next.push({
          comp: -1,
          label: A.length >= B.length ? A.label : B.label,
          pts,
          widths: A.widths.concat(B.widths),
          length: A.length + B.length + Math.hypot(b.x - a.x, b.y - a.y),
          wMed: (A.wMed * A.length + B.wMed * B.length) / Math.max(1e-9, A.length + B.length),
          parts: (A.parts || [A]).concat(B.parts || [B]),
          fresh: true,
        });
      }
      segs = next;
    }

    // -------------------------------------------------------------------------
    // Keep lines that are long compared with their width
    // -------------------------------------------------------------------------
    const C = EVT.color;
    // colors on the left and right of a line (majority, sampled just outside it)
    const sides = (s, wMed) => {
      const P = s.pts, n = P.length / 2;
      const off = wMed / 2 + 1.5;
      const cl = new Map(), cr = new Map();
      const stepI = Math.max(1, Math.floor(n / 40));
      for (let i = 0; i < n; i += stepI) {
        const a = Math.max(0, i - 2), b = Math.min(n - 1, i + 2);
        let tx = P[b * 2] - P[a * 2], ty = P[b * 2 + 1] - P[a * 2 + 1];
        const tl = Math.hypot(tx, ty);
        if (tl < 1e-9) continue;
        tx /= tl; ty /= tl;
        for (const [sgn, m] of [[1, cl], [-1, cr]]) {
          const x = Math.floor(P[i * 2] - sgn * ty * off), y = Math.floor(P[i * 2 + 1] + sgn * tx * off);
          if (x < 0 || y < 0 || x >= w || y >= h) continue;
          const c = labels[y * w + x];
          m.set(c, (m.get(c) || 0) + 1);
        }
      }
      const top = (m) => { let bc = -1, bn = 0; for (const [c, v] of m) if (v > bn) { bn = v; bc = c; } return bc; };
      return [top(cl), top(cr)];
    };
    const nearBorder = (s) => {
      const P = s.pts, n = P.length / 2, m = Math.max(2, maxW);
      let c = 0;
      for (let i = 0; i < n; i++) {
        const x = P[i * 2], y = P[i * 2 + 1];
        if (x < m || y < m || x > w - m || y > h - m) c++;
      }
      return c > 0.6 * n;
    };
    const lines = [];
    const keepBranchPix = [];
    for (const s of segs) {
      const ws = s.widths.slice().sort((x, y) => x - y);
      const wMed = ws[ws.length >> 1] || 1;
      const wHigh = ws[Math.floor(ws.length * 0.9)] || wMed;
      if (s.length < minLen || s.length < 4 * wHigh) continue;
      // a frame line along the image edge (scan or export border) is not part of the design
      if (nearBorder(s)) continue;
      // a narrow band whose color is a mix of the colors on its two sides is an edge transition
      // (e.g. a light-blue ring between a cream disc and blue petals), not a line
      const [lc, rc] = sides(s, wMed);
      if (lc >= 0 && rc >= 0 && lc !== rc && lc !== s.label && rc !== s.label) {
        const c = paletteLab[s.label], a = paletteLab[lc], b = paletteLab[rc];
        if (C.isBlendOf(c, a, b, 0.1, 0.2) || C.isOpticalBlend(c, a, b, 0.2)) continue;
        // roughly between the two (chroma bleed makes rings that are not an exact mix)
        if (C.deltaE(c, a) + C.deltaE(c, b) < 1.25 * C.deltaE(a, b)) continue;
      }
      lines.push({ label: s.label, widthPx: wMed, lengthPx: s.length, pts: s.pts });
      for (const part of s.parts || [s]) keepBranchPix.push(part.branchPix);
    }

    // -------------------------------------------------------------------------
    // Pixels under kept lines: every thin pixel belongs to its nearest skeleton pixel (within its
    // own component); those of kept branches are given to the neighbouring areas.
    // -------------------------------------------------------------------------
    const n = w * h;
    const owner = new Int32Array(n).fill(-1); // index into keepBranchPix, or -2 = other skeleton
    const queue = [];
    for (let i = 0; i < n; i++) if (sk[i] && thin[i]) { owner[i] = -2; }
    keepBranchPix.forEach((pix, bi) => { for (const p of pix) { owner[p] = bi; } });
    for (let i = 0; i < n; i++) if (sk[i] && thin[i]) queue.push(i);
    for (let qi = 0; qi < queue.length; qi++) {
      const p = queue[qi];
      const x = p % w, y = (p - x) / w;
      for (const [dx, dy] of N8) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const q = yy * w + xx;
        if (owner[q] !== -1 || !thin[q] || comp[q] !== comp[p]) continue;
        owner[q] = owner[p];
        queue.push(q);
      }
    }
    const under = new Uint8Array(n);
    let underCount = 0;
    for (let i = 0; i < n; i++) if (owner[i] >= 0) { under[i] = 1; underCount++; }
    const out = underCount ? CL.reassignThin(labels, under, w, h, k) : Uint8Array.from(labels);

    let total = 0;
    for (const l of lines) total += l.lengthPx;
    return { labels: out, lines, stats: { lines: lines.length, lengthPx: total, pixels: underCount } };
  }

  // ---------------------------------------------------------------------------
  // Smooth and simplify one line for output: light moving average (removes the pixel staircase),
  // Douglas-Peucker, smooth Bezier handles. Returns SVG path data scaled by sx, sy.
  // ---------------------------------------------------------------------------
  function linePathData(pts, tolerancePx, smooth, cornerAngleDeg, sx, sy, digits) {
    const VZ = EVT.vectorize;
    const n = pts.length / 2;
    let P = pts;
    if (n > 4) {
      P = new Array(pts.length);
      for (let i = 0; i < n; i++) {
        const r = Math.min(2, i, n - 1 - i);
        let x = 0, y = 0;
        for (let j = i - r; j <= i + r; j++) { x += pts[j * 2]; y += pts[j * 2 + 1]; }
        P[i * 2] = x / (2 * r + 1); P[i * 2 + 1] = y / (2 * r + 1);
      }
    }
    const keep = n > 1 ? VZ.dpOpen(P, Math.max(0.35, tolerancePx)) : [0];
    const Q = [];
    for (const i of keep) Q.push(P[i * 2], P[i * 2 + 1]);
    if (Q.length === 2) Q.push(Q[0] + 0.01, Q[1]); // a dot: tiny segment so the round cap shows
    const A = VZ.makeAnchors(Q, false, smooth, Math.cos(((cornerAngleDeg || 60) * Math.PI) / 180));
    const f = (v) => {
      const s = v.toFixed(digits == null ? 2 : digits);
      return s.indexOf(".") >= 0 ? s.replace(/\.?0+$/, "") : s;
    };
    let d = `M${f(A[0].x * sx)} ${f(A[0].y * sy)}`;
    for (let i = 1; i < A.length; i++) {
      const a = A[i - 1], b = A[i];
      if (smooth) d += `C${f(a.ox * sx)} ${f(a.oy * sy)} ${f(b.ix * sx)} ${f(b.iy * sy)} ${f(b.x * sx)} ${f(b.y * sy)}`;
      else d += `L${f(b.x * sx)} ${f(b.y * sy)}`;
    }
    return { d, anchors: A.length };
  }

  EVT.lines = { detectLines, linePathData };
});
