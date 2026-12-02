// pipeline/vectorize.js
// Step 4: turn the color map into vector paths.
//
// Shared boundaries: the border between two areas is computed ONCE and used by both areas, so
// neighbouring paths fit exactly: no white gaps and no overlaps (Illustrator's "abutting" problem).
//
//   1. Boundary graph on the pixel-corner grid. Corners where 3 or more areas meet (or 2 areas touch
//      diagonally) are nodes. The boundary between two nodes is a chain with one area on each side.
//   2. Each chain is simplified once:
//        - the pixel staircase is removed (midpoints of the pixel edges)
//        - Douglas-Peucker with the "Simplify" tolerance (in mm) keeps only the points that matter
//        - smooth Bezier handles through the remaining points; sharp turns stay as corners
//      Nodes never move, so both neighbours share the same end points.
//   3. Every area walks around its border (outer border and holes) and joins its chains into a path.
//
// All coordinates come out in working pixels; the caller scales them to pt.

(self.EVTModules = self.EVTModules || []).push(function vectorizeModule(EVT) {
  "use strict";

  // ---------------------------------------------------------------------------
  // Douglas-Peucker on an open polyline [x0,y0,x1,y1,...]; returns kept indexes
  // ---------------------------------------------------------------------------
  function dpOpen(pts, tol) {
    const n = pts.length / 2;
    if (n <= 2) return n === 2 ? [0, 1] : [0];
    const keep = new Uint8Array(n);
    keep[0] = keep[n - 1] = 1;
    const stack = [[0, n - 1]];
    const tol2 = tol * tol;
    while (stack.length) {
      const [a, b] = stack.pop();
      const ax = pts[a * 2], ay = pts[a * 2 + 1], bx = pts[b * 2], by = pts[b * 2 + 1];
      const dx = bx - ax, dy = by - ay;
      const len2 = dx * dx + dy * dy;
      let maxD = -1, maxI = -1;
      for (let i = a + 1; i < b; i++) {
        const px = pts[i * 2] - ax, py = pts[i * 2 + 1] - ay;
        let d2;
        if (len2 < 1e-12) d2 = px * px + py * py;
        else {
          const cross = px * dy - py * dx;
          d2 = (cross * cross) / len2;
        }
        if (d2 > maxD) { maxD = d2; maxI = i; }
      }
      if (maxI >= 0 && maxD > tol2) {
        keep[maxI] = 1;
        stack.push([a, maxI], [maxI, b]);
      }
    }
    const out = [];
    for (let i = 0; i < n; i++) if (keep[i]) out.push(i);
    return out;
  }

  // Closed polyline: split at the point farthest from the first point, simplify both halves
  function dpClosed(pts, tol) {
    const n = pts.length / 2;
    if (n <= 3) return Array.from({ length: n }, (_, i) => i);
    let far = 0, fd = -1;
    for (let i = 1; i < n; i++) {
      const dx = pts[i * 2] - pts[0], dy = pts[i * 2 + 1] - pts[1];
      const d = dx * dx + dy * dy;
      if (d > fd) { fd = d; far = i; }
    }
    const first = pts.slice(0, (far + 1) * 2);
    const second = pts.slice(far * 2).concat([pts[0], pts[1]]);
    const a = dpOpen(first, tol);
    const b = dpOpen(second, tol).map((i) => i + far);
    const out = a.concat(b.slice(1, -1));
    // a closed shape needs at least 3 points
    if (out.length < 3) {
      const third = Math.floor((far + n) / 2) % n;
      return [0, far, third].sort((x, y) => x - y);
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Anchors with Bezier handles for a simplified polyline.
  //   closed: the polyline wraps around
  //   cornerCos: cos of the corner threshold; turns sharper than that keep a sharp corner
  // Handles point along the local direction with 1/3 of the neighbouring segment length,
  // which never overshoots. End points of an open chain (nodes) get handles along their segment.
  // ---------------------------------------------------------------------------
  function makeAnchors(P, closed, smooth, cornerCos) {
    const n = P.length / 2;
    const A = [];
    for (let i = 0; i < n; i++) {
      const x = P[i * 2], y = P[i * 2 + 1];
      const a = { x, y, ix: x, iy: y, ox: x, oy: y };
      if (smooth) {
        const hasPrev = closed || i > 0, hasNext = closed || i < n - 1;
        const pi = (i - 1 + n) % n, ni = (i + 1) % n;
        const px = hasPrev ? P[pi * 2] : x, py = hasPrev ? P[pi * 2 + 1] : y;
        const nx = hasNext ? P[ni * 2] : x, ny = hasNext ? P[ni * 2 + 1] : y;
        const lp = Math.hypot(x - px, y - py), ln = Math.hypot(nx - x, ny - y);
        let sharp = !hasPrev || !hasNext;
        if (!sharp && lp > 1e-9 && ln > 1e-9) {
          const cos = ((x - px) * (nx - x) + (y - py) * (ny - y)) / (lp * ln);
          sharp = cos < cornerCos;
        }
        if (sharp) {
          // straight-ish into and out of a corner or a node
          if (hasPrev) { a.ix = x + (px - x) / 3; a.iy = y + (py - y) / 3; }
          if (hasNext) { a.ox = x + (nx - x) / 3; a.oy = y + (ny - y) / 3; }
        } else {
          let tx = nx - px, ty = ny - py;
          const tl = Math.hypot(tx, ty) || 1;
          tx /= tl; ty /= tl;
          a.ix = x - (tx * lp) / 3; a.iy = y - (ty * lp) / 3;
          a.ox = x + (tx * ln) / 3; a.oy = y + (ty * ln) / 3;
        }
      }
      A.push(a);
    }
    return A;
  }

  // ---------------------------------------------------------------------------
  // Main
  //   opts: { tolerancePx, cornerAngleDeg, smooth }
  // Returns { regions: [{ label, area, loops: [[anchors...]] , anchorCount }], chains, stats }
  // ---------------------------------------------------------------------------
  function vectorize(labels, w, h, opts) {
    const tol = Math.max(0.05, opts.tolerancePx || 0.5);
    const smooth = opts.smooth !== false;
    const cornerCos = Math.cos(((opts.cornerAngleDeg == null ? 60 : opts.cornerAngleDeg) * Math.PI) / 180);
    const { region, regionLabel, areas, count } = EVT.cleanup.connectedRegions(labels, w, h);
    const R = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? -1 : region[y * w + x]);

    // Undirected pixel edges. H(x,y): corner (x,y) -> (x+1,y), between pixel (x,y-1) above and (x,y) below.
    // V(x,y): corner (x,y) -> (x,y+1), between pixel (x-1,y) left and (x,y) right.
    const W1 = w + 1;
    const nH = (h + 1) * w, nV = h * W1, nE = nH + nV;
    const hId = (x, y) => y * w + x;
    const vId = (x, y) => nH + y * W1 + x;
    const isB = new Uint8Array(nE);
    for (let y = 0; y <= h; y++) for (let x = 0; x < w; x++) if (R(x, y - 1) !== R(x, y)) isB[hId(x, y)] = 1;
    for (let y = 0; y < h; y++) for (let x = 0; x <= w; x++) if (R(x - 1, y) !== R(x, y)) isB[vId(x, y)] = 1;

    // corner c = y*W1 + x; its four possible edges
    const cornerEdges = (x, y) => {
      const e = [];
      if (x > 0 && isB[hId(x - 1, y)]) e.push(hId(x - 1, y));
      if (x < w && isB[hId(x, y)]) e.push(hId(x, y));
      if (y > 0 && isB[vId(x, y - 1)]) e.push(vId(x, y - 1));
      if (y < h && isB[vId(x, y)]) e.push(vId(x, y));
      return e;
    };
    const edgeEnds = (e) => {
      if (e < nH) { const y = Math.floor(e / w), x = e - y * w; return [y * W1 + x, y * W1 + x + 1]; }
      const k = e - nH, y = Math.floor(k / W1), x = k - y * W1;
      return [y * W1 + x, (y + 1) * W1 + x];
    };
    const nCorners = W1 * (h + 1);
    const isNode = new Uint8Array(nCorners);
    for (let y = 0; y <= h; y++) {
      for (let x = 0; x <= w; x++) {
        const d = cornerEdges(x, y).length;
        if (d === 0) continue;
        const imageCorner = (x === 0 || x === w) && (y === 0 || y === h);
        if (d !== 2 || imageCorner) isNode[y * W1 + x] = 1;
      }
    }

    // ---- chains
    const chainOf = new Int32Array(nE).fill(-1);
    const posOf = new Int32Array(nE);
    const chains = []; // { corners: Int32Array-like array, closed }
    function walk(start, firstEdge, closedLoop) {
      const cid = chains.length;
      const corners = [start];
      let cur = start, e = firstEdge;
      for (;;) {
        chainOf[e] = cid;
        posOf[e] = corners.length - 1;
        const [a, b] = edgeEnds(e);
        const next = a === cur ? b : a;
        corners.push(next);
        if (next === start || isNode[next]) break;
        const nx = next % W1, ny = Math.floor(next / W1);
        const es = cornerEdges(nx, ny);
        const ne = es[0] === e ? es[1] : es[0];
        if (ne === undefined || chainOf[ne] !== -1) break;
        e = ne;
        cur = next;
      }
      chains.push({ corners, closed: closedLoop && corners[corners.length - 1] === start });
    }
    for (let c = 0; c < nCorners; c++) {
      if (!isNode[c]) continue;
      const x = c % W1, y = Math.floor(c / W1);
      for (const e of cornerEdges(x, y)) if (chainOf[e] === -1) walk(c, e, false);
    }
    for (let e = 0; e < nE; e++) {
      if (!isB[e] || chainOf[e] !== -1) continue;
      walk(edgeEnds(e)[0], e, true); // loop without nodes (e.g. an island inside one other area)
    }

    // ---- width of every area (average: 2 x area / border length). Thin shapes (grass blades, lines)
    // get a smaller simplify tolerance, otherwise their two sides would be pulled across each other.
    const border = new Float64Array(count);
    for (let e = 0; e < nE; e++) {
      if (!isB[e]) continue;
      let a, b;
      if (e < nH) { const y = Math.floor(e / w), x = e - y * w; a = R(x, y - 1); b = R(x, y); }
      else { const k = e - nH, y = Math.floor(k / W1), x = k - y * W1; a = R(x - 1, y); b = R(x, y); }
      if (a >= 0) border[a]++;
      if (b >= 0) border[b]++;
    }
    const widthOf = (r) => (r < 0 || !border[r] ? Infinity : (2 * areas[r]) / border[r]);
    const sidesOf = (e) => {
      if (e < nH) { const y = Math.floor(e / w), x = e - y * w; return [R(x, y - 1), R(x, y)]; }
      const k = e - nH, y = Math.floor(k / W1), x = k - y * W1;
      return [R(x - 1, y), R(x, y)];
    };
    const firstEdge = new Int32Array(chains.length).fill(-1);
    for (let e = 0; e < nE; e++) if (isB[e] && firstEdge[chainOf[e]] < 0) firstEdge[chainOf[e]] = e;

    // ---- simplify each chain once
    for (let ci = 0; ci < chains.length; ci++) {
      const ch = chains[ci];
      const [ra, rb] = sidesOf(firstEdge[ci]);
      const thin = Math.min(widthOf(ra), widthOf(rb));
      const tolC = Math.max(0.25, Math.min(tol, 0.5 * thin));
      const cs = ch.corners;
      const m = cs.length;
      let P;
      if (ch.closed) {
        // midpoints of every pixel edge around the loop (removes the staircase)
        P = [];
        for (let i = 0; i < m - 1; i++) {
          const a = cs[i], b = cs[i + 1];
          P.push(((a % W1) + (b % W1)) / 2, (Math.floor(a / W1) + Math.floor(b / W1)) / 2);
        }
        const keep = dpClosed(P, tolC);
        const Q = [];
        for (const i of keep) Q.push(P[i * 2], P[i * 2 + 1]);
        ch.anchors = makeAnchors(Q, true, smooth, cornerCos);
      } else {
        // end points (nodes) stay exactly; inside, midpoints of the pixel edges
        P = [cs[0] % W1, Math.floor(cs[0] / W1)];
        for (let i = 0; i < m - 1; i++) {
          const a = cs[i], b = cs[i + 1];
          if (m > 2) P.push(((a % W1) + (b % W1)) / 2, (Math.floor(a / W1) + Math.floor(b / W1)) / 2);
        }
        P.push(cs[m - 1] % W1, Math.floor(cs[m - 1] / W1));
        const keep = dpOpen(P, tolC);
        const Q = [];
        for (const i of keep) Q.push(P[i * 2], P[i * 2 + 1]);
        ch.anchors = makeAnchors(Q, false, smooth, cornerCos);
      }
    }

    // ---- walk around every area with the area on the LEFT (4-connected areas)
    // directed edge id = e*2 + side; side 0: H moving east / V moving south; side 1: the opposite
    const visited = new Uint8Array(nE * 2);
    const DX = [1, 0, -1, 0], DY = [0, 1, 0, -1]; // E, S, W, N (y down)
    // left pixel of a directed edge starting at corner (x,y) in direction d
    const leftPix = (x, y, d) => (d === 0 ? R(x, y - 1) : d === 1 ? R(x, y) : d === 2 ? R(x - 1, y) : R(x - 1, y - 1));
    const edgeOf = (x, y, d) => (d === 0 ? hId(x, y) : d === 1 ? vId(x, y) : d === 2 ? hId(x - 1, y) : vId(x, y - 1));
    const sideOf = (d) => (d === 0 || d === 1 ? 0 : 1);

    const regionLoops = Array.from({ length: count }, () => []);
    for (let e = 0; e < nE; e++) {
      if (!isB[e]) continue;
      for (let side = 0; side < 2; side++) {
        if (visited[e * 2 + side]) continue;
        // start corner and direction for this directed edge
        let x, y, d;
        if (e < nH) {
          const yy = Math.floor(e / w), xx = e - yy * w;
          if (side === 0) { x = xx; y = yy; d = 0; } else { x = xx + 1; y = yy; d = 2; }
        } else {
          const k = e - nH, yy = Math.floor(k / W1), xx = k - yy * W1;
          if (side === 0) { x = xx; y = yy; d = 1; } else { x = xx; y = yy + 1; d = 3; }
        }
        const r = leftPix(x, y, d);
        if (r < 0) { visited[e * 2 + side] = 1; continue; } // outside the image
        const seq = []; // [chainId, forward]
        const sx = x, sy = y, sd = d;
        let guard = 0;
        do {
          const ce = edgeOf(x, y, d);
          visited[ce * 2 + sideOf(d)] = 1;
          const cid = chainOf[ce];
          const ch = chains[cid];
          const fromCorner = y * W1 + x;
          const fwd = ch.corners[posOf[ce]] === fromCorner;
          const last = seq[seq.length - 1];
          if (!last || last[0] !== cid || last[1] !== fwd) seq.push([cid, fwd]);
          // step
          x += DX[d]; y += DY[d];
          // choose next direction: look at the two pixels ahead
          const aheadLeft = leftPix(x, y, d) === r;
          const rd = (d + 1) & 3; // right turn
          const aheadRight = leftPix(x, y, rd) === r; // pixel ahead-right = left pixel when turning right
          if (!aheadLeft) d = (d + 3) & 3; // turn left (also at saddles: areas are 4-connected)
          else if (aheadRight) d = rd; // turn right
          // else straight
          if (++guard > 4 * nE) break;
        } while (!(x === sx && y === sy && d === sd));
        if (seq.length > 1 && seq[0][0] === seq[seq.length - 1][0] && seq[0][1] === seq[seq.length - 1][1]) seq.pop();
        regionLoops[r].push(seq);
      }
    }

    // ---- join chains into loops of anchors
    let anchorTotal = 0;
    const regions = [];
    for (let r = 0; r < count; r++) {
      const loops = [];
      let anchors = 0;
      for (const seq of regionLoops[r]) {
        const loop = [];
        for (const [cid, fwd] of seq) {
          const ch = chains[cid];
          let A = ch.anchors;
          if (!fwd) A = A.slice().reverse().map((a) => ({ x: a.x, y: a.y, ix: a.ox, iy: a.oy, ox: a.ix, oy: a.iy }));
          if (ch.closed) { for (const a of A) loop.push(a); continue; }
          if (loop.length) {
            // the first anchor of this chain is the node where the previous chain ended:
            // keep the incoming handle from before, take the outgoing handle from this chain
            const prev = loop[loop.length - 1];
            prev.ox = A[0].ox; prev.oy = A[0].oy;
            for (let i = 1; i < A.length; i++) loop.push({ ...A[i] });
          } else {
            for (const a of A) loop.push({ ...a });
          }
        }
        // closing: if the last anchor is the same point as the first, merge them
        if (loop.length > 1) {
          const f = loop[0], l = loop[loop.length - 1];
          if (Math.abs(f.x - l.x) < 1e-9 && Math.abs(f.y - l.y) < 1e-9) {
            f.ix = l.ix; f.iy = l.iy;
            loop.pop();
          }
        }
        if (loop.length >= 2) { loops.push(loop); anchors += loop.length; }
      }
      anchorTotal += anchors;
      regions.push({ label: regionLabel[r], area: areas[r], loops, anchorCount: anchors });
    }
    return {
      regions,
      stats: { paths: count, anchors: anchorTotal, chains: chains.length },
    };
  }

  // SVG path data for one area. sx, sy: scale from working pixels to the output unit (pt).
  function pathData(loops, sx, sy, smooth, digits) {
    const f = (v) => {
      const s = v.toFixed(digits == null ? 2 : digits);
      return s.indexOf(".") >= 0 ? s.replace(/\.?0+$/, "") : s;
    };
    let d = "";
    for (const loop of loops) {
      const n = loop.length;
      d += `M${f(loop[0].x * sx)} ${f(loop[0].y * sy)}`;
      for (let i = 1; i <= n; i++) {
        const a = loop[i - 1], b = loop[i % n];
        if (smooth) d += `C${f(a.ox * sx)} ${f(a.oy * sy)} ${f(b.ix * sx)} ${f(b.iy * sy)} ${f(b.x * sx)} ${f(b.y * sy)}`;
        else if (i < n) d += `L${f(b.x * sx)} ${f(b.y * sy)}`;
      }
      d += "Z";
    }
    return d;
  }

  EVT.vectorize = { vectorize, pathData, dpOpen, dpClosed, makeAnchors };
});
