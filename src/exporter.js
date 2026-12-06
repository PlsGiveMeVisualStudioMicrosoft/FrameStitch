'use strict';
// Export engine.
//  - smart:    copy whole GOPs untouched, re-encode only the frames between a cut
//              and the nearest keyframe (frame accurate, near lossless, fast)
//  - keyframe: copy only, cut points move outwards to keyframes (lossless)
//  - reencode: encode everything (frame accurate, any settings, can use GPU)
// Video parts are written as MPEG-TS for H.264/HEVC (in-band SPS/PPS) or NUT for
// AV1 (every part starts with its own sequence header), joined with the concat
// demuxer and muxed with audio assembled sample-exactly from the sources.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Transform } = require('stream');
const media = require('./media');
const { spliceTs } = require('./splice');
const FX = require('../renderer/js/fxcore');

const { run, frameTime, CancelledError } = media;

const SMART_CODECS = new Set(['h264', 'hevc', 'av1']);

// Streaming windowed-sinc resampler for interleaved float32 audio. Reads input
// `ratio` times faster than it writes output (ratio ~ 1 +- a few hundred ppm),
// which corrects clock drift between devices without any timing jitter.
const RS_TAPS = 16, RS_PHASES = 1024;
const RS_KERNEL = (() => {
  const k = new Float32Array((RS_PHASES + 1) * RS_TAPS);
  const half = RS_TAPS / 2;
  for (let ph = 0; ph <= RS_PHASES; ph++) {
    const frac = ph / RS_PHASES;
    let sum = 0;
    for (let t = 0; t < RS_TAPS; t++) {
      const x = t - (half - 1) - frac;           // distance from the output point
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      const w = 0.42 + 0.5 * Math.cos((Math.PI * x) / half) + 0.08 * Math.cos((2 * Math.PI * x) / half); // Blackman
      k[ph * RS_TAPS + t] = sinc * (Math.abs(x) < half ? w : 0);
      sum += k[ph * RS_TAPS + t];
    }
    for (let t = 0; t < RS_TAPS; t++) k[ph * RS_TAPS + t] /= sum;
  }
  return k;
})();

const STALL_MS = 5 * 60 * 1000;

class DriftResampler extends Transform {
  // pos0: fractional input index (from the first byte fed in) of the first output sample
  constructor(ratio, channels, pos0) {
    super();
    const half = RS_TAPS / 2;
    const pad = Math.max(0, (half - 1) - Math.floor(pos0)); // zeros before the start of the input
    this.r = ratio; this.ch = channels; this.pos = pos0;
    this.buf = new Float32Array(pad * channels); this.base = -pad; // buf frame 0 is input frame `base`
    this.rest = Buffer.alloc(0);
  }
  _transform(chunk, enc, cb) {
    const data = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    const frameBytes = 4 * this.ch;
    const usable = data.length - (data.length % frameBytes);
    this.rest = Buffer.from(data.subarray(usable));
    const add = new Float32Array(usable / 4);
    new Uint8Array(add.buffer).set(data.subarray(0, usable));
    const merged = new Float32Array(this.buf.length + add.length);
    merged.set(this.buf); merged.set(add, this.buf.length);
    this.buf = merged;
    const ch = this.ch, buf = this.buf, half = RS_TAPS / 2;
    const lastFrame = this.base + buf.length / ch; // exclusive
    const cap = Math.max(0, Math.ceil((lastFrame - half - this.pos) / this.r) + 2) * ch;
    const out = new Float32Array(cap);
    let o = 0;
    while (o + ch <= cap) {
      const ip = Math.floor(this.pos);
      const first = ip - (half - 1) - this.base;
      if (first + RS_TAPS > buf.length / ch) break;
      const ph = Math.round((this.pos - ip) * RS_PHASES) * RS_TAPS;
      for (let c = 0; c < ch; c++) {
        let v = 0;
        for (let t = 0, bi = first * ch + c; t < RS_TAPS; t++, bi += ch) v += buf[bi] * RS_KERNEL[ph + t];
        out[o++] = v;
      }
      this.pos += this.r;
    }
    const keepFrom = Math.max(0, Math.floor(this.pos) - (half - 1) - this.base);
    if (keepFrom > 0) { this.buf = buf.slice(keepFrom * ch); this.base += keepFrom; }
    if (o) this.push(Buffer.from(out.buffer, 0, o * 4));
    cb();
  }
}

function partFormat(codec) {
  // NUT parts would each pick their own time base, but the concat demuxer needs
  // one shared time base, so force MPEG-TS's 1/90000 on every AV1 part.
  return codec === 'av1' ? { codec, ext: 'nut', fmt: 'nut', muxArgs: ['-time_base:v', '1/90000'] }
    : { codec, ext: 'ts', fmt: 'mpegts', muxArgs: [] };
}

// True if the first video packet of `file` contains an AV1 sequence header OBU.
// Parts are joined, so each one must carry its own header for decoders.
async function av1HasSeqHeader(file, signal) {
  const { stdout } = await run('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-i', file, '-map', '0:v:0',
    '-c', 'copy', '-frames:v', '1', '-f', 'data', '-'], { signal });
  let p = 0;
  while (p < stdout.length) {
    const h = stdout[p];
    const type = (h >> 3) & 15;
    const ext = (h >> 2) & 1;
    const hasSize = (h >> 1) & 1;
    if (type === 1) return true;
    p += 1 + ext;
    if (!hasSize) return false;
    let size = 0, shift = 0, b;
    do { b = stdout[p++]; size += (b & 0x7f) * 2 ** shift; shift += 7; } while (b & 0x80 && p < stdout.length);
    p += size;
  }
  return false;
}

function fmt(t) { return Math.max(0, t).toFixed(6); }

// Passes through at most `max` bytes.
class Limiter extends Transform {
  constructor(max) { super(); this.max = max; this.got = 0; }
  _transform(chunk, enc, cb) {
    const room = this.max - this.got;
    if (room <= 0) return cb();
    const take = chunk.length > room ? chunk.subarray(0, room) : chunk;
    this.got += take.length;
    cb(null, take);
  }
}

// Multiplies interleaved float32 samples by a gain envelope. `regions` are
// { a, b, g(i) } in absolute output samples; `offset` is the output sample of
// the first sample passing through. Samples outside all regions pass untouched.
class Envelope extends Transform {
  constructor(regions, offset, channels) {
    super();
    this.regions = regions; this.pos = offset; this.ch = channels; this.rest = Buffer.alloc(0);
  }
  _transform(chunk, enc, cb) {
    const data = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    const fb = 4 * this.ch;
    const usable = data.length - (data.length % fb);
    this.rest = Buffer.from(data.subarray(usable));
    const n = usable / fb;
    const p0 = this.pos, p1 = p0 + n;
    this.pos = p1;
    const hit = this.regions.filter((r) => r.a < p1 && r.b > p0);
    if (!hit.length) { cb(null, data.subarray(0, usable)); return; }
    const out = Buffer.from(data.subarray(0, usable));
    const f = new Float32Array(out.buffer, out.byteOffset, usable / 4);
    for (const r of hit) {
      const a = Math.max(r.a, p0), b = Math.min(r.b, p1);
      for (let i = a; i < b; i++) {
        const g = r.g(i);
        if (g === 1) continue;
        const o = (i - p0) * this.ch;
        for (let c = 0; c < this.ch; c++) f[o + c] *= g;
      }
    }
    cb(null, out);
  }
}

function bsearchFirstGE(arr, v) { // first index i with arr[i] >= v, or arr.length
  let lo = 0, hi = arr.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] >= v) hi = m; else lo = m + 1; }
  return lo;
}

// Merge clips that continue each other in the same source (a split without a
// deletion must not cause any re-encoding).
function normalizeItems(items) {
  const out = [];
  for (const it of items) {
    if (it.type === 'gap') {
      // a gap with `still` ({ file, fmt }: a raw frame) shows that picture instead of black
      if (it.frames > 0) {
        const last = out[out.length - 1];
        const still = it.still && it.still.file ? { file: it.still.file, fmt: it.still.fmt } : null;
        if (last && last.type === 'gap' && (last.still ? last.still.file : null) === (still ? still.file : null)) last.frames += it.frames;
        else out.push({ type: 'gap', frames: it.frames, ...(still ? { still } : {}) });
      }
      continue;
    }
    if (!(it.b > it.a)) continue;
    const last = out[out.length - 1];
    const gain = it.gain != null ? it.gain : 1;
    const unlinked = !!it.unlinked;
    const tin = it.tin && it.tin.x + it.tin.y > 0 ? { ...it.tin } : null;
    const tout = it.tout && it.tout.x > 0 ? { ...it.tout } : null;
    if (last && last.type === 'clip' && last.src === it.src && last.b === it.a && last.gain === gain && last.unlinked === unlinked && !tin && !last.tout) { last.b = it.b; last.tout = tout; }
    else out.push({ type: 'clip', src: it.src, a: it.a, b: it.b, gain, unlinked, tin, tout });
  }
  // a transition into a clip that follows a gap (or starts the timeline) is one-sided
  out.forEach((it, i) => {
    if (it.type !== 'clip' || !it.tin) return;
    const prev = out[i - 1];
    if (!prev || prev.type !== 'clip') it.tin.two = false;
    if (!it.tin.two) it.tin.x = 0;
  });
  return out;
}

