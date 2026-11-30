// vector-ui.js
// Step 4: Vector panel, vector preview and SVG export.
// The paths are computed in the worker (js/pipeline/vectorize.js) from the final color map.

(function () {
  const $ = (id) => document.getElementById(id);
  const NS = "http://www.w3.org/2000/svg";
  const MM_PER_PT = 25.4 / 72;

  function create({ getWorker, getSize, getImageName, setBusy, toast }) {
    const s = {
      preview: true,
      outline: false,
      simplifyMm: 0.4,
      cornerAngleDeg: 60,
      smooth: true,
      result: null, // last vector result from the worker
      stale: true, // color map changed since the last vectorize
      optionsChanged: false, // Simplify / corners / curves changed since the last vectorize
      suppressed: false, // hidden while picking / peeking / color preview off
      hover: -1,
    };
    const svgEl = $("vectorSvg");

    const hex = (rgb) => "#" + rgb.map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase();

    function options() {
      return { simplifyMm: s.simplifyMm, cornerAngleDeg: s.cornerAngleDeg, smooth: s.smooth };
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
    // Preview: one compound path per color (fast to draw). A hairline stroke in the same color hides
    // the faint anti-aliasing seams browsers show between touching shapes (preview only, not exported).
    // -------------------------------------------------------------------------
    function render() {
      const res = s.result;
      while (svgEl.firstChild) svgEl.removeChild(svgEl.firstChild);
      if (!res) { updateVisibility(); return; }
      svgEl.setAttribute("viewBox", `0 0 ${res.width} ${res.height}`);
      const byLabel = new Map();
      for (const r of res.regions) {
        if (!byLabel.has(r.label)) byLabel.set(r.label, []);
        byLabel.get(r.label).push(r.d);
      }
      const frag = document.createDocumentFragment();
      // larger colors first (underneath)
      const order = [...byLabel.keys()].sort((a, b) => totalArea(b) - totalArea(a));
      function totalArea(label) {
        return res.regions.reduce((t, r) => t + (r.label === label ? r.area : 0), 0);
      }
      for (const label of order) {
        const p = document.createElementNS(NS, "path");
        const color = hex(res.palette[label]);
        p.setAttribute("d", byLabel.get(label).join(""));
        p.setAttribute("fill-rule", "evenodd");
        p.dataset.label = label;
        // stroke widths follow the zoom (--px = one screen pixel in pt, set by setZoom)
        if (s.outline) {
          p.setAttribute("fill", "none");
          p.setAttribute("stroke", "#0f172a");
          p.style.strokeWidth = "calc(var(--px, 1) * 0.9)";
        } else {
          p.setAttribute("fill", color);
          p.setAttribute("stroke", color);
          p.style.strokeWidth = "calc(var(--px, 1) * 0.6)";
          p.setAttribute("stroke-linejoin", "round");
        }
        frag.appendChild(p);
      }
      svgEl.appendChild(frag);
      applyHover();
      updateVisibility();
    }

    function applyHover() {
      svgEl.querySelectorAll("path").forEach((p) => {
        p.style.opacity = s.hover >= 0 && Number(p.dataset.label) !== s.hover ? (s.outline ? 0.15 : 0.12) : "";
      });
    }

    function updateVisibility() {
      const show = isShowing() && !s.suppressed;
      svgEl.classList.toggle("hidden", !show);
      svgEl.classList.toggle("outline", s.outline);
      notifyPreview();
    }

    function renderStats() {
      const res = s.result;
      if (!res) { $("vectorStatus").textContent = ""; return; }
      $("vectorStatus").textContent =
        `${res.stats.paths.toLocaleString()} paths · ${res.stats.anchors.toLocaleString()} anchors · ${(res.time / 1000).toFixed(2)} s`;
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
      order.forEach(([label, g], i) => {
        const color = hex(res.palette[label]);
        const id = `Color_${String(i + 1).padStart(2, "0")}_${color.slice(1)}`;
        lines.push(`<g id="${id}" fill="${color}" fill-rule="evenodd">`);
        for (const d of g.paths) lines.push(`<path d="${d}"/>`);
        lines.push("</g>");
      });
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
      toast(`Saved ${a.download} (${res.stats.paths.toLocaleString()} paths).`);
    }
    $("saveSvgButton").addEventListener("click", saveSvg);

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
      setDisplaySize(wPt, hPt) {
        svgEl.style.width = `${wPt}px`;
        svgEl.style.height = `${hPt}px`;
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
      setZoom(scale) {
        svgEl.style.setProperty("--px", String(1 / Math.max(0.01, scale)));
      },
      highlight(label) {
        s.hover = label;
        applyHover();
      },
      isShowing,
      onPreviewChange(fn) { previewListener = fn; },
      collectSettings() {
        return { preview: s.preview, outline: s.outline, simplifyMm: s.simplifyMm, cornerAngleDeg: s.cornerAngleDeg, smooth: s.smooth };
      },
      applySettings(v) {
        if (!v) return;
        s.preview = v.preview !== false;
        s.outline = !!v.outline;
        s.simplifyMm = Number.isFinite(Number(v.simplifyMm)) ? Number(v.simplifyMm) : 0.4;
        s.cornerAngleDeg = Number.isFinite(Number(v.cornerAngleDeg)) ? Number(v.cornerAngleDeg) : 60;
        s.smooth = v.smooth !== false;
        $("vectorPreview").checked = s.preview;
        $("outlineView").checked = s.outline;
        $("simplify").value = $("simplify_slider").value = s.simplifyMm;
        $("cornerAngle").value = $("cornerAngle_slider").value = s.cornerAngleDeg;
        $("smoothCurves").checked = s.smooth;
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
