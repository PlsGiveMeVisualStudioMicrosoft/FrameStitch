// Reverses frames [a, b) of a video file into a new file. The video is decoded
// in small chunks from the end (each reversed in memory, so long clips don't
// fill the RAM) and fed into one continuous encode with the same settings smart
// cut uses for this source, so the result can still be stream-copied on export.
// Every audio stream is reversed with it (FLAC, lossless).
const { spawn } = require('child_process');
const fs = require('fs');
const { Transform } = require('stream');
const media = require('./media');
const { smartEncoderArgs } = require('./exporter');

// bytes per pixel of raw frames
const BPP = { yuv420p: 1.5, nv12: 1.5, yuv420p10le: 3, p010le: 3, yuv422p: 2, yuv422p10le: 4, yuv444p: 3, yuv444p10le: 6 };
const fmt = (t) => Math.max(0, t).toFixed(6);

async function reverseClip(file, info, an, a, b, out, { signal, onProgress, encoders } = {}) {
  const v = info.video;
  const n = b - a;
  if (!(n > 0)) throw new Error('The clip is empty');
  let encArgs;
  try { encArgs = smartEncoderArgs(v, { smartCrf: 12, encoders }); } catch (_) {
    encArgs = ['-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'slow', '-crf', '12'];
  }
  const pix = encArgs[encArgs.indexOf('-pix_fmt') + 1];
  const frameBytes = Math.round(v.width * v.height * (BPP[pix] || 3));
  const chunk = Math.max(4, Math.min(240, Math.floor(1.2e9 / frameBytes)));
  const t0 = media.frameTime(an, a), t1 = media.frameTime(an, b);
  const q = 0.25 / v.fps.value;

  // audio first: small, reversed in one go
  const aud = info.audio || [];
  const audFile = `${out}.audio.mka`;
  const cleanup = () => fs.promises.unlink(audFile).catch(() => {});
  if (aud.length) {
    await media.run('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-ss', fmt(t0), '-t', fmt(t1 - t0), '-i', file,
      '-filter_complex', aud.map((s, i) => `[0:${s.index}]areverse[a${i}]`).join(';'), ...aud.flatMap((s, i) => ['-map', `[a${i}]`]),
      '-c:a', 'flac', '-f', 'matroska', audFile], { signal });
  }

  // one encoder for the whole clip, fed raw frames
  const enc = spawn(media.bin.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', pix, '-s', `${v.width}x${v.height}`, '-framerate', `${v.fps.num}/${v.fps.den}`, '-i', 'pipe:0',
    ...(aud.length ? ['-i', audFile] : []), '-map', '0:v', ...(aud.length ? ['-map', '1:a', '-c:a', 'copy'] : []),
    ...encArgs, '-f', 'matroska', out], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
  let errTail = '';
  enc.stderr.on('data', (d) => { errTail = (errTail + d.toString()).slice(-4000); });
  const encDone = new Promise((resolve, reject) => {
    enc.on('error', reject);
    enc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`Encoding the reversed clip failed: ${errTail.trim() || `exit code ${code}`}`))));
  });
  encDone.catch(() => {});
  const kill = () => { try { enc.kill('SIGKILL'); } catch (_) {} };
  if (signal) signal.addEventListener('abort', kill, { once: true });
  enc.stdin.on('error', () => {});

  // counts bytes and keeps the last frame (to repeat it after a short read)
  let written = 0;
  let recent = [], recentLen = 0;
  const counter = new Transform({
    transform(d, _e, cb) {
      written += d.length;
      recent.push(d); recentLen += d.length;
      while (recent.length > 1 && recentLen - recent[0].length >= frameBytes) recentLen -= recent.shift().length;
      cb(null, d);
    },
  });
  counter.pipe(enc.stdin);
  const lastFrame = () => { const all = Buffer.concat(recent); return all.subarray(all.length - frameBytes); };

  try {
    let done = 0;
    for (let c1 = b; c1 > a; c1 -= chunk) {
      const c0 = Math.max(a, c1 - chunk), k = c1 - c0;
      const before = written;
      await media.run('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-ss', fmt(media.frameTime(an, c0) - q), '-i', file,
        '-map', `0:${v.index}`, '-an', '-sn', '-dn', '-vf', `trim=end_frame=${k},reverse`, '-frames:v', String(k),
        '-fps_mode', 'passthrough', '-pix_fmt', pix, '-f', 'rawvideo', 'pipe:1'], { signal, stdoutPipe: counter });
      await new Promise((r) => setImmediate(r));
      const got = Math.floor((written - before) / frameBytes);
      if (!written) throw new Error('Could not decode the clip');
      // a short read (rare, at the very end of a file): repeat a frame to keep the timing
      if (got < k) { const f = Buffer.from(lastFrame()); for (let i = got; i < k; i++) counter.write(f); }
      done += k;
      if (onProgress) onProgress(done / n);
    }
    counter.end();
    await encDone;
  } catch (e) {
    kill();
    throw e;
  } finally {
    if (signal) signal.removeEventListener('abort', kill);
    await cleanup();
  }
}

module.exports = { reverseClip };