// Merge [a, b) ranges that overlap or touch
function mergeRanges(list) {
  const r = list.filter((x) => x[1] > x[0]).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const x of r) {
    const last = out[out.length - 1];
    if (last && x[0] <= last[1]) last[1] = Math.max(last[1], x[1]);
    else out.push([x[0], x[1]]);
  }
  return out;
}

function segDuration(an, a, b) { return frameTime(an, b) - frameTime(an, a); }

// Smart cut: the source the output matches (codec, pixel format): the first clip
// whose size and frame rate are the project's. Clips that differ from it are
// re-encoded whole, scaled and cropped to fill the frame; the rest is copied.
function smartRef(items, sources, s) {
  const ids = [...new Set(items.filter((i) => i.type === 'clip').map((i) => i.src))].filter((id) => sources[id]);
  const fits = (v) => (!s.width || (v.width === s.width && v.height === s.height)) && (!s.fps || Math.abs(v.fps.value - s.fps.value) <= 0.01);
  const id = ids.find((x) => fits(sources[x].info.video)) || ids[0];
  return id != null ? sources[id].info.video : null;
}
function needsConform(v, ref, s) {
  return v.codec !== ref.codec || normPixFmt(v.pixFmt) !== normPixFmt(ref.pixFmt)
    || v.width !== (s.width || ref.width) || v.height !== (s.height || ref.height)
    || Math.abs(v.fps.value - (s.fps || ref.fps).value) > 0.01;
}
// scale to fill W x H, cropping what sticks out
function fillFilters(W, H) { return [`scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos`, `crop=${W}:${H}`, 'setsar=1']; }

// Plan the video parts. Returns { parts, items } where items carry the
// effective source ranges (keyframe mode widens them), durations and output
// frame positions (o0, n).
//
// Effects (transitions on the clips, titles in `effects.titles` as output
// frame ranges { start, len }) are rendered by re-encoding: in smart mode the
// re-encoded stretch is widened to the nearest copy points (keyframes) around
// the effect, so everything else is still copied untouched. Neighbouring parts
// with effects are joined into one 'fx' part (a dissolve needs both clips).
// Lossless copy (keyframe mode) can't render effects and ignores them.
function plan(itemsIn, sources, settings, effects = {}) {
  const mode = settings.mode;
  const items = normalizeItems(itemsIn);
  const fps = settings.fps; // {num, den, value}
  const useFx = mode !== 'keyframe';
  const ref = mode === 'smart' ? smartRef(items, sources, settings) : null;
  // output frames of each item
  let o = 0;
  for (const it of items) {
    if (it.type === 'clip') {
      const S = sources[it.src];
      const an = S.analysis;
      const count = an.frames.length;
      it.a = Math.max(0, Math.min(count, it.a));
      it.b = Math.max(0, Math.min(count, it.b));
      if (mode === 'keyframe') {
        const starts = an.starts || an.keys;
        const ends = an.ends || Int32Array.from([...an.keys, count]);
        let i = bsearchFirstGE(starts, it.a + 1) - 1;
        if (i < 0) i = 0;
        let j = bsearchFirstGE(ends, it.b);
        if (j >= ends.length) j = ends.length - 1;
        it.kf = { i, j };
        it.a = starts.length ? starts[i] : 0;
        it.b = j >= 0 && j < ends.length ? ends[j] : count;
      }
      it.conform = !!ref && needsConform(S.info.video, ref, settings);
      const conv = (mode === 'reencode' || it.conform) && Math.abs(S.info.video.fps.value - fps.value) > 0.01;
      it.n = conv ? Math.max(1, Math.round(segDuration(an, it.a, it.b) * fps.value)) : it.b - it.a;
    } else it.n = it.frames;
    it.o0 = o;
    o += it.n;
  }
  const total = o;
  // effect ranges in output frames; dissolves are limited to the frames the clips have
  const fxRanges = [];
  if (useFx) {
    items.forEach((it, i) => {
      if (it.type !== 'clip') return;
      if (it.tin) {
        const prev = items[i - 1];
        const tr = it.tin;
        if (tr.two && FX.TR[tr.type] && FX.TR[tr.type].handles) {
          const pc = sources[prev.src].analysis.frames.length;
          tr.x = Math.min(tr.x, it.a, prev.n);
          tr.y = Math.min(tr.y, pc - prev.b, it.n);
          if (tr.x + tr.y < 2) { tr.x = 0; tr.y = 0; }
        } else {
          tr.x = Math.min(tr.x, prev && prev.type === 'clip' ? prev.n : 0);
          tr.y = Math.min(tr.y, it.n);
        }
        if (tr.x + tr.y > 0) fxRanges.push([it.o0 - tr.x, it.o0 + tr.y]);
        else it.tin = null;
      }
      if (it.tout) {
        it.tout.x = Math.min(it.tout.x, it.n);
        fxRanges.push([it.o0 + it.n - it.tout.x, it.o0 + it.n]);
      }
    });
    for (const t of effects.titles || []) fxRanges.push([Math.max(0, t.start), Math.min(total, t.start + t.len)]);
  } else items.forEach((it) => { it.tin = null; it.tout = null; });
  const R = mergeRanges(fxRanges);
  const touches = (a, b) => R.some((r) => a < r[1] && r[0] < b);

  const parts = [];
  items.forEach((it, idx) => {
    if (it.type === 'gap') {
      it.dur = it.frames / fps.value;
      // split at effect edges so only the frames under a title take the effects path
      const e = it.o0 + it.n, cuts = [it.o0, e];
      for (const r of R) for (const x of r) if (x > it.o0 && x < e) cuts.push(x);
      cuts.sort((a, b) => a - b);
      for (let k = 0; k + 1 < cuts.length; k++) {
        const a = cuts[k], b = cuts[k + 1];
        if (b > a) parts.push({ kind: 'gap', frames: b - a, dur: (b - a) / fps.value, o0: a, o1: b, item: idx, ...(it.still ? { still: it.still } : {}) });
      }
      return;
    }
    const S = sources[it.src];
    const an = S.analysis;
    const count = an.frames.length;
    const keys = an.keys;
    const O = (f) => it.o0 + (f - it.a); // output frame of source frame f (smart / keyframe)
    // effect ranges inside this clip, as output frames
    const forced = R.map((r) => [Math.max(r[0], it.o0), Math.min(r[1], it.o0 + it.n)]).filter((r) => r[1] > r[0]);
    if (mode === 'reencode' || it.conform) {
      // split exactly at the effect edges (smart cut: a clip that doesn't match is re-encoded whole)
      const cuts = [...new Set([it.o0, ...forced.flat(), it.o0 + it.n])].sort((x, y) => x - y);
      const srcAt = (of) => it.a + Math.round(((of - it.o0) * (it.b - it.a)) / it.n);
      for (let k = 0; k + 1 < cuts.length; k++) {
        if (cuts[k + 1] <= cuts[k]) continue;
        parts.push({ kind: 'encode', src: it.src, a: srcAt(cuts[k]), b: srcAt(cuts[k + 1]), o0: cuts[k], o1: cuts[k + 1], n: cuts[k + 1] - cuts[k], item: idx, conform: it.conform || undefined });
      }
    } else {
      // Where a copied stretch may start (keyframes; open-GOP leading frames are
      // dropped while copying) and end (closed points in decode order).
      const starts = an.starts || keys, startDec = an.startDec || null;
      const ends = an.ends || Int32Array.from([...keys, count]), endDec = an.endDec || null;
      const endAt = (j) => (j >= 0 && j < ends.length ? ends[j] : undefined);
      const decRange = (iA, iB) => (startDec && endDec ? { dec: startDec[iA], decEnd: endDec[iB] } : {});
      if (mode === 'keyframe') {
        parts.push({ kind: 'copy', src: it.src, a: it.a, b: it.b, o0: it.o0, o1: it.o0 + it.n, item: idx, ...decRange(it.kf.i, it.kf.j) });
      } else { // smart
        const smartOk = SMART_CODECS.has(S.info.video.codec);
        // the file must not begin with an open-GOP keyframe: encode up to the next one
        const isFirst = it === items.find((x) => x.type === 'clip');
        const iA = bsearchFirstGE(starts, isFirst && it.a > 0 ? it.a + 1 : it.a);
        const kA = iA < starts.length ? starts[iA] : undefined;
        const iB = it.b === count ? ends.length - 1 : bsearchFirstGE(ends, it.b + 1) - 1;
        const kB = it.b === count ? count : endAt(iB);
        const enc = (a, b) => ({ kind: 'encode', src: it.src, a, b, o0: O(a), o1: O(b), item: idx, smart: true });
        if (!smartOk || kA === undefined || kB === undefined || kA >= kB) {
          parts.push(enc(it.a, it.b));
        } else {
          // re-encode: the frames before the first / after the last copy point,
          // and every effect widened to the copy points around it
          const er = [];
          if (it.a < kA) er.push([it.a, kA]);
          if (kB < it.b) er.push([kB, it.b]);
          for (const [e0, e1] of forced) {
            const s0 = it.a + (e0 - it.o0), s1 = it.a + (e1 - it.o0);
            const j = bsearchFirstGE(ends, s0 + 1) - 1;   // last end <= s0
            const x0 = j >= 0 ? Math.max(it.a, ends[j]) : it.a;
            const i = bsearchFirstGE(starts, s1);         // first start >= s1
            const x1 = i < starts.length ? Math.min(it.b, starts[i]) : it.b;
            er.push([x0, x1 > s1 ? x1 : Math.min(it.b, Math.max(x1, s1))]);
          }
          const merged = mergeRanges(er);
          let cur = it.a;
          const copyRange = (c0, c1) => {
            if (c1 <= c0) return;
            const ia = bsearchFirstGE(starts, c0);
            const ib = c1 === count ? ends.length - 1 : bsearchFirstGE(ends, c1);
            if (starts[ia] !== c0 || (c1 !== count && ends[ib] !== c1)) { parts.push(enc(c0, c1)); return; }
            parts.push({ kind: 'copy', src: it.src, a: c0, b: c1, o0: O(c0), o1: O(c1), item: idx, ...decRange(ia, ib) });
          };
          for (const [x0, x1] of merged) {
            copyRange(cur, x0);
            parts.push(enc(x0, x1));
            cur = x1;
          }
          copyRange(cur, it.b);
        }
      }
    }
    it.dur = segDuration(an, it.a, it.b);
  });
  for (const p of parts) {
    if (p.kind === 'gap') continue;
    p.dur = mode === 'reencode' || p.conform ? (p.n || p.o1 - p.o0) / fps.value : segDuration(sources[p.src].analysis, p.a, p.b);
  }
  // join neighbouring parts that contain effects into fx parts
  const out = [];
  for (const p of parts) {
    const isFx = p.kind !== 'copy' && touches(p.o0, p.o1);
    const last = out[out.length - 1];
    if (isFx && last && last.kind === 'fx' && last.o1 === p.o0) { last.segs.push(p); last.o1 = p.o1; continue; }
    if (isFx) { out.push({ kind: 'fx', o0: p.o0, o1: p.o1, segs: [p] }); continue; }
    out.push(p);
  }
  for (const p of out) if (p.kind === 'fx') { p.n = p.o1 - p.o0; p.dur = p.n / fps.value; }
  return { parts: out, items, fxRanges: R, total };
}

