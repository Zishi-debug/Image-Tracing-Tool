// viewport.js
// Pan / zoom for the artwork and the reference image.
// Same interaction as VSPT (drag to pan, wheel zooms around the cursor, buttons zoom around the centre),
// packaged as a small object so other steps can ask for the current transform.

(function () {
  function createViewport({ viewport, holder, refHolder, zoomText, onChange }) {
    const state = {
      scale: 1,
      translateX: 0,
      translateY: 0,
      isDragging: false,
      lastX: 0,
      lastY: 0,
      needsUpdate: true,
      refX: 0,
      refY: 0,
      refScale: 1.0,
      contentWidth: 0,
      contentHeight: 0,
      panEnabled: true,
    };

    const MIN_SCALE = 0.05;
    const MAX_SCALE = 40;

    function render() {
      if (state.needsUpdate) {
        holder.style.transform = `translate3d(${state.translateX}px, ${state.translateY}px, 0) scale(${state.scale})`;
        refHolder.style.transform = `translate(-50%, -50%) translate3d(${state.refX}px, ${state.refY}px, 0) scale(${state.refScale})`;
        zoomText.innerText = Math.round(state.scale * 100) + "%";
        state.needsUpdate = false;
        if (onChange) onChange(state);
      }
      requestAnimationFrame(render);
    }
    requestAnimationFrame(render);

    function update() {
      state.needsUpdate = true;
    }

    function zoomAt(px, py, newScale) {
      const oldScale = state.scale;
      newScale = Math.min(Math.max(MIN_SCALE, newScale), MAX_SCALE);
      state.translateX = px - (px - state.translateX) * (newScale / oldScale);
      state.translateY = py - (py - state.translateY) * (newScale / oldScale);
      state.scale = newScale;
      update();
    }

    viewport.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      // Clicks on controls inside the viewport must not start a pan
      if (e.target.closest("button, input, .empty-card")) return;
      if (!state.panEnabled) return;
      state.isDragging = true;
      state.lastX = e.clientX;
      state.lastY = e.clientY;
    });

    window.addEventListener("mousemove", (e) => {
      if (!state.isDragging) return;
      state.translateX += e.clientX - state.lastX;
      state.translateY += e.clientY - state.lastY;
      state.lastX = e.clientX;
      state.lastY = e.clientY;
      update();
    });

    window.addEventListener("mouseup", () => {
      state.isDragging = false;
    });

    viewport.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const zoomFactor = 1 + -e.deltaY * 0.0015;
        const rect = viewport.getBoundingClientRect();
        zoomAt(e.clientX - rect.left, e.clientY - rect.top, state.scale * zoomFactor);
      },
      { passive: false }
    );

    function zoomBy(factor) {
      zoomAt(viewport.clientWidth / 2, viewport.clientHeight / 2, state.scale * factor);
    }

    // Fit the artwork into the view. Never enlarge past 100 % (= real size at 72 ppi on screen).
    function resetView() {
      const w = state.contentWidth;
      const h = state.contentHeight;
      if (!w || !h) {
        state.scale = 1;
        state.translateX = 0;
        state.translateY = 0;
        update();
        return;
      }
      const margin = 48;
      const fit = Math.min(
        (viewport.clientWidth - margin * 2) / w,
        (viewport.clientHeight - margin * 2) / h,
        1
      );
      state.scale = Math.max(MIN_SCALE, fit);
      state.translateX = (viewport.clientWidth - w * state.scale) / 2;
      state.translateY = (viewport.clientHeight - h * state.scale) / 2;
      update();
    }

    function setContentSize(width, height) {
      state.contentWidth = width;
      state.contentHeight = height;
    }

    function setReference({ x, y, scale }) {
      if (x != null) state.refX = x;
      if (y != null) state.refY = y;
      if (scale != null) state.refScale = scale;
      update();
    }

    window.addEventListener("resize", update);

    function setPanEnabled(enabled) {
      state.panEnabled = !!enabled;
      state.isDragging = false;
    }

    return { state, zoomBy, resetView, setContentSize, setReference, update, setPanEnabled };
  }

  window.EVTViewport = { createViewport };
})();
