'use strict';
const { app, BrowserWindow, ipcMain, dialog, Menu, shell, net } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const media = require('./src/media');
const { runExport, plan, planSummary } = require('./src/exporter');

// Lets the preview switch between audio tracks of multi-track recordings.
app.commandLine.appendSwitch('enable-blink-features', 'AudioVideoTracks');
if (process.env.FS_NO_SANDBOX) app.commandLine.appendSwitch('no-sandbox');

let win = null;
let allowClose = false;
const tasks = new Map();          // taskId -> AbortController
const library = new Map();        // path -> { info, analysis }
let encodersPromise = null;

function userDir(...p) {
  const d = path.join(app.getPath('userData'), ...p);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

// ---------------------------------------------------------------------------
// Settings + locating FFmpeg

function settingsFile() { return path.join(app.getPath('userData'), 'settings.json'); }
function loadSettings() { try { return JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch (_) { return {}; } }
function saveSettings(patch) {
  const s = { ...loadSettings(), ...patch };
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(s, null, 2));
  return s;
}

let ffInfo = { bundled: false };
function locateFfmpeg() {
  const s = loadSettings();
  media.setBinaries('ffmpeg', 'ffprobe'); // PATH fallback
  ffInfo = media.findBinaries([
    s.ffmpegDir,
    process.resourcesPath && path.join(process.resourcesPath, 'ffmpeg'),
    path.join(path.dirname(process.execPath), 'ffmpeg'),
    path.join(__dirname, 'ffmpeg'),
    path.join(app.getPath('userData'), 'ffmpeg'),
  ]);
  encodersPromise = null;
  return ffInfo;
}

// Windows builds of FFmpeg (GPL, includes x264/x265/NVENC/AMF/QSV), tried in order.
const FFMPEG_URLS = [
  'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-n8.1-latest-win64-gpl-shared-8.1.zip',
  'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-n9.0-latest-win64-gpl-shared-9.0.zip',
  'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl-shared.zip',
  'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip',
];

async function downloadFile(url, dest, { onProgress, signal }) {
  const res = await net.fetch(url, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const total = Number(res.headers.get('content-length')) || 0;
  const out = fs.createWriteStream(dest);
  let got = 0;
  try {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.length;
      if (!out.write(Buffer.from(value))) await new Promise((r) => out.once('drain', r));
      if (onProgress && total) onProgress(got / total);
    }
  } finally {
    await new Promise((r) => out.end(r));
  }
  return got;
}

async function installFfmpeg({ onProgress, onLog, signal }) {
  const work = userDir('ffmpeg-download');
  const zip = path.join(work, 'ffmpeg.zip');
  let lastErr = null;
  for (const url of FFMPEG_URLS) {
    try {
      onLog(`Downloading ${url}`);
      await downloadFile(url, zip, { signal, onProgress: (p) => onProgress(p * 0.9) });
      onLog('Unpacking…');
      const extract = path.join(work, 'x');
      await fs.promises.rm(extract, { recursive: true, force: true });
      const files = await require('./src/unzip').unzip(zip, extract, { filter: (n) => /\/bin\/[^/]+\.(exe|dll)$/i.test(n) || /(^|\/)(ffmpeg|ffprobe)\.exe$/i.test(n) });
      const exe = files.find((f) => /[\\/]ffmpeg\.exe$/i.test(f));
      if (!exe || !files.some((f) => /[\\/]ffprobe\.exe$/i.test(f))) throw new Error('ffmpeg.exe / ffprobe.exe not found in the download');
      const binDir = path.dirname(exe);
      const target = path.join(app.getPath('userData'), 'ffmpeg', 'bin');
      await fs.promises.rm(path.dirname(target), { recursive: true, force: true });
      await fs.promises.mkdir(target, { recursive: true });
      for (const f of await fs.promises.readdir(binDir)) await fs.promises.copyFile(path.join(binDir, f), path.join(target, f));
      await fs.promises.rm(work, { recursive: true, force: true });
      saveSettings({ ffmpegDir: path.dirname(target) });
      locateFfmpeg();
      const v = await media.version();
      onLog(v);
      onProgress(1);
      return v;
    } catch (e) {
      if (signal && signal.aborted) throw new media.CancelledError();
      lastErr = e;
      onLog(`Failed: ${e.message}`);
    }
  }
  throw lastErr || new Error('Download failed');
}

// ---------------------------------------------------------------------------
// Analysis cache (frame list, keyframes, waveform), keyed by path+size+mtime

const CACHE_VERSION = 4;

function cacheKey(file) {
  const st = fs.statSync(file);
  return crypto.createHash('sha1').update(`${CACHE_VERSION}|${file}|${st.size}|${st.mtimeMs}`).digest('hex');
}

function b64(ta) { return Buffer.from(ta.buffer, ta.byteOffset, ta.byteLength).toString('base64'); }
function fromB64(s, Type) {
  const buf = Buffer.from(s, 'base64');
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return new Type(ab);
}

function saveCache(file, an) {
  try {
    const f = path.join(userDir('cache'), cacheKey(file) + '.json');
    fs.writeFileSync(f, JSON.stringify({
      timeBase: an.timeBase, lastDuration: an.lastDuration, packetCount: an.packetCount, peaksPerSec: an.peaksPerSec,
      frames: b64(an.frames), keys: b64(an.keys), allKeys: b64(an.allKeys), waveforms: an.waveforms.map(b64),
      starts: b64(an.starts), startDec: b64(an.startDec), ends: b64(an.ends), endDec: b64(an.endDec),
    }));
  } catch (e) { console.warn('cache write failed', e.message); }
}

function loadCache(file) {
  try {
    const f = path.join(userDir('cache'), cacheKey(file) + '.json');
    if (!fs.existsSync(f)) return null;
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    return {
      timeBase: j.timeBase, lastDuration: j.lastDuration, packetCount: j.packetCount, peaksPerSec: j.peaksPerSec,
      frames: fromB64(j.frames, Float64Array), keys: fromB64(j.keys, Int32Array), allKeys: fromB64(j.allKeys, Int32Array),
      starts: fromB64(j.starts, Int32Array), startDec: fromB64(j.startDec, Int32Array), ends: fromB64(j.ends, Int32Array), endDec: fromB64(j.endDec, Int32Array),
      waveforms: j.waveforms.map((w) => fromB64(w, Uint8Array)),
    };
  } catch (e) { return null; }
}

// ---------------------------------------------------------------------------

function sendProgress(sender, taskId, data) {
  if (!sender.isDestroyed()) sender.send('task:progress', { taskId, ...data });
}

async function withTask(taskId, fn) {
  const ac = new AbortController();
  tasks.set(taskId, ac);
  try { return await fn(ac.signal); } finally { tasks.delete(taskId); }
}

function wrap(fn) {
  return async (e, ...args) => {
    try { return { ok: true, value: await fn(e, ...args) }; } catch (err) {
      return { ok: false, error: err.message || String(err), cancelled: !!err.cancelled };
    }
  };
}

async function getEntry(file) {
  let ent = library.get(file);
  if (!ent) {
    ent = { info: await media.probe(file), analysis: null };
    library.set(file, ent);
  }
  return ent;
}

ipcMain.handle('media:probe', wrap(async (e, file) => {
  if (!fs.existsSync(file)) throw new Error(`File not found: ${file}`);
  const info = await media.probe(file);
  library.set(file, { info, analysis: (library.get(file) || {}).analysis || null });
  if (!info.video) throw new Error(`${path.basename(file)} has no video stream`);
  return { info, url: pathToFileURL(file).href };
}));

// Probe any media file and let the caller decide by what it contains
// (phones often save audio-only recordings with an .mp4 extension).
ipcMain.handle('media:probeAny', wrap(async (e, file) => {
  if (!fs.existsSync(file)) throw new Error('File not found');
  const info = await media.probe(file);
  if (info.video) library.set(file, { info, analysis: (library.get(file) || {}).analysis || null });
  return { info, url: pathToFileURL(file).href };
}));

ipcMain.handle('audio:probe', wrap(async (e, file) => {
  if (!fs.existsSync(file)) throw new Error(`File not found: ${file}`);
  const info = await media.probe(file);
  if (!info.audio.length) throw new Error(`${path.basename(file)} has no audio`);
  return { info, url: pathToFileURL(file).href };
}));

// Waveform + preview copy for an external recording (both cached).
ipcMain.handle('audio:prepare', wrap(async (e, { taskId, file, streamIndex }) => {
  const key = cacheKey(file);
  const peaksFile = path.join(userDir('cache'), `${key}_apeaks.bin`);
  let peaks;
  if (fs.existsSync(peaksFile)) peaks = new Uint8Array(fs.readFileSync(peaksFile));
  else {
    peaks = await withTask(taskId, (signal) => media.audioPeaks(file, streamIndex, { signal }));
    fs.writeFileSync(peaksFile, Buffer.from(peaks.buffer, peaks.byteOffset, peaks.byteLength));
  }
  const prev = path.join(userDir('proxies'), `${key}_audio_st.wav`);
  if (!fs.existsSync(prev)) {
    const tmp = prev + '.part.wav';
    const ent = await getEntry(file);
    const st = ent.info.audio.find((a) => a.index === streamIndex) || ent.info.audio[0];
    await withTask(taskId, (signal) => media.makeAudioPreview(file, streamIndex, tmp, { signal, channels: st ? st.channels : 2 }));
    fs.renameSync(tmp, prev);
  }
  return { peaks, peaksPerSec: media.PEAKS_PER_SEC, previewUrl: pathToFileURL(prev).href };
}));

ipcMain.handle('sync:run', wrap(async (e, { taskId, cams, exts }) => withTask(taskId, (signal) => require('./src/sync').syncAll(cams, exts, {
  signal,
  onProgress: (p, label) => sendProgress(e.sender, taskId, { progress: p, stage: label }),
  onLog: (l) => sendProgress(e.sender, taskId, { log: l }),
}))));

ipcMain.handle('media:analyze', wrap(async (e, { taskId, file }) => {
  const ent = await getEntry(file);
  let an = ent.analysis || loadCache(file);
  if (!an) {
    an = await withTask(taskId, (signal) => media.analyze(file, ent.info, {
      signal, tmpDir: os.tmpdir(), onProgress: (p) => sendProgress(e.sender, taskId, { progress: p }),
    }));
    saveCache(file, an);
  }
  ent.analysis = an;
  return {
    frames: an.frames, keys: an.keys, allKeys: an.allKeys, lastDuration: an.lastDuration,
    waveforms: an.waveforms, peaksPerSec: an.peaksPerSec,
  };
}));

ipcMain.handle('media:detectBlack', wrap(async (e, { taskId, file, opts }) => {
  const ent = await getEntry(file);
  if (!ent.analysis) throw new Error('File is not analyzed yet');
  return withTask(taskId, (signal) => media.detectBlack(file, ent.info, ent.analysis, opts, {
    signal, onProgress: (p) => sendProgress(e.sender, taskId, { progress: p }),
  }));
}));

ipcMain.handle('media:proxy', wrap(async (e, { taskId, file, kind }) => {
  const ent = await getEntry(file);
  const out = path.join(userDir('proxies'), `${cacheKey(file)}_${kind}.mp4`);
  if (!fs.existsSync(out)) {
    const tmp = out + '.part.mp4';
    if (!encodersPromise) encodersPromise = media.detectEncoders().catch(() => ['libx264']);
    const encoders = await encodersPromise;
    await withTask(taskId, (signal) => media.makeProxy(file, ent.info, kind, tmp, {
      signal, encoders, onProgress: (p) => sendProgress(e.sender, taskId, { progress: p }),
    }));
    fs.renameSync(tmp, out);
  }
  return pathToFileURL(out).href;
}));

// Reverse a clip: a reversed copy of frames [a, b) in a "FrameStitch Reversed"
// folder next to the original (reused if it was made before)
ipcMain.handle('clip:reverse', wrap(async (e, { taskId, file, a, b }) => {
  const ent = await getEntry(file);
  if (!ent.analysis) throw new Error('The file is not analyzed yet');
  const dir = path.join(path.dirname(file), 'FrameStitch Reversed');
  const out = path.join(dir, `${path.parse(file).name}_reversed_${a}-${b}.mkv`);
  if (fs.existsSync(out)) return { path: out };
  await fs.promises.mkdir(dir, { recursive: true });
  const tmp = out.replace(/\.mkv$/, '.part.mkv');
  if (!encodersPromise) encodersPromise = media.detectEncoders().catch(() => ['libx264']);
  const encoders = await encodersPromise;
  try {
    await withTask(taskId, (signal) => require('./src/reverse').reverseClip(file, ent.info, ent.analysis, a, b, tmp, {
      signal, encoders, onProgress: (p) => sendProgress(e.sender, taskId, { progress: p }),
    }));
  } catch (err) {
    fs.promises.unlink(tmp).catch(() => {});
    throw err;
  }
  fs.renameSync(tmp, out);
  return { path: out };
}));

function buildJob(job) {
  const sources = {};
  for (const it of job.items) {
    if (it.type !== 'clip' || sources[it.src]) continue;
    const ent = library.get(it.src);
    if (!ent || !ent.analysis) throw new Error(`${path.basename(it.src)} is not analyzed yet`);
    sources[it.src] = { path: it.src, info: ent.info, analysis: ent.analysis };
  }
  return { ...job, sources };
}

ipcMain.handle('export:plan', wrap(async (e, job) => {
  const j = buildJob(job);
  const first = j.items.find((i) => i.type === 'clip');
  if (!first) return { parts: 0, encodedFrames: 0, totalFrames: 0 };
  const s = { ...job.settings, fps: job.settings.fps || j.sources[first.src].info.video.fps };
  const { parts } = plan(j.items, j.sources, s, { titles: job.titles || [] });
  return planSummary(parts);
}));

ipcMain.handle('export:run', wrap(async (e, { taskId, job }) => {
  const j = buildJob(job);
  if (!encodersPromise) encodersPromise = media.detectEncoders().catch(() => ['libx264']);
  j.settings = { ...j.settings, encoders: await encodersPromise };
  const outDir = path.dirname(job.output);
  j.tempDir = path.join(outDir, `.framestitch-tmp-${Date.now()}`);
  return withTask(taskId, (signal) => runExport(j, {
    signal,
    onProgress: (p) => sendProgress(e.sender, taskId, p),
    onLog: (l) => sendProgress(e.sender, taskId, { log: l }),
  }));
}));

ipcMain.handle('ffmpeg:status', wrap(async () => {
  try { return { ok: true, version: await media.version(), path: media.bin.ffmpeg }; } catch (e) { return { ok: false, error: e.message, platform: process.platform }; }
}));

ipcMain.handle('ffmpeg:download', wrap(async (e, { taskId }) => withTask(taskId, (signal) => installFfmpeg({
  signal,
  onProgress: (p) => sendProgress(e.sender, taskId, { progress: p }),
  onLog: (l) => sendProgress(e.sender, taskId, { log: l }),
}))));

ipcMain.handle('ffmpeg:choose', wrap(async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Choose the folder that contains ffmpeg and ffprobe', properties: ['openDirectory'] });
  if (r.canceled) return null;
  const dir = r.filePaths[0];
  const prev = loadSettings().ffmpegDir;
  saveSettings({ ffmpegDir: dir });
  const found = locateFfmpeg();
  try {
    if (!found.bundled || !found.ffmpeg.startsWith(dir)) throw new Error('ffmpeg and ffprobe were not found in that folder (or its "bin" subfolder).');
    return await media.version();
  } catch (err) {
    saveSettings({ ffmpegDir: prev || null });
    locateFfmpeg();
    throw err;
  }
}));

