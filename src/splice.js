'use strict';
// Makes a stream-copied H.264/HEVC stretch that starts at an open-GOP (non-IDR)
// keyframe safe to join after other video ("splicing"):
//  - H.264: the first I-frame is rewritten into an IDR frame and the frame_num /
//    pic_order_cnt_lsb of every following frame are renumbered to match. Only a
//    few slice-header bits change; the picture data is copied byte for byte, so
//    every frame decodes exactly as in the original.
//  - HEVC: the CRA picture is marked as a BLA picture, HEVC's own splice
//    point, so decoders start a fresh sequence there.
// Works on the MPEG-TS parts written by the exporter (one PES = one frame) and
// streams the file, so multi-GB parts are fine.
const fs = require('fs');

// ---- bits -----------------------------------------------------------------------
function unescape(b) { // remove emulation prevention bytes (00 00 03 -> 00 00)
  const out = Buffer.allocUnsafe(b.length);
  let o = 0, z = 0;
  for (let i = 0; i < b.length; i++) {
    const v = b[i];
    if (z >= 2 && v === 3) { z = 0; continue; }
    out[o++] = v;
    z = v === 0 ? z + 1 : 0;
  }
  return out.subarray(0, o);
}
function escape(b) {
  const out = Buffer.allocUnsafe(b.length + (b.length >> 1) + 4);
  let o = 0, z = 0;
  for (let i = 0; i < b.length; i++) {
    const v = b[i];
    if (z >= 2 && v <= 3) { out[o++] = 3; z = 0; }
    out[o++] = v;
    z = v === 0 ? z + 1 : 0;
  }
  return out.subarray(0, o);
}
class BitReader {
  constructor(buf, pos = 0) { this.b = buf; this.p = pos; }
  u(n) {
    let v = 0;
    for (let i = 0; i < n; i++) {
      if (this.p >= this.b.length * 8) throw new Error('slice header runs past the end of the NAL');
      v = v * 2 + ((this.b[this.p >> 3] >> (7 - (this.p & 7))) & 1); this.p++;
    }
    return v;
  }
  ue() { let z = 0; while (this.u(1) === 0) { z++; if (z > 31) throw new Error('bad exp-Golomb code'); } return 2 ** z - 1 + this.u(z); }
  se() { const k = this.ue(); return k & 1 ? (k + 1) / 2 : -(k / 2); }
}
class BitWriter {
  constructor(size) { this.b = Buffer.alloc(size); this.p = 0; }
  u(n, v) { for (let i = n - 1; i >= 0; i--) { if (Math.floor(v / 2 ** i) & 1) this.b[this.p >> 3] |= 0x80 >> (this.p & 7); this.p++; } }
  ue(v) { const x = v + 1; const n = Math.floor(Math.log2(x)); this.u(n, 0); this.u(n + 1, x); }
  se(v) { this.ue(v > 0 ? 2 * v - 1 : -2 * v); }
  bytes() { return this.b.subarray(0, (this.p + 7) >> 3); }
}
function writeBits(buf, pos, n, v) { // overwrite n bits at bit position pos
  for (let i = n - 1; i >= 0; i--, pos++) {
    const m = 0x80 >> (pos & 7);
    if (Math.floor(v / 2 ** i) & 1) buf[pos >> 3] |= m; else buf[pos >> 3] &= ~m;
  }
}

// ---- Annex B ----------------------------------------------------------------------
const SC = Buffer.from([0, 0, 1]);
function splitNals(es) { // -> [{ start (incl. start code), hdr (NAL header offset), end }]
  const out = [];
  let sc = es.indexOf(SC);
  while (sc >= 0) {
    const hdr = sc + 3;
    const next = es.indexOf(SC, hdr);
    let end = next < 0 ? es.length : next;
    while (end > hdr && es[end - 1] === 0) end--; // next 4-byte start code / trailing zeros
    out.push({ start: sc > 0 && es[sc - 1] === 0 ? sc - 1 : sc, hdr, end });
    sc = next;
  }
  return out;
}
// Unescaped copy of the start of a NAL (enough for a slice header), plus the
// untouched escaped rest. The split point never falls inside an escape sequence.
function nalHead(es, hdr, end, len = 64) {
  let k = Math.min(end, hdr + len);
  while (k < end && (es[k - 1] === 0 || es[k - 2] === 0)) k++;
  return { rb: unescape(es.subarray(hdr, k)), rest: es.subarray(k, end) };
}