// Frame counts of a plan, for the export dialog
function planSummary(parts) {
  const frames = (p) => (p.kind === 'gap' ? p.frames : p.kind === 'fx' ? p.n : p.n || p.b - p.a);
  const enc = parts.filter((p) => p.kind !== 'copy' && p.kind !== 'gap').reduce((x, p) => x + frames(p), 0);
  return {
    parts: parts.length,
    encodedFrames: enc,
    fxFrames: parts.filter((p) => p.kind === 'fx').reduce((x, p) => x + p.n, 0),
    totalFrames: parts.reduce((x, p) => x + frames(p), 0),
  };
}

// ---------------------------------------------------------------------------
// Encoder arguments

const X264_PROFILES = { 'high': 'high', 'main': 'main', 'constrained baseline': 'baseline', 'baseline': 'baseline', 'high 10': 'high10', 'high 4:2:2': 'high422', 'high 4:4:4 predictive': 'high444' };

function colorArgs(v) {
  const a = [];
  const ok = (x) => x && x !== 'unknown' && x !== 'reserved';
  if (ok(v.colorRange)) a.push('-color_range', v.colorRange);
  if (ok(v.colorSpace)) a.push('-colorspace', v.colorSpace);
  if (ok(v.colorPrimaries)) a.push('-color_primaries', v.colorPrimaries);
  if (ok(v.colorTransfer)) a.push('-color_trc', v.colorTransfer);
  return a;
}

function normPixFmt(p) {
  if (p === 'yuvj420p') return 'yuv420p';
  if (p === 'yuvj422p') return 'yuv422p';
  if (p === 'yuvj444p') return 'yuv444p';
  return p || 'yuv420p';
}

// Arguments to re-encode the frames next to a smart cut so they match the source.
function smartEncoderArgs(v, settings) {
  const crf = String(settings.smartCrf != null ? settings.smartCrf : 12);
  const pix = normPixFmt(v.pixFmt);
  const args = ['-pix_fmt', pix];
  if (v.codec === 'h264') {
    args.push('-c:v', 'libx264', '-preset', settings.smartPreset || 'slow', '-crf', crf);
    const prof = X264_PROFILES[(v.profile || '').toLowerCase()];
    if (prof && !(prof === 'high' && pix !== 'yuv420p')) args.push('-profile:v', prof);
  } else if (v.codec === 'hevc') {
    args.push('-c:v', 'libx265', '-preset', settings.smartPreset || 'slow', '-crf', String(Number(crf) + 2), '-x265-params', 'log-level=error');
    if (/10/.test(v.profile || '') || /10/.test(pix)) args.push('-profile:v', 'main10');
    else if (pix === 'yuv420p') args.push('-profile:v', 'main');
  } else if (v.codec === 'av1') {
    const encs = settings.encoders;
    const svtPreset = { veryfast: '10', fast: '8', medium: '6', slow: '4' }[settings.smartPreset || 'slow'] || '6';
    if (!encs || encs.includes('libsvtav1')) {
      args.push('-c:v', 'libsvtav1', '-preset', svtPreset, '-crf', String(Math.round(Number(crf) * 1.25)));
    } else if (encs.includes('libaom-av1')) {
      args.push('-c:v', 'libaom-av1', '-cpu-used', '4', '-row-mt', '1', '-crf', String(Math.round(Number(crf) * 1.25)), '-b:v', '0');
    } else {
      throw new Error('Smart cut for AV1 needs the SVT-AV1 encoder (libsvtav1), which this FFmpeg build does not have.');
    }
  } else {
    throw new Error(`Smart cut does not support ${v.codec}`);
  }
  args.push(...colorArgs(v));
  return args;
}

// Arguments for full re-encode mode.
function reencodeArgs(settings, v) {
  const enc = settings.encoder || 'libx264';
  const q = String(settings.quality != null ? settings.quality : 20);
  const tenBit = /10/.test(v.pixFmt || '') && !/^h264/.test(enc) && enc !== 'libx264';
  const pix = tenBit ? (/(qsv|nvenc|amf)$/.test(enc) ? 'p010le' : 'yuv420p10le') : 'yuv420p';
  const a = ['-c:v', enc];
  switch (enc) {
    case 'libx264': a.push('-preset', settings.preset || 'medium', '-crf', q); break;
    case 'libx265': a.push('-preset', settings.preset || 'medium', '-crf', q, '-x265-params', 'log-level=error'); break;
    case 'libsvtav1': a.push('-preset', '7', '-crf', String(Number(q) + 10)); break;
    case 'libaom-av1': a.push('-cpu-used', '5', '-row-mt', '1', '-crf', String(Number(q) + 10), '-b:v', '0'); break;
    case 'h264_nvenc': case 'hevc_nvenc': case 'av1_nvenc':
      a.push('-preset', 'p5', '-tune', 'hq', '-rc', 'vbr', '-cq', q, '-b:v', '0'); break;
    case 'h264_amf': case 'hevc_amf': case 'av1_amf':
      a.push('-quality', 'quality', '-rc', 'cqp', '-qp_i', q, '-qp_p', q);
      if (enc !== 'av1_amf') a.push('-qp_b', q);
      break;
    case 'h264_qsv': case 'hevc_qsv': case 'av1_qsv':
      a.push('-preset', 'slower', '-global_quality', q); break;
    default: break;
  }
  a.push('-pix_fmt', pix);
  return a;
}

function outCodecOf(settings, refV) {
  if (settings.mode !== 'reencode') return refV.codec;
  const enc = settings.encoder || 'libx264';
  if (/264/.test(enc)) return 'h264';
  if (/265|hevc/.test(enc)) return 'hevc';
  if (/av1/.test(enc)) return 'av1';
  return 'h264';
}

// ---------------------------------------------------------------------------
// Helpers

async function frameMd5(args, signal) {
  const { stdout } = await run('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', ...args, '-f', 'framemd5', '-'], { signal });
  const lines = stdout.toString('utf8').split('\n').filter((l) => l && l[0] !== '#');
  return lines.map((l) => l.split(',').pop().trim());
}

// Packet count of the first video stream and its reorder depth: how many
// frames a packet can come before its place in display order (B-frames).
async function packetInfo(file, signal) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts', '-of', 'csv=p=0', file], { signal });
  const pts = stdout.toString('utf8').split('\n').map((l) => parseInt(l, 10)).filter((x) => Number.isFinite(x));
  const sorted = Float64Array.from(pts).sort();
  const rank = new Map();
  sorted.forEach((v, i) => { if (!rank.has(v)) rank.set(v, i); });
  let depth = 0;
  pts.forEach((v, k) => { depth = Math.max(depth, k - rank.get(v)); });
  return { count: pts.length, depth };
}

class Exporter {
  constructor(job, { onProgress, onLog, signal } = {}) {
    this.job = job;
    this.onProgress = onProgress || (() => {});
    this.onLog = onLog || (() => {});
    this.signal = signal;
    this.seekBias = new Map(); // per source: extra seconds needed to land on a keyframe
  }

  log(s) { this.onLog(s); }
  check() { if (this.signal && this.signal.aborted) throw new CancelledError(); }

  progress(stage, frac) { this.lastStage = stage; this.onProgress({ stage, progress: Math.max(0, Math.min(1, frac)) }); }
  // progress within the current video part (parts run in parallel: the pool
  // adds up the finished parts and the share done of the running ones)
  partProgress(f) {
    const c = this.curPart;
    if (!c) return;
    c.f = Math.max(0, Math.min(1, f));
    const pool = this.pool;
    const now = Date.now();
    if (!pool || now - (pool.last || 0) < 250) return;
    pool.last = now;
    pool.report();
  }