ipcMain.handle('app:selftest', wrap(async (e, { taskId }) => withTask(taskId, (signal) => require('./src/selftest').selfTest({
  signal, onLog: (l) => sendProgress(e.sender, taskId, { log: l }),
}))));

ipcMain.handle('task:cancel', (e, taskId) => {
  const t = tasks.get(taskId);
  if (t) t.abort();
  return true;
});

ipcMain.handle('app:info', wrap(async () => {
  if (!encodersPromise) encodersPromise = media.detectEncoders().catch(() => ['libx264']);
  let ver = '';
  try { ver = await media.version(); } catch (err) { ver = `FFmpeg not found (${err.message})`; }
  return { ffmpeg: media.bin.ffmpeg, bundled: ffInfo.bundled, version: ver, encoders: await encodersPromise, platform: process.platform, appVersion: app.getVersion() };
}));

const VIDEO_EXT = ['mp4', 'mkv', 'mov', 'm4v', 'webm', 'ts', 'm2ts', 'mts', 'flv', 'avi', 'wmv'];
const AUDIO_EXT = ['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'opus', 'wma', 'aif', 'aiff', 'amr', '3gp'];
const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'jfif', 'svg', 'webp', 'bmp', 'gif', 'avif'];

ipcMain.handle('dialog:openMedia', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Add videos, audio or pictures', properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Videos, audio and pictures', extensions: [...VIDEO_EXT, ...AUDIO_EXT, ...IMAGE_EXT] }, { name: 'Videos', extensions: VIDEO_EXT },
      { name: 'Audio recordings', extensions: AUDIO_EXT }, { name: 'Pictures', extensions: IMAGE_EXT }, { name: 'All files', extensions: ['*'] }],
  });
  return r.canceled ? [] : r.filePaths;
});