// ---- H.264 -------------------------------------------------------------------------
const HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);
function parseSps(rb) {
  const r = new BitReader(rb, 8);
  const profile = r.u(8); r.u(8); r.u(8);
  const id = r.ue();
  let sepColour = 0, cf = 1;
  if (HIGH_PROFILES.has(profile)) {
    cf = r.ue();
    if (cf === 3) sepColour = r.u(1);
    r.ue(); r.ue(); r.u(1);
    if (r.u(1)) {
      for (let i = 0; i < (cf !== 3 ? 8 : 12); i++) {
        if (!r.u(1)) continue;
        const size = i < 6 ? 16 : 64;
        let last = 8, next = 8;
        for (let j = 0; j < size; j++) {
          if (next !== 0) next = (last + r.se() + 256) % 256;
          last = next === 0 ? last : next;
        }
      }
    }
  }
  const log2Fn = r.ue() + 4;
  const pocType = r.ue();
  let log2Poc = 0, dpocZero = 0;
  if (pocType === 0) log2Poc = r.ue() + 4;
  else if (pocType === 1) { dpocZero = r.u(1); r.se(); r.se(); const nc = r.ue(); for (let i = 0; i < nc; i++) r.se(); }
  r.ue(); r.u(1); r.ue(); r.ue();
  const frameMbsOnly = r.u(1);
  return { id, sepColour, chromaArrayType: sepColour ? 0 : cf, log2Fn, pocType, log2Poc, dpocZero, frameMbsOnly };
}
function parsePps(rb) {
  const r = new BitReader(rb, 8);
  const id = r.ue(), spsId = r.ue();
  const cabac = r.u(1), bottomPoc = r.u(1);
  if (r.ue() > 0) return { id, spsId, unsupported: true }; // slice groups (FMO)
  const nL0 = r.ue() + 1, nL1 = r.ue() + 1;
  const weightedPred = r.u(1), weightedBipred = r.u(2);
  r.se(); r.se(); r.se();
  const deblockCtl = r.u(1); r.u(1);
  const redundant = r.u(1);
  return { id, spsId, cabac, bottomPoc, nL0, nL1, weightedPred, weightedBipred, deblockCtl, redundant };
}

// Slice header up to (and including) the picture order count fields.
function sliceHead(rb, spsMap, ppsMap) {
  const r = new BitReader(rb, 8);
  const h = { firstMb: r.ue(), sliceType: r.ue(), ppsId: r.ue() };
  const pps = ppsMap.get(h.ppsId);
  if (!pps) throw new Error('slice refers to a missing PPS');
  if (pps.unsupported) throw new Error('H.264 slice groups are not supported');
  const sps = spsMap.get(pps.spsId);
  if (!sps) throw new Error('slice refers to a missing SPS');
  h.pps = pps; h.sps = sps;
  if (sps.sepColour) h.colourPlane = r.u(2);
  h.fnPos = r.p; h.frameNum = r.u(sps.log2Fn);
  if (!sps.frameMbsOnly && r.u(1)) throw new Error('interlaced (field) H.264 is not supported');
  if ((rb[0] & 0x1f) === 5) r.ue(); // idr_pic_id
  if (sps.pocType === 0) {
    h.pocPos = r.p; h.pocLsb = r.u(sps.log2Poc);
    if (pps.bottomPoc) h.dPocBottom = r.se();
  } else if (sps.pocType === 1 && !sps.dpocZero) {
    h.dPoc0 = r.se();
    if (pps.bottomPoc) h.dPoc1 = r.se();
  }
  if (pps.redundant) h.redundant = r.ue();
  h.r = r;
  return h;
}

