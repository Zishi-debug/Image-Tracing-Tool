// vector-ui.js
// Step 4: Vector panel, vector preview and SVG export.
// Step 5: Lines panel (thin, long shapes become stroked open paths; detected in the worker,
// js/pipeline/lines.js).
// The paths are computed in the worker (js/pipeline/vectorize.js) from the final color map.

(function () {
  const $ = (id) => document.getElementById(id);
  const NS = "http://www.w3.org/2000/svg";
  const MM_PER_PT = 25.4 / 72;

  function create({ getWorker, getSize, getImageName, setBusy, toast }) {
    const s = {
      preview: false, // off by default; paths are built when it is turned on or on Save SVG
      outline: false,
      simplifyMm: 0.4,
      cornerAngleDeg: 60,
      smooth: true,
      result: null, // last vector result from the worker
      stale: true, // color map changed since the last vectorize
      optionsChanged: false, // Simplify / corners / curves changed since the last vectorize
      suppressed: false, // hidden while picking / peeking / color preview off
      hover: -1,
      lines: { enabled: false, maxWidthMm: 1, minLengthMm: 2, joinGapMm: 1.5, highlight: false },
    };

    const hex = (rgb) => "#" + rgb.map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase();

    function options() {
      const l = s.lines;
      return {
        simplifyMm: s.simplifyMm, cornerAngleDeg: s.cornerAngleDeg, smooth: s.smooth,
        lines: { enabled: l.enabled, maxWidthMm: l.maxWidthMm, minLengthMm: l.minLengthMm, joinGapMm: l.joinGapMm },
      };
    }

    // -------------------------------------------------------------------------
    // Vectorize (debounced; only the newest request matters)
    // -------------------------------------------------------------------------
    let timer = null, running = false, again = false;
    function schedule(delay) {
      clearTimeout(timer);
      timer = setTimeout(run, delay == null ? 150 : delay);
    }

    async function run() {
      if (running) { again = true; return null; }
      const size = getSize();
      if (!size) return null;
      running = true;
      setBusy(true, "Building paths");
      try {
        const res = await getWorker().vectorize(options(), size.wPt, size.hPt);
        s.result = res;
        s.stale = false;
        s.optionsChanged = false;
        render();
        renderStats();
        $("saveSvgButton").disabled = false;
        return res;
      } catch (err) {
        // A request from the previous image can arrive just after a new image was loaded:
        // nothing to do, the new color map triggers a fresh build.
        if (/Nothing to vectorize/.test(err.message)) return null;
        console.error(err);
        toast("Could not build paths: " + err.message.split("\n")[0]);
        return null;
      } finally {
        running = false;
        setBusy(false);
        if (again) { again = false; schedule(0); }
      }
    }

    // -------------------------------------------------------------------------
    // Preview. The paths are drawn into a canvas (one compound Path2D per color) instead of live SVG:
    // a big trace has 100,000+ anchors, and the browser would redraw all of them on every frame while
    // panning. Now panning only moves a finished picture; after zooming stops, the canvas is redrawn
    // once at the new sharpness. A hairline stroke in the fill color hides the faint anti-aliasing
    // seams browsers show between touching shapes (preview only, not exported).
    // -------------------------------------------------------------------------
    const canvas = $("vectorCanvas");
    let paths = []; // [{ label, color, path: Path2D, area }]
    let linePaths = []; // [{ label, color, path: Path2D, width }]
    let zoom = 1, drawnScale = 0, redrawTimer = null;
    const MAX_PIXELS = 24e6, MAX_SIDE = 8192;

    function render() {
      paths = [];
      const res = s.result;
      if (res) {
        const byLabel = new Map();
        for (const r of res.regions) {
          if (!byLabel.has(r.label)) byLabel.set(r.label, { d: [], area: 0 });
          const g = byLabel.get(r.label);
          g.d.push(r.d);
          g.area += r.area;
        }
        // larger colors first (underneath)
        paths = [...byLabel.entries()]
          .sort((a, b) => b[1].area - a[1].area)
          .map(([label, g]) => ({ label, color: hex(res.palette[label]), path: new Path2D(g.d.join("")) }));
      }
      linePaths = res && res.lines ? res.lines.map((l) => ({ label: l.label, color: hex(res.palette[l.label]), path: new Path2D(l.d), width: l.width })) : [];
      drawnScale = 0;
      draw();
      updateVisibility();
    }

    function targetScale() {
      // canvas pixels per pt: zoom x device pixels, capped so very large zooms stay within memory
      const res = s.result;
      if (!res) return 1;
      const dpr = window.devicePixelRatio || 1;
      let k = Math.max(0.25, zoom * dpr);
      k = Math.min(k, MAX_SIDE / res.width, MAX_SIDE / res.height, Math.sqrt(MAX_PIXELS / (res.width * res.height)));
      return k;
    }

    function draw() {
      const res = s.result;
      if (!res) {
        canvas.width = canvas.height = 1;
        return;
      }
      const k = targetScale();
      const cw = Math.max(1, Math.round(res.width * k)), ch = Math.max(1, Math.round(res.height * k));
      if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
      const ctx = canvas.getContext("2d");
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, cw, ch);
      ctx.setTransform(cw / res.width, 0, 0, ch / res.height, 0, 0);
      const px = 1 / k; // one canvas pixel, in pt
      if (s.outline) {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, res.width, res.height);
        ctx.lineJoin = "round";
        ctx.lineWidth = px;
        for (const p of paths) {
          ctx.globalAlpha = s.hover >= 0 && p.label !== s.hover ? 0.15 : 1;
          ctx.strokeStyle = "#0f172a";
          ctx.stroke(p.path);
        }
      } else {
        ctx.lineJoin = "round";
        ctx.lineWidth = px * 0.8;
        for (const p of paths) {
          ctx.globalAlpha = s.hover >= 0 && p.label !== s.hover ? 0.12 : 1;
          ctx.fillStyle = p.color;
          ctx.strokeStyle = p.color;
          ctx.fill(p.path, "evenodd");
          ctx.stroke(p.path);
        }
      }
      // lines on top of the areas, with their own width and round ends
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      for (const l of linePaths) {
        ctx.globalAlpha = s.hover >= 0 && l.label !== s.hover ? 0.12 : 1;
        if (s.outline) {
          ctx.strokeStyle = "#0054d7";
          ctx.lineWidth = 1.5 * px;
        } else {
          ctx.strokeStyle = s.lines.highlight ? "#ff00ff" : l.color;
          ctx.lineWidth = Math.max(l.width, px);
        }
        ctx.stroke(l.path);
      }
      ctx.lineCap = "butt";
      ctx.globalAlpha = 1;
      drawnScale = k;
    }

    function applyHover() {
      draw();
    }

    function updateVisibility() {
      const show = isShowing() && !s.suppressed;
      canvas.classList.toggle("hidden", !show);
      notifyPreview();
    }

    function renderStats() {
      const res = s.result;
      if (!res) {
        $("vectorStatus").textContent = s.preview ? "" : "Paths are built when Vector Preview is on or when you save the SVG.";
        $("lineStatus").textContent = s.lines.enabled ? "Lines are shown in the Vector Preview." : "";
        return;
      }
      $("vectorStatus").textContent =
        `${res.stats.paths.toLocaleString()} paths · ${res.stats.anchors.toLocaleString()} anchors · ${(res.time / 1000).toFixed(2)} s`;
      if (s.lines.enabled && res.lines) {
        const totalMm = res.lines.reduce((t, l) => t + l.length, 0) * MM_PER_PT;
        $("lineStatus").textContent = `${res.lines.length.toLocaleString()} lines · ${Math.round(totalMm).toLocaleString()} mm in total`;
      } else {
        $("lineStatus").textContent = "";
      }
    }

    // -------------------------------------------------------------------------
    // SVG export: real size in mm, coordinates in pt (like Illustrator), one group per color,
    // one path per area (each area stays its own piece, e.g. one veneer piece in marquetry)
    // -------------------------------------------------------------------------
    function buildSvg(res) {
      const wMm = res.width * MM_PER_PT, hMm = res.height * MM_PER_PT;
      const fmt = (v) => (Math.round(v * 1000) / 1000).toString();
      const byLabel = new Map();
      for (const r of res.regions) {
        if (!byLabel.has(r.label)) byLabel.set(r.label, { area: 0, paths: [] });
        const g = byLabel.get(r.label);
        g.area += r.area;
        g.paths.push(r.d);
      }
      const order = [...byLabel.entries()].sort((a, b) => b[1].area - a[1].area);
      const lines = [];
      lines.push('<?xml version="1.0" encoding="UTF-8"?>');
      lines.push(`<!-- Created with EVT (Embroidery Vector Tool) v${(window.EVT && window.EVT.version) || ""}. Size ${fmt(wMm)} x ${fmt(hMm)} mm, ${res.stats.paths} paths, ${res.stats.anchors} anchors. -->`);
      lines.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${fmt(wMm)}mm" height="${fmt(hMm)}mm" viewBox="0 0 ${fmt(res.width)} ${fmt(res.height)}">`);
      lines.push(`<title>${escapeXml(getImageName() || "EVT")}</title>`);
      const hasLines = res.lines && res.lines.length;
      if (hasLines) lines.push('<g id="Areas">');
      order.forEach(([label, g], i) => {
        const color = hex(res.palette[label]);
        const id = `Color_${String(i + 1).padStart(2, "0")}_${color.slice(1)}`;
        lines.push(`<g id="${id}" fill="${color}" fill-rule="evenodd">`);
        for (const d of g.paths) lines.push(`<path d="${d}"/>`);
        lines.push("</g>");
      });
      if (hasLines) {
        lines.push("</g>");
        // Lines: open paths with a stroke (no fill), one group per color, on top of the areas
        const byColor = new Map();
        for (const l of res.lines) {
          if (!byColor.has(l.label)) byColor.set(l.label, []);
          byColor.get(l.label).push(l);
        }
        lines.push('<g id="Lines" fill="none" stroke-linecap="round" stroke-linejoin="round">');
        [...byColor.entries()].forEach(([label, list], i) => {
          const color = hex(res.palette[label]);
          lines.push(`<g id="Line_${String(i + 1).padStart(2, "0")}_${color.slice(1)}" stroke="${color}">`);
          for (const l of list) lines.push(`<path stroke-width="${fmt(l.width)}" d="${l.d}"/>`);
          lines.push("</g>");
        });
        lines.push("</g>");
      }
      lines.push("</svg>");
      return lines.join("\n");
    }

    function escapeXml(t) {
      return String(t).replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c]));
    }

    async function saveSvg() {
      let res = s.result;
      if (!res || s.stale || s.optionsChanged) res = await run();
      if (!res) { toast("Load an image first."); return; }
      const svg = buildSvg(res);
      const base = (getImageName() || "evt").replace(/\.[^.]+$/, "");
      const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${base}-EVT.svg`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      const nl = res.lines ? res.lines.length : 0;
      toast(`Saved ${a.download} (${res.stats.paths.toLocaleString()} paths${nl ? `, ${nl.toLocaleString()} lines` : ""}).`);
    }
    $("saveSvgButton").addEventListener("click", saveSvg);
    renderStats();

    // -------------------------------------------------------------------------
    // Controls
    // -------------------------------------------------------------------------
    function pair(inputId, sliderId, onValue) {
      const input = $(inputId), slider = $(sliderId);
      input.addEventListener("input", () => { slider.value = input.value; onValue(parseFloat(input.value)); });
      slider.addEventListener("input", () => { input.value = slider.value; onValue(parseFloat(slider.value)); });
    }
    pair("simplify", "simplify_slider", (v) => {
      if (!Number.isFinite(v)) return;
      s.simplifyMm = Math.max(0, v);
      s.optionsChanged = true;
      if (s.preview) schedule();
    });
    pair("cornerAngle", "cornerAngle_slider", (v) => {
      if (!Number.isFinite(v)) return;
      s.cornerAngleDeg = Math.min(179, Math.max(1, v));
      s.optionsChanged = true;
      if (s.preview) schedule();
    });
    $("smoothCurves").addEventListener("change", (e) => {
      s.smooth = e.target.checked;
      s.optionsChanged = true;
      if (s.preview) schedule(0);
    });
    // Lines
    const lineChanged = () => {
      s.optionsChanged = true;
      if (s.preview) schedule();
      renderStats();
    };
    $("linesEnabled").addEventListener("change", (e) => {
      s.lines.enabled = e.target.checked;
      // lines are only visible as vectors: switch the Vector Preview on
      if (s.lines.enabled && !s.preview) {
        s.preview = true;
        $("vectorPreview").checked = true;
        updateVisibility();
      }
      lineChanged();
      if (s.preview) schedule(0);
    });
    pair("lineMaxWidth", "lineMaxWidth_slider", (v) => {
      if (!Number.isFinite(v)) return;
      s.lines.maxWidthMm = Math.max(0.05, v);
      if (s.lines.enabled) lineChanged();
    });
    pair("lineMinLength", "lineMinLength_slider", (v) => {
      if (!Number.isFinite(v)) return;
      s.lines.minLengthMm = Math.max(0, v);
      if (s.lines.enabled) lineChanged();
    });
    pair("lineJoinGap", "lineJoinGap_slider", (v) => {
      if (!Number.isFinite(v)) return;
      s.lines.joinGapMm = Math.max(0, v);
      if (s.lines.enabled) lineChanged();
    });
    $("lineHighlight").addEventListener("change", (e) => {
      s.lines.highlight = e.target.checked;
      draw();
    });

    $("vectorPreview").addEventListener("change", (e) => {
      s.preview = e.target.checked;
      if (s.preview && (s.stale || s.optionsChanged)) schedule(0);
      updateVisibility();
      notifyPreview();
    });
    $("outlineView").addEventListener("change", (e) => {
      s.outline = e.target.checked;
      render();
    });

    // Ctrl+Y (Cmd+Y on Mac) toggles Outline View, like Illustrator. Outline View needs the vector
    // preview, so it is switched on as well when needed.
    function isTyping(e) {
      const t = e.target;
      return t && (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA" || t.isContentEditable);
    }
    window.addEventListener("keydown", (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "y") return;
      if (isTyping(e) && e.target.type !== "checkbox" && e.target.type !== "range") return;
      e.preventDefault();
      s.outline = !s.outline;
      $("outlineView").checked = s.outline;
      if (s.outline && !s.preview) {
        s.preview = true;
        $("vectorPreview").checked = true;
        if (s.stale || s.optionsChanged || !s.result) schedule(0);
        updateVisibility();
      }
      render();
      toast(s.outline ? "Outline View on (Ctrl+Y)" : "Outline View off (Ctrl+Y)");
    });

    // The pixel preview is shown until fresh paths are ready, then the vector preview replaces it.
    let previewListener = null, lastShowing = null;
    function notifyPreview() {
      const now = isShowing();
      if (now === lastShowing) return;
      lastShowing = now;
      if (previewListener) previewListener(now);
    }
    function isShowing() {
      return s.preview && !!s.result && !s.stale;
    }

    // -------------------------------------------------------------------------
    // Hooks
    // -------------------------------------------------------------------------
    return {
      // a new color map is ready
      onColorsResult() {
        s.stale = true;
        $("saveSvgButton").disabled = false;
        updateVisibility();
        if (s.preview) schedule(0);
      },
      onImageLoaded() {
        s.result = null;
        s.stale = true;
        render();
        renderStats();
        $("saveSvgButton").disabled = true;
      },
      // Save SVG is available as soon as there is a color map (paths are built on demand)
      onColorsReady() {
        $("saveSvgButton").disabled = false;
      },
      setDisplaySize(wPt, hPt) {
        canvas.style.width = `${wPt}px`;
        canvas.style.height = `${hPt}px`;
        // a different real size changes the output: rebuild
        if (s.result && (Math.abs(s.result.width - wPt) > 0.01 || Math.abs(s.result.height - hPt) > 0.01)) {
          s.stale = true;
          if (s.preview) schedule(0);
        }
      },
      setSuppressed(on) {
        if (s.suppressed === !!on) return;
        s.suppressed = !!on;
        updateVisibility();
      },
      // called on every frame while panning/zooming: only remember the zoom, and redraw once it has
      // settled and the sharpness needed is noticeably different
      setZoom(scale) {
        if (scale === zoom) return;
        zoom = scale;
        clearTimeout(redrawTimer);
        redrawTimer = setTimeout(() => {
          if (!s.result || !drawnScale) return;
          const k = targetScale();
          if (Math.abs(k - drawnScale) / drawnScale > 0.2) draw();
        }, 150);
      },
      highlight(label) {
        s.hover = label;
        applyHover();
      },
      isShowing,
      onPreviewChange(fn) { previewListener = fn; },
      collectSettings() {
        return { preview: s.preview, outline: s.outline, simplifyMm: s.simplifyMm, cornerAngleDeg: s.cornerAngleDeg, smooth: s.smooth, lines: { ...s.lines } };
      },
      applySettings(v) {
        if (!v) return;
        s.preview = v.preview === true;
        s.outline = !!v.outline;
        s.simplifyMm = Number.isFinite(Number(v.simplifyMm)) ? Number(v.simplifyMm) : 0.4;
        s.cornerAngleDeg = Number.isFinite(Number(v.cornerAngleDeg)) ? Number(v.cornerAngleDeg) : 60;
        s.smooth = v.smooth !== false;
        $("vectorPreview").checked = s.preview;
        $("outlineView").checked = s.outline;
        $("simplify").value = $("simplify_slider").value = s.simplifyMm;
        $("cornerAngle").value = $("cornerAngle_slider").value = s.cornerAngleDeg;
        $("smoothCurves").checked = s.smooth;
        const l = v.lines || {};
        const num = (x, d) => (Number.isFinite(Number(x)) ? Number(x) : d);
        s.lines = {
          enabled: l.enabled === true,
          maxWidthMm: num(l.maxWidthMm, 1),
          minLengthMm: num(l.minLengthMm, 2),
          joinGapMm: num(l.joinGapMm, 1.5),
          highlight: l.highlight === true,
        };
        $("linesEnabled").checked = s.lines.enabled;
        $("lineMaxWidth").value = $("lineMaxWidth_slider").value = s.lines.maxWidthMm;
        $("lineMinLength").value = $("lineMinLength_slider").value = s.lines.minLengthMm;
        $("lineJoinGap").value = $("lineJoinGap_slider").value = s.lines.joinGapMm;
        $("lineHighlight").checked = s.lines.highlight;
        s.stale = true;
        updateVisibility();
        notifyPreview();
      },
      buildSvg,
      getResult: () => s.result,
    };
  }

  window.EVTVector = { create };
})();
