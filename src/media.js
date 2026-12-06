'use strict';
// FFmpeg / FFprobe helpers: probing, frame/keyframe analysis, waveforms,
// loading-screen (black) detection, encoder detection and preview proxies.
// Plain Node module so it can be used from Electron's main process and tests.

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const bin = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' };

// SVT-AV1 prints its banner straight to stderr; only show its errors.
if (!process.env.SVT_LOG) process.env.SVT_LOG = '1';

function setBinaries(ffmpeg, ffprobe) {
  if (ffmpeg) bin.ffmpeg = ffmpeg;
  if (ffprobe) bin.ffprobe = ffprobe;
}

function findBinaries(searchDirs) {
  const exe = process.platform === 'win32' ? '.exe' : '';
  for (const dir of searchDirs) {
    if (!dir) continue;
    for (const sub of ['', 'bin']) {
      const f = path.join(dir, sub, 'ffmpeg' + exe);
      const p = path.join(dir, sub, 'ffprobe' + exe);
      if (fs.existsSync(f) && fs.existsSync(p)) {
        setBinaries(f, p);
        return { ffmpeg: f, ffprobe: p, bundled: true };
      }
    }
  }
  return { ffmpeg: bin.ffmpeg, ffprobe: bin.ffprobe, bundled: false };
}

class CancelledError extends Error {
  constructor() { super('Cancelled'); this.cancelled = true; }
}

// Run a binary. opts: { onStdout(chunk), onStderrLine(line), signal, stdoutToBuffer }
function run(which, args, opts = {}) {
  return new Promise((resolve, reject) => {
    if (opts.signal && opts.signal.aborted) return reject(new CancelledError());
    const child = spawn(bin[which] || which, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], cwd: opts.cwd || undefined });
    let stdoutChunks = [];
    let stderrTail = '';
    let lineBuf = '';
    const onAbort = () => { try { child.kill('SIGKILL'); } catch (_) {} };
    if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });

    if (opts.stdoutPipe) {
      child.stdout.pipe(opts.stdoutPipe, { end: false });
    } else {
      child.stdout.on('data', (d) => {
        if (opts.onStdout) opts.onStdout(d);
        else stdoutChunks.push(d);
      });
    }
    child.stderr.on('data', (d) => {
      const s = d.toString('utf8');
      stderrTail = (stderrTail + s).slice(-20000);
      if (opts.onStderrLine) {
        lineBuf += s;
        let i;
        while ((i = lineBuf.search(/[\r\n]/)) >= 0) {
          const line = lineBuf.slice(0, i);
          lineBuf = lineBuf.slice(i + 1);
          if (line) opts.onStderrLine(line);
        }
      }
    });
    child.on('error', (err) => {
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      if (err.code === 'ENOENT') err.message = `Could not start ${which} (${bin[which]}). Is FFmpeg installed?`;
      reject(err);
    });
    child.on('close', (code) => {
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      if (lineBuf && opts.onStderrLine) opts.onStderrLine(lineBuf);
      if (opts.signal && opts.signal.aborted) return reject(new CancelledError());
      const stdout = (opts.onStdout || opts.stdoutPipe) ? null : Buffer.concat(stdoutChunks);
      if (code !== 0 && !opts.allowFail) {
        const e = new Error(`${which} exited with code ${code}\n${stderrTail.split('\n').slice(-12).join('\n')}`);
        e.code = code; e.stderr = stderrTail;
        return reject(e);
      }
      resolve({ code, stdout, stderr: stderrTail });
    });
  });
}

function parseRational(s) {
  if (!s || typeof s !== 'string') return null;
  const [n, d] = s.split('/').map(Number);
  if (!n || !d) return null;
  return { num: n, den: d, value: n / d };
}

