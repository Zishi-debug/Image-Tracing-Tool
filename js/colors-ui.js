// colors-ui.js
// Step 2: the Colors panel (mode, number of colors, smoothing, histogram, palette) and the color preview.
// All heavy work happens in the worker (js/worker.js + js/pipeline/color.js).

(function () {
  const $ = (id) => document.getElementById(id);

  function create({ viewport, setBusy, toast, getSourceCanvas, viewportEl, onResult, onHover, onSuppressChange, isVectorShowing }) {
    const worker = window.EVTWorker.createClient();

    // -------------------------------------------------------------------------
    // State
    // -------------------------------------------------------------------------
    const s = {
      hasImage: false,
      mode: "colors", // "colors" | "tones"
      colorCount: "auto",
      similarity: 12,
      toneCount: 4,
      thresholds: null, // tones: user-dragged thresholds (L 0..100) or null = automatic
      smoothingAuto: true,
      smoothingMm: 0.8,
      edgeSensitivity: 20,
      flowMm: 0,
      cleanEdges: "auto", // "auto" | "on" | "off"
      lockedColors: [], // auto mode: colors that must stay (locked or picked) [{lab}]
      manualPalette: null, // after delete / merge: the palette is fixed until "Re-detect"
      result: null, // last worker result
      labels: null, // Uint8Array
      selected: new Set(),
      hover: -1,
      picking: false,
      areaTool: null, // "keep" | "remove": clicking the image keeps / removes the area under the cursor
      cleanupFocus: false, // pointer over the Cleanup panel: show the keep/remove markers
      manualHistory: [], // order of keep/remove clicks, for Ctrl+Z
      problems: null, // Uint8Array: 1 = too thin, 2 = too small
      cleanup: { enabled: false, minAreaMm2: 2, minWidthMm: 0.5, smoothEdgesMm: 0.5, keepPoints: [], removePoints: [], highlight: false },
    };
    let peeking = false; // Space held: show the original

    const colorCanvas = $("colorCanvas");
    const problemCanvas = $("problemCanvas");
    const histCanvas = $("histogramCanvas");

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------
    const hex = (rgb) => "#" + rgb.map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase();
    const pct = (v) => (v >= 0.1 ? (v * 100).toFixed(1) : (v * 100).toFixed(2)) + "%";
    const sameLab = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]) < 0.5;

    // Auto: clean edges when the number of colors is Auto (graphics), keep all detail when a number
    // is chosen (photos, the way Illustrator's Image Trace works)
    function effectiveCleanEdges() {
      if (s.cleanEdges === "on") return true;
      if (s.cleanEdges === "off") return false;
      return s.colorCount === "auto";
    }

    function workerParams() {
      return {
        maxPixels: 6e6,
        targetPxPerMm: 12,
        smoothingMm: s.smoothingAuto ? "auto" : s.smoothingMm,
        edgeSensitivity: s.edgeSensitivity,
        flowMm: s.flowMm,
        cleanEdges: effectiveCleanEdges(),
        mode: s.mode,
        colorCount: s.colorCount,
        similarity: s.similarity,
        lockedColors: s.lockedColors.map((c) => c.lab),
        palette: s.manualPalette,
        tones: { levels: s.toneCount, thresholds: s.thresholds },
        cleanup: {
          enabled: s.cleanup.enabled,
          minAreaMm2: s.cleanup.minAreaMm2,
          minWidthMm: s.cleanup.minWidthMm,
          smoothEdgesMm: s.cleanup.smoothEdgesMm,
          keepPoints: s.cleanup.keepPoints,
          removePoints: s.cleanup.removePoints,
        },
      };
    }

    // -------------------------------------------------------------------------
    // Running the pipeline
    // -------------------------------------------------------------------------
    let runTimer = null;
    function scheduleRun(delay) {
      if (!s.hasImage) return;
      clearTimeout(runTimer);
      runTimer = setTimeout(runNow, delay == null ? 180 : delay);
    }

    async function runNow() {
      if (!s.hasImage) return;
      setBusy(true, "Separating colors");
      try {
        const res = await worker.run(workerParams());
        if (!res) return; // superseded by a newer run
        applyResult(res);
      } catch (err) {
        console.error(err);
        toast("Color separation failed: " + err.message.split("\n")[0]);
      } finally {
        setBusy(false);
      }
    }

    function applyResult(res) {
      s.result = res;
      s.labels = new Uint8Array(res.labels);
      if (s.mode === "tones" && res.thresholds) s.thresholds = res.thresholds;
      // keep selection only for indexes that still exist
      s.selected = new Set([...s.selected].filter((i) => i < res.palette.length));
      if (s.smoothingAuto) setSmoothingInputs(res.smoothingMm);
      s.problems = res.problems ? new Uint8Array(res.problems) : null;
      renderPreview();
      renderProblems();
      renderCleanupStatus(res);
      renderPalette();
      drawHistogram();
      if (onResult) onResult(res);
      const kind = s.mode === "tones" ? "tones" : "colors";
      $("colorsStatus").textContent =
        `${res.palette.length} ${kind} · ${res.width}×${res.height} px · ${(res.timings.total / 1000).toFixed(2)} s · clean edges ${effectiveCleanEdges() ? "on" : "off"}`;
    }

    // -------------------------------------------------------------------------
    // Preview layer
    // -------------------------------------------------------------------------
    function renderPreview() {
      const res = s.result;
      if (!res || !s.labels) return;
      if (colorCanvas.width !== res.width || colorCanvas.height !== res.height) {
        colorCanvas.width = res.width;
        colorCanvas.height = res.height;
      }
      const ctx = colorCanvas.getContext("2d");
      const img = ctx.createImageData(res.width, res.height);
      const d = img.data;
      const pal = res.palette.map((p) => p.rgb);
      const hi = s.hover;
      for (let i = 0, p = 0; i < s.labels.length; i++, p += 4) {
        const j = s.labels[i];
        const c = pal[j];
        if (hi >= 0 && j !== hi) {
          // highlight mode: other colors fade to light grey
          const g = 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2];
          d[p] = d[p + 1] = d[p + 2] = 225 + g * 0.1;
        } else {
          d[p] = c[0]; d[p + 1] = c[1]; d[p + 2] = c[2];
        }
        d[p + 3] = 255;
      }
      ctx.putImageData(img, 0, 0);
      updatePreviewVisibility();
    }

    function updatePreviewVisibility() {
      // hidden while picking a color or while Space is held, so the original can be seen.
      // When the vector preview is showing, it replaces the pixel preview.
      const suppressed = !$("showColorPreview").checked || s.picking || peeking;
      if (onSuppressChange) onSuppressChange(suppressed);
      const vectorShowing = isVectorShowing ? isVectorShowing() : false;
      const show = !suppressed && !!s.result && !vectorShowing;
      colorCanvas.classList.toggle("hidden", !show);
      colorCanvas.style.opacity = $("colorPreviewOpacity").value;
      const showProblems = !!s.result && !s.picking && !peeking && s.cleanup.highlight;
      renderMarkers();
      problemCanvas.classList.toggle("hidden", !showProblems);
    }

    // -------------------------------------------------------------------------
    // Cleanup (step 3): red marks, kept areas, status
    // -------------------------------------------------------------------------
    function renderProblems() {
      const res = s.result;
      if (!res) return;
      if (problemCanvas.width !== res.width || problemCanvas.height !== res.height) {
        problemCanvas.width = res.width;
        problemCanvas.height = res.height;
      }
      const ctx = problemCanvas.getContext("2d");
      ctx.clearRect(0, 0, res.width, res.height);
      if (s.cleanup.highlight && s.problems) {
        const img = ctx.createImageData(res.width, res.height);
        const d = img.data;
        for (let i = 0, p = 0; i < s.problems.length; i++, p += 4) {
          const v = s.problems[i];
          if (!v) continue;
          if (v === 1) { d[p] = 255; d[p + 1] = 140; d[p + 2] = 0; } // too thin: orange
          else if (v === 3) { d[p] = 150; d[p + 1] = 60; d[p + 2] = 220; } // edge smoothed: purple
          else if (v === 4) { d[p] = 20; d[p + 1] = 110; d[p + 2] = 255; } // removed by hand: blue
          else { d[p] = 230; d[p + 1] = 20; d[p + 2] = 40; } // too small: red
          d[p + 3] = 235;
        }
        ctx.putImageData(img, 0, 0);
      }
      renderMarkers();
      updatePreviewVisibility();
    }

    // Keep (blue) / Remove (red) dots, shown only while the Cleanup panel is in use (pointer over it,
    // or a tool is on). They are small DOM dots that keep a fixed size on screen at any zoom.
    function renderMarkers() {
      const markerLayer = $("markerLayer");
      const show = !!s.result && markersVisible() && hasMarkers() && !s.picking && !peeking;
      markerLayer.classList.toggle("hidden", !show);
      if (!show) return;
      const html = [];
      s.cleanup.removePoints.forEach((pt) => html.push(`<div class="area-dot remove" style="left:${pt.u * 100}%;top:${pt.v * 100}%"></div>`));
      s.cleanup.keepPoints.forEach((pt) => html.push(`<div class="area-dot keep" style="left:${pt.u * 100}%;top:${pt.v * 100}%"></div>`));
      markerLayer.innerHTML = html.join("");
    }

    function markersVisible() {
      return s.cleanupFocus || !!s.areaTool;
    }
    function hasMarkers() {
      return s.cleanup.keepPoints.length > 0 || s.cleanup.removePoints.length > 0;
    }

    function renderCleanupStatus(res) {
      const st = res.cleanupStats;
      const el = $("cleanupStatus");
      if (!st) { el.textContent = ""; return; }
      let thinPx = 0;
      if (s.problems) for (let i = 0; i < s.problems.length; i++) if (s.problems[i] === 1) thinPx++;
      const pctOf = (v) => ((v / st.totalPixels) * 100).toFixed(v / st.totalPixels < 0.001 ? 3 : 2) + "%";
      const smallest = Number.isFinite(st.smallestAreaMm2) ? st.smallestAreaMm2.toFixed(1) + " mm²" : "-";
      if (s.cleanup.enabled) {
        el.textContent = `${st.regionsBefore.toLocaleString()} → ${st.regionsAfter.toLocaleString()} areas · ${pctOf(st.changedPixels)} changed · smallest ${smallest}`;
      } else {
        const areasText = st.removedAreas
          ? `${st.regionsBefore.toLocaleString()} → ${st.regionsAfter.toLocaleString()} areas`
          : `${st.regionsBefore.toLocaleString()} areas`;
        el.textContent = `${areasText} · ${st.smallAreas.toLocaleString()} too small · ${pctOf(thinPx)} too thin`;
      }
      // Min Width only works when it spans at least ~1.5 pixels of the working image
      const widthPx = s.cleanup.minWidthMm * res.workPxPerMm;
      if (s.cleanup.minWidthMm > 0 && widthPx < 1.5) {
        const minUseful = (Math.ceil((1.5 / res.workPxPerMm) * 10) / 10).toFixed(1);
        el.textContent += ` · Min Width has no effect below ${minUseful} mm at this resolution`;
      }
      $("cleanupHighlightHint").textContent = s.cleanup.enabled
        ? "Marks what the cleanup changed (red = too small, orange = too thin, purple = edge smoothed, blue = removed by hand)."
        : "Marks what is too small or too thin to stitch (red = too small, orange = too thin).";
      const m = s.cleanup.removePoints.length;
      $("clearRemovedButton").disabled = m === 0;
      $("clearRemovedText").textContent = m ? `Restore (${m})` : "Restore";
      if (st.removedAreas) el.textContent += ` · ${st.removedAreas} removed by hand`;
    }

    // Called by app.js whenever the displayed size (pt) changes
    function setDisplaySize(wPt, hPt) {
      colorCanvas.style.width = `${wPt}px`;
      colorCanvas.style.height = `${hPt}px`;
      problemCanvas.style.width = `${wPt}px`;
      problemCanvas.style.height = `${hPt}px`;
    }

    // -------------------------------------------------------------------------
    // Palette list
    // -------------------------------------------------------------------------
    function renderPalette() {
      const list = $("paletteList");
      const res = s.result;
      if (!res) {
        list.innerHTML = '<div class="hint">Load an image to detect its colors.</div>';
        return;
      }
      const maxArea = Math.max(...res.palette.map((p) => p.area), 0.0001);
      const tones = s.mode === "tones";
      const rows = res.palette.map((p, j) => {
        const sel = s.selected.has(j) ? " selected" : "";
        let tag = "";
        if (tones) {
          const lo = j === 0 ? 0 : res.thresholds[j - 1];
          const hi = j === res.palette.length - 1 ? 100 : res.thresholds[j];
          tag = `<span class="palette-tag">L ${Math.round(lo)}–${Math.round(hi)}</span>`;
        } else if (p.locked) {
          tag = '<span class="palette-tag">locked</span>';
        }
        const buttons = tones
          ? ""
          : `<button class="icon-btn${p.locked ? " on" : ""}" data-action="lock" data-index="${j}" title="${p.locked ? "Unlock" : "Lock (kept when detecting again)"}">${window.EVTIcons.svgFor(p.locked ? "lock" : "unlock", "icon-sm")}</button>
             <button class="icon-btn" data-action="delete" data-index="${j}" title="Remove (its pixels go to the nearest color)">${window.EVTIcons.svgFor("trash", "icon-sm")}</button>`;
        return `<div class="palette-row${sel}" data-index="${j}">
          <div class="palette-swatch" style="background:${hex(p.rgb)}"></div>
          <div class="palette-info">
            <div class="palette-hex">${hex(p.rgb)} ${tag}</div>
            <div class="palette-bar"><span style="width:${(p.area / maxArea) * 100}%;background:${hex(p.rgb)}"></span></div>
          </div>
          <div class="palette-area">${pct(p.area)}</div>
          <div class="palette-btns">${buttons}</div>
        </div>`;
      });
      list.innerHTML = rows.join("");
      $("mergeButton").disabled = tones || s.selected.size < 2;
    }

    $("paletteList").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-action]");
      if (btn) {
        e.stopPropagation();
        const j = Number(btn.dataset.index);
        if (btn.dataset.action === "lock") toggleLock(j);
        if (btn.dataset.action === "delete") deleteColor(j);
        return;
      }
      const row = e.target.closest(".palette-row");
      if (!row || s.mode === "tones") return;
      const j = Number(row.dataset.index);
      if (s.selected.has(j)) s.selected.delete(j);
      else s.selected.add(j);
      renderPalette();
    });

    // Hovering a row highlights where that color is used
    let hoverFrame = 0;
    function setHover(j) {
      if (s.hover === j) return;
      s.hover = j;
      if (onHover) onHover(j);
      cancelAnimationFrame(hoverFrame);
      hoverFrame = requestAnimationFrame(renderPreview);
    }
    $("paletteList").addEventListener("mouseover", (e) => {
      const row = e.target.closest(".palette-row");
      setHover(row ? Number(row.dataset.index) : -1);
    });
    $("paletteList").addEventListener("mouseleave", () => setHover(-1));

    function currentPaletteForEditing() {
      return s.result.palette.map((p) => ({ lab: p.lab.slice(), locked: !!p.locked, area: p.area }));
    }

    function toggleLock(j) {
      const p = s.result.palette[j];
      if (s.manualPalette) {
        s.manualPalette[j].locked = !s.manualPalette[j].locked;
        p.locked = s.manualPalette[j].locked;
        renderPalette();
        return;
      }
      if (p.locked) {
        s.lockedColors = s.lockedColors.filter((c) => !sameLab(c.lab, p.lab));
        p.locked = false;
        renderPalette();
        toast("Unlocked. It may change the next time colors are detected.");
      } else {
        s.lockedColors.push({ lab: p.lab.slice() });
        p.locked = true;
        renderPalette();
        toast("Locked. This color is kept when colors are detected again.");
      }
    }

    function deleteColor(j) {
      const pal = currentPaletteForEditing();
      if (pal.length <= 1) return;
      const removed = pal.splice(j, 1)[0];
      s.lockedColors = s.lockedColors.filter((c) => !sameLab(c.lab, removed.lab));
      s.manualPalette = pal.map(({ lab, locked }) => ({ lab, locked }));
      s.selected.clear();
      scheduleRun(0);
    }

    function mergeSelected() {
      const idx = [...s.selected].sort((a, b) => a - b);
      if (idx.length < 2) return;
      const pal = currentPaletteForEditing();
      const group = idx.map((j) => pal[j]);
      const lockedOne = group.find((g) => g.locked);
      let lab;
      if (lockedOne) lab = lockedOne.lab;
      else {
        const w = group.reduce((t, g) => t + g.area, 0) || 1;
        lab = [0, 1, 2].map((k) => group.reduce((t, g) => t + g.lab[k] * g.area, 0) / w);
      }
      const merged = { lab, locked: !!lockedOne, area: 0 };
      const next = pal.filter((_, j) => !s.selected.has(j));
      next.splice(idx[0], 0, merged);
      s.manualPalette = next.map(({ lab: l, locked }) => ({ lab: l, locked }));
      s.selected.clear();
      scheduleRun(0);
    }
    $("mergeButton").addEventListener("click", mergeSelected);

    $("redetectButton").addEventListener("click", () => {
      // keep locked colors, forget manual edits
      if (s.manualPalette) s.lockedColors = s.manualPalette.filter((c) => c.locked).map((c) => ({ lab: c.lab }));
      s.manualPalette = null;
      s.selected.clear();
      scheduleRun(0);
    });

    // -------------------------------------------------------------------------
    // Eyedropper
    // While picking: the color preview is hidden and the original is shown at full opacity, and a
    // magnifier next to the cursor shows the original pixels and the color that will be added.
    // Dragging still pans and the wheel still zooms; only a click (no drag) picks.
    // -------------------------------------------------------------------------
    const loupe = document.createElement("div");
    loupe.className = "loupe hidden";
    loupe.innerHTML = `<canvas width="150" height="150"></canvas>
      <div class="loupe-info"><span class="loupe-swatch"></span><span class="loupe-text">Move over the image</span></div>`;
    document.body.appendChild(loupe);
    const loupeCanvas = loupe.querySelector("canvas");
    const loupeSwatch = loupe.querySelector(".loupe-swatch");
    const loupeText = loupe.querySelector(".loupe-text");
    const LOUPE_PX = 15; // source pixels shown across the magnifier

    let savedOriginalOpacity = null;
    function setPicking(on) {
      if (s.picking === on) return;
      if (on && s.areaTool) setAreaTool(null);
      s.picking = on;
      document.body.classList.toggle("picking", on);
      $("eyedropperButton").classList.toggle("active", on);
      const src = getSourceCanvas();
      if (on) {
        // show the original clearly underneath
        savedOriginalOpacity = src.style.opacity;
        src.style.opacity = 1;
        toast("Click on the image to add that color. Drag to pan, wheel to zoom, Esc to cancel.");
      } else {
        src.style.opacity = savedOriginalOpacity == null ? "" : savedOriginalOpacity;
        savedOriginalOpacity = null;
        loupe.classList.add("hidden");
      }
      updatePreviewVisibility();
    }
    $("eyedropperButton").addEventListener("click", () => {
      if (!s.result) return;
      setPicking(!s.picking);
    });
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && s.picking) setPicking(false);
    });

    function pointerToUV(e) {
      const rect = getSourceCanvas().getBoundingClientRect();
      return { u: (e.clientX - rect.left) / rect.width, v: (e.clientY - rect.top) / rect.height };
    }

    // Magnifier
    let loupeFrame = 0, lastMove = null, sampleBusy = false, sampleWanted = null;
    function drawLoupe() {
      loupeFrame = 0;
      const e = lastMove;
      if (!e || !s.picking) return;
      const { u, v } = pointerToUV(e);
      if (u < 0 || u > 1 || v < 0 || v > 1) {
        loupe.classList.add("hidden");
        return;
      }
      loupe.classList.remove("hidden");
      // keep the magnifier on screen, offset from the cursor
      const lw = 166, lh = 196;
      let x = e.clientX + 24, y = e.clientY + 24;
      if (x + lw > window.innerWidth) x = e.clientX - lw - 24;
      if (y + lh > window.innerHeight) y = e.clientY - lh - 24;
      loupe.style.transform = `translate(${x}px, ${y}px)`;

      const src = getSourceCanvas();
      const cx = Math.floor(u * src.width), cy = Math.floor(v * src.height);
      const half = Math.floor(LOUPE_PX / 2);
      const ctx = loupeCanvas.getContext("2d");
      const size = loupeCanvas.width, cell = size / LOUPE_PX;
      ctx.imageSmoothingEnabled = false;
      ctx.fillStyle = "#f1f4f6";
      ctx.fillRect(0, 0, size, size);
      ctx.drawImage(src, cx - half, cy - half, LOUPE_PX, LOUPE_PX, 0, 0, size, size);
      // centre pixel outline + crosshair
      const c0 = half * cell;
      ctx.lineWidth = 1;
      ctx.strokeStyle = "rgba(255,255,255,0.9)";
      ctx.strokeRect(c0 - 0.5, c0 - 0.5, cell + 1, cell + 1);
      ctx.strokeStyle = "rgba(15,23,42,0.9)";
      ctx.strokeRect(c0 + 0.5, c0 + 0.5, cell - 1, cell - 1);
      ctx.strokeStyle = "rgba(15,23,42,0.35)";
      ctx.beginPath();
      ctx.moveTo(size / 2, 0); ctx.lineTo(size / 2, c0 - 1);
      ctx.moveTo(size / 2, c0 + cell + 1); ctx.lineTo(size / 2, size);
      ctx.moveTo(0, size / 2); ctx.lineTo(c0 - 1, size / 2);
      ctx.moveTo(c0 + cell + 1, size / 2); ctx.lineTo(size, size / 2);
      ctx.stroke();

      requestSample(u, v);
    }

    // The color that will be added comes from the smoothed image in the worker (an area average,
    // so stipple or grain does not give a random dot color). Only one request at a time.
    async function requestSample(u, v) {
      sampleWanted = { u, v };
      if (sampleBusy) return;
      sampleBusy = true;
      while (sampleWanted) {
        const q = sampleWanted;
        sampleWanted = null;
        try {
          const res = await worker.sample(q.u, q.v);
          if (res && res.rgb && s.picking) {
            loupeSwatch.style.background = hex(res.rgb);
            loupeText.textContent = `Will add ${hex(res.rgb)}`;
          }
        } catch (err) {
          break;
        }
      }
      sampleBusy = false;
    }

    viewportEl.addEventListener("mousemove", (e) => {
      if (!s.picking) return;
      lastMove = e;
      if (!loupeFrame) loupeFrame = requestAnimationFrame(drawLoupe);
    });
    viewportEl.addEventListener("mouseleave", () => loupe.classList.add("hidden"));

    let downAt = null;
    viewportEl.addEventListener("mousedown", (e) => { downAt = { x: e.clientX, y: e.clientY }; });

    viewportEl.addEventListener("click", async (e) => {
      if (s.areaTool) {
        if (downAt && Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) > 4) return;
        if (e.target.closest("button, input")) return;
        const { u, v } = pointerToUV(e);
        if (u < 0 || u > 1 || v < 0 || v > 1) return;
        if (s.areaTool === "keep") {
          // clicking an existing blue dot unlocks that area again
          const rect = getSourceCanvas().getBoundingClientRect();
          let hit = -1, hd = 9; // pixels on screen
          s.cleanup.keepPoints.forEach((pt, i) => {
            const d = Math.hypot(rect.left + pt.u * rect.width - e.clientX, rect.top + pt.v * rect.height - e.clientY);
            if (d < hd) { hd = d; hit = i; }
          });
          if (hit >= 0) {
            const pt = s.cleanup.keepPoints.splice(hit, 1)[0];
            s.manualHistory.push({ type: "unkeep", pt, index: hit });
            scheduleRun(0);
            return;
          }
        }
        const pt = { u: Math.round(u * 1e5) / 1e5, v: Math.round(v * 1e5) / 1e5 };
        if (s.areaTool === "keep") s.cleanup.keepPoints.push(pt);
        else s.cleanup.removePoints.push(pt);
        s.manualHistory.push({ type: s.areaTool, pt });
        scheduleRun(0);
        return; // the tool stays on: click more areas, Esc or the button to stop
      }
      if (!s.picking) return;
      // a drag (pan) is not a pick
      if (downAt && Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) > 4) return;
      if (e.target.closest("button, input")) return;
      const { u, v } = pointerToUV(e);
      if (u < 0 || u > 1 || v < 0 || v > 1) return;
      setPicking(false);
      const res = await worker.sample(u, v);
      if (!res || !res.lab) return;
      const lab = res.lab.map((x) => Math.round(x * 100) / 100);
      if (s.manualPalette) s.manualPalette.push({ lab, locked: true });
      else s.lockedColors.push({ lab });
      toast(`Added ${hex(res.rgb)} (locked).`);
      scheduleRun(0);
    });

    // Keep Area / Remove Area tools. They stay on so several areas can be clicked; Esc or the button
    // turns them off. Ctrl+Z undoes the last keep/remove click.
    function setAreaTool(tool) {
      if (s.areaTool === tool) tool = null;
      if (tool && s.picking) setPicking(false);
      s.areaTool = tool;
      document.body.classList.toggle("keeping", tool === "keep");
      document.body.classList.toggle("removing", tool === "remove");
      $("keepAreaButton").classList.toggle("active", tool === "keep");
      $("removeAreaButton").classList.toggle("active", tool === "remove");
      if (tool === "keep") toast("Click an area to keep it; click its blue dot again to unlock. Esc to stop.");
      if (tool === "remove") toast("Click an area to remove it. Ctrl+Z to undo, Esc to stop.");
      renderProblems();
    }
    $("keepAreaButton").addEventListener("click", () => { if (s.result) setAreaTool("keep"); });
    $("removeAreaButton").addEventListener("click", () => { if (s.result) setAreaTool("remove"); });
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && s.areaTool) setAreaTool(null);
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "z") {
        const t = e.target;
        if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA") && t.type !== "checkbox" && t.type !== "range") return;
        const last = s.manualHistory.pop();
        if (!last) return;
        e.preventDefault();
        if (last.type === "keep") s.cleanup.keepPoints = s.cleanup.keepPoints.filter((p) => p !== last.pt);
        else if (last.type === "remove") s.cleanup.removePoints = s.cleanup.removePoints.filter((p) => p !== last.pt);
        else if (last.type === "unkeep") s.cleanup.keepPoints.splice(Math.min(last.index, s.cleanup.keepPoints.length), 0, last.pt);
        toast(last.type === "remove" ? "Undo: area brought back." : last.type === "keep" ? "Undo: area no longer kept." : "Undo: area kept again.");
        scheduleRun(0);
      }
    });
    $("clearRemovedButton").addEventListener("click", () => {
      s.cleanup.removePoints = [];
      s.manualHistory = s.manualHistory.filter((h) => h.type !== "remove");
      scheduleRun(0);
    });
    // markers show while the pointer is over the Cleanup panel
    const cleanupSection = $("cleanupSection");
    cleanupSection.addEventListener("mouseenter", () => { s.cleanupFocus = true; renderProblems(); });
    cleanupSection.addEventListener("mouseleave", () => { s.cleanupFocus = false; renderProblems(); });

    // Hold Space to look at the original (any time, not only while picking)
    function isTyping(e) {
      const t = e.target;
      return t && (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA" || t.isContentEditable);
    }
    window.addEventListener("keydown", (e) => {
      if (e.code !== "Space" || isTyping(e)) return;
      e.preventDefault();
      if (peeking) return;
      peeking = true;
      updatePreviewVisibility();
    });
    window.addEventListener("keyup", (e) => {
      if (e.code !== "Space" || !peeking) return;
      peeking = false;
      updatePreviewVisibility();
    });
    window.addEventListener("blur", () => {
      if (peeking) { peeking = false; updatePreviewVisibility(); }
    });

    // -------------------------------------------------------------------------
    // Histogram (+ draggable tone thresholds)
    // -------------------------------------------------------------------------
    function histLayout() {
      const dpr = window.devicePixelRatio || 1;
      const cssW = histCanvas.clientWidth || 260;
      const cssH = histCanvas.clientHeight || 84;
      if (histCanvas.width !== Math.round(cssW * dpr) || histCanvas.height !== Math.round(cssH * dpr)) {
        histCanvas.width = Math.round(cssW * dpr);
        histCanvas.height = Math.round(cssH * dpr);
      }
      return { dpr, w: cssW, h: cssH, plotH: cssH - 14 };
    }

    function drawHistogram() {
      const { dpr, w, h, plotH } = histLayout();
      const ctx = histCanvas.getContext("2d");
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const res = s.result;
      histCanvas.classList.toggle("draggable", s.mode === "tones" && !!res);
      if (!res) return;
      const { counts, colors } = res.histogram;
      const n = counts.length;
      const max = Math.max(...counts.map((c) => Math.sqrt(c)), 1);
      const bw = w / n;
      for (let i = 0; i < n; i++) {
        const bh = (Math.sqrt(counts[i]) / max) * (plotH - 4);
        ctx.fillStyle = `rgb(${colors[i].join(",")})`;
        ctx.fillRect(i * bw, plotH - bh, Math.ceil(bw), bh);
      }
      // baseline
      ctx.fillStyle = "#cbd5e1";
      ctx.fillRect(0, plotH, w, 1);

      if (s.mode === "tones" && res.thresholds) {
        res.thresholds.forEach((t) => {
          const x = (t / 100) * w;
          ctx.fillStyle = "#0054d7";
          ctx.fillRect(x - 1, 0, 2, plotH);
          ctx.beginPath();
          ctx.arc(x, plotH + 6, 5, 0, Math.PI * 2);
          ctx.fillStyle = "#fff";
          ctx.fill();
          ctx.lineWidth = 2;
          ctx.strokeStyle = "#0054d7";
          ctx.stroke();
        });
      } else {
        // palette markers: where each color sits on the lightness axis
        res.palette.forEach((p) => {
          const x = (p.lab[0] / 100) * w;
          ctx.beginPath();
          ctx.moveTo(x, plotH + 2);
          ctx.lineTo(x - 5, plotH + 12);
          ctx.lineTo(x + 5, plotH + 12);
          ctx.closePath();
          ctx.fillStyle = `rgb(${p.rgb.join(",")})`;
          ctx.fill();
          ctx.lineWidth = 1;
          ctx.strokeStyle = "rgba(15,23,42,0.45)";
          ctx.stroke();
        });
      }
      $("histogramCaption").textContent =
        s.mode === "tones"
          ? "Lightness histogram · drag the lines to move the splits"
          : "Lightness histogram of flat areas (edge pixels left out) · ▲ detected colors";
    }

    let dragIndex = -1;
    histCanvas.addEventListener("pointerdown", (e) => {
      if (s.mode !== "tones" || !s.result || !s.result.thresholds) return;
      const rect = histCanvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      let best = -1, bd = 10;
      s.result.thresholds.forEach((t, i) => {
        const d = Math.abs((t / 100) * rect.width - x);
        if (d < bd) { bd = d; best = i; }
      });
      if (best < 0) return;
      dragIndex = best;
      histCanvas.setPointerCapture(e.pointerId);
    });
    histCanvas.addEventListener("pointermove", (e) => {
      if (dragIndex < 0) return;
      const rect = histCanvas.getBoundingClientRect();
      const t = s.result.thresholds;
      const lo = dragIndex > 0 ? t[dragIndex - 1] + 1 : 1;
      const hi = dragIndex < t.length - 1 ? t[dragIndex + 1] - 1 : 99;
      t[dragIndex] = Math.min(hi, Math.max(lo, ((e.clientX - rect.left) / rect.width) * 100));
      s.thresholds = t.slice();
      drawHistogram();
      scheduleRun(120);
    });
    const endDrag = () => { dragIndex = -1; };
    histCanvas.addEventListener("pointerup", endDrag);
    histCanvas.addEventListener("pointercancel", endDrag);
    window.addEventListener("resize", () => drawHistogram());

    // -------------------------------------------------------------------------
    // Controls
    // -------------------------------------------------------------------------
    function setMode(mode) {
      s.mode = mode;
      document.querySelectorAll(".segmented-btn").forEach((b) => b.classList.toggle("active", b.dataset.mode === mode));
      document.querySelectorAll("#colorsSection [data-show]").forEach((el) => {
        el.classList.toggle("hidden", el.dataset.show !== mode);
      });
      s.selected.clear();
    }
    document.querySelectorAll(".segmented-btn").forEach((b) =>
      b.addEventListener("click", () => {
        if (s.mode === b.dataset.mode) return;
        setMode(b.dataset.mode);
        scheduleRun(0);
      })
    );

    $("colorCount").addEventListener("change", (e) => {
      s.colorCount = e.target.value;
      s.manualPalette = null;
      $("similarityRow").classList.toggle("is-disabled", s.colorCount !== "auto");
      $("similarity").disabled = $("similarity_slider").disabled = s.colorCount !== "auto";
      scheduleRun(0);
    });

    function pair(inputId, sliderId, onValue) {
      const input = $(inputId), slider = $(sliderId);
      input.addEventListener("input", () => { slider.value = input.value; onValue(parseFloat(input.value)); });
      slider.addEventListener("input", () => { input.value = slider.value; onValue(parseFloat(slider.value)); });
    }

    pair("similarity", "similarity_slider", (v) => {
      if (!Number.isFinite(v)) return;
      s.similarity = v;
      s.manualPalette = null;
      scheduleRun();
    });

    $("toneCount").addEventListener("change", (e) => {
      s.toneCount = Number(e.target.value);
      s.thresholds = null; // back to automatic splits
      scheduleRun(0);
    });

    function setSmoothingInputs(mm) {
      $("smoothing").value = mm;
      $("smoothing_slider").value = mm;
    }
    pair("smoothing", "smoothing_slider", (v) => {
      if (!Number.isFinite(v)) return;
      s.smoothingMm = v;
      s.smoothingAuto = false;
      $("smoothingAuto").checked = false;
      scheduleRun();
    });
    pair("flow", "flow_slider", (v) => {
      if (!Number.isFinite(v)) return;
      s.flowMm = Math.min(5, Math.max(0, v));
      scheduleRun(250);
    });
    pair("edgeSensitivity", "edgeSensitivity_slider", (v) => {
      if (!Number.isFinite(v)) return;
      s.edgeSensitivity = Math.min(60, Math.max(5, v));
      scheduleRun();
    });
    $("cleanEdges").addEventListener("change", (e) => {
      s.cleanEdges = e.target.value;
      scheduleRun(0);
    });
    $("smoothingAuto").addEventListener("change", (e) => {
      s.smoothingAuto = e.target.checked;
      if (!s.smoothingAuto) s.smoothingMm = parseFloat($("smoothing").value) || 0;
      scheduleRun(0);
    });

    $("cleanupEnabled").addEventListener("change", (e) => {
      s.cleanup.enabled = e.target.checked;
      scheduleRun(0);
    });
    pair("minArea", "minArea_slider", (v) => {
      if (!Number.isFinite(v)) return;
      s.cleanup.minAreaMm2 = Math.max(0, v);
      scheduleRun();
    });
    pair("minWidth", "minWidth_slider", (v) => {
      if (!Number.isFinite(v)) return;
      s.cleanup.minWidthMm = Math.max(0, v);
      scheduleRun();
    });
    pair("smoothEdges", "smoothEdges_slider", (v) => {
      if (!Number.isFinite(v)) return;
      s.cleanup.smoothEdgesMm = Math.max(0, v);
      scheduleRun();
    });
    $("cleanupHighlight").addEventListener("change", (e) => {
      s.cleanup.highlight = e.target.checked;
      renderProblems();
    });

    $("showColorPreview").addEventListener("change", updatePreviewVisibility);
    $("colorPreviewOpacity").addEventListener("input", (e) => {
      $("colorPreviewOpacityVal").textContent = Math.round(e.target.value * 100) + "%";
      updatePreviewVisibility();
    });

    setMode("colors");

    // -------------------------------------------------------------------------
    // Hooks used by app.js
    // -------------------------------------------------------------------------
    async function onImageLoaded(imageData, pxPerMm) {
      s.hasImage = true;
      s.result = null;
      s.labels = null;
      s.thresholds = null;
      s.manualPalette = null;
      s.lockedColors = [];
      s.selected.clear();
      s.cleanup.keepPoints = [];
      s.cleanup.removePoints = [];
      s.manualHistory = [];
      s.problems = null;
      colorCanvas.classList.add("hidden");
      problemCanvas.classList.add("hidden");
      renderPalette();
      drawHistogram();
      setBusy(true, "Preparing image");
      await worker.setImage(imageData, pxPerMm);
      scheduleRun(0);
    }

    async function onPxPerMmChanged(pxPerMm) {
      if (!s.hasImage) return;
      await worker.setPxPerMm(pxPerMm);
      scheduleRun(0);
    }

    function collectSettings() {
      return {
        mode: s.mode,
        colorCount: s.colorCount,
        similarity: s.similarity,
        toneCount: s.toneCount,
        thresholds: s.mode === "tones" ? s.thresholds : null,
        smoothingAuto: s.smoothingAuto,
        smoothingMm: s.smoothingMm,
        edgeSensitivity: s.edgeSensitivity,
        flowMm: s.flowMm,
        cleanEdges: s.cleanEdges,
        lockedColors: s.lockedColors,
        manualPalette: s.manualPalette,
        preview: { show: $("showColorPreview").checked, opacity: parseFloat($("colorPreviewOpacity").value) },
        cleanup: { ...s.cleanup, keepPoints: s.cleanup.keepPoints.slice(), removePoints: s.cleanup.removePoints.slice() },
      };
    }

    function applySettings(c) {
      if (!c) return;
      setMode(c.mode === "tones" ? "tones" : "colors");
      s.colorCount = c.colorCount || "auto";
      $("colorCount").value = s.colorCount;
      s.similarity = Number(c.similarity) || 12;
      $("similarity").value = $("similarity_slider").value = s.similarity;
      $("similarity").disabled = $("similarity_slider").disabled = s.colorCount !== "auto";
      s.toneCount = Number(c.toneCount) || 4;
      $("toneCount").value = s.toneCount;
      s.thresholds = Array.isArray(c.thresholds) ? c.thresholds : null;
      s.smoothingAuto = c.smoothingAuto !== false;
      $("smoothingAuto").checked = s.smoothingAuto;
      s.smoothingMm = Number(c.smoothingMm) || 0.8;
      setSmoothingInputs(s.smoothingMm);
      s.edgeSensitivity = Number(c.edgeSensitivity) || 20;
      $("edgeSensitivity").value = $("edgeSensitivity_slider").value = s.edgeSensitivity;
      s.flowMm = Number.isFinite(Number(c.flowMm)) ? Number(c.flowMm) : 0;
      $("flow").value = $("flow_slider").value = s.flowMm;
      s.cleanEdges = ["auto", "on", "off"].includes(c.cleanEdges) ? c.cleanEdges : "auto";
      $("cleanEdges").value = s.cleanEdges;
      s.lockedColors = Array.isArray(c.lockedColors) ? c.lockedColors : [];
      s.manualPalette = Array.isArray(c.manualPalette) ? c.manualPalette : null;
      if (c.preview) {
        $("showColorPreview").checked = c.preview.show !== false;
        if (c.preview.opacity != null) {
          $("colorPreviewOpacity").value = c.preview.opacity;
          $("colorPreviewOpacityVal").textContent = Math.round(c.preview.opacity * 100) + "%";
        }
      }
      if (c.cleanup) {
        const cl = c.cleanup;
        s.cleanup.enabled = cl.enabled === true;
        s.cleanup.minAreaMm2 = Number.isFinite(Number(cl.minAreaMm2)) ? Number(cl.minAreaMm2) : 2;
        s.cleanup.minWidthMm = Number.isFinite(Number(cl.minWidthMm)) ? Number(cl.minWidthMm) : 0.5;
        s.cleanup.smoothEdgesMm = Number.isFinite(Number(cl.smoothEdgesMm)) ? Number(cl.smoothEdgesMm) : 0.5;
        $("smoothEdges").value = $("smoothEdges_slider").value = s.cleanup.smoothEdgesMm;
        s.cleanup.highlight = !!cl.highlight;
        s.cleanup.keepPoints = Array.isArray(cl.keepPoints) ? cl.keepPoints : [];
        s.cleanup.removePoints = Array.isArray(cl.removePoints) ? cl.removePoints : [];
        s.manualHistory = [];
        $("cleanupEnabled").checked = s.cleanup.enabled;
        $("minArea").value = $("minArea_slider").value = s.cleanup.minAreaMm2;
        $("minWidth").value = $("minWidth_slider").value = s.cleanup.minWidthMm;
        $("cleanupHighlight").checked = s.cleanup.highlight;
      }
      updatePreviewVisibility();
      scheduleRun(0);
    }

    return {
      onImageLoaded,
      onPxPerMmChanged,
      setDisplaySize,
      collectSettings,
      applySettings,
      getResult: () => s.result,
      getLabels: () => s.labels,
      getWorker: () => worker,
      // dots keep a fixed size on screen: scale them back by the zoom (cheap: one CSS variable)
      onZoom: (scale) => $("markerLayer").style.setProperty("--inv-zoom", String(1 / Math.max(0.01, scale))),
      refreshVisibility: () => updatePreviewVisibility(),
    };
  }

  window.EVTColors = { create };
})();