  // stdout handler for ffmpeg's -progress output: maps frames done (of `total`)
  // onto [from, from + span] of the current part
  frameProgress(total, from, span) {
    return (d) => {
      if (!total || !this.curPart) return;
      const m = /frame=(\d+)/.exec(d.toString().trim().split('\n').filter((x) => x.startsWith('frame=')).pop() || '');
      if (m) this.partProgress(from + span * Math.min(1, Number(m[1]) / total));
    };
  }

  // Stream copy frames p.a..p.b-1. Reads the packets from the keyframe at p.a
  // up to the closed point at p.b in decode order; open-GOP "leading" frames
  // (shown before p.a, decoded after it) are dropped with the noise bsf, and an
  // open-GOP keyframe is turned into a clean splice point (see splice.js).
  // Every keyframe gets the codec headers (SPS/PPS) so the copied stretch
  // decodes on its own after a re-encoded piece. Some demuxers make ffmpeg seek
  // earlier than asked (its B-frame heuristic), so the seek offset is checked
  // by decoding the first frame, and the result is checked frame by frame.
  async copyPart(p, out) {
    const S = this.job.sources[p.src];
    const v = S.info.video;
    const an = S.analysis;
    const n = p.b - p.a;
    const nIn = p.dec != null && p.decEnd != null ? p.decEnd - p.dec : n;
    const t = frameTime(an, p.a);
    const fps = v.fps.value;
    const q = 0.25 / fps;
    const count = an.frames.length;
    const headers = v.codec === 'h264' ? ['h264_mp4toannexb', 'dump_extra=freq=keyframe']
      : v.codec === 'hevc' ? ['hevc_mp4toannexb', 'dump_extra=freq=keyframe'] : [];
    const check = Math.min(8, n);
    const srcMd5 = await frameMd5(['-ss', fmt(t - q), '-i', S.path, '-map', `0:${v.index}`, '-frames:v', String(check)], this.signal);
    const tEnd = p.b < count ? frameTime(an, p.b) : Infinity;
    const bsfArg = (list) => (list.length ? ['-bsf:v', list.join(',')] : []);
    const why = [];
    const name = S.info.name || path.basename(S.path);

    // Checks a copied stretch: frame count, splice point, decoded frames.
    // Returns true, or why it isn't usable.
    const verify = async () => {
      const pk = await packetInfo(out, this.signal);
      if (pk.count !== n) return `got ${pk.count} frames instead of ${n}`;
      if (this.pf.codec === 'av1' && !(await av1HasSeqHeader(out, this.signal))) return 'the keyframe has no AV1 sequence header';
      // A stretch starting at an open-GOP (non-IDR) keyframe is rewritten so it
      // starts a fresh sequence, then checked over its whole first GOP.
      let spliced = false;
      if (headers.length) {
        try {
          spliced = await spliceTs(out, v.codec, { signal: this.signal, onProgress: (f) => this.partProgress(0.6 + 0.35 * f) });
        } catch (e) {
          this.check();
          return `the keyframe can't be made a splice point (${e.message})`;
        }
      }
      let want = srcMd5, cnt = check;
      if (spliced) {
        const nk = an.starts ? an.starts.find((x) => x > p.a) : undefined;
        cnt = Math.min(n, Math.max(check, (nk != null ? nk - p.a : 0) + 4));
        if (cnt > check) want = await frameMd5(['-ss', fmt(t - q), '-i', S.path, '-map', `0:${v.index}`, '-frames:v', String(cnt)], this.signal);
      }
      const outMd5 = await frameMd5(['-i', out, '-frames:v', String(cnt)], this.signal);
      if (outMd5.join() === want.join()) { this.lastPk = pk; return true; }
      const bad = outMd5.findIndex((m, i) => m !== want[i]);
      return outMd5.length < cnt ? `only ${outMd5.length} of the first ${cnt} frames decode` : `frame ${p.a + bad} decodes differently`;
    };

    // 1) Seek to the keyframe. Some demuxers make ffmpeg seek earlier than asked
    // (its B-frame heuristic), so the landing point is checked with a 1-frame probe.
    const cached = this.seekBias.get(p.src);
    const biases = [...new Set([cached, 0.001, 0.1314, 0.0005].filter((x) => x != null))];
    const probeFile = path.join(this.tmp, `probe${this.wid || 0}.${this.pf.ext}`);
    const probes = [];
    for (const bias of (process.env.FS_NOSEEK ? [] : biases)) {
      this.check();
      const seek = Number(fmt(t + bias));
      await run('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-ss', fmt(seek), '-i', S.path,
        '-map', `0:${v.index}`, '-c', 'copy', '-frames:v', '1', '-an', '-sn', '-dn', ...bsfArg(headers), ...this.pf.muxArgs, '-f', this.pf.fmt, probeFile], { signal: this.signal });
      const [got] = await frameMd5(['-i', probeFile], this.signal);
      if (!got || got !== srcMd5[0]) { probes.push(got ? 'other frame' : 'no frame'); continue; }
      this.seekBias.set(p.src, bias);
      // output timestamps are relative to the seek point
      const conds = [];
      if (nIn > n) conds.push(`lt(pts*tb\\,${(t - seek - 0.5 / fps).toFixed(6)})`);
      if (nIn > n && p.b < count) conds.push(`gte(pts*tb\\,${(tEnd - seek - 0.5 / fps).toFixed(6)})`);
      const list = [...headers];
      if (conds.length) list.push(`noise=drop=${conds.join('+')}`);
      await run('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-progress', 'pipe:1', '-nostats', '-y', '-ss', fmt(seek), '-i', S.path,
        '-map', `0:${v.index}`, '-c', 'copy', '-frames:v', String(nIn), '-an', '-sn', '-dn', ...bsfArg(list), ...this.pf.muxArgs, '-f', this.pf.fmt, out],
      { signal: this.signal, onStderrLine: (l) => this.log(l), onStdout: this.frameProgress(nIn, 0, 0.5) });
      const r = await verify();
      if (r === true) return true;
      why.push(`seeking: ${r}`);
      break;
    }
    if (probes.length && probes.length === biases.length) why.push(`seeking: landed on the wrong frame (${probes.join(', ')})`);

    // 2) Read from the start of the file and keep exactly the packets shown in
    // [a, b) (decode order, up to the closed point at b). Slower for cuts late in
    // a long file, but it doesn't depend on how ffmpeg seeks.
    if (p.decEnd != null) {
      this.check();
      const list = [...headers, `noise=drop=lt(pts*tb\\,${(t - 0.5 / fps).toFixed(6)})${p.b < count ? `+gte(pts*tb\\,${(tEnd - 0.5 / fps).toFixed(6)})` : ''}`];
      await run('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-progress', 'pipe:1', '-nostats', '-y', '-i', S.path,
        '-map', `0:${v.index}`, '-c', 'copy', '-frames:v', String(p.decEnd), '-an', '-sn', '-dn', ...bsfArg(list), ...this.pf.muxArgs, '-f', this.pf.fmt, out],
      { signal: this.signal, onStderrLine: (l) => this.log(l), onStdout: this.frameProgress(p.decEnd, 0, 0.5) });
      const r = await verify();
      if (r === true) { this.log(`Copied frames ${p.a}-${p.b} of ${name} by reading from the start of the file`); return true; }
      why.push(`reading from the start: ${r}`);
    }
    this.log(`Frames ${p.a}-${p.b} of ${name} can't be copied: ${why.join('; ')}`);
    return false;
  }

  async encodePart(p, out, encArgs) {
    const S = this.job.sources[p.src];
    const v = S.info.video;
    const an = S.analysis;
    const n = p.b - p.a;
    const q = 0.25 / v.fps.value;
    const vf = [];
    const s = this.job.settings;
    const conform = s.mode === 'reencode' || p.conform;
    if (conform && (v.width !== s.width || v.height !== s.height)) vf.push(...fillFilters(s.width, s.height));
    const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-ss', fmt(frameTime(an, p.a) - q), '-i', S.path,
      '-map', `0:${v.index}`, '-an', '-sn', '-dn', '-frames:v', String(n)];
    if (vf.length) args.push('-vf', vf.join(','));
    if (conform && Math.abs(v.fps.value - s.fps.value) > 0.01) {
      args.push('-r', `${s.fps.num}/${s.fps.den}`);
      args[args.indexOf('-frames:v') + 1] = String(p.n || Math.round(p.dur * s.fps.value));
    } else {
      args.push('-fps_mode', 'passthrough');
    }
    args.push(...encArgs);
    const conv = conform && Math.abs(v.fps.value - s.fps.value) > 0.01;
    await this.runEncode(args, out, conv ? s.fps : v.fps);
  }

  // Encode to the part format. AV1 encoders may keep the sequence header only in
  // the container's global header when writing NUT; in that case encode to a raw
  // OBU stream (which always carries it in-band) and wrap that instead.
  async runEncode(args, out, rate, opts = {}) {
    // watchdog: an encode that stops producing frames for minutes is stuck
    const prog = this.frameProgress(this.curPart && this.curPart.frames, 0, 1);
    const ac = new AbortController();
    let lastF = -1, lastT = Date.now(), stalled = false;
    const timer = setInterval(() => { if (Date.now() - lastT > STALL_MS) { stalled = true; ac.abort(); } }, 2000);
    try {
      await run('ffmpeg', [...args.slice(0, 1), '-progress', 'pipe:1', '-nostats', ...args.slice(1), ...this.pf.muxArgs, '-f', this.pf.fmt, out], {
        signal: this.signal ? AbortSignal.any([this.signal, ac.signal]) : ac.signal,
        cwd: opts.cwd,
        onStderrLine: (l) => this.log(l),
        onStdout: (d) => {
          prog(d);
          const all = d.toString().match(/frame=(\d+)/g);
          const f = all ? Number(all[all.length - 1].slice(6)) : lastF;
          if (f !== lastF) { lastF = f; lastT = Date.now(); }
        },
      });
    } catch (e) {
      if (stalled && !(this.signal && this.signal.aborted)) throw new Error(`FFmpeg stopped making progress while encoding ${path.basename(out)} (no new frame for ${STALL_MS / 60000} minutes). Please report this with the export log.`);
      throw e;
    } finally { clearInterval(timer); }
    if (this.pf.codec !== 'av1' || await av1HasSeqHeader(out, this.signal)) return;
    this.log('Encoder kept the AV1 sequence header out of band; rewrapping the segment');
    const obu = `${out}.obu`;
    await run('ffmpeg', [...args, '-f', 'obu', obu], { signal: this.signal, cwd: opts.cwd, onStderrLine: (l) => this.log(l) });
    await run('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-framerate', `${rate.num}/${rate.den}`, '-i', obu,
      '-c', 'copy', ...this.pf.muxArgs, '-f', 'nut', out], { signal: this.signal });
    fs.promises.unlink(obu).catch(() => {});
    if (!(await av1HasSeqHeader(out, this.signal))) throw new Error('The AV1 encoder did not write a sequence header. Choose "AV1 · SVT-AV1 (CPU)" as the encoder.');
  }

  // Render an effects part: output frames [p.o0, p.o1) built from its clips
  // (with the extra frames a dissolve shows), transitions and titles in one
  // filter graph. The clips stay in their own pixel format until the encoder,
  // so pixels without an effect go into it unchanged.
  async fxPart(p, out, encArgs) {
    const s = this.job.settings;
    const fps = s.fps;
    const FR = `${fps.num}/${fps.den}`;
    const W = s.width, H = s.height;
    const wf = this.wf;
    const items = this.items;
    const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y'];
    const graph = [];
    let nIn = 0;
    const input = (a) => { args.push(...a); return nIn++; };
    const cfr = [`setpts=N/(${FR})/TB`, `fps=${FR}`];
    const isDis = (tr) => !!(tr && tr.two && FX.TR[tr.type] && FX.TR[tr.type].handles);
    const t6 = (fr) => (fr / fps.value).toFixed(6);
    let base = null, curLen = 0, cmdN = 0;
    for (let i = 0; i < p.segs.length; i++) {
      const sg = p.segs[i];
      const it = items[sg.item];
      const atStart = sg.o0 === it.o0, atEnd = sg.o1 === it.o0 + it.n;
      const tin = atStart && it.type === 'clip' && it.tin ? it.tin : null;
      const next = items[sg.item + 1];
      const tnext = atEnd && next && next.type === 'clip' && next.tin && next.tin.x > 0 ? next.tin : null;
      const tEnd = tnext || (atEnd && it.type === 'clip' && it.tout ? { ...it.tout, y: 0, two: false } : null);
      const pre = isDis(tin) ? tin.x : 0;
      const post = isDis(tnext) ? tnext.y : 0;
      const n = sg.o1 - sg.o0 + pre + post;
      const f = [];
      if (sg.kind === 'gap' && sg.still) {
        const k = input(['-f', 'rawvideo', '-pixel_format', sg.still.fmt, '-video_size', `${W}x${H}`, '-framerate', FR, '-i', sg.still.file]);
        f.push(`[${k}:v]tpad=stop_mode=clone:stop=${n}`, `trim=end_frame=${n}`, ...cfr, `format=${wf.pix}`);
      } else if (sg.kind === 'gap') {
        const k = input(['-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:r=${FR}`]);
        f.push(`[${k}:v]trim=end_frame=${n}`, ...cfr, `format=${wf.pix}`);
      } else {
        const S = this.job.sources[sg.src];
        const v = S.info.video;
        const k = input(['-ss', fmt(frameTime(S.analysis, sg.a - pre) - 0.25 / v.fps.value), '-i', S.path]);
        f.push(`[${k}:${v.index}]setpts=PTS-STARTPTS`);
        if ((s.mode === 'reencode' || sg.conform) && Math.abs(v.fps.value - fps.value) > 0.01) f.push(`fps=${FR}`);
        f.push(`trim=end_frame=${n}`, ...cfr);
        if (v.width !== W || v.height !== H) f.push(...fillFilters(W, H));
        f.push(`format=${wf.pix}`);
      }
      // one-sided effects of this clip: B side at its start, A side at its end
      const sides = [];
      if (tin && !isDis(tin) && tin.y > 0) sides.push({ tr: tin, j0: pre, k0: tin.x, len: tin.y });
      if (tEnd && !isDis(tEnd) && tEnd.x > 0) sides.push({ tr: tEnd, j0: n - post - tEnd.x, k0: 0, len: tEnd.x });
      // zoom: zoompan with a per-frame expression (the frame size never changes,
      // and zoom 1 is an exact copy); blur: gblur strength set per frame with
      // sendcmd (sigma 0 passes frames through untouched)
      const cmds = [], zterms = [];
      for (const sd of sides) {
        const { tr } = sd;
        const fr0 = FX.trFrame(tr.type, sd.k0, tr.x, tr.y, !!tr.two);
        if (fr0.color) {
          f.push(sd.k0 === 0 ? `fade=t=out:s=${sd.j0}:n=${sd.len}:c=${fr0.color}` : `fade=t=in:s=${sd.j0}:n=${sd.len}:c=${fr0.color}`);
          continue;
        }
        const def = FX.TR[tr.type];
        const inR = `between(in\\,${sd.j0}\\,${sd.j0 + sd.len - 1})`;
        if (def.zoom > 0) {
          zterms.push(sd.k0 === 0
            ? `${def.zoom}*${inR}*pow((in-${sd.j0}+1)/${tr.x}\\,2)`
            : `${def.zoom}*${inR}*pow(1-(in-${sd.j0})/${tr.y}\\,2)`);
        }
        if (def.blur > 0) {
          for (let j = 0; j < sd.len; j++) {
            const fr = FX.trFrame(tr.type, sd.k0 + j, tr.x, tr.y, !!tr.two);
            cmds.push(`${Math.max(0, (sd.j0 + j - 0.25) / fps.value).toFixed(6)} gblur@z${i} sigma ${(fr.blur * H).toFixed(3)};`);
          }
          cmds.push(`${Math.max(0, (sd.j0 + sd.len - 0.25) / fps.value).toFixed(6)} gblur@z${i} sigma 0;`);
        }
      }
      if (zterms.length) {
        f.push(`zoompan=z='1+${zterms.join('+')}':x='iw/2-iw/zoom/2':y='ih/2-ih/zoom/2':d=1:s=${W}x${H}:fps=${FR}`, `setpts=N/(${FR})/TB`, `format=${wf.pix}`);
      }
      if (cmds.length) {
        const cf = `z${this.wid || 0}_${cmdN++}.cmd`;
        await fs.promises.writeFile(path.join(this.tmp, cf), cmds.join('\n') + '\n');
        // filter names are unique per segment: sendcmd sends to every filter with the name
        f.push(`sendcmd=f=${cf}`, `gblur@z${i}=sigma=0`, `format=${wf.pix}`);
      }
      graph.push(`${f.join(',')}[s${i}]`);
      if (!base) { base = `[s${i}]`; curLen = n; continue; }
      if (isDis(tin)) {
        const D = tin.x + tin.y;
        graph.push(`${base}[s${i}]xfade=transition=fade:duration=${t6(D)}:offset=${t6(curLen - D)}[j${i}]`);
        curLen += n - D;
      } else {
        graph.push(`${base}[s${i}]concat=n=2:v=1:a=0[j${i}]`);
        curLen += n;
      }
      base = `[j${i}]`;
    }
    // titles, bottom track first: their images, faded with the alpha fade, placed in time
    const titles = (this.job.titles || []).filter((t) => t.start >= p.o0 && t.start < p.o1)
      .sort((a, b) => a.z - b.z || a.start - b.start);
    titles.forEach((t, j) => {
      const sprite = (file) => input(['-f', 'rawvideo', '-pixel_format', t.fmt, '-video_size', `${t.w}x${t.h}`, '-framerate', FR, '-i', file]);
      let lab = null;
      const nHeadFile = t.nHead + (t.nStatic > 0 ? 1 : 0);
      if (nHeadFile > 0) {
        const k = sprite(t.head);
        graph.push(`[${k}:v]${t.nStatic > 1 ? `tpad=stop_mode=clone:stop=${t.nStatic - 1},` : ''}setpts=N/(${FR})/TB[h${j}]`);
        lab = `[h${j}]`;
      }
      if (t.nTail > 0) {
        const k = sprite(t.tail);
        graph.push(`[${k}:v]setpts=N/(${FR})/TB[t${j}]`);
        if (lab) { graph.push(`${lab}[t${j}]concat=n=2:v=1:a=0[ht${j}]`); lab = `[ht${j}]`; } else lab = `[t${j}]`;
      }
      const ff = [];
      if (t.fadeIn) ff.push(`fade=t=in:s=0:n=${t.fadeIn}:alpha=1`);
      if (t.fadeOut) ff.push(`fade=t=out:s=${t.len - t.fadeOut}:n=${t.fadeOut}:alpha=1`);
      ff.push(`setpts=PTS+${t6(t.start - p.o0)}/TB`);
      graph.push(`${lab}${ff.join(',')}[o${j}]`);
      graph.push(`${base}[o${j}]overlay=x=${t.x}:y=${t.y}:format=${wf.overlay}:eof_action=pass:repeatlast=0[b${j}]`);
      base = `[b${j}]`;
    });
    graph.push(`${base}format=${wf.pix}[vout]`);
    const fg = graph.join(';');
    this.log(`Effects part ${p.o0}-${p.o1}: ${fg}`);
    args.push('-filter_complex', fg, '-map', '[vout]', '-frames:v', String(p.n), '-fps_mode', 'passthrough', ...encArgs);
    await this.runEncode(args, out, fps, { cwd: this.tmp });
  }

  // Black, or a still picture. A long stretch is one short chunk encoded once
  // and then repeated in the concat list (stream copy), so minutes of black
  // take a second or two. Returns the list entries for the part.
  async gapPart(p, out, encArgs) {
    const s = this.job.settings;
    const FR = `${s.fps.num}/${s.fps.den}`;
    const src = p.still
      ? (frames) => ['-f', 'rawvideo', '-pixel_format', p.still.fmt, '-video_size', `${s.width}x${s.height}`, '-framerate', FR, '-i', p.still.file,
        '-vf', `tpad=stop_mode=clone:stop=${frames},setpts=N/(${FR})/TB,format=${this.wf.pix}`]
      : () => ['-f', 'lavfi', '-i', `color=c=black:s=${s.width}x${s.height}:r=${FR}`];
    const enc = (frames, file) => this.runEncode(['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', ...src(frames),
      '-frames:v', String(frames), ...encArgs], file, s.fps);
    const fdur = s.fps.den / s.fps.num;
    const C = Math.max(1, Math.round(2 * s.fps.value));
    if (p.frames <= 2 * C) { await enc(p.frames, out); return [{ file: out, dur: p.dur }]; }
    const n = Math.floor(p.frames / C), rem = p.frames - n * C;
    await enc(C, out);
    const list = Array.from({ length: n }, () => ({ file: out, dur: C * fdur }));
    if (rem) {
      const r = out.replace(/(\.\w+)$/, '_r$1');
      await enc(rem, r);
      list.push({ file: r, dur: rem * fdur });
    }
    return list;
  }

  // Pieces of audio that make up one output track for one timeline item.
  // kinds: 'file' (decode a stream from a file), 'zero' (silence)
  audioSegments(it, track) {
    if (it.type !== 'clip') return [{ kind: 'zero', dur: it.dur }];
    const S = this.job.sources[it.src];
    const t0 = frameTime(S.analysis, it.a);
    const D = it.dur;
    if (it.unlinked) return [{ kind: 'zero', dur: D }]; // its audio lives on the free tracks now
    const gain = it.gain != null ? it.gain : 1;
    const camPiece = (k, a, b) => {
      const st = S.info.audio[k];
      return st ? { kind: 'file', path: S.path, map: `0:${st.index}`, start: a, dur: b - a, ratio: 1, gain } : { kind: 'zero', dur: b - a };
    };
    if (track.kind === 'cam') return [camPiece(track.k, t0, t0 + D)];
    // external (phone) track; outside its coverage use camera audio (if the
    // camera track is muted) or silence
    const filler = (a, b) => (track.fill ? camPiece(0, a, b) : { kind: 'zero', dur: b - a });
    const sy = this.job.sync && this.job.sync[it.src];
    if (!sy) return [filler(t0, t0 + D)];
    const covA = Math.max(t0, -sy.offset / sy.ratio);
    const covB = Math.min(t0 + D, (sy.extDuration - sy.offset) / sy.ratio);
    if (covB - covA < 0.001) return [filler(t0, t0 + D)];
    const out = [];
    if (covA > t0) out.push(filler(t0, covA));
    out.push({ kind: 'file', path: sy.path, map: sy.streamIndex != null ? `0:${sy.streamIndex}` : '0:a:0', start: covA * sy.ratio + sy.offset, dur: covB - covA, ratio: sy.ratio, gain });
    if (covB < t0 + D) out.push(filler(covB, t0 + D));
    return out;
  }

  // Free audio track: clips placed at output times, silence elsewhere.
  freeSegments(clips, total) {
    const segs = [];
    let cur = 0;
    for (const c of [...clips].sort((x, y) => x.start - y.start)) {
      let a = Math.max(c.start, cur);
      const b = Math.min(c.start + c.dur, total);
      if (b - a < 1e-6) continue;
      if (a > cur) segs.push({ kind: 'zero', dur: a - cur });
      const rate = c.rate || 1;
      // fades, in seconds from the start of this segment
      const fi = Math.max(0, (c.fi || 0) - (a - c.start));
      const foSt = c.start + c.dur - (c.fo || 0) - a;
      segs.push({ kind: 'file', path: c.path, map: c.streamIndex != null ? `0:${c.streamIndex}` : '0:a:0', start: c.in + (a - c.start) * rate, dur: b - a, ratio: rate, gain: c.gain != null ? c.gain : 1,
        fi: fi > 1e-4 ? fi : 0, fo: c.fo > 1e-4 ? { st: Math.max(0, foSt), d: c.fo - Math.max(0, -foSt) } : null });
      cur = b;
    }
    if (total > cur) segs.push({ kind: 'zero', dur: total - cur });
    return segs;
  }

  async buildAudio(items, track, outRaw, SR, CH, regions) {
    const segs = [];
    for (const it of items) segs.push(...this.audioSegments(it, track));
    return this.writeSegments(segs, outRaw, SR, CH, regions);
  }

  // Gain envelopes of the clips' own audio (camera, matched mic) at the cuts:
  // 5 ms fades at plain cuts (no clicks), an equal-power crossfade under a
  // dissolve, fades with dips and fades from/to black.
  linkedRegions(items, SR, micro) {
    const fps = this.job.settings.fps.value;
    const MF = Math.round(0.005 * SR);
    const R = [];
    const lin = (a, b, up) => ({ a, b, g: (i) => (up ? (i - a + 1) / (b - a) : (b - i) / (b - a)) });
    let total = 0;
    items.forEach((it, idx) => {
      const a = Math.round(it.t0 * SR);
      const tin = it.type === 'clip' ? it.tin : null;
      const kind = tin && FX.TR[tin.type] ? FX.TR[tin.type] : null;
      if (tin && kind && (kind.handles && tin.two)) {
        const s0 = Math.round((it.t0 - tin.x / fps) * SR), s1 = Math.round((it.t0 + tin.y / fps) * SR), D = Math.max(1, s1 - s0);
        R.push({ a: s0, b: a, g: (i) => Math.cos((((i - s0) / D) * Math.PI) / 2) });
        R.push({ a, b: s1, g: (i) => Math.sin((((i - s0) / D) * Math.PI) / 2) });
      } else if (tin && kind && !(kind.zoom != null || (kind.blur != null && !kind.color && !kind.handles))) {
        if (tin.x > 0) R.push(lin(Math.round((it.t0 - tin.x / fps) * SR), a, false));
        if (tin.y > 0) R.push(lin(a, Math.round((it.t0 + tin.y / fps) * SR), true));
      } else if (micro && idx > 0) {
        R.push(lin(a - MF, a, false), lin(a, a + MF, true));
      }
      const b = Math.round((it.t0 + it.dur) * SR);
      if (it.type === 'clip' && it.tout && it.tout.x > 0) R.push(lin(Math.round((it.t0 + it.dur - it.tout.x / fps) * SR), b, false));
      total = b;
    });
    if (micro && total > 2 * MF) R.push(lin(0, MF, true), lin(total - MF, total, false));
    return R;
  }

  // Extra layer for dissolves: the outgoing clip's audio continues past the cut
  // (fading out) and the incoming clip's audio starts before it (fading in).
  dissolveLayer(items, track, SR) {
    const fps = this.job.settings.fps.value;
    const pieces = [];
    const R = [];
    items.forEach((it, idx) => {
      const tin = it.type === 'clip' ? it.tin : null;
      if (!tin || !tin.two || !FX.TR[tin.type] || !FX.TR[tin.type].handles) return;
      const A = items[idx - 1];
      const x = tin.x / fps, y = tin.y / fps;
      const s0 = Math.round((it.t0 - x) * SR), cut = Math.round(it.t0 * SR), s1 = Math.round((it.t0 + y) * SR), D = Math.max(1, s1 - s0);
      if (tin.x > 0) {
        pieces.push({ t: it.t0 - x, segs: this.audioSegments({ type: 'clip', src: it.src, a: it.a - tin.x, dur: x, gain: it.gain, unlinked: it.unlinked }, track) });
        R.push({ a: s0, b: cut, g: (i) => Math.sin((((i - s0) / D) * Math.PI) / 2) });
      }
      if (tin.y > 0) {
        pieces.push({ t: it.t0, segs: this.audioSegments({ type: 'clip', src: A.src, a: A.b, dur: y, gain: A.gain, unlinked: A.unlinked }, track) });
        R.push({ a: cut, b: s1, g: (i) => Math.cos((((i - s0) / D) * Math.PI) / 2) });
      }
    });
    if (!pieces.length) return null;
    const segs = [];
    let cur = 0;
    for (const pc of pieces.sort((p, q) => p.t - q.t)) {
      if (pc.t > cur) segs.push({ kind: 'zero', dur: pc.t - cur });
      segs.push(...pc.segs);
      cur = pc.t + pc.segs.reduce((x, s) => x + s.dur, 0);
    }
    return { segs, regions: R };
  }

  async writeSegments(segs, outRaw, SR, CH, regions = []) {
    const ws = fs.createWriteStream(outRaw);
    const bytesPer = 4 * CH;
    const writeZeros = async (nSamples) => {
      const chunk = Buffer.alloc(Math.min(nSamples, 48000) * bytesPer);
      let left = nSamples * bytesPer;
      while (left > 0) {
        const len = Math.min(left, chunk.length);
        if (!ws.write(len === chunk.length ? chunk : chunk.subarray(0, len))) await new Promise((r) => ws.once('drain', r));
        left -= len;
      }
    };
    let cum = 0;      // output seconds so far
    let written = 0;  // output samples so far
    try {
      for (const seg of segs) {
        this.check();
        const end = Math.round((cum + seg.dur) * SR);
        const n = end - written;
        cum += seg.dur;
        if (n <= 0) continue;
        if (seg.kind === 'zero' || seg.gain === 0) { await writeZeros(n); written = end; continue; }
        // clock drift between devices: resample the external file by the measured ratio
        const ratio = seg.ratio || 1;
        const drift = Math.abs(ratio - 1) * seg.dur > 0.0005;
        let seek = seg.start, inSamples = n, pos0 = 0;
        if (drift) {
          seek = Math.max(0, seg.start - RS_TAPS / SR);
          seek = Number(fmt(seek));
          pos0 = (seg.start - seek) * SR;
          inSamples = Math.ceil(pos0 + n * ratio) + RS_TAPS;
        }
        const af = [`aresample=${SR}:async=1:first_pts=0`];
        if (seg.gain != null && seg.gain !== 1) af.push(`volume=${seg.gain.toFixed(6)}`);
        const pre = (pos0 || 0) / SR; // drift: decoding starts this much early
        if (seg.fi) af.push(`afade=t=in:st=${fmt(pre)}:d=${fmt(seg.fi)}`);
        if (seg.fo && seg.fo.d > 1e-4) af.push(`afade=t=out:st=${fmt(pre + seg.fo.st)}:d=${fmt(seg.fo.d)}`);
        af.push('apad', `atrim=end_sample=${inSamples}`);
        const limiter = new Limiter(n * bytesPer);
        const env = regions.length ? new Envelope(regions, written, CH) : null;
        if (env) { limiter.pipe(env); env.pipe(ws, { end: false }); } else limiter.pipe(ws, { end: false });
        let head = limiter;
        if (drift) { head = new DriftResampler(ratio, CH, pos0); head.pipe(limiter, { end: false }); }
        await run('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-ss', fmt(seek), '-i', seg.path, '-map', seg.map,
          '-af', af.join(','), '-ac', String(CH), '-f', 'f32le', '-c:a', 'pcm_f32le', 'pipe:1'], {
          signal: this.signal,
          stdoutPipe: head,
        });
        if (drift) await new Promise((r) => { head.on('end', r); head.end(); });
        await new Promise((r) => { (env || limiter).on('end', r); limiter.end(); });
        if (limiter.got < limiter.max) await writeZeros(Math.ceil((limiter.max - limiter.got) / bytesPer));
        written = end;
      }
    } finally {
      await new Promise((r) => ws.end(r));
    }
    return written;
  }

  // Sum float32 layers sample by sample into one; a soft knee above -1 dBFS
  // keeps loud overlaps (music + voice) from clipping.
  async mixLayers(files, out) {
    const fds = await Promise.all(files.map((f) => fs.promises.open(f, 'r')));
    const ws = fs.createWriteStream(out);
    const N = 1 << 18;
    const bufs = files.map(() => Buffer.alloc(N * 4));
    const mix = new Float32Array(N);
    try {
      for (let pos = 0; ; pos += N * 4) {
        this.check();
        mix.fill(0);
        let maxRead = 0;
        for (let i = 0; i < fds.length; i++) {
          const { bytesRead } = await fds[i].read(bufs[i], 0, N * 4, pos);
          const f = new Float32Array(bufs[i].buffer, bufs[i].byteOffset, bytesRead >> 2);
          for (let j = 0; j < f.length; j++) mix[j] += f[j];
          maxRead = Math.max(maxRead, bytesRead);
        }
        if (!maxRead) break;
        const n = maxRead >> 2;
        for (let j = 0; j < n; j++) {
          const v = mix[j], a = Math.abs(v);
          if (a > 0.9) mix[j] = Math.sign(v) * (0.9 + 0.1 * Math.tanh((a - 0.9) / 0.1));
        }
        const outBuf = Buffer.from(mix.buffer, 0, n * 4);
        if (!ws.write(Buffer.from(outBuf))) await new Promise((r) => ws.once('drain', r));
        if (maxRead < N * 4) break;
      }
    } finally {
      await new Promise((r) => ws.end(r));
      await Promise.all(fds.map((fd) => fd.close()));
    }
  }

  async exec() {
    const { job } = this;
    const s = job.settings;
    const t0 = Date.now();
    this.tmp = job.tempDir;
    await fs.promises.mkdir(this.tmp, { recursive: true });
    const srcIds = [...new Set(job.items.filter((i) => i.type === 'clip').map((i) => i.src))];
    if (!srcIds.length) throw new Error('The timeline is empty');
    const ref = (s.mode === 'smart' && smartRef(job.items, job.sources, s)) || job.sources[srcIds[0]].info.video;

    if (s.mode === 'smart') {
      for (const id of srcIds) {
        const v = job.sources[id].info.video;
        if (needsConform(v, ref, s)) this.log(`${job.sources[id].info.name} (${v.codec} ${v.width}x${v.height} ${v.fps.value.toFixed(2)} fps) doesn't match the output: its clips are re-encoded, scaled and cropped to fill the frame`);
      }
    }
    if (s.mode === 'keyframe') {
      for (const id of srcIds) {
        const v = job.sources[id].info.video;
        const diff = [];
        if (v.codec !== ref.codec) diff.push('codec');
        if (v.width !== ref.width || v.height !== ref.height) diff.push('resolution');
        if (normPixFmt(v.pixFmt) !== normPixFmt(ref.pixFmt)) diff.push('pixel format');
        if (Math.abs(v.fps.value - ref.fps.value) > 0.01) diff.push('frame rate');
        if (diff.length) throw new Error(`${job.sources[id].info.name} has a different ${diff.join(', ')} than the first clip. Lossless copy can't change that; use Smart cut (it re-encodes just those clips).`);
      }
    }
    if (s.mode !== 'reencode') {
      if (!SMART_CODECS.has(ref.codec)) throw new Error(`Smart cut and lossless copy support H.264, HEVC and AV1; this video is ${ref.codec}. Use "Re-encode everything".`);
    }
    s.width = s.width || ref.width;
    s.height = s.height || ref.height;
    s.fps = s.fps || ref.fps;

    const { parts, items } = plan(job.items, job.sources, s, { titles: job.titles || [] });
    this.items = items;
    let tcum = 0;
    for (const it of items) { it.t0 = tcum; tcum += it.dur; }
    const totalDur = tcum;
    const { encodedFrames: encFrames, totalFrames: allFrames, fxFrames } = planSummary(parts);
    this.log(`Plan: ${parts.length} parts, ${encFrames} of ${allFrames} frames re-encoded (${fxFrames} with titles/transitions)`);
    this.pf = partFormat(outCodecOf(s, ref));
    this.wf = FX.workFormat(s.mode, s.encoder, ref.pixFmt);
    const encArgs = s.mode === 'reencode' ? reencodeArgs(s, ref) : smartEncoderArgs(ref, s);
    // effects: at least the smart-cut quality, and never below CRF 12
    let fxArgs = encArgs;
    if (s.mode !== 'reencode') {
      fxArgs = smartEncoderArgs(ref, { ...s, smartCrf: Math.min(s.smartCrf != null ? s.smartCrf : 12, 12) });
      // a little more chroma precision for coloured text edges in 4:2:0
      if (ref.codec === 'h264') fxArgs.push('-x264-params', 'chroma-qp-offset=-2');
      const xi = fxArgs.indexOf('-x265-params');
      if (xi > 0) fxArgs[xi + 1] += ':cbqpoffs=-2:crqpoffs=-2';
      // effect stretches can be long: SVT-AV1 preset 6 instead of 4 is ~2.5x
      // faster and at CRF 15 visually the same
      const pi = fxArgs.indexOf('-preset');
      if (fxArgs.includes('libsvtav1') && pi > 0 && Number(fxArgs[pi + 1]) < 6) fxArgs[pi + 1] = '6';
    }

    // weights for progress
    const framesOf = (p) => (p.kind === 'gap' ? p.frames : p.kind === 'fx' ? p.n : p.n || p.b - p.a);
    const W = parts.map((p) => (p.kind === 'copy' ? 0.03 * (p.b - p.a) + 20 : p.kind === 'gap' ? 0.2 * p.frames : framesOf(p) * (p.kind === 'fx' ? 1.3 : 1) + 10));
    const audioW = Math.max(50, totalDur * 2);
    const muxW = Math.max(50, allFrames * 0.03 + totalDur);
    const totalW = W.reduce((a, b) => a + b, 0) + audioW + muxW;
    let doneW = 0;

    // Video parts run in parallel (short encodes don't keep all cores busy)
    const hw = s.mode === 'reencode' && /(nvenc|amf|qsv)$/.test(s.encoder || '');
    const conc = Math.max(1, Math.min(s.parallel || 4, hw ? 2 : Math.max(2, Math.floor(os.cpus().length / 6))));
    const files = new Array(parts.length);
    let fallbacks = 0;
    let reorder = 0; // largest B-frame reorder depth of any part
    let finished = 0;
    const running = new Set();
    const pool = {
      report: () => {
        let w = doneW;
        for (const c of running) w += c.w * (c.f || 0);
        const kinds = [...running].map((c) => c.kind);
        const what = kinds.includes('fx') ? 'rendering effects' : kinds.includes('encode') ? 're-encoding' : 'copying';
        this.progress(`Video: ${finished}/${parts.length} parts done${running.size ? ` (${what})` : ''}`, w / totalW);
      },
    };
    this.pool = pool;
    let next = 0;
    const worker = async (wid) => {
      while (next < parts.length) {
        this.check();
        const i = next++;
        const p = parts[i];
        const w = Object.create(this);
        w.wid = wid;
        w.curPart = { w: W[i], frames: framesOf(p), kind: p.kind, f: 0 };
        w.lastPk = null;
        running.add(w.curPart);
        pool.report();
        const out = path.join(this.tmp, `v${String(i).padStart(5, '0')}.${this.pf.ext}`);
        let gapFiles = null;
        if (p.kind === 'copy') {
          const ok = await w.copyPart(p, out);
          if (!ok) {
            if (s.mode === 'keyframe') throw new Error('Could not copy a segment losslessly. Try "Smart cut" or "Re-encode" mode.');
            fallbacks++;
            this.log(`Falling back to re-encoding frames ${p.a}-${p.b} of ${job.sources[p.src].info.name}`);
            await w.encodePart(p, out, encArgs);
          }
        } else if (p.kind === 'encode') {
          await w.encodePart(p, out, encArgs);
        } else if (p.kind === 'fx') {
          await w.fxPart(p, out, fxArgs);
        } else {
          gapFiles = await w.gapPart(p, out, p.still ? fxArgs : encArgs);
        }
        if (this.pf.fmt === 'mpegts') reorder = Math.max(reorder, (w.lastPk || await packetInfo(out, this.signal)).depth);
        files[i] = gapFiles || [{ file: out, dur: p.dur }];
        running.delete(w.curPart);
        doneW += W[i];
        finished++;
        pool.report();
      }
    };
    const workers = [];
    for (let k = 0; k < Math.min(conc, parts.length); k++) workers.push(worker(k));
    try { await Promise.all(workers); } catch (e) { next = parts.length; await Promise.allSettled(workers); throw e; }

    // Audio: every audible layer (linked camera audio, matched external mic,
    // free audio tracks) is assembled sample-exactly, then mixed into one track.
    const camTrackCount = Math.min(8, Math.max(0, ...srcIds.map((id) => job.sources[id].info.audio.length)));
    const au = job.audio || {};
    const muted = new Set(au.mutedCamTracks || []);
    const layers = [];
    for (let k = 0; k < camTrackCount; k++) if (!muted.has(k)) layers.push({ kind: 'cam', k, title: 'Camera' });
    const hasSync = job.sync && srcIds.some((id) => job.sync[id]);
    if (hasSync && au.external !== false) layers.push({ kind: 'ext', fill: muted.has(0) && au.fillGaps !== false, title: au.externalTitle || 'External audio' });
    for (const tr of job.free || []) if (tr.clips && tr.clips.length) layers.push({ kind: 'free', clips: tr.clips, title: tr.title || 'Audio' });
    const rawFiles = [];
    const SR = 48000;
    const trackInfo = [];
    const CH = 2;
    const layerFiles = [];
    const micro = s.microFades !== false;
    const linkedR = this.linkedRegions(items, SR, micro);
    const MF = Math.round(0.005 * SR);
    for (let li = 0; li < layers.length; li++) {
      const ly = layers[li];
      const raw = path.join(this.tmp, `a${li}.raw`);
      this.progress(`Audio ${li + 1}/${layers.length}`, doneW / totalW);
      if (ly.kind === 'free') {
        const R = [];
        if (micro) {
          for (const c of ly.clips) {
            const a = Math.round(c.start * SR), b = Math.round((c.start + c.dur) * SR);
            if (b - a > 4 * MF) R.push({ a, b: a + MF, g: (i) => (i - a + 1) / MF }, { a: b - MF, b, g: (i) => (b - i) / MF });
          }
        }
        await this.writeSegments(this.freeSegments(ly.clips, totalDur), raw, SR, CH, R);
      } else {
        await this.buildAudio(items, ly, raw, SR, CH, linkedR);
        const dl = this.dissolveLayer(items, ly, SR);
        if (dl) {
          const raw2 = path.join(this.tmp, `a${li}x.raw`);
          await this.writeSegments(dl.segs, raw2, SR, CH, dl.regions);
          layerFiles.push(raw2);
        }
      }
      layerFiles.push(raw);
      doneW += (audioW * 0.85) / layers.length;
    }
    if (layerFiles.length === 1) {
      rawFiles.push(layerFiles[0]);
      trackInfo.push({ CH, title: layers[0].title });
    } else if (layers.length === 1 && layerFiles.length > 1) {
      this.progress('Mixing audio', doneW / totalW);
      const mixed = path.join(this.tmp, 'mix.raw');
      await this.mixLayers(layerFiles, mixed);
      rawFiles.push(mixed);
      trackInfo.push({ CH, title: layers[0].title });
    } else if (layerFiles.length > 1) {
      this.progress('Mixing audio', doneW / totalW);
      const mixed = path.join(this.tmp, 'mix.raw');
      await this.mixLayers(layerFiles, mixed);
      rawFiles.push(mixed);
      trackInfo.push({ CH, title: 'Mix' });
    }
    doneW += audioW * 0.15 + (layers.length ? 0 : audioW * 0.85);

    // Concat + mux
    const list = path.join(this.tmp, 'list.ffconcat');
    const esc = (f) => f.replace(/\\/g, '/').replace(/'/g, "'\\''");
    await fs.promises.writeFile(list, 'ffconcat version 1.0\n' + files.flat().map((f) => `file '${esc(f.file)}'\nduration ${f.dur.toFixed(6)}\n`).join(''));
    const outCodec = outCodecOf(s, ref);
    const ext = path.extname(job.output).toLowerCase();
    const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-stats_period', '0.5', '-progress', 'pipe:1', '-y',
      '-f', 'concat', '-safe', '0', '-i', list];
    rawFiles.forEach((r, k) => args.push('-f', 'f32le', '-ar', String(SR), '-ac', String(trackInfo[k].CH), '-i', r));
    args.push('-map', '0:v:0');
    rawFiles.forEach((r, k) => args.push('-map', `${k + 1}:a:0`));
    args.push('-c:v', 'copy');
    if (reorder > 0) {
      // Parts are joined by their display times, but each brings its own decode
      // timestamps (B-frame delay, frames dropped before an open-GOP keyframe),
      // which can then go backwards at a joint. Give the whole stream one
      // consistent set: packet N decodes (reorder depth) frames before frame N.
      args.push('-bsf:v', `setts=pts=PTS:dts=min(PTS\\,STARTPTS+round((N-${reorder})*${s.fps.den}/(${s.fps.num}*TB)))`);
    }
    const ac = s.audioCodec || 'aac';
    if (rawFiles.length) {
      if (ac === 'flac' && ext !== '.mp4' && ext !== '.mov') args.push('-c:a', 'flac');
      else if (ac === 'pcm' && (ext === '.mkv' || ext === '.mov')) args.push('-c:a', 'pcm_s16le');
      else args.push('-c:a', 'aac', '-b:a', `${s.audioBitrate || 320}k`);
    }
    trackInfo.forEach((t, k) => { if (t.title) args.push(`-metadata:s:a:${k}`, `title=${t.title}`, `-metadata:s:a:${k}`, `handler_name=${t.title}`); });
    if (outCodec === 'hevc' && (ext === '.mp4' || ext === '.mov')) args.push('-tag:v', 'hvc1');
    if (ext === '.mp4' || ext === '.mov') args.push('-movflags', '+faststart');
    args.push(job.output);
    this.progress('Joining parts', doneW / totalW);
    await run('ffmpeg', args, {
      signal: this.signal,
      onStdout: (d) => {
        const m = /out_time_us=(\d+)/g;
        let mm, last = null;
        const str = d.toString();
        while ((mm = m.exec(str))) last = mm;
        if (last) this.progress('Joining parts', (doneW + muxW * Math.min(1, Number(last[1]) / 1e6 / totalDur)) / totalW);
      },
    });
    this.progress('Done', 1);
    return {
      output: job.output,
      seconds: (Date.now() - t0) / 1000,
      parts: parts.length,
      encodedFrames: encFrames,
      fxFrames,
      totalFrames: allFrames,
      fallbacks,
      duration: totalDur,
    };
  }
}

async function runExport(job, opts) {
  const ex = new Exporter(job, opts);
  try {
    return await ex.exec();
  } finally {
    if (!job.keepTemp) await fs.promises.rm(job.tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { plan, planSummary, normalizeItems, runExport, smartEncoderArgs, reencodeArgs };
