'use strict';
/* global U, S, FX, TT, T, APP, IM */

// Inspector (side panel): edits the selected titles or transition.
// Sliders and typing change the titles live; one undo step per gesture.
const INS = (() => {
  const { h } = U;
  const body = U.$('#insp-body');
  let shown = null;   // key of what is shown
  let syncs = [];     // functions that refresh field values from the model
  let liveOn = false;

  const selTitles = () => [...S.state.selection].map((id) => S.tclip(id)).filter(Boolean);
  const selTransition = () => { const id = [...S.state.selection].find((x) => String(x).startsWith('tr:')); return id ? S.transitionById(id) : null; };
  const fps = () => S.fpsV();

  function setProp(apply, label = 'Edit title') {
    const ts = selTitles();
    if (!ts.length) return;
    if (!liveOn) { S.liveBegin(label); liveOn = true; }
    for (const t of ts) apply(t);
    S.liveUpdate();
    TT.redraw();
  }
  function commit() { if (liveOn) { liveOn = false; S.liveEnd(true); } }
  const once = (apply, label) => { setProp(apply, label); commit(); };

  // ---- field builders -----------------------------------------------------------------
  const focused = (el) => document.activeElement === el;
  function slider(label, get, set, { min, max, step, unit = '', scale = 1, digits = 0, title } = {}) {
    const r = h('input', { type: 'range', min, max, step });
    const n = h('input', { type: 'number', min, max, step, class: 'num' });
    const sync = () => {
      const t = selTitles()[0];
      const v = t ? get(t) * scale : 0;
      if (!focused(r)) r.value = String(v);
      if (!focused(n)) n.value = String(Number(v.toFixed(digits)));
    };
    const put = (v) => { if (!Number.isFinite(v)) return; setProp((t) => set(t, v / scale), `Edit title: ${label.toLowerCase()}`); };
    r.addEventListener('input', () => { put(Number(r.value)); n.value = String(Number(Number(r.value).toFixed(digits))); });
    r.addEventListener('change', commit);
    n.addEventListener('input', () => { put(Number(n.value)); });
    n.addEventListener('change', commit);
    n.addEventListener('blur', commit);
    syncs.push(sync);
    return h('div', { class: 'ins-row', title: title || null }, h('label', {}, label), r, n, unit ? h('span', { class: 'unit' }, unit) : h('span', { class: 'unit' }));
  }
  function color(get, set, label) {
    const c = h('input', { type: 'color', title: label || 'Colour' });
    syncs.push(() => { const t = selTitles()[0]; if (t && !focused(c)) c.value = get(t); });
    c.addEventListener('input', () => setProp((t) => set(t, c.value), 'Edit title: colour'));
    c.addEventListener('change', commit);
    return c;
  }
  function check(label, get, set, ...extra) {
    const cb = h('input', { type: 'checkbox' });
    syncs.push(() => { const t = selTitles()[0]; if (t) cb.checked = !!get(t); });
    cb.addEventListener('change', () => once((t) => set(t, cb.checked), `Edit title: ${label.toLowerCase()}`));
    return h('div', { class: 'ins-check' }, h('label', {}, cb, label), ...extra);
  }
  function select(label, options, get, set) {
    const s = h('select', {}, options.map(([v, l]) => h('option', { value: v }, l)));
    syncs.push(() => { const t = selTitles()[0]; if (t && !focused(s)) s.value = String(get(t)); });
    s.addEventListener('change', () => once((t) => set(t, s.value), `Edit title: ${label.toLowerCase()}`));
    return h('div', { class: 'ins-row sel' }, h('label', {}, label), s);
  }
  function section(name, ...kids) { return h('div', { class: 'ins-sec' }, h('div', { class: 'ins-head' }, name), ...kids); }

  // ---- title -----------------------------------------------------------------------------
  function frameH() { return S.state.height || 1080; }
  function frameW() { return S.state.width || 1920; }

  // position presets: keep a safe margin from the frame edges
  function preset(name) {
    once((t) => {
      const L = TT.layout(t, frameW(), frameH());
      const hh = L.blockH / frameH() / 2;
      const M = 0.06;
      const P = {
        top: { x: 0.5, y: M + hh, align: 'center' },
        centre: { x: 0.5, y: 0.5, align: 'center' },
        lower: { x: 0.07, y: 0.8, align: 'left' },
        bottom: { x: 0.5, y: 1 - M - hh, align: 'center' },
        tl: { x: 0.05, y: M + hh, align: 'left' },
        tr: { x: 0.95, y: M + hh, align: 'right' },
      }[name];
      Object.assign(t, P);
    }, 'Title position');
  }

  function fontBlock(t) {
    const fams = TT.families();
    const f = TT.fontEntry(t.fontPath);
    const wrap = h('div', { class: 'ins-font' });
    if (!fams.length) {
      wrap.appendChild(h('div', { class: 'hint' }, 'Loading installed fonts…'));
      TT.systemFonts().then(() => render(true));
    }
    const curFam = fams.find((x) => x.faces.some((y) => y.path === t.fontPath));
    const famSel = h('select', { class: 'fam' },
      !curFam ? h('option', { value: '' }, t.fontPath ? `${t.fontName || U.basename(t.fontPath)} (missing)` : 'Default sans-serif') : null,
      fams.map((x) => h('option', { value: x.family }, x.family + (x.user ? ' ★' : ''))));
    famSel.value = curFam ? curFam.family : '';
    const faces = curFam ? curFam.faces : [];
    const styleSel = h('select', { class: 'sty' }, faces.map((x) => h('option', { value: x.path }, x.style)));
    if (t.fontPath) styleSel.value = t.fontPath;
    styleSel.disabled = faces.length < 2;
    const useFace = (face, fam) => once((x) => {
      x.fontPath = face.path;
      x.fontName = `${fam} ${face.style}`.trim();
      x.weight = face.wght ? U.clamp(x.weight || 400, face.wght[0], face.wght[1]) : face.weight;
      x.italic = !!face.italic;
    }, 'Title font');
    famSel.addEventListener('change', () => {
      const fam = fams.find((x) => x.family === famSel.value);
      if (!fam) return;
      // the face closest to the current weight / italic
      const best = [...fam.faces].sort((a, b) => (Math.abs(a.weight - t.weight) + (a.italic !== t.italic ? 1000 : 0)) - (Math.abs(b.weight - t.weight) + (b.italic !== t.italic ? 1000 : 0)))[0];
      TT.ensureFont(best.path);
      useFace(best, fam.family);
    });
    styleSel.addEventListener('change', () => {
      const face = faces.find((x) => x.path === styleSel.value);
      if (face) { TT.ensureFont(face.path); useFace(face, curFam.family); }
    });
    wrap.appendChild(h('div', { class: 'ins-row sel' }, h('label', {}, 'Font'), famSel));
    wrap.appendChild(h('div', { class: 'ins-row sel' }, h('label', {}, 'Style'), styleSel,
      h('button', { class: 'mini', title: 'Use a .ttf, .otf, .woff or .woff2 file', onclick: loadFontFile }, 'Load font…')));
    if (f && (f.status === 'missing' || f.status === 'error')) {
      wrap.appendChild(h('div', { class: 'ins-warn' }, `Font file not found: ${t.fontPath}`,
        h('button', { class: 'mini accent', onclick: () => APP.locateFont(t.fontPath) }, 'Locate…')));
    }
    if (f && f.wght && f.wght[1] > f.wght[0]) {
      wrap.appendChild(slider('Weight', (x) => x.weight, (x, v) => { x.weight = Math.round(v); }, { min: f.wght[0], max: f.wght[1], step: 1, title: 'Variable font weight' }));
    }
    return wrap;
  }
  async function loadFontFile() {
    const paths = await window.api.invoke('dialog:openFont');
    if (!paths || !paths.length) return;
    const ok = await TT.loadUserFonts(paths);
    if (!ok.length) return;
    const f = ok[0];
    if (selTitles().length) once((t) => { t.fontPath = f.path; t.fontName = `${f.family} ${f.style}`.trim(); t.weight = f.wght ? U.clamp(t.weight, f.wght[0], f.wght[1]) : f.weight; t.italic = !!f.italic; }, 'Title font');
    U.toast(`Loaded ${ok.map((x) => `${x.family} ${x.style}`).join(', ')}`);
    render(true);
  }

  function titlePanel(ts) {
    const t = ts[0];
    const ta = h('textarea', { rows: 3, spellcheck: 'false', placeholder: 'Title text' });
    ta.value = t.text;
    ta.addEventListener('input', () => { ta.dataset.typed = ta.value; setProp((x) => { x.text = ta.value; }, 'Edit title text'); });
    ta.addEventListener('change', commit);
    ta.addEventListener('blur', commit);
    // while typing, only take the model's text when it changed elsewhere (undo, another edit)
    syncs.push(() => { const x = selTitles()[0]; if (x && x.text !== ta.value && (!focused(ta) || x.text !== ta.dataset.typed)) ta.value = x.text; });
    const alignBtns = ['left', 'center', 'right'].map((a) => {
      const b = h('button', { class: 'seg', title: `Align ${a}`, onclick: () => once((x) => {
        // keep the text where it is: move the anchor with the alignment
        const L = TT.layout(x, frameW(), frameH());
        const G = TT.geometry(x, L);
        const w = L.boxW / frameW();
        const left = G.x0 / frameW();
        x.align = a;
        x.x = a === 'left' ? left : a === 'right' ? left + w : left + w / 2;
      }, 'Title alignment'), html: a === 'left' ? '<svg viewBox="0 0 24 24"><path d="M4 6h16M4 10h10M4 14h16M4 18h10"/></svg>' : a === 'right' ? '<svg viewBox="0 0 24 24"><path d="M4 6h16M10 10h10M4 14h16M10 18h10"/></svg>' : '<svg viewBox="0 0 24 24"><path d="M4 6h16M7 10h10M4 14h16M7 18h10"/></svg>' });
      syncs.push(() => { const x = selTitles()[0]; b.classList.toggle('on', !!x && x.align === a); });
      return b;
    });
    const presets = [['top', 'Top'], ['centre', 'Centre'], ['lower', 'Lower third'], ['bottom', 'Bottom'], ['tl', 'Top left'], ['tr', 'Top right']]
      .map(([k, l]) => h('button', { class: 'mini', onclick: () => preset(k) }, l));
    const durIn = h('input', { type: 'number', min: 0.04, step: 0.1, class: 'num' });
    syncs.push(() => { const x = selTitles()[0]; if (x && !focused(durIn)) durIn.value = String(Number((x.len / fps()).toFixed(2))); });
    durIn.addEventListener('change', () => {
      const v = Number(durIn.value);
      if (!(v > 0)) return;
      const ids = new Set(selTitles().map((x) => x.id));
      S.edit('Title duration', () => { for (const x of selTitles()) x.len = Math.max(1, Math.round(v * fps())); S.settleAudioClips(ids); });
    });
    const anims = Object.entries(FX.ANIMS);
    return h('div', { class: 'ins' },
      h('div', { class: 'ins-title' }, ts.length > 1 ? `${ts.length} titles (changes apply to all)` : 'Title'),
      ta,
      section('Text',
        fontBlock(t),
        slider('Size', (x) => x.size, (x, v) => { x.size = U.clamp(v, 0.002, 3); }, { min: 1, max: 40, step: 0.1, scale: 100, digits: 1, unit: '%', title: 'Text size: share of the frame height' }),
        h('div', { class: 'ins-row' }, h('label', {}, 'Colour'), color((x) => x.color, (x, v) => { x.color = v; }), h('span', { class: 'grow' }), h('div', { class: 'segs' }, alignBtns)),
        slider('Opacity', (x) => x.opacity, (x, v) => { x.opacity = U.clamp(v, 0, 1); }, { min: 0, max: 100, step: 1, scale: 100, unit: '%' }),
        slider('Letters', (x) => x.tracking, (x, v) => { x.tracking = v; }, { min: -100, max: 500, step: 1, unit: '‰', title: 'Letter spacing (thousandths of the text size)' }),
        slider('Lines', (x) => x.leading, (x, v) => { x.leading = U.clamp(v, 0.5, 4); }, { min: 0.6, max: 3, step: 0.01, digits: 2, unit: '×', title: 'Line spacing' })),
      section('Position',
        h('div', { class: 'ins-presets' }, presets),
        slider('X', (x) => x.x, (x, v) => { x.x = v; }, { min: 0, max: 100, step: 0.1, scale: 100, digits: 1, unit: '%', title: 'Anchor: left, centre or right edge of the text (by alignment)' }),
        slider('Y', (x) => x.y, (x, v) => { x.y = v; }, { min: 0, max: 100, step: 0.1, scale: 100, digits: 1, unit: '%', title: 'Middle of the text block' }),
        slider('Width', (x) => x.w, (x, v) => { x.w = U.clamp(v, 0.02, 3); }, { min: 5, max: 100, step: 0.5, scale: 100, digits: 1, unit: '%', title: 'Lines wrap at this width (share of the frame width)' }),
        h('div', { class: 'hint' }, 'Drag the title in the viewer to move it; drag a corner to resize, a side to change the wrap width. Alt turns off centre snapping.')),
      section('Outline',
        check('Outline', (x) => x.outline, (x, v) => { x.outline = v; }, color((x) => x.outlineColor, (x, v) => { x.outlineColor = v; x.outline = true; })),
        slider('Width', (x) => x.outlineWidth, (x, v) => { x.outlineWidth = Math.max(0, v); x.outline = true; }, { min: 0, max: 30, step: 0.5, scale: 100, digits: 1, unit: '%', title: 'Share of the text size' })),
      section('Shadow',
        check('Shadow', (x) => x.shadow, (x, v) => { x.shadow = v; }, color((x) => x.shadowColor, (x, v) => { x.shadowColor = v; x.shadow = true; })),
        slider('Opacity', (x) => x.shadowOpacity, (x, v) => { x.shadowOpacity = U.clamp(v, 0, 1); x.shadow = true; }, { min: 0, max: 100, step: 1, scale: 100, unit: '%' }),
        slider('Softness', (x) => x.shadowBlur, (x, v) => { x.shadowBlur = Math.max(0, v); x.shadow = true; }, { min: 0, max: 100, step: 1, scale: 100, unit: '%' }),
        slider('Offset X', (x) => x.shadowX, (x, v) => { x.shadowX = v; x.shadow = true; }, { min: -50, max: 50, step: 0.5, scale: 100, digits: 1, unit: '%' }),
        slider('Offset Y', (x) => x.shadowY, (x, v) => { x.shadowY = v; x.shadow = true; }, { min: -50, max: 50, step: 0.5, scale: 100, digits: 1, unit: '%' })),
      section('Background box',
        check('Box', (x) => x.box, (x, v) => { x.box = v; }, color((x) => x.boxColor, (x, v) => { x.boxColor = v; x.box = true; })),
        slider('Opacity', (x) => x.boxOpacity, (x, v) => { x.boxOpacity = U.clamp(v, 0, 1); x.box = true; }, { min: 0, max: 100, step: 1, scale: 100, unit: '%' }),
        slider('Padding', (x) => x.boxPad, (x, v) => { x.boxPad = Math.max(0, v); x.box = true; }, { min: 0, max: 150, step: 1, scale: 100, unit: '%' }),
        slider('Corners', (x) => x.boxRadius, (x, v) => { x.boxRadius = Math.max(0, v); x.box = true; }, { min: 0, max: 150, step: 1, scale: 100, unit: '%' })),
      section('Timing',
        h('div', { class: 'ins-row' }, h('label', {}, 'Duration'), durIn, h('span', { class: 'unit' }, 's')),
        slider('Fade in', (x) => x.fadeIn, (x, v) => { x.fadeIn = Math.max(0, v); }, { min: 0, max: 3, step: 0.05, digits: 2, unit: 's' }),
        slider('Fade out', (x) => x.fadeOut, (x, v) => { x.fadeOut = Math.max(0, v); }, { min: 0, max: 3, step: 0.05, digits: 2, unit: 's' })),
      section('Animation',
        select('In', anims, (x) => x.animIn, (x, v) => { x.animIn = v; }),
        slider('In time', (x) => x.animInDur, (x, v) => { x.animInDur = Math.max(0.04, v); }, { min: 0.1, max: 4, step: 0.05, digits: 2, unit: 's' }),
        select('Out', anims, (x) => x.animOut, (x, v) => { x.animOut = v; }),
        slider('Out time', (x) => x.animOutDur, (x, v) => { x.animOutDur = Math.max(0.04, v); }, { min: 0.1, max: 4, step: 0.05, digits: 2, unit: 's' }),
        select('Slide from', [['up', 'Below (moves up)'], ['down', 'Above (moves down)'], ['left', 'Right (moves left)'], ['right', 'Left (moves right)']], (x) => x.slideDir, (x, v) => { x.slideDir = v; })),
    );
  }

  // ---- picture overlay ----------------------------------------------------------------------
  function picOf(t) { return S.state.images.get(t.img) || null; }
  function imagePanel(ts) {
    const t = ts[0];
    const im = picOf(t);
    const e = im && IM.get(im.path);
    const W = frameW(), H = frameH();
    // size: x, y stay the centre
    const sizeTo = (label, fn) => h('button', { class: 'mini', onclick: () => once((x) => { const p = picOf(x); if (p && p.w) x.w = U.clamp(fn(x, p), 0.005, 3); }, `Picture size: ${label.toLowerCase()}`) }, label);
    const arOf = (x) => (x.ar > 0 ? x.ar : 1);
    const posTo = (label, fx, fy) => h('button', { class: 'mini', onclick: () => once((x) => {
      const L = TT.layout(x, W, H);
      const hw = L.boxW / W / 2, hh = L.blockH / H / 2, mx = (0.045 * H) / W, my = 0.045;
      x.x = fx < 0 ? mx + hw : fx > 0 ? 1 - mx - hw : 0.5;
      x.y = fy < 0 ? my + hh : fy > 0 ? 1 - my - hh : 0.5;
    }, 'Picture position') }, label);
    const info = h('div', { class: 'hint' });
    syncs.push(() => {
      const x = selTitles()[0];
      if (!x) return;
      const L = TT.layout(x, W, H);
      const p = picOf(x);
      const pct = p && p.w ? Math.round((100 * L.boxW) / p.w) : null;
      const soft = p && !p.svg && pct > 100;
      info.textContent = `${L.boxW} × ${L.blockH} px in the video${pct != null ? ` · ${pct}% of the picture's own size` : ''}${p && p.svg ? ' · vector, sharp at any size' : ''}`
        + (soft ? '. Bigger than the picture itself, so it looks softer: use a larger file or an SVG for the sharpest result.' : '');
      info.classList.toggle('warn', !!soft);
    });
    const durIn = h('input', { type: 'number', min: 0.04, step: 0.1, class: 'num' });
    syncs.push(() => { const x = selTitles()[0]; if (x && !focused(durIn)) durIn.value = String(Number((x.len / fps()).toFixed(2))); });
    durIn.addEventListener('change', () => {
      const v = Number(durIn.value);
      if (!(v > 0)) return;
      const ids = new Set(selTitles().map((x) => x.id));
      S.edit('Picture duration', () => { for (const x of selTitles()) x.len = Math.max(1, Math.round(v * fps())); S.settleAudioClips(ids); });
    });
    const anims = Object.entries(FX.ANIMS).filter(([k]) => k === 'none' || k === 'slide' || k === 'pop');
    const bad = !im || im.status === 'missing' || im.status === 'error';
    return h('div', { class: 'ins' },
      h('div', { class: 'ins-title' }, ts.length > 1 ? `${ts.length} pictures (changes apply to all)` : (im ? im.name : 'Picture')),
      e && e.thumbUrl ? h('img', { class: 'ins-thumb', src: e.thumbUrl, alt: '' }) : null,
      bad ? h('div', { class: 'ins-warn' }, `Picture file not found${im ? `: ${im.path}` : ''}`, im ? h('button', { class: 'mini accent', onclick: () => APP.relinkImage(im) }, 'Locate…') : null) : null,
      section('Size',
        slider('Width', (x) => x.w, (x, v) => { x.w = U.clamp(v, 0.005, 3); }, { min: 1, max: 200, step: 0.1, scale: 100, digits: 1, unit: '%', title: 'Width of the picture: share of the frame width (it always keeps its shape)' }),
        h('div', { class: 'ins-presets' },
          sizeTo('Own size', (x, p) => p.w / W),
          sizeTo('Fit frame', (x) => Math.min(1, H / arOf(x) / W)),
          sizeTo('Fill frame', (x) => Math.max(1, H / arOf(x) / W)),
          sizeTo('Half', (x) => Math.min(0.5, (0.5 * H) / arOf(x) / W))),
        info,
        slider('Opacity', (x) => x.opacity, (x, v) => { x.opacity = U.clamp(v, 0, 1); }, { min: 0, max: 100, step: 1, scale: 100, unit: '%' })),
      section('Position',
        h('div', { class: 'ins-presets' }, posTo('Centre', 0, 0), posTo('Top left', -1, -1), posTo('Top right', 1, -1), posTo('Bottom left', -1, 1), posTo('Bottom right', 1, 1)),
        slider('X', (x) => x.x, (x, v) => { x.x = v; }, { min: 0, max: 100, step: 0.1, scale: 100, digits: 1, unit: '%', title: 'Centre of the picture' }),
        slider('Y', (x) => x.y, (x, v) => { x.y = v; }, { min: 0, max: 100, step: 0.1, scale: 100, digits: 1, unit: '%', title: 'Centre of the picture' }),
        h('div', { class: 'hint' }, 'Drag the picture in the viewer to move it; drag a corner to resize it (it keeps its shape; Alt resizes from the centre). Sizes snap to the picture\'s own size, the sharpest.')),
      section('Shadow',
        check('Shadow', (x) => x.shadow, (x, v) => { x.shadow = v; }, color((x) => x.shadowColor, (x, v) => { x.shadowColor = v; x.shadow = true; })),
        slider('Opacity', (x) => x.shadowOpacity, (x, v) => { x.shadowOpacity = U.clamp(v, 0, 1); x.shadow = true; }, { min: 0, max: 100, step: 1, scale: 100, unit: '%' }),
        slider('Softness', (x) => x.shadowBlur, (x, v) => { x.shadowBlur = Math.max(0, v); x.shadow = true; }, { min: 0, max: 100, step: 1, scale: 100, unit: '%' }),
        slider('Offset X', (x) => x.shadowX, (x, v) => { x.shadowX = v; x.shadow = true; }, { min: -50, max: 50, step: 0.5, scale: 100, digits: 1, unit: '%' }),
        slider('Offset Y', (x) => x.shadowY, (x, v) => { x.shadowY = v; x.shadow = true; }, { min: -50, max: 50, step: 0.5, scale: 100, digits: 1, unit: '%' })),
      section('Timing',
        h('div', { class: 'ins-row' }, h('label', {}, 'Duration'), durIn, h('span', { class: 'unit' }, 's')),
        slider('Fade in', (x) => x.fadeIn, (x, v) => { x.fadeIn = Math.max(0, v); }, { min: 0, max: 3, step: 0.05, digits: 2, unit: 's' }),
        slider('Fade out', (x) => x.fadeOut, (x, v) => { x.fadeOut = Math.max(0, v); }, { min: 0, max: 3, step: 0.05, digits: 2, unit: 's' })),
      section('Animation',
        select('In', anims, (x) => (x.animIn === 'slide' || x.animIn === 'pop' ? x.animIn : 'none'), (x, v) => { x.animIn = v; }),
        slider('In time', (x) => x.animInDur, (x, v) => { x.animInDur = Math.max(0.04, v); }, { min: 0.1, max: 4, step: 0.05, digits: 2, unit: 's' }),
        select('Out', anims, (x) => (x.animOut === 'slide' || x.animOut === 'pop' ? x.animOut : 'none'), (x, v) => { x.animOut = v; }),
        slider('Out time', (x) => x.animOutDur, (x, v) => { x.animOutDur = Math.max(0.04, v); }, { min: 0.1, max: 4, step: 0.05, digits: 2, unit: 's' }),
        select('Slide from', [['up', 'Below (moves up)'], ['down', 'Above (moves down)'], ['left', 'Right (moves left)'], ['right', 'Left (moves right)']], (x) => x.slideDir, (x, v) => { x.slideDir = v; })),
    );
  }

  // ---- transition --------------------------------------------------------------------------
  function transitionPanel(tr) {
    const f = fps();
    const typeSel = h('select', {}, FX.TR_ORDER.map((k) => h('option', { value: k }, FX.TR[k].label)));
    typeSel.value = tr.type;
    typeSel.addEventListener('change', () => S.edit('Transition type', () => S.setTransition(tr.id, { type: typeSel.value })));
    const r = h('input', { type: 'range', min: 0.04, max: 4, step: 0.02 });
    const n = h('input', { type: 'number', min: 0.04, max: 30, step: 0.1, class: 'num' });
    const note = h('div', { class: 'hint' });
    let live = false;
    const put = (sec) => {
      if (!(sec > 0)) return;
      if (!live) { S.liveBegin('Transition length'); live = true; }
      S.setTransition(tr.id, { len: Math.max(1, Math.round(sec * f)) });
      S.liveUpdate();
      syncTr();
    };
    const end = () => { if (live) { live = false; S.liveEnd(true); } };
    r.addEventListener('input', () => put(Number(r.value)));
    r.addEventListener('change', end);
    n.addEventListener('input', () => put(Number(n.value)));
    n.addEventListener('change', end);
    n.addEventListener('blur', end);
    const syncTr = () => {
      const t = S.transitionById(tr.id);
      if (!t) return;
      if (!focused(r)) r.value = String(t.want / f);
      if (!focused(n)) n.value = String(Number((t.want / f).toFixed(2)));
      const side = t.edge === 'out' ? 'fades out the end of the clip' : !t.twoSided ? 'fades in the start of the clip' : `${t.x} frames before the cut, ${t.y} after`;
      note.textContent = `${U.tc(t.x + t.y, f)} (${t.x + t.y} frames): ${side}.`;
      note.classList.toggle('warn', t.short);
      if (t.short) note.textContent += ` Shortened from ${t.want} frames: ${FX.TR[t.type].handles ? 'a dissolve shows both clips at once, so it needs unused frames past the cut in both clips' : 'the clips are too short'}.`;
    };
    syncs.push(syncTr);
    const allCuts = () => {
      const t = S.transitionById(tr.id);
      if (!t) return;
      const n0 = S.edit('Transition on all cuts', () => {
        let any = false;
        S.layout.forEach((L, i) => {
          const prev = S.layout[i - 1];
          if (L.c.type === 'clip' && prev && prev.c.type === 'clip') { L.c.tin = { type: t.type, len: t.want }; any = true; }
        });
        return any;
      });
      if (n0) U.toast('Added the transition to every cut between clips.');
    };
    return h('div', { class: 'ins' },
      h('div', { class: 'ins-title' }, 'Transition'),
      h('div', { class: 'ins-row sel' }, h('label', {}, 'Type'), typeSel),
      h('div', { class: 'ins-row' }, h('label', {}, 'Length'), r, n, h('span', { class: 'unit' }, 's')),
      note,
      h('div', { class: 'ins-presets' },
        h('button', { class: 'mini', onclick: allCuts, title: 'Use this transition at every cut between two clips' }, 'Apply to all cuts'),
        h('button', { class: 'mini', onclick: () => S.edit('Remove transition', () => S.removeTransitions([tr.id])) }, 'Remove')),
      h('div', { class: 'hint' }, 'Smart-cut export re-encodes only the few seconds around each transition; everything else is copied untouched. Drag the ends of the transition on the timeline to change its length.'));
  }

  function emptyPanel() {
    return h('div', { class: 'ins' },
      h('div', { class: 'hint' }, 'Select a title, picture overlay or transition on the timeline to edit it here.'),
      h('div', { class: 'ins-presets' },
        h('button', { class: 'mini accent', onclick: () => APP.run('addTitle') }, 'Add title (T)'),
        h('button', { class: 'mini', onclick: () => APP.run('addTransition') }, 'Add transition (Ctrl+T)')),
      h('div', { class: 'hint' }, 'Titles are drawn from the font outlines at the video\'s own resolution, so they stay sharp at any size. Transitions go on the cut nearest the playhead.'));
  }

  function render(force) {
    const ts = selTitles();
    const tr = ts.length ? null : selTransition();
    const key = ts.length ? `T:${ts.map((t) => t.id).join(',')}` : tr ? tr.id : 'none';
    if (!force && key === shown) { for (const f of syncs) f(); return; }
    if (body.contains(document.activeElement) && document.activeElement.tagName === 'TEXTAREA' && key === shown) return;
    commit();
    shown = key;
    syncs = [];
    body.textContent = '';
    body.appendChild(ts.length ? (ts.every((x) => x.kind === 'image') ? imagePanel(ts) : titlePanel(ts)) : tr ? transitionPanel(tr) : emptyPanel());
    for (const f of syncs) f();
  }
  const refresh = () => render(false);

  return { render, refresh, commit, focusText: () => { const ta = body.querySelector('textarea'); if (ta) { ta.focus(); ta.select(); } } };
})();
