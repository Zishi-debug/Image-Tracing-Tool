// colors-ui.js
// Step 2: the Colors panel (mode, number of colors, smoothing, histogram, palette) and the color preview.
// All heavy work happens in the worker (js/worker.js + js/pipeline/color.js).

(function () {
  const $ = (id) => document.getElementById(id);

  function create({ viewport, setBusy, toast, getSourceCanvas, viewportEl }) {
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
      smoothingMm: 0.3,
      lockedColors: [], // auto mode: colors that must stay (locked or picked) [{lab}]
      manualPalette: null, // after delete / merge: the palette is fixed until "Re-detect"
      result: null, // last worker result
      labels: null, // Uint8Array
      selected: new Set(),
      hover: -1,
      picking: false,
    };

    const colorCanvas = $("colorCanvas");
    const histCanvas = $("histogramCanvas");

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------
    const hex = (rgb) => "#" + rgb.map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase();
    const pct = (v) => (v >= 0.1 ? (v * 100).toFixed(1) : (v * 100).toFixed(2)) + "%";
    const sameLab = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]) < 0.5;

    function workerParams() {
      return {
        maxPixels: 3e6,
        targetPxPerMm: 10,
        smoothingMm: s.smoothingAuto ? "auto" : s.smoothingMm,
        mode: s.mode,
        colorCount: s.colorCount,
        similarity: s.similarity,
        lockedColors: s.lockedColors.map((c) => c.lab),
        palette: s.manualPalette,
        tones: { levels: s.toneCount, thresholds: s.thresholds },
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
      renderPreview();
      renderPalette();
      drawHistogram();
      const kind = s.mode === "tones" ? "tones" : "colors";
      $("colorsStatus").textContent =
        `${res.palette.length} ${kind} · ${res.width}×${res.height} px · ${(res.timings.total / 1000).toFixed(2)} s`;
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
      const show = $("showColorPreview").checked && !!s.result;
      colorCanvas.classList.toggle("hidden", !show);
      colorCanvas.style.opacity = $("colorPreviewOpacity").value;
    }

    // Called by app.js whenever the displayed size (pt) changes
    function setDisplaySize(wPt, hPt) {
      colorCanvas.style.width = `${wPt}px`;
      colorCanvas.style.height = `${hPt}px`;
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
    // -------------------------------------------------------------------------
    function setPicking(on) {
      s.picking = on;
      document.body.classList.toggle("picking", on);
      $("eyedropperButton").classList.toggle("active", on);
      viewport.setPanEnabled(!on);
      if (on) toast("Click on the image to add that color. Press Esc to cancel.");
    }
    $("eyedropperButton").addEventListener("click", () => {
      if (!s.result) return;
      setPicking(!s.picking);
    });
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && s.picking) setPicking(false);
    });

    viewportEl.addEventListener("click", async (e) => {
      if (!s.picking) return;
      const rect = getSourceCanvas().getBoundingClientRect();
      const u = (e.clientX - rect.left) / rect.width;
      const v = (e.clientY - rect.top) / rect.height;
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
    $("smoothingAuto").addEventListener("change", (e) => {
      s.smoothingAuto = e.target.checked;
      if (!s.smoothingAuto) s.smoothingMm = parseFloat($("smoothing").value) || 0;
      scheduleRun(0);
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
      colorCanvas.classList.add("hidden");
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
        lockedColors: s.lockedColors,
        manualPalette: s.manualPalette,
        preview: { show: $("showColorPreview").checked, opacity: parseFloat($("colorPreviewOpacity").value) },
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
      s.smoothingMm = Number(c.smoothingMm) || 0.3;
      setSmoothingInputs(s.smoothingMm);
      s.lockedColors = Array.isArray(c.lockedColors) ? c.lockedColors : [];
      s.manualPalette = Array.isArray(c.manualPalette) ? c.manualPalette : null;
      if (c.preview) {
        $("showColorPreview").checked = c.preview.show !== false;
        if (c.preview.opacity != null) {
          $("colorPreviewOpacity").value = c.preview.opacity;
          $("colorPreviewOpacityVal").textContent = Math.round(c.preview.opacity * 100) + "%";
        }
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
    };
  }

  window.EVTColors = { create };
})();
