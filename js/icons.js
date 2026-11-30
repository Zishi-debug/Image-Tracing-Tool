// icons.js
// Inline SVG icons so the tool works offline (VSPT used the Google Material Symbols font).
// Usage in HTML: <i data-icon="upload"></i>  (optional extra classes: <i data-icon="upload" class="icon-lg">)

(function () {
  const P = (d) => `<path d="${d}"/>`;
  const C = (cx, cy, r, fill) => `<circle cx="${cx}" cy="${cy}" r="${r}"${fill ? ' fill="currentColor" stroke="none"' : ""}/>`;

  const ICONS = {
    upload: P("M12 15V3") + P("M7 8l5-5 5 5") + P("M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"),
    image: '<rect x="3" y="3" width="18" height="18" rx="2"/>' + C(9, 9, 2) + P("M21 15l-5-5L5 21"),
    tune: P("M4 6h9") + P("M17 6h3") + C(15, 6, 2) + P("M4 12h3") + P("M11 12h9") + C(9, 12, 2) + P("M4 18h11") + P("M19 18h1") + C(17, 18, 2),
    plus: P("M12 5v14") + P("M5 12h14"),
    minus: P("M5 12h14"),
    focus: P("M4 8V4h4") + P("M16 4h4v4") + P("M20 16v4h-4") + P("M8 20H4v-4") + C(12, 12, 3),
    download: P("M12 3v12") + P("M7 10l5 5 5-5") + P("M4 21h16"),
    save: P("M5 3h11l3 3v13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z") + P("M7 3v5h8") + P("M7 21v-7h10v7"),
    folder: P("M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"),
    help: C(12, 12, 9) + P("M9.6 9.2a2.5 2.5 0 1 1 3.4 2.3c-.6.3-1 .8-1 1.5v.5") + P("M12 17h.01"),
    info: C(12, 12, 9) + P("M12 11v5") + P("M12 8h.01"),
    ruler: '<rect x="2.5" y="7.5" width="19" height="9" rx="1.5"/>' + P("M7 7.5v3") + P("M11 7.5v4") + P("M15 7.5v3") + P("M19 7.5v4"),
    palette: P("M12 3a9 9 0 1 0 0 18c1 0 1.6-.8 1.6-1.6 0-.4-.2-.8-.4-1.1-.3-.3-.4-.7-.4-1.1 0-.9.7-1.6 1.6-1.6H16a5 5 0 0 0 5-5C21 6.4 17 3 12 3z")
      + C(7.5, 11, 1.2, true) + C(10, 7, 1.2, true) + C(14.5, 7, 1.2, true),
    layers: P("M12 3l9 5-9 5-9-5z") + P("M3 13l9 5 9-5"),
    sparkle: P("M12 3l1.8 4.2L18 9l-4.2 1.8L12 15l-1.8-4.2L6 9l4.2-1.8z") + P("M19 15l.8 1.7 1.7.8-1.7.8L19 20l-.8-1.7-1.7-.8 1.7-.8z"),
    line: P("M3 17c3-6 6-9 9-6s5 3 9-4"),
    needle: P("M4 20L18 6") + '<ellipse cx="19" cy="5" rx="1.6" ry="2.6" transform="rotate(45 19 5)"/>' + P("M4 20c-1.5-3 1-5 3-3.5s4.5-.5 3-3"),
    eye: P("M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z") + C(12, 12, 3),
    contrast: C(12, 12, 9) + '<path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor" stroke="none"/>',
    close: P("M6 6l12 12") + P("M18 6L6 18"),
    eyedropper: P("M14.5 4.5l5 5") + P("M17 2.5a2.1 2.1 0 0 1 3 3l-2 2-3-3z") + P("M15 7.5L6 16.5 5 19l2.5-1 9-9"),
    merge: P("M6 4v4a6 6 0 0 0 6 6h0a6 6 0 0 0 6-6V4") + P("M12 14v6"),
    refresh: P("M20 11a8 8 0 1 0-2.3 5.7") + P("M20 4v7h-7"),
    lock: '<rect x="5" y="11" width="14" height="9" rx="2"/>' + P("M8 11V8a4 4 0 0 1 8 0v3"),
    unlock: '<rect x="5" y="11" width="14" height="9" rx="2"/>' + P("M8 11V8a4 4 0 0 1 7.5-2"),
    trash: P("M4 7h16") + P("M10 11v6") + P("M14 11v6") + P("M6 7l1 13h10l1-13") + P("M9 7V4h6v3"),
    pen: P("M12 19l7-7 3 3-7 7-3-3z") + P("M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z") + P("M2 2l7.586 7.586") + C(11, 11, 2),
    swap: P("M7 4L3 8l4 4") + P("M3 8h14") + P("M17 20l4-4-4-4") + P("M21 16H7"),
  };

  function svgFor(name, extraClass) {
    const body = ICONS[name];
    if (!body) return "";
    return `<svg class="icon ${extraClass || ""}" viewBox="0 0 24 24" aria-hidden="true">${body}</svg>`;
  }

  function hydrateIcons(root) {
    (root || document).querySelectorAll("i[data-icon]").forEach((el) => {
      const html = svgFor(el.getAttribute("data-icon"), el.className);
      if (html) el.outerHTML = html;
    });
  }

  window.EVTIcons = { svgFor, hydrateIcons };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => hydrateIcons());
  } else {
    hydrateIcons();
  }
})();
