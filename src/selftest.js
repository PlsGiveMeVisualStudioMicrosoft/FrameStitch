'use strict';
// Self-test: generates a short clip whose frames carry their own frame number,
// smart-cuts it at awkward (non-keyframe) points, and checks that every output
// frame is exactly the expected one. Verifies the installed FFmpeg build.
const fs = require('fs');
const path = require('path');
const os = require('os');
const media = require('./media');
const { runExport } = require('./exporter');

const BAR = "geq=lum='if(lt(Y,8)*lt(X,128), if(mod(floor(N/pow(2,floor(X/8))),2),235,16), lum(X,Y))':cb='cb(X,Y)':cr='cr(X,Y)'";

async function readBarcodes(file, signal) {
  const { stdout } = await media.run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file, '-map', '0:v:0',
    '-vf', 'crop=128:8:0:0,format=gray', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-'], { signal });
  const seq = [];
  for (let f = 0; f < stdout.length / 1024; f++) {
    let v = 0;
    for (let bit = 0; bit < 16; bit++) if (stdout[f * 1024 + 4 * 128 + bit * 8 + 4] > 128) v |= 1 << bit;
    seq.push(v);
  }
  return seq;
}

async function selfTest({ onLog = () => {}, signal } = {}) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'framestitch-selftest-'));
  const results = [];
  try {
    onLog(await media.version());
    const src = path.join(dir, 'source.mp4');
    onLog('Generating a test clip…');
    await media.run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=14', '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=14',
      '-filter_complex', `[0:v]format=yuv420p,${BAR}[v]`, '-map', '[v]', '-map', '1:a',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-g', '60', '-bf', '3', '-c:a', 'aac', '-b:a', '128k', src], { signal });
    const info = await media.probe(src);
    const analysis = await media.analyze(src, info, { signal });
    onLog(`Source: ${analysis.frames.length} frames, ${analysis.keys.length} keyframes`);
    const sources = { [src]: { path: src, info, analysis } };
    const baseItems = [
      { type: 'clip', src, a: 17, b: 100 },
      { type: 'clip', src, a: 150, b: 151 },
      { type: 'clip', src, a: 200, b: 333 },
      { type: 'gap', frames: 10 },
      { type: 'clip', src, a: 59, b: 181 },
    ];
    // Optional AV1 source (needs the SVT-AV1 encoder in this FFmpeg build)
    const encoders = await media.detectEncoders().catch(() => []);
    const runs = [['H.264', src, 'smart'], ['H.264', src, 'keyframe'], ['H.264', src, 'reencode']];
    if (encoders.includes('libsvtav1')) {
      const av1 = path.join(dir, 'source_av1.mp4');
      onLog('Generating an AV1 test clip…');
      await media.run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-map', '0', '-c:v', 'libsvtav1', '-preset', '10',
        '-crf', '22', '-g', '60', '-c:a', 'copy', av1], { signal });
      const ai = await media.probe(av1);
      sources[av1] = { path: av1, info: ai, analysis: await media.analyze(av1, ai, { signal }) };
      runs.push(['AV1', av1, 'smart'], ['AV1', av1, 'keyframe']);
    } else {
      onLog('SVT-AV1 encoder not found: skipping the AV1 checks');
    }
    for (const [label, file, mode] of runs) {
      const out = path.join(dir, `out_${label}_${mode}.mp4`);
      const settings = { mode, smartPreset: 'veryfast', encoder: 'libx264', quality: 20, audioBitrate: 192, encoders };
      const t0 = Date.now();
      const items = baseItems.map((it) => (it.type === 'clip' ? { ...it, src: file } : it));
      const r = await runExport({ items, sources, settings, output: out, tempDir: path.join(dir, `tmp_${label}_${mode}`) }, { signal });
      const { plan } = require('./exporter');
      const { items: eff } = plan(items, sources, { ...settings, fps: info.video.fps });
      const want = [];
      for (const it of eff) {
        if (it.type === 'gap') for (let i = 0; i < it.frames; i++) want.push(-1);
        else for (let i = it.a; i < it.b; i++) want.push(i);
      }
      const got = await readBarcodes(out, signal);
      let bad = 0;
      for (let i = 0; i < Math.max(got.length, want.length); i++) {
        const w = want[i], g = got[i];
        if (!(w === -1 ? g === 0 : g === w)) bad++;
      }
      const ok = bad === 0 && got.length === want.length;
      results.push({ codec: label, mode, ok, frames: got.length, expected: want.length, wrong: bad, fallbacks: r.fallbacks, seconds: (Date.now() - t0) / 1000 });
      onLog(`${ok ? 'PASS' : 'FAIL'} ${label} ${mode}: ${got.length}/${want.length} frames, ${bad} wrong${r.fallbacks ? `, ${r.fallbacks} fallback(s)` : ''}`);
    }
    return { ok: results.every((r) => r.ok), results };
  } finally {
    fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = { selfTest };