async function probe(file) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file]);
  const j = JSON.parse(stdout.toString('utf8'));
  const streams = j.streams || [];
  const vs = streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  const fmt = j.format || {};
  const res = {
    path: file,
    name: path.basename(file),
    size: Number(fmt.size) || 0,
    duration: Number(fmt.duration) || 0,
    startTime: Number(fmt.start_time) || 0,
    formatName: fmt.format_name || '',
    video: null,
    audio: [],
  };
  if (vs) {
    const fps = parseRational(vs.avg_frame_rate) || parseRational(vs.r_frame_rate) || { num: 30, den: 1, value: 30 };
    const rfps = parseRational(vs.r_frame_rate);
    res.video = {
      index: vs.index,
      codec: vs.codec_name,
      profile: vs.profile || '',
      pixFmt: vs.pix_fmt || 'yuv420p',
      width: vs.width,
      height: vs.height,
      sar: vs.sample_aspect_ratio || '1:1',
      fps: (rfps && Math.abs(rfps.value - fps.value) < 0.05) ? rfps : fps,
      timeBase: vs.time_base,
      bitRate: Number(vs.bit_rate) || 0,
      colorRange: vs.color_range || '',
      colorSpace: vs.color_space || '',
      colorTransfer: vs.color_transfer || '',
      colorPrimaries: vs.color_primaries || '',
      hasBFrames: Number(vs.has_b_frames) || 0,
      startTime: Number(vs.start_time) || 0,
    };
  }
  for (const s of streams) {
    if (s.codec_type !== 'audio') continue;
    res.audio.push({
      index: s.index,
      codec: s.codec_name,
      sampleRate: Number(s.sample_rate) || 48000,
      channels: Number(s.channels) || 2,
      channelLayout: s.channel_layout || '',
      bitRate: Number(s.bit_rate) || 0,
      title: (s.tags && (s.tags.title || s.tags.handler_name)) || '',
      language: (s.tags && s.tags.language) || '',
    });
  }
  return res;
}

// ---------------------------------------------------------------------------
// Analysis: one pass over the file that lists every video packet (stream copy
// into the framecrc muxer, no decoding) and decodes each audio track to a tiny
// mono stream for the waveform.

const WF_RATE = 4000;          // decode rate for waveform
const PEAKS_PER_SEC = 100;     // waveform resolution

