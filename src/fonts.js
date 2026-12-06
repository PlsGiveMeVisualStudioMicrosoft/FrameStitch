'use strict';
// Font files: reads family / style / weight from TrueType, OpenType, TTC
// (first face), WOFF and WOFF2 files, and lists the fonts installed on the system.
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');

const FONT_EXT = /\.(ttf|otf|ttc|otc|woff2?)$/i;

function tag(buf, o) { return buf.toString('latin1', o, o + 4); }

// Read [offset, offset+len) of a file (or a Buffer)
function reader(src) {
  if (Buffer.isBuffer(src)) return { read: (o, n) => src.subarray(o, o + n), size: src.length, close() {} };
  const fd = fs.openSync(src, 'r');
  const size = fs.fstatSync(fd).size;
  return {
    size,
    read(o, n) {
      n = Math.max(0, Math.min(n, size - o));
      const b = Buffer.alloc(n);
      fs.readSync(fd, b, 0, n, o);
      return b;
    },
    close() { fs.closeSync(fd); },
  };
}

// table tag -> Buffer for the tables we need
function sfntTables(r, base, want) {
  const head = r.read(base, 12);
  const n = head.readUInt16BE(4);
  const dir = r.read(base + 12, n * 16);
  const out = {};
  for (let i = 0; i < n; i++) {
    const t = tag(dir, i * 16);
    if (!want.includes(t)) continue;
    const off = dir.readUInt32BE(i * 16 + 8), len = dir.readUInt32BE(i * 16 + 12);
    if (len > 8 * 1024 * 1024) continue;
    out[t] = r.read(off, len);
  }
  return out;
}

function woffTables(r, want) {
  const h = r.read(0, 44);
  const n = h.readUInt16BE(12);
  const dir = r.read(44, n * 20);
  const out = {};
  for (let i = 0; i < n; i++) {
    const t = tag(dir, i * 20);
    if (!want.includes(t)) continue;
    const off = dir.readUInt32BE(i * 20 + 4), comp = dir.readUInt32BE(i * 20 + 8), orig = dir.readUInt32BE(i * 20 + 12);
    const data = r.read(off, comp);
    out[t] = comp < orig ? zlib.inflateSync(data) : data;
  }
  return out;
}

const WOFF2_TAGS = ['cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm', 'glyf', 'loca', 'prep', 'CFF ', 'VORG', 'EBDT', 'EBLC', 'gasp', 'hdmx', 'kern', 'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE', 'GDEF', 'GPOS', 'GSUB', 'EBSC', 'JSTF', 'MATH', 'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar', 'bdat', 'bloc', 'bsln', 'cvar', 'fdsc', 'feat', 'fmtx', 'fvar', 'gvar', 'hsty', 'just', 'lcar', 'mort', 'morx', 'opbd', 'prop', 'trak', 'Zapf', 'Silf', 'Glat', 'Gloc', 'Feat', 'Sill'];

function woff2Tables(r, want) {
  const buf = r.read(0, r.size);
  const n = buf.readUInt16BE(12);
  const compLen = buf.readUInt32BE(20);
  let p = 48;
  const base128 = () => {
    let v = 0;
    for (let i = 0; i < 5; i++) { const b = buf[p++]; v = v * 128 + (b & 0x7f); if (!(b & 0x80)) return v; }
    throw new Error('bad woff2');
  };
  const entries = [];
  for (let i = 0; i < n; i++) {
    const flags = buf[p++];
    let t;
    if ((flags & 0x3f) === 63) { t = tag(buf, p); p += 4; } else t = WOFF2_TAGS[flags & 0x3f];
    const ver = flags >> 6;
    const orig = base128();
    const transformed = (t === 'glyf' || t === 'loca') ? ver !== 3 : ver !== 0;
    const len = transformed ? base128() : orig;
    entries.push({ t, len });
  }
  if (tag(buf, 4) === 'ttcf') throw new Error('WOFF2 font collections are not supported');
  const data = zlib.brotliDecompressSync(buf.subarray(p, p + compLen));
  const out = {};
  let off = 0;
  for (const e of entries) {
    if (want.includes(e.t)) out[e.t] = data.subarray(off, off + e.len);
    off += e.len;
  }
  return out;
}

