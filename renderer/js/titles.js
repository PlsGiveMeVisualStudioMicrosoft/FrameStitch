'use strict';
/* global U, S, FX, P, IM */

// Titles: fonts, layout and drawing. The same code draws the preview (vector
// text at screen resolution, over the video) and the export images (vector
// text at the video's own resolution), so both look the same: same font file,
// same line breaks, same positions.
const TT = (() => {
  // ---- fonts ---------------------------------------------------------------------
  // Every font is loaded from its file (FontFace from the file's bytes), never
  // by family name, so preview and export always use exactly the same file.
  const fonts = new Map(); // path -> { path, family, style, weight, italic, wght, face, status, size, mtime, error }
  let faceSeq = 0;
  let sysFonts = null;
  let sysPromise = null;
  const userFonts = new Set(); // paths loaded by the user
  const listeners = [];
  const EMOJI = '"Segoe UI Emoji", "Noto Color Emoji", "Apple Color Emoji", "Segoe UI Symbol"';

  function onChange(f) { listeners.push(f); }
  function changed() { layoutCache.clear(); for (const f of listeners) f(); }

  function systemFonts() {
    if (!sysPromise) {
      sysPromise = U.call('fonts:list').then((l) => { sysFonts = l; return l; }).catch(() => { sysFonts = []; return []; });
    }
    return sysPromise;
  }

  function fontEntry(path) { return path ? fonts.get(path) || null : null; }

  // Load a font file (once). Resolves to the entry; status 'missing' / 'error' on failure.
  function ensureFont(path) {
    if (!path) return Promise.resolve(null);
    let f = fonts.get(path);
    if (f && f.promise) return f.promise;
    f = { path, family: U.stripExt(U.basename(path)), style: '', weight: 400, italic: false, wght: null, face: `fsf_${++faceSeq}`, status: 'loading' };
    fonts.set(path, f);
    f.promise = (async () => {
      try {
        const info = await U.call('fonts:info', path);
        Object.assign(f, { family: info.family, style: info.style, weight: info.weight, italic: info.italic, wght: info.wght, size: info.size, mtime: info.mtime });
        const bytes = await U.call('fonts:read', path);
        const desc = { weight: f.wght ? `${Math.round(f.wght[0])} ${Math.round(f.wght[1])}` : String(f.weight), style: f.italic ? 'italic' : 'normal' };
        const ff = new FontFace(f.face, bytes, desc);
        await ff.load();
        document.fonts.add(ff);
        f.status = 'ready';
      } catch (e) {
        f.status = /not found/i.test(e.message) ? 'missing' : 'error';
        f.error = e.message;
      }
      changed();
      return f;
    })();
    return f.promise;
  }
  function forgetFont(path) { fonts.delete(path); }

  // Families for the font menu: installed fonts + files the user loaded or the project uses
  function families() {
    const map = new Map();
    const add = (x, user) => {
      if (!x || !x.family) return;
      if (!map.has(x.family)) map.set(x.family, { family: x.family, faces: [], user: false });
      const fam = map.get(x.family);
      if (!fam.faces.some((y) => y.path === x.path)) fam.faces.push({ path: x.path, style: x.style || 'Regular', weight: x.weight, italic: x.italic, wght: x.wght });
      if (user) fam.user = true;
    };
    for (const x of sysFonts || []) add(x, false);
    for (const p of userFonts) add(fonts.get(p), true);
    for (const t of S.state.tclips) { const f = fonts.get(t.fontPath); if (f && f.status === 'ready') add(f, !(sysFonts || []).some((s) => s.path === f.path)); }
    for (const fam of map.values()) fam.faces.sort((a, b) => a.weight - b.weight || (a.italic ? 1 : 0) - (b.italic ? 1 : 0));
    return [...map.values()].sort((a, b) => a.family.localeCompare(b.family));
  }
  async function loadUserFonts(paths) {
    const out = [];
    for (const p of paths) {
      userFonts.add(p);
      const f = await ensureFont(p);
      if (f && f.status === 'ready') out.push(f);
      else U.toast(`Could not load ${U.basename(p)}: ${f ? f.error : 'unknown error'}`, { error: true });
    }
    changed();
    return out;
  }
  // A good default: a bold, common sans-serif
  async function defaultFont() {
    const list = await systemFonts();
    for (const fam of ['Segoe UI', 'Arial', 'Helvetica Neue', 'Helvetica', 'Roboto', 'DejaVu Sans', 'Liberation Sans', 'Noto Sans']) {
      const faces = list.filter((x) => x.family === fam && !x.italic);
      if (!faces.length) continue;
      faces.sort((a, b) => Math.abs(a.weight - 700) - Math.abs(b.weight - 700));
      return faces[0];
    }
    return list.find((x) => !x.italic) || null;
  }

  function fontCss(t, px) {
    const f = fontEntry(t.fontPath);
    // emoji fonts also have digits, # and *: they only fill in what the text font lacks
    const fam = f && f.status === 'ready' ? `"${f.face}", ${EMOJI}, sans-serif` : `"Segoe UI", Arial, sans-serif, ${EMOJI}`;
    const weight = f && f.status === 'ready' ? (f.wght ? U.clamp(t.weight || 400, f.wght[0], f.wght[1]) : f.weight) : (t.weight || 400);
    const style = t.italic && !(f && f.italic) ? 'italic ' : f && f.italic ? 'italic ' : '';
    return `${style}${Math.round(weight)} ${px}px ${fam}`;
  }

  // ---- layout --------------------------------------------------------------------
  // Line breaks and metrics, computed at the frame's own resolution (W x H).
  // The preview reuses them at screen size, so lines always break the same way.
  const measureCtx = new OffscreenCanvas(8, 8).getContext('2d');
  const layoutCache = new Map();
  const graphemes = (s) => (Intl.Segmenter ? [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(s)].map((x) => x.segment) : [...s]);

  // Picture overlays (kind 'image') use the same machinery: x, y is the
  // picture's centre, w its width (share of the frame width), ar its height/width.
  function imageOf(t) { const im = S.state.images.get(t.img); return im ? IM.get(im.path) : null; }
  function imageLayout(t, W, H) {
    const w = Math.max(2, Math.round((t.w > 0 ? t.w : 0.3) * W));
    const h = Math.max(2, Math.round(w * (t.ar > 0 ? t.ar : 1)));
    return { image: true, W, H, px: Math.min(w, h) / 4, trackPx: 0, lines: [], asc: 0, desc: 0, lineH: h, blockW: w, boxW: w, blockH: h, nGraph: 0, nWords: 0 };
  }

  function layout(t, W, H) {
    if (t.kind === 'image') return imageLayout(t, W, H);
    const key = JSON.stringify([t.text, t.fontPath, t.weight, t.italic, t.size, t.tracking, t.leading, t.w, W, H, (fontEntry(t.fontPath) || {}).status]);
    let L = layoutCache.get(key);
    if (L) return L;
    const px = Math.max(1, t.size * H);
    const g = measureCtx;
    g.font = fontCss(t, px);
    const trackPx = ((t.tracking || 0) / 1000) * px;
    g.letterSpacing = `${trackPx}px`;
    const width = (s) => (s ? g.measureText(s).width - trackPx : 0);
    const maxW = t.w > 0 ? t.w * W : Infinity;
    const lines = [];
    let offset = 0;
    for (const para of String(t.text || '').split('\n')) {
      const tokens = para.split(/(\s+)/).filter((x) => x !== '');
      let line = '', lineStart = offset;
      const push = (s, start) => lines.push({ text: s.replace(/\s+$/, ''), start, width: width(s.replace(/\s+$/, '')) });
      let pos = offset;
      for (const tok of tokens) {
        const cand = line + tok;
        if (!line || /^\s+$/.test(tok) || width(cand.replace(/\s+$/, '')) <= maxW) {
          if (!line && /^\s+$/.test(tok)) { lineStart = pos + tok.length; pos += tok.length; continue; }
          if (!line && width(tok) > maxW) {
            // a word longer than the line: break it between characters
            let part = '';
            let ps = pos;
            for (const gch of graphemes(tok)) {
              if (part && width(part + gch) > maxW) { push(part, ps); ps += part.length; part = ''; }
              part += gch;
            }
            line = part; lineStart = ps;
          } else line = cand;
          pos += tok.length;
          continue;
        }
        push(line, lineStart);
        line = tok; lineStart = pos;
        pos += tok.length;
      }
      push(line, lineStart);
      offset += para.length + 1;
    }
    const m = g.measureText('HgÅÉqjy');
    const asc = m.fontBoundingBoxAscent != null ? m.fontBoundingBoxAscent : px * 0.9;
    const desc = m.fontBoundingBoxDescent != null ? m.fontBoundingBoxDescent : px * 0.25;
    const lineH = px * (t.leading || 1.2);
    const blockW = Math.max(0, ...lines.map((l) => l.width));
    // ink extents of each line (for tight export images)
    for (const l of lines) {
      const mm = g.measureText(l.text || ' ');
      l.inkL = mm.actualBoundingBoxLeft || 0; l.inkR = mm.actualBoundingBoxRight || l.width;
      l.inkA = Math.max(mm.actualBoundingBoxAscent || 0, asc); l.inkD = Math.max(mm.actualBoundingBoxDescent || 0, desc);
      const gs = graphemes(l.text);
      l.graphemes = gs;
      // words with their x offsets inside the line (for word-by-word)
      l.words = [];
      const re = /\S+/g;
      let mt;
      while ((mt = re.exec(l.text))) l.words.push({ text: mt[0], x: width(l.text.slice(0, mt.index)) + (mt.index ? trackPx : 0) });
    }
    L = { px, trackPx, lines, asc, desc, lineH, blockW, boxW: t.w > 0 ? maxW : blockW, blockH: lines.length * lineH, font: g.font, W, H };
    L.nGraph = lines.reduce((x, l) => x + l.graphemes.length, 0);
    L.nWords = lines.reduce((x, l) => x + l.words.length, 0);
    if (layoutCache.size > 300) layoutCache.clear();
    layoutCache.set(key, L);
    return L;
  }

  // Positions in frame pixels: wrap box, each line's x and baseline, text box
  function geometry(t, L) {
    const { W, H } = L;
    if (L.image) {
      // whole pixels: a picture shown at its own size stays pixel-sharp
      const x0 = Math.round(t.x * W - L.boxW / 2), y0 = Math.round(t.y * H - L.blockH / 2);
      return { x0, y0, w: L.boxW, h: L.blockH, lines: [], text: { x0, y0, x1: x0 + L.boxW, y1: y0 + L.blockH }, cx: x0 + L.boxW / 2, cy: y0 + L.blockH / 2 };
    }
    const ax = t.x * W;
    const x0 = t.align === 'left' ? ax : t.align === 'right' ? ax - L.boxW : ax - L.boxW / 2;
    const y0 = t.y * H - L.blockH / 2;
    const base = (L.lineH - (L.asc + L.desc)) / 2 + L.asc;
    const lines = L.lines.map((l, i) => {
      const x = t.align === 'left' ? x0 : t.align === 'right' ? x0 + L.boxW - l.width : x0 + (L.boxW - l.width) / 2;
      return { l, x, y: y0 + i * L.lineH + base };
    });
    let tx0 = Infinity, tx1 = -Infinity;
    for (const g of lines) { if (!g.l.text) continue; tx0 = Math.min(tx0, g.x); tx1 = Math.max(tx1, g.x + g.l.width); }
    if (tx0 === Infinity) { tx0 = x0; tx1 = x0; }
    return { x0, y0, w: L.boxW, h: L.blockH, lines, text: { x0: tx0, y0, x1: tx1, y1: y0 + L.blockH }, cx: (tx0 + tx1) / 2, cy: y0 + L.blockH / 2 };
  }

  function hexRgba(hex, a) {
    const n = parseInt(String(hex || '#000000').slice(1), 16) || 0;
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }

  // Ink bounds (frame pixels) of a title at a given motion, with outline, box and shadow
  function bounds(t, L, m) {
    const G = geometry(t, L);
    const px = L.px;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const grow = (a, b, c, d) => { x0 = Math.min(x0, a); y0 = Math.min(y0, b); x1 = Math.max(x1, c); y1 = Math.max(y1, d); };
    const ow = t.outline && !L.image ? t.outlineWidth * px : 0;
    if (L.image) grow(G.x0, G.y0, G.x0 + G.w, G.y0 + G.h);
    for (const g of G.lines) {
      if (!g.l.text) continue;
      grow(g.x - g.l.inkL - ow, g.y - g.l.inkA - ow, g.x + Math.max(g.l.inkR, g.l.width) + ow, g.y + g.l.inkD + ow);
    }
    if (t.box && !L.image) { const pad = t.boxPad * px; grow(G.text.x0 - pad, G.text.y0 - pad, G.text.x1 + pad, G.text.y1 + pad); }
    if (x0 === Infinity) return null;
    // margin for antialiasing and glyphs that reach past their metrics
    const mg = L.image ? 2 : 2 + px * 0.04;
    x0 -= mg; y0 -= mg; x1 += mg; y1 += mg;
    // motion
    const s = m.scale;
    if (s !== 1) {
      x0 = G.cx + (x0 - G.cx) * s; x1 = G.cx + (x1 - G.cx) * s;
      y0 = G.cy + (y0 - G.cy) * s; y1 = G.cy + (y1 - G.cy) * s;
    }
    const dx = m.dx * L.H, dy = m.dy * L.H;
    x0 += dx; x1 += dx; y0 += dy; y1 += dy;
    if (t.shadow) {
      const sb = t.shadowBlur * px * s * 1.6, sx = t.shadowX * px * s, sy = t.shadowY * px * s;
      grow(x0 + sx - sb, y0 + sy - sb, x1 + sx + sb, y1 + sy + sb);
    }
    return { x0, y0, x1, y1 };
  }

  const NO_MOTION = { dx: 0, dy: 0, scale: 1, reveal: 1, wordIn: 1, wordOut: 0 };

  // Draw the title's content (box, outline, text) into g, whose transform maps
  // frame pixels to device pixels with scale k (and no rotation).
  function drawContent(g, t, L, m, k) {
    const G = geometry(t, L);
    const px = L.px;
    g.save();
    g.translate(m.dx * L.H, m.dy * L.H);
    if (m.scale !== 1) { g.translate(G.cx, G.cy); g.scale(m.scale, m.scale); g.translate(-G.cx, -G.cy); }
    if (L.image) { IM.draw(g, imageOf(t), G.x0, G.y0, G.w, G.h); g.restore(); return; }
    if (t.box) {
      const pad = t.boxPad * px;
      const bx = G.text.x0 - pad, by = G.text.y0 - pad, bw = G.text.x1 - G.text.x0 + 2 * pad, bh = G.text.y1 - G.text.y0 + 2 * pad;
      g.fillStyle = hexRgba(t.boxColor, U.clamp(t.boxOpacity, 0, 1));
      g.beginPath();
      if (g.roundRect) g.roundRect(bx, by, bw, bh, Math.min(t.boxRadius * px, bw / 2, bh / 2));
      else g.rect(bx, by, bw, bh);
      g.fill();
    }
    g.font = L.font;
    g.letterSpacing = `${L.trackPx}px`;
    g.textBaseline = 'alphabetic';
    g.textAlign = 'left';
    g.lineJoin = 'round';
    g.miterLimit = 2;
    const fill = hexRgba(t.color, 1);
    const stroke = t.outline && t.outlineWidth > 0 ? hexRgba(t.outlineColor, 1) : null;
    if (stroke) g.lineWidth = 2 * t.outlineWidth * px;
    const draw = (s, x, y) => {
      if (!s) return;
      if (stroke) { g.strokeStyle = stroke; g.strokeText(s, x, y); }
      g.fillStyle = fill;
      g.fillText(s, x, y);
    };
    let left = m.reveal >= 1 ? Infinity : Math.ceil(m.reveal * L.nGraph - 1e-9);
    const words = m.wordIn < 1 || m.wordOut > 0;
    let wi = 0;
    for (const ln of G.lines) {
      if (words) {
        for (const w of ln.l.words) {
          const a = FX.wordAlpha(m, wi++, L.nWords);
          if (a <= 0) continue;
          g.globalAlpha = a;
          draw(w.text, ln.x + w.x, ln.y);
        }
        g.globalAlpha = 1;
        continue;
      }
      if (left <= 0) break;
      if (left >= ln.l.graphemes.length) { draw(ln.l.text, ln.x, ln.y); left -= ln.l.graphemes.length; continue; }
      draw(ln.l.graphemes.slice(0, left).join(''), ln.x, ln.y);
      left = 0;
    }
    g.restore();
  }

  let layerCanvas = null;
  function layerFor(w, h) {
    if (!layerCanvas || layerCanvas.width < w || layerCanvas.height < h) layerCanvas = new OffscreenCanvas(Math.max(w, layerCanvas ? layerCanvas.width : 0), Math.max(h, layerCanvas ? layerCanvas.height : 0));
    return layerCanvas;
  }

  // Draw a title onto ctx. tf = [k, ox, oy]: device = frame * k + o.
  // alpha: fade (and the title's own opacity is applied too).
  function drawTitle(ctx, t, L, m, alpha, tf, devW, devH) {
    const [k, ox, oy] = tf;
    const a = U.clamp((t.opacity != null ? t.opacity : 1) * alpha, 0, 1);
    if (a <= 0) return;
    // draw into a layer first so box, outline and text fade as one and cast one shadow
    const layer = layerFor(devW, devH);
    const lg = layer.getContext('2d');
    lg.setTransform(1, 0, 0, 1, 0, 0);
    lg.clearRect(0, 0, devW, devH);
    lg.setTransform(k, 0, 0, k, ox, oy);
    drawContent(lg, t, L, m, k);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = a;
    if (t.shadow) {
      const s = m.scale * k;
      ctx.shadowColor = hexRgba(t.shadowColor, U.clamp(t.shadowOpacity, 0, 1));
      ctx.shadowBlur = t.shadowBlur * L.px * s;
      ctx.shadowOffsetX = t.shadowX * L.px * s;
      ctx.shadowOffsetY = t.shadowY * L.px * s;
    }
    ctx.drawImage(layer, 0, 0, devW, devH, 0, 0, devW, devH);
    ctx.restore();
  }

  // Look of title t at frame j of its N frames
  function frameState(t, L, fps, j) {
    const tm = FX.titleTiming(t, t.len, fps);
    const m = FX.titleMotion(t, tm, FX.titleAnim(tm, j));
    return { tm, m, alpha: FX.titleAlpha(tm, j) };
  }

  // ---- preview overlay ------------------------------------------------------------
  const screen = U.$('#screen');
  const cv = U.$('#title-layer');
  const cx = cv.getContext('2d');
  const scv = U.$('#still-layer'); // full-screen pictures on V1, under the effects and titles
  const sx = scv.getContext('2d');
  let stillKey = '';
  let view = { k: 1, ox: 0, oy: 0, dpr: 1, w: 0, h: 0 };
  let dirty = false;
  let drag = null;
  let hover = null;

  function frameSize() { return { W: S.state.width || 1920, H: S.state.height || 1080 }; }

  // the project frame inside the screen; recomputed when the screen or the
  // project size changes (a project can load after the last resize)
  function fitView() {
    const { W, H } = frameSize();
    const k = Math.min(view.w / W, view.h / H) || 1;
    Object.assign(view, { k, ox: (view.w - W * k) / 2, oy: (view.h - H * k) / 2, W, H });
  }
  function syncView() { const { W, H } = frameSize(); if (W !== view.W || H !== view.H) fitView(); }
  function resize() {
    const dpr = window.devicePixelRatio || 1;
    const r = screen.getBoundingClientRect();
    cv.width = Math.max(1, Math.round(r.width * dpr));
    cv.height = Math.max(1, Math.round(r.height * dpr));
    scv.width = cv.width; scv.height = cv.height;
    stillKey = '';
    Object.assign(view, { dpr, w: r.width, h: r.height });
    fitView();
    redraw();
  }
  new ResizeObserver(resize).observe(screen);

  function redraw() {
    if (dirty) return;
    dirty = true;
    requestAnimationFrame(draw);
  }

  function activeTitles(frame) { return S.titlesAt(frame).map((x) => x.t); }

  function tfDevice() { return [view.k * view.dpr, view.ox * view.dpr, view.oy * view.dpr]; }

  // the picture of a still on V1 under the playhead, fitted with black bars
  function drawStill(f) {
    const L = S.itemAt(f);
    const im = L && L.c.type === 'still' ? S.state.images.get(L.c.img) : null;
    const e = im ? IM.get(im.path) : null;
    if (im && !e) IM.ensure(im.path);
    const ok = e && e.status === 'ready';
    const key = ok ? `${im.path}|${scv.width}x${scv.height}|${view.k}|${view.W}x${view.H}` : '';
    if (key === stillKey) return;
    stillKey = key;
    sx.setTransform(1, 0, 0, 1, 0, 0);
    sx.clearRect(0, 0, scv.width, scv.height);
    if (!ok) return;
    const { W, H } = frameSize();
    const k = view.k * view.dpr, ox = view.ox * view.dpr, oy = view.oy * view.dpr;
    const r = IM.contain(e.w, e.h, W, H);
    sx.fillStyle = '#000';
    sx.fillRect(ox, oy, W * k, H * k);
    IM.draw(sx, e, ox + r.x * k, oy + r.y * k, r.w * k, r.h * k);
  }

  function draw() {
    dirty = false;
    syncView();
    cx.setTransform(1, 0, 0, 1, 0, 0);
    cx.clearRect(0, 0, cv.width, cv.height);
    drawStill(S.state.playhead);
    if (!S.total && !S.state.tclips.length) return;
    const { W, H } = frameSize();
    const fps = S.fpsV();
    const f = S.state.playhead;
    const tf = tfDevice();
    for (const t of activeTitles(f)) {
      if (t.fontPath && !fontEntry(t.fontPath)) ensureFont(t.fontPath);
      if (t.kind === 'image') { const im = S.state.images.get(t.img); if (im && !IM.get(im.path)) IM.ensure(im.path); }
      const L = layout(t, W, H);
      const { m, alpha } = frameState(t, L, fps, f - t.start);
      drawTitle(cx, t, L, m, alpha, tf, cv.width, cv.height);
    }
    // selection frame + handles (CSS px)
    if (P.playing) return;
    cx.setTransform(view.dpr, 0, 0, view.dpr, 0, 0);
    for (const t of activeTitles(f)) {
      const sel = S.state.selection.has(t.id);
      if (!sel && hover !== t.id) continue;
      const r = boxRect(t);
      cx.strokeStyle = sel ? '#e8a33d' : 'rgba(232,163,61,0.55)';
      cx.lineWidth = 1;
      cx.setLineDash(sel ? [] : [4, 3]);
      cx.strokeRect(Math.round(r.x) + 0.5, Math.round(r.y) + 0.5, Math.round(r.w), Math.round(r.h));
      cx.setLineDash([]);
      if (sel) for (const hd of handles(r, t)) { cx.fillStyle = '#e8a33d'; cx.fillRect(hd.x - 4, hd.y - 4, 8, 8); cx.strokeStyle = '#1b1305'; cx.strokeRect(hd.x - 3.5, hd.y - 3.5, 7, 7); }
    }
    if (drag && drag.snapX != null) { cx.strokeStyle = '#ffd84a'; cx.setLineDash([4, 4]); const x = view.ox + drag.snapX * view.k; cx.beginPath(); cx.moveTo(x, view.oy); cx.lineTo(x, view.oy + H * view.k); cx.stroke(); cx.setLineDash([]); }
    if (drag && drag.snapY != null) { cx.strokeStyle = '#ffd84a'; cx.setLineDash([4, 4]); const y = view.oy + drag.snapY * view.k; cx.beginPath(); cx.moveTo(view.ox, y); cx.lineTo(view.ox + W * view.k, y); cx.stroke(); cx.setLineDash([]); }
  }

  // wrap box of a title in CSS px of the viewer
  function boxRect(t) {
    const { W, H } = frameSize();
    const L = layout(t, W, H);
    const G = geometry(t, L);
    const x0 = t.w > 0 ? G.x0 : G.text.x0, x1 = t.w > 0 ? G.x0 + G.w : G.text.x1;
    const pad = t.box ? t.boxPad * L.px : 0;
    return { x: view.ox + (x0 - pad) * view.k, y: view.oy + (G.y0 - pad) * view.k, w: Math.max(6, (x1 - x0 + 2 * pad) * view.k), h: Math.max(6, (G.h + 2 * pad) * view.k) };
  }
  // pictures only get corner handles (they always keep their shape)
  function handles(r, t) {
    const hs = [{ id: 'nw', x: r.x, y: r.y }, { id: 'ne', x: r.x + r.w, y: r.y }, { id: 'sw', x: r.x, y: r.y + r.h }, { id: 'se', x: r.x + r.w, y: r.y + r.h }];
    if (!t || t.kind !== 'image') hs.push({ id: 'w', x: r.x, y: r.y + r.h / 2 }, { id: 'e', x: r.x + r.w, y: r.y + r.h / 2 });
    return hs;
  }
  function local(e) { syncView(); const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
  function hitTitle(p) {
    const ts = activeTitles(S.state.playhead).reverse();
    for (const t of ts) {
      const r = boxRect(t);
      if (p.x >= r.x - 3 && p.x <= r.x + r.w + 3 && p.y >= r.y - 3 && p.y <= r.y + r.h + 3) return t;
    }
    return null;
  }
  function hitHandle(p) {
    for (const t of activeTitles(S.state.playhead)) {
      if (!S.state.selection.has(t.id)) continue;
      for (const hd of handles(boxRect(t), t)) if (Math.abs(p.x - hd.x) <= 6 && Math.abs(p.y - hd.y) <= 6) return { t, hd };
    }
    return null;
  }
  const CURSORS = { nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize', w: 'ew-resize', e: 'ew-resize' };

  cv.addEventListener('pointermove', (e) => {
    const p = local(e);
    if (!drag) {
      if (P.playing) { cv.style.cursor = 'default'; return; }
      const hh = hitHandle(p);
      const t = hh ? hh.t : hitTitle(p);
      cv.style.cursor = hh ? CURSORS[hh.hd.id] : t ? 'move' : 'default';
      const hv = t ? t.id : null;
      if (hv !== hover) { hover = hv; redraw(); }
      return;
    }
    const { W, H } = frameSize();
    const dxF = (p.x - drag.p0.x) / view.k, dyF = (p.y - drag.p0.y) / view.k;
    drag.snapX = null; drag.snapY = null;
    for (const o of drag.orig) {
      const t = S.tclip(o.id);
      if (!t) continue;
      if (o.kind === 'image' && drag.kind !== 'move') {
        // corner of a picture: scale it, keeping its shape. The opposite corner
        // stays put (Alt: scale about the centre).
        const sxn = drag.kind.includes('e') ? 1 : -1, syn = drag.kind.includes('s') ? 1 : -1;
        const r0 = o.rect;
        const pxF = (p.x - view.ox) / view.k, pyF = (p.y - view.oy) / view.k;
        const cxF = r0.x0 + r0.w / 2, cyF = r0.y0 + r0.h / 2;
        const ax = e.altKey ? cxF : sxn > 0 ? r0.x0 : r0.x0 + r0.w, ay = e.altKey ? cyF : syn > 0 ? r0.y0 : r0.y0 + r0.h;
        const bw = e.altKey ? r0.w / 2 : r0.w, bh = e.altKey ? r0.h / 2 : r0.h;
        // pointer projected on the diagonal through the anchor
        let f = ((pxF - ax) * sxn * bw + (pyF - ay) * syn * bh) / (bw * bw + bh * bh);
        f = U.clamp(f, 8 / Math.max(1, Math.min(r0.w, r0.h)), 40);
        // snap to the picture's own pixel size (sharpest) and to the frame's width / height
        const nat = o.natW ? o.natW / r0.w : null;
        const cands = [nat, W / r0.w, (H / r0.h)].filter((v) => v > 0);
        for (const c of cands) if (Math.abs(f - c) * r0.w < 6 / view.k) { f = c; break; }
        const nw = r0.w * f, nh = r0.h * f;
        t.w = nw / W;
        const ncx = e.altKey ? cxF : ax + (sxn * nw) / 2, ncy = e.altKey ? cyF : ay + (syn * nh) / 2;
        t.x = ncx / W; t.y = ncy / H;
      } else if (drag.kind === 'move') {
        let nx = o.x + dxF / W, ny = o.y + dyF / H;
        if (!e.altKey && o.id === drag.lead) {
          // snap the text centre to the middle of the frame
          const L = layout(t, W, H);
          const G = geometry({ ...t, x: nx, y: ny }, L);
          const th = 7 / view.k;
          if (Math.abs(G.cx - W / 2) < th) { nx += (W / 2 - G.cx) / W; drag.snapX = W / 2; }
          if (Math.abs(G.cy - H / 2) < th) { ny += (H / 2 - G.cy) / H; drag.snapY = H / 2; }
          drag.ddx = nx - o.x; drag.ddy = ny - o.y;
        } else if (o.id !== drag.lead && drag.ddx != null) { nx = o.x + drag.ddx; ny = o.y + drag.ddy; }
        t.x = nx; t.y = ny;
      } else if (drag.kind === 'w' || drag.kind === 'e') {
        // change the wrap width; the anchor side (from the alignment) stays put
        const sign = drag.kind === 'e' ? 1 : -1;
        const mul = o.align === 'center' ? 2 : (o.align === 'left' && drag.kind === 'e') || (o.align === 'right' && drag.kind === 'w') ? 1 : 0;
        const w0 = o.w > 0 ? o.w : o.textW / W;
        if (mul) t.w = U.clamp(w0 + (sign * dxF * mul) / W, 0.02, 3);
        else { t.w = U.clamp(w0 - sign * dxF / W, 0.02, 3); t.x = o.x + dxF / W; }
      } else {
        // corner: scale the text about its centre
        const d0 = Math.hypot(drag.p0.x - drag.c.x, drag.p0.y - drag.c.y);
        const d1 = Math.hypot(p.x - drag.c.x, p.y - drag.c.y);
        const f = U.clamp(d1 / Math.max(4, d0), 0.05, 40);
        t.size = U.clamp(o.size * f, 0.005, 3);
        if (o.w > 0) t.w = U.clamp(o.w * f, 0.02, 3);
      }
    }
    S.liveUpdate();
    const lt = S.tclip(drag.lead);
    if (drag.kind !== 'move' && lt && lt.kind === 'image') {
      const L = layout(lt, W, H);
      const im = imageOf(lt);
      U.tip.show(e.clientX, e.clientY, `${L.boxW} × ${L.blockH} px${im && im.w ? ` · ${Math.round((100 * L.boxW) / im.w)}% of the picture's own size` : ''}`);
    } else if (drag.kind !== 'move' && lt) U.tip.show(e.clientX, e.clientY, `Size ${(lt.size * 100).toFixed(1)}% of frame height`);
    redraw();
  });
  cv.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || P.playing) return;
    const p = local(e);
    const hh = hitHandle(p);
    const t = hh ? hh.t : hitTitle(p);
    const sel = S.state.selection;
    if (!t) { if ([...sel].some((id) => S.tclip(id))) { sel.clear(); S.emit('selection'); } return; }
    if (e.ctrlKey || e.shiftKey) { if (sel.has(t.id) && !hh) sel.delete(t.id); else sel.add(t.id); }
    else if (!sel.has(t.id)) { sel.clear(); sel.add(t.id); }
    S.emit('selection');
    const ids = hh ? [t.id] : [...sel].filter((id) => S.tclip(id) && !(S.track(S.tclip(id).track) || {}).locked);
    if (!ids.length) return;
    const { W, H } = frameSize();
    const orig = ids.map((id) => {
      const x = S.tclip(id); const L = layout(x, W, H);
      const o = { id, x: x.x, y: x.y, w: x.w, size: x.size, align: x.align, textW: L.blockW, kind: x.kind };
      if (x.kind === 'image') { const G = geometry(x, L); const im = imageOf(x); o.rect = { x0: G.x0, y0: G.y0, w: G.w, h: G.h }; o.natW = im && im.w; }
      return o;
    });
    const r = boxRect(t);
    drag = { kind: hh ? hh.hd.id : 'move', p0: p, orig, lead: t.id, c: { x: r.x + r.w / 2, y: r.y + r.h / 2 } };
    cv.setPointerCapture(e.pointerId);
    S.liveBegin(t.kind === 'image' ? (hh ? 'Resize picture' : 'Move picture') : hh ? 'Resize title' : 'Move title');
  });
  const endDrag = (commit) => {
    if (!drag) return;
    drag = null;
    U.tip.hide();
    S.liveEnd(commit);
    redraw();
  };
  cv.addEventListener('pointerup', () => endDrag(true));
  cv.addEventListener('pointercancel', () => endDrag(false));
  cv.addEventListener('pointerleave', () => { if (!drag && hover) { hover = null; redraw(); } });
  cv.addEventListener('dblclick', (e) => {
    const t = hitTitle(local(e));
    if (t && listeners.dbl) listeners.dbl(t);
  });

  // ---- export images ---------------------------------------------------------------
  // For each title: the frames before it settles (in-animation), one image for
  // the time it stands still, and the frames of its out-animation, as raw YUVA
  // in the video's own pixel format and colour matrix, cropped to the title.
  // Fades are not baked in: the exporter applies them as an alpha fade.
  function fnv(str) {
    let h1 = 0x811c9dc5, h2 = 0x01000193 ^ 0x5bd1e995;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
    }
    return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
  }

  async function renderForExport(titles, { W, H, fps, wf, col, onProgress, signal }) {
    const cacheDir = await window.api.invoke('fx:cacheDir');
    const sep = cacheDir.includes('\\') ? '\\' : '/';
    const out = [];
    let i = 0;
    for (const { t, z } of titles) {
      if (signal && signal.cancelled) throw Object.assign(new Error('Cancelled'), { cancelled: true });
      const isImg = t.kind === 'image';
      let pic = null;
      if (isImg) {
        const im = S.state.images.get(t.img);
        pic = im ? await IM.ensure(im.path) : null;
        if (!pic || pic.status !== 'ready') throw new Error(`The picture ${im ? im.name : ''} is missing or can't be read${im ? ` (${im.path})` : ''}. Locate it in the Media panel.`);
      }
      const f = t.fontPath && !isImg ? await ensureFont(t.fontPath) : null;
      if (t.fontPath && !isImg && (!f || f.status !== 'ready')) throw new Error(`The font ${t.fontName || U.basename(t.fontPath)} of title "${String(t.text).slice(0, 30)}" is missing (${t.fontPath}). Locate it in the Media panel.`);
      const N = t.len;
      const tm = FX.titleTiming(t, N, fps.value);
      const L = layout(t, W, H);
      const nHead = tm.ai, nTail = tm.ao, nStatic = N - nHead - nTail;
      const motions = [];
      for (let j = 0; j < nHead; j++) motions.push(FX.titleMotion(t, tm, FX.titleAnim(tm, j)));
      if (nStatic > 0) motions.push(NO_MOTION);
      for (let j = N - nTail; j < N; j++) motions.push(FX.titleMotion(t, tm, FX.titleAnim(tm, j)));
      // one image size for all frames: the union of their extents, on even pixels
      let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
      for (const m of motions) {
        const b = bounds(t, L, m);
        if (!b) continue;
        bx0 = Math.min(bx0, b.x0); by0 = Math.min(by0, b.y0); bx1 = Math.max(bx1, b.x1); by1 = Math.max(by1, b.y1);
      }
      onProgress && onProgress(i / titles.length, `Rendering titles ${i + 1}/${titles.length}`);
      i++;
      if (bx0 === Infinity) continue;
      const ax = 2, ay = 2;
      let x0 = Math.max(0, Math.floor(bx0 / ax) * ax), y0 = Math.max(0, Math.floor(by0 / ay) * ay);
      let x1 = Math.min(W, Math.ceil(bx1 / ax) * ax), y1 = Math.min(H, Math.ceil(by1 / ay) * ay);
      if (x1 - x0 < 2 || y1 - y0 < 2) continue;
      const w = x1 - x0, h = y1 - y0;
      const { id, track, start, len, kind, ...look } = t;
      const key = fnv(JSON.stringify({ look, N, W, H, fps: fps.value, sprite: wf.sprite, col, font: f ? [f.path, f.size, f.mtime] : null, pic: pic ? [pic.path, pic.size, pic.mtime] : null, v: 1 }));
      const dir = `${cacheDir}${sep}${key}`;
      const head = `${dir}${sep}head.raw`, tail = `${dir}${sep}tail.raw`, meta = `${dir}${sep}meta.json`;
      const desc = { start, len: N, x: x0, y: y0, w, h, head, tail: nTail ? tail : null, nHead, nStatic, nTail, fadeIn: tm.fi, fadeOut: tm.fo, fmt: wf.sprite, z, name: isImg ? U.basename(pic.path) : String(t.text).split('\n')[0].slice(0, 40) };
      if (await window.api.invoke('fs:exists', meta)) { out.push(desc); continue; }
      const canvas = new OffscreenCanvas(w, h);
      const g = canvas.getContext('2d', { willReadFrequently: true });
      let prevKey = null, prevBuf = null;
      let pending = [], pendingBytes = 0, file = head, first = { [head]: true, [tail]: true };
      const flush = async () => {
        if (!pending.length) return;
        const all = new Uint8Array(pendingBytes);
        let o = 0;
        for (const b of pending) { all.set(b, o); o += b.length; }
        await U.call('fx:write', file, all, !first[file]);
        first[file] = false;
        pending = []; pendingBytes = 0;
      };
      for (let n = 0; n < motions.length; n++) {
        const m = motions[n];
        const tail0 = nHead + (nStatic > 0 ? 1 : 0);
        if (n === tail0 && nTail) { await flush(); file = tail; }
        const mk = FX.motionKey(m, L.nGraph, L.nWords);
        let buf = prevBuf;
        if (mk !== prevKey) {
          g.setTransform(1, 0, 0, 1, 0, 0);
          g.clearRect(0, 0, w, h);
          drawTitle(g, t, L, m, 1, [1, -x0, -y0], w, h);
          const yuva = FX.rgbaToYuva(g.getImageData(0, 0, w, h).data, w, h, wf, col);
          buf = new Uint8Array(yuva.buffer, yuva.byteOffset, yuva.byteLength);
          prevKey = mk; prevBuf = buf;
        }
        pending.push(buf); pendingBytes += buf.length;
        if (pendingBytes > 48 * 1024 * 1024) await flush();
      }
      await flush();
      await U.call('fx:write', meta, new TextEncoder().encode(JSON.stringify(desc)), false);
      out.push(desc);
    }
    onProgress && onProgress(1, 'Rendering titles');
    return out;
  }

  // Full-screen pictures on V1 (job items with stillImg): one W x H frame each,
  // the picture fitted inside with black bars, as raw YUVA in the video's pixel
  // format. Sets it.still = { file, fmt } for the exporter.
  async function renderStills(items, { W, H, wf, col, onProgress, signal }) {
    const list = items.filter((it) => it.stillImg);
    if (!list.length) return;
    const cacheDir = await window.api.invoke('fx:cacheDir');
    const sep = cacheDir.includes('\\') ? '\\' : '/';
    const done = new Map();
    let i = 0;
    for (const it of list) {
      if (signal && signal.cancelled) throw Object.assign(new Error('Cancelled'), { cancelled: true });
      onProgress && onProgress(i / list.length, `Rendering pictures ${++i}/${list.length}`);
      const im = S.state.images.get(it.stillImg);
      const e = im ? await IM.ensure(im.path) : null;
      if (!e || e.status !== 'ready') throw new Error(`The picture ${im ? im.name : ''} is missing or can't be read${im ? ` (${im.path})` : ''}. Locate it in the Media panel.`);
      const key = fnv(JSON.stringify({ still: [e.path, e.size, e.mtime], W, H, sprite: wf.sprite, col, v: 1 }));
      const file = `${cacheDir}${sep}${key}${sep}still.raw`, meta = `${cacheDir}${sep}${key}${sep}meta.json`;
      if (!done.has(file) && !(await window.api.invoke('fs:exists', meta))) {
        const c = new OffscreenCanvas(W, H);
        const g = c.getContext('2d', { willReadFrequently: true });
        g.fillStyle = '#000';
        g.fillRect(0, 0, W, H);
        const r = IM.contain(e.w, e.h, W, H);
        IM.draw(g, e, r.x, r.y, r.w, r.h);
        const yuva = FX.rgbaToYuva(g.getImageData(0, 0, W, H).data, W, H, wf, col);
        await U.call('fx:write', file, new Uint8Array(yuva.buffer, yuva.byteOffset, yuva.byteLength), false);
        await U.call('fx:write', meta, new TextEncoder().encode(JSON.stringify({ path: e.path, W, H, fmt: wf.sprite })), false);
      }
      done.set(file, true);
      it.still = { file, fmt: wf.sprite };
      delete it.stillImg;
    }
    onProgress && onProgress(1, 'Rendering pictures');
  }

  // Render one title frame as an RGBA canvas at frame resolution (tests / thumbnails)
  function renderFrameRGBA(t, j) {
    const { W, H } = frameSize();
    const L = layout(t, W, H);
    const { m, alpha } = frameState(t, L, S.fpsV(), j);
    const c = new OffscreenCanvas(W, H);
    const g = c.getContext('2d', { willReadFrequently: true });
    drawTitle(g, t, L, m, alpha, [1, 0, 0], W, H);
    return c;
  }

  return {
    systemFonts, ensureFont, fontEntry, forgetFont, families, loadUserFonts, defaultFont, onChange, fonts,
    layout, geometry, bounds, drawTitle, frameState, redraw, resize, renderForExport, renderStills, renderFrameRGBA,
    onDblClick: (f) => { listeners.dbl = f; },
    get view() { return view; },
  };
})();
