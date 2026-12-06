'use strict';
// Syncs external audio recordings (phone used as a mic, field recorder, …) to
// camera clips by matching the camera's own sound. Heavy maths runs in a worker
// thread so the app stays responsive.
const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const media = require('./media');
const { SR } = require('./sync-core');

// Decode one audio stream to mono float32 at the analysis rate, aligned so that
// sample 0 is the start of the file (same time base as frame times / export).
async function decodeMono(file, streamIndex, signal) {
  const chunks = [];
  let size = 0;
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-i', file];
  args.push('-map', streamIndex != null ? `0:${streamIndex}` : '0:a:0');
  args.push('-af', `aresample=${SR}:async=1:first_pts=0`, '-ac', '1', '-f', 'f32le', 'pipe:1');
  await media.run('ffmpeg', args, { signal, onStdout: (d) => { chunks.push(d); size += d.length; } });
  const buf = Buffer.concat(chunks, size);
  const out = new Float32Array(Math.floor(buf.length / 4));
  new Uint8Array(out.buffer).set(buf.subarray(0, out.length * 4));
  return out;
}

const WORKER_SRC = `
const { parentPort } = require('worker_threads');
const core = (() => { const module = { exports: {} }; const exports = module.exports;
__CORE__
; return module.exports; })();
const exts = new Map();
parentPort.on('message', (m) => {
  try {
    if (m.cmd === 'ext') {
      exts.set(m.id, { samples: m.samples, env: core.envelope(m.samples) });
      parentPort.postMessage({ id: m.reqId, ok: true });
    } else if (m.cmd === 'cam') {
      const env = core.envelope(m.samples);
      const results = [];
      for (const [id, e] of exts) {
        const r = core.match(m.samples, e.samples, env, e.env);
        if (r) results.push({ ext: id, ...r });
      }
      parentPort.postMessage({ id: m.reqId, ok: true, results });
    }
  } catch (err) { parentPort.postMessage({ id: m.reqId, ok: false, error: err.message }); }
});`;

function startWorker() {
  const core = fs.readFileSync(path.join(__dirname, 'sync-core.js'), 'utf8');
  const w = new Worker(WORKER_SRC.replace('__CORE__', core), { eval: true });
  let seq = 0;
  const pending = new Map();
  w.on('message', (m) => { const p = pending.get(m.id); if (p) { pending.delete(m.id); if (m.ok) p.resolve(m); else p.reject(new Error(m.error)); } });
  w.on('error', (e) => { for (const p of pending.values()) p.reject(e); pending.clear(); });
  const call = (msg, transfer) => new Promise((resolve, reject) => {
    const reqId = ++seq;
    pending.set(reqId, { resolve, reject });
    w.postMessage({ ...msg, reqId }, transfer);
  });
  return { call, stop: () => w.terminate() };
}

// cams: [{ id, path, audioIndex }], exts: [{ id, path, audioIndex? }]
// Returns { [camId]: { ext, offset, ratio, z, peakRatio, ok, quality } | { none: true, reason } }
async function syncAll(cams, exts, { onProgress, onLog = () => {}, signal } = {}) {
  const worker = startWorker();
  const abort = () => worker.stop();
  if (signal) signal.addEventListener('abort', abort, { once: true });
  const total = exts.length * 2 + cams.length;
  let done = 0;
  const step = (label) => { done++; if (onProgress) onProgress(done / total, label); };
  const extDur = {};
  try {
    for (const e of exts) {
      if (onProgress) onProgress(done / total, `Reading ${path.basename(e.path)}`);
      const s = await decodeMono(e.path, e.audioIndex, signal);
      extDur[e.id] = s.length / SR;
      step();
      await worker.call({ cmd: 'ext', id: e.id, samples: s }, [s.buffer]);
      step();
    }
    const out = {};
    for (const c of cams) {
      if (signal && signal.aborted) throw new media.CancelledError();
      if (onProgress) onProgress(done / total, `Matching ${path.basename(c.path)}`);
      if (c.audioIndex == null) { out[c.id] = { none: true, reason: 'no audio' }; step(); continue; }
      const s = await decodeMono(c.path, c.audioIndex, signal);
      const camDur = s.length / SR; // read before the buffer is transferred to the worker
      const r = await worker.call({ cmd: 'cam', samples: s }, [s.buffer]);
      const cands = r.results.filter((x) => x.ok && x.offset != null).sort((a, b) => b.z - a.z);
      const best = cands[0];
      if (best) {
        // camera seconds covered by the external recording
        const covStart = Math.max(0, (0 - best.offset) / best.ratio);
        const covEnd = Math.min(camDur, (extDur[best.ext] - best.offset) / best.ratio);
        out[c.id] = { ext: best.ext, offset: best.offset, ratio: best.ratio, z: best.z, peakRatio: best.peakRatio, windows: best.windows, covStart, covEnd };
        onLog(`${path.basename(c.path)} → ${best.ext}: offset ${best.offset.toFixed(4)} s, drift ${((best.ratio - 1) * 1e6).toFixed(0)} ppm, z ${best.z.toFixed(1)}`);
      } else {
        const near = r.results.sort((a, b) => b.z - a.z)[0];
        out[c.id] = { none: true, reason: 'no match', z: near ? near.z : 0 };
        onLog(`${path.basename(c.path)}: no confident match${near ? ` (best z ${near.z.toFixed(1)})` : ''}`);
      }
      step();
    }
    return out;
  } catch (e) {
    if (signal && signal.aborted) throw new media.CancelledError();
    throw e;
  } finally {
    if (signal) signal.removeEventListener('abort', abort);
    worker.stop();
  }
}

module.exports = { syncAll, decodeMono };