// The rest of a slice header after sliceHead(): where dec_ref_pic_marking is,
// its MMCO operations, and where the slice data starts.
function parseRest(rb, h) {
  const { sps, pps, r } = h;
  const st = h.sliceType % 5; // 0 P, 1 B, 2 I, 3 SP, 4 SI
  const refIdc = (rb[0] >> 5) & 3;
  const idr = (rb[0] & 0x1f) === 5;
  if (st === 1) r.u(1); // direct_spatial_mv_pred_flag
  let n0 = pps.nL0, n1 = pps.nL1;
  if (st === 0 || st === 1 || st === 3) { if (r.u(1)) { n0 = r.ue() + 1; if (st === 1) n1 = r.ue() + 1; } }
  const listMod = () => { if (r.u(1)) for (;;) { const idc = r.ue(); if (idc === 3) break; if (idc > 5) throw new Error('bad reference list modification'); r.ue(); } };
  if (st !== 2 && st !== 4) { listMod(); if (st === 1) listMod(); }
  if ((pps.weightedPred && (st === 0 || st === 3)) || (pps.weightedBipred === 1 && st === 1)) {
    const cat = sps.chromaArrayType;
    r.ue(); if (cat) r.ue();
    const table = (n) => { for (let i = 0; i < n; i++) { if (r.u(1)) { r.se(); r.se(); } if (cat && r.u(1)) { r.se(); r.se(); r.se(); r.se(); } } };
    table(n0); if (st === 1) table(n1);
  }
  const markStart = r.p;
  let ops = null;
  if (refIdc) {
    if (idr) { r.u(1); r.u(1); } else if (r.u(1)) {
      ops = [];
      for (;;) {
        const op = r.ue();
        if (op === 0) break;
        const o = [op];
        if (op === 1 || op === 2 || op === 3 || op === 4 || op === 6) o.push(r.ue());
        if (op === 3) o.push(r.ue());
        if (op > 6) throw new Error('bad reference marking');
        ops.push(o);
      }
    }
  }
  const markEnd = r.p;
  if (pps.cabac && st !== 2 && st !== 4) r.ue(); // cabac_init_idc
  r.se(); // slice_qp_delta
  if (st === 3 || st === 4) { if (st === 3) r.u(1); r.se(); }
  if (pps.deblockCtl && r.ue() !== 1) { r.se(); r.se(); }
  const hdrEnd = r.p;
  if (pps.cabac) { while (r.p & 7) { if (!r.u(1)) throw new Error('bad CABAC alignment'); } }
  return { markStart, markEnd, ops, hdrEnd, dataStart: r.p };
}

function copyBits(w, rb, from, to) { for (let p = from; p < to; p++) w.u(1, (rb[p >> 3] >> (7 - (p & 7))) & 1); }

// Append the rest of the slice header (from markEnd) and the slice data.
function finishSlice(w, rb, t, cabac) {
  copyBits(w, rb, t.markEnd, t.hdrEnd);
  if (cabac) { // CABAC slice data starts byte aligned: re-align and copy its bytes
    while (w.p & 7) w.u(1, 1);
    return Buffer.concat([w.bytes(), rb.subarray(t.dataStart >> 3)]);
  }
  // CAVLC: copy the remaining bits up to the stop bit, then terminate again
  let last = rb.length * 8 - 1;
  while (last >= t.dataStart && !((rb[last >> 3] >> (7 - (last & 7))) & 1)) last--;
  copyBits(w, rb, t.dataStart, last);
  w.u(1, 1);
  return w.bytes();
}

// Rewrite a non-IDR I slice (unescaped, incl. NAL header byte) as an IDR slice.
function sliceToIdr(rb, h) {
  const { sps, pps } = h;
  if (h.sliceType % 5 !== 2) throw new Error('the keyframe has non-intra slices');
  if (!((rb[0] >> 5) & 3)) throw new Error('the keyframe is not a reference picture');
  const t = parseRest(rb, h);
  const w = new BitWriter(rb.length + 64);
  w.u(8, (rb[0] & 0x60) | 5);                 // nal_unit_type 5 (IDR), same nal_ref_idc
  w.ue(h.firstMb); w.ue(h.sliceType); w.ue(h.ppsId);
  if (sps.sepColour) w.u(2, h.colourPlane);
  w.u(sps.log2Fn, 0);                         // frame_num 0
  if (!sps.frameMbsOnly) w.u(1, 0);           // field_pic_flag
  w.ue(0);                                    // idr_pic_id
  if (sps.pocType === 0) { w.u(sps.log2Poc, 0); if (pps.bottomPoc) w.se(h.dPocBottom); }
  else if (sps.pocType === 1 && !sps.dpocZero) { w.se(h.dPoc0); if (pps.bottomPoc) w.se(h.dPoc1); }
  if (pps.redundant) w.ue(h.redundant);
  w.u(1, 0); w.u(1, 0);                       // no_output_of_prior_pics_flag, long_term_reference_flag
  return finishSlice(w, rb, t, pps.cabac);
}

