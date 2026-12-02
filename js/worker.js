// worker.js
// Runs the heavy image processing in a background thread so the page never freezes.
//
// The worker is created from a Blob built out of the pipeline module functions (Function.toString()),
// so it works the same way with Live Server, on GitHub Pages and in the single-file build opened by
// double-clicking (browsers do not allow `new Worker("file.js")` from file://).
//
// Results are cached per stage. Changing a later setting (e.g. number of colors) does not repeat
// the earlier stages (resize, Lab conversion, smoothing).

(function () {
  // ---------------------------------------------------------------------------
  // Code that runs INSIDE the worker
  // ---------------------------------------------------------------------------
  function workerMain() {
    const C = self.EVT.color;
    const CL = self.EVT.cleanup;
    const VZ = self.EVT.vectorize;
    const LN = self.EVT.lines;
    let lastFinal = null; // last color map, kept for vectorizing
    let source = null; // { rgba, width, height, pxPerMm }
    let cache = {};

    function now() {
      return (self.performance && performance.now()) || Date.now();
    }

    // Stage 1: working resolution + Lab
    function getWorking(params) {
      // Low-resolution images (under 6 px/mm, e.g. 72 ppi = 2.8 px/mm) are enlarged up to 2x with a
      // smooth filter so thin features (grass blades, lines) keep their shape. Only when detail is
      // wanted: Smoothing set by hand below 0.3 mm. With Auto or stronger smoothing the detail is
      // smoothed away anyway, so it would only cost time. High-resolution images are only reduced.
      const detail = params.smoothingMm !== "auto" && (Number(params.smoothingMm) || 0) < 0.3;
      const key = `${params.maxPixels}|${params.targetPxPerMm}|${detail}`;
      if (cache.working && cache.working.key === key) return cache.working;
      const { width: w, height: h, pxPerMm } = source;
      let scale = detail && pxPerMm < 6
        ? Math.max(1, Math.min(2, params.targetPxPerMm / pxPerMm))
        : Math.min(1, params.targetPxPerMm / pxPerMm);
      // enlarged images are capped lower (4 MP) to keep it quick
      scale = Math.min(scale, Math.sqrt((scale > 1 ? Math.min(4e6, params.maxPixels) : params.maxPixels) / (w * h)));
      const nw = Math.max(1, Math.round(w * scale));
      const nh = Math.max(1, Math.round(h * scale));
      const rgba = scale > 1 ? C.upscaleRGBA(source.rgba, w, h, nw, nh) : C.resizeRGBA(source.rgba, w, h, nw, nh);
      const lab = C.rgbaToLabPlanes(rgba, nw * nh);
      const auto = C.estimateSmoothingPx(lab.L, nw, nh);
      const workPxPerMm = pxPerMm * (nw / w);
      cache = {
        working: {
          key, width: nw, height: nh, pxPerMm: workPxPerMm, ...lab,
          texture: auto.texture,
          // blur that only removes fine texture (stipple, grain, noise); measured from the image
          textureSigmaPx: auto.sigmaPx,
          // default edge-preserving smoothing: at least 0.8 mm (embroidery cannot show smaller detail)
          autoSmoothingMm: Math.round(Math.max(0.8, (3 * auto.sigmaPx) / workPxPerMm) * 100) / 100,
        },
      };
      return cache.working;
    }

    function smoothingMmFor(params, working) {
      return params.smoothingMm === "auto" ? working.autoSmoothingMm : Number(params.smoothingMm) || 0;
    }

    // Stage 2: smoothing, gradient, flat-pixel mask, histograms
    //   Auto:   a) a small blur removes only fine texture (stipple, paper grain, JPEG noise),
    //              its size measured from the image
    //           b) edge-preserving smoothing evens out areas but stops at real edges
    //   Manual: only (b) with the size you set. 0 = no smoothing at all (all detail kept).
    function getSmoothed(params, working) {
      const auto = params.smoothingMm === "auto";
      const smoothingMm = smoothingMmFor(params, working);
      const edge = Number(params.edgeSensitivity) || 20;
      const flowMm = Math.max(0, Number(params.flowMm) || 0);
      const key = `${working.key}|${auto ? "auto" : "manual"}|${smoothingMm}|${edge}|${flowMm}`;
      if (cache.smoothed && cache.smoothed.key === key) return cache.smoothed;
      const { width: w, height: h } = working;
      const t = auto ? working.textureSigmaPx : 0;
      const pre = t > 0 ? {
        L: C.gaussianBlur(working.L, w, h, t),
        A: C.gaussianBlur(working.A, w, h, t),
        B: C.gaussianBlur(working.B, w, h, t),
      } : { L: working.L, A: working.A, B: working.B };
      // Follow Strokes: smooth along the direction of the texture (grass, hair, grain)
      const flowed = flowMm > 0
        ? C.flowSmooth(pre.L, pre.A, pre.B, w, h, flowMm * working.pxPerMm, Math.max(1.5, 0.4 * working.pxPerMm))
        : pre;
      const { L, A, B } = C.rollingGuidanceSmooth(flowed.L, flowed.A, flowed.B, w, h, smoothingMm * working.pxPerMm, edge, 2);
      const grad = C.gradientMagnitude(L, A, B, w, h);
      // "Flat" = the calmest 70 % of pixels (and anything below 2 ΔE/px). With Clean Edges on, edge
      // pixels (in-between colors) are left out of the histogram.
      const limit = Math.max(2, C.percentile(grad, 0.7));
      const flat = new Uint8Array(w * h);
      for (let i = 0; i < flat.length; i++) flat[i] = grad[i] <= limit ? 1 : 0;
      cache.smoothed = {
        key, L, A, B, flat, grad, flatLimit: limit, width: w, height: h,
        blurPx: Math.max(t, smoothingMm * working.pxPerMm),
        labHist: {},
        lHistFlat: C.lightnessHistogram(L, A, B, flat, 100),
        lHistAll: C.lightnessHistogram(L, A, B, null, 100),
      };
      delete cache.palette;
      return cache.smoothed;
    }

    // Anti-aliased edge pixels (in-between colors), cached with the smoothed image
    function getTransitions(smoothed) {
      if (!smoothed.transitions) {
        const maxD = Math.max(2, Math.min(5, Math.ceil(smoothed.blurPx) + 2));
        smoothed.transitions = C.edgeTransitions(smoothed.L, smoothed.A, smoothed.B, smoothed.width, smoothed.height, maxD, 20, null, 0);
      }
      return smoothed.transitions;
    }

    // Stage 3 (Colors): automatic palette from the histogram
    function getAutoPalette(params, smoothed) {
      const locked = params.lockedColors || [];
      const clean = params.cleanEdges !== false;
      const key = `${smoothed.key}|${params.colorCount}|${params.similarity}|${JSON.stringify(locked)}|${clean}`;
      if (cache.palette && cache.palette.key === key) return cache.palette.items;
      // Clean Edges: colors come from calm areas only. Off: from every pixel (keeps the colors of
      // fine strokes such as grass blades and highlights).
      // Off: from every pixel except anti-aliased edge pixels (keeps fine strokes, drops the
      // in-between colors that would otherwise become rings around shapes).
      const histKey = clean ? "flat" : "core";
      if (!smoothed.labHist[histKey]) {
        let mask = smoothed.flat;
        if (!clean) {
          const side = getTransitions(smoothed);
          mask = new Uint8Array(side.length);
          for (let i = 0; i < mask.length; i++) mask[i] = side[i] < 0 ? 1 : 0;
        }
        smoothed.labHist[histKey] = C.labHistogram(smoothed.L, smoothed.A, smoothed.B, mask);
      }
      const { points, weights } = smoothed.labHist[histKey];
      const auto = params.colorCount === "auto";
      const target = auto ? 0 : Number(params.colorCount);
      const kStart = Math.max(16, target + 6, locked.length + 4);
      const km = C.kmeans(points, weights, kStart, locked, 1234);
      const items = C.mergeClusters(km.centers, km.weights, {
        mode: auto ? "auto" : "count",
        target,
        similarity: params.similarity,
        lockedCount: locked.length,
        minShare: 0.002,
        distinctDE: 25,
      });
      cache.palette = { key, items };
      return items;
    }

    function computeColors(p, working, smoothed, ringWalk) {
      const { width: w, height: h } = working;
      // narrow transition bands (fades between two colors) are dissolved: up to 3 mm wide, or wider
      // when smoothing is strong (smoothing spreads a fade over a wider band)
      const smoothMm = smoothingMmFor(p, working);
      const bandPx = Math.max(3, 2 * smoothMm) * working.pxPerMm;
      // Clean Edges (default on): remove rings, halos and transition bands along edges.
      // Off: keep every detail (photos with grass, fur, fine strokes).
      const clean = p.cleanEdges !== false;
      let paletteLab, lockedFlags, labels;
      {
        let items;
        if (p.palette && p.palette.length) {
          items = p.palette.map((c) => ({ c: c.lab, locked: !!c.locked }));
        } else {
          items = getAutoPalette(p, smoothed).map((it) => ({ c: it.c, locked: it.locked }));
        }
        paletteLab = items.map((it) => it.c);
        lockedFlags = items.map((it) => it.locked);
        const assign = (pal) => {
          let lab = C.assignNearest(smoothed.L, smoothed.A, smoothed.B, pal);
          if (clean) {
            lab = C.removeEdgeRings(lab, smoothed.L, smoothed.A, smoothed.B, w, h, pal, smoothed.grad, smoothed.flatLimit, ringWalk);
            lab = C.refineEdgeLabels(lab, smoothed.L, smoothed.A, smoothed.B, w, h, pal, 5);
          } else {
            lab = C.relabelTransitions(lab, getTransitions(smoothed));
          }
          lab = C.majorityFilter(lab, w, h, pal.length, 2);
          if (!clean) return lab;
          const lockedNow = pal.map((_, j) => !!lockedFlags[j]);
          return C.dissolveBlendBands(lab, smoothed.L, smoothed.A, smoothed.B, w, h, pal, lockedNow, bandPx);
        };
        labels = assign(paletteLab);
        const autoPalette = !(p.palette && p.palette.length);
        // Remove halo colors (in-between colors that only exist along edges), then assign again
        // (only when the number of colors is Auto: a number you choose is always kept)
        if (clean && autoPalette && p.colorCount === "auto" && paletteLab.length > 2) {
          const means = C.labelMeans(labels, smoothed.L, smoothed.A, smoothed.B, paletteLab.length);
          const edge = smoothed.flat.map((f) => (f ? 0 : 1));
          const halos = C.findHaloColors(labels, edge, means, lockedFlags);
          if (halos.length) {
            paletteLab = paletteLab.filter((_, j) => !halos.includes(j));
            lockedFlags = lockedFlags.filter((_, j) => !halos.includes(j));
            labels = assign(paletteLab);
          }
        }
        // Unlocked colors become the true average of the pixels they cover (more faithful color)
        if (autoPalette) {
          const means = C.labelMeans(labels, smoothed.L, smoothed.A, smoothed.B, paletteLab.length);
          paletteLab = paletteLab.map((c, j) => (lockedFlags[j] ? c : means[j]));
        }
      }
      return { labels, paletteLab, lockedFlags };
    }

    function run(msg) {
      const p = msg.params;
      const t0 = now();
      const working = getWorking(p);
      const t1 = now();
      const smoothed = getSmoothed(p, working);
      const t2 = now();
      const { width: w, height: h } = working;
      // how far to look across an edge for the calm area on each side (the width of a blurred edge)
      const ringWalk = Math.max(4, Math.min(16, Math.ceil(3 * Math.min(smoothed.blurPx, 4)) + 3));

      // Stage 3: colors (cached; changing only cleanup settings does not repeat it)
      const colorKey = smoothed.key + "|" + JSON.stringify({
        mode: p.mode, colorCount: p.colorCount, similarity: p.similarity, cleanEdges: p.cleanEdges !== false,
        locked: p.lockedColors, palette: p.palette,
      });
      let stage3 = cache.colors && cache.colors.key === colorKey ? cache.colors : null;
      if (!stage3) {
        stage3 = computeColors(p, working, smoothed, ringWalk);
        stage3.key = colorKey;
        cache.colors = stage3;
      }
      const t25 = now();

      // Stage 4: cleanup.
      //   a) automatic cleanup (small / thin areas, smooth edges): cached, so it only runs again when
      //      its own settings or the colors change
      //   b) Keep and Remove clicks are applied on top as quick patches (no full cleanup per click)
      const cp = p.cleanup || { enabled: false };
      const autoParams = { enabled: !!cp.enabled, minAreaMm2: cp.minAreaMm2, minWidthMm: cp.minWidthMm, smoothEdgesMm: cp.smoothEdgesMm };
      const autoKey = colorKey + "|" + JSON.stringify(autoParams);
      if (!cache.cleanAuto || cache.cleanAuto.key !== autoKey) {
        const r = CL.cleanup(stage3.labels, w, h, working.pxPerMm, stage3.paletteLab, { ...autoParams, keepPoints: [], removePoints: [] });
        cache.cleanAuto = { key: autoKey, ...r };
      }
      const auto = cache.cleanAuto;
      const problems = Uint8Array.from(auto.problems);
      let out = autoParams.enabled ? CL.applyKeep(stage3.labels, auto.labels, w, h, cp.keepPoints, problems) : auto.labels;
      let removedAreas = 0;
      if (cp.removePoints && cp.removePoints.length) {
        const rem = CL.removeAreasAt(out, w, h, stage3.paletteLab.length, cp.removePoints, problems);
        out = rem.labels;
        removedAreas = rem.removed;
      }
      const stats = { ...auto.stats, removedAreas };
      if (out !== stage3.labels) {
        // area count and changed pixels after the manual edits
        const after = CL.connectedRegions(out, w, h);
        let changed = 0, smallest = Infinity;
        for (let i = 0; i < out.length; i++) if (out[i] !== stage3.labels[i]) changed++;
        for (const a of after.areas) smallest = Math.min(smallest, a);
        stats.regionsAfter = after.count;
        stats.changedPixels = changed;
        stats.smallestAreaMm2 = smallest / (working.pxPerMm * working.pxPerMm);
      }
      const cleaned = { labels: out, problems, stats };
      // never hand a cached array to the main thread (transferring it would empty the cache)
      const labels = out === stage3.labels || out === auto.labels ? Uint8Array.from(out) : out;
      const paletteLab = stage3.paletteLab, lockedFlags = stage3.lockedFlags;
      const t3 = now();

      const areas = C.labelAreas(labels, paletteLab.length);
      // keep a copy for step 4 (the array itself is handed to the main thread)
      lastFinal = {
        labels: Uint8Array.from(labels), width: w, height: h, pxPerMm: working.pxPerMm,
        palette: paletteLab.map((lab) => C.labToRgb(lab[0], lab[1], lab[2])),
        paletteLab: paletteLab.map((lab) => lab.slice()),
      };
      cache.lines = null;
      const palette = paletteLab.map((lab, j) => ({
        lab: lab.map((v) => Math.round(v * 100) / 100),
        rgb: C.labToRgb(lab[0], lab[1], lab[2]),
        area: areas[j],
        locked: lockedFlags[j],
      }));

      const hist = p.cleanEdges !== false ? smoothed.lHistFlat : smoothed.lHistAll;
      self.postMessage(
        {
          type: "result",
          id: msg.id,
          width: w,
          height: h,
          workPxPerMm: working.pxPerMm,
          texture: working.texture,
          autoSmoothingMm: working.autoSmoothingMm,
          smoothingMm: smoothingMmFor(p, working),
          labels: labels.buffer,
          palette,
          histogram: { counts: hist.counts, colors: hist.colors },
          problems: cleaned.problems.buffer,
          cleanupStats: cleaned.stats,
          timings: { resize: t1 - t0, smooth: t2 - t1, colors: t25 - t2, cleanup: t3 - t25, total: now() - t0 },
        },
        [labels.buffer, cleaned.problems.buffer]
      );
    }

    // Step 4: vector paths of the last color map, in pt (outW x outH = real size in pt)
    // Step 5: lines (cached for the last color map and the line settings)
    function getLines(o) {
      const lo = o.lines || {};
      if (!lo.enabled) return null;
      const { labels, width: w, height: h, pxPerMm, paletteLab } = lastFinal;
      const params = {
        maxWidthPx: (Number(lo.maxWidthMm) || 1) * pxPerMm,
        minLengthPx: (Number(lo.minLengthMm) || 0) * pxPerMm,
        joinGapPx: (Number(lo.joinGapMm) || 0) * pxPerMm,
        joinAngleDeg: 35,
      };
      const key = JSON.stringify(params);
      if (cache.lines && cache.lines.final === lastFinal && cache.lines.key === key) return cache.lines.res;
      const res = LN.detectLines(labels, w, h, paletteLab, params);
      cache.lines = { final: lastFinal, key, res };
      return res;
    }

    // Step 4: vector paths of the last color map, in pt (outW x outH = real size in pt)
    function vectorizeLast(msg) {
      if (!lastFinal) throw new Error("Nothing to vectorize yet");
      const t0 = now();
      const { width: w, height: h, pxPerMm, palette } = lastFinal;
      const o = msg.options || {};
      const tolerancePx = Math.max(0.5, (Number(o.simplifyMm) || 0) * pxPerMm);
      const smooth = o.smooth !== false;
      const cornerAngleDeg = Number(o.cornerAngleDeg) || 60;
      const lineRes = getLines(o);
      const labels = lineRes ? lineRes.labels : lastFinal.labels;
      const t1 = now();
      const res = VZ.vectorize(labels, w, h, { tolerancePx, cornerAngleDeg, smooth });
      const sx = msg.outW / w, sy = msg.outH / h;
      const regions = res.regions.map((r) => ({
        label: r.label,
        area: r.area,
        anchors: r.anchorCount,
        d: VZ.pathData(r.loops, sx, sy, smooth, 2),
      }));
      let lines = [], lineAnchors = 0;
      if (lineRes) {
        // lines are simplified a little more gently than area borders (they have no neighbour to fit)
        lines = lineRes.lines.map((l) => {
          const pd = LN.linePathData(l.pts, 0.75 * tolerancePx, smooth, cornerAngleDeg, sx, sy, 2);
          lineAnchors += pd.anchors;
          return { label: l.label, width: l.widthPx * sx, length: l.lengthPx * sx, d: pd.d };
        });
      }
      self.postMessage({
        type: "vector", id: msg.id, regions, lines, palette,
        stats: { ...res.stats, lines: lines.length, lineAnchors, lineTime: t1 - t0 },
        width: msg.outW, height: msg.outH, time: now() - t0,
      });
    }

    function sample(msg) {
      const s = cache.smoothed, wk = cache.working;
      if (!s || !wk) { self.postMessage({ type: "sample", id: msg.id, lab: null }); return; }
      const x = Math.min(wk.width - 1, Math.max(0, Math.round(msg.u * wk.width)));
      const y = Math.min(wk.height - 1, Math.max(0, Math.round(msg.v * wk.height)));
      let l = 0, a = 0, b = 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const xx = Math.min(wk.width - 1, Math.max(0, x + dx));
          const yy = Math.min(wk.height - 1, Math.max(0, y + dy));
          const i = yy * wk.width + xx;
          l += s.L[i]; a += s.A[i]; b += s.B[i]; n++;
        }
      }
      const lab = [l / n, a / n, b / n];
      self.postMessage({ type: "sample", id: msg.id, lab, rgb: C.labToRgb(lab[0], lab[1], lab[2]) });
    }

    self.onmessage = (e) => {
      const msg = e.data;
      try {
        if (msg.type === "setImage") {
          source = { rgba: new Uint8ClampedArray(msg.rgba), width: msg.width, height: msg.height, pxPerMm: msg.pxPerMm };
          cache = {};
          lastFinal = null;
          self.postMessage({ type: "ready", id: msg.id });
        } else if (msg.type === "setPxPerMm") {
          if (source) source.pxPerMm = msg.pxPerMm;
          cache = {};
          self.postMessage({ type: "ready", id: msg.id });
        } else if (msg.type === "run") {
          if (!source) throw new Error("No image");
          run(msg);
        } else if (msg.type === "vectorize") {
          vectorizeLast(msg);
        } else if (msg.type === "sample") {
          sample(msg);
        }
      } catch (err) {
        self.postMessage({ type: "error", id: msg.id, message: String((err && err.stack) || err) });
      }
    };
  }

  // ---------------------------------------------------------------------------
  // Main-thread side: create the worker and talk to it
  // ---------------------------------------------------------------------------
  function buildWorkerSource() {
    const modules = (self.EVTModules || []).map((fn) => `(${fn.toString()})(self.EVT);`).join("\n");
    return `self.EVT = {};\n${modules}\n(${workerMain.toString()})();`;
  }

  function createClient() {
    const url = URL.createObjectURL(new Blob([buildWorkerSource()], { type: "text/javascript" }));
    const worker = new Worker(url);
    let nextId = 1;
    const pending = new Map();

    worker.onmessage = (e) => {
      const msg = e.data;
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.type === "error") entry.reject(new Error(msg.message));
      else entry.resolve(msg);
    };
    worker.onerror = (e) => {
      console.error("Worker error", e);
      pending.forEach((p) => p.reject(new Error(e.message || "Worker error")));
      pending.clear();
    };

    function request(msg, transfer) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        worker.postMessage({ ...msg, id }, transfer || []);
      });
    }

    // "Latest wins": while a run is in progress, newer requests replace each other,
    // and only the newest one is sent when the worker is free again.
    let running = false;
    let queued = null;
    function run(params) {
      return new Promise((resolve, reject) => {
        if (queued) queued.resolve(null); // superseded
        queued = { params, resolve, reject };
        pump();
      });
    }
    function pump() {
      if (running || !queued) return;
      const job = queued;
      queued = null;
      running = true;
      request({ type: "run", params: job.params })
        .then((res) => job.resolve(queued ? null : res)) // a newer job is waiting: drop this result
        .catch(job.reject)
        .finally(() => { running = false; pump(); });
    }

    return {
      setImage(imageData, pxPerMm) {
        const copy = imageData.data.slice().buffer;
        return request({ type: "setImage", rgba: copy, width: imageData.width, height: imageData.height, pxPerMm }, [copy]);
      },
      setPxPerMm(pxPerMm) {
        return request({ type: "setPxPerMm", pxPerMm });
      },
      run,
      sample(u, v) {
        return request({ type: "sample", u, v });
      },
      vectorize(options, outW, outH) {
        return request({ type: "vectorize", options, outW, outH });
      },
    };
  }

  (typeof window !== "undefined" ? window : globalThis).EVTWorker = { createClient, buildWorkerSource, workerMain };
})();
