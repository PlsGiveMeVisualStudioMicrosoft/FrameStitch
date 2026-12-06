'use strict';
/* global U, S, P, FX, TT, IM */

const T = (() => {
  const canvas = U.$('#tl');
  const ctx = canvas.getContext('2d');
  const wrap = U.$('#tl-canvas-wrap');
  const scroller = U.$('#tl-scroll');
  const inner = U.$('#tl-scroll-inner');
  const zoomEl = U.$('#zoom');

  const HEADER = 92, RULER = 26, DET = 12, GAP = 4, VH = 60, TLH = 28;
  let AH = 46; // audio lane height; shrinks so all lanes fit
  const EDGE = 7, SNAP_PX = 9;
  const MAX_PPF = 40;

  let W = 0, H = 0, dpr = 1;
  let ppf = 1;
  let scrollX = 0;
  let dirty = false;
  let drag = null;
  let snapLine = null;
  let dropX = null;
  let fitted = true;
  let dropHint = null;   // drag from the Media panel: { lane, x0, x1, y } or { insertX }
  const handlers = {};

  // text tracks sit between the loading-screen row and V1 (T1 just above V1)
  const TOP = RULER + DET + GAP;
  let vY = TOP;
  function updV() { vY = TOP + S.state.ttracks.length * (TLH + GAP); }
  function textLanes() {
    updV();
    const n = S.state.ttracks.length;
    return S.state.ttracks.map((t, i) => ({ kind: 'text', k: t.id, t, y: TOP + (n - 1 - i) * (TLH + GAP), label: `T${i + 1}`, muted: t.muted, locked: t.locked }));
  }
  function textLaneAt(y) { for (const ln of textLanes()) if (y >= ln.y && y < ln.y + TLH) return ln; return null; }
  function titleAt(tid, f) { return S.state.tclips.find((t) => t.track === tid && f >= t.start && f < S.acEnd(t)) || null; }
  // transition blocks: a band across the middle of V1
  const TR_Y0 = 20, TR_Y1 = VH - 20;
  function trRect(t) {
    let x0 = X(t.start), x1 = X(t.end);
    if (x1 - x0 < 12) { const c = (x0 + x1) / 2; x0 = c - 6; x1 = c + 6; }
    return { x0, x1, y0: vY + TR_Y0, y1: vY + TR_Y1 };
  }
  function transitionAtXY(x, y) {
    for (const t of S.transitions) {
      const r = trRect(t);
      if (x >= r.x0 - 2 && x <= r.x1 + 2 && y >= r.y0 && y <= r.y1) {
        const edge = r.x1 - r.x0 > 16 ? (Math.abs(x - r.x0) <= 5 ? 'L' : Math.abs(x - r.x1) <= 5 ? 'R' : null) : null;
        return { t, edge };
      }
    }
    return null;
  }
  function trName(t) { return (FX.TR[t.type] || FX.TR.dissolve).label; }
  const aY = (k) => vY + VH + GAP + k * (AH + GAP);
  const X = (f) => HEADER + f * ppf - scrollX;
  const F = (x) => (x - HEADER + scrollX) / ppf;

  function audioTrackCount() {
    let n = 0;
    for (const L of S.layout) {
      if (L.c.type !== 'clip') continue;
      const s = S.src(L.c.src);
      if (s && s.info) n = Math.max(n, s.info.audio.length);
    }
    return Math.max(1, Math.min(8, n));
  }

  // audio lanes: the video clips' own (linked) camera audio, the matched mic,
  // then the free audio tracks
  function lanes() {
    updV();
    const n = audioTrackCount();
    const count = n + (S.hasExternalLane() ? 1 : 0) + S.state.atracks.length + 1;
    AH = U.clamp(Math.floor((H - (vY + VH + GAP) - 4) / count) - GAP, 24, 46);
    const out = [];
    let y = vY + VH + GAP;
    for (let k = 0; k < n; k++) { out.push({ kind: 'cam', k, y, label: n > 1 ? `CAM${k + 1}` : 'CAM', muted: S.camMuted(k) }); y += AH + GAP; }
    if (S.hasExternalLane()) { out.push({ kind: 'ext', k: 0, y, label: 'MIC', muted: !!S.state.mute.ext }); y += AH + GAP; }
    S.state.atracks.forEach((t, i) => { out.push({ kind: 'free', k: t.id, t, y, label: `A${i + 1}`, muted: t.muted, locked: t.locked }); y += AH + GAP; });
    return out;
  }
  function newZoneY() { const L = lanes(); return L.length ? L[L.length - 1].y + AH + GAP : vY + VH + GAP; }
  function laneAt(y) {
    for (const ln of lanes()) if (y >= ln.y && y < ln.y + AH) return ln;
    const nz = newZoneY();
    if (y >= nz && y < nz + AH) return { kind: 'new', y: nz };
    return null;
  }
  const MUTE_X = HEADER - 46, LOCK_X = HEADER - 24, MUTE_W = 18, MUTE_H = 18;

  // clip volume line: +6 dB at the top of the lane, -30 dB at the bottom
  const DB_TOP = 6, DB_BOT = -30;
  function gainY(y, g) {
    const db = g > 0 ? 20 * Math.log10(g) : DB_BOT;
    return y + 4 + ((DB_TOP - U.clamp(db, DB_BOT, DB_TOP)) / (DB_TOP - DB_BOT)) * (AH - 8);
  }
  function gainFromY(y, py) {
    const t = (py - (y + 4)) / (AH - 8);
    if (t >= 1.02) return 0;
    const db = DB_TOP - U.clamp(t, 0, 1) * (DB_TOP - DB_BOT);
    return Math.abs(db) < 0.25 ? 1 : 10 ** (db / 20);
  }
  function dbText(g) { return g <= 0 ? '−∞ dB' : `${20 * Math.log10(g) >= 0 ? '+' : '−'}${Math.abs(20 * Math.log10(g)).toFixed(1)} dB`; }
  // fade handles: small squares at the top corners of an audio clip
  function fadeHandleXs(a) {
    const x0 = X(a.start), x1 = X(S.acEnd(a)), [fi, fo] = S.acFades(a);
    return [U.clamp(X(a.start + fi), x0 + 5, x1 - 5), U.clamp(X(S.acEnd(a) - fo), x0 + 5, x1 - 5)];
  }
  function fadeHandleAt(a, ln, x, y) {
    if (a.lk || X(S.acEnd(a)) - X(a.start) < 24 || y < ln.y - 1 || y > ln.y + 11) return null;
    const [hi, ho] = fadeHandleXs(a);
    const di = Math.abs(x - hi), dout = Math.abs(x - ho);
    if (Math.min(di, dout) > 6) return null;
    return di <= dout ? 'in' : 'out';
  }
  function freeClipAt(trackId, f) { return S.state.aclips.find((a) => a.track === trackId && f >= a.start && f < S.acEnd(a)) || null; }

  function minPpf() { return Math.min(MAX_PPF, Math.max(1e-4, (W - HEADER - 24) / Math.max(1, S.end))); }

  function setPpf(v, anchorX) {
    const lo = minPpf() * 0.5;
    v = U.clamp(v, lo, MAX_PPF);
    const ax = anchorX != null ? anchorX : (P.playing ? X(S.state.playhead) : U.clamp(X(S.state.playhead), HEADER, W));
    const f = F(ax);
    ppf = v;
    scrollX = Math.max(0, f * ppf - (ax - HEADER));
    fitted = false;
    syncScroll();
    syncZoomSlider();
    invalidate();
  }
  function zoomBy(factor, anchorX) { setPpf(ppf * factor, anchorX); }
  function zoomFit() {
    ppf = minPpf();
    scrollX = 0;
    fitted = true;
    syncScroll();
    syncZoomSlider();
    invalidate();
  }
  function syncZoomSlider() {
    const lo = minPpf() * 0.5, hi = MAX_PPF;
    zoomEl.value = String(Math.round((Math.log(ppf / lo) / Math.log(hi / lo)) * 1000));
  }
  zoomEl.addEventListener('input', () => {
    const lo = minPpf() * 0.5, hi = MAX_PPF;
    setPpf(lo * Math.pow(hi / lo, Number(zoomEl.value) / 1000));
  });

  function contentWidth() { return HEADER + S.end * ppf + Math.max(200, W * 0.3); }
  function syncScroll() {
    inner.style.width = contentWidth() + 'px';
    const max = Math.max(0, contentWidth() - scroller.clientWidth);
    scrollX = U.clamp(scrollX, 0, max);
    if (Math.abs(scroller.scrollLeft - scrollX) > 0.5) scroller.scrollLeft = scrollX;
  }
  scroller.addEventListener('scroll', () => { scrollX = scroller.scrollLeft; invalidate(); });

  function ensureVisible(frame, mode = 'page') {
    const x = X(frame);
    const left = HEADER + 20, right = W - 30;
    if (x >= left && x <= right) return;
    if (mode === 'center') scrollX = frame * ppf - (W - HEADER) / 2;
    else if (x > right) scrollX = frame * ppf - (W - HEADER) * 0.15;
    else scrollX = frame * ppf - (W - HEADER) * 0.85;
    syncScroll();
    invalidate();
  }

  function resize() {
    dpr = window.devicePixelRatio || 1;
    W = wrap.clientWidth; H = wrap.clientHeight;
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    if (fitted) ppf = minPpf();
    syncScroll();
    syncZoomSlider();
    invalidate();
  }

  function invalidate() {
    if (dirty) return;
    dirty = true;
    requestAnimationFrame(draw);
  }

  // ---- snapping --------------------------------------------------------------
  function snapTargets(excludeId) {
    const t = [S.state.playhead];
    for (const L of drag && drag.layoutSnap ? drag.layoutSnap : S.layout) {
      if (L.id === excludeId) continue;
      t.push(L.start, L.end);
    }
    if (S.state.markIn != null) t.push(S.state.markIn);
    if (S.state.markOut != null) t.push(S.state.markOut + 1);
    for (const r of S.detectionRanges()) t.push(r.start, r.end);
    const moving = drag && drag.ids ? drag.ids : null;
    for (const a of S.state.aclips) if (!(moving && moving.has(a.id))) t.push(a.start, S.acEnd(a));
    for (const a of S.state.tclips) if (!(moving && moving.has(a.id))) t.push(a.start, S.acEnd(a));
    return t;
  }
  function snapFrame(f, { excludePlayhead = false, excludeId = null } = {}) {
    snapLine = null;
    const fr = Math.round(f);
    if (!S.state.snap) return fr;
    let best = null, bd = SNAP_PX;
    for (const t of snapTargets(excludeId)) {
      if (excludePlayhead && t === S.state.playhead) continue;
      const d = Math.abs((t - f) * ppf);
      if (d < bd) { bd = d; best = t; }
    }
    if (best != null) { snapLine = best; return best; }
    return fr;
  }

  // ---- hit testing -------------------------------------------------------------
  function rowAt(y) {
    updV();
    if (y < RULER) return 'ruler';
    if (y < TOP) return 'det';
    if (y < vY) return textLaneAt(y) ? 'text' : 'empty';
    if (y >= vY && y < vY + VH) return 'v';
    const ln = laneAt(y);
    if (ln && ln.kind === 'free') return 'free';
    if (ln && ln.kind !== 'new') return 'a';
    return 'empty';
  }
  function clipAtX(x) {
    const f = F(x);
    const i = S.indexAt(Math.floor(f));
    return i < 0 ? null : S.layout[i];
  }
  function edgeAt(x) {
    for (const L of S.layout) {
      const x0 = X(L.start), x1 = X(L.end);
      if (x1 < HEADER - EDGE || x0 > W + EDGE) continue;
      if (x1 - x0 < EDGE * 2.2) continue;
      if (!S.state.ripple && L.c.type === 'gap') continue;
      if (Math.abs(x - x0) <= EDGE && x >= HEADER) return { L, side: 'L' };
      if (Math.abs(x - x1) <= EDGE) return { L, side: 'R' };
    }
    return null;
  }
  function detAtX(x) {
    const f = F(x);
    return S.detectionRanges().find((r) => f >= r.start && f < r.end) || null;
  }

  // ---- pointer -----------------------------------------------------------------
  function local(e) { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }

  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const { x, y } = local(e);
    if (x < HEADER) {
      // mute / lock buttons in the track headers
      const tl = textLaneAt(y);
      if (tl) {
        if (x >= MUTE_X - 2 && x <= MUTE_X + MUTE_W + 2 && handlers.mute) handlers.mute('text', tl.k);
        else if (x >= LOCK_X - 2 && x <= LOCK_X + MUTE_W + 2 && handlers.lock) handlers.lock(tl.k);
        return;
      }
      const ln = lanes().find((l) => y >= l.y && y < l.y + AH);
      if (ln && x >= MUTE_X - 2 && x <= MUTE_X + MUTE_W + 2 && handlers.mute) handlers.mute(ln.kind, ln.k);
      else if (ln && ln.kind === 'free' && x >= LOCK_X - 2 && x <= LOCK_X + MUTE_W + 2 && handlers.lock) handlers.lock(ln.k);
      return;
    }
    canvas.setPointerCapture(e.pointerId);
    const row = rowAt(y);
    const sel = S.state.selection;
    if (row === 'text') {
      const ln = textLaneAt(y);
      const a = titleAt(ln.t.id, F(x));
      if (a) {
        const x0 = X(a.start), x1 = X(S.acEnd(a));
        if (!ln.locked && x1 - x0 > EDGE * 2.2 && (Math.abs(x - x0) <= EDGE || Math.abs(x - x1) <= EDGE)) {
          drag = { type: 'ttrim', side: Math.abs(x - x0) <= EDGE ? 'L' : 'R', id: a.id, orig: { ...a }, ids: new Set([a.id]) };
          S.liveBegin('Trim title');
          return;
        }
        let deferSingle = false;
        if (e.ctrlKey || e.metaKey || e.shiftKey) { if (sel.has(a.id) && !e.shiftKey) sel.delete(a.id); else sel.add(a.id); }
        else if (sel.has(a.id)) deferSingle = true;
        else { sel.clear(); sel.add(a.id); }
        drag = { type: 'tpress', id: a.id, x0: x, y0: y, deferSingle, locked: ln.locked };
        S.emit('selection');
        invalidate();
        return;
      }
    }
    if (row === 'v') {
      const hit = transitionAtXY(x, y);
      if (hit) {
        const id = hit.t.id;
        if (e.ctrlKey || e.metaKey || e.shiftKey) { if (sel.has(id)) sel.delete(id); else sel.add(id); }
        else { sel.clear(); sel.add(id); }
        S.emit('selection');
        if (hit.edge) {
          drag = { type: 'trlen', id, side: hit.edge, at: hit.t.at, twoSided: hit.t.twoSided, edge: hit.t.edge };
          S.liveBegin('Transition length');
        } else drag = { type: 'trpress', id };
        invalidate();
        return;
      }
    }
    if (row === 'free') {
      const ln = laneAt(y);
      const a = freeClipAt(ln.t.id, F(x));
      if (a) {
        if (!ln.locked) {
          const x0 = X(a.start), x1 = X(S.acEnd(a));
          const fh = fadeHandleAt(a, ln, x, y);
          if (fh) {
            drag = { type: 'afade', side: fh, id: a.id };
            S.liveBegin(fh === 'in' ? 'Audio fade in' : 'Audio fade out');
            return;
          }
          if (Math.abs(y - gainY(ln.y, a.gain != null ? a.gain : 1)) <= 4 && x1 - x0 > 12) {
            drag = { type: 'gain', ids: new Set([a.id]), laneY: ln.y };
            S.liveBegin('Clip volume');
            return;
          }
          if (x1 - x0 > EDGE * 2.2 && (Math.abs(x - x0) <= EDGE || Math.abs(x - x1) <= EDGE)) {
            drag = { type: 'atrim', side: Math.abs(x - x0) <= EDGE ? 'L' : 'R', id: a.id, orig: { ...a }, ids: new Set([a.id]) };
            S.liveBegin('Trim audio');
            return;
          }
        }
        let deferSingle = false;
        if (e.ctrlKey || e.metaKey || e.shiftKey) { if (sel.has(a.id) && !e.shiftKey) sel.delete(a.id); else sel.add(a.id); }
        else if (sel.has(a.id)) deferSingle = true;
        else { sel.clear(); sel.add(a.id); }
        drag = { type: 'apress', id: a.id, x0: x, y0: y, deferSingle, locked: ln.locked };
        S.emit('selection');
        invalidate();
        return;
      }
    }
    if (row === 'a') {
      // volume line of the linked camera audio
      const ln = laneAt(y);
      const L = clipAtX(x);
      if (ln && ln.kind === 'cam' && ln.k === 0 && L && L.c.type === 'clip' && !L.c.unlinked && X(L.end) - X(L.start) > 12
        && Math.abs(y - gainY(ln.y, L.c.gain != null ? L.c.gain : 1)) <= 4 && !edgeAt(x)) {
        drag = { type: 'gain', ids: new Set([L.c.id]), laneY: ln.y };
        S.liveBegin('Clip volume');
        return;
      }
    }
    if (row === 'ruler' || row === 'det') {
      if (row === 'det') {
        const r = detAtX(x);
        if (r && handlers.detClick) { handlers.detClick(r); return; }
      }
      drag = { type: 'scrub' };
      if (P.playing || P.reversing) P.stop();
      S.setPlayhead(snapFrame(F(x)));
      invalidate();
      return;
    }
    if (row === 'v' || row === 'a') {
      const edge = edgeAt(x);
      if (edge) {
        const c = edge.L.c;
        drag = { type: 'trim', side: edge.side, id: c.id, orig: { ...c }, start: edge.L.start, len: edge.L.len,
          layoutSnap: S.layout.map((L) => ({ id: L.c.id, start: L.start, end: L.end })) };
        if (!S.state.ripple) {
          const cl = S.state.clips, i = cl.indexOf(c), nb = cl[edge.side === 'R' ? i + 1 : i - 1];
          drag.free = { gid: nb && nb.type === 'gap' ? nb.id : U.uid(), base: nb && nb.type === 'gap' ? nb.len : 0, open: edge.side === 'R' && i === cl.length - 1 };
        }
        S.liveBegin(edge.side === 'L' ? 'Trim start' : 'Trim end', { id: c.id, side: edge.side, start: edge.L.start, len: edge.L.len });
        return;
      }
      const L = clipAtX(x);
      if (L) {
        const id = L.c.id;
        let deferSingle = false;
        if (e.ctrlKey || e.metaKey) { if (sel.has(id)) sel.delete(id); else sel.add(id); }
        else if (e.shiftKey && sel.size) {
          const idxs = S.layout.map((l, i) => (sel.has(l.c.id) ? i : -1)).filter((i) => i >= 0);
          const me = S.layout.indexOf(L);
          const a = Math.min(me, ...idxs), b = Math.max(me, ...idxs);
          for (let i = a; i <= b; i++) sel.add(S.layout[i].c.id);
        } else if (sel.has(id)) deferSingle = true;
        else { sel.clear(); sel.add(id); }
        drag = { type: 'press', id, x0: x, deferSingle };
        S.emit('selection');
        invalidate();
        return;
      }
    }
    // empty area: deselect and move playhead
    S.state.selection.clear();
    S.emit('selection');
    drag = { type: 'scrub' };
    if (P.playing || P.reversing) P.stop();
    S.setPlayhead(snapFrame(F(x)));
    invalidate();
  });

  canvas.addEventListener('pointermove', (e) => {
    const { x, y } = local(e);
    if (!drag) {
      const row = rowAt(y);
      let cur = 'default';
      if (x < HEADER) {
        const tl = textLaneAt(y);
        if (tl && x >= MUTE_X - 2 && x <= MUTE_X + MUTE_W + 2) { canvas.style.cursor = 'pointer'; U.tip.show(e.clientX, e.clientY, `${tl.muted ? 'Show' : 'Hide'} the titles on ${tl.label}`); return; }
        if (tl && x >= LOCK_X - 2 && x <= LOCK_X + MUTE_W + 2) { canvas.style.cursor = 'pointer'; U.tip.show(e.clientX, e.clientY, tl.locked ? `Unlock ${tl.label}: titles move along when you cut the video` : `Lock ${tl.label}: keep its titles in place when you cut the video`); return; }
        const ln = lanes().find((l) => y >= l.y && y < l.y + AH);
        const what = ln && (ln.kind === 'ext' ? 'the matched mic audio' : ln.kind === 'cam' ? 'the videos\' camera audio' : `audio track ${ln.label}`);
        if (ln && x >= MUTE_X - 2 && x <= MUTE_X + MUTE_W + 2) {
          canvas.style.cursor = 'pointer';
          U.tip.show(e.clientX, e.clientY, `${ln.muted ? 'Unmute' : 'Mute'} ${what}`);
          return;
        }
        if (ln && ln.kind === 'free' && x >= LOCK_X - 2 && x <= LOCK_X + MUTE_W + 2) {
          canvas.style.cursor = 'pointer';
          U.tip.show(e.clientX, e.clientY, ln.locked ? `Unlock ${ln.label}: it moves along when you cut the video` : `Lock ${ln.label}: keep it in place when you cut the video`);
          return;
        }
      }
      if (row === 'text') {
        const ln = textLaneAt(y);
        const a = titleAt(ln.t.id, F(x));
        let c2 = 'default';
        if (a && !ln.locked) {
          const x0 = X(a.start), x1 = X(S.acEnd(a));
          c2 = x1 - x0 > EDGE * 2.2 && (Math.abs(x - x0) <= EDGE || Math.abs(x - x1) <= EDGE) ? 'ew-resize' : 'grab';
          U.tip.show(e.clientX, e.clientY, `${String(a.text).split('\n')[0].slice(0, 40) || 'Title'} · ${U.tc(a.len, S.fpsV())} (double-click to edit)`);
        } else if (a) { c2 = 'not-allowed'; U.tip.show(e.clientX, e.clientY, `Track ${ln.label} is locked`); } else U.tip.hide();
        canvas.style.cursor = c2;
        return;
      }
      if (row === 'v') {
        const hit = transitionAtXY(x, y);
        if (hit) {
          canvas.style.cursor = hit.edge ? 'ew-resize' : 'pointer';
          const t = hit.t;
          U.tip.show(e.clientX, e.clientY, `${trName(t)} · ${U.tc(t.x + t.y, S.fpsV())}${t.short ? ` (wanted ${U.tc(t.want, S.fpsV())}: not enough extra frames in the clips)` : ''}${hit.edge ? ' · drag to change the length' : ''}`);
          return;
        }
      }
      if (row === 'free') {
        const ln = laneAt(y);
        const a = freeClipAt(ln.t.id, F(x));
        let c2 = 'default';
        if (a && !ln.locked) {
          const x0 = X(a.start), x1 = X(S.acEnd(a));
          const g = a.gain != null ? a.gain : 1;
          const fh = fadeHandleAt(a, ln, x, y);
          if (fh) { c2 = 'col-resize'; const v = S.acFades(a)[fh === 'in' ? 0 : 1]; U.tip.show(e.clientX, e.clientY, `Fade ${fh} ${(v / S.fpsV()).toFixed(2)} s (drag)`); }
          else if (Math.abs(y - gainY(ln.y, g)) <= 4 && x1 - x0 > 12) { c2 = 'ns-resize'; U.tip.show(e.clientX, e.clientY, `Volume ${dbText(g)} (drag up/down)`); }
          else if (x1 - x0 > EDGE * 2.2 && (Math.abs(x - x0) <= EDGE || Math.abs(x - x1) <= EDGE)) { c2 = 'ew-resize'; U.tip.hide(); }
          else { c2 = 'grab'; const m = S.mediaOf(a); U.tip.show(e.clientX, e.clientY, `${m ? m.name : 'Missing'} · ${U.tc(a.len, S.fpsV())}${g !== 1 ? ` · ${dbText(g)}` : ''}`); }
        } else if (a) { c2 = 'not-allowed'; U.tip.show(e.clientX, e.clientY, `Track ${ln.label} is locked`); } else U.tip.hide();
        canvas.style.cursor = c2;
        return;
      }
      if (row === 'a') {
        const ln = laneAt(y);
        const L = clipAtX(x);
        if (ln && ln.kind === 'cam' && ln.k === 0 && L && L.c.type === 'clip' && !L.c.unlinked && !edgeAt(x)
          && Math.abs(y - gainY(ln.y, L.c.gain != null ? L.c.gain : 1)) <= 4) {
          canvas.style.cursor = 'ns-resize';
          U.tip.show(e.clientX, e.clientY, `Volume ${dbText(L.c.gain != null ? L.c.gain : 1)} (drag up/down)`);
          return;
        }
      }
      if (x >= HEADER && (row === 'v' || row === 'a') && edgeAt(x)) cur = 'ew-resize';
      else if (row === 'ruler') cur = 'pointer';
      else if (row === 'det' && detAtX(x)) cur = 'pointer';
      canvas.style.cursor = cur;
      if (row === 'det') {
        const r = detAtX(x);
        if (r) U.tip.show(e.clientX, e.clientY, `Loading screen ${U.dur((r.end - r.start) / S.state.fps.value)}${r.checked ? '' : ' (unchecked)'}`);
        else U.tip.hide();
      } else U.tip.hide();
      return;
    }
    autoScroll(x);
    if (drag.type === 'scrub') {
      S.setPlayhead(snapFrame(F(x)));
      invalidate();
    } else if (drag.type === 'trim') {
      doTrim(x, e);
    } else if (drag.type === 'press') {
      if (Math.abs(x - drag.x0) > 5) {
        drag.type = 'move';
        const L0 = S.layout.find((L) => L.c.id === drag.id);
        drag.grab = L0 ? F(drag.x0) - L0.start : 0;
      }
    } else if (drag.type === 'gain') {
      const g = gainFromY(drag.laneY, y);
      S.setGain(drag.ids, g);
      S.liveUpdate();
      U.tip.show(e.clientX, e.clientY, `Volume ${dbText(g)}`);
      invalidate();
    } else if (drag.type === 'afade') {
      const a = S.aclip(drag.id);
      if (a) {
        const f = Math.round(F(x)), [fi, fo] = S.acFades(a);
        let v;
        if (drag.side === 'in') v = a.fadeIn = U.clamp(f - a.start, 0, a.len - fo);
        else v = a.fadeOut = U.clamp(S.acEnd(a) - f, 0, a.len - fi);
        S.liveUpdate();
        U.tip.show(e.clientX, e.clientY, `Fade ${drag.side} ${(v / S.fpsV()).toFixed(2)} s`);
        invalidate();
      }
    } else if (drag.type === 'atrim') {
      doAudioTrim(x, e);
    } else if (drag.type === 'apress' && !drag.locked && (Math.abs(x - drag.x0) > 5 || Math.abs(y - drag.y0) > 8)) {
      const ids = new Set([...S.state.selection].filter((id) => { const a = S.aclip(id); return a && !(S.track(a.track) || {}).locked; }));
      if (!ids.size) ids.add(drag.id);
      const trackIdx = (tid) => S.state.atracks.findIndex((t) => t.id === tid);
      drag = { type: 'amove', id: drag.id, x0: drag.x0, ids, orig: [...ids].map((id) => { const a = S.aclip(id); return { id, start: a.start, ti: trackIdx(a.track) }; }) };
      S.liveBegin('Move audio');
    }
    if (drag && drag.type === 'amove') doAudioMove(x, y, e);
    if (drag.type === 'ttrim') doTitleTrim(x, e);
    else if (drag.type === 'trlen') doTransitionLen(x, e);
    else if (drag.type === 'tpress' && !drag.locked && (Math.abs(x - drag.x0) > 5 || Math.abs(y - drag.y0) > 8)) {
      const ids = new Set([...S.state.selection].filter((id) => { const a = S.tclip(id); return a && !(S.track(a.track) || {}).locked; }));
      if (!ids.size) ids.add(drag.id);
      const trackIdx = (tid) => S.state.ttracks.findIndex((t) => t.id === tid);
      drag = { type: 'tmove', id: drag.id, x0: drag.x0, ids, orig: [...ids].map((id) => { const a = S.tclip(id); return { id, start: a.start, ti: trackIdx(a.track) }; }) };
      S.liveBegin('Move title');
    }
    if (drag && drag.type === 'tmove') doTitleMove(x, y, e);
    if (drag.type === 'move' && !S.state.ripple) {
      const f = Math.max(0, snapFrame(Math.round(F(x) - drag.grab)));
      drag.dropFrame = f;
      dropX = X(f);
      canvas.style.cursor = 'grabbing';
      U.tip.show(e.clientX, e.clientY, U.tc(f, S.fpsV()));
      invalidate();
    } else if (drag.type === 'move') {
      let best = 0, bd = Infinity;
      const n = S.layout.length;
      for (let i = 0; i <= n; i++) {
        const bx = X(i < n ? S.layout[i].start : S.total);
        const d = Math.abs(bx - x);
        if (d < bd) { bd = d; best = i; }
      }
      drag.dropIndex = best;
      dropX = X(best < n ? S.layout[best].start : S.total);
      canvas.style.cursor = 'grabbing';
      invalidate();
    }
  });

  function finishDrag() {
    if (!drag) return;
    const d = drag;
    drag = null;
    snapLine = null;
    dropX = null;
    U.tip.hide();
    stopAutoScroll();
    if (d.type === 'trim' || d.type === 'gain' || d.type === 'trlen' || d.type === 'afade') S.liveEnd(true);
    else if (d.type === 'atrim' || d.type === 'ttrim') { S.settleAudioClips(d.ids); S.liveEnd(true); }
    else if (d.type === 'tmove') {
      if (d.newTracks) for (const m of d.orig) {
        const a = S.tclip(m.id);
        const want = m.ti + d.dt;
        while (S.state.ttracks.length <= want) S.addTextTrack();
        if (a) a.track = S.state.ttracks[want].id;
      }
      S.settleAudioClips(d.ids);
      S.liveEnd(true);
    } else if (d.type === 'tpress' && d.deferSingle) {
      S.state.selection.clear();
      S.state.selection.add(d.id);
      S.emit('selection');
    }
    else if (d.type === 'amove') {
      // dropped below the last track: make the new track(s) it needs
      if (d.newTracks) for (const m of d.orig) {
        const a = S.aclip(m.id);
        const want = m.ti + d.dt;
        while (S.state.atracks.length <= want) S.addTrack();
        if (a) a.track = S.state.atracks[want].id;
      }
      S.settleAudioClips(d.ids);
      S.liveEnd(true);
    } else if (d.type === 'apress' && d.deferSingle) {
      S.state.selection.clear();
      S.state.selection.add(d.id);
      S.emit('selection');
    } else if (d.type === 'move' && d.dropFrame != null) {
      const ids = new Set(S.state.selection);
      if (!ids.size || !ids.has(d.id)) { ids.clear(); ids.add(d.id); }
      S.edit('Move clips', () => S.placeIds(ids, d.dropFrame, d.id));
    } else if (d.type === 'move' && d.dropIndex != null) {
      const ids = new Set(S.state.selection);
      if (!ids.size) ids.add(d.id);
      S.edit('Move clips', () => S.moveIds(ids, d.dropIndex));
    } else if (d.type === 'press' && d.deferSingle) {
      S.state.selection.clear();
      S.state.selection.add(d.id);
      S.emit('selection');
    }
    canvas.style.cursor = 'default';
    invalidate();
  }
  canvas.addEventListener('pointerup', finishDrag);
  canvas.addEventListener('pointercancel', () => {
    if (drag && ['trim', 'gain', 'atrim', 'amove', 'ttrim', 'tmove', 'trlen', 'afade'].includes(drag.type)) { S.liveEnd(false); drag = null; }
    finishDrag();
  });
  canvas.addEventListener('lostpointercapture', () => { if (drag) finishDrag(); });

  canvas.addEventListener('dblclick', (e) => {
    const { x, y } = local(e);
    if (x < HEADER || rowAt(y) === 'ruler') return;
    const row = rowAt(y);
    if (row === 'text') {
      const ln = textLaneAt(y);
      const a = titleAt(ln.t.id, F(x));
      if (a) { if (handlers.editTitle) handlers.editTitle(a); return; }
    }
    if (row === 'v') {
      const hit = transitionAtXY(x, y);
      if (hit) { if (handlers.editTransition) handlers.editTransition(hit.t); return; }
    }
    S.setPlayhead(Math.floor(F(x)));
  });

  canvas.addEventListener('pointerleave', () => { if (!drag) U.tip.hide(); });

  function doTrim(x, e) {
    const c = S.state.clips.find((k) => k.id === drag.id);
    if (!c) return;
    const o = drag.orig;
    const mf = snapFrame(F(x), { excludeId: drag.side === 'R' ? null : null });
    const fps = S.state.fps.value;
    let label = '';
    if (drag.side === 'L') {
      const delta = mf - drag.start;
      if (c.type !== 'clip') c.len = Math.max(1, o.len - delta);
      else {
        const r = S.ratio(c);
        c.in = U.clamp(o.in + Math.round(delta / r), 0, o.out - 1);
      }
      const d = c.type !== 'clip' ? o.len - c.len : c.in - o.in;
      label = `Start ${d >= 0 ? '+' : '−'}${Math.abs(d)}f`;
    } else {
      const delta = mf - (drag.start + drag.len);
      if (c.type !== 'clip') c.len = Math.max(1, o.len + delta);
      else {
        const s = S.src(c.src);
        const r = S.ratio(c);
        const max = s && s.frameCount ? s.frameCount : o.out;
        c.out = U.clamp(o.out + Math.round(delta / r), o.in + 1, max);
      }
      const d = c.type !== 'clip' ? c.len - o.len : c.out - o.out;
      label = `End ${d >= 0 ? '+' : '−'}${Math.abs(d)}f`;
    }
    if (drag.free) S.freeTrim(c.id, drag.side, drag.len, drag.free.gid, drag.free.base, drag.free.open);
    S.liveUpdate();
    const len = S.clipLen(c);
    U.tip.show(e.clientX, e.clientY, `${label}  ·  ${U.tc(len, fps)}`);
    invalidate();
  }

  function doTitleTrim(x, e) {
    const a = S.tclip(drag.id);
    if (!a) return;
    const o = drag.orig;
    const mf = snapFrame(F(x));
    if (drag.side === 'L') { const ns = U.clamp(mf, 0, S.acEnd(o) - 1); a.start = ns; a.len = S.acEnd(o) - ns; }
    else a.len = Math.max(1, mf - o.start);
    S.liveUpdate();
    U.tip.show(e.clientX, e.clientY, `${drag.side === 'L' ? 'Start' : 'End'} · ${U.tc(a.len, S.fpsV())}`);
    invalidate();
  }
  function doTransitionLen(x, e) {
    const f = Math.round(F(x));
    const d = drag;
    let want;
    if (d.twoSided) want = Math.max(2, 2 * Math.abs(f - d.at));
    else if (d.edge === 'in') want = Math.max(1, f - d.at);
    else want = Math.max(1, d.at - f);
    S.setTransition(d.id, { len: want });
    S.liveUpdate();
    const t = S.transitionById(d.id);
    const fps = S.fpsV();
    if (t) U.tip.show(e.clientX, e.clientY, `${trName(t)} · ${U.tc(t.x + t.y, fps)}${t.short ? ` (shortened from ${U.tc(want, fps)}: not enough extra frames)` : ''}`);
    invalidate();
  }
  function doTitleMove(x, y, e) {
    const df = F(x) - F(drag.x0);
    const lead = drag.orig.find((m) => m.id === drag.id) || drag.orig[0];
    const leadClip = S.tclip(lead.id);
    let ns = Math.round(lead.start + df);
    const sn = snapFrame(ns);
    if (snapLine != null) ns = sn;
    else if (leadClip) { const ne = snapFrame(ns + leadClip.len); if (snapLine != null) ns = ne - leadClip.len; }
    let delta = ns - lead.start;
    delta = Math.max(delta, -Math.min(...drag.orig.map((m) => m.start)));
    // vertical: between text tracks; above the top one makes a new track on release
    const tracks = S.state.ttracks;
    const ln = textLaneAt(y);
    let dt;
    drag.newTracks = false;
    if (ln) dt = tracks.findIndex((t) => t.id === ln.t.id) - lead.ti;
    else if (y < TOP) { dt = tracks.length - lead.ti; drag.newTracks = true; }
    else if (y >= vY) dt = -lead.ti;
    else dt = drag.dt || 0;
    dt = Math.max(dt, -Math.min(...drag.orig.map((m) => m.ti)));
    drag.dt = dt;
    for (const m of drag.orig) {
      const a = S.tclip(m.id);
      if (!a) continue;
      a.start = m.start + delta;
      const ti = m.ti + dt;
      if (ti < tracks.length) a.track = tracks[ti].id;
    }
    S.liveUpdate();
    U.tip.show(e.clientX, e.clientY, `${delta >= 0 ? '+' : '−'}${U.tc(Math.abs(delta), S.fpsV())}${drag.newTracks ? ' · new track' : ''}`);
    invalidate();
  }

  function doAudioTrim(x, e) {
    const a = S.aclip(drag.id);
    if (!a) return;
    const o = drag.orig;
    const fps = S.fpsV();
    const rate = o.rate || 1;
    const mf = snapFrame(F(x));
    if (drag.side === 'L') {
      const minStart = Math.ceil(o.start - (o.in / rate) * fps);
      const ns = U.clamp(mf, Math.max(0, minStart), S.acEnd(o) - 1);
      a.start = ns;
      a.in = o.in + ((ns - o.start) / fps) * rate;
      a.len = S.acEnd(o) - ns;
    } else {
      const max = S.acMaxLen({ ...o, len: 1 });
      a.len = U.clamp(mf - o.start, 1, max != null ? max : Infinity);
    }
    S.liveUpdate();
    U.tip.show(e.clientX, e.clientY, `${drag.side === 'L' ? 'Start' : 'End'} · ${U.tc(a.len, fps)}`);
    invalidate();
  }

  function doAudioMove(x, y, e) {
    const df = F(x) - F(drag.x0);
    const lead = drag.orig.find((m) => m.id === drag.id) || drag.orig[0];
    const leadClip = S.aclip(lead.id);
    // snap the grabbed clip's start (or end) to edit points
    let ns = Math.round(lead.start + df);
    const sn = snapFrame(ns);
    if (snapLine != null) ns = sn;
    else if (leadClip) { const ne = snapFrame(ns + leadClip.len); if (snapLine != null) ns = ne - leadClip.len; }
    let delta = ns - lead.start;
    delta = Math.max(delta, -Math.min(...drag.orig.map((m) => m.start)));
    // vertical: move between free tracks; below the last one creates new tracks on release
    const ln = laneAt(y);
    const tracks = S.state.atracks;
    let dt = 0;
    drag.newTracks = false;
    if (ln && ln.kind === 'free') dt = tracks.findIndex((t) => t.id === ln.t.id) - lead.ti;
    else if (ln && ln.kind === 'new') { dt = tracks.length - lead.ti; drag.newTracks = true; }
    else dt = drag.dt || 0;
    dt = Math.max(dt, -Math.min(...drag.orig.map((m) => m.ti)));
    drag.dt = dt;
    for (const m of drag.orig) {
      const a = S.aclip(m.id);
      if (!a) continue;
      a.start = m.start + delta;
      const ti = m.ti + dt;
      if (ti < tracks.length) a.track = tracks[ti].id;
    }
    S.liveUpdate();
    U.tip.show(e.clientX, e.clientY, `${delta >= 0 ? '+' : '−'}${U.tc(Math.abs(delta), S.fpsV())}${drag.newTracks ? ' · new track' : ''}`);
    invalidate();
  }

  // ---- drag from the Media panel -------------------------------------------------
  function dropTarget(e) {
    const { x, y } = local(e);
    const types = [...e.dataTransfer.types];
    const isVideo = types.includes('application/x-fs-video');
    const isImage = types.includes('application/x-fs-image');
    updV();
    const frame = Math.max(0, snapFrame(F(x)));
    // a picture above V1 is an overlay on a text track (or a new one at the top)
    if (isImage && y < vY) {
      const tl = textLaneAt(y);
      return tl ? { lane: 'text', trackId: tl.t.id, frame, y: tl.y, h: TLH } : { lane: 'tnew', trackId: null, frame, y: RULER, h: DET + GAP - 1 };
    }
    const ln = y >= vY + VH && !isImage ? laneAt(y) : null;
    if (ln && (ln.kind === 'free' || ln.kind === 'new')) return { lane: ln.kind, trackId: ln.kind === 'free' ? ln.t.id : null, frame, y: ln.y };
    if (!isVideo && !isImage) { const nz = newZoneY(); return { lane: 'new', trackId: null, frame, y: nz }; }
    if (!S.state.ripple) return { lane: 'v', frame, insertX: X(frame) };
    let best = 0, bd = Infinity;
    const n = S.layout.length;
    for (let i = 0; i <= n; i++) { const d = Math.abs(X(i < n ? S.layout[i].start : S.total) - x); if (d < bd) { bd = d; best = i; } }
    return { lane: 'v', index: best, insertX: X(best < n ? S.layout[best].start : S.total) };
  }
  canvas.addEventListener('dragover', (e) => {
    if (![...e.dataTransfer.types].includes('application/x-framestitch')) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
    dropHint = dropTarget(e);
    invalidate();
  });
  canvas.addEventListener('dragleave', () => { dropHint = null; snapLine = null; invalidate(); });
  canvas.addEventListener('drop', (e) => {
    if (![...e.dataTransfer.types].includes('application/x-framestitch')) return;
    e.preventDefault();
    e.stopPropagation();
    const where = dropTarget(e);
    dropHint = null; snapLine = null;
    invalidate();
    let what = null;
    try { what = JSON.parse(e.dataTransfer.getData('application/x-framestitch')); } catch (_) { return; }
    if (what && handlers.drop) handlers.drop(what, where);
  });

  let asTimer = null, asDir = 0;
  function autoScroll(x) {
    asDir = x > W - 30 ? 1 : x < HEADER + 10 && scrollX > 0 ? -1 : 0;
    if (asDir && !asTimer) {
      asTimer = setInterval(() => {
        if (!asDir) return;
        scrollX += asDir * 24;
        syncScroll();
        invalidate();
      }, 30);
    } else if (!asDir) stopAutoScroll();
  }
  function stopAutoScroll() { clearInterval(asTimer); asTimer = null; asDir = 0; }

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const { x } = local(e);
    if (e.ctrlKey || e.metaKey || e.altKey) {
      zoomBy(Math.pow(1.0018, -e.deltaY), Math.max(HEADER, x));
    } else {
      scrollX += (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY);
      syncScroll();
      invalidate();
    }
  }, { passive: false });

  // ---- drawing -------------------------------------------------------------------
  function rulerStep(fps) {
    const secs = [1 / fps, 2 / fps, 5 / fps, 10 / fps, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
    for (const s of secs) {
      const fr = Math.max(1, Math.round(s * fps));
      if (fr * ppf >= 90) return fr;
    }
    return Math.round(7200 * fps);
  }

  function roundRect(x, y, w, h, r) {
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function shade(hex, f) {
    const n = parseInt(hex.slice(1), 16);
    let r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
    r = Math.round(U.clamp(r * f, 0, 255)); g = Math.round(U.clamp(g * f, 0, 255)); b = Math.round(U.clamp(b * f, 0, 255));
    return `rgb(${r},${g},${b})`;
  }

  function draw() {
    dirty = false;
    updV();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#161618';
    ctx.fillRect(0, 0, W, H);
    const fps = S.state.fps ? S.state.fps.value : 30;
    const nA = audioTrackCount();

    // lanes
    ctx.fillStyle = '#1c1c1f';
    ctx.fillRect(HEADER, vY, W, VH);
    const LN = lanes();
    for (const ln of LN) ctx.fillRect(HEADER, ln.y, W, AH);
    const TL = textLanes();
    ctx.fillStyle = '#1c1a20';
    for (const ln of TL) ctx.fillRect(HEADER, ln.y, W, TLH);
    // drop zone for a new audio track
    const nz = newZoneY();
    ctx.strokeStyle = dropHint && dropHint.lane === 'new' ? '#e8a33d' : '#2a2a2f';
    ctx.setLineDash([5, 5]);
    ctx.strokeRect(HEADER + 0.5, nz + 0.5, W - HEADER - 1, AH - 1);
    ctx.setLineDash([]);
    ctx.fillStyle = '#4a4a52';
    ctx.font = '11px "Segoe UI", system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillText('Drop audio from the Media panel here to add a track', HEADER + 10, nz + AH / 2);
    const extLane = LN.find((l) => l.kind === 'ext');
    const fillGaps = !!extLane && !extLane.muted && S.camMuted(0);
    ctx.fillStyle = '#18181a';
    ctx.fillRect(HEADER, RULER, W, DET + GAP - 1);

    ctx.save();
    ctx.beginPath();
    ctx.rect(HEADER, 0, W - HEADER, H);
    ctx.clip();

    // in/out range on tracks
    const mr = S.markRange();
    if (mr) {
      ctx.fillStyle = 'rgba(232,163,61,0.07)';
      ctx.fillRect(X(mr.a), RULER, (mr.b - mr.a) * ppf, H);
    }

    const sel = S.state.selection;
    ctx.font = '12px "Segoe UI", system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    for (const L of S.layout) {
      const x0 = X(L.start), x1 = X(L.end);
      if (x1 < HEADER || x0 > W) continue;
      const w = Math.max(1, x1 - x0);
      const c = L.c;
      const isSel = sel.has(c.id);
      if (c.type === 'gap') {
        ctx.strokeStyle = isSel ? '#e8a33d' : '#3a3a40';
        ctx.setLineDash([4, 4]);
        roundRect(x0 + 1, vY + 1, w - 2, VH - 2, 4);
        ctx.stroke();
        ctx.setLineDash([]);
        if (w > 50) { ctx.fillStyle = '#5c5c64'; ctx.fillText('Gap', x0 + 8, vY + VH / 2); }
        continue;
      }
      if (c.type === 'still') { drawStill(L, x0, x1, w, isSel, fps); continue; }
      const s = S.src(c.src);
      const missing = !s || s.status === 'missing' || s.status === 'error';
      const base = missing ? '#7a2b2e' : (s.color || '#3d74b8');
      // video
      ctx.fillStyle = shade(base, isSel ? 1.15 : 0.78);
      roundRect(x0 + 0.5, vY, w - 1, VH, 4);
      ctx.fill();
      ctx.fillStyle = 'rgba(0,0,0,0.22)';
      ctx.fillRect(x0 + 0.5, vY + VH - 18, w - 1, 18);
      if (isSel) { ctx.strokeStyle = '#e8a33d'; ctx.lineWidth = 2; roundRect(x0 + 1.5, vY + 1, w - 3, VH - 2, 4); ctx.stroke(); ctx.lineWidth = 1; }
      // keyframe ticks
      if (s && s.keys && s.keys.length > 1) {
        const avg = (s.frameCount || 1) / s.keys.length;
        if (avg * ppf > 7) {
          ctx.fillStyle = 'rgba(255,255,255,0.35)';
          let i = U.bsGE(s.keys, c.in);
          for (; i < s.keys.length && s.keys[i] < c.out; i++) {
            const kx = X(L.start + S.offsetOfSrc(c, s.keys[i]));
            if (kx < x0 || kx > x1) continue;
            ctx.fillRect(Math.round(kx), vY + 2, 1, 6);
          }
        }
      }
      if (w > 30) {
        ctx.save();
        ctx.beginPath(); ctx.rect(x0 + 4, vY, w - 8, VH); ctx.clip();
        ctx.fillStyle = '#fff';
        ctx.font = '600 12px "Segoe UI", system-ui, sans-serif';
        ctx.fillText(s ? s.name : 'Missing', Math.max(x0, HEADER) + 6, vY + 16);
        ctx.font = '11px "Segoe UI", system-ui, sans-serif';
        ctx.fillStyle = 'rgba(255,255,255,0.7)';
        ctx.fillText(`${U.tc(L.len, fps)}${missing ? '  · missing file' : ''}`, Math.max(x0, HEADER) + 6, vY + VH - 9);
        ctx.restore();
      }
      // linked camera audio (empty once unlinked: it then lives on a free track)
      const gain = c.gain != null ? c.gain : 1;
      for (let k = 0; k < nA; k++) {
        const y = aY(k);
        const has = s && s.info && s.info.audio[k];
        if (c.unlinked) {
          ctx.strokeStyle = '#34343a';
          ctx.setLineDash([3, 4]);
          roundRect(x0 + 1, y + 1, w - 2, AH - 2, 4);
          ctx.stroke();
          ctx.setLineDash([]);
          if (k === 0 && w > 70) { ctx.fillStyle = '#55555d'; ctx.font = '11px "Segoe UI", system-ui, sans-serif'; ctx.fillText('unlinked', Math.max(x0, HEADER) + 8, y + AH / 2); }
          continue;
        }
        ctx.fillStyle = !has ? '#232327' : isSel ? '#2e6e48' : '#24553a';
        roundRect(x0 + 0.5, y, w - 1, AH, 4);
        ctx.fill();
        if (isSel) { ctx.strokeStyle = '#e8a33d'; ctx.lineWidth = 2; roundRect(x0 + 1.5, y + 1, w - 3, AH - 2, 4); ctx.stroke(); ctx.lineWidth = 1; }
        if (has && s.waveforms && s.waveforms[k] && s.waveforms[k].length) drawWave(L, s, s.waveforms[k], y, x0, x1, { gain });
        if (k === 0 && has && w > 12) drawGainLine(x0, x1, y, gain);
      }
      if (extLane && !c.unlinked) drawExtLane(L, s, extLane.y, x0, x1, isSel, fillGaps);
    }
    // transitions on V1
    for (const t of S.transitions) drawTransition(t, sel.has(t.id));
    // free audio tracks
    for (const ln of LN) if (ln.kind === 'free') drawFreeLane(ln, sel);
    // titles
    for (const ln of TL) drawTextLane(ln, sel);
    if (drag && drag.type === 'tmove' && drag.newTracks) {
      ctx.strokeStyle = '#e8a33d';
      ctx.setLineDash([5, 4]);
      ctx.strokeRect(HEADER + 0.5, RULER + 0.5, W - HEADER - 1, DET + GAP - 2);
      ctx.setLineDash([]);
    }
    // dim muted lanes
    for (const ln of LN) {
      if (!ln.muted) continue;
      ctx.fillStyle = 'rgba(22,22,24,0.62)';
      ctx.fillRect(HEADER, ln.y, W, AH);
    }
    for (const ln of TL) {
      if (!ln.muted) continue;
      ctx.fillStyle = 'rgba(22,22,24,0.62)';
      ctx.fillRect(HEADER, ln.y, W, TLH);
    }

    // detections
    const dets = S.detectionRanges();
    for (const r of dets) {
      const x0 = X(r.start), x1 = X(r.end);
      if (x1 < HEADER || x0 > W) continue;
      const on = r.checked;
      ctx.fillStyle = on ? '#e5484d' : '#6b3537';
      ctx.fillRect(x0, RULER + 2, Math.max(2, x1 - x0), DET - 3);
      if (on) {
        ctx.fillStyle = 'rgba(229,72,77,0.16)';
        ctx.fillRect(x0, vY, Math.max(1, x1 - x0), VH);
      }
      if (handlers.currentDet && handlers.currentDet() === r.key) {
        ctx.strokeStyle = '#fff';
        ctx.strokeRect(x0 + 0.5, RULER + 1.5, Math.max(2, x1 - x0) - 1, DET - 2);
      }
    }

    // drop indicator
    if (dropX != null) {
      ctx.fillStyle = '#fff';
      ctx.fillRect(Math.round(dropX) - 1, vY - 4, 3, H - vY);
    }
    // drag from the Media panel
    if (dropHint) {
      if (dropHint.lane === 'v') {
        ctx.fillStyle = '#e8a33d';
        ctx.fillRect(Math.round(dropHint.insertX) - 1, vY - 4, 3, VH + 8);
      } else if (dropHint.lane === 'text' || dropHint.lane === 'tnew') {
        ctx.fillStyle = 'rgba(232,163,61,0.25)';
        ctx.fillRect(X(dropHint.frame), dropHint.y, Math.max(40, 5 * S.fpsV() * ppf), dropHint.h);
        ctx.fillStyle = '#e8a33d';
        ctx.fillRect(Math.round(X(dropHint.frame)) - 1, dropHint.y, 2, dropHint.h);
      } else {
        ctx.fillStyle = 'rgba(232,163,61,0.25)';
        ctx.fillRect(X(dropHint.frame), dropHint.y, Math.max(40, 6 * S.fpsV() * ppf), AH);
        ctx.fillStyle = '#e8a33d';
        ctx.fillRect(Math.round(X(dropHint.frame)) - 1, dropHint.y, 2, AH);
      }
    }
    ctx.restore();

    // ruler
    ctx.fillStyle = '#202024';
    ctx.fillRect(0, 0, W, RULER);
    ctx.strokeStyle = '#333338';
    ctx.beginPath(); ctx.moveTo(0, RULER - 0.5); ctx.lineTo(W, RULER - 0.5); ctx.stroke();
    ctx.save();
    ctx.beginPath(); ctx.rect(HEADER, 0, W - HEADER, H); ctx.clip();
    if (mr) {
      ctx.fillStyle = 'rgba(232,163,61,0.35)';
      ctx.fillRect(X(mr.a), 0, (mr.b - mr.a) * ppf, RULER - 1);
    }
    const step = rulerStep(fps);
    const minor = step >= 5 ? step / 5 : 1;
    const fStart = Math.max(0, Math.floor(F(HEADER) / step) * step);
    const fEnd = F(W);
    const short = S.end < 3600 * fps;
    ctx.fillStyle = '#7c7c85';
    ctx.font = '10.5px "Cascadia Mono", Consolas, monospace';
    ctx.textBaseline = 'alphabetic';
    for (let f = fStart; f <= fEnd + step; f += step) {
      const x = Math.round(X(f)) + 0.5;
      ctx.fillRect(x - 0.5, RULER - 10, 1, 10);
      let t = U.tc(f, fps);
      if (short) t = t.slice(3);
      if (step >= Math.round(fps)) t = t.slice(0, -3);
      ctx.fillText(t, x + 4, 12);
      if (minor * ppf >= 6) for (let m = 1; m < step / minor; m++) ctx.fillRect(Math.round(X(f + m * minor)), RULER - 5, 1, 5);
    }
    if (mr) {
      ctx.fillStyle = '#e8a33d';
      const xa = X(mr.a), xb = X(mr.b);
      ctx.fillRect(xa, 0, 2, RULER); ctx.fillRect(xa, 0, 6, 2); ctx.fillRect(xa, RULER - 2, 6, 2);
      ctx.fillRect(xb - 2, 0, 2, RULER); ctx.fillRect(xb - 6, 0, 6, 2); ctx.fillRect(xb - 6, RULER - 2, 6, 2);
    } else {
      ctx.fillStyle = '#e8a33d';
      if (S.state.markIn != null) { const xa = X(S.state.markIn); ctx.fillRect(xa, 0, 2, RULER); ctx.fillRect(xa, 0, 6, 2); ctx.fillRect(xa, RULER - 2, 6, 2); }
      if (S.state.markOut != null) { const xb = X(S.state.markOut + 1); ctx.fillRect(xb - 2, 0, 2, RULER); ctx.fillRect(xb - 6, 0, 6, 2); ctx.fillRect(xb - 6, RULER - 2, 6, 2); }
    }

    // snap guide
    if (snapLine != null && drag) {
      ctx.strokeStyle = '#ffd84a';
      ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(Math.round(X(snapLine)) + 0.5, 0); ctx.lineTo(Math.round(X(snapLine)) + 0.5, H); ctx.stroke();
      ctx.setLineDash([]);
    }

    // playhead
    if (S.end > 0) {
      const px = Math.round(X(S.state.playhead)) + 0.5;
      const pw = Math.max(1, ppf);
      if (pw > 3) { ctx.fillStyle = 'rgba(229,72,77,0.18)'; ctx.fillRect(px - 0.5, RULER, pw, H); }
      ctx.strokeStyle = '#e5484d';
      ctx.beginPath(); ctx.moveTo(px, RULER - 4); ctx.lineTo(px, H); ctx.stroke();
      ctx.fillStyle = '#e5484d';
      ctx.beginPath(); ctx.moveTo(px - 6, 0); ctx.lineTo(px + 6, 0); ctx.lineTo(px + 6, RULER - 10); ctx.lineTo(px, RULER - 3); ctx.lineTo(px - 6, RULER - 10); ctx.closePath(); ctx.fill();
    }
    ctx.restore();

    // track headers
    ctx.fillStyle = '#1f1f22';
    ctx.fillRect(0, RULER, HEADER, H - RULER);
    ctx.fillStyle = '#202024';
    ctx.fillRect(0, 0, HEADER, RULER);
    ctx.strokeStyle = '#333338';
    ctx.beginPath(); ctx.moveTo(HEADER - 0.5, 0); ctx.lineTo(HEADER - 0.5, H); ctx.stroke();
    ctx.font = '600 12px "Segoe UI", system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#c7c7cf';
    ctx.fillText('V1', 14, vY + VH / 2);
    ctx.fillStyle = '#7c7c85';
    ctx.font = '10px "Segoe UI", system-ui, sans-serif';
    ctx.fillText('LOAD', 12, RULER + DET / 2 + 1);
    ctx.font = '600 12px "Segoe UI", system-ui, sans-serif';
    for (const ln of LN) {
      ctx.font = '600 12px "Segoe UI", system-ui, sans-serif';
      ctx.fillStyle = ln.muted ? '#6b6b73' : (ln.kind === 'ext' ? '#7fd6d6' : ln.kind === 'free' ? '#b9a8f0' : '#c7c7cf');
      ctx.fillText(ln.label, 10, ln.y + AH / 2);
      if (ln.kind === 'free') {
        const by = ln.y + (AH - MUTE_H) / 2;
        ctx.fillStyle = ln.locked ? '#e8a33d' : '#2a2a2f';
        roundRect(LOCK_X, by, MUTE_W, MUTE_H, 3);
        ctx.fill();
        ctx.strokeStyle = ln.locked ? '#e8a33d' : '#45454d';
        ctx.stroke();
        // padlock
        const cx = LOCK_X + MUTE_W / 2;
        ctx.strokeStyle = ln.locked ? '#1b1305' : '#9a9aa3';
        ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(cx, by + 7.5, 3, Math.PI, 0); ctx.stroke();
        ctx.fillStyle = ln.locked ? '#1b1305' : '#9a9aa3';
        ctx.fillRect(cx - 4.5, by + 7.5, 9, 6.5);
        ctx.lineWidth = 1;
      }
      const by = ln.y + (AH - MUTE_H) / 2;
      ctx.fillStyle = ln.muted ? '#e5484d' : '#2a2a2f';
      roundRect(MUTE_X, by, MUTE_W, MUTE_H, 3);
      ctx.fill();
      ctx.strokeStyle = ln.muted ? '#e5484d' : '#45454d';
      ctx.stroke();
      ctx.fillStyle = ln.muted ? '#fff' : '#9a9aa3';
      ctx.font = '700 11px "Segoe UI", system-ui, sans-serif';
      ctx.fillText('M', MUTE_X + 4.5, by + MUTE_H / 2 + 0.5);
    }
    for (const ln of TL) {
      ctx.font = '600 12px "Segoe UI", system-ui, sans-serif';
      ctx.fillStyle = ln.muted ? '#6b6b73' : '#e3a6d6';
      ctx.fillText(ln.label, 10, ln.y + TLH / 2);
      drawHeaderButtons(ln.y, TLH, ln.locked, ln.muted, true);
    }
    if (S.state.snap) {
      ctx.fillStyle = '#e8a33d';
      ctx.font = '10px "Segoe UI", system-ui, sans-serif';
      ctx.fillText('SNAP', 14, 13);
    }
  }

  // lock + hide buttons of a text track header
  function drawHeaderButtons(y, h, locked, hidden) {
    const by = y + (h - MUTE_H) / 2;
    ctx.fillStyle = locked ? '#e8a33d' : '#2a2a2f';
    roundRect(LOCK_X, by, MUTE_W, MUTE_H, 3);
    ctx.fill();
    ctx.strokeStyle = locked ? '#e8a33d' : '#45454d';
    ctx.stroke();
    const cx = LOCK_X + MUTE_W / 2;
    ctx.strokeStyle = locked ? '#1b1305' : '#9a9aa3';
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.arc(cx, by + 7.5, 3, Math.PI, 0); ctx.stroke();
    ctx.fillStyle = locked ? '#1b1305' : '#9a9aa3';
    ctx.fillRect(cx - 4.5, by + 7.5, 9, 6.5);
    // eye (hide)
    ctx.fillStyle = hidden ? '#e5484d' : '#2a2a2f';
    roundRect(MUTE_X, by, MUTE_W, MUTE_H, 3);
    ctx.fill();
    ctx.strokeStyle = hidden ? '#e5484d' : '#45454d';
    ctx.lineWidth = 1;
    ctx.stroke();
    const ex = MUTE_X + MUTE_W / 2, ey = by + MUTE_H / 2;
    ctx.strokeStyle = hidden ? '#fff' : '#9a9aa3';
    ctx.lineWidth = 1.3;
    ctx.beginPath(); ctx.ellipse(ex, ey, 6, 3.6, 0, 0, Math.PI * 2); ctx.stroke();
    ctx.beginPath(); ctx.arc(ex, ey, 1.6, 0, Math.PI * 2); ctx.fillStyle = ctx.strokeStyle; ctx.fill();
    if (hidden) { ctx.beginPath(); ctx.moveTo(ex - 6, ey + 5); ctx.lineTo(ex + 6, ey - 5); ctx.stroke(); }
    ctx.lineWidth = 1;
  }

  function drawTransition(t, isSel) {
    const r = trRect(t);
    if (r.x1 < HEADER || r.x0 > W) return;
    const w = r.x1 - r.x0, h = r.y1 - r.y0;
    ctx.fillStyle = isSel ? 'rgba(255,196,92,0.92)' : t.short ? 'rgba(220,120,60,0.85)' : 'rgba(225,225,235,0.78)';
    roundRect(r.x0, r.y0, w, h, 3);
    ctx.fill();
    ctx.strokeStyle = isSel ? '#fff' : 'rgba(0,0,0,0.45)';
    ctx.stroke();
    // icon: a diagonal for dissolves, a V for dips, a ring for zoom/blur
    ctx.strokeStyle = 'rgba(20,20,24,0.75)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    if (t.type === 'dissolve') { ctx.moveTo(r.x0 + 2, r.y1 - 2); ctx.lineTo(r.x1 - 2, r.y0 + 2); }
    else if (t.type === 'dipBlack' || t.type === 'dipWhite') {
      const mx = r.x0 + (t.x / Math.max(1, t.x + t.y)) * w;
      ctx.moveTo(r.x0 + 2, r.y0 + 2); ctx.lineTo(mx, r.y1 - 2); ctx.lineTo(r.x1 - 2, r.y0 + 2);
    } else { ctx.arc((r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2, Math.min(5, h / 2 - 2), 0, Math.PI * 2); }
    ctx.stroke();
    ctx.lineWidth = 1;
    if (w > 90) {
      ctx.save();
      ctx.beginPath(); ctx.rect(r.x0 + 3, r.y0, w - 6, h); ctx.clip();
      ctx.fillStyle = '#18181b';
      ctx.font = '600 10px "Segoe UI", system-ui, sans-serif';
      ctx.fillText(trName(t), r.x0 + 6, (r.y0 + r.y1) / 2 + 0.5);
      ctx.restore();
    }
  }

  // a picture on V1: thumbnails along the block, its name and length
  function drawStill(L, x0, x1, w, isSel, fps) {
    const c = L.c;
    const im = S.state.images.get(c.img);
    const e = im && typeof IM !== 'undefined' ? IM.get(im.path) : null;
    if (im && !e) IM.ensure(im.path);
    const missing = !im || im.status === 'missing' || im.status === 'error';
    ctx.fillStyle = shade(missing ? '#7a2b2e' : '#4f6b45', isSel ? 1.15 : 0.78);
    roundRect(x0 + 0.5, vY, w - 1, VH, 4);
    ctx.fill();
    if (e && e.thumb && w > 10) {
      ctx.save();
      ctx.beginPath(); ctx.rect(Math.max(x0 + 2, HEADER), vY + 22, Math.min(x1, W) - Math.max(x0 + 2, HEADER) - 2, VH - 42); ctx.clip();
      const th = VH - 44, tw = Math.max(8, th * (e.w / e.h));
      ctx.imageSmoothingQuality = 'high';
      const first = Math.max(x0 + 3, x0 + 3 + Math.floor((HEADER - x0) / (tw + 2)) * (tw + 2));
      for (let tx = first; tx < Math.min(x1, W); tx += tw + 2) ctx.drawImage(e.thumb, tx, vY + 23, tw, th);
      ctx.restore();
    }
    ctx.fillStyle = 'rgba(0,0,0,0.22)';
    ctx.fillRect(x0 + 0.5, vY + VH - 18, w - 1, 18);
    if (isSel) { ctx.strokeStyle = '#e8a33d'; ctx.lineWidth = 2; roundRect(x0 + 1.5, vY + 1, w - 3, VH - 2, 4); ctx.stroke(); ctx.lineWidth = 1; }
    if (w > 30) {
      ctx.save();
      ctx.beginPath(); ctx.rect(x0 + 4, vY, w - 8, VH); ctx.clip();
      ctx.fillStyle = '#fff';
      ctx.font = '600 12px "Segoe UI", system-ui, sans-serif';
      ctx.fillText(im ? im.name : 'Missing picture', Math.max(x0, HEADER) + 6, vY + 12);
      ctx.font = '11px "Segoe UI", system-ui, sans-serif';
      ctx.fillStyle = 'rgba(255,255,255,0.7)';
      ctx.fillText(`${U.tc(L.len, fps)}${missing ? '  · missing file' : ''}`, Math.max(x0, HEADER) + 6, vY + VH - 9);
      ctx.restore();
    }
  }

  function drawTextLane(ln, sel) {
    const fps = S.fpsV();
    for (const a of S.state.tclips) {
      if (a.track !== ln.t.id) continue;
      const x0 = X(a.start), x1 = X(S.acEnd(a));
      if (x1 < HEADER || x0 > W) continue;
      const w = Math.max(1, x1 - x0);
      const isSel = sel.has(a.id);
      const f = a.fontPath && typeof TT !== 'undefined' ? TT.fontEntry(a.fontPath) : null;
      const isImg = a.kind === 'image';
      const im = isImg ? S.state.images.get(a.img) : null;
      const bad = isImg ? !im || im.status === 'missing' || im.status === 'error' : f && (f.status === 'missing' || f.status === 'error');
      ctx.fillStyle = bad ? '#7a2b2e' : isImg ? (isSel ? '#5d7f52' : '#40593a') : isSel ? '#9a4f8c' : '#6e3a65';
      roundRect(x0 + 0.5, ln.y, w - 1, TLH, 4);
      ctx.fill();
      // fades: ramps at the ends
      const tm = FX.titleTiming(a, a.len, fps);
      ctx.fillStyle = 'rgba(0,0,0,0.28)';
      if (tm.fi) { const fx = x0 + tm.fi * ppf; ctx.beginPath(); ctx.moveTo(x0, ln.y); ctx.lineTo(fx, ln.y); ctx.lineTo(x0, ln.y + TLH); ctx.closePath(); ctx.fill(); }
      if (tm.fo) { const fx = x1 - tm.fo * ppf; ctx.beginPath(); ctx.moveTo(x1, ln.y); ctx.lineTo(fx, ln.y); ctx.lineTo(x1, ln.y + TLH); ctx.closePath(); ctx.fill(); }
      // animations: bars at the bottom
      ctx.fillStyle = 'rgba(255,214,102,0.7)';
      if (tm.ai) ctx.fillRect(x0 + 1, ln.y + TLH - 3, Math.max(2, tm.ai * ppf), 2);
      if (tm.ao) ctx.fillRect(x1 - 1 - Math.max(2, tm.ao * ppf), ln.y + TLH - 3, Math.max(2, tm.ao * ppf), 2);
      if (isSel) { ctx.strokeStyle = '#e8a33d'; ctx.lineWidth = 2; roundRect(x0 + 1.5, ln.y + 1, w - 3, TLH - 2, 4); ctx.stroke(); ctx.lineWidth = 1; }
      if (w > 24) {
        ctx.save();
        ctx.beginPath(); ctx.rect(x0 + 4, ln.y, w - 8, TLH); ctx.clip();
        ctx.fillStyle = 'rgba(255,255,255,0.92)';
        ctx.font = '600 11px "Segoe UI", system-ui, sans-serif';
        if (isImg) {
          const e = im && IM.get(im.path);
          let tx = Math.max(x0, HEADER) + 5;
          if (e && e.thumb) { const th = TLH - 8, tw = Math.min(th * 2.5, th * (e.w / e.h)); ctx.imageSmoothingQuality = 'high'; ctx.drawImage(e.thumb, tx, ln.y + 4, tw, th); tx += tw + 6; }
          ctx.fillText(`${im ? im.name : 'Missing picture'}${bad ? '  · missing file' : ''}`, tx, ln.y + TLH / 2);
        } else ctx.fillText(`T  ${String(a.text).split('\n')[0] || ' '}${bad ? '  · font missing' : ''}`, Math.max(x0, HEADER) + 6, ln.y + TLH / 2);
        ctx.restore();
      }
    }
    if (ln.locked) {
      ctx.fillStyle = 'rgba(232,163,61,0.06)';
      ctx.fillRect(HEADER, ln.y, W, TLH);
    }
  }

  // Timeline x of a source time t inside clip L
  function xOfSrcTime(L, s, t) {
    const c = L.c;
    const f = U.clamp(S.srcFrameAtTime(s, t), c.in, c.out);
    const fr = f < c.out ? (t - S.srcTime(s, f)) / Math.max(1e-6, S.frameDur(s, f)) : 0;
    return X(L.start + S.offsetOfSrc(c, f) + U.clamp(fr, 0, 1) * S.ratio(c));
  }

  function drawExtLane(L, s, y, x0, x1, isSel, fillGaps) {
    const cov = s && s.info ? S.syncCoverage(s) : null;
    let ca = x1, cb = x1;
    if (cov && cov.b > cov.a) {
      ca = U.clamp(xOfSrcTime(L, s, cov.a), x0, x1);
      cb = U.clamp(xOfSrcTime(L, s, cov.b), x0, x1);
    }
    // camera audio filling the parts the external recording doesn't cover
    if (fillGaps) {
      for (const [a, b] of [[x0, ca], [cb, x1]]) {
        if (b - a < 1) continue;
        ctx.save();
        roundRect(a + 0.5, y, b - a - 1, AH, 4);
        ctx.clip();
        ctx.fillStyle = '#20302a';
        ctx.fillRect(a, y, b - a, AH);
        ctx.strokeStyle = 'rgba(134,217,163,0.18)';
        ctx.beginPath();
        for (let hx = Math.floor(a / 8) * 8 - AH; hx < b; hx += 8) { ctx.moveTo(hx, y + AH); ctx.lineTo(hx + AH, y); }
        ctx.stroke();
        if (b - a > 70) { ctx.fillStyle = 'rgba(134,217,163,0.7)'; ctx.font = '11px "Segoe UI", system-ui, sans-serif'; ctx.fillText('camera audio', Math.max(a, HEADER) + 6, y + AH / 2); }
        ctx.restore();
      }
    }
    if (cb - ca < 1) return;
    ctx.fillStyle = isSel ? '#2a7373' : '#1f5757';
    roundRect(ca + 0.5, y, cb - ca - 1, AH, 4);
    ctx.fill();
    if (isSel) { ctx.strokeStyle = '#e8a33d'; ctx.lineWidth = 2; roundRect(ca + 1.5, y + 1, cb - ca - 3, AH - 2, 4); ctx.stroke(); ctx.lineWidth = 1; }
    const x = cov.ext;
    if (x.peaks && x.peaks.length) {
      drawWave(L, s, x.peaks, y, ca, cb, { pps: x.peaksPerSec || 100, map: (t) => t * cov.ratio + cov.offset, color: '#8ee3e3' });
    }
    if (cb - ca > 90) {
      ctx.save();
      ctx.beginPath(); ctx.rect(ca + 4, y, cb - ca - 8, AH); ctx.clip();
      ctx.fillStyle = 'rgba(255,255,255,0.75)';
      ctx.font = '11px "Segoe UI", system-ui, sans-serif';
      ctx.fillText(x.name, Math.max(ca, HEADER) + 6, y + 9);
      ctx.restore();
    }
  }

  function drawGainLine(x0, x1, y, g) {
    const gy = Math.round(gainY(y, g)) + 0.5;
    ctx.strokeStyle = g === 1 ? 'rgba(255,255,255,0.28)' : 'rgba(255,214,102,0.9)';
    ctx.beginPath(); ctx.moveTo(Math.max(x0, HEADER) + 2, gy); ctx.lineTo(x1 - 2, gy); ctx.stroke();
    if (g !== 1 && x1 - x0 > 60) {
      ctx.fillStyle = 'rgba(255,214,102,0.95)';
      ctx.font = '10px "Segoe UI", system-ui, sans-serif';
      ctx.fillText(dbText(g), Math.min(x1, W) - 50, gy - 6);
    }
  }

  const FREE_COLORS = { audio: ['#3d3366', '#4e4182', '#b9a8f0'], src: ['#24553a', '#2e6e48', '#86d9a3'], ext: ['#1f5757', '#2a7373', '#8ee3e3'] };
  function drawFreeLane(ln, sel) {
    const fps = S.fpsV();
    for (const a of S.state.aclips) {
      if (a.track !== ln.t.id) continue;
      const x0 = X(a.start), x1 = X(S.acEnd(a));
      if (x1 < HEADER || x0 > W) continue;
      const w = Math.max(1, x1 - x0);
      const isSel = sel.has(a.id);
      const m = S.mediaOf(a);
      const col = FREE_COLORS[a.kind] || FREE_COLORS.audio;
      ctx.fillStyle = !m || !m.ok ? '#5a2427' : isSel ? col[1] : col[0];
      roundRect(x0 + 0.5, ln.y, w - 1, AH, 4);
      ctx.fill();
      if (isSel) { ctx.strokeStyle = '#e8a33d'; ctx.lineWidth = 2; roundRect(x0 + 1.5, ln.y + 1, w - 3, AH - 2, 4); ctx.stroke(); ctx.lineWidth = 1; }
      const g = a.gain != null ? a.gain : 1;
      if (m && m.peaks && m.peaks.length) {
        const pps = m.pps || 100;
        const mid = ln.y + AH / 2, amp = AH / 2 - 3;
        ctx.fillStyle = col[2];
        const xs = Math.max(Math.floor(x0), HEADER), xe = Math.min(Math.ceil(x1), W);
        for (let x = xs; x < xe; x++) {
          const ta = S.acSrcTime(a, F(x)), tb = S.acSrcTime(a, F(x + 1));
          let p0 = Math.max(0, Math.floor(ta * pps)), p1 = Math.min(m.peaks.length, Math.max(p0 + 1, Math.ceil(tb * pps)));
          let v = 0;
          for (let p = p0; p < p1; p++) if (m.peaks[p] > v) v = m.peaks[p];
          if (!v) continue;
          const hgt = Math.min(amp, Math.max(0.5, Math.sqrt((v / 255) * Math.min(4, g)) * amp));
          ctx.fillRect(x, mid - hgt, 1, hgt * 2);
        }
      }
      if (w > 40) {
        ctx.save();
        ctx.beginPath(); ctx.rect(x0 + 4, ln.y, w - 8, AH); ctx.clip();
        ctx.fillStyle = 'rgba(255,255,255,0.85)';
        ctx.font = '11px "Segoe UI", system-ui, sans-serif';
        ctx.fillText(m ? m.name : 'Missing file', Math.max(x0, HEADER) + 6, ln.y + 9);
        ctx.restore();
      }
      if (w > 12) drawGainLine(x0, x1, ln.y, g);
      // fades: shaded corners with a ramp line, and the handles
      if (!a.lk && w >= 24) {
        const [fi, fo] = S.acFades(a), [hi, ho] = fadeHandleXs(a), yb = ln.y + AH;
        ctx.fillStyle = 'rgba(0,0,0,0.35)';
        ctx.strokeStyle = 'rgba(255,214,102,0.9)';
        if (fi) {
          const fx = X(a.start + fi);
          ctx.beginPath(); ctx.moveTo(x0, ln.y); ctx.lineTo(fx, ln.y); ctx.lineTo(x0, yb); ctx.closePath(); ctx.fill();
          ctx.beginPath(); ctx.moveTo(x0, yb); ctx.lineTo(fx, ln.y); ctx.stroke();
        }
        if (fo) {
          const fx = X(S.acEnd(a) - fo);
          ctx.beginPath(); ctx.moveTo(x1, ln.y); ctx.lineTo(fx, ln.y); ctx.lineTo(x1, yb); ctx.closePath(); ctx.fill();
          ctx.beginPath(); ctx.moveTo(fx, ln.y); ctx.lineTo(x1, yb); ctx.stroke();
        }
        ctx.fillStyle = '#fff';
        ctx.fillRect(Math.round(hi) - 3, ln.y + 1, 6, 6);
        ctx.fillRect(Math.round(ho) - 3, ln.y + 1, 6, 6);
      }
    }
    if (ln.locked) {
      ctx.fillStyle = 'rgba(232,163,61,0.06)';
      ctx.fillRect(HEADER, ln.y, W, AH);
    }
  }

  function drawWave(L, s, wf, y, x0, x1, opts = {}) {
    const c = L.c;
    const pps = opts.pps || s.peaksPerSec || 100;
    const map = opts.map || ((t) => t);
    const mid = y + AH / 2;
    const amp = AH / 2 - 3;
    const xs = Math.max(Math.floor(x0), HEADER), xe = Math.min(Math.ceil(x1), W);
    const r = S.ratio(c);
    ctx.fillStyle = opts.color || '#86d9a3';
    for (let x = xs; x < xe; x++) {
      const fa = F(x) - L.start, fb = F(x + 1) - L.start;
      const sa = c.in + Math.max(0, fa) / r, sb = c.in + Math.min(L.len, fb) / r;
      if (sb <= sa) continue;
      const ta = S.srcTime(s, Math.floor(sa)) + (sa % 1) * S.frameDur(s, Math.floor(sa));
      const tb = S.srcTime(s, Math.floor(sb)) + (sb % 1) * S.frameDur(s, Math.floor(sb));
      let p0 = Math.floor(map(ta) * pps), p1 = Math.max(p0 + 1, Math.ceil(map(tb) * pps));
      p0 = Math.max(0, p0); p1 = Math.min(wf.length, p1);
      let m = 0;
      for (let p = p0; p < p1; p++) if (wf[p] > m) m = wf[p];
      if (!m) continue;
      const hgt = Math.min(amp, Math.max(0.5, Math.sqrt((m / 255) * Math.min(4, opts.gain != null ? opts.gain : 1)) * amp));
      ctx.fillRect(x, mid - hgt, 1, hgt * 2);
    }
  }

  function init() {
    new ResizeObserver(resize).observe(wrap);
    resize();
    invalidate();
  }

  return {
    init, invalidate, zoomBy, zoomFit, ensureVisible, syncScroll, resize,
    on: (ev, fn) => { handlers[ev] = fn; },
    get ppf() { return ppf; },
    xOf: (f) => X(f), lanes: () => lanes(), textLanes: () => textLanes(), get header() { return HEADER; }, get vY() { updV(); return vY; }, get laneH() { return AH; },
    get textLaneH() { return TLH; }, trRect: (t) => trRect(t),
    get fitted() { return fitted; },
    setFitted(v) { fitted = v; },
  };
})();