// Drop MMCO operations that refer to pictures from before the new IDR (they
// don't exist any more). `k` is the current picture's number since the IDR.
// Returns null when nothing needs to change.
function dropOldMmco(rb, h, k) {
  const t = parseRest(rb, h);
  if (!t.ops) return null;
  const gone = (o) => (o[0] === 1 || o[0] === 3) && k - (o[1] + 1) < 0;
  if (!t.ops.some(gone)) return null;
  const keep = t.ops.filter((o) => !gone(o));
  const w = new BitWriter(rb.length + 64);
  copyBits(w, rb, 0, t.markStart);
  if (keep.length) {
    w.u(1, 1);
    for (const o of keep) for (const v of o) w.ue(v);
    w.ue(0);
  } else w.u(1, 0); // sliding window: same result, since the old pictures are gone
  return finishSlice(w, rb, t, h.pps.cabac);
}

class H264Splicer {
  constructor() { this.sps = new Map(); this.pps = new Map(); this.au = 0; this.done = false; this.skip = false; }
  // es: one access unit (Annex B). Returns the rewritten access unit.
  process(es) {
    if (this.done) return es;
    const nals = splitNals(es);
    let isRef = false, hasIdr = false;
    for (const nl of nals) {
      const type = es[nl.hdr] & 0x1f;
      if (type === 7 || type === 8) {
        const rb = unescape(es.subarray(nl.hdr, nl.end));
        if (type === 7) { const x = parseSps(rb); this.sps.set(x.id, x); } else { const x = parsePps(rb); this.pps.set(x.id, x); }
      } else if (type === 5) hasIdr = true;
      else if (type === 1 && (es[nl.hdr] >> 5) & 3) isRef = true;
    }
    if (hasIdr) { // an IDR: numbering restarts here anyway
      if (this.au === 0) this.skip = true;
      this.done = true;
      return es;
    }
    const first = this.au === 0;
    const fn = first ? 0 : (this.prevRefFn + 1) % this.maxFn;
    const parts = [];
    let sliced = false;
    for (const nl of nals) {
      const type = es[nl.hdr] & 0x1f;
      if (type !== 1) { parts.push(es.subarray(nl.start, nl.end)); continue; }
      parts.push(es.subarray(nl.start, nl.hdr));
      if (first) {
        const rb = unescape(es.subarray(nl.hdr, nl.end));
        const h = sliceHead(rb, this.sps, this.pps);
        if (!sliced) {
          this.maxFn = 2 ** h.sps.log2Fn;
          this.maxPoc = 2 ** (h.sps.log2Poc || 4);
          this.pocLsb0 = h.pocLsb || 0;
        }
        parts.push(escape(sliceToIdr(rb, h)));
      } else {
        // reference pictures soon after the IDR may still unmark pictures from
        // before it (MMCO); those need the whole header
        const full = isRef && this.refs < this.maxFn && ((es[nl.hdr] >> 5) & 3);
        const { rb, rest } = full ? { rb: unescape(es.subarray(nl.hdr, nl.end)), rest: null } : nalHead(es, nl.hdr, nl.end);
        const h = sliceHead(rb, this.sps, this.pps);
        writeBits(rb, h.fnPos, h.sps.log2Fn, fn);
        if (h.sps.pocType === 0) writeBits(rb, h.pocPos, h.sps.log2Poc, (((h.pocLsb - this.pocLsb0) % this.maxPoc) + this.maxPoc) % this.maxPoc);
        if (full) parts.push(escape(dropOldMmco(rb, h, this.refs) || rb));
        else parts.push(escape(rb), rest);
      }
      sliced = true;
    }
    if (!sliced) { if (first) throw new Error('the first frame has no slices'); return es; }
    if (first || isRef) { this.prevRefFn = fn; this.refs = (this.refs || 0) + 1; }
    this.au++;
    return Buffer.concat(parts);
  }
}

