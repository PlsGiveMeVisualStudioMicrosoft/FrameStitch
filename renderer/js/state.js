'use strict';
/* global U */

// Timeline model.
// V1 is magnetic: clips play one after another, each with its camera audio linked.
//   Clip: { id, type:'clip', src, in, out, gain?, unlinked? }  (source frames, out exclusive)
//   Gap:  { id, type:'gap', len }                              (timeline frames of black/silence)
//   Still: { id, type:'still', img, len }                      (a picture shown full screen, silent)
// Free audio tracks hold audio clips placed anywhere (music, voice, unlinked audio):
//   Track: { id, locked, muted, role? }
//   AClip: { id, track, kind:'audio'|'src'|'ext', ref, stream, start, len, in, rate, gain, lk? }
//          lk = { id: video clip, vt, at, va, vb }: linked audio follows its video clip.
//          Audio time `at` lines up with video source time `vt`; va/vb limit which
//          part of the video it covers (null = follows the whole clip).
//          start/len in timeline frames, in = source seconds at `start`, rate = source
//          seconds per timeline second (clock drift of external recorders).
// Text tracks hold titles (TClip: { id, track, kind:'text', start, len, ...title props
// from FX.defaultTitle() }); T1 is drawn just above V1, later tracks above it.
// Transitions live on V1 clips: c.tin = { type, len } is the transition into
// clip c (from the clip before it, or a fade in when nothing is before it);
// c.tout is a fade out, used only when no clip follows.
// Ripple edits on V1 (deleting/trimming/moving time) are applied to unlocked tracks too.
/* global FX */
const S = (() => {
  const state = {
    sources: new Map(),
    clips: [],
    fps: null,               // project frame rate {num, den, value}
    width: 0, height: 0,
    playhead: 0,
    selection: new Set(),
    markIn: null, markOut: null,   // inclusive timeline frames
    snap: true,
    ripple: true,            // off: edits push nothing; holes stay as black gaps
    detections: [],          // { id, src, a, b, checked } (source frames)
    detectOpts: { pixTh: 0.10, picTh: 0.97, minDur: 1.0, pad: 0 },
    externals: new Map(),    // external audio recordings (phone mic…): id -> { id, path, name, info, peaks, previewUrl, status }
    mute: { cam: [], ext: false }, // muted audio lanes: camera tracks by index, external lane
    audios: new Map(),       // imported audio files: id -> { id, path, name, info, url, previewUrl, peaks, status }
    images: new Map(),       // pictures: id -> { id, path, name, w, h, svg, status, error }
    atracks: [],             // free audio tracks
    aclips: [],              // free audio clips
    ttracks: [],             // text tracks
    tclips: [],              // titles
    projectPath: null,
    dirty: false,
    exportSettings: null,
  };
  let layout = [];
  let total = 0;
  let trList = [];
  const undoStack = [];
  const redoStack = [];
  const listeners = {};

  function on(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); }
  function emit(ev, ...a) { for (const f of listeners[ev] || []) f(...a); }

  // ---- sources -----------------------------------------------------------
  const PALETTE = ['#3d74b8', '#7a5bb8', '#2f8f8f', '#b8593d', '#8a8f2f', '#b83d78', '#3d9c58', '#5f6fb8'];
  let colorIdx = 0;

  function addSource(s) {
    s.color = s.color || PALETTE[colorIdx++ % PALETTE.length];
    state.sources.set(s.id, s);
    emit('sources');
    return s;
  }
  function src(id) { return state.sources.get(id); }

  function srcFps(s) { return (s && s.fps) || state.fps || { value: 30, num: 30, den: 1 }; }

  function srcTime(s, i) {
    if (s.frames && s.frames.length) {
      const f = s.frames;
      if (i < f.length) return f[Math.max(0, i)];
      return f[f.length - 1] + s.lastDuration * (i - f.length + 1);
    }
    return (s.firstTime || 0) + i / srcFps(s).value;
  }
  function srcFrameAtTime(s, t) {
    if (s.frames && s.frames.length) return U.clamp(U.bsLE(s.frames, t + 1e-4), 0, s.frames.length - 1);
    return Math.max(0, Math.floor((t - (s.firstTime || 0)) * srcFps(s).value + 1e-4));
  }
  function frameDur(s, i) { return srcTime(s, i + 1) - srcTime(s, i); }

  // ---- layout -------------------------------------------------------------
  function ratio(c) {
    if (c.type !== 'clip' || !state.fps) return 1;
    const s = src(c.src);
    if (!s) return 1;
    const r = state.fps.value / srcFps(s).value;
    return Math.abs(r - 1) < 1e-3 ? 1 : r;
  }
  function clipLen(c) { return c.type !== 'clip' ? c.len : Math.max(1, Math.round((c.out - c.in) * ratio(c))); }
  // source frame shown at timeline offset `off` inside clip c
  function srcFrameAtOffset(c, off) { const r = ratio(c); return c.in + (r === 1 ? off : Math.floor(off / r)); }
  function offsetOfSrc(c, f) { const r = ratio(c); return r === 1 ? f - c.in : Math.round((f - c.in) * r); }
  function splitPoint(c, off) { const r = ratio(c); return c.in + (r === 1 ? off : Math.round(off / r)); }

  function relayout() {
    layout = [];
    let pos = 0;
    for (const c of state.clips) {
      const len = clipLen(c);
      layout.push({ c, start: pos, len, end: pos + len });
      pos += len;
    }
    total = pos;
    applyLinks();
    computeTransitions();
  }
  function indexAt(frame) {
    let lo = 0, hi = layout.length - 1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      const L = layout[m];
      if (frame < L.start) hi = m - 1;
      else if (frame >= L.end) lo = m + 1;
      else return m;
    }
    return -1;
  }
  function itemAt(frame) { const i = indexAt(frame); return i < 0 ? null : layout[i]; }
  function editPoints() { const p = [0]; for (const L of layout) p.push(L.end); return p; }
  function layoutOf(id) { return layout.find((L) => L.c.id === id) || null; }

  // ---- undo ----------------------------------------------------------------
  // Undo snapshots cover the timeline, which files are in the project and how
  // external recordings are matched. Removed files are kept aside so redo can
  // bring them back without reading/analyzing them again.
  const graveSrc = new Map();
  const graveExt = new Map();
  const graveAud = new Map();
  const graveImg = new Map();
  function snapshot() {
    // remember every file object seen, so a later undo can bring back removed ones
    for (const [id, o] of state.sources) graveSrc.set(id, o);
    for (const [id, o] of state.externals) graveExt.set(id, o);
    for (const [id, o] of state.audios) graveAud.set(id, o);
    for (const [id, o] of state.images) graveImg.set(id, o);
    return JSON.stringify({
      clips: state.clips, markIn: state.markIn, markOut: state.markOut, sel: [...state.selection],
      src: [...state.sources.keys()], ext: [...state.externals.keys()], aud: [...state.audios.keys()], img: [...state.images.keys()],
      sync: [...state.sources.values()].map((x) => [x.id, x.sync || null, !!x.noSync]),
      atracks: state.atracks, aclips: state.aclips, ttracks: state.ttracks, tclips: state.tclips,
    });
  }
  function reconcile(map, grave, ids) {
    const keep = new Map();
    for (const id of ids) {
      const obj = map.get(id) || grave.get(id);
      if (obj) keep.set(id, obj);
    }
    for (const [id, obj] of map) if (!keep.has(id)) grave.set(id, obj);
    map.clear();
    for (const [id, obj] of keep) map.set(id, obj);
  }
  function restore(json) {
    const j = JSON.parse(json);
    state.clips = j.clips;
    state.markIn = j.markIn;
    state.markOut = j.markOut;
    state.selection = new Set(j.sel || []);
    if (j.src) reconcile(state.sources, graveSrc, j.src);
    if (j.ext) reconcile(state.externals, graveExt, j.ext);
    if (j.aud) reconcile(state.audios, graveAud, j.aud);
    if (j.img) reconcile(state.images, graveImg, j.img);
    if (j.atracks) state.atracks = j.atracks;
    if (j.aclips) state.aclips = j.aclips;
    if (j.ttracks) state.ttracks = j.ttracks;
    if (j.tclips) state.tclips = j.tclips;
    if (j.sync) for (const [id, sy, no] of j.sync) { const x = state.sources.get(id); if (x) { x.sync = sy; x.noSync = no; } }
    sanitize();
    emit('sources');
  }
  function sanitize() {
    state.clips = state.clips.filter((c) => {
      if (c.type === 'gap') return c.len > 0;
      if (c.type === 'still') return c.len > 0 && state.images.has(c.img);
      const s = src(c.src);
      if (s && s.frames && s.estCount && c.out === s.estCount) c.out = s.frameCount; // made before analysis finished
      if (s && s.frameCount) { c.in = U.clamp(c.in, 0, s.frameCount - 1); c.out = U.clamp(c.out, c.in + 1, s.frameCount); }
      return c.out > c.in;
    });
    state.aclips = state.aclips.filter((a) => {
      if (!state.atracks.some((t) => t.id === a.track)) return false;
      const max = acMaxLen(a);
      if (max != null) a.len = Math.min(a.len, max);
      return a.len > 0 || !!a.lk;
    });
    state.tclips = state.tclips.filter((t) => state.ttracks.some((k) => k.id === t.track) && t.len > 0 && (t.kind !== 'image' || state.images.has(t.img)));
  }
  function afterChange(opts = {}) {
    relayout();
    if (!opts.clean) setDirty(true);
    const ids = new Set([...state.clips.map((c) => c.id), ...state.aclips.map((a) => a.id), ...state.tclips.map((t) => t.id), ...trList.map((t) => t.id)]);
    for (const id of [...state.selection]) if (!ids.has(id)) state.selection.delete(id);
    if (state.markIn != null && state.markIn >= total) state.markIn = null;
    if (state.markOut != null && state.markOut >= total) state.markOut = total > 0 ? total - 1 : null;
    emit('sources'); // edits can add/remove files (import, Remove, undo), so redraw the panels too
    emit('change');
    setPlayhead(state.playhead, { force: true });
  }
  function setDirty(d) { if (state.dirty !== d) { state.dirty = d; emit('dirty'); } else if (d) emit('dirty'); }

  function edit(label, fn) {
    const before = snapshot();
    const r = fn();
    if (r === false) return false;
    if (snapshot() === before) return false;
    undoStack.push({ label, snap: before });
    if (undoStack.length > 400) undoStack.shift();
    redoStack.length = 0;
    afterChange();
    return true;
  }
  // Record an undo step for changes made outside edit() (e.g. async imports).
  function pushUndo(label, before) {
    if (snapshot() === before) return false;
    undoStack.push({ label, snap: before });
    if (undoStack.length > 400) undoStack.shift();
    redoStack.length = 0;
    afterChange();
    return true;
  }

  let live = null;
  // info (optional): { id, side, start, len } of a V1 clip being edge-trimmed, so
  // the trim can ripple the free audio tracks when the drag ends
  function liveBegin(label, info) { live = { label, snap: snapshot(), info }; }
  function liveUpdate() { relayout(); emit('live'); }
  function liveEnd(commit = true) {
    if (!live) return;
    if (!commit) { restore(live.snap); live = null; afterChange({ clean: true }); return; }
    if (live.info) {
      const { id, side, start, len } = live.info;
      relayout();
      const L = layoutOf(id);
      const d = L ? L.len - len : 0;
      if (d && side === 'L') { if (d < 0) deleteTimeFree(start, start - d); else insertTimeFree(start, d); }
      if (d && side === 'R') { if (d < 0) deleteTimeFree(start + len + d, start + len); else insertTimeFree(start + len, d); }
    }
    if (snapshot() !== live.snap) {
      undoStack.push({ label: live.label, snap: live.snap });
      redoStack.length = 0;
      live = null;
      afterChange();
    } else { live = null; afterChange({ clean: true }); }
  }
  function undo() {
    const e = undoStack.pop();
    if (!e) return null;
    redoStack.push({ label: e.label, snap: snapshot() });
    restore(e.snap);
    afterChange();
    return e.label;
  }
  function redo() {
    const e = redoStack.pop();
    if (!e) return null;
    undoStack.push({ label: e.label, snap: snapshot() });
    restore(e.snap);
    afterChange();
    return e.label;
  }
  function clearHistory() { undoStack.length = 0; redoStack.length = 0; graveSrc.clear(); graveExt.clear(); graveAud.clear(); graveImg.clear(); }

  // ---- playhead / marks ---------------------------------------------------
  // End of the timeline: the video, or audio clips / titles that run on past it
  // (that stretch shows and exports as black)
  function endFrame() {
    let e = total;
    for (const a of state.aclips) e = Math.max(e, acEnd(a));
    for (const t of state.tclips) e = Math.max(e, t.start + t.len);
    return e;
  }
  function maxFrame() { return Math.max(0, endFrame() - 1); }
  function setPlayhead(f, opts = {}) {
    const v = U.clamp(Math.round(f), 0, maxFrame());
    const changed = v !== state.playhead;
    state.playhead = v;
    if (changed || opts.force) emit('playhead', opts);
  }
  function setMarks(a, b) { state.markIn = a; state.markOut = b; emit('change'); }
  function markRange() {
    if (state.markIn == null || state.markOut == null) return null;
    const a = Math.min(state.markIn, state.markOut), b = Math.max(state.markIn, state.markOut) + 1;
    return { a, b: Math.min(b, total) };
  }

  // ---- operations (call inside edit()) -----------------------------------
  function splitAt(frame) {
    const i = indexAt(frame);
    if (i < 0) return false;
    const L = layout[i];
    const off = frame - L.start;
    if (off <= 0) return false;
    const c = L.c;
    let left, right;
    if (c.type !== 'clip') {
      left = { ...c, id: U.uid(), len: off };
      right = { ...c, id: U.uid(), len: L.len - off };
    } else {
      const sp = splitPoint(c, off);
      if (sp <= c.in || sp >= c.out) return false;
      left = { ...c, id: U.uid(), out: sp };
      right = { ...c, id: U.uid(), in: sp };
      delete left.tout; delete right.tin;
    }
    state.clips.splice(i, 1, left, right);
    if (state.selection.delete(c.id)) { state.selection.add(left.id); state.selection.add(right.id); }
    // linked audio: one copy for each half (each follows its own half)
    for (const a of state.aclips.filter((x) => x.lk && x.lk.id === c.id)) {
      a.lk = { ...a.lk, id: left.id };
      const b = { ...a, id: U.uid('a'), lk: { ...a.lk, id: right.id } };
      state.aclips.push(b);
      if (state.selection.has(a.id)) state.selection.add(b.id);
    }
    relayout();
    return true;
  }

  // insert copies of clips before the playhead position (pasting)
  function makeClip(d) {
    if (d.type === 'still') return { id: U.uid(), type: 'still', img: d.img, len: d.len };
    return { id: U.uid(), type: 'clip', src: d.src, in: d.in, out: d.out, gain: d.gain != null ? d.gain : 1,
      ...(d.unlinked ? { unlinked: true } : {}), ...(d.rev ? { rev: { ...d.rev } } : {}) };
  }
  const descOk = (d) => (d.type === 'still' ? state.images.has(d.img) : !!src(d.src));
  // paste video clips at frame f: inserted (pushing the rest) with Ripple on,
  // placed over whatever is there with Ripple off
  function pasteClipsAt(f, descs) {
    if (state.ripple) return insertClipsAt(f, descs);
    const made = descs.filter(descOk).map(makeClip);
    if (made.length) overwriteAt(Math.max(0, Math.round(f)), made);
    return made;
  }
  function insertClipsAt(frame, descs) {
    splitAt(frame);
    let idx = layout.findIndex((L) => L.start >= frame);
    if (idx < 0) idx = state.clips.length;
    const at = idx < layout.length ? layout[idx].start : total;
    const made = descs.filter(descOk).map(makeClip);
    state.clips.splice(idx, 0, ...made);
    relayout();
    const len = made.reduce((x, c) => x + clipLen(c), 0);
    if (at < total - len) insertTimeFree(at, len);
    return made;
  }

  function mergeGaps() {
    const out = [];
    for (const c of state.clips) {
      const last = out[out.length - 1];
      if (c.type === 'gap' && last && last.type === 'gap') last.len += c.len;
      else out.push(c);
    }
    while (out.length && out[out.length - 1].type === 'gap') out.pop();
    while (out.length && out[0].type === 'gap' && out.every((c) => c.type === 'gap')) out.pop();
    state.clips = out;
    relayout();
  }

  function rippleDeleteIds(ids) {
    const first = layout.find((L) => ids.has(L.c.id));
    if (!first) return false;
    if (!state.ripple) { const r = liftIds(ids); state.playhead = first.start; return r; }
    const removed = layout.filter((L) => ids.has(L.c.id)).map((L) => [L.start, L.end]).reverse();
    for (const [a, b] of removed) deleteTimeFree(a, b);
    state.clips = state.clips.filter((c) => !ids.has(c.id));
    mergeGaps();
    state.playhead = first.start;
    return true;
  }

  // ---- ripple off: clips stay where they are, holes are black gaps ---------------------
  function gapItem(len) { return { id: U.uid(), type: 'gap', len }; }
  // put V1 items at frame f, overwriting whatever is there
  function overwriteAt(f, block) {
    const len = block.reduce((x, c) => x + clipLen(c), 0);
    if (f >= total) {
      if (f > total) state.clips.push(gapItem(f - total));
      state.clips.push(...block);
    } else {
      splitAt(f);
      splitAt(f + len);
      const before = layout.filter((L) => L.end <= f).map((L) => L.c);
      const after = layout.filter((L) => L.start >= f + len).map((L) => L.c);
      state.clips = [...before, ...block, ...after];
    }
    mergeGaps();
  }
  // move clips so `anchorId` starts at frame f (the others follow it, in order)
  function placeIds(ids, f, anchorId) {
    const block = state.clips.filter((c) => ids.has(c.id) && c.type !== 'gap');
    if (!block.length) return false;
    let off = 0;
    for (const c of block) { if (c.id === anchorId) break; off += clipLen(c); }
    if (!block.some((c) => c.id === anchorId)) off = 0;
    const keep = state.aclips.filter((a) => a.lk && block.some((c) => c.id === a.lk.id)); // linked audio moves along
    state.clips = state.clips.map((c) => (block.includes(c) ? gapItem(clipLen(c)) : c));
    relayout();
    overwriteAt(Math.max(0, Math.round(f - off)), block);
    for (const a of keep) if (!state.aclips.includes(a)) state.aclips.push(a);
    relayout();
    return true;
  }
  function placeSourceAt(srcId, f) {
    const s = src(srcId);
    if (!s) return false;
    const c = { id: U.uid(), type: 'clip', src: srcId, in: 0, out: s.frameCount };
    overwriteAt(Math.max(0, Math.round(f)), [c]);
    return c;
  }
  // a picture as a full-screen still on V1: at layout index idx (Ripple on,
  // pushing the rest) or over whatever is at frame f (Ripple off)
  function stillItem(imgId, len) { return { id: U.uid(), type: 'still', img: imgId, len: Math.max(1, Math.round(len)) }; }
  function insertStillAt(imgId, idx, len) {
    if (!state.images.has(imgId)) return false;
    const at = idx < layout.length ? layout[idx].start : total;
    const c = stillItem(imgId, len);
    state.clips.splice(Math.min(idx, state.clips.length), 0, c);
    relayout();
    if (at < total - c.len) insertTimeFree(at, c.len);
    return c;
  }
  function placeStillAt(imgId, f, len) {
    if (!state.images.has(imgId)) return false;
    const c = stillItem(imgId, len);
    overwriteAt(Math.max(0, Math.round(f)), [c]);
    return c;
  }
  // while trimming clip `id` with ripple off: the neighbouring gap (id `gid`, length
  // `base` when the trim started) absorbs the change so nothing else moves, and the
  // clip can't grow past it. `open`: nothing after the clip (end of the timeline).
  function freeTrim(id, side, origLen, gid, base, open) {
    state.clips = state.clips.filter((x) => x.id !== gid);
    const c = state.clips.find((x) => x.id === id);
    if (!c) { relayout(); return; }
    let d = clipLen(c) - origLen;
    if (!open && d > base && c.type === 'still') { c.len -= d - base; d = base; }
    if (!open && d > base) {
      const over = d - base, r = ratio(c);
      if (side === 'R') c.out = Math.max(c.in + 1, c.out - Math.ceil(over / r));
      else c.in = Math.min(c.out - 1, c.in + Math.ceil(over / r));
      d = clipLen(c) - origLen;
    }
    const g = base - d;
    const ci = state.clips.indexOf(c);
    if (!open && g > 0) state.clips.splice(side === 'R' ? ci + 1 : ci, 0, { id: gid, type: 'gap', len: g });
    relayout();
  }

  function liftIds(ids) {
    let any = false;
    state.clips = state.clips.map((c) => {
      if (!ids.has(c.id)) return c;
      any = true;
      return { id: U.uid(), type: 'gap', len: clipLen(c) };
    });
    mergeGaps();
    return any;
  }

  function deleteRange(a, b, leaveGap = false) {
    if (!state.ripple) leaveGap = true;
    a = U.clamp(a, 0, total); b = U.clamp(b, 0, total);
    if (b <= a) return false;
    splitAt(b);
    splitAt(a);
    const keep = [];
    let removed = 0;
    for (const L of layout) {
      if (L.start >= a && L.end <= b) { removed += L.len; continue; }
      keep.push(L.c);
    }
    if (!removed) return false;
    if (!leaveGap) deleteTimeFree(a, b);
    if (leaveGap) {
      const idx = layout.findIndex((L) => L.start >= a);
      const before = layout.slice(0, idx).map((L) => L.c);
      const after = layout.filter((L) => L.start >= b).map((L) => L.c);
      state.clips = [...before, { id: U.uid(), type: 'gap', len: removed }, ...after];
    } else {
      state.clips = keep;
    }
    mergeGaps();
    state.playhead = a;
    return true;
  }

  function moveIds(ids, toIndex) {
    const moving = state.clips.filter((c) => ids.has(c.id));
    if (!moving.length) return false;
    const oldL = layout.map((L) => ({ id: L.c.id, start: L.start, end: L.end }));
    const oldTotal = total;
    let before = 0;
    for (let i = 0; i < toIndex && i < state.clips.length; i++) if (!ids.has(state.clips[i].id)) before++;
    const rest = state.clips.filter((c) => !ids.has(c.id));
    rest.splice(before, 0, ...moving);
    state.clips = rest;
    relayout();
    remapFree(oldL, oldTotal);
    return true;
  }

  // Insert a source as a new V1 clip before layout index `idx` (ripples free tracks)
  function insertSourceAt(srcId, idx, inF, outF) {
    const s = src(srcId);
    if (!s) return false;
    const at = idx < layout.length ? layout[idx].start : total;
    const c = { id: U.uid(), type: 'clip', src: srcId, in: inF || 0, out: outF || s.frameCount };
    state.clips.splice(Math.min(idx, state.clips.length), 0, c);
    relayout();
    if (at < total - clipLen(c)) insertTimeFree(at, clipLen(c));
    return c;
  }

  function trimStartTo(frame) {
    const i = indexAt(frame);
    if (i < 0) return false;
    const L = layout[i];
    const off = frame - L.start;
    if (off <= 0) return false;
    if (L.c.type !== 'clip') L.c.len -= off;
    else L.c.in = splitPoint(L.c, off);
    if (!state.ripple) {
      const g = L.len - clipLen(L.c);
      if (g > 0) state.clips.splice(state.clips.indexOf(L.c), 0, gapItem(g));
      mergeGaps();
      state.playhead = frame;
      return true;
    }
    deleteTimeFree(L.start, frame);
    state.playhead = L.start;
    relayout();
    return true;
  }

  function trimEndTo(frame) {
    const i = indexAt(frame);
    if (i < 0) return false;
    const L = layout[i];
    const off = frame - L.start;
    if (off <= 0) return false;
    const end = L.end;
    if (L.c.type !== 'clip') L.c.len = off;
    else L.c.out = splitPoint(L.c, off);
    if (!state.ripple) {
      const g = L.len - clipLen(L.c);
      if (g > 0) state.clips.splice(state.clips.indexOf(L.c) + 1, 0, gapItem(g));
      mergeGaps();
      return true;
    }
    deleteTimeFree(frame, end);
    relayout();
    return true;
  }

  // ---- detections ---------------------------------------------------------
  function detectionRanges() {
    const out = [];
    if (!state.detections.length) return out;
    const bySrc = new Map();
    for (const d of state.detections) { if (!bySrc.has(d.src)) bySrc.set(d.src, []); bySrc.get(d.src).push(d); }
    for (const L of layout) {
      const c = L.c;
      if (c.type !== 'clip') continue;
      const ds = bySrc.get(c.src);
      if (!ds) continue;
      for (const d of ds) {
        const ia = Math.max(d.a, c.in), ib = Math.min(d.b, c.out);
        if (ib <= ia) continue;
        out.push({ det: d, key: `${d.id}:${c.id}`, start: L.start + offsetOfSrc(c, ia), end: L.start + offsetOfSrc(c, ib), clip: c });
      }
    }
    out.sort((x, y) => x.start - y.start);
    // pieces that touch on the timeline (e.g. after a partial cut) are one range
    const merged = [];
    for (const r of out) {
      const last = merged[merged.length - 1];
      if (last && r.start <= last.end) { last.end = Math.max(last.end, r.end); last.dets.push(r.det); last.key += `+${r.key}`; }
      else merged.push({ ...r, dets: [r.det] });
    }
    for (const m of merged) m.checked = m.dets.every((d) => d.checked);
    return merged;
  }

  // ---- external audio ------------------------------------------------------
  function camMuted(k = 0) { return !!state.mute.cam[k]; }
  function hasExternalLane() { return state.externals.size > 0; }
  // Where the synced external recording covers source s, in source seconds.
  function syncCoverage(s) {
    const sy = s && s.sync;
    const x = sy && state.externals.get(sy.ext);
    if (!x || !x.info) return null;
    const dur = x.info.duration;
    return { ext: x, a: Math.max(0, -sy.offset / sy.ratio), b: (dur - sy.offset) / sy.ratio, offset: sy.offset, ratio: sy.ratio };
  }

  // ---- free audio tracks ---------------------------------------------------
  function fpsV() { return state.fps ? state.fps.value : 30; }
  function track(id) { return state.atracks.find((t) => t.id === id) || state.ttracks.find((t) => t.id === id) || null; }
  function aclip(id) { return state.aclips.find((a) => a.id === id) || null; }
  function isAudioClip(id) { return state.aclips.some((a) => a.id === id); }
  function acEnd(a) { return a.start + a.len; }
  // audio clip fade lengths [in, out] in frames, limited to the clip
  function acFades(a) { const fi = U.clamp(a.fadeIn || 0, 0, a.len); return [fi, U.clamp(a.fadeOut || 0, 0, a.len - fi)]; }
  // the file behind an audio clip
  function mediaOf(a) {
    if (a.kind === 'audio') {
      const x = state.audios.get(a.ref);
      if (!x) return null;
      const st = x.info && x.info.audio[a.stream || 0];
      return { name: x.name, path: x.path, duration: x.info ? x.info.duration : null, streamIndex: st ? st.index : null,
        url: x.previewUrl || x.url, peaks: x.peaks, pps: x.peaksPerSec, ok: x.status === 'ready' };
    }
    if (a.kind === 'src') {
      const x = src(a.ref);
      if (!x) return null;
      const st = x.info && x.info.audio[a.stream || 0];
      return { name: x.name, path: x.path, duration: x.info ? x.info.duration : null, streamIndex: st ? st.index : null,
        url: x.url, peaks: x.waveforms && x.waveforms[a.stream || 0], pps: x.peaksPerSec, ok: x.status !== 'missing' && x.status !== 'error' };
    }
    const x = state.externals.get(a.ref);
    if (!x) return null;
    return { name: x.name, path: x.path, duration: x.info ? x.info.duration : null, streamIndex: x.info ? x.info.audio[0].index : null,
      url: x.previewUrl || x.url, peaks: x.peaks, pps: x.peaksPerSec, ok: x.status === 'ready' };
  }
  function acSrcTime(a, frame) { return a.in + ((frame - a.start) / fpsV()) * (a.rate || 1); }
  function acMaxLen(a) {
    const m = mediaOf(a);
    if (!m || !m.duration) return null;
    return Math.max(1, Math.floor(((m.duration - a.in) / (a.rate || 1)) * fpsV() + 1e-6));
  }
  function addTrack(props = {}) {
    const t = { id: U.uid('t'), locked: false, muted: false, ...props };
    state.atracks.push(t);
    return t;
  }
  function trackHasSpace(tid, a, b, except) {
    return !state.aclips.some((c) => c.track === tid && !(except && except.has(c.id)) && c.len > 0 && c.start < b && acEnd(c) > a);
  }
  function cleanupTracks() {
    while (state.atracks.length) {
      const t = state.atracks[state.atracks.length - 1];
      if (t.locked || t.muted || state.aclips.some((c) => c.track === t.id)) break;
      state.atracks.pop();
    }
    while (state.ttracks.length) {
      const t = state.ttracks[state.ttracks.length - 1];
      if (t.locked || t.muted || state.tclips.some((c) => c.track === t.id)) break;
      state.ttracks.pop();
    }
  }
  // part of clip a from `frame` on, as a new clip (a keeps the part before)
  const isTitle = (a) => a.kind === 'text' || a.kind === 'image';
  function cutClip(a, frame) {
    const right = isTitle(a)
      ? { ...a, id: U.uid('T'), start: frame, len: acEnd(a) - frame }
      : { ...a, id: U.uid('a'), start: frame, len: acEnd(a) - frame, in: acSrcTime(a, frame) };
    a.len = frame - a.start;
    if (!isTitle(a)) { a.fadeOut = 0; right.fadeIn = 0; } // audio: a hard cut, no fade there
    return right;
  }
  // user split of a title: the cut is a hard cut, no fade/animation there
  function cutTitle(a, frame) {
    const r = cutClip(a, frame);
    a.fadeOut = 0; a.animOut = 'none';
    r.fadeIn = 0; r.animIn = 'none';
    return r;
  }
  const listOf = (tid) => (state.ttracks.some((t) => t.id === tid) ? 'tclips' : 'aclips');
  // remove [x, y) from clips on one track without shifting anything
  function clearRange(tid, x, y, except) {
    const out = [];
    const key = listOf(tid);
    for (const c of state[key]) {
      if (c.track !== tid || c.lk || (except && except.has(c.id)) || acEnd(c) <= x || c.start >= y) { out.push(c); continue; }
      const e = acEnd(c);
      if (c.start < x) { const r = e > y ? cutClip(c, y) : null; c.len = x - c.start; out.push(c); if (r) out.push(r); continue; }
      if (e > y) { const r = cutClip(c, y); out.push(r); }
    }
    state[key] = out;
  }
  // clips that follow video edits (ripple, split-all): every unlocked one while
  // ripple is on; none while it's off (everything stays where it was put)
  function unlocked(c) { const t = track(c.track); return !!state.ripple && !!t && !t.locked && !c.lk; }
  // ripple: remove timeline time [x, y) from unlocked tracks
  function deleteTimeFree(x, y) {
    if (!(y > x)) return;
    const d = y - x;
    const out = [];
    for (const c of state.aclips) {
      if (!unlocked(c)) { out.push(c); continue; }
      const e = acEnd(c);
      if (e <= x) out.push(c);
      else if (c.start >= y) { c.start -= d; out.push(c); }
      else {
        const right = e > y ? cutClip(c, y) : null;
        if (c.start < x) { c.len = x - c.start; out.push(c); }
        if (right) { right.start = x; out.push(right); }
      }
    }
    state.aclips = out;
    // titles get shorter (they stay one clip)
    state.tclips = state.tclips.filter((c) => {
      if (!unlocked(c)) return true;
      const e = acEnd(c);
      if (e <= x) return true;
      if (c.start >= y) { c.start -= d; return true; }
      const ns = Math.min(c.start, x), ne = e > y ? e - d : x;
      c.start = ns; c.len = ne - ns;
      return c.len > 0;
    });
  }
  // ripple: insert `d` frames of time at p on unlocked tracks
  function insertTimeFree(p, d) {
    if (!(d > 0)) return;
    for (const key of ['aclips', 'tclips']) {
      const out = [];
      for (const c of state[key]) {
        if (!unlocked(c)) { out.push(c); continue; }
        if (c.start >= p) { c.start += d; out.push(c); continue; }
        if (acEnd(c) > p) { const r = cutClip(c, p); r.start += d; out.push(c, r); continue; }
        out.push(c);
      }
      state[key] = out;
    }
  }
  function sameTitle(a, b) {
    const strip = ({ id, start, len, ...rest }) => JSON.stringify(rest);
    return isTitle(a) && a.kind === b.kind && strip(a) === strip(b);
  }
  // ripple after V1 items were reordered: content under each item moves with it
  function remapFree(oldL, oldTotal) {
    const newStart = new Map(layout.map((L) => [L.c.id, L.start]));
    for (const key of ['aclips', 'tclips']) {
    const out = [];
    for (const c of state[key]) {
      if (!unlocked(c)) { out.push(c); continue; }
      const pieces = [];
      let cur = c;
      for (const L of oldL) {
        if (L.end <= cur.start || L.start >= acEnd(cur)) continue;
        if (L.end < acEnd(cur) && L.end > cur.start) { const r = cutClip(cur, L.end); pieces.push([cur, L]); cur = r; }
      }
      pieces.push([cur, oldL.find((L) => cur.start >= L.start && cur.start < L.end) || null]);
      const mapped = [];
      for (const [pc, L] of pieces) {
        if (!L) { pc.start += total - oldTotal; mapped.push(pc); continue; }
        const ns = newStart.get(L.id);
        if (ns == null) continue;
        pc.start += ns - L.start;
        mapped.push(pc);
      }
      // rejoin pieces that ended up next to each other again
      mapped.sort((p, q) => p.start - q.start);
      for (const m of mapped) {
        const last = out[out.length - 1];
        if (last && last.track === m.track && acEnd(last) === m.start && (isTitle(m) ? sameTitle(last, m)
          : last.ref === m.ref && last.kind === m.kind && Math.abs(acSrcTime(last, m.start) - m.in) < 1e-6)) last.len += m.len;
        else out.push(m);
      }
    }
    state[key] = out;
    }
  }
  // Ctrl+D: split free clips under `frame` on unlocked tracks, or only the
  // clips in `onlyIds` (a selection), whatever their track
  function splitFreeAt(frame, onlyIds) {
    let any = false;
    for (const key of ['aclips', 'tclips']) {
      const add = [];
      for (const c of state[key]) {
        if (c.lk || (onlyIds ? !onlyIds.has(c.id) : !unlocked(c))) continue;
        if (frame <= c.start || frame >= acEnd(c)) continue;
        const r = key === 'tclips' ? cutTitle(c, frame) : cutClip(c, frame);
        if (state.selection.has(c.id)) state.selection.add(r.id);
        add.push(r);
        any = true;
      }
      state[key].push(...add);
    }
    return any;
  }
  function addAudioClip(props) {
    const a = { id: U.uid('a'), kind: 'audio', stream: 0, in: 0, rate: 1, gain: 1, ...props };
    const max = acMaxLen(a);
    if (max != null) a.len = Math.min(a.len || max, max);
    if (!(a.len > 0)) return null;
    clearRange(a.track, a.start, acEnd(a));
    state.aclips.push(a);
    return a;
  }
  function deleteAudioClips(ids) {
    const n = state.aclips.length;
    state.aclips = state.aclips.filter((a) => !ids.has(a.id));
    cleanupTracks();
    return state.aclips.length !== n;
  }
  // after moving/trimming audio clips: they overwrite whatever they now cover
  function settleAudioClips(ids) {
    for (const id of ids) {
      const a = aclip(id) || tclip(id);
      if (a) clearRange(a.track, a.start, acEnd(a), ids);
    }
    cleanupTracks();
  }
  function setGain(ids, gain) {
    let any = false;
    for (const c of state.clips) if (ids.has(c.id) && c.type === 'clip') { c.gain = gain; any = true; }
    for (const a of state.aclips) if (ids.has(a.id)) { a.gain = gain; any = true; }
    return any;
  }
  // Unlink: the video clip's camera audio (and matched mic audio) become free
  // audio clips at the same position, editable on their own.
  function trackFor(role, x, y, props) {
    let t = state.atracks.find((tr) => tr.role === role && trackHasSpace(tr.id, x, y));
    if (!t) t = state.atracks.find((tr) => !tr.role && !tr.locked && trackHasSpace(tr.id, x, y) && !state.aclips.some((c) => c.track === tr.id));
    if (!t) t = addTrack({ role, ...props });
    else if (!t.role) Object.assign(t, { role, ...props });
    return t;
  }
  function unlinkIds(ids) {
    let any = false;
    for (const a of state.aclips) if (a.lk && (ids.has(a.lk.id) || ids.has(a.id))) { delete a.lk; any = true; }
    for (const L of layout) {
      const c = L.c;
      if (!ids.has(c.id) || c.type !== 'clip' || c.unlinked) continue;
      const s = src(c.src);
      if (!s || !s.info) continue;
      const gain = c.gain != null ? c.gain : 1;
      s.info.audio.forEach((stream, k) => {
        const t = trackFor(`cam${k}`, L.start, L.end, { muted: camMuted(k) });
        state.aclips.push({ id: U.uid('a'), track: t.id, kind: 'src', ref: s.id, stream: k, start: L.start, len: L.len, in: srcTime(s, c.in), rate: 1, gain });
      });
      const cov = syncCoverage(s);
      if (cov) {
        const t0 = srcTime(s, c.in), t1 = srcTime(s, c.out);
        const a = Math.max(t0, cov.a), b = Math.min(t1, cov.b);
        if (b - a > 0.01) {
          const st = L.start + Math.round((a - t0) * fpsV());
          const len = Math.min(L.end, L.start + Math.round((b - t0) * fpsV())) - st;
          const t = trackFor('mic', st, st + len, { muted: !!state.mute.ext });
          if (len > 0) state.aclips.push({ id: U.uid('a'), track: t.id, kind: 'ext', ref: cov.ext.id, stream: 0, start: st, len, in: a * cov.ratio + cov.offset, rate: cov.ratio, gain });
        }
      }
      c.unlinked = true;
      any = true;
    }
    return any;
  }
  // ---- linking audio clips to a video clip ------------------------------------
  function videoTimeAt(L, frame) { return srcTime(src(L.c.src), L.c.in) + (frame - L.start) / fpsV(); }
  function applyLinks() {
    if (!state.aclips.some((a) => a.lk)) return;
    const byId = new Map(layout.map((L) => [L.c.id, L]));
    const fps = fpsV();
    state.aclips = state.aclips.filter((a) => {
      if (!a.lk) return true;
      const L = byId.get(a.lk.id);
      if (!L || L.c.type !== 'clip') return false; // its video was deleted
      const s = src(L.c.src);
      if (!s) return true;
      const rate = a.rate || 1;
      const vt0 = srcTime(s, L.c.in), vt1 = srcTime(s, L.c.out);
      let t0 = Math.max(vt0, a.lk.va != null ? a.lk.va : -Infinity, a.lk.vt - a.lk.at / rate);
      let t1 = Math.min(vt1, a.lk.vb != null ? a.lk.vb : Infinity);
      const m = mediaOf(a);
      if (m && m.duration) t1 = Math.min(t1, a.lk.vt + (m.duration - a.lk.at) / rate);
      const st = L.start + Math.max(0, Math.round((t0 - vt0) * fps));
      const en = Math.min(L.end, L.start + Math.round((t1 - vt0) * fps));
      a.start = st;
      a.len = Math.max(0, en - st);
      a.in = a.lk.at + (t0 - a.lk.vt) * rate;
      return true;
    });
  }
  // link audio clips to the selected video clip(s); audio sticking out of the
  // video is split off and stays unlinked
  function linkClips(vidIds, audIds) {
    const Ls = layout.filter((L) => vidIds.has(L.c.id) && L.c.type === 'clip');
    if (!Ls.length) return false;
    let any = false;
    for (const a0 of state.aclips.filter((x) => audIds.has(x.id) && !x.lk)) {
      // split at the edges of the selected video clips it overlaps
      let pieces = [a0];
      for (const L of Ls) {
        const next = [];
        for (const pc of pieces) {
          let cur = pc;
          for (const edge of [L.start, L.end]) {
            if (edge > cur.start && edge < acEnd(cur)) { const r = cutClip(cur, edge); state.aclips.push(r); next.push(cur); cur = r; }
          }
          next.push(cur);
        }
        pieces = [...new Set(next)];
      }
      for (const pc of pieces) {
        let L = Ls.find((l) => pc.start >= l.start && acEnd(pc) <= l.end);
        if (!L && Ls.length === 1 && Ls[0].start < acEnd(pc) && Ls[0].end > pc.start) L = Ls[0];
        if (!L) continue;
        const full = Math.abs(pc.start - L.start) <= 1 && Math.abs(acEnd(pc) - L.end) <= 1;
        const vt = videoTimeAt(L, pc.start);
        pc.lk = { id: L.c.id, vt, at: pc.in, va: full ? null : vt, vb: full ? null : videoTimeAt(L, acEnd(pc)) };
        if (state.selection.has(a0.id)) state.selection.add(pc.id);
        any = true;
      }
    }
    relayout();
    return any;
  }
  // a clip together with everything linked to it
  function linkGroup(id) {
    const a = aclip(id);
    const vid = a ? (a.lk ? a.lk.id : null) : id;
    if (!vid) return [id];
    return [vid, ...state.aclips.filter((x) => x.lk && x.lk.id === vid).map((x) => x.id)];
  }
  function hasLinked(videoId) { return state.aclips.some((a) => a.lk && a.lk.id === videoId); }

  function freeEnd() { return state.aclips.reduce((m, a) => Math.max(m, acEnd(a)), 0); }

  // ---- titles ---------------------------------------------------------------
  function tclip(id) { return state.tclips.find((t) => t.id === id) || null; }
  function fclip(id) { return aclip(id) || tclip(id); }
  function addTextTrack(props = {}) {
    const t = { id: U.uid('k'), locked: false, muted: false, ...props };
    state.ttracks.push(t);
    return t;
  }
  function textTrackHasSpace(tid, a, b, except) {
    return !state.tclips.some((c) => c.track === tid && !(except && except.has(c.id)) && c.start < b && acEnd(c) > a);
  }
  // a text track with room for [a, b), made if needed
  function textTrackFor(a, b, prefer) {
    const order = prefer ? [track(prefer), ...state.ttracks] : state.ttracks;
    const t = order.find((k) => k && !k.locked && state.ttracks.includes(k) && textTrackHasSpace(k.id, a, b));
    return t || addTextTrack();
  }
  function addTitle(props) {
    const t = { ...FX.defaultTitle(), ...props, id: U.uid('T'), kind: props.kind === 'image' ? 'image' : 'text' };
    if (!t.track) t.track = textTrackFor(t.start, t.start + t.len).id;
    clearRange(t.track, t.start, acEnd(t));
    state.tclips.push(t);
    return t;
  }
  function deleteTitles(ids) {
    const n = state.tclips.length;
    state.tclips = state.tclips.filter((t) => !ids.has(t.id));
    cleanupTracks();
    return state.tclips.length !== n;
  }
  // titles visible at a frame, bottom track first
  function titlesAt(frame) {
    const out = [];
    state.ttracks.forEach((k, i) => {
      if (k.muted) return;
      for (const t of state.tclips) if (t.track === k.id && frame >= t.start && frame < acEnd(t)) out.push({ t, z: i });
    });
    return out;
  }

  // ---- transitions ----------------------------------------------------------
  // Effective transitions of the current layout (shortened to the frames the
  // clips have), left to right: { id, clip, edge, type, want, x, y, short,
  // at (cut frame), start, end, iA, iB (layout indexes, -1 = none), twoSided }
  function computeTransitions() {
    trList = [];
    if (typeof FX === 'undefined') return;
    const head = new Map();
    for (let i = 0; i < layout.length; i++) {
      const L = layout[i];
      const c = L.c;
      if (c.type !== 'clip' || (!c.tin && !c.tout)) continue;
      const prev = layout[i - 1], next = layout[i + 1];
      if (c.tin) {
        const twoSided = !!(prev && prev.c.type === 'clip');
        let A = null;
        if (twoSided) {
          const pc = prev.c, ps = src(pc.src);
          A = { len: prev.len - (head.get(pc.id) || 0), post: ps && ps.frameCount ? Math.max(0, Math.floor((ps.frameCount - pc.out) * ratio(pc))) : 0 };
        }
        const B = { len: L.len, pre: Math.floor(c.in * ratio(c)) };
        const sp = FX.trSpan(c.tin.type, c.tin.len, A, B);
        head.set(c.id, sp.y);
        trList.push({ id: `tr:${c.id}:in`, clip: c.id, edge: 'in', type: c.tin.type, want: c.tin.len, x: sp.x, y: sp.y, short: sp.short,
          at: L.start, start: L.start - sp.x, end: L.start + sp.y, iA: twoSided ? i - 1 : -1, iB: i, twoSided });
      }
      if (c.tout && (!next || next.c.type !== 'clip')) {
        const sp = FX.trSpan(c.tout.type, c.tout.len, { len: L.len - (head.get(c.id) || 0), post: 0 }, null);
        trList.push({ id: `tr:${c.id}:out`, clip: c.id, edge: 'out', type: c.tout.type, want: c.tout.len, x: sp.x, y: 0, short: sp.short,
          at: L.end, start: L.end - sp.x, end: L.end, iA: i, iB: -1, twoSided: false });
      }
    }
  }
  function transitionAt(frame) { return trList.find((t) => frame >= t.start && frame < t.end) || null; }
  function transitionById(id) { return trList.find((t) => t.id === id) || null; }
  // the edit point nearest `frame`: { clip, edge }
  function editNear(frame) {
    let best = null, bd = Infinity;
    for (let i = 0; i <= layout.length; i++) {
      const at = i < layout.length ? layout[i].start : total;
      const d = Math.abs(at - frame);
      if (d >= bd) continue;
      const R = layout[i], Lp = layout[i - 1];
      let cand = null;
      if (R && R.c.type === 'clip') cand = { clip: R.c.id, edge: 'in' };
      else if (Lp && Lp.c.type === 'clip') cand = { clip: Lp.c.id, edge: 'out' };
      if (cand) { best = cand; bd = d; }
    }
    return best;
  }
  function addTransition(frame, type, len) {
    const e = editNear(frame);
    if (!e) return null;
    const c = state.clips.find((k) => k.id === e.clip);
    c[e.edge === 'in' ? 'tin' : 'tout'] = { type, len };
    return `tr:${c.id}:${e.edge}`;
  }
  function setTransition(id, props) {
    const [, cid, edge] = id.split(':');
    const c = state.clips.find((k) => k.id === cid);
    const key = edge === 'in' ? 'tin' : 'tout';
    if (!c || !c[key]) return false;
    c[key] = { ...c[key], ...props };
    return true;
  }
  function removeTransitions(ids) {
    let any = false;
    for (const id of ids) {
      if (!String(id).startsWith('tr:')) continue;
      const [, cid, edge] = id.split(':');
      const c = state.clips.find((k) => k.id === cid);
      const key = edge === 'in' ? 'tin' : 'tout';
      if (c && c[key]) { delete c[key]; any = true; }
    }
    return any;
  }

  // ---- project ------------------------------------------------------------
  function toProject(extra = {}) {
    return {
      app: 'FrameStitch', version: 1, savedAt: new Date().toISOString(),
      fps: state.fps, width: state.width, height: state.height,
      sources: [...state.sources.values()].map((s) => ({ id: s.id, path: s.path, color: s.color, sync: s.sync || null })),
      externals: [...state.externals.values()].map((x) => ({ id: x.id, path: x.path })),
      audios: [...state.audios.values()].map((x) => ({ id: x.id, path: x.path })),
      images: [...state.images.values()].map((x) => ({ id: x.id, path: x.path })),
      atracks: state.atracks, aclips: state.aclips, ttracks: state.ttracks, tclips: state.tclips,
      mute: state.mute,
      clips: state.clips, markIn: state.markIn, markOut: state.markOut, playhead: state.playhead,
      snap: state.snap, ripple: state.ripple, detections: state.detections, detectOpts: state.detectOpts, exportSettings: state.exportSettings,
      ...extra,
    };
  }

  function reset() {
    state.sources.clear();
    state.clips = [];
    state.fps = null; state.width = 0; state.height = 0;
    state.playhead = 0; state.selection.clear();
    state.markIn = null; state.markOut = null;
    state.detections = [];
    state.externals.clear();
    state.audios.clear();
    state.images.clear();
    state.atracks = [];
    state.aclips = [];
    state.ttracks = [];
    state.tclips = [];
    state.mute = { cam: [], ext: false };
    state.projectPath = null;
    state.exportSettings = null;
    colorIdx = 0;
    clearHistory();
    relayout();
    setDirty(false);
    emit('sources');
    emit('change');
    emit('playhead', {});
  }

  return {
    state, on, emit, addSource, src, srcFps, srcTime, srcFrameAtTime, frameDur,
    ratio, clipLen, srcFrameAtOffset, offsetOfSrc, relayout, indexAt, itemAt, editPoints, layoutOf,
    get layout() { return layout; }, get total() { return total; }, get end() { return endFrame(); }, maxFrame,
    edit, pushUndo, takeSnapshot: snapshot, liveBegin, liveUpdate, liveEnd, undo, redo, clearHistory, canUndo: () => undoStack.length > 0, canRedo: () => redoStack.length > 0,
    afterChange, sanitize, setDirty, setPlayhead, setMarks, markRange,
    splitAt, rippleDeleteIds, liftIds, deleteRange, moveIds, placeIds, placeSourceAt, insertStillAt, placeStillAt, freeTrim, pasteClipsAt, trimStartTo, trimEndTo, mergeGaps, insertSourceAt,
    fpsV, track, aclip, isAudioClip, acEnd, acFades, mediaOf, acSrcTime, acMaxLen, addTrack, cleanupTracks, clearRange,
    deleteTimeFree, insertTimeFree, splitFreeAt, addAudioClip, deleteAudioClips, settleAudioClips, setGain, unlinkIds, freeEnd,
    linkClips, linkGroup, hasLinked, insertClipsAt, trackHasSpace, cutClip, videoTimeAt,
    detectionRanges, toProject, reset, camMuted, hasExternalLane, syncCoverage,
    tclip, fclip, addTextTrack, textTrackHasSpace, textTrackFor, addTitle, deleteTitles, titlesAt, cutTitle,
    get transitions() { return trList; }, transitionAt, transitionById, editNear, addTransition, setTransition, removeTransitions,
  };
})();