async function analyze(file, info, { onProgress, signal, tmpDir } = {}) {
  const v = info.video;
  if (!v) throw new Error('No video stream found');
  tmpDir = tmpDir || os.tmpdir();
  const stamp = `${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-i', file,
    '-map', `0:${v.index}`, '-c', 'copy', '-f', 'framecrc', 'pipe:1'];
  const wfFiles = info.audio.map((a, k) => {
    const out = path.join(tmpDir, `fs_wf_${stamp}_${k}.raw`);
    args.push('-map', `0:${a.index}`, '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', String(WF_RATE),
      '-c:a', 'pcm_s16le', '-f', 's16le', '-y', out);
    return out;
  });

  let tbNum = 1, tbDen = 1;
  const pts = [], dts = [], flg = [];
  let lastDurTb = 0;
  let buf = '';
  let lastReport = 0;
  const total = info.duration || 1;

  const handleLine = (line) => {
    if (!line) return;
    if (line[0] === '#') {
      const m = /^#tb 0: (\d+)\/(\d+)/.exec(line);
      if (m) { tbNum = Number(m[1]); tbDen = Number(m[2]); }
      return;
    }
    const parts = line.split(',');
    if (parts.length < 6) return;
    const d = Number(parts[1]);
    let p = Number(parts[2]);
    if (!Number.isFinite(p) || p < -9e18) p = d;
    let flags = 1;
    if (parts[6]) {
      const m = /F=0x([0-9A-Fa-f]+)/.exec(parts[6]);
      if (m) flags = parseInt(m[1], 16);
    }
    pts.push(p); dts.push(d); flg.push(flags);
    lastDurTb = Number(parts[3]) || lastDurTb;
    if (onProgress) {
      const t = (p * tbNum) / tbDen;
      const now = Date.now();
      if (now - lastReport > 250) { lastReport = now; onProgress(Math.min(0.99, t / total)); }
    }
  };

  try {
    await run('ffmpeg', args, {
      signal,
      onStdout: (chunk) => {
        buf += chunk.toString('latin1');
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          handleLine(buf.slice(0, i).trim());
          buf = buf.slice(i + 1);
        }
      },
    });
    handleLine(buf.trim());

    const n = pts.length;
    if (!n) throw new Error('No video packets found');
    // Safe cut points: keyframes where everything decoded before is displayed
    // before, and everything decoded after is displayed after (closed GOP).
    const prefMax = new Float64Array(n);
    const sufMin = new Float64Array(n);
    let mx = -Infinity;
    for (let i = 0; i < n; i++) { prefMax[i] = mx; if (pts[i] > mx) mx = pts[i]; }
    let mn = Infinity;
    for (let i = n - 1; i >= 0; i--) { sufMin[i] = mn; if (pts[i] < mn) mn = pts[i]; }

    const order = [];
    for (let i = 0; i < n; i++) if (!(flg[i] & 4)) order.push(i);
    order.sort((a, b) => pts[a] - pts[b]);
    const dispIdx = new Int32Array(n).fill(-1);
    const frames = new Float64Array(order.length);
    const tb = tbNum / tbDen;
    for (let k = 0; k < order.length; k++) {
      dispIdx[order[k]] = k;
      frames[k] = pts[order[k]] * tb;
    }
    const keys = [];
    const allKeys = [];
    for (let i = 0; i < n; i++) {
      if (!(flg[i] & 1) || (flg[i] & 4)) continue;
      allKeys.push(dispIdx[i]);
      if (prefMax[i] < pts[i] && sufMin[i] > pts[i]) keys.push(dispIdx[i]);
    }
    keys.sort((a, b) => a - b);
    allKeys.sort((a, b) => a - b);

    // Open-GOP support (Sony, Panasonic, …): a keyframe can START a copied
    // stretch if nothing decoded before it is shown after it; the "leading"
    // frames right after it that are shown before it are dropped while copying.
    // A copied stretch can END wherever everything decoded so far is shown
    // before everything decoded later (with B-frames: after almost every frame).
    const starts = [];
    for (let i = 0; i < n; i++) {
      if (!(flg[i] & 1) || (flg[i] & 4)) continue;
      if (prefMax[i] < pts[i]) starts.push([dispIdx[i], i]);
    }
    starts.sort((a, b) => a[0] - b[0]);
    const ends = [];
    let mxp = -Infinity, disc = 0;
    for (let q = 1; q <= n; q++) {
      mxp = Math.max(mxp, pts[q - 1]);
      if (flg[q - 1] & 4) disc++;
      if (q === n || mxp < Math.min(pts[q], sufMin[q])) ends.push([q - disc, q]);
    }

    // Waveform peaks
    const waveforms = [];
    for (const f of wfFiles) {
      waveforms.push(await peaksFromRaw(f));
    }

    if (onProgress) onProgress(1);
    return {
      timeBase: [tbNum, tbDen],
      frames,
      keys: Int32Array.from(keys),
      allKeys: Int32Array.from(allKeys),
      starts: Int32Array.from(starts.map((x) => x[0])), startDec: Int32Array.from(starts.map((x) => x[1])),
      ends: Int32Array.from(ends.map((x) => x[0])), endDec: Int32Array.from(ends.map((x) => x[1])),
      lastDuration: lastDurTb * tb || (frames.length > 1 ? frames[1] - frames[0] : 1 / 30),
      packetCount: n,
      waveforms,
      peaksPerSec: PEAKS_PER_SEC,
    };
  } finally {
    for (const f of wfFiles) fs.promises.unlink(f).catch(() => {});
  }
}

async function peaksFromRaw(file) {
  let data;
  try { data = await fs.promises.readFile(file); } catch (_) { return new Uint8Array(0); }
  const samples = Math.floor(data.length / 2);
  const per = WF_RATE / PEAKS_PER_SEC;
  const nb = Math.ceil(samples / per);
  const out = new Uint8Array(nb);
  for (let b = 0; b < nb; b++) {
    let m = 0;
    const end = Math.min(samples, (b + 1) * per);
    for (let s = b * per; s < end; s++) {
      const v = Math.abs(data.readInt16LE(s * 2));
      if (v > m) m = v;
    }
    out[b] = Math.min(255, Math.round((m / 32768) * 255));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Frame helpers

function frameTime(an, i) {
  const f = an.frames;
  if (i < f.length) return f[i];
  return f[f.length - 1] + an.lastDuration * (i - f.length + 1);
}

// Index of the frame displayed at time t (largest i with frames[i] <= t+eps)
function frameAt(an, t) {
  const f = an.frames;
  let lo = 0, hi = f.length - 1;
  const eps = 1e-4;
  if (t < f[0]) return 0;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (f[mid] <= t + eps) lo = mid; else hi = mid - 1;
  }
  return lo;
}

// Nearest frame index to time t
function nearestFrame(an, t) {
  const i = frameAt(an, t);
  const f = an.frames;
  if (i + 1 < f.length && Math.abs(f[i + 1] - t) < Math.abs(f[i] - t)) return i + 1;
  return i;
}

// ---------------------------------------------------------------------------
// Loading screen detection (frames that are mostly black, e.g. a black screen
// with a small loading icon). Pass 1 decodes only keyframes; pass 2 decodes a
// short window around every boundary to find the exact first/last frame.

function parseBlack(lines) {
  const out = [];
  for (const line of lines) {
    const m = /black_start:\s*([\d.]+)\s+black_end:\s*([\d.]+)/.exec(line);
    if (m) out.push([Number(m[1]), Number(m[2])]);
  }
  return out;
}

async function blackPass(file, info, vf, extraIn, { signal, onTime } = {}) {
  const lines = [];
  await run('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'info', ...extraIn, '-i', file,
    '-map', `0:${info.video.index}`, '-an', '-sn', '-dn', '-vf', vf, '-f', 'null', '-'], {
    signal,
    onStderrLine: (l) => {
      if (l.includes('black_start')) lines.push(l);
      else if (onTime) {
        const m = /time=(\d+):(\d+):([\d.]+)/.exec(l);
        if (m) onTime(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]));
      }
    },
  });
  return parseBlack(lines);
}

async function detectBlack(file, info, an, opts = {}, { onProgress, signal } = {}) {
  const pixTh = opts.pixTh != null ? opts.pixTh : 0.10;
  const picTh = opts.picTh != null ? opts.picTh : 0.97;
  const minDur = opts.minDur != null ? opts.minDur : 1.0;
  const filt = `scale=320:-2:flags=fast_bilinear,blackdetect=d=0:pix_th=${pixTh}:pic_th=${picTh}`;
  const total = info.duration || 1;
  const fpsV = info.video.fps.value;
  const q = 0.25 / fpsV;

  // Pass 1: keyframes only (fast)
  const coarse = await blackPass(file, info, filt, ['-skip_frame', 'nokey'], {
    signal, onTime: (t) => onProgress && onProgress(0.6 * Math.min(1, t / total)),
  });
  const keyTimes = Array.from(an.allKeys, (i) => an.frames[i]);
  const prevKey = (t) => { // largest key time < t - q
    let r = 0;
    for (const k of keyTimes) { if (k < t - q) r = k; else break; }
    return r;
  };
  const endT = frameTime(an, an.frames.length);
  const cands = [];
  for (const [bs, be0] of coarse) {
    const be = Math.min(be0, endT);
    const pk = prevKey(bs);
    if (be - pk < minDur * 0.5) continue; // cannot possibly be long enough
    cands.push({ bs, be, pk, lk: prevKey(be) });
  }

  // Pass 2: refine edges with full decode of short windows
  const results = [];
  let done = 0;
  for (const c of cands) {
    if (signal && signal.aborted) throw new CancelledError();
    let start = c.bs, end = c.be;
    if (c.bs - c.pk > q * 2) {
      const ss = Math.max(0, c.pk - q);
      const win = await blackPass(file, info, filt, ['-ss', ss.toFixed(6), '-t', (c.bs - ss + 4 * q).toFixed(6)], { signal });
      // the black run that reaches the end of the window is the one we want
      if (win.length) start = ss + win[win.length - 1][0];
    }
    if (c.be < endT - q && c.be - c.lk > q * 2) {
      const ss = Math.max(0, c.lk - q);
      const win = await blackPass(file, info, filt, ['-ss', ss.toFixed(6), '-t', (c.be - ss + 4 * q).toFixed(6)], { signal });
      if (win.length) {
        // first run that starts at the beginning of the window
        const first = win[0];
        if (first[0] < 2 * q + 1e-6) end = ss + first[1];
      }
    }
    const a = nearestFrame(an, start);
    const b = end >= endT - q ? an.frames.length : nearestFrame(an, end);
    if (b > a) results.push({ a, b });
    done++;
    if (onProgress) onProgress(0.6 + 0.4 * (done / cands.length));
  }
  // merge ranges separated by tiny gaps and filter by duration
  results.sort((x, y) => x.a - y.a);
  const merged = [];
  const gapFrames = Math.round(0.25 * fpsV);
  for (const r of results) {
    const last = merged[merged.length - 1];
    if (last && r.a - last.b <= gapFrames) last.b = Math.max(last.b, r.b);
    else merged.push({ ...r });
  }
  const minFrames = Math.round(minDur * fpsV);
  if (onProgress) onProgress(1);
  return merged.filter((r) => r.b - r.a >= minFrames);
}

// ---------------------------------------------------------------------------
// Encoders

const HW_ENCODERS = ['h264_nvenc', 'hevc_nvenc', 'av1_nvenc', 'h264_amf', 'hevc_amf', 'av1_amf', 'h264_qsv', 'hevc_qsv', 'av1_qsv'];
const SW_ENCODERS = ['libx264', 'libx265', 'libsvtav1', 'libaom-av1'];

async function detectEncoders() {
  const { stdout } = await run('ffmpeg', ['-hide_banner', '-encoders']);
  const txt = stdout.toString('utf8');
  const present = new Set();
  for (const line of txt.split('\n')) {
    const m = /^\s*V[\w.]{5}\s+(\S+)/.exec(line);
    if (m) present.add(m[1]);
  }
  const available = SW_ENCODERS.filter((e) => present.has(e));
  for (const enc of HW_ENCODERS) {
    if (!present.has(enc)) continue;
    const r = await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=1280x720:r=30',
      '-frames:v', '5', '-pix_fmt', 'yuv420p', '-c:v', enc, '-f', 'null', '-'], { allowFail: true }).catch(() => ({ code: 1 }));
    if (r.code === 0) available.push(enc);
  }
  return available;
}

async function version() {
  const { stdout } = await run('ffmpeg', ['-hide_banner', '-version']);
  return stdout.toString('utf8').split('\n')[0];
}

// ---------------------------------------------------------------------------
// Preview proxy for files the built-in player can't play.
// kind 'remux' = copy streams into MP4, 'transcode' = small H.264 proxy.
// Timestamps are kept so frame times match the original file.

async function makeProxy(file, info, kind, outFile, { onProgress, signal, encoders = [] } = {}) {
  const total = info.duration || 1;
  const onStderrLine = (l) => {
    const m = /time=(\d+):(\d+):([\d.]+)/.exec(l);
    if (m && onProgress) onProgress(Math.min(1, (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) / total));
  };
  const a = info.audio[0];
  const args = ['-hide_banner', '-nostdin', '-y', '-i', file, '-map', `0:${info.video.index}`];
  if (a) args.push('-map', `0:${a.index}`);
  if (kind === 'remux') {
    args.push('-c:v', 'copy');
    if (info.video.codec === 'hevc') args.push('-tag:v', 'hvc1');
  } else {
    // small, fast-seeking H.264 copy; keyframe every half second, no B-frames
    const g = String(Math.max(1, Math.round(info.video.fps.value / 2)));
    const hw = ['h264_nvenc', 'h264_qsv', 'h264_amf'].find((e) => encoders.includes(e));
    args.splice(args.indexOf('-i'), 0, '-hwaccel', 'auto');
    args.push('-vf', 'scale=-2:min(720\\,ih),format=yuv420p', '-fps_mode', 'passthrough', '-g', g, '-bf', '0');
    if (hw === 'h264_nvenc') args.push('-c:v', hw, '-preset', 'p1', '-rc', 'vbr', '-cq', '28', '-b:v', '0');
    else if (hw === 'h264_qsv') args.push('-c:v', hw, '-preset', 'veryfast', '-global_quality', '28');
    else if (hw === 'h264_amf') args.push('-c:v', hw, '-quality', 'speed', '-rc', 'cqp', '-qp_i', '26', '-qp_p', '28');
    else args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26');
  }
  if (a) args.push('-c:a', 'aac', '-b:a', '160k');
  args.push('-movflags', '+faststart', outFile);
  await run('ffmpeg', args, { onStderrLine, signal });
  return outFile;
}

// ---------------------------------------------------------------------------
// External audio recordings (phone mic etc.)

// Waveform peaks for one audio stream, aligned to the file start.
async function audioPeaks(file, streamIndex, { signal, tmpDir } = {}) {
  const out = path.join(tmpDir || os.tmpdir(), `fs_awf_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.raw`);
  try {
    await run('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-i', file, '-map', streamIndex != null ? `0:${streamIndex}` : '0:a:0',
      '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', String(WF_RATE), '-c:a', 'pcm_s16le', '-f', 's16le', out], { signal });
    return await peaksFromRaw(out);
  } finally { fs.promises.unlink(out).catch(() => {}); }
}

// WAV copy for the preview player: WAV seeks sample-exactly in Chromium
// (MP3/AAC seeking can be off by tens of ms), and starts at the file start.
// Keeps stereo: phones with two mics can partly cancel out when mixed to mono.
async function makeAudioPreview(file, streamIndex, out, { signal, channels = 2 } = {}) {
  await run('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-i', file, '-map', streamIndex != null ? `0:${streamIndex}` : '0:a:0',
    '-af', 'aresample=48000:async=1:first_pts=0', '-ac', String(Math.min(2, Math.max(1, channels))), '-c:a', 'pcm_s16le', '-f', 'wav', out], { signal });
  return out;
}

module.exports = {
  audioPeaks, makeAudioPreview,
  bin, setBinaries, findBinaries, run, probe, analyze, detectBlack, detectEncoders, version, makeProxy,
  frameTime, frameAt, nearestFrame, CancelledError, PEAKS_PER_SEC,
};
