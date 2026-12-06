'use strict';
// Effect math shared by the preview (renderer) and the exporter (Node), so both
// show exactly the same frame: transition lengths and per-frame values, title
// timing (fades follow FFmpeg's fade filter frame by frame), pixel formats and
// the colour conversion used for title images.
(function (root, factory) {
  const m = factory();
  if (typeof module === 'object' && module.exports) module.exports = m;
  else root.FX = m;
})(typeof self !== 'undefined' ? self : this, () => {
  // ---- transitions ------------------------------------------------------------
  // handles: needs extra frames beyond the cut on both sides (overlapping clips)
  const TR = {
    dissolve: { label: 'Cross dissolve', handles: true },
    dipBlack: { label: 'Dip to black', color: 'black' },
    dipWhite: { label: 'Dip to white', color: 'white' },
    zoom: { label: 'Zoom blur', zoom: 0.3, blur: 0.012 },
    blur: { label: 'Blur', zoom: 0, blur: 0.02 },
  };
  const TR_ORDER = ['dissolve', 'dipBlack', 'dipWhite', 'zoom', 'blur'];

  // Effective frames of a transition before (x) and after (y) the cut, centred
  // when possible and shortened when the clips don't have enough frames.
  //   A: { len, post } outgoing clip (len: its visible frames free for the
  //      transition, post: unused source frames after its out point), or null
  //   B: { len, pre }  incoming clip, or null
  // One-sided (A or B null) transitions fade from/to the colour (or zoom/blur)
  // inside the clip that is there.
  function trSpan(type, want, A, B) {
    want = Math.max(0, Math.round(want || 0));
    const def = TR[type] || TR.dissolve;
    if (!A && !B) return { x: 0, y: 0, short: want > 0 };
    if (!A) { const y = Math.min(want, B.len); return { x: 0, y, short: y < want }; }
    if (!B) { const x = Math.min(want, A.len); return { x, y: 0, short: x < want }; }
    let mx = A.len, my = B.len;
    if (def.handles) { mx = Math.min(mx, B.pre); my = Math.min(my, A.post); }
    mx = Math.max(0, mx); my = Math.max(0, my);
    let x = Math.min(Math.floor(want / 2), mx);
    let y = Math.min(want - x, my);
    x = Math.min(mx, want - y); // give what one side can't take to the other
    if (def.handles && x + y < 2) { x = 0; y = 0; }
    return { x, y, short: x + y < want };
  }

  // Look of frame k (0 <= k < x + y) of a transition.
  //   dissolve: both clips, B over A with opacity `mix` (FFmpeg xfade=fade)
  //   dips: one clip, covered by `color` with opacity `amt` (FFmpeg fade)
  //   zoom/blur: one clip, scaled by `zoom`, blurred by `blur` x frame height
  // twoSided: there are clips on both sides of the cut.
  function trFrame(type, k, x, y, twoSided) {
    const D = x + y;
    const def = TR[type] || TR.dissolve;
    const side = k < x ? 'A' : 'B';
    if (def.handles && twoSided) return { side: 'AB', mix: k / D };
    if (def.handles) { // one-sided dissolve: fade from / to black
      return side === 'A' ? { side, color: 'black', amt: k / x } : { side, color: 'black', amt: 1 - (k - x) / y };
    }
    if (def.color) return side === 'A' ? { side, color: def.color, amt: k / x } : { side, color: def.color, amt: 1 - (k - x) / y };
    const e = side === 'A' ? ((k + 1) / x) ** 2 : (1 - (k - x) / y) ** 2;
    return { side, zoom: 1 + def.zoom * e, blur: def.blur * e };
  }

  // Crop rectangle (even numbers) and blur sigma for zoom/blur at strength
  // given by trFrame, for a W x H frame.
  function zoomRect(zoom, W, H) {
    const cw = Math.max(2, Math.round(W / zoom / 2) * 2);
    const ch = Math.max(2, Math.round(H / zoom / 2) * 2);
    return { cw, ch, cx: Math.floor((W - cw) / 4) * 2, cy: Math.floor((H - ch) / 4) * 2 };
  }

  // ---- titles -----------------------------------------------------------------
  const ANIMS = { none: 'None', slide: 'Slide', pop: 'Scale / pop', type: 'Typewriter', word: 'Word by word' };

  function defaultTitle() {
    return {
      text: 'Title', fontPath: null, fontName: '', weight: 700, italic: false,
      size: 0.08, color: '#ffffff', opacity: 1, align: 'center', tracking: 0, leading: 1.2,
      x: 0.5, y: 0.5, w: 0.8,
      outline: false, outlineColor: '#000000', outlineWidth: 0.06,
      shadow: false, shadowColor: '#000000', shadowOpacity: 0.6, shadowBlur: 0.12, shadowX: 0.04, shadowY: 0.06,
      box: false, boxColor: '#000000', boxOpacity: 0.6, boxPad: 0.35, boxRadius: 0.25,
      fadeIn: 0.3, fadeOut: 0.3,
      animIn: 'none', animInDur: 0.5, animOut: 'none', animOutDur: 0.5, slideDir: 'up',
    };
  }

  // Frame counts of fades and animations of a title N frames long.
  function titleTiming(t, N, fps) {
    const fit = (a, b) => {
      if (a + b <= N) return [a, b];
      const s = N / (a + b);
      const a2 = Math.floor(a * s);
      return [a2, Math.min(N - a2, Math.floor(b * s))];
    };
    const [fi, fo] = fit(Math.max(0, Math.round((t.fadeIn || 0) * fps)), Math.max(0, Math.round((t.fadeOut || 0) * fps)));
    const aIn = t.animIn && t.animIn !== 'none' ? t.animIn : null;
    const aOut = t.animOut && t.animOut !== 'none' ? t.animOut : null;
    const [ai, ao] = fit(aIn ? Math.max(1, Math.round((t.animInDur || 0.5) * fps)) : 0, aOut ? Math.max(1, Math.round((t.animOutDur || 0.5) * fps)) : 0);
    return { N, fi, fo, ai, ao, aIn: ai ? aIn : null, aOut: ao ? aOut : null };
  }
  // Fade alpha of title frame j: the same values FFmpeg's fade filter gives
  // (fade in: j/fi, so the first frame is clear; fade out: 1 at its first frame).
  function titleAlpha(tm, j) {
    let a = 1;
    if (tm.fi && j < tm.fi) a = j / tm.fi;
    if (tm.fo && j >= tm.N - tm.fo) a *= 1 - (j - (tm.N - tm.fo)) / tm.fo;
    return a;
  }
  // Animation progress at title frame j: pin 0..1 (1 = settled), pout 0..1 (0 = not started)
  function titleAnim(tm, j) {
    const pin = tm.ai && j < tm.ai ? (j + 1) / tm.ai : 1;
    const pout = tm.ao && j >= tm.N - tm.ao ? (j - (tm.N - tm.ao)) / tm.ao : 0;
    return { pin, pout };
  }
  const easeOutCubic = (p) => 1 - (1 - p) ** 3;
  const easeInCubic = (p) => p ** 3;
  const easeOutBack = (p) => { const c1 = 1.70158, c3 = c1 + 1; return 1 + c3 * (p - 1) ** 3 + c1 * (p - 1) ** 2; };
  const SLIDE = 0.12; // slide distance, share of frame height

  // What an animation does to the title at progress (pin, pout):
  //   dx, dy (share of frame height), scale, reveal (share of characters), words (fn i, n -> alpha)
  function titleMotion(t, tm, { pin, pout }) {
    const m = { dx: 0, dy: 0, scale: 1, reveal: 1, wordIn: 1, wordOut: 0 };
    const dirv = { up: [0, 1], down: [0, -1], left: [1, 0], right: [-1, 0] }[t.slideDir || 'up'] || [0, 1];
    if (tm.aIn && pin < 1) {
      if (tm.aIn === 'slide') { const e = 1 - easeOutCubic(pin); m.dx += dirv[0] * SLIDE * e; m.dy += dirv[1] * SLIDE * e; }
      else if (tm.aIn === 'pop') m.scale *= Math.max(0.001, easeOutBack(pin));
      else if (tm.aIn === 'type') m.reveal = Math.min(m.reveal, pin);
      else if (tm.aIn === 'word') m.wordIn = pin;
    }
    if (tm.aOut && pout > 0) {
      if (tm.aOut === 'slide') { const e = easeInCubic(pout); m.dx -= dirv[0] * SLIDE * e; m.dy -= dirv[1] * SLIDE * e; }
      else if (tm.aOut === 'pop') m.scale *= Math.max(0.001, 1 - easeInCubic(pout));
      else if (tm.aOut === 'type') m.reveal = Math.min(m.reveal, 1 - pout);
      else if (tm.aOut === 'word') m.wordOut = pout;
    }
    return m;
  }
  // alpha of word i of n
  function wordAlpha(m, i, n) {
    let a = 1;
    if (m.wordIn < 1) a = Math.min(a, Math.max(0, Math.min(1, m.wordIn * n - i)));
    if (m.wordOut > 0) a = Math.min(a, Math.max(0, Math.min(1, (1 - m.wordOut) * n - (n - 1 - i))));
    return a;
  }
  function motionKey(m, nGraph, nWords) {
    const ws = [];
    if (m.wordIn < 1 || m.wordOut > 0) for (let i = 0; i < nWords; i++) ws.push(Math.round(wordAlpha(m, i, nWords) * 255));
    return `${m.dx.toFixed(5)}|${m.dy.toFixed(5)}|${m.scale.toFixed(5)}|${Math.ceil(m.reveal * nGraph - 1e-9)}|${ws.join(',')}`;
  }

  // ---- pixel formats and colour -------------------------------------------------
  function normPixFmt(p) {
    if (p === 'yuvj420p') return 'yuv420p';
    if (p === 'yuvj422p') return 'yuv422p';
    if (p === 'yuvj444p') return 'yuv444p';
    return p || 'yuv420p';
  }
  // Format the effect parts are composited in: the source's own format for
  // smart cut (so the result joins the copied parts), the encoder's for re-encode.
  function workFormat(mode, encoder, srcPixFmt) {
    let pix = normPixFmt(srcPixFmt);
    if (mode === 'reencode') {
      const enc = encoder || 'libx264';
      pix = /10/.test(pix) && !/264/.test(enc) ? 'yuv420p10le' : 'yuv420p';
    }
    const m = /^yuv4(20|22|44)p(10le)?$/.exec(pix);
    if (!m) pix = 'yuv420p';
    const sub = m ? m[1] : '20', ten = !!(m && m[2]);
    return {
      pix,
      bits: ten ? 10 : 8,
      hsub: sub === '44' ? 0 : 1,
      vsub: sub === '20' ? 1 : 0,
      overlay: `yuv4${sub}${ten ? 'p10' : ''}`,
      sprite: `yuva4${sub}p${ten ? '10le' : ''}`,
    };
  }
  // Matrix and range of a video stream ({colorSpace, colorRange, pixFmt}, height)
  function colorOf(v, H) {
    const cs = (v && v.colorSpace) || '';
    let matrix = H >= 720 ? 'bt709' : 'bt601';
    if (cs === 'bt709') matrix = 'bt709';
    else if (cs === 'smpte170m' || cs === 'bt470bg') matrix = 'bt601';
    else if (/^bt2020/.test(cs)) matrix = 'bt2020';
    const full = !!v && (v.colorRange === 'pc' || /^yuvj/.test(v.pixFmt || ''));
    return { matrix, full };
  }
  const KR = { bt709: [0.2126, 0.0722], bt601: [0.299, 0.114], bt2020: [0.2627, 0.0593] };

  // Straight-alpha RGBA (canvas ImageData) to planar YUVA. Chroma is averaged
  // weighted by alpha, which is what compositing with an averaged alpha needs:
  // no dark or desaturated fringes on coloured text edges.
  function rgbaToYuva(rgba, w, h, wf, col) {
    const [kr, kb] = KR[col.matrix] || KR.bt709;
    const kg = 1 - kr - kb;
    const max = wf.bits === 10 ? 1023 : 255;
    const sc = max / 255;
    const yOff = col.full ? 0 : 16 * sc, yScale = col.full ? max : 219 * sc;
    const cOff = 128 * sc, cScale = col.full ? max : 224 * sc;
    const cw = w >> wf.hsub, ch = h >> wf.vsub;
    const n = w * h, nc = cw * ch;
    const Y = new Float32Array(n), U = new Float32Array(n), V = new Float32Array(n);
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const r = rgba[p] / 255, g = rgba[p + 1] / 255, b = rgba[p + 2] / 255;
      const y = kr * r + kg * g + kb * b;
      Y[i] = y; U[i] = (b - y) / (2 * (1 - kb)); V[i] = (r - y) / (2 * (1 - kr));
    }
    const T = wf.bits === 10 ? Uint16Array : Uint8Array;
    const out = new T(n * 2 + nc * 2);
    const clampR = (v) => (v < 0 ? 0 : v > max ? max : Math.round(v));
    for (let i = 0; i < n; i++) out[i] = clampR(yOff + Y[i] * yScale);
    const uo = n, vo = n + nc, ao = n + 2 * nc;
    const bw = 1 << wf.hsub, bh = 1 << wf.vsub;
    for (let cy = 0; cy < ch; cy++) {
      for (let cx = 0; cx < cw; cx++) {
        let sa = 0, su = 0, sv = 0;
        for (let dy = 0; dy < bh; dy++) {
          for (let dx = 0; dx < bw; dx++) {
            const i = (cy * bh + dy) * w + cx * bw + dx;
            const a = rgba[i * 4 + 3];
            sa += a; su += U[i] * a; sv += V[i] * a;
          }
        }
        const o = cy * cw + cx;
        out[uo + o] = clampR(cOff + (sa ? su / sa : 0) * cScale);
        out[vo + o] = clampR(cOff + (sa ? sv / sa : 0) * cScale);
      }
    }
    for (let i = 0; i < n; i++) out[ao + i] = wf.bits === 10 ? Math.round(rgba[i * 4 + 3] * 1023 / 255) : rgba[i * 4 + 3];
    return out;
  }

  return {
    TR, TR_ORDER, trSpan, trFrame, zoomRect,
    ANIMS, defaultTitle, titleTiming, titleAlpha, titleAnim, titleMotion, wordAlpha, motionKey,
    normPixFmt, workFormat, colorOf, rgbaToYuva,
  };
});
