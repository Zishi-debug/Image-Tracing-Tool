// image-info.js
// Reads the resolution (ppi) stored inside PNG and JPEG files, so an image exported
// from an Illustrator template keeps its real size.
//
//   PNG : pHYs chunk (pixels per metre)
//   JPEG: JFIF APP0 density, then EXIF XResolution / ResolutionUnit
//
// Returns { ppi, source } where source is "png-phys" | "jfif" | "exif" | null.
// ppi is null when the file does not record a usable resolution.

(function () {
  const MIN_PPI = 30;
  const MAX_PPI = 2400;

  function plausible(ppi) {
    return Number.isFinite(ppi) && ppi >= MIN_PPI && ppi <= MAX_PPI;
  }

  // PNG stores pixels per metre as an integer, so 72 ppi comes back as 72.01.
  // Snap to common values when within 0.5 %.
  const COMMON_PPI = [72, 96, 100, 150, 200, 240, 300, 400, 600, 1200];
  function round2(v) {
    for (const c of COMMON_PPI) {
      if (Math.abs(v - c) / c < 0.005) return c;
    }
    return Math.round(v * 100) / 100;
  }

  function readPngPpi(view) {
    // Signature: 89 50 4E 47 0D 0A 1A 0A
    let offset = 8;
    while (offset + 8 <= view.byteLength) {
      const length = view.getUint32(offset);
      const type = String.fromCharCode(
        view.getUint8(offset + 4), view.getUint8(offset + 5),
        view.getUint8(offset + 6), view.getUint8(offset + 7)
      );
      if (type === "pHYs" && length >= 9) {
        const ppuX = view.getUint32(offset + 8);
        const unit = view.getUint8(offset + 16);
        if (unit === 1) {
          // pixels per metre -> pixels per inch
          const ppi = round2(ppuX * 0.0254);
          return plausible(ppi) ? { ppi, source: "png-phys" } : null;
        }
        return null;
      }
      if (type === "IDAT" || type === "IEND") break; // pHYs must come before IDAT
      offset += 12 + length;
    }
    return null;
  }

  function readExifResolution(view, start, length) {
    // start points at "Exif\0\0"
    const tiff = start + 6;
    if (tiff + 8 > view.byteLength) return null;
    const order = view.getUint16(tiff);
    const little = order === 0x4949;
    if (!little && order !== 0x4d4d) return null;
    const u16 = (o) => view.getUint16(o, little);
    const u32 = (o) => view.getUint32(o, little);

    const ifd0 = tiff + u32(tiff + 4);
    if (ifd0 + 2 > view.byteLength) return null;
    const count = u16(ifd0);
    let xRes = null;
    let unit = 2; // EXIF default: inches
    for (let i = 0; i < count; i++) {
      const entry = ifd0 + 2 + i * 12;
      if (entry + 12 > Math.min(view.byteLength, start + length)) break;
      const tag = u16(entry);
      if (tag === 0x011a) {
        const valueOffset = tiff + u32(entry + 8);
        if (valueOffset + 8 <= view.byteLength) {
          const num = u32(valueOffset);
          const den = u32(valueOffset + 4) || 1;
          xRes = num / den;
        }
      } else if (tag === 0x0128) {
        unit = u16(entry + 8);
      }
    }
    if (xRes == null) return null;
    let ppi = null;
    if (unit === 2) ppi = xRes;
    else if (unit === 3) ppi = xRes * 2.54;
    if (ppi == null) return null;
    ppi = round2(ppi);
    return plausible(ppi) ? { ppi, source: "exif" } : null;
  }

  function readJpegPpi(view) {
    let offset = 2; // after SOI (FFD8)
    let exifResult = null;
    while (offset + 4 <= view.byteLength) {
      if (view.getUint8(offset) !== 0xff) break;
      const marker = view.getUint8(offset + 1);
      if (marker === 0xd9 || marker === 0xda) break; // EOI or start of scan
      const length = view.getUint16(offset + 2);
      const segStart = offset + 4;

      if (marker === 0xe0 && length >= 16) {
        // "JFIF\0"
        const id = String.fromCharCode(
          view.getUint8(segStart), view.getUint8(segStart + 1),
          view.getUint8(segStart + 2), view.getUint8(segStart + 3)
        );
        if (id === "JFIF") {
          const units = view.getUint8(segStart + 7);
          const xDensity = view.getUint16(segStart + 8);
          let ppi = null;
          if (units === 1) ppi = xDensity;
          else if (units === 2) ppi = xDensity * 2.54;
          if (ppi != null) {
            ppi = round2(ppi);
            if (plausible(ppi)) return { ppi, source: "jfif" };
          }
        }
      } else if (marker === 0xe1 && length >= 14 && !exifResult) {
        const id = String.fromCharCode(
          view.getUint8(segStart), view.getUint8(segStart + 1),
          view.getUint8(segStart + 2), view.getUint8(segStart + 3)
        );
        if (id === "Exif") exifResult = readExifResolution(view, segStart, length - 2);
      }
      offset += 2 + length;
    }
    return exifResult;
  }

  function readImagePpi(arrayBuffer) {
    try {
      const view = new DataView(arrayBuffer);
      if (view.byteLength < 12) return { ppi: null, source: null };
      if (view.getUint32(0) === 0x89504e47) {
        return readPngPpi(view) || { ppi: null, source: null };
      }
      if (view.getUint16(0) === 0xffd8) {
        return readJpegPpi(view) || { ppi: null, source: null };
      }
    } catch (err) {
      console.warn("Could not read image resolution:", err);
    }
    return { ppi: null, source: null };
  }

  if (typeof window !== "undefined") window.EVTImageInfo = { readImagePpi };
  if (typeof module !== "undefined") module.exports = { readImagePpi };
})();
