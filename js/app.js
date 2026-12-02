// app.js
// EVT step 1: image import, real-size handling, viewport, reference image, settings.
//
// Units used throughout the tool:
//   px  – pixels of the source image
//   pt  – 1/72 inch. The artwork is laid out in pt, so 100 % zoom shows the real size at 72 ppi
//         (the same convention as VSPT and Illustrator). Exported SVGs will use pt coordinates
//         with the width/height written in mm.
//   mm  – what designers and production think in.

(function () {
  const VERSION = "0.5.0";
  const MM_PER_INCH = 25.4;
  const PT_PER_INCH = 72;
  const DEFAULT_PPI = 72;

  const $ = (id) => document.getElementById(id);

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  const state = {
    image: null, // { name, pxWidth, pxHeight, filePpi, fileSource }
    ppiMode: "auto", // "auto" | "72" | "150" | "300" | "custom"
    customPpi: DEFAULT_PPI,
  };
  window.EVTState = state; // handy for debugging in the browser console

  function effectivePpi() {
    if (state.ppiMode === "auto") return (state.image && state.image.filePpi) || DEFAULT_PPI;
    if (state.ppiMode === "custom") return state.customPpi || DEFAULT_PPI;
    return Number(state.ppiMode) || DEFAULT_PPI;
  }

  function pxToMm(px, ppi) {
    return (px / ppi) * MM_PER_INCH;
  }

  function pxToPt(px, ppi) {
    return (px / ppi) * PT_PER_INCH;
  }

  function fmtMm(v) {
    return v >= 1000 ? v.toFixed(0) : v.toFixed(1);
  }

  function fmtPpi(v) {
    return Number.isInteger(v) ? String(v) : v.toFixed(1);
  }

  // ---------------------------------------------------------------------------
  // Small UI helpers
  // ---------------------------------------------------------------------------
  let toastTimer = null;
  function toast(message) {
    const el = $("toast");
    el.textContent = message;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 2600);
  }

  function setBusy(busy, text) {
    $("statusDot").classList.toggle("busy", !!busy);
    $("statusText").textContent = busy ? text || "Working" : "Engine Ready";
  }

  // Number input + slider pair (same pattern as VSPT's syncInputs)
  function syncInputs(inputId, sliderId, callback) {
    const input = $(inputId);
    const slider = $(sliderId);
    if (!input || !slider) return;
    input.addEventListener("input", () => {
      slider.value = input.value;
      callback(parseFloat(input.value));
    });
    slider.addEventListener("input", () => {
      input.value = slider.value;
      callback(parseFloat(slider.value));
    });
  }

  // ---------------------------------------------------------------------------
  // Startup modal
  // ---------------------------------------------------------------------------
  function closeStartupInfoModal() {
    $("startupInfoModal").classList.add("hidden");
  }
  $("startupInfoClose").addEventListener("click", closeStartupInfoModal);
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeStartupInfoModal();
  });

  // ---------------------------------------------------------------------------
  // Viewport
  // ---------------------------------------------------------------------------
  const viewportEl = $("viewport-container");
  let vector = null; // step 4, created further down (the viewport and colors panel call into it)
  let colorsApi = null; // set once the colors panel exists
  const viewport = window.EVTViewport.createViewport({
    viewport: viewportEl,
    holder: $("sketch-holder"),
    refHolder: $("reference-image-holder"),
    zoomText: $("zoomLevel"),
    onChange: (st) => {
      if (vector) vector.setZoom(st.scale);
      if (colorsApi) colorsApi.onZoom(st.scale);
    },
  });

  // Step 2: colors panel + worker
  const colors = window.EVTColors.create({
    viewport,
    setBusy,
    toast,
    viewportEl,
    getSourceCanvas: () => $("sourceCanvas"),
    onResult: () => vector && vector.onColorsResult(),
    onHover: (j) => vector && vector.highlight(j),
    onSuppressChange: (on) => vector && vector.setSuppressed(on),
    isVectorShowing: () => !!(vector && vector.isShowing()),
  });

  colorsApi = colors;

  // Step 4: vector paths + SVG export
  let displaySize = null; // { wPt, hPt } real size in pt
  vector = window.EVTVector.create({
    getWorker: () => colors.getWorker(),
    getSize: () => displaySize,
    getImageName: () => (state.image ? state.image.name : ""),
    setBusy,
    toast,
  });
  vector.onPreviewChange(() => colors.refreshVisibility());
  let lastPpi = null;

  $("zoomIn").addEventListener("click", () => viewport.zoomBy(1.1));
  $("zoomOut").addEventListener("click", () => viewport.zoomBy(0.9));
  $("zoomReset").addEventListener("click", () => viewport.resetView());

  // ---------------------------------------------------------------------------
  // Image import
  // ---------------------------------------------------------------------------
  const sourceCanvas = $("sourceCanvas");

  async function decodeImage(file) {
    if ("createImageBitmap" in window) {
      try {
        return await createImageBitmap(file);
      } catch (err) {
        // fall through to <img>
      }
    }
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      return img;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function loadImageFile(file) {
    if (!file || !file.type || !file.type.startsWith("image/")) {
      toast("Please choose a PNG or JPG image.");
      return;
    }
    setBusy(true, "Loading image");
    try {
      const buffer = await file.arrayBuffer();
      const { ppi, source } = window.EVTImageInfo.readImagePpi(buffer);
      const bitmap = await decodeImage(file);
      const pxWidth = bitmap.width;
      const pxHeight = bitmap.height;

      sourceCanvas.width = pxWidth;
      sourceCanvas.height = pxHeight;
      const ctx = sourceCanvas.getContext("2d", { willReadFrequently: true });
      ctx.clearRect(0, 0, pxWidth, pxHeight);
      ctx.drawImage(bitmap, 0, 0);
      if (bitmap.close) bitmap.close();

      state.image = {
        name: file.name || "pasted-image.png",
        pxWidth,
        pxHeight,
        filePpi: ppi,
        fileSource: source,
      };
      // A new image goes back to reading the size from the file
      state.ppiMode = "auto";
      $("ppiMode").value = "auto";

      $("emptyState").classList.add("hidden");
      lastPpi = effectivePpi();
      applySize({ refit: true });
      vector.onImageLoaded();
      colors.onImageLoaded(ctx.getImageData(0, 0, pxWidth, pxHeight), lastPpi / MM_PER_INCH);
      toast(ppi ? `Loaded ${state.image.name} (${fmtPpi(ppi)} ppi from file)` : `Loaded ${state.image.name} (72 ppi assumed)`);
    } catch (err) {
      console.error(err);
      toast("Could not open this image.");
    } finally {
      setBusy(false);
    }
  }

  // Upload button, empty-state card, file input
  $("uploadButton").addEventListener("click", () => $("imageUpload").click());
  $("emptyCard").addEventListener("click", () => $("imageUpload").click());
  $("imageUpload").addEventListener("change", (e) => {
    loadImageFile(e.target.files[0]);
    e.target.value = ""; // allow loading the same file again
  });

  // Drag and drop (same feedback as VSPT)
  viewportEl.addEventListener("dragover", (e) => {
    e.preventDefault();
    viewportEl.classList.add("drag-over");
  });
  viewportEl.addEventListener("dragleave", (e) => {
    e.preventDefault();
    viewportEl.classList.remove("drag-over");
  });
  viewportEl.addEventListener("drop", (e) => {
    e.preventDefault();
    viewportEl.classList.remove("drag-over");
    const file = e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) loadImageFile(file);
  });

  // Paste from clipboard
  window.addEventListener("paste", (e) => {
    const items = (e.clipboardData && e.clipboardData.items) || [];
    for (const item of items) {
      if (item.type && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          loadImageFile(file);
          return;
        }
      }
    }
  });

  // ---------------------------------------------------------------------------
  // Real size
  // ---------------------------------------------------------------------------
  function resolutionAssessment(ppi) {
    const pxPerMm = ppi / MM_PER_INCH;
    const v = pxPerMm.toFixed(1);
    if (pxPerMm >= 8) {
      return { cls: "badge-good", text: `Good for embroidery (${v} px/mm)` };
    }
    if (pxPerMm >= 4) {
      return { cls: "badge-ok", text: `OK (${v} px/mm). 300 ppi gives sharper edges.` };
    }
    return {
      cls: "badge-low",
      text: `Low (${v} px/mm). Edges will be smoothed; export at 300 ppi from Illustrator if you can.`,
    };
  }

  function sourceDescription() {
    const img = state.image;
    if (!img) return "Load an image to read its resolution.";
    if (state.ppiMode === "auto") {
      if (img.filePpi) {
        const kind = img.fileSource === "png-phys" ? "PNG" : img.fileSource === "exif" ? "JPG (EXIF)" : "JPG";
        return `Read from the file: ${fmtPpi(img.filePpi)} ppi (${kind}).`;
      }
      return "The file does not record a resolution. Using 72 ppi (same as VSPT).";
    }
    if (state.ppiMode === "custom") return "Set manually.";
    return `Set manually to ${state.ppiMode} ppi.`;
  }

  function applySize({ refit } = {}) {
    const img = state.image;
    const ppi = effectivePpi();

    $("ppiCustom").value = fmtPpi(ppi);
    $("ppiCustom").disabled = state.ppiMode !== "custom";
    $("ppiSourceText").textContent = sourceDescription();

    if (!img) {
      $("sizeWidth").textContent = "-";
      $("sizeHeight").textContent = "-";
      $("statusPpi").textContent = "Precision: - PPI";
      $("statusSize").textContent = "No image loaded";
      $("statusPxPerMm").textContent = "";
      return;
    }

    const wMm = pxToMm(img.pxWidth, ppi);
    const hMm = pxToMm(img.pxHeight, ppi);
    const wPt = pxToPt(img.pxWidth, ppi);
    const hPt = pxToPt(img.pxHeight, ppi);

    $("sizeWidth").innerHTML = `${fmtMm(wMm)} <small>mm</small>`;
    $("sizeHeight").innerHTML = `${fmtMm(hMm)} <small>mm</small>`;
    if (document.activeElement !== $("widthMm")) $("widthMm").value = fmtMm(wMm);

    const badge = resolutionAssessment(ppi);
    const badgeEl = $("resolutionBadge");
    badgeEl.className = `badge ${badge.cls}`;
    badgeEl.innerHTML = `<span class="badge-dot"></span><span>${badge.text}</span>`;

    $("statusPpi").textContent = `Precision: ${fmtPpi(ppi)} PPI`;
    $("statusSize").textContent = `Size: ${fmtMm(wMm)} × ${fmtMm(hMm)} mm (${img.pxWidth} × ${img.pxHeight} px)`;
    $("statusPxPerMm").textContent = `${(ppi / MM_PER_INCH).toFixed(1)} px/mm`;

    // Lay the artwork out in pt: the canvas keeps every source pixel, CSS shows it at real size.
    sourceCanvas.style.width = `${wPt}px`;
    sourceCanvas.style.height = `${hPt}px`;
    $("layerStack").style.width = `${wPt}px`;
    $("layerStack").style.height = `${hPt}px`;
    colors.setDisplaySize(wPt, hPt);
    displaySize = { wPt, hPt };
    vector.setDisplaySize(wPt, hPt);
    viewport.setContentSize(wPt, hPt);
    if (refit) viewport.resetView();

    // A different ppi changes the real size, so smoothing (in mm) means something else: run again
    if (lastPpi !== null && ppi !== lastPpi) {
      lastPpi = ppi;
      colors.onPxPerMmChanged(ppi / MM_PER_INCH);
    }
  }

  $("ppiMode").addEventListener("change", (e) => {
    state.ppiMode = e.target.value;
    if (state.ppiMode === "custom") state.customPpi = effectivePpiFromInput();
    applySize({ refit: true });
  });

  function effectivePpiFromInput() {
    const v = parseFloat($("ppiCustom").value);
    return Number.isFinite(v) && v > 0 ? v : DEFAULT_PPI;
  }

  $("ppiCustom").addEventListener("change", () => {
    state.ppiMode = "custom";
    $("ppiMode").value = "custom";
    state.customPpi = Math.min(2400, Math.max(10, effectivePpiFromInput()));
    applySize({ refit: true });
  });

  // Setting a width in mm is the same as choosing a ppi: ppi = px / (mm / 25.4)
  $("widthMm").addEventListener("change", () => {
    if (!state.image) return;
    const mm = parseFloat($("widthMm").value);
    if (!Number.isFinite(mm) || mm <= 0) {
      applySize();
      return;
    }
    const ppi = state.image.pxWidth / (mm / MM_PER_INCH);
    state.ppiMode = "custom";
    $("ppiMode").value = "custom";
    state.customPpi = Math.round(ppi * 100) / 100;
    applySize({ refit: true });
  });

  // ---------------------------------------------------------------------------
  // Display
  // ---------------------------------------------------------------------------
  function setOriginalOpacity(v) {
    sourceCanvas.style.opacity = v;
    $("originalOpacityVal").textContent = Math.round(v * 100) + "%";
  }
  $("originalOpacity").addEventListener("input", (e) => setOriginalOpacity(parseFloat(e.target.value)));

  // ---------------------------------------------------------------------------
  // Reference image (same behaviour as VSPT)
  // ---------------------------------------------------------------------------
  const refImg = $("refImg");

  function setRefControls({ x, y, scale }) {
    if (x != null) { $("refPosX").value = x; $("refPosX_slider").value = x; }
    if (y != null) { $("refPosY").value = y; $("refPosY_slider").value = y; }
    if (scale != null) {
      $("refScale").value = Number(scale).toFixed(2);
      $("refScale_slider").value = scale;
    }
  }

  $("refUploadButton").addEventListener("click", () => $("refImageUpload").click());
  $("refImageUpload").addEventListener("change", (event) => {
    const file = event.target.files[0];
    if (!file || !file.type.startsWith("image/")) return;
    const reader = new FileReader();
    reader.onload = (e) => {
      refImg.onload = () => {
        const vWidth = viewportEl.clientWidth * 0.96;
        const vHeight = viewportEl.clientHeight * 0.96;
        const autoScale = Math.min(vWidth / refImg.naturalWidth, vHeight / refImg.naturalHeight, 1.0);
        viewport.setReference({ x: 0, y: 0, scale: autoScale });
        setRefControls({ x: 0, y: 0, scale: autoScale });
        refImg.style.opacity = $("refOpacity").value;
        refImg.classList.toggle("hidden", !$("showRefToggle").checked);
      };
      refImg.src = e.target.result;
    };
    reader.readAsDataURL(file);
    event.target.value = "";
  });

  $("showRefToggle").addEventListener("change", (e) => {
    if (refImg.getAttribute("src")) refImg.classList.toggle("hidden", !e.target.checked);
  });

  function setRefOpacity(v) {
    refImg.style.opacity = v;
    $("refOpacityVal").innerText = Math.round(v * 100) + "%";
  }
  $("refOpacity").addEventListener("input", (e) => setRefOpacity(parseFloat(e.target.value)));

  syncInputs("refPosX", "refPosX_slider", (v) => viewport.setReference({ x: v }));
  syncInputs("refPosY", "refPosY_slider", (v) => viewport.setReference({ y: v }));
  syncInputs("refScale", "refScale_slider", (v) => viewport.setReference({ scale: v }));

  // ---------------------------------------------------------------------------
  // Save / Load settings (JSON, same idea as VSPT)
  // ---------------------------------------------------------------------------
  function collectSettings() {
    return {
      tool: "EVT",
      version: VERSION,
      size: {
        ppiMode: state.ppiMode,
        customPpi: state.customPpi,
      },
      display: {
        originalOpacity: parseFloat($("originalOpacity").value),
      },
      colors: colors.collectSettings(),
      vector: vector.collectSettings(),
      reference: {
        show: $("showRefToggle").checked,
        opacity: parseFloat($("refOpacity").value),
        x: parseFloat($("refPosX").value) || 0,
        y: parseFloat($("refPosY").value) || 0,
        scale: parseFloat($("refScale").value) || 1,
      },
    };
  }

  function applySettings(s) {
    if (!s || s.tool !== "EVT") {
      toast("This is not an EVT settings file.");
      return;
    }
    if (s.size) {
      state.ppiMode = s.size.ppiMode || "auto";
      state.customPpi = Number(s.size.customPpi) || DEFAULT_PPI;
      $("ppiMode").value = state.ppiMode;
    }
    if (s.display && s.display.originalOpacity != null) {
      $("originalOpacity").value = s.display.originalOpacity;
      setOriginalOpacity(s.display.originalOpacity);
    }
    if (s.reference) {
      const r = s.reference;
      $("showRefToggle").checked = r.show !== false;
      if (r.opacity != null) {
        $("refOpacity").value = r.opacity;
        setRefOpacity(r.opacity);
      }
      setRefControls({ x: r.x, y: r.y, scale: r.scale });
      viewport.setReference({ x: r.x, y: r.y, scale: r.scale });
    }
    applySize({ refit: true });
    if (s.vector) vector.applySettings(s.vector);
    if (s.colors) colors.applySettings(s.colors);
    toast("Settings loaded.");
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 800);
  }

  $("saveSettingsButton").addEventListener("click", () => {
    const json = JSON.stringify(collectSettings(), null, 2);
    downloadBlob(new Blob([json], { type: "application/json" }), "evt-settings.json");
  });

  $("loadSettingsButton").addEventListener("click", () => $("loadSettingsFile").click());
  $("loadSettingsFile").addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      try {
        applySettings(JSON.parse(ev.target.result));
      } catch (err) {
        toast("Could not read the settings file.");
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  });

  // ---------------------------------------------------------------------------
  // Init
  // ---------------------------------------------------------------------------
  applySize();
  window.addEventListener("load", () => viewport.resetView());

  // Exposed for the next steps and for testing
  window.EVT = {
    version: VERSION,
    loadImageFile,
    effectivePpi,
    getSourceImageData() {
      if (!state.image) return null;
      return sourceCanvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, sourceCanvas.width, sourceCanvas.height);
    },
    viewport,
    toast,
    colors,
    vector,
  };
})();
