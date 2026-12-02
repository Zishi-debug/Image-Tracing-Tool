// pipeline/cleanup.js
// Step 3: remove areas that are too small or too thin to stitch.
//
// Works on the label map from step 2 (one color index per pixel):
//   1. thin parts: anything narrower than "Min Width" (a morphological opening: spikes, necks,
//      thin slivers along edges) is given to the neighbouring color it touches
//   2. small areas: every connected area smaller than "Min Area" is merged into the neighbour
//      it shares the longest border with (smallest first, repeated until none are left)
//   Areas the user marked to keep (a click on the image) are never changed.
//
//   3. smooth edges: wiggles in outlines smaller than "Smooth Edges" are removed
// Returns the cleaned labels plus a mask of what was (or, when cleanup is off, would be) changed:
//   1 = too thin, 2 = too small, 3 = edge smoothed, 4 = removed by hand.

(self.EVTModules = self.EVTModules || []).push(function cleanupModule(EVT) {
  "use strict";

  // ---------------------------------------------------------------------------
  // Connected areas (4-connected: diagonal touching does not join two areas)
  // ---------------------------------------------------------------------------
  function connectedRegions(labels, w, h) {
    const n = w * h;
    const region = new Int32Array(n).fill(-1);
    const areas = [];
    const regionLabel = [];
    const stack = new Int32Array(n);
    let count = 0;
    for (let s = 0; s < n; s++) {
      if (region[s] >= 0) continue;
      const lab = labels[s];
      let top = 0, area = 0;
      stack[top++] = s;
      region[s] = count;
      while (top > 0) {
        const p = stack[--top];
        area++;
        const x = p % w;
        if (x > 0 && region[p - 1] < 0 && labels[p - 1] === lab) { region[p - 1] = count; stack[top++] = p - 1; }
        if (x < w - 1 && region[p + 1] < 0 && labels[p + 1] === lab) { region[p + 1] = count; stack[top++] = p + 1; }
        if (p >= w && region[p - w] < 0 && labels[p - w] === lab) { region[p - w] = count; stack[top++] = p - w; }
        if (p < n - w && region[p + w] < 0 && labels[p + w] === lab) { region[p + w] = count; stack[top++] = p + w; }
      }
      areas.push(area);
      regionLabel.push(lab);
      count++;
    }
    return { region, areas, regionLabel, count };
  }

  // ---------------------------------------------------------------------------
  // Chamfer distance transforms (fast, close to Euclidean)
  // ---------------------------------------------------------------------------
  const D1 = 1, D2 = Math.SQRT2;

  // Distance from every pixel to the nearest pixel of a DIFFERENT color.
  // The image border does not count as an edge (areas touching the border are not eroded there).
  function distanceToOtherColor(labels, w, h) {
    const n = w * h;
    const d = new Float32Array(n).fill(1e9);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x, c = labels[i];
        if ((x > 0 && labels[i - 1] !== c) || (x < w - 1 && labels[i + 1] !== c) ||
            (y > 0 && labels[i - w] !== c) || (y < h - 1 && labels[i + w] !== c)) d[i] = 0.5;
      }
    }
    chamfer(d, null, w, h);
    return d;
  }

  // Two-pass chamfer. If `seed` (Int32Array) is given, the index of the nearest seed pixel is carried along.
  function chamfer(d, seed, w, h) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        let v = d[i], s = seed ? seed[i] : 0;
        if (x > 0 && d[i - 1] + D1 < v) { v = d[i - 1] + D1; if (seed) s = seed[i - 1]; }
        if (y > 0) {
          if (d[i - w] + D1 < v) { v = d[i - w] + D1; if (seed) s = seed[i - w]; }
          if (x > 0 && d[i - w - 1] + D2 < v) { v = d[i - w - 1] + D2; if (seed) s = seed[i - w - 1]; }
          if (x < w - 1 && d[i - w + 1] + D2 < v) { v = d[i - w + 1] + D2; if (seed) s = seed[i - w + 1]; }
        }
        d[i] = v; if (seed) seed[i] = s;
      }
    }
    for (let y = h - 1; y >= 0; y--) {
      for (let x = w - 1; x >= 0; x--) {
        const i = y * w + x;
        let v = d[i], s = seed ? seed[i] : 0;
        if (x < w - 1 && d[i + 1] + D1 < v) { v = d[i + 1] + D1; if (seed) s = seed[i + 1]; }
        if (y < h - 1) {
          if (d[i + w] + D1 < v) { v = d[i + w] + D1; if (seed) s = seed[i + w]; }
          if (x < w - 1 && d[i + w + 1] + D2 < v) { v = d[i + w + 1] + D2; if (seed) s = seed[i + w + 1]; }
          if (x > 0 && d[i + w - 1] + D2 < v) { v = d[i + w - 1] + D2; if (seed) s = seed[i + w - 1]; }
        }
        d[i] = v; if (seed) seed[i] = s;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 1. Thin parts (opening with radius r): which pixels belong to parts narrower than 2r?
  // ---------------------------------------------------------------------------
  function findThinPixels(labels, w, h, r, keep) {
    const n = w * h;
    const thin = new Uint8Array(n);
    if (!(r >= 0.75)) return thin;
    const dist = distanceToOtherColor(labels, w, h);
    // erosion: pixels deeper than r inside their area
    const d2 = new Float32Array(n).fill(1e9);
    const seed = new Int32Array(n).fill(-1);
    for (let i = 0; i < n; i++) if (dist[i] > r) { d2[i] = 0; seed[i] = i; }
    // dilation back by r: a pixel is "thick enough" if an eroded pixel of its own color is within r
    chamfer(d2, seed, w, h);
    for (let i = 0; i < n; i++) {
      if (keep && keep[i]) continue;
      const ok = seed[i] >= 0 && d2[i] <= r + 0.5 && labels[seed[i]] === labels[i];
      if (!ok) thin[i] = 1;
    }
    return thin;
  }

  // Give thin pixels the color of the neighbouring area they touch (layer by layer from the outside).
  // A thin pixel that only touches its own color (e.g. the base of a spike) keeps its color.
  function reassignThin(labels, thin, w, h, k) {
    const out = Uint8Array.from(labels);
    const pending = Uint8Array.from(thin);
    let list = [];
    for (let i = 0; i < pending.length; i++) if (pending[i]) list.push(i);
    const counts = new Int32Array(k);
    let guard = 0;
    while (list.length && guard++ < 200) {
      const updates = [], rest = [];
      for (const i of list) {
        const x = i % w, own = labels[i];
        counts.fill(0);
        let any = false;
        const look = (q) => {
          if (pending[q]) return;
          const c = out[q];
          if (c !== own) { counts[c]++; any = true; }
        };
        if (x > 0) look(i - 1);
        if (x < w - 1) look(i + 1);
        if (i >= w) look(i - w);
        if (i < pending.length - w) look(i + w);
        if (!any) { rest.push(i); continue; }
        let best = -1, bc = 0;
        for (let j = 0; j < k; j++) if (counts[j] > bc) { bc = counts[j]; best = j; }
        updates.push(i, best);
      }
      if (!updates.length) break;
      for (let u = 0; u < updates.length; u += 2) {
        out[updates[u]] = updates[u + 1];
        pending[updates[u]] = 0;
      }
      list = rest;
    }
    return out; // pixels still pending keep their own color
  }

  // ---------------------------------------------------------------------------
  // 2. Small areas: merge into the neighbour with the longest shared border
  // ---------------------------------------------------------------------------
  function mergeSmallRegions(labels, w, h, minAreaPx, keepRegion, palette) {
    const { region, areas, regionLabel, count } = connectedRegions(labels, w, h);
    const parent = new Int32Array(count);
    for (let i = 0; i < count; i++) parent[i] = i;
    const find = (a) => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
    const area = areas.slice();
    const lab = regionLabel.slice();
    const protectedR = new Uint8Array(count);
    if (keepRegion) keepRegion.forEach((r) => { if (r >= 0 && r < count) protectedR[r] = 1; });

    // adjacency: neighbour -> shared border length
    const adj = new Array(count);
    for (let i = 0; i < count; i++) adj[i] = new Map();
    const n = w * h;
    for (let i = 0; i < n; i++) {
      const a = region[i];
      const x = i % w;
      if (x < w - 1) { const b = region[i + 1]; if (b !== a) { adj[a].set(b, (adj[a].get(b) || 0) + 1); adj[b].set(a, (adj[b].get(a) || 0) + 1); } }
      if (i < n - w) { const b = region[i + w]; if (b !== a) { adj[a].set(b, (adj[a].get(b) || 0) + 1); adj[b].set(a, (adj[b].get(a) || 0) + 1); } }
    }

    // min-heap by area
    const heap = [];
    const push = (r) => {
      heap.push(r);
      let c = heap.length - 1;
      while (c > 0) { const p = (c - 1) >> 1; if (area[heap[p]] <= area[heap[c]]) break; [heap[p], heap[c]] = [heap[c], heap[p]]; c = p; }
    };
    const pop = () => {
      const top = heap[0], last = heap.pop();
      if (heap.length) {
        heap[0] = last;
        let c = 0;
        for (;;) {
          const l = 2 * c + 1, r = l + 1;
          let m = c;
          if (l < heap.length && area[heap[l]] < area[heap[m]]) m = l;
          if (r < heap.length && area[heap[r]] < area[heap[m]]) m = r;
          if (m === c) break;
          [heap[m], heap[c]] = [heap[c], heap[m]]; c = m;
        }
      }
      return top;
    };
    for (let r = 0; r < count; r++) if (area[r] < minAreaPx && !protectedR[r]) push(r);

    const colorDist = (a, b) => {
      if (!palette) return 0;
      const p = palette[a], q = palette[b];
      return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
    };

    let merges = 0;
    while (heap.length) {
      const r = pop();
      if (find(r) !== r || area[r] >= minAreaPx || protectedR[r]) continue;
      // best neighbour: longest shared border, then most similar color
      let best = -1, bestLen = -1, bestDist = Infinity;
      for (const [nb0, len] of adj[r]) {
        const nb = find(nb0);
        if (nb === r) continue;
        const d = colorDist(lab[r], lab[nb]);
        if (len > bestLen || (len === bestLen && d < bestDist)) { best = nb; bestLen = len; bestDist = d; }
      }
      if (best < 0) continue;
      // merge r into best (best keeps its color)
      parent[r] = best;
      area[best] += area[r];
      if (protectedR[r]) protectedR[best] = 1;
      for (const [nb0, len] of adj[r]) {
        const nb = find(nb0);
        if (nb === best) { adj[best].delete(r); continue; }
        adj[best].set(nb, (adj[best].get(nb) || 0) + len);
        adj[nb].delete(r);
        adj[nb].set(best, (adj[nb].get(best) || 0) + len);
      }
      adj[best].delete(r);
      adj[r] = new Map();
      merges++;
      if (area[best] < minAreaPx && !protectedR[best]) push(best);
    }

    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = lab[find(region[i])];
    return { labels: out, regionsBefore: count, merges };
  }

  // ---------------------------------------------------------------------------
  // 3. Smooth edges: every color's area is blurred as a soft mask and each pixel goes to the color
  //    with the strongest mask. Wiggles in an outline that are smaller than sigma disappear, larger
  //    shapes stay (a kind of curvature flow). Kept areas do not change.
  // ---------------------------------------------------------------------------
  function smoothEdges(labels, w, h, k, sigmaPx, keep) {
    if (!(sigmaPx >= 0.5)) return labels;
    const blur = EVT.color.gaussianBlur;
    const n = w * h;
    // The blurred masks are very smooth, so they can be computed at a lower resolution and read back
    // with bilinear interpolation: same result, 4-16x less work for larger values.
    const f = sigmaPx >= 6 ? 4 : sigmaPx >= 2 ? 2 : 1;
    const lw = Math.ceil(w / f), lh = Math.ceil(h / f);
    const best = new Float32Array(n).fill(-1);
    const out = new Uint8Array(n);
    const present = new Uint8Array(k);
    for (let i = 0; i < n; i++) present[labels[i]] = 1;
    const mask = new Float32Array(lw * lh);
    const inv = 1 / (f * f);
    for (let j = 0; j < k; j++) {
      if (!present[j]) continue;
      // share of label j in each f x f block
      mask.fill(0);
      for (let y = 0; y < h; y++) {
        const ly = ((y / f) | 0) * lw;
        for (let x = 0; x < w; x++) if (labels[y * w + x] === j) mask[ly + ((x / f) | 0)] += inv;
      }
      const m = blur(mask, lw, lh, sigmaPx / f);
      for (let y = 0; y < h; y++) {
        let fy = (y + 0.5) / f - 0.5;
        if (fy < 0) fy = 0; else if (fy > lh - 1) fy = lh - 1;
        const y0 = fy | 0, y1 = Math.min(lh - 1, y0 + 1), ty = fy - y0;
        for (let x = 0; x < w; x++) {
          let fx = (x + 0.5) / f - 0.5;
          if (fx < 0) fx = 0; else if (fx > lw - 1) fx = lw - 1;
          const x0 = fx | 0, x1 = Math.min(lw - 1, x0 + 1), tx = fx - x0;
          const v0 = m[y0 * lw + x0] * (1 - tx) + m[y0 * lw + x1] * tx;
          const v1 = m[y1 * lw + x0] * (1 - tx) + m[y1 * lw + x1] * tx;
          const i = y * w + x;
          // tiny bias towards the current color so flat ties do not flip
          const v = v0 * (1 - ty) + v1 * ty + (labels[i] === j ? 1e-4 : 0);
          if (v > best[i]) { best[i] = v; out[i] = j; }
        }
      }
    }
    if (keep) for (let i = 0; i < n; i++) if (keep[i]) out[i] = labels[i];
    return out;
  }

  // ---------------------------------------------------------------------------
  // 4. Areas removed by hand: the connected area under each clicked point is given to the neighbouring
  //    color it shares the longest border with. Works whether Clean Up is on or off.
  // ---------------------------------------------------------------------------
  function removeAreasAt(labels, w, h, k, points, mark) {
    if (!points || !points.length) return { labels, removed: 0 };
    const out = Uint8Array.from(labels);
    const n = w * h;
    const seen = new Int32Array(n).fill(-1);
    const stack = new Int32Array(n);
    const border = new Float64Array(k);
    let removed = 0;
    points.forEach((pt, pi) => {
      const x0 = Math.min(w - 1, Math.max(0, Math.round(pt.u * w)));
      const y0 = Math.min(h - 1, Math.max(0, Math.round(pt.v * h)));
      const s0 = y0 * w + x0;
      const lab = out[s0];
      // flood fill the area under the point (on the current labels, so earlier removals count)
      const pixels = [];
      let top = 0;
      stack[top++] = s0;
      seen[s0] = pi;
      border.fill(0);
      while (top > 0) {
        const p = stack[--top];
        pixels.push(p);
        const x = p % w;
        const nb = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p >= w ? p - w : -1, p < n - w ? p + w : -1];
        for (const q of nb) {
          if (q < 0) continue;
          if (out[q] === lab) {
            if (seen[q] !== pi) { seen[q] = pi; stack[top++] = q; }
          } else {
            border[out[q]]++;
          }
        }
      }
      let best = -1;
      for (let c = 0; c < k; c++) if (c !== lab && border[c] > 0 && (best < 0 || border[c] > border[best])) best = c;
      if (best < 0) return; // the whole image is one area: nothing to merge into
      for (const p of pixels) { out[p] = best; if (mark) mark[p] = 4; }
      removed++;
    });
    return { labels: out, removed };
  }

  // ---------------------------------------------------------------------------
  // Kept areas as a patch on a finished cleanup: the connected area (in the ORIGINAL color map) under
  // each kept point gets its original pixels back. This lets Keep / unlock work instantly on top of a
  // cached cleanup instead of running the whole cleanup again.
  // ---------------------------------------------------------------------------
  function applyKeep(original, cleaned, w, h, points, problems) {
    if (!points || !points.length) return cleaned;
    const out = Uint8Array.from(cleaned);
    const n = w * h;
    const seen = new Uint8Array(n);
    const stack = new Int32Array(n);
    for (const pt of points) {
      const x0 = Math.min(w - 1, Math.max(0, Math.round(pt.u * w)));
      const y0 = Math.min(h - 1, Math.max(0, Math.round(pt.v * h)));
      const s0 = y0 * w + x0;
      if (seen[s0]) continue;
      const lab = original[s0];
      let top = 0;
      stack[top++] = s0;
      seen[s0] = 1;
      while (top > 0) {
        const p = stack[--top];
        out[p] = lab;
        if (problems) problems[p] = 0;
        const x = p % w;
        if (x > 0 && !seen[p - 1] && original[p - 1] === lab) { seen[p - 1] = 1; stack[top++] = p - 1; }
        if (x < w - 1 && !seen[p + 1] && original[p + 1] === lab) { seen[p + 1] = 1; stack[top++] = p + 1; }
        if (p >= w && !seen[p - w] && original[p - w] === lab) { seen[p - w] = 1; stack[top++] = p - w; }
        if (p < n - w && !seen[p + w] && original[p + w] === lab) { seen[p + w] = 1; stack[top++] = p + w; }
      }
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Full cleanup
  //   params: { enabled, minAreaMm2, minWidthMm, smoothEdgesMm, keepPoints: [{u, v}], removePoints: [{u, v}] }
  // ---------------------------------------------------------------------------
  function cleanup(labels, w, h, pxPerMm, palette, params) {
    const k = palette.length;
    const minAreaPx = Math.max(0, params.minAreaMm2 || 0) * pxPerMm * pxPerMm;
    const r = (Math.max(0, params.minWidthMm || 0) / 2) * pxPerMm;

    // Areas the user wants to keep: the whole connected area under each clicked point
    const before = connectedRegions(labels, w, h);
    const keep = new Uint8Array(w * h);
    const keepRegions = new Set();
    (params.keepPoints || []).forEach((pt) => {
      const x = Math.min(w - 1, Math.max(0, Math.round(pt.u * w)));
      const y = Math.min(h - 1, Math.max(0, Math.round(pt.v * h)));
      keepRegions.add(before.region[y * w + x]);
    });
    if (keepRegions.size) for (let i = 0; i < keep.length; i++) if (keepRegions.has(before.region[i])) keep[i] = 1;

    // What is wrong (computed on the original labels, used for the red marks)
    const problems = new Uint8Array(w * h);
    const thin = findThinPixels(labels, w, h, r, keep);
    for (let i = 0; i < thin.length; i++) if (thin[i]) problems[i] = 1;
    let smallCount = 0;
    if (minAreaPx > 0) {
      const small = new Uint8Array(before.count);
      for (let j = 0; j < before.count; j++) {
        if (before.areas[j] < minAreaPx && !keepRegions.has(j)) { small[j] = 1; smallCount++; }
      }
      for (let i = 0; i < problems.length; i++) if (small[before.region[i]]) problems[i] = 2;
    }

    let out = labels;
    let stats = { regionsBefore: before.count, regionsAfter: before.count, smallAreas: smallCount, changedPixels: 0 };
    if (params.enabled) {
      // 1) thin parts
      if (r >= 0.75) out = reassignThin(labels, thin, w, h, k);
      // 2) small areas (after thinning, which can leave new small pieces). Kept areas are found again
      //    on the current labels: they were not changed, so the clicked points still sit inside them.
      const mergeSmall = () => {
        if (!(minAreaPx > 0)) return;
        const mid = connectedRegions(out, w, h);
        const keepMid = new Set();
        (params.keepPoints || []).forEach((pt) => {
          const x = Math.min(w - 1, Math.max(0, Math.round(pt.u * w)));
          const y = Math.min(h - 1, Math.max(0, Math.round(pt.v * h)));
          keepMid.add(mid.region[y * w + x]);
        });
        out = mergeSmallRegions(out, w, h, minAreaPx, [...keepMid], palette).labels;
      };
      mergeSmall();
      // 3) smooth edges, then merge any small pieces the smoothing left behind
      const sigma = Math.max(0, params.smoothEdgesMm || 0) * pxPerMm;
      if (sigma >= 0.5) {
        const beforeSmooth = out;
        out = smoothEdges(out, w, h, k, sigma, keep);
        for (let i = 0; i < out.length; i++) if (out[i] !== beforeSmooth[i] && !problems[i]) problems[i] = 3;
        mergeSmall();
      }
      const after = connectedRegions(out, w, h);
      let changed = 0;
      for (let i = 0; i < out.length; i++) if (out[i] !== labels[i]) { changed++; if (!problems[i]) problems[i] = 2; }
      stats = { regionsBefore: before.count, regionsAfter: after.count, smallAreas: smallCount, changedPixels: changed };
    }
    // 4) areas removed by hand (also when Clean Up is off)
    let removedAreas = 0;
    if (params.removePoints && params.removePoints.length) {
      const rem = removeAreasAt(out, w, h, k, params.removePoints, problems);
      out = rem.labels;
      removedAreas = rem.removed;
      const after = connectedRegions(out, w, h);
      let changed = 0;
      for (let i = 0; i < out.length; i++) if (out[i] !== labels[i]) changed++;
      stats.regionsAfter = after.count;
      stats.changedPixels = changed;
    }
    stats.removedAreas = removedAreas;
    // smallest remaining area (mm²), for the summary
    const final = params.enabled || removedAreas ? connectedRegions(out, w, h) : before;
    let smallest = Infinity;
    for (const a of final.areas) smallest = Math.min(smallest, a);
    stats.smallestAreaMm2 = smallest / (pxPerMm * pxPerMm);
    stats.totalPixels = w * h;
    return { labels: out, problems, stats };
  }

  EVT.cleanup = { connectedRegions, distanceToOtherColor, findThinPixels, reassignThin, mergeSmallRegions, smoothEdges, removeAreasAt, applyKeep, cleanup };
});