class HevcSplicer {
  constructor() { this.done = false; this.skip = false; }
  // A CRA picture becomes a BLA picture (only the NAL unit type changes; both
  // have the same slice header). BLA is HEVC's splice point: it starts a new
  // sequence, its POC restarts, and the pictures before it are still output.
  process(es) {
    if (this.done) return es;
    this.done = true;
    const nals = splitNals(es);
    const types = nals.map((nl) => (es[nl.hdr] >> 1) & 0x3f);
    const irap = types.find((t) => t >= 16 && t <= 23);
    if (irap == null) throw new Error('the first frame is not a keyframe');
    if (irap !== 21) { this.skip = true; return es; } // IDR or BLA already
    const out = Buffer.from(es);
    nals.forEach((nl, i) => { if (types[i] === 21) out[nl.hdr] = (out[nl.hdr] & 0x81) | (16 << 1); }); // CRA_NUT -> BLA_W_LP
    return out;
  }
}

// ---- MPEG-TS -------------------------------------------------------------------------
function videoPidFromPmt(pkt, p) {
  const secLen = ((pkt[p + 1] & 0x0f) << 8) | pkt[p + 2];
  const infoLen = ((pkt[p + 10] & 0x0f) << 8) | pkt[p + 11];
  let q = p + 12 + infoLen;
  const end = Math.min(184, p + 3 + secLen - 4);
  while (q + 5 <= end) {
    const type = pkt[q], pid = ((pkt[q + 1] & 0x1f) << 8) | pkt[q + 2];
    if (type === 0x1b || type === 0x24) return pid;
    q += 5 + (((pkt[q + 3] & 0x0f) << 8) | pkt[q + 4]);
  }
  return -1;
}

// Split a PES into TS packets (written into one buffer).
function packetize(pes, pid, cc, pcr, rai) {
  const out = Buffer.alloc((Math.ceil((pes.length + 8) / 176) + 1) * 188, 0xff);
  let off = 0, o = 0, first = true;
  while (off < pes.length) {
    cc.v = (cc.v + 1) & 15;
    out[o] = 0x47; out[o + 1] = (first ? 0x40 : 0) | ((pid >> 8) & 0x1f); out[o + 2] = pid & 0xff;
    let afLen = 0; // adaptation field bytes incl. its length byte
    if (first && (pcr || rai)) afLen = pcr ? 8 : 2;
    const take = Math.min(184 - afLen, pes.length - off);
    if (take < 184 - afLen) afLen = 184 - take; // stuffing
    out[o + 3] = (afLen ? 0x30 : 0x10) | cc.v;
    if (afLen) {
      out[o + 4] = afLen - 1;
      if (afLen > 1) {
        out[o + 5] = (first && rai ? 0x40 : 0) | (first && pcr ? 0x10 : 0);
        if (first && pcr) pcr.copy(out, o + 6);
      }
    }
    pes.copy(out, o + 4 + afLen, off, off + take);
    off += take; o += 188; first = false;
  }
  return out.subarray(0, o);
}

const CHUNK = 188 * 21845; // ~4 MB

