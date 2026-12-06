'use strict';
/* global U, S, FX, P */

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

  function layout(t, W, H) {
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
    const ow = t.outline ? t.outlineWidth * px : 0;
    for (const g of G.lines) {
      if (!g.l.text) continue;
      grow(g.x - g.l.inkL - ow, g.y - g.l.inkA - ow, g.x + Math.max(g.l.inkR, g.l.width) + ow, g.y + g.l.inkD + ow);
    }
    if (t.box) { const pad = t.boxPad * px; grow(G.text.x0 - pad, G.text.y0 - pad, G.text.x1 + pad, G.text.y1 + pad); }
    if (x0 === Infinity) return null;
    // margin for antialiasing and glyphs that reach past their metrics
    const mg = 2 + px * 0.04;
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
  let view = { k: 1, ox: 0, oy: 0, dpr: 1, w: 0, h: 0 };
  let dirty = false;
  let drag = null;
  let hover = null;

  function frameSize() { return { W: S.state.width || 1920, H: S.state.height || 1080 }; }

  function resize() {
    const dpr = window.devicePixelRatio || 1;
    const r = screen.getBoundingClientRect();
    cv.width = Math.max(1, Math.round(r.width * dpr));
    cv.height = Math.max(1, Math.round(r.height * dpr));
    const { W, H } = frameSize();
    const k = Math.min(r.width / W, r.height / H);
    view = { k, ox: (r.width - W * k) / 2, oy: (r.height - H * k) / 2, dpr, w: r.width, h: r.height };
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

  function draw() {
    dirty = false;
    cx.setTransform(1, 0, 0, 1, 0, 0);
    cx.clearRect(0, 0, cv.width, cv.height);
    if (!S.total && !S.state.tclips.length) return;
    const { W, H } = frameSize();
    const fps = S.fpsV();
    const f = S.state.playhead;
    const tf = tfDevice();
    for (const t of activeTitles(f)) {
      if (t.fontPath && !fontEntry(t.fontPath)) ensureFont(t.fontPath);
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
      if (sel) for (const hd of handles(r)) { cx.fillStyle = '#e8a33d'; cx.fillRect(hd.x - 4, hd.y - 4, 8, 8); cx.strokeStyle = '#1b1305'; cx.strokeRect(hd.x - 3.5, hd.y - 3.5, 7, 7); }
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
  function handles(r) {
    return [
      { id: 'nw', x: r.x, y: r.y }, { id: 'ne', x: r.x + r.w, y: r.y }, { id: 'sw', x: r.x, y: r.y + r.h }, { id: 'se', x: r.x + r.w, y: r.y + r.h },
      { id: 'w', x: r.x, y: r.y + r.h / 2 }, { id: 'e', x: r.x + r.w, y: r.y + r.h / 2 },
    ];
  }
  function local(e) { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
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
      for (const hd of handles(boxRect(t))) if (Math.abs(p.x - hd.x) <= 6 && Math.abs(p.y - hd.y) <= 6) return { t, hd };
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
      if (drag.kind === 'move') {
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
    if (drag.kind !== 'move') U.tip.show(e.clientX, e.clientY, `Size ${(S.tclip(drag.lead).size * 100).toFixed(1)}% of frame height`);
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
    const orig = ids.map((id) => { const x = S.tclip(id); const L = layout(x, W, H); return { id, x: x.x, y: x.y, w: x.w, size: x.size, align: x.align, textW: L.blockW }; });
    const r = boxRect(t);
    drag = { kind: hh ? hh.hd.id : 'move', p0: p, orig, lead: t.id, c: { x: r.x + r.w / 2, y: r.y + r.h / 2 } };
    cv.setPointerCapture(e.pointerId);
    S.liveBegin(hh ? 'Resize title' : 'Move title');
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
      const f = t.fontPath ? await ensureFont(t.fontPath) : null;
      if (t.fontPath && (!f || f.status !== 'ready')) throw new Error(`The font ${t.fontName || U.basename(t.fontPath)} of title "${String(t.text).slice(0, 30)}" is missing (${t.fontPath}). Locate it in the Media panel.`);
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
      const key = fnv(JSON.stringify({ look, N, W, H, fps: fps.value, sprite: wf.sprite, col, font: f ? [f.path, f.size, f.mtime] : null, v: 1 }));
      const dir = `${cacheDir}${sep}${key}`;
      const head = `${dir}${sep}head.raw`, tail = `${dir}${sep}tail.raw`, meta = `${dir}${sep}meta.json`;
      const desc = { start, len: N, x: x0, y: y0, w, h, head, tail: nTail ? tail : null, nHead, nStatic, nTail, fadeIn: tm.fi, fadeOut: tm.fo, fmt: wf.sprite, z, name: String(t.text).split('\n')[0].slice(0, 40) };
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
    layout, geometry, bounds, drawTitle, frameState, redraw, resize, renderForExport, renderFrameRGBA,
    onDblClick: (f) => { listeners.dbl = f; },
    get view() { return view; },
  };
})();
