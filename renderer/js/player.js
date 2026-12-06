'use strict';
/* global U, S, FX */

// Preview playback with two <video> decks: one shows the current clip while
// the other pre-loads the next clip so cuts play with as little delay as possible.
const P = (() => {
  const decks = [mkDeck('#deckA'), mkDeck('#deckB')];
  let active = null;
  let playing = false;
  let rate = 1;
  let playToken = 0;
  let showToken = 0;
  let cur = null;
  let endTimer = null;
  let gapRaf = null;
  let reverseTimer = null;
  let reverseRate = 0;
  let volume = 0.8;
  let audioTrack = 0;
  const listeners = [];

  function mkDeck(sel) {
    const v = U.$(sel);
    const d = { v, srcId: null, url: null, loaded: null, seeking: false, target: null, lastSet: null, waiters: [], preparedFor: null };
    v.muted = true;
    v.addEventListener('seeked', () => {
      if (d.target != null && d.target !== d.lastSet) { d.lastSet = d.target; v.currentTime = d.target; return; }
      d.seeking = false;
      const w = d.waiters; d.waiters = [];
      w.forEach((f) => f());
    });
    return d;
  }

  // ---- audio mixer ------------------------------------------------------------
  // Every element (video decks, matched mic, one player per free audio track)
  // goes through a Web Audio gain node: clip volume can go above 100%, mutes
  // are instant, and nothing is time-stretched (preservesPitch off), which
  // avoids the metallic sound of Chromium's pitch-preserving speed changes.
  let actx = null;
  function audioCtx() {
    if (!actx) actx = new AudioContext();
    if (actx.state === 'suspended') actx.resume().catch(() => {});
    return actx;
  }
  function wire(el) {
    if (el._gain) return el._gain;
    const c = audioCtx();
    const g = c.createGain();
    g.gain.value = 0;
    c.createMediaElementSource(el).connect(g);
    g.connect(c.destination);
    el._gain = g;
    el.muted = false;
    el.volume = 1;
    return el._gain;
  }
  function setGain(el, v) {
    const g = wire(el);
    if (Math.abs(g.gain.value - v) < 1e-4) return;
    g.gain.setTargetAtTime(v, actx.currentTime, 0.008);
  }
  // Keep an audio element playing at `want` seconds. Starting playback takes a
  // moment, so each element learns its start-up delay and starts that far
  // ahead; what is left is trimmed with tiny speed changes (at most 2%).
  function drive(el, want, r) {
    if (el.paused) {
      if (el._lead == null) el._lead = 0.04;
      el.playbackRate = r;
      el.currentTime = Math.max(0, want + el._lead * r);
      el._startT = performance.now();
      el._learn = true;
      el.play().catch(() => {});
      return;
    }
    if (el.seeking) return;
    const diff = el.currentTime - want;
    if (el._learn && performance.now() - el._startT > 200) {
      el._learn = false;
      el._lead = U.clamp(el._lead - diff, 0, 0.3);
    }
    if (Math.abs(diff) > 0.25) { el.currentTime = Math.max(0, want + el._lead * r); el._startT = performance.now(); el._learn = true; return; }
    const k = Math.max(-0.02, Math.min(0.02, diff));
    el.playbackRate = r * (Math.abs(diff) < 0.01 ? 1 : 1 - k);
  }
  function newAudioEl() {
    const el = document.createElement('audio');
    el.preload = 'auto';
    el.preservesPitch = false;
    el.style.display = 'none';
    document.body.appendChild(el);
    return el;
  }

  // matched mic recording (linked to the video clip)
  const aux = newAudioEl();
  let auxUrl = null;

  function routeAudio(d, s, srcTime, c, mul = fxMul) {
    const unlinked = !!(c && c.unlinked);
    const clipGain = c && c.gain != null ? c.gain : 1;
    const camMuted = S.camMuted(audioTrack);
    const extMuted = !!S.state.mute.ext;
    const cov = !extMuted && !unlinked && s ? S.syncCoverage(s) : null;
    const url = cov && (cov.ext.previewUrl || cov.ext.url);
    const inCov = !!(cov && url && srcTime >= cov.a && srcTime < cov.b);
    const fill = S.hasExternalLane() && !extMuted && camMuted; // camera fills gaps in the mic audio
    const camAudible = !unlinked && (!camMuted || (fill && !inCov));
    setGain(d.v, camAudible ? volume * clipGain * mul : 0);
    if (!inCov) { if (!aux.paused) aux.pause(); return; }
    // compare the two live media clocks (not the last displayed frame's time)
    const now = d.v.currentTime - (s.chromeOffset || 0);
    if (auxUrl !== url) { auxUrl = url; aux.src = url; }
    setGain(aux, volume * clipGain * mul);
    drive(aux, now * cov.ratio + cov.offset, rate * cov.ratio);
  }

  // ---- transitions -------------------------------------------------------------
  // Dips cover the picture with a colour layer, zoom/blur use CSS on the deck,
  // and a cross dissolve shows both decks: the incoming clip on top, faded in.
  // Per-frame values come from FX.trFrame, the same as the export.
  const screenEl = U.$('#screen');
  const dimEl = U.$('#fx-dim');
  // the video box is the project frame; clips of another shape are cropped to
  // fill it, like the export does
  let boxKey = '';
  function fitBox() {
    const r = screenEl.getBoundingClientRect();
    const W = S.state.width || 1920, H = S.state.height || 1080;
    const key = `${r.width}|${r.height}|${W}|${H}`;
    if (key === boxKey || !r.width) return;
    boxKey = key;
    const k = Math.min(r.width / W, r.height / H);
    screenEl.style.setProperty('--fw', `${W * k}px`);
    screenEl.style.setProperty('--fh', `${H * k}px`);
  }
  new ResizeObserver(fitBox).observe(screenEl);
  let partner = null; // dissolve: the other deck { deck, s, c, role: 'A'|'B', tr, ready }
  let fxMul = 1;      // audio gain of the current deck during a dissolve
  function videoRect() {
    const r = screenEl.getBoundingClientRect();
    const W = S.state.width || 16, H = S.state.height || 9;
    const k = Math.min(r.width / W, r.height / H);
    return { x: (r.width - W * k) / 2, y: (r.height - H * k) / 2, w: W * k, h: H * k };
  }
  function fxStyle(d, z) {
    if (!z || (z.zoom === 1 && !z.blur)) { if (d.v.style.transform) d.v.style.transform = ''; if (d.v.style.filter) d.v.style.filter = ''; return; }
    const vr = videoRect();
    d.v.style.transform = `scale(${z.zoom})`;
    d.v.style.filter = z.blur ? `blur(${((z.blur * vr.h) / z.zoom).toFixed(2)}px)` : '';
  }
  // set the colour layer and zoom/blur for timeline frame f; returns the dissolve mix (or null)
  function applyFx(f) {
    const tr = S.transitionAt(f);
    let amt = 0, color = 'black', z = null, mix = null;
    if (tr) {
      const fr = FX.trFrame(tr.type, f - tr.start, tr.x, tr.y, tr.twoSided);
      if (fr.side === 'AB') mix = fr.mix;
      else if (fr.color) { amt = fr.amt; color = fr.color; }
      else z = fr;
    }
    if (amt > 0) {
      const vr = videoRect();
      Object.assign(dimEl.style, { left: `${vr.x}px`, top: `${vr.y}px`, width: `${vr.w}px`, height: `${vr.h}px`, background: color === 'white' ? '#fff' : '#000', opacity: String(amt) });
    } else if (dimEl.style.opacity !== '0') dimEl.style.opacity = '0';
    for (const x of decks) fxStyle(x, x === active ? z : null);
    return { tr, mix };
  }
  function clearFx() { dimEl.style.opacity = '0'; for (const x of decks) fxStyle(x, null); }
  function endPartner() {
    fxMul = 1;
    if (!partner) return;
    const d = partner.deck;
    partner = null;
    d.v.style.opacity = ''; d.v.style.zIndex = '';
    if (d !== active) { d.v.classList.remove('active'); setGain(d.v, 0); if (!d.v.paused) d.v.pause(); }
    for (const x of decks) { x.v.style.opacity = ''; x.v.style.zIndex = ''; }
  }
  // show deck d (clip B of a dissolve) over the active deck with opacity mix
  function layerB(dB, mix) {
    for (const x of decks) { x.v.style.zIndex = x === dB ? '2' : '1'; x.v.style.opacity = x === dB ? String(mix) : '1'; }
    dB.v.classList.add('active');
  }
  const sameRun = (LA, LB) => LA.c.src === LB.c.src && LB.c.in === LA.c.out && S.ratio(LA.c) === 1 && S.ratio(LB.c) === 1;
  // during playback, called for every shown frame
  function fxTick(pf) {
    const { tr, mix } = applyFx(pf);
    if (mix == null || !cur) { if (partner) endPartner(); return; }
    const LA = S.layout[tr.iA], LB = S.layout[tr.iB];
    if (!LA || !LB || sameRun(LA, LB)) return;
    if (cur.idx === tr.iA && (!partner || partner.tr.id !== tr.id)) startPartnerB(tr);
    if (!partner || !partner.ready) return;
    const dB = partner.role === 'B' ? partner.deck : cur.deck;
    layerB(dB, mix);
    // equal-power crossfade of the camera audio
    const gA = Math.cos((mix * Math.PI) / 2), gB = Math.sin((mix * Math.PI) / 2);
    fxMul = partner.role === 'B' ? gA : gB;
    const pc = partner.c;
    const pg = pc.gain != null ? pc.gain : 1;
    setGain(partner.deck.v, pc.unlinked || S.camMuted(audioTrack) ? 0 : volume * pg * (partner.role === 'B' ? gB : gA));
  }
  function startPartnerB(tr) {
    endPartner();
    const LB = S.layout[tr.iB];
    const sB = S.src(LB.c.src);
    if (!usable(sB) || sB.proxyPending) return;
    const d = deckFor(sB, cur.deck);
    if (!d || d === cur.deck) return;
    const p = { deck: d, s: sB, c: LB.c, role: 'B', tr, ready: false };
    partner = p;
    const token = playToken;
    (async () => {
      const ok = await load(d, sB);
      if (!ok || partner !== p || token !== playToken) return;
      if (sB.calibratedUrl !== d.url) await calibrate(d, sB);
      const f = S.srcFrameAtOffset(LB.c, S.state.playhead + 1 - LB.start);
      await seek(d, chromeTime(sB, Math.max(0, f)));
      if (partner !== p || !playing || token !== playToken) return;
      d.preparedFor = null;
      d.v.playbackRate = rate;
      setGain(d.v, 0);
      try { await d.v.play(); } catch (_) { return; }
      if (partner === p) p.ready = true;
    })();
  }
  // paused: both clips of a cross dissolve
  async function showDissolve(frame, tr, token) {
    const LA = S.layout[tr.iA], LB = S.layout[tr.iB];
    const sA = S.src(LA.c.src), sB = S.src(LB.c.src);
    if (!usable(sA) || !usable(sB) || sA.proxyPending || sB.proxyPending) return false;
    const clampF = (s, f) => U.clamp(f, 0, Math.max(0, (s.frameCount || 1) - 1));
    const fA = clampF(sA, S.srcFrameAtOffset(LA.c, frame - LA.start)), fB = clampF(sB, S.srcFrameAtOffset(LB.c, frame - LB.start));
    const dA = deckFor(sA);
    const dB = decks.find((x) => x !== dA);
    const [okA, okB] = await Promise.all([load(dA, sA), load(dB, sB)]);
    if (!okA || !okB || token !== showToken) return true;
    if (sA.calibratedUrl !== dA.url) await calibrate(dA, sA);
    if (sB.calibratedUrl !== dB.url) await calibrate(dB, sB);
    if (token !== showToken) return true;
    await Promise.all([seek(dA, chromeTime(sA, fA)), seek(dB, chromeTime(sB, fB))]);
    if (token !== showToken) return true;
    activate(dA);
    msg('');
    const { mix } = applyFx(frame);
    layerB(dB, mix != null ? mix : 0);
    partner = { deck: dB, s: sB, c: LB.c, role: 'B', tr, ready: true };
    return true;
  }
  function forgetAux() { aux.pause(); aux.removeAttribute('src'); aux.load(); auxUrl = null; }

  // free audio tracks: one player per track, following the timeline clock
  const freeEls = new Map();
  function syncFree(T) {
    const fps = S.fpsV();
    const frame = T * fps;
    const live = new Set();
    for (const t of S.state.atracks) {
      if (t.muted) continue;
      const a = S.state.aclips.find((c) => c.track === t.id && frame >= c.start && frame < S.acEnd(c));
      if (!a) continue;
      const m = S.mediaOf(a);
      if (!m || !m.url || !m.ok) continue;
      let f = freeEls.get(t.id);
      if (!f) { f = { el: newAudioEl(), url: null }; freeEls.set(t.id, f); }
      if (f.url !== m.url) { f.url = m.url; f.el.src = m.url; }
      live.add(t.id);
      const [fi, fo] = S.acFades(a);
      let fm = 1;
      if (fi && frame - a.start < fi) fm = Math.max(0, (frame - a.start) / fi);
      if (fo && S.acEnd(a) - frame < fo) fm = Math.min(fm, Math.max(0, (S.acEnd(a) - frame) / fo));
      setGain(f.el, volume * (a.gain != null ? a.gain : 1) * fm);
      drive(f.el, S.acSrcTime(a, frame), rate * (a.rate || 1));
    }
    for (const [tid, f] of freeEls) if (!live.has(tid) && !f.el.paused) { setGain(f.el, 0); f.el.pause(); }
  }
  function stopFree() { for (const f of freeEls.values()) { if (!f.el.paused) f.el.pause(); } }
  // timeline clock (seconds) while playing
  function clockNow() {
    if (!cur) return null;
    const fps = S.fpsV();
    if (cur.gapT0 != null) return (cur.L.start + cur.gapOff) / fps + ((performance.now() - cur.gapT0) / 1000) * rate;
    if (!cur.deck || !cur.s) return null;
    const c = cur.L.c;
    return cur.L.start / fps + (cur.deck.v.currentTime - (cur.s.chromeOffset || 0) - S.srcTime(cur.s, c.in));
  }
  function tickAudio() { const T = clockNow(); if (T != null) syncFree(T); }

  function emit() { for (const f of listeners) f(); }
  function onState(f) { listeners.push(f); }

  function msg(text) {
    const el = U.$('#screen-msg');
    el.textContent = text || '';
    el.classList.toggle('show', !!text);
  }

  function usable(s) { return s && s.status !== 'missing' && s.status !== 'error' && (s.proxyUrl || s.url); }

  function chromeTime(s, f) { return Math.max(0, S.srcTime(s, f) + 0.5 * S.frameDur(s, f) + (s.chromeOffset || 0)); }

  function load(d, s) {
    const url = s.proxyUrl || s.url;
    if (d.url === url && d.loaded) return d.loaded;
    d.srcId = s.id; d.url = url; d.seeking = false; d.target = null; d.lastSet = null; d.preparedFor = null;
    const w = d.waiters; d.waiters = []; w.forEach((f) => f());
    d.loaded = new Promise((resolve) => {
      const ok = () => {
        cleanup();
        // Chromium "plays" files with an unsupported video codec as audio only
        if (!d.v.videoWidth) { d.v.removeAttribute('src'); d.v.load(); d.url = null; d.loaded = null; resolve(false); handleError(s); return; }
        applyAudioTrack(d);
        resolve(true);
      };
      const err = () => { cleanup(); d.url = null; d.loaded = null; resolve(false); handleError(s); };
      const cleanup = () => { d.v.removeEventListener('loadeddata', ok); d.v.removeEventListener('error', err); };
      d.v.addEventListener('loadeddata', ok);
      d.v.addEventListener('error', err);
    });
    d.v.src = url;
    d.v.load();
    return d.loaded;
  }

  function seek(d, t) {
    return new Promise((resolve) => {
      d.waiters.push(resolve);
      d.target = t;
      if (!d.seeking) { d.seeking = true; d.lastSet = t; d.v.currentTime = t; }
    });
  }

  function nextFrameTime(d, timeoutMs = 700) {
    return new Promise((resolve) => {
      let done = false;
      const t = setTimeout(() => { if (!done) { done = true; resolve(null); } }, timeoutMs);
      if (!d.v.requestVideoFrameCallback) { clearTimeout(t); resolve(null); return; }
      d.v.requestVideoFrameCallback((now, meta) => { if (!done) { done = true; clearTimeout(t); resolve(meta.mediaTime); } });
    });
  }

  // Chrome's media timeline can be offset from FFmpeg's (edit lists, start
  // offsets). Measure it on the first frame so the preview shows exactly the
  // frame that will be exported.
  async function calibrate(d, s) {
    if (s.calibratedUrl === d.url) return;
    s.calibratedUrl = d.url;
    const p = nextFrameTime(d);
    await seek(d, 0);
    const m0 = await p;
    const f0 = S.srcTime(s, 0);
    s.chromeOffset = (m0 != null && Math.abs(m0 - f0) < 0.5) ? m0 - f0 : 0;
  }

  function activate(d) {
    active = d;
    for (const x of decks) {
      if (!partner || x !== partner.deck) { x.v.style.opacity = ''; x.v.style.zIndex = ''; }
      x.v.classList.toggle('active', x === d);
      if (x !== d) { setGain(x.v, 0); if (!x.v.paused) x.v.pause(); }
    }
  }
  function blank() {
    active = null;
    for (const x of decks) { x.v.classList.remove('active'); setGain(x.v, 0); if (!x.v.paused) x.v.pause(); }
  }

  function deckFor(s, avoid) {
    const url = s.proxyUrl || s.url;
    const has = decks.find((x) => x.url === url && x !== avoid);
    if (has) return has;
    if (avoid) return decks.find((x) => x !== avoid);
    return active || decks[0];
  }

  // ---- paused display -------------------------------------------------------
  async function show(frame) {
    fitBox();
    if (playing) return;
    const token = ++showToken;
    endPartner();
    const tr = S.transitionAt(frame);
    if (tr && tr.twoSided && FX.TR[tr.type] && FX.TR[tr.type].handles) {
      const LA = S.layout[tr.iA], LB = S.layout[tr.iB];
      if (LA && LB && !sameRun(LA, LB) && await showDissolve(frame, tr, token)) return;
      if (token !== showToken) return;
    }
    applyFx(frame);
    const L = S.itemAt(frame);
    if (!L || L.c.type === 'gap') { blank(); msg(L ? 'Gap' : ''); return; }
    if (L.c.type === 'still') { // drawn on the still layer (titles.js)
      blank();
      const im = S.state.images.get(L.c.img);
      msg(!im ? 'Missing picture' : im.status === 'missing' ? `Missing file: ${im.name}` : im.status === 'error' ? `Can't show ${im.name}` : '');
      return;
    }
    const s = S.src(L.c.src);
    if (!usable(s)) { blank(); msg(s ? (s.status === 'missing' ? `Missing file: ${s.name}` : s.proxyPending ? `Preparing preview for ${s.name}…` : `Can't preview ${s.name}`) : ''); return; }
    if (s.proxyPending) { blank(); msg(`Preparing preview for ${s.name}…`); return; }
    const f = S.srcFrameAtOffset(L.c, frame - L.start);
    const d = deckFor(s);
    const ok = await load(d, s);
    if (!ok || token !== showToken) return;
    activate(d);
    await calibrate(d, s);
    if (token !== showToken) return;
    msg('');
    applyFx(frame);
    await seek(d, chromeTime(s, f));
  }

  function refresh() {
    if (!playing) { show(S.state.playhead); return; }
    if (cur && cur.deck && cur.s) routeAudio(cur.deck, cur.s, cur.deck.v.currentTime - (cur.s.chromeOffset || 0), cur.L.c); // mutes changed
    tickAudio();
  }

  // ---- playback --------------------------------------------------------------
  async function play(r = 1) {
    if (!S.end) return;
    if (r < 0) { playReverse(r); return; }
    stopReverse();
    if (playing) {
      rate = r;
      if (cur && cur.deck) cur.deck.v.playbackRate = r;
      emit();
      return;
    }
    playing = true; rate = r; emit();
    audioCtx();
    let ph = S.state.playhead;
    if (ph >= S.maxFrame()) ph = 0;
    const idx = ph >= S.total ? S.layout.length : S.indexAt(ph);
    if (idx < 0) { stop(); return; }
    startItem(idx, ph - itemAt(idx).start);
  }

  // layout item idx, or the black stretch after the last clip (audio / titles that run on)
  function itemAt(idx) {
    if (S.layout[idx]) return S.layout[idx];
    if (idx === S.layout.length && S.end > S.total) return { start: S.total, len: S.end - S.total, end: S.end, c: { type: 'gap', id: 'tail' } };
    return null;
  }

  async function startItem(idx, off) {
    if (!playing) return;
    const L = itemAt(idx);
    clearTimeout(endTimer);
    cancelAnimationFrame(gapRaf);
    if (!L) { stop(); S.setPlayhead(S.maxFrame()); return; }
    const token = ++playToken;
    cur = { idx, L, deck: null, s: null };
    const s = L.c.type === 'clip' ? S.src(L.c.src) : null;
    if (!s || !usable(s) || s.proxyPending) { runGap(L, off, token); prepare(idx + 1); return; }
    const f = S.srcFrameAtOffset(L.c, off);
    const key = `${L.c.id}:${f}`;
    let d = decks.find((x) => x.preparedFor === key);
    if (!d) d = deckFor(s);
    const ok = await load(d, s);
    if (!ok || token !== playToken) { if (!ok && token === playToken) runGap(L, off, token); return; }
    if (s.calibratedUrl !== d.url) { activate(d); await calibrate(d, s); }
    if (d.preparedFor !== key) await seek(d, chromeTime(s, f));
    if (token !== playToken || !playing) return;
    d.preparedFor = null;
    activate(d);
    msg('');
    d.v.playbackRate = rate;
    routeAudio(d, s, S.srcTime(s, f), L.c);
    cur.deck = d; cur.s = s;
    try { await d.v.play(); } catch (_) { /* interrupted */ }
    if (token !== playToken) return;
    tickAudio();
    frameLoop(d, token);
    prepare(idx + 1);
  }

  function frameLoop(d, token) {
    const cb = (now, meta) => {
      if (token !== playToken || !playing || !cur) return;
      const { L, s } = cur;
      const c = L.c;
      const srcT = meta.mediaTime - (s.chromeOffset || 0);
      const sf = S.srcFrameAtTime(s, srcT);
      if (sf >= c.out) { advance(token); return; }
      const pf = L.start + U.clamp(S.offsetOfSrc(c, sf), 0, L.len - 1);
      fxTick(pf);
      routeAudio(d, s, srcT, c);
      tickAudio();
      S.setPlayhead(pf, { fromPlayback: true });
      if (sf >= c.out - 1) {
        const ms = Math.max(0, (S.frameDur(s, sf) / rate) * 1000 - 5);
        clearTimeout(endTimer);
        endTimer = setTimeout(() => advance(token), ms);
        return;
      }
      d.v.requestVideoFrameCallback(cb);
    };
    d.v.requestVideoFrameCallback(cb);
    d.v.onended = () => advance(token);
  }

  function advance(token) {
    if (token !== playToken || !playing || !cur) return;
    clearTimeout(endTimer);
    const next = cur.idx + 1;
    const nL = itemAt(next);
    if (!nL) { stop(); S.setPlayhead(S.maxFrame()); return; }
    const c = cur.L.c;
    // cross dissolve: the incoming clip is already playing on the other deck
    if (partner && partner.role === 'B' && partner.tr.iB === next && partner.ready && cur.deck) {
      const t = ++playToken;
      const old = { deck: cur.deck, s: cur.s, c };
      cur = { idx: next, L: nL, deck: partner.deck, s: partner.s };
      active = partner.deck;
      partner = { deck: old.deck, s: old.s, c: old.c, role: 'A', tr: partner.tr, ready: true };
      frameLoop(cur.deck, t);
      prepare(next + 1);
      return;
    }
    if (partner) endPartner();
    if (cur.deck && c.type === 'clip' && nL.c.type === 'clip' && nL.c.src === c.src && nL.c.in === c.out && S.ratio(nL.c) === 1) {
      const t = ++playToken;
      cur = { idx: next, L: nL, deck: cur.deck, s: cur.s };
      frameLoop(cur.deck, t);
      prepare(next + 1);
      return;
    }
    startItem(next, 0);
  }

  async function prepare(idx) {
    const L = S.layout[idx];
    if (!L || L.c.type !== 'clip' || !cur) return;
    const s = S.src(L.c.src);
    if (!usable(s) || s.proxyPending) return;
    const pc = cur.L.c;
    if (pc.type === 'clip' && pc.src === L.c.src && pc.out === L.c.in) return; // continues seamlessly
    if (partner && partner.deck !== cur.deck) return; // the other deck is still in a dissolve
    const other = deckFor(s, cur.deck);
    if (!other || other === cur.deck) return;
    const ok = await load(other, s);
    if (!ok || !playing) return;
    await seek(other, chromeTime(s, L.c.in));
    other.preparedFor = `${L.c.id}:${L.c.in}`;
  }

  function runGap(L, off, token) {
    blank();
    if (!aux.paused) aux.pause();
    msg(L.c.type !== 'clip' ? '' : 'Preview unavailable');
    const t0 = performance.now();
    const fps = S.state.fps ? S.state.fps.value : 30;
    if (cur) { cur.gapT0 = t0; cur.gapOff = off; }
    const tick = () => {
      if (token !== playToken || !playing) return;
      const pos = off + ((performance.now() - t0) / 1000) * rate * fps;
      if (pos >= L.len) { advance(token); return; }
      fxTick(L.start + Math.floor(pos));
      S.setPlayhead(L.start + Math.floor(pos), { fromPlayback: true });
      tickAudio();
      gapRaf = requestAnimationFrame(tick);
    };
    tick();
  }

  function stop() {
    if (!aux.paused) aux.pause();
    stopFree();
    const was = playing || reverseTimer;
    playing = false;
    playToken++;
    clearTimeout(endTimer);
    cancelAnimationFrame(gapRaf);
    stopReverse();
    endPartner();
    for (const x of decks) { if (!x.v.paused) x.v.pause(); setGain(x.v, 0); x.preparedFor = null; }
    cur = null;
    rate = 1;
    emit();
    if (was) show(S.state.playhead);
  }

  function playReverse(r) {
    if (!aux.paused) aux.pause();
    stopFree();
    if (playing) { playing = false; playToken++; clearTimeout(endTimer); cancelAnimationFrame(gapRaf); for (const x of decks) if (!x.v.paused) x.v.pause(); cur = null; }
    reverseRate = r;
    emit();
    if (reverseTimer) return;
    const fps = () => (S.state.fps ? S.state.fps.value : 30);
    reverseTimer = setInterval(() => {
      const step = Math.max(1, Math.round((-reverseRate * fps()) / 12));
      const nf = S.state.playhead - step;
      if (nf <= 0) { S.setPlayhead(0); stopReverse(); emit(); return; }
      S.setPlayhead(nf);
    }, 1000 / 12);
  }
  function stopReverse() {
    if (reverseTimer) { clearInterval(reverseTimer); reverseTimer = null; }
    reverseRate = 0;
  }

  function toggle() { if (playing || reverseTimer) stop(); else play(1); }

  // J/K/L shuttle
  function shuttle(dir) {
    const curRate = reverseTimer ? reverseRate : playing ? rate : 0;
    if (dir > 0) play(curRate > 0 ? Math.min(16, curRate * 2) : 1);
    else play(curRate < 0 ? Math.max(-16, curRate * 2) : -1);
  }

  // ---- errors / proxies ------------------------------------------------------
  async function handleError(s) {
    if (s.proxyPending || s.proxyKind === 'transcode') {
      if (s.proxyKind === 'transcode') msg(`Can't preview ${s.name}`);
      return;
    }
    const containerOk = /mp4|mov|matroska|webm/.test(s.info.formatName || '');
    const kind = !s.proxyKind && ['h264', 'hevc', 'av1'].includes(s.info.video.codec) && !containerOk ? 'remux' : 'transcode';
    s.proxyPending = true;
    if (playing) stop();
    msg(`Preparing a preview copy of ${s.name}…`);
    U.$('#status-left').textContent = `Preparing preview for ${s.name}…`;
    try {
      const url = await U.task('media:proxy', { file: s.path, kind }, (p) => {
        if (p.progress != null) msg(`Preparing a preview copy of ${s.name}… ${Math.round(p.progress * 100)}%`);
      });
      s.proxyUrl = url;
      s.proxyKind = kind;
      s.calibratedUrl = null;
    } catch (e) {
      s.proxyKind = 'transcode';
      U.toast(`Could not prepare a preview for ${s.name}:\n${e.message}`, { error: true });
    } finally {
      s.proxyPending = false;
      U.$('#status-left').textContent = '';
      msg('');
      for (const x of decks) if (x.srcId === s.id) { x.url = null; x.loaded = null; }
      refresh();
      S.emit('sources');
    }
  }

  // ---- audio -----------------------------------------------------------------
  function applyAudioTrack(d) {
    const at = d.v.audioTracks;
    if (!at || at.length < 2) return;
    for (let i = 0; i < at.length; i++) at[i].enabled = i === Math.min(audioTrack, at.length - 1);
  }
  function setAudioTrack(i) { audioTrack = i; decks.forEach(applyAudioTrack); }
  function setVolume(v) { volume = v; if (playing) refresh(); }

  function forget(srcId) { for (const x of decks) if (x.srcId === srcId) { x.v.removeAttribute('src'); x.v.load(); x.url = null; x.srcId = null; x.loaded = null; } }

  return {
    show, refresh, play, stop, toggle, shuttle, setVolume, setAudioTrack, onState, forget, forgetAux, msg, applyFx, clearFx,
    get decks() { return decks; }, get partner() { return partner; },
    get freeEls() { return freeEls; }, get aux() { return aux; },
    get playing() { return playing; },
    get reversing() { return !!reverseTimer; },
    get rate() { return reverseTimer ? reverseRate : playing ? rate : 0; },
  };
})();