// Rewrites `file` in place. Returns false (file untouched) if it already starts
// with an IDR picture, true if it was rewritten. Throws if the stream can't be
// spliced (the caller then re-encodes that stretch instead).
async function spliceTs(file, codec, { signal, onProgress } = {}) {
  const splicer = codec === 'h264' ? new H264Splicer() : codec === 'hevc' ? new HevcSplicer() : null;
  if (!splicer) return false;
  const tmp = `${file}.splice`;
  const rh = await fs.promises.open(file, 'r');
  const size = (await rh.stat()).size || 1;
  let wh = null;
  let keep = false;
  try {
    wh = await fs.promises.open(tmp, 'w');
    let pmtPid = -1, vPid = -1;
    const cc = { v: -1 };
    let pes = null; // { pcr, rai, chunks }
    let pass = false; // splicer finished: copy video packets, only renumbering continuity counters
    let pos = 0;
    let out = [];
    const flush = () => {
      if (!pes) return;
      const buf = pes.chunks.length === 1 ? pes.chunks[0] : Buffer.concat(pes.chunks);
      if (buf.length < 9 || buf[0] !== 0 || buf[1] !== 0 || buf[2] !== 1) throw new Error('bad PES packet');
      const hl = 9 + buf[8];
      const body = buf.subarray(hl);
      const es = splicer.process(body);
      const { pcr, rai } = pes;
      pes = null;
      if (splicer.skip) return;
      let whole = buf;
      if (es !== body) {
        const hdr = Buffer.from(buf.subarray(0, hl));
        if (hdr.readUInt16BE(4) !== 0) { const len = hl - 6 + es.length; hdr.writeUInt16BE(len <= 0xffff ? len : 0, 4); }
        whole = Buffer.concat([hdr, es]);
      }
      out.push(packetize(whole, vPid, cc, pcr, rai));
    };
    for (;;) {
      if (signal && signal.aborted) throw new Error('Cancelled');
      const buf = Buffer.allocUnsafe(CHUNK);
      const { bytesRead } = await rh.read(buf, 0, CHUNK, pos);
      if (!bytesRead) break;
      if (bytesRead % 188) throw new Error('not an MPEG-TS file');
      pos += bytesRead;
      for (let o = 0; o < bytesRead; o += 188) {
        const pkt = buf.subarray(o, o + 188);
        if (pkt[0] !== 0x47) throw new Error('lost MPEG-TS sync');
        const pid = ((pkt[1] & 0x1f) << 8) | pkt[2];
        const afc = (pkt[3] >> 4) & 3;
        if (pid !== vPid) {
          if (vPid < 0 && (pkt[1] & 0x40) && (afc & 1)) {
            let p = 4;
            if (afc & 2) p += 1 + pkt[4];
            p += 1 + pkt[p]; // pointer field
            if (pid === 0) pmtPid = ((pkt[p + 10] & 0x1f) << 8) | pkt[p + 11];
            else if (pid === pmtPid) vPid = videoPidFromPmt(pkt, p);
          }
          out.push(pkt);
          continue;
        }
        if (pass) {
          if (afc & 1) cc.v = (cc.v + 1) & 15;
          pkt[3] = (pkt[3] & 0xf0) | (cc.v & 15);
          out.push(pkt);
          continue;
        }
        let p = 4, pcr = null, rai = false;
        if (afc & 2) {
          const al = pkt[4];
          if (al > 0) { rai = !!(pkt[5] & 0x40); if (pkt[5] & 0x10) pcr = Buffer.from(pkt.subarray(6, 12)); }
          p += 1 + al;
        }
        if (!(afc & 1) || p >= 188) continue; // adaptation field only
        if (pkt[1] & 0x40) {
          flush();
          if (splicer.skip) return false;
          if (splicer.done) { pass = true; o -= 188; continue; } // redo this packet in pass-through mode
          pes = { pcr, rai, chunks: [] };
        } else if (pes && pcr && !pes.pcr) pes.pcr = pcr;
        if (pes) pes.chunks.push(pkt.subarray(p, 188));
      }
      if (out.length) { const b = out.length === 1 ? out[0] : Buffer.concat(out); out = []; await wh.write(b); }
      if (onProgress) onProgress(pos / size);
    }
    flush();
    if (splicer.skip) return false;
    if (out.length) await wh.write(Buffer.concat(out));
    if (vPid < 0) throw new Error('no video stream in the MPEG-TS part');
    keep = true;
  } finally {
    await rh.close();
    if (wh) await wh.close();
    if (!keep) await fs.promises.unlink(tmp).catch(() => {});
  }
  await fs.promises.rename(tmp, file);
  return true;
}

module.exports = { spliceTs, H264Splicer, HevcSplicer, splitNals, unescape, escape };