ipcMain.handle('dialog:openRecordings', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Add mic / phone recordings to match', properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Recordings', extensions: [...AUDIO_EXT, ...VIDEO_EXT] }, { name: 'All files', extensions: ['*'] }],
  });
  return r.canceled ? [] : r.filePaths;
});

ipcMain.handle('dialog:locate', async (e, name) => {
  const r = await dialog.showOpenDialog(win, { title: `Locate ${name}`, properties: ['openFile'],
    filters: [{ name: 'Videos', extensions: VIDEO_EXT }, { name: 'Pictures', extensions: IMAGE_EXT }, { name: 'All files', extensions: ['*'] }] });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('dialog:openProject', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Open project', properties: ['openFile'],
    filters: [{ name: 'FrameStitch project', extensions: ['fsproj'] }] });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('dialog:saveProject', async (e, defaultPath) => {
  const r = await dialog.showSaveDialog(win, { title: 'Save project', defaultPath,
    filters: [{ name: 'FrameStitch project', extensions: ['fsproj'] }] });
  return r.canceled ? null : r.filePath;
});

ipcMain.handle('dialog:exportPath', async (e, defaultPath) => {
  const r = await dialog.showSaveDialog(win, { title: 'Export video', defaultPath,
    filters: [{ name: 'MP4', extensions: ['mp4'] }, { name: 'Matroska (MKV)', extensions: ['mkv'] }, { name: 'QuickTime (MOV)', extensions: ['mov'] }] });
  return r.canceled ? null : r.filePath;
});

// ---- fonts and title images ----------------------------------------------------
const fonts = require('./src/fonts');
let fontCache = null;
ipcMain.handle('fonts:list', wrap(async () => {
  const f = path.join(app.getPath('userData'), 'fonts.json');
  if (!fontCache) { try { fontCache = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { fontCache = {}; } }
  const list = fonts.listSystemFonts(fontCache);
  try { fs.writeFileSync(f, JSON.stringify(fontCache)); } catch (_) { /* read-only profile */ }
  return list;
}));
ipcMain.handle('fonts:info', wrap(async (e, file) => {
  if (!fs.existsSync(file)) throw new Error(`Font file not found: ${file}`);
  const st = fs.statSync(file);
  return { path: file, size: st.size, mtime: st.mtimeMs, ...fonts.parseFont(file) };
}));
ipcMain.handle('fonts:read', wrap(async (e, file) => new Uint8Array(await fs.promises.readFile(file))));
// pictures: the file's bytes (decoded in the renderer, which draws preview and export)
ipcMain.handle('image:read', wrap(async (e, file) => {
  if (!IMAGE_EXT.includes(path.extname(file).slice(1).toLowerCase())) throw new Error('Not a picture file');
  if (!fs.existsSync(file)) throw new Error('File not found');
  const st = await fs.promises.stat(file);
  if (st.size > 400 * 1024 * 1024) throw new Error('The picture file is too large');
  return { bytes: new Uint8Array(await fs.promises.readFile(file)), size: st.size, mtime: st.mtimeMs };
}));
ipcMain.handle('dialog:openFont', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Load font files', properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Fonts', extensions: ['ttf', 'otf', 'ttc', 'woff', 'woff2'] }, { name: 'All files', extensions: ['*'] }] });
  return r.canceled ? [] : r.filePaths;
});
ipcMain.handle('dialog:locateFont', async (e, name) => {
  const r = await dialog.showOpenDialog(win, { title: `Locate font ${name}`, properties: ['openFile'],
    filters: [{ name: 'Fonts', extensions: ['ttf', 'otf', 'ttc', 'woff', 'woff2'] }, { name: 'All files', extensions: ['*'] }] });
  return r.canceled ? null : r.filePaths[0];
});
// Rendered title images are cached between exports (keyed by everything that
// affects their pixels); old entries are removed at start-up.
function titleCacheDir() { return userDir('titlecache'); }
ipcMain.handle('fx:cacheDir', () => titleCacheDir());
ipcMain.handle('fx:write', wrap(async (e, file, data, append) => {
  const dir = path.resolve(titleCacheDir());
  if (!path.resolve(file).startsWith(dir + path.sep)) throw new Error('Title images can only be written to the title cache');
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await (append ? fs.promises.appendFile : fs.promises.writeFile)(file, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  return true;
}));
function cleanTitleCache() {
  const dir = titleCacheDir();
  const old = Date.now() - 14 * 86400e3;
  for (const d of fs.readdirSync(dir)) {
    const p = path.join(dir, d);
    try { if (fs.statSync(p).mtimeMs < old) fs.rmSync(p, { recursive: true, force: true }); } catch (_) { /* in use */ }
  }
}

ipcMain.handle('fs:readText', wrap(async (e, f) => fs.promises.readFile(f, 'utf8')));
ipcMain.handle('fs:writeText', wrap(async (e, f, text) => {
  const tmp = f + '.tmp';
  await fs.promises.writeFile(tmp, text, 'utf8');
  await fs.promises.rename(tmp, f);
  return true;
}));
ipcMain.handle('fs:exists', (e, f) => { try { return fs.existsSync(f); } catch (_) { return false; } });
ipcMain.handle('path:info', (e, f) => ({ dir: path.dirname(f), base: path.basename(f), ext: path.extname(f), name: path.basename(f, path.extname(f)), sep: path.sep }));
ipcMain.handle('shell:showItem', (e, f) => { shell.showItemInFolder(f); return true; });
ipcMain.handle('shell:openPath', (e, f) => shell.openPath(f));
ipcMain.handle('app:setTitle', (e, t) => { if (win) win.setTitle(t); return true; });
ipcMain.on('app:close-confirmed', () => { allowClose = true; if (win) win.close(); });

// ---------------------------------------------------------------------------

function menuItem(label, cmd, accelerator) {
  return { label, accelerator, registerAccelerator: false, click: () => win && win.webContents.send('menu', cmd) };
}

function buildMenu() {
  const template = [
    { label: 'File', submenu: [
      menuItem('New Project', 'new', 'CmdOrCtrl+N'),
      menuItem('Open Project…', 'open', 'CmdOrCtrl+O'),
      menuItem('Save Project', 'save', 'CmdOrCtrl+S'),
      menuItem('Save Project As…', 'saveAs', 'CmdOrCtrl+Shift+S'),
      { type: 'separator' },
      menuItem('Add Media…', 'import', 'CmdOrCtrl+I'),
      menuItem('Match Audio…', 'matchAudio', 'CmdOrCtrl+M'),
      menuItem('Export Video…', 'export', 'CmdOrCtrl+E'),
      { type: 'separator' },
      { role: 'quit', label: 'Exit' },
    ] },
    { label: 'Edit', submenu: [
      menuItem('Undo', 'undo', 'CmdOrCtrl+Z'),
      menuItem('Redo', 'redo', 'CmdOrCtrl+Shift+Z'),
      { type: 'separator' },
      menuItem('Split at Playhead (selected clip only, if any)', 'split', 'CmdOrCtrl+D'),
      menuItem('Ripple Delete', 'rippleDelete', 'Delete'),
      menuItem('Delete (Leave Gap)', 'lift', 'Shift+Delete'),
      menuItem('Unlink Audio', 'unlink', 'CmdOrCtrl+Alt+L'),
      menuItem('Reverse Clip', 'reverseClip'),
      { type: 'separator' },
      menuItem('Add Title', 'addTitle', 'T'),
      menuItem('Add Transition', 'addTransition', 'CmdOrCtrl+T'),
      menuItem('Copy', 'copy', 'CmdOrCtrl+C'),
      menuItem('Cut', 'cut', 'CmdOrCtrl+X'),
      menuItem('Paste at Playhead', 'paste', 'CmdOrCtrl+V'),
      { type: 'separator' },
      menuItem('Trim Start to Playhead', 'trimStart', 'CmdOrCtrl+Shift+['),
      menuItem('Trim End to Playhead', 'trimEnd', 'CmdOrCtrl+Shift+]'),
      { type: 'separator' },
      menuItem('Mark In', 'markIn', 'I'),
      menuItem('Mark Out', 'markOut', 'O'),
      menuItem('Mark Clip', 'markClip', 'X'),
      menuItem('Clear In/Out', 'clearMarks', 'Alt+X'),
      { type: 'separator' },
      menuItem('Select All', 'selectAll', 'CmdOrCtrl+A'),
      menuItem('Deselect All', 'deselect', 'Esc'),
    ] },
    { label: 'View', submenu: [
      menuItem('Snapping', 'toggleSnap', 'N'),
      menuItem('Ripple Edits', 'toggleRipple', 'R'),
      menuItem('Zoom In', 'zoomIn', '='),
      menuItem('Zoom Out', 'zoomOut', '-'),
      menuItem('Zoom to Fit', 'zoomFit', 'Shift+Z'),
      { type: 'separator' },
      menuItem('Find Loading Screens…', 'scan', 'CmdOrCtrl+L'),
      { type: 'separator' },
      { label: 'Toggle Developer Tools', accelerator: 'F12', click: () => win && win.webContents.toggleDevTools() },
    ] },
    { label: 'Help', submenu: [
      menuItem('Keyboard Shortcuts', 'help', 'F1'),
      menuItem('Run Self-Test…', 'selftest'),
      menuItem('FFmpeg Setup…', 'ffmpegSetup'),
      menuItem('About FrameStitch', 'about'),
    ] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1500, height: 920, minWidth: 1000, minHeight: 640,
    backgroundColor: '#161618', title: 'FrameStitch', show: false,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => { win.maximize(); win.show(); });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('did-finish-load', () => win.webContents.setVisualZoomLevelLimits(1, 1));
  win.on('close', (e) => {
    if (allowClose) return;
    e.preventDefault();
    win.webContents.send('app:close-requested');
  });
  win.on('closed', () => { win = null; });
}

app.whenReady().then(() => {
  locateFfmpeg();
  try { cleanTitleCache(); } catch (_) { /* ignore */ }
  buildMenu();
  createWindow();
});

app.on('window-all-closed', () => {
  for (const t of tasks.values()) t.abort();
  app.quit();
});