function nameOf(name, ids) {
  if (!name || name.length < 6) return '';
  const count = name.readUInt16BE(2), strOff = name.readUInt16BE(4);
  let best = null, bestScore = -1;
  for (const id of ids) {
    for (let i = 0; i < count; i++) {
      const o = 6 + i * 12;
      if (o + 12 > name.length) break;
      const plat = name.readUInt16BE(o), enc = name.readUInt16BE(o + 2), lang = name.readUInt16BE(o + 4), nid = name.readUInt16BE(o + 6);
      if (nid !== id) continue;
      const len = name.readUInt16BE(o + 8), so = strOff + name.readUInt16BE(o + 10);
      let score = -1, str = '';
      if (plat === 3 && (enc === 1 || enc === 10 || enc === 0)) {
        const b = Buffer.from(name.subarray(so, so + len));
        b.swap16();
        str = b.toString('utf16le');
        score = lang === 0x409 ? 3 : 2;
      } else if (plat === 0) {
        const b = Buffer.from(name.subarray(so, so + len));
        if (b.length % 2 === 0) { b.swap16(); str = b.toString('utf16le'); score = 1; }
      } else if (plat === 1 && enc === 0) { str = name.toString('latin1', so, so + len); score = 0; }
      if (score > bestScore && str) { best = str; bestScore = score; }
    }
    if (best) return best.replace(/\0/g, '').trim();
  }
  return '';
}

// { family, style, full, weight, italic, wght: [min, max] | null }
function parseFont(src) {
  const r = reader(src);
  try {
    const want = ['name', 'OS/2', 'head', 'fvar'];
    const sig = r.read(0, 4);
    const s = tag(sig, 0);
    let t;
    if (s === 'wOFF') t = woffTables(r, want);
    else if (s === 'wOF2') t = woff2Tables(r, want);
    else if (s === 'ttcf') { const h = r.read(0, 16); t = sfntTables(r, h.readUInt32BE(12), want); }
    else if (s === 'OTTO' || sig.readUInt32BE(0) === 0x00010000 || s === 'true') t = sfntTables(r, 0, want);
    else throw new Error('not a font file');
    const family = nameOf(t.name, [16, 1]);
    const style = nameOf(t.name, [17, 2]) || 'Regular';
    const full = nameOf(t.name, [4]) || `${family} ${style}`;
    let weight = 400, italic = /italic|oblique/i.test(style);
    if (t['OS/2'] && t['OS/2'].length >= 64) {
      weight = t['OS/2'].readUInt16BE(4) || 400;
      const sel = t['OS/2'].readUInt16BE(62);
      italic = !!(sel & 1) || !!(sel & 0x200) || italic;
    } else if (t.head && t.head.length >= 46) italic = !!(t.head.readUInt16BE(44) & 2) || italic;
    if (weight < 100) weight *= 100; // some old fonts use 1-9
    let wght = null;
    if (t.fvar && t.fvar.length >= 16) {
      const axesOff = t.fvar.readUInt16BE(4), nAxes = t.fvar.readUInt16BE(8), size = t.fvar.readUInt16BE(10);
      for (let i = 0; i < nAxes; i++) {
        const o = axesOff + i * size;
        if (tag(t.fvar, o) === 'wght') wght = [t.fvar.readInt32BE(o + 4) / 65536, t.fvar.readInt32BE(o + 12) / 65536];
      }
    }
    return { family: family || (typeof src === 'string' ? path.basename(src).replace(FONT_EXT, '') : 'Font'), style, full, weight: Math.max(1, Math.min(1000, weight)), italic, wght };
  } finally { r.close(); }
}

function systemFontDirs() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    return [path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts'), process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Windows', 'Fonts')].filter(Boolean);
  }
  if (process.platform === 'darwin') return ['/System/Library/Fonts', '/Library/Fonts', path.join(home, 'Library', 'Fonts')];
  return ['/usr/share/fonts', '/usr/local/share/fonts', path.join(home, '.fonts'), path.join(home, '.local', 'share', 'fonts')];
}

function walk(dir, out, depth = 0) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && depth < 4) walk(p, out, depth + 1);
    else if (FONT_EXT.test(e.name)) out.push(p);
  }
}

// Installed fonts. `cache` is { path: { size, mtime, info } } and is updated.
function listSystemFonts(cache = {}) {
  const files = [];
  for (const d of systemFontDirs()) walk(d, files);
  const out = [];
  const seen = new Set();
  for (const f of files) {
    if (seen.has(f.toLowerCase())) continue;
    seen.add(f.toLowerCase());
    let st;
    try { st = fs.statSync(f); } catch (_) { continue; }
    let c = cache[f];
    if (!c || c.size !== st.size || c.mtime !== st.mtimeMs) {
      let info = null;
      try { info = parseFont(f); } catch (_) { info = null; }
      c = cache[f] = { size: st.size, mtime: st.mtimeMs, info };
    }
    if (c.info && c.info.family) out.push({ path: f, ...c.info });
  }
  for (const k of Object.keys(cache)) if (!seen.has(k.toLowerCase())) delete cache[k];
  out.sort((a, b) => a.family.localeCompare(b.family) || a.weight - b.weight || (a.italic ? 1 : 0) - (b.italic ? 1 : 0));
  return out;
}

module.exports = { parseFont, listSystemFonts, FONT_EXT };
