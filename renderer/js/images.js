'use strict';
/* global U */

// Pictures (PNG, JPG, SVG, WebP, …). Each file is read as bytes and decoded
// here, so drawing it on a canvas never taints the canvas (the export reads the
// pixels back). Raster pictures are decoded once at full resolution with their
// EXIF rotation and colour profile applied, and always drawn with high-quality
// resampling. SVGs stay vector: they are redrawn sharp at whatever size they
// are shown or exported at.
const IM = (() => {
  const RE = /\.(png|jpe?g|jfif|svg|webp|bmp|gif|avif)$/i;
  const MAX_SIDE = 8192; // bigger photos are downscaled once to this (still 2x 4K)
  const cache = new Map(); // path -> { path, status, w, h, svg, src, thumb, thumbUrl, size, mtime, error, promise }
  const listeners = [];
  let pending = false;

  function onChange(f) { listeners.push(f); }
  function changed() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => { pending = false; for (const f of listeners) f(); });
  }

  // SVG lengths in CSS px
  const UNIT = { '': 1, px: 1, pt: 96 / 72, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, q: 96 / 101.6 };
  function svgLen(v) {
    const m = /^\s*\+?(\d*\.?\d+(?:e[+-]?\d+)?)\s*([a-z]*)\s*$/i.exec(v || '');
    if (!m) return null;
    const u = UNIT[m[2].toLowerCase()];
    const n = parseFloat(m[1]) * (u || 0);
    return u && n > 0 ? n : null;
  }

  // Give the SVG a pixel size (from width/height or the viewBox) and a viewBox,
  // so it has a known shape and scales as vector graphics.
  async function decodeSvg(bytes) {
    const doc = new DOMParser().parseFromString(new TextDecoder().decode(bytes), 'image/svg+xml');
    const root = doc.documentElement;
    if (!root || root.localName !== 'svg' || doc.getElementsByTagName('parsererror').length) throw new Error('Not a valid SVG file');
    const vb = (root.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
    const hasVb = vb.length === 4 && vb.every(Number.isFinite) && vb[2] > 0 && vb[3] > 0;
    let w = svgLen(root.getAttribute('width')), h = svgLen(root.getAttribute('height'));
    if (hasVb) {
      const ar = vb[2] / vb[3];
      if (!w && !h) { w = vb[2]; h = vb[3]; } else if (!w) w = h * ar; else if (!h) h = w / ar;
    } else {
      w = w || 300; h = h || 150;
      root.setAttribute('viewBox', `0 0 ${w} ${h}`);
    }
    root.setAttribute('width', String(w));
    root.setAttribute('height', String(h));
    const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(doc)], { type: 'image/svg+xml' }));
    const img = new Image();
    img.src = url;
    try { await img.decode(); } catch (_) { URL.revokeObjectURL(url); throw new Error('The SVG could not be drawn'); }
    return { src: img, w, h, svg: true, url };
  }

  async function decodeRaster(bytes) {
    const blob = new Blob([bytes]);
    let bmp;
    try { bmp = await createImageBitmap(blob, { imageOrientation: 'from-image', colorSpaceConversion: 'default' }); } catch (e) {
      try { bmp = await createImageBitmap(blob); } catch (_) { throw new Error('Unsupported or damaged picture file'); }
    }
    const w = bmp.width, h = bmp.height;
    if (Math.max(w, h) > MAX_SIDE) {
      const s = MAX_SIDE / Math.max(w, h);
      const big = bmp;
      bmp = await createImageBitmap(big, { resizeWidth: Math.round(w * s), resizeHeight: Math.round(h * s), resizeQuality: 'high' });
      big.close();
    }
    return { src: bmp, w, h, svg: false };
  }

  // small preview for the Media panel and the timeline
  function makeThumb(e) {
    const fit = Math.min(320 / e.w, 180 / e.h);
    const s = e.svg ? fit : Math.min(1, fit); // vectors are drawn at full thumbnail size
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(e.w * s));
    c.height = Math.max(1, Math.round(e.h * s));
    const g = c.getContext('2d');
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    g.drawImage(e.src, 0, 0, c.width, c.height);
    e.thumb = c;
    try { e.thumbUrl = c.toDataURL('image/png'); } catch (_) { e.thumbUrl = null; }
  }

  function get(path) { return path ? cache.get(path) || null : null; }
  function ready(path) { const e = get(path); return e && e.status === 'ready' ? e : null; }

  function ensure(path) {
    if (!path) return Promise.resolve(null);
    let e = cache.get(path);
    if (e && e.promise) return e.promise;
    e = { path, status: 'loading' };
    cache.set(path, e);
    e.promise = (async () => {
      try {
        const r = await U.call('image:read', path);
        const d = /\.svg$/i.test(path) ? await decodeSvg(r.bytes) : await decodeRaster(r.bytes);
        Object.assign(e, d, { size: r.size, mtime: r.mtime, status: 'ready' });
        makeThumb(e);
      } catch (err) {
        e.status = /not found/i.test(err.message) ? 'missing' : 'error';
        e.error = err.message;
      }
      changed();
      return e;
    })();
    return e.promise;
  }
  function forget(path) {
    const e = cache.get(path);
    if (!e) return;
    cache.delete(path);
    if (e.url) URL.revokeObjectURL(e.url);
    if (e.src && e.src.close) e.src.close();
  }

  // Draw a picture into the rectangle (any transform on g applies). SVGs are
  // drawn as vectors; bitmaps with high-quality filtering.
  function draw(g, e, x, y, w, h) {
    if (!e || e.status !== 'ready' || !(w > 0) || !(h > 0)) return false;
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    g.drawImage(e.src, x, y, w, h);
    return true;
  }

  // The largest rectangle with the picture's shape that fits W x H, centred
  // (whole pixels, so a picture the size of the frame is copied 1:1)
  function contain(iw, ih, W, H) {
    const s = Math.min(W / iw, H / ih);
    const w = Math.min(W, Math.max(1, Math.round(iw * s))), h = Math.min(H, Math.max(1, Math.round(ih * s)));
    return { x: Math.floor((W - w) / 2), y: Math.floor((H - h) / 2), w, h };
  }

  return { RE, isImage: (p) => RE.test(p || ''), get, ready, ensure, forget, draw, contain, onChange };
})();
