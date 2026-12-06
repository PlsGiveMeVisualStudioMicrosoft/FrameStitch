'use strict';
// Minimal ZIP extractor (store + deflate, no ZIP64) used to unpack the FFmpeg
// download without relying on external tools.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

async function unzip(zipFile, destDir, { filter } = {}) {
  const fd = await fs.promises.open(zipFile, 'r');
  try {
    const { size } = await fd.stat();
    // End of central directory record: last 22..65557 bytes
    const tailLen = Math.min(size, 65557);
    const tail = Buffer.alloc(tailLen);
    await fd.read(tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('Not a zip file');
    const count = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOff = tail.readUInt32LE(eocd + 16);
    if (cdOff === 0xffffffff || count === 0xffff) throw new Error('ZIP64 archives are not supported');
    const cd = Buffer.alloc(cdSize);
    await fd.read(cd, 0, cdSize, cdOff);
    const written = [];
    let p = 0;
    for (let n = 0; n < count; n++) {
      if (cd.readUInt32LE(p) !== 0x02014b50) throw new Error('Bad central directory');
      const method = cd.readUInt16LE(p + 10);
      const csize = cd.readUInt32LE(p + 20);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      const localOff = cd.readUInt32LE(p + 42);
      const name = cd.toString('utf8', p + 46, p + 46 + nameLen).replace(/\\/g, '/');
      p += 46 + nameLen + extraLen + commentLen;
      if (name.endsWith('/')) continue;
      if (filter && !filter(name)) continue;
      const out = path.resolve(destDir, name);
      if (!out.startsWith(path.resolve(destDir) + path.sep)) throw new Error(`Unsafe path in zip: ${name}`);
      const lh = Buffer.alloc(30);
      await fd.read(lh, 0, 30, localOff);
      if (lh.readUInt32LE(0) !== 0x04034b50) throw new Error('Bad local header');
      const dataOff = localOff + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
      const data = Buffer.alloc(csize);
      await fd.read(data, 0, csize, dataOff);
      let content;
      if (method === 0) content = data;
      else if (method === 8) content = zlib.inflateRawSync(data);
      else throw new Error(`Unsupported zip compression (${method}) for ${name}`);
      await fs.promises.mkdir(path.dirname(out), { recursive: true });
      await fs.promises.writeFile(out, content);
      written.push(out);
    }
    return written;
  } finally {
    await fd.close();
  }
}

module.exports = { unzip };
