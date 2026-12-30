/**
 * Minimal PNG reader + pixel sampling helpers for E2E visual assertions.
 * Pure Node (zlib only): decodes 8-bit non-interlaced PNG screenshots from
 * Chrome/WebView2 so tests can verify rendered edge pixels without any deps.
 */
import { inflateSync } from "node:zlib";

/**
 * Decode an 8-bit RGB/RGBA PNG buffer into { width, height, channels, data }.
 * Supports filter types 0-4, non-interlaced, as emitted by CDP screenshots.
 */
export function decodePng(buf) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < sig.length; i++) {
    if (buf[i] !== sig[i]) throw new Error("not a PNG buffer");
  }
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  let bitDepth = 0;
  let interlace = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const chunk = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      bitDepth = chunk[8];
      colorType = chunk[9];
      interlace = chunk[12];
    } else if (type === "IDAT") {
      idat.push(chunk);
    } else if (type === "IEND") {
      break;
    }
    pos += 12 + len;
  }
  if (!width || !height) throw new Error("PNG missing IHDR");
  if (bitDepth !== 8) throw new Error(`unsupported PNG bit depth ${bitDepth}`);
  if (interlace !== 0) throw new Error("interlaced PNG not supported");
  const bppByType = { 0: 1, 2: 3, 4: 2, 6: 4 };
  const bpp = bppByType[colorType];
  if (!bpp) throw new Error(`unsupported PNG color type ${colorType}`);

  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const out = new Uint8Array(height * stride);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++];
    const rowStart = y * stride;
    const prevStart = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const rawByte = raw[rp++];
      const left = x >= bpp ? out[rowStart + x - bpp] : 0;
      const up = y > 0 ? out[prevStart + x] : 0;
      const upLeft = x >= bpp && y > 0 ? out[prevStart + x - bpp] : 0;
      let value;
      if (filter === 0) value = rawByte;
      else if (filter === 1) value = (rawByte + left) & 0xff;
      else if (filter === 2) value = (rawByte + up) & 0xff;
      else if (filter === 3) value = (rawByte + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        const pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        value = (rawByte + pred) & 0xff;
      } else {
        throw new Error(`unknown PNG filter ${filter}`);
      }
      out[rowStart + x] = value;
    }
  }
  return { width, height, bpp, data: out };
}

/** RGB at a pixel coordinate (clamped). */
export function rgbAt(img, x, y) {
  const px = Math.max(0, Math.min(img.width - 1, Math.round(x)));
  const py = Math.max(0, Math.min(img.height - 1, Math.round(y)));
  const i = (py * img.width + px) * img.bpp;
  if (img.bpp >= 3) return [img.data[i], img.data[i + 1], img.data[i + 2]];
  return [img.data[i], img.data[i], img.data[i]];
}

/** Most common colour inside a rectangle (the graph canvas background). */
export function dominantColor(img, rect) {
  const x0 = Math.max(0, Math.floor(rect.x));
  const y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(img.width, Math.ceil(rect.x + rect.width));
  const y1 = Math.min(img.height, Math.ceil(rect.y + rect.height));
  const counts = new Map();
  const step = 4;
  for (let y = y0; y < y1; y += step) {
    for (let x = x0; x < x1; x += step) {
      const [r, g, b] = rgbAt(img, x, y);
      const key = (r << 16) | (g << 8) | b;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
  }
  let bestKey = 0;
  let bestN = -1;
  for (const [k, n] of counts) {
    if (n > bestN) {
      bestN = n;
      bestKey = k;
    }
  }
  return [(bestKey >> 16) & 0xff, (bestKey >> 8) & 0xff, bestKey & 0xff];
}

function dist(rgb, bg) {
  return Math.hypot(rgb[0] - bg[0], rgb[1] - bg[1], rgb[2] - bg[2]);
}

/**
 * Max colour distance from background inside a small square patch around (x,y).
 * Sampling a patch keeps thin 1px antialiased edges stable across DPRs.
 */
export function patchContrast(img, x, y, bg, radius = 2) {
  let max = 0;
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      const d = dist(rgbAt(img, x + dx, y + dy), bg);
      if (d > max) max = d;
    }
  }
  return max;
}

/**
 * Sample `points` evenly between t0..t1 along the segment a->b (screenshot px)
 * and count how many patches contain ink distinctly different from background.
 * Returns { hits, total, maxContrasts }.
 */
export function segmentInk(img, a, b, bg, opts = {}) {
  const { t0 = 0.25, t1 = 0.75, points = 7, radius = 2, threshold = 24 } = opts;
  let hits = 0;
  const contrasts = [];
  for (let i = 0; i < points; i++) {
    const t = points === 1 ? 0.5 : t0 + ((t1 - t0) * i) / (points - 1);
    const x = a.x + (b.x - a.x) * t;
    const y = a.y + (b.y - a.y) * t;
    const c = patchContrast(img, x, y, bg, radius);
    contrasts.push(Math.round(c));
    if (c > threshold) hits++;
  }
  return { hits, total: points, contrasts };
}