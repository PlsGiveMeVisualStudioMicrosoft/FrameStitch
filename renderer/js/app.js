'use strict';
/* global U, S, P, T, UI, TT, INS, FX */

const APP = (() => {
  const st = S.state;
  let exporting = false;
  let scanTask = null;
  let kHeld = false;
  let titleClipboard = null; // copied titles: [{ ...title, off }]
  const analysisQueue = [];
  let analyzing = false;
  const RECOVERY_KEY = 'framestitch:recovery';

  // ---- import ------------------------------------------------------------------
  // Normal import: videos go to the end of the timeline, audio files go to the
  // Media panel (drag them onto an audio track). Files are sorted by what they
  // contain, not their extension (phones save audio-only recordings as .mp4).
  const VIDEO_RE = /\.(mp4|mkv|mov|m4v|webm|ts|m2ts|mts|flv|avi|wmv)$/i;
  const AUDIO_RE = /\.(mp3|m4a|aac|wav|flac|ogg|opus|wma|aif|aiff|amr|3gp)$/i;

  async function probeAll(paths) {
    return Promise.all(paths.map((p) => U.call('media:probeAny', p).then((r) => ({ p, r }), (e) => ({ p, e }))));
  }
  function badList(bad) {
    return bad.map((b) => `${U.basename(b.p)}: ${b.e ? b.e.message : 'no video or audio'}`).join('\n');
  }

  async function addFiles(paths, { sort = true } = {}) {
    paths = paths.filter(Boolean);
    const proj = paths.find((p) => /\.fsproj$/i.test(p));
    if (proj) { openProject(proj); return; }
    const cand = paths.filter((p) => VIDEO_RE.test(p) || AUDIO_RE.test(p));
    if (paths.length - cand.length) U.toast(`Skipped ${paths.length - cand.length} file(s) that don't look like video or audio.`);
    const known = new Set([...st.sources.values(), ...st.audios.values()].map((x) => x.path));
    const fresh = cand.filter((p) => !known.has(p));
    if (cand.length - fresh.length) U.toast(`${cand.length - fresh.length} file(s) are already in the project.`);
    if (!fresh.length) return;
    const before = S.takeSnapshot();
    U.$('#status-left').textContent = `Reading ${fresh.length} file(s)…`;
    const probed = await probeAll(fresh);
    U.$('#status-left').textContent = '';
    const vids = probed.filter((x) => x.r && x.r.info.video);
    const auds = probed.filter((x) => x.r && !x.r.info.video && x.r.info.audio.length);
    const bad = probed.filter((x) => !x.r || (!x.r.info.video && !x.r.info.audio.length));
    if (bad.length) U.toast(`Could not add:\n${badList(bad)}`, { error: true });
    if (sort) vids.sort((a, b) => U.naturalCompare(U.basename(a.p), U.basename(b.p)));
    const newSrc = vids.map((x) => { const sx = S.addSource({ id: U.uid('s'), path: x.p, name: U.basename(x.p), status: 'queued' }); applyProbe(sx, x.r); return sx; });
    const newAud = auds.map((x) => {
      const a = { id: U.uid('m'), path: x.p, name: U.basename(x.p), info: x.r.info, url: x.r.url, status: 'ready' };
      st.audios.set(a.id, a);
      return a;
    });
    const wasEmpty = S.total === 0;
    for (const sx of newSrc) st.clips.push({ id: U.uid(), type: 'clip', src: sx.id, in: 0, out: sx.frameCount });
    S.pushUndo(`Import ${newSrc.length + newAud.length} file${newSrc.length + newAud.length > 1 ? 's' : ''}`, before);
    S.emit('sources');
    if (newSrc.length && (wasEmpty || T.fitted)) T.zoomFit();
    for (const sx of newSrc) queueAnalysis(sx);
    for (const a of newAud) prepareAudioFile(a);
    if (newAud.length) U.toast(`${newAud.length} audio file${newAud.length > 1 ? 's are' : ' is'} in the Media panel. Drag onto the timeline to use.`);
    P.refresh();
  }

  // waveform + exact-seeking preview copy for any audio-only file
  async function prepareAudioFile(x) {
    try {
      const r = await U.task('audio:prepare', { file: x.path, streamIndex: x.info.audio[0].index });
      x.peaks = r.peaks; x.peaksPerSec = r.peaksPerSec; x.previewUrl = r.previewUrl;
      S.emit('sources');
      T.invalidate();
    } catch (e) { U.toast(`${x.name}: ${e.message}`, { error: true }); }
  }

  // ---- Match audio (external mic / phone recordings) -------------------------------
  async function addExternals(paths) {
    const known = new Set([...st.externals.values()].map((x) => x.path));
    const fresh = paths.filter((p) => p && !known.has(p));
    if (!fresh.length) return;
    const before = S.takeSnapshot();
    const probed = await probeAll(fresh);
    const ok = probed.filter((x) => x.r && x.r.info.audio.length);
    const bad = probed.filter((x) => !x.r || !x.r.info.audio.length);
    if (bad.length) U.toast(`Could not add:\n${badList(bad)}`, { error: true });
    for (const x of ok) {
      const e = { id: U.uid('x'), path: x.p, name: U.basename(x.p), info: x.r.info, url: x.r.url, status: 'ready' };
      st.externals.set(e.id, e);
      prepareAudioFile(e);
    }
    S.pushUndo(`Add ${ok.length} recording${ok.length === 1 ? '' : 's'}`, before);
    S.emit('sources');
  }

  // dragged from the Media panel onto the Match audio tab
  async function addRecordingFromMedia(what) {
    const f = what.kind === 'audio' ? st.audios.get(what.id) : S.src(what.id);
    if (!f) return;
    UI.showTab('audio');
    if ([...st.externals.values()].some((x) => x.path === f.path)) { U.toast(`${f.name} is already in Match audio.`); return; }
    await addExternals([f.path]);
  }

  async function probeExternal(x) {
    try {
      const r = await U.call('media:probeAny', x.path);
      if (!r.info.audio.length) throw new Error('no audio');
      x.info = r.info; x.url = r.url; x.status = 'ready';
    } catch (e) {
      x.status = /not found/i.test(e.message) ? 'missing' : 'error';
      x.error = e.message;
    }
    S.emit('sources');
  }

  let syncChain = Promise.resolve();
  function runSync(onlyIds, { force = false } = {}) {
    syncChain = syncChain.then(() => doSync(onlyIds, force)).catch((e) => U.toast(`Audio matching failed: ${e.message}`, { error: true }));
    return syncChain;
  }

  async function doSync(onlyIds, force) {
    const exts = [...st.externals.values()].filter((x) => x.info);
    const srcs = [...st.sources.values()].filter((sx) => sx.info && sx.info.audio.length
      && (!onlyIds || onlyIds.includes(sx.id)) && (force || !(sx.sync && sx.sync.manual)) && (force || !sx.noSync));
    if (!exts.length) { U.toast('Add the mic/phone recordings first.'); return; }
    if (!srcs.length) { U.toast('There are no videos with sound to match against.'); return; }
    const before = S.takeSnapshot();
    UI.setSyncState({ label: 'Matching…', progress: 0 });
    try {
      const res = await U.task('sync:run', {
        cams: srcs.map((sx) => ({ id: sx.id, path: sx.path, audioIndex: sx.info.audio[0].index })),
        exts: exts.map((x) => ({ id: x.id, path: x.path, audioIndex: x.info.audio[0].index })),
      }, (p) => { if (p.progress != null) UI.setSyncState({ label: p.stage || 'Matching…', progress: p.progress }); });
      let n = 0;
      for (const sx of srcs) {
        const r = res[sx.id];
        if (r && !r.none) { sx.sync = { ext: r.ext, offset: r.offset, ratio: r.ratio, z: r.z }; sx.noSync = false; n++; }
        else { sx.sync = null; sx.syncNote = r ? r.reason : ''; }
      }
      S.pushUndo('Match audio', before);
      U.toast(`Matched ${n} of ${srcs.length} video file${srcs.length > 1 ? 's' : ''}.` + (srcs.length - n ? ` ${srcs.length - n} had no overlapping sound.` : ''));
    } finally {
      UI.setSyncState(null);
      S.emit('sources');
      T.invalidate();
      P.refresh();
    }
  }

  function removeExternal(id) {
    S.edit('Remove recording', () => {
      st.externals.delete(id);
      for (const sx of st.sources.values()) if (sx.sync && sx.sync.ext === id) sx.sync = null;
      return true;
    });
    P.forgetAux();
  }
  // Move the matched mic audio of one video file earlier/later by `sec`
  function nudgeSync(srcId, sec) {
    S.edit('Nudge mic audio', () => {
      const sx = S.src(srcId);
      if (!sx || !sx.sync) return false;
      sx.sync = { ...sx.sync, offset: sx.sync.offset + sec, manual: true };
      return true;
    });
  }
  function unlinkSync(srcId) {
    S.edit('Unmatch', () => { const sx = S.src(srcId); if (!sx) return false; sx.sync = null; sx.noSync = true; return true; });
  }
  function resync(srcId) { const sx = S.src(srcId); if (sx) { sx.noSync = false; runSync([srcId], { force: true }); } }

  // ---- track mute / lock ------------------------------------------------------------
  function toggleMute(lane, k = 0, value) {
    if (lane === 'ext') st.mute.ext = value != null ? value : !st.mute.ext;
    else if (lane === 'cam') { const m = [...st.mute.cam]; m[k] = value != null ? value : !m[k]; st.mute.cam = m; }
    else { const t = S.track(k); if (!t) return; t.muted = value != null ? value : !t.muted; }
    S.setDirty(true);
    T.invalidate();
    TT.redraw();
    P.refresh();
    S.emit('sources');
  }
  function toggleLock(trackId) {
    const t = S.track(trackId);
    if (!t) return;
    t.locked = !t.locked;
    S.setDirty(true);
    T.invalidate();
  }

  // ---- drag from the Media panel onto the timeline ---------------------------------
  // what: { kind: 'video'|'audio', id }, where: { lane: 'v'|'free'|'new', trackId, frame, index }
  function dropMedia(what, where) {
    if (what.kind === 'video') {
      const sx = S.src(what.id);
      if (!sx || !sx.info) return;
      if (where.lane === 'free' || where.lane === 'new') {
        if (!sx.info.audio.length) { U.toast(`${sx.name} has no audio.`); return; }
        S.edit('Add audio', () => {
          const tid = where.lane === 'new' ? S.addTrack().id : where.trackId;
          return !!S.addAudioClip({ track: tid, kind: 'src', ref: sx.id, stream: 0, start: Math.max(0, where.frame), in: S.srcTime(sx, 0) });
        });
      } else {
        S.edit('Insert clip', () => !!S.insertSourceAt(sx.id, where.index));
      }
      return;
    }
    const a = st.audios.get(what.id);
    if (!a) return;
    S.edit('Add audio', () => {
      const tid = where.lane === 'free' ? where.trackId : S.addTrack().id;
      return !!S.addAudioClip({ track: tid, kind: 'audio', ref: a.id, stream: 0, start: Math.max(0, where.frame) });
    });
  }

  async function probeSource(s) {
    try {
      const r = await U.call('media:probe', s.path);
      applyProbe(s, r);
    } catch (e) {
      s.status = /not found/i.test(e.message) ? 'missing' : 'error';
      s.error = e.message;
      if (s.status === 'error') U.toast(`${s.name}: ${e.message}`, { error: true });
    }
    S.emit('sources');
  }

  function applyProbe(s, r) {
    if (!r.info.video) throw new Error(`${s.name} has no video (audio only)`);
    s.info = r.info;
    s.url = r.url;
    s.fps = r.info.video.fps;
    s.firstTime = Math.max(0, (r.info.video.startTime || 0) - (r.info.startTime || 0));
    s.estCount = Math.max(1, Math.round((r.info.duration - s.firstTime) * s.fps.value));
    if (!s.frames) s.frameCount = s.estCount;
    s.status = s.frames ? 'ready' : 'queued';
    if (!st.fps) {
      st.fps = { ...s.fps };
      st.width = r.info.video.width;
      st.height = r.info.video.height;
    }
  }

  function queueAnalysis(s) {
    if (s.frames || analysisQueue.includes(s)) return;
    s.status = 'queued';
    analysisQueue.push(s);
    pumpAnalysis();
  }

  async function pumpAnalysis() {
    if (analyzing) return;
    analyzing = true;
    try {
      while (analysisQueue.length) {
        const s = analysisQueue.shift();
        if (!st.sources.has(s.id) || !s.info) continue;
        s.status = 'analyzing';
        s.progress = 0;
        S.emit('sources');
        let last = 0;
        try {
          const an = await U.task('media:analyze', { file: s.path }, (p) => {
            s.progress = p.progress;
            const now = Date.now();
            if (now - last > 300) { last = now; S.emit('sources'); }
          });
          s.frames = an.frames;
          s.keys = an.keys;
          s.allKeys = an.allKeys;
          s.lastDuration = an.lastDuration;
          s.waveforms = an.waveforms;
          s.peaksPerSec = an.peaksPerSec;
          const est = s.frameCount;
          s.frameCount = an.frames.length;
          s.status = 'ready';
          // Clips made before analysis used an estimated frame count
          for (const c of st.clips) {
            if (c.type !== 'clip' || c.src !== s.id) continue;
            if (c.out === est || c.out > s.frameCount) c.out = s.frameCount;
            if (c.in >= c.out) c.in = Math.max(0, c.out - 1);
          }
          S.afterChange({ clean: !st.dirty });
          P.refresh();
        } catch (e) {
          s.status = 'error';
          s.error = `Analysis failed: ${e.message}`;
          U.toast(`${s.name}: ${e.message}`, { error: true });
        }
        S.emit('sources');
      }
    } finally { analyzing = false; }
  }

  function appendSource(id) {
    const s = S.src(id);
    if (!s || !s.info) return;
    S.edit('Add clip', () => { st.clips.push({ id: U.uid(), type: 'clip', src: s.id, in: 0, out: s.frameCount }); });
    T.ensureVisible(S.total - 1);
  }

  function removeSource(id) {
    if (st.clips.some((c) => c.type === 'clip' && c.src === id) || st.aclips.some((a) => a.kind === 'src' && a.ref === id)) return;
    P.forget(id);
    S.edit('Remove file', () => { st.sources.delete(id); st.detections = st.detections.filter((d) => d.src !== id); return true; });
  }
  function removeAudio(id) {
    if (st.aclips.some((a) => a.kind === 'audio' && a.ref === id)) { U.toast('This audio file is used on the timeline.'); return; }
    S.edit('Remove file', () => st.audios.delete(id));
  }

  async function relink(s) {
    const p = await window.api.invoke('dialog:locate', s.name);
    if (!p) return;
    s.path = p;
    s.name = U.basename(p);
    s.status = 'probing';
    s.frames = null;
    s.proxyUrl = null; s.proxyKind = null; s.calibratedUrl = null;
    S.emit('sources');
    await probeSource(s);
    if (s.info) queueAnalysis(s);
    S.setDirty(true);
    P.refresh();
  }

  // a font file moved: point every title that used it at the new file
  async function locateFont(oldPath) {
    const name = U.basename(oldPath);
    const p = await window.api.invoke('dialog:locateFont', name);
    if (!p) return;
    const f = await TT.ensureFont(p);
    if (!f || f.status !== 'ready') { U.toast(`Could not load ${U.basename(p)}: ${f ? f.error : ''}`, { error: true }); return; }
    S.edit('Locate font', () => {
      let any = false;
      for (const t of st.tclips) if (t.fontPath === oldPath) { t.fontPath = p; t.fontName = `${f.family} ${f.style}`.trim(); any = true; }
      return any;
    });
    TT.forgetFont(oldPath);
    TT.redraw();
    INS.render(true);
    S.emit('sources');
  }

  async function relinkExternal(x) {
    const p = await window.api.invoke('dialog:locate', x.name);
    if (!p) return;
    x.path = p; x.name = U.basename(p); x.status = 'probing'; x.peaks = null; x.previewUrl = null;
    await probeExternal(x);
    if (x.info) { prepareAudioFile(x); S.setDirty(true); }
  }

  // ---- project ------------------------------------------------------------------
  async function confirmDiscard() {
    if (!st.dirty || !st.clips.length) return true;
    const r = await UI.choice('Unsaved changes', 'Save changes to this project first?', [
      { label: 'Cancel', value: 'cancel' }, { label: "Don't save", value: 'discard', danger: true }, { label: 'Save', value: 'save', primary: true }]);
    if (r === 'save') return save();
    return r === 'discard';
  }

  async function newProject() {
    if (exporting) { U.toast('Wait for the export to finish.'); return; }
    if (!(await confirmDiscard())) return;
    P.stop();
    S.reset();
    clearRecovery();
    UI.renderDetections();
    T.zoomFit();
    P.refresh();
    updateTitle();
  }

  async function openProject(file) {
    if (exporting) { U.toast('Wait for the export to finish.'); return; }
    if (!(await confirmDiscard())) return;
    if (!file) file = await window.api.invoke('dialog:openProject');
    if (!file) return;
    let j;
    try { j = JSON.parse(await U.call('fs:readText', file)); } catch (e) { U.toast(`Could not open project: ${e.message}`, { error: true }); return; }
    await loadProjectData(j);
    st.projectPath = file;
    S.setDirty(false);
    clearRecovery();
    updateTitle();
  }

  async function loadProjectData(j) {
    P.stop();
    S.reset();
    st.fps = j.fps || null;
    st.width = j.width || 0;
    st.height = j.height || 0;
    st.snap = j.snap !== false;
    st.detectOpts = { ...st.detectOpts, ...(j.detectOpts || {}) };
    st.exportSettings = j.exportSettings || null;
    const srcs = (j.sources || []).map((x) => S.addSource({ id: x.id, path: x.path, name: U.basename(x.path), color: x.color, status: 'probing', sync: x.sync || null }));
    for (const x of j.externals || []) st.externals.set(x.id, { id: x.id, path: x.path, name: U.basename(x.path), status: 'probing' });
    for (const x of j.audios || []) st.audios.set(x.id, { id: x.id, path: x.path, name: U.basename(x.path), status: 'probing' });
    st.mute = { cam: [], ext: false, ...(j.mute || {}) };
    st.atracks = j.atracks || [];
    st.aclips = j.aclips || [];
    st.ttracks = j.ttracks || [];
    st.tclips = (j.tclips || []).map((t) => ({ ...FX.defaultTitle(), ...t }));
    const fontPaths = [...new Set(st.tclips.map((t) => t.fontPath).filter(Boolean))];
    const fontsLoaded = Promise.all(fontPaths.map((p) => TT.ensureFont(p)));
    await Promise.all([...srcs.map(probeSource), ...[...st.externals.values(), ...st.audios.values()].map(probeExternal)]);
    for (const x of [...st.externals.values(), ...st.audios.values()]) if (x.info) prepareAudioFile(x);
    st.clips = (j.clips || []).filter((c) => c.type === 'gap' || st.sources.has(c.src));
    // until analysis finishes, trust the frame counts the project was saved with
    for (const s of srcs) {
      if (!s.info) continue;
      const maxOut = Math.max(0, ...st.clips.filter((c) => c.type === 'clip' && c.src === s.id).map((c) => c.out));
      if (maxOut > s.frameCount) { s.frameCount = maxOut; s.estCount = maxOut; }
    }
    st.detections = j.detections || [];
    st.markIn = j.markIn != null ? j.markIn : null;
    st.markOut = j.markOut != null ? j.markOut : null;
    S.sanitize();
    S.afterChange({ clean: true });
    S.clearHistory();
    S.setPlayhead(j.playhead || 0, { force: true });
    T.zoomFit();
    for (const s of srcs) if (s.info) queueAnalysis(s);
    updateSnapBtn();
    UI.renderDetections();
    const missing = srcs.filter((s) => s.status === 'missing');
    if (missing.length) U.toast(`${missing.length} file(s) could not be found. Use "Locate…" in the Media panel.`, { error: true });
    P.refresh();
    const fl = await fontsLoaded;
    const badF = fl.filter((f) => f && f.status !== 'ready');
    if (badF.length) U.toast(`${badF.length} font file(s) used by titles could not be found:\n${badF.map((f) => f.path).join('\n')}\nUse "Locate…" under Fonts in the Media panel.`, { error: true });
    S.emit('sources');
    TT.redraw();
  }

  async function save() {
    if (!st.projectPath) return saveAs();
    try {
      await U.call('fs:writeText', st.projectPath, JSON.stringify(S.toProject(), null, 1));
      S.setDirty(false);
      clearRecovery();
      updateTitle();
      U.$('#status-left').textContent = `Saved ${U.basename(st.projectPath)}`;
      setTimeout(() => { U.$('#status-left').textContent = ''; }, 2500);
      return true;
    } catch (e) { U.toast(`Could not save: ${e.message}`, { error: true }); return false; }
  }

  async function saveAs() {
    const first = [...st.sources.values()][0];
    let def = 'Untitled.fsproj';
    if (st.projectPath) def = st.projectPath;
    else if (first) def = `${U.dirname(first.path)}${U.sepOf(first.path)}${U.stripExt(first.name)}.fsproj`;
    const p = await window.api.invoke('dialog:saveProject', def);
    if (!p) return false;
    st.projectPath = p;
    return save();
  }

  function updateTitle() {
    const name = st.projectPath ? U.basename(st.projectPath) : 'Untitled';
    window.api.invoke('app:setTitle', `${st.dirty ? '• ' : ''}${name} · FrameStitch`);
  }

  // Autosave to local storage so a crash doesn't lose work
  const saveRecovery = U.debounce(() => {
    try {
      if (!st.clips.length || !st.dirty) return;
      localStorage.setItem(RECOVERY_KEY, JSON.stringify({ ...S.toProject(), projectPath: st.projectPath }));
    } catch (_) { /* storage full or blocked */ }
  }, 1500);
  function clearRecovery() { try { localStorage.removeItem(RECOVERY_KEY); } catch (_) {} }
  function offerRecovery() {
    let j = null;
    try { j = JSON.parse(localStorage.getItem(RECOVERY_KEY) || 'null'); } catch (_) {}
    if (!j || !j.clips || !j.clips.length) return;
    U.toast(`Unsaved work from ${new Date(j.savedAt).toLocaleString()} was found.`, {
      ms: 0,
      actions: [
        { label: 'Restore', primary: true, run: async () => { await loadProjectData(j); st.projectPath = j.projectPath || null; S.setDirty(true); updateTitle(); } },
        { label: 'Discard', run: clearRecovery },
      ],
    });
  }

  // ---- export -------------------------------------------------------------------
  function buildJob(settings) {
    // effective transitions (shortened to the frames the clips have)
    const trIn = new Map(), trOut = new Map();
    for (const t of S.transitions) {
      if (t.x + t.y <= 0) continue;
      if (t.edge === 'in') trIn.set(t.clip, { type: t.type, x: t.x, y: t.y, two: t.twoSided });
      else trOut.set(t.clip, { type: t.type, x: t.x });
    }
    const items = S.layout.map((L) => (L.c.type === 'gap'
      ? { type: 'gap', frames: L.len }
      : { type: 'clip', src: S.src(L.c.src).path, a: L.c.in, b: L.c.out, gain: L.c.gain != null ? L.c.gain : 1, unlinked: !!L.c.unlinked,
        tin: trIn.get(L.c.id) || null, tout: trOut.get(L.c.id) || null }));
    // audible audio / visible titles that run on past the video: black until they end
    let end = S.total;
    for (const a of st.aclips) { const k = st.atracks.find((t) => t.id === a.track); if (k && !k.muted) end = Math.max(end, a.start + a.len); }
    for (const t of st.tclips) { const k = st.ttracks.find((x) => x.id === t.track); if (k && !k.muted) end = Math.max(end, t.start + t.len); }
    if (end > S.total) items.push({ type: 'gap', frames: end - S.total });
    // titles on visible text tracks, bottom track first
    const titleList = [];
    st.ttracks.forEach((k, z) => { if (!k.muted) for (const t of st.tclips) if (t.track === k.id && t.start < end && t.len > 0) titleList.push({ t, z }); });
    const titles = titleList.map(({ t }) => ({ start: t.start, len: t.len }));
    const { output, ...rest } = settings;
    // synced external recordings, keyed by video file path
    const sync = {};
    for (const s of st.sources.values()) {
      const x = s.sync && st.externals.get(s.sync.ext);
      if (x && x.info) sync[s.path] = { path: x.path, streamIndex: x.info.audio[0].index, offset: s.sync.offset, ratio: s.sync.ratio, extDuration: x.info.duration };
    }
    const used = new Set(items.filter((i) => i.type === 'clip').map((i) => i.src));
    const names = [...new Set(Object.entries(sync).filter(([k]) => used.has(k)).map(([, v]) => U.stripExt(U.basename(v.path))))];
    const audio = {
      mutedCamTracks: st.mute.cam.map((m, i) => (m ? i : -1)).filter((i) => i >= 0),
      external: names.length > 0 && !st.mute.ext,
      fillGaps: true,
      externalTitle: names.length === 1 ? names[0] : 'External audio',
    };
    // free audio tracks (unmuted), positions in output seconds
    const fps = S.fpsV();
    const free = st.atracks.filter((t) => !t.muted).map((t) => ({
      title: 'Audio',
      clips: st.aclips.filter((a) => a.track === t.id).map((a) => {
        const m = S.mediaOf(a);
        if (!m || !m.path) return null;
        return { path: m.path, streamIndex: m.streamIndex, start: a.start / fps, dur: a.len / fps, in: a.in, rate: a.rate || 1, gain: a.gain != null ? a.gain : 1 };
      }).filter(Boolean),
    })).filter((t) => t.clips.length);
    return { items, output, audio, sync, free, titles, titleList, settings: { ...rest, fps: st.fps, width: st.width, height: st.height } };
  }
  function setExporting(v) { exporting = v; }

  // ---- loading screens --------------------------------------------------------------
  async function runScan(opts) {
    const ids = [...new Set(st.clips.filter((c) => c.type === 'clip').map((c) => c.src))];
    const srcs = ids.map((id) => S.src(id)).filter((s) => s && s.info && s.status !== 'missing' && s.status !== 'error');
    if (!srcs.length) return;
    for (const s of srcs) queueAnalysis(s);
    let cancelled = false;
    scanTask = { cancel: () => { cancelled = true; if (scanTask && scanTask.cur) scanTask.cur.cancel(); } };
    const found = [];
    try {
      for (let i = 0; i < srcs.length; i++) {
        const s = srcs[i];
        const label = (p) => `Scanning ${i + 1}/${srcs.length}: ${s.name} ${Math.round(p * 100)}%`;
        UI.setScanState({ label: label(0), progress: i / srcs.length });
        while (!s.frames && s.status !== 'error') {
          UI.setScanState({ label: `Waiting for ${s.name} to finish analyzing…`, progress: i / srcs.length });
          await new Promise((r) => setTimeout(r, 400));
          if (cancelled) throw Object.assign(new Error('Cancelled'), { cancelled: true });
        }
        if (s.status === 'error') continue;
        const tk = U.taskWithId('media:detectBlack', { file: s.path, opts }, (p) => {
          if (p.progress != null) UI.setScanState({ label: label(p.progress), progress: (i + p.progress) / srcs.length });
        });
        scanTask.cur = tk;
        const res = await tk.promise;
        for (const r of res) found.push({ id: U.uid('d'), src: s.id, a: r.a, b: r.b, checked: true });
        if (cancelled) throw Object.assign(new Error('Cancelled'), { cancelled: true });
      }
      const scanned = new Set(srcs.map((s) => s.id));
      st.detections = [...st.detections.filter((d) => !scanned.has(d.src)), ...found];
      S.setDirty(true);
      const n = S.detectionRanges().length;
      U.toast(n ? `Found ${n} loading screen${n > 1 ? 's' : ''}. Review them in the panel on the right.` : 'No loading screens found. Try raising "Black level" or lowering "Black share of screen".');
    } catch (e) {
      if (!e.cancelled) U.toast(`Scan failed: ${e.message}`, { error: true });
    } finally {
      scanTask = null;
      UI.setScanState(null);
      T.invalidate();
    }
  }
  function cancelScan() { if (scanTask) scanTask.cancel(); }

  function focusDetection(r) {
    if (P.playing || P.reversing) P.stop();
    S.setMarks(r.start, r.end - 1);
    S.setPlayhead(r.start);
    T.ensureVisible(r.start, 'center');
    UI.setCurrentDet(r.key);
  }

  function stepDetection(dir) {
    const ranges = S.detectionRanges();
    if (!ranges.length) { U.toast('No loading screens found yet. Use Find loading screens first.'); return; }
    const ph = st.playhead;
    let r;
    if (dir > 0) r = ranges.find((x) => x.start > ph) || ranges[ranges.length - 1];
    else r = [...ranges].reverse().find((x) => x.start < ph) || ranges[0];
    focusDetection(r);
  }

  function cutDetections(ranges) {
    if (!ranges.length) return;
    const pad = st.detectOpts.pad || 0;
    const sorted = [...ranges].sort((a, b) => b.start - a.start);
    let total = 0;
    const ok = S.edit(`Cut ${ranges.length} loading screen${ranges.length > 1 ? 's' : ''}`, () => {
      let any = false;
      for (const r of sorted) {
        const a = r.start + pad, b = r.end - pad;
        if (b <= a) continue;
        if (S.deleteRange(a, b)) { any = true; total += b - a; }
      }
      st.markIn = null; st.markOut = null;
      return any;
    });
    if (ok) {
      UI.setCurrentDet(null);
      U.toast(`Removed ${U.dur(total / st.fps.value)} of loading screens. Ctrl+Z to undo.`);
    }
  }

  function clearDetections() {
    st.detections = [];
    S.setDirty(true);
    UI.setCurrentDet(null);
    UI.renderDetections();
    T.invalidate();
  }

  // ---- commands ---------------------------------------------------------------------
  function ph() { return st.playhead; }
  function go(f, mode) {
    if (P.playing || P.reversing) P.stop();
    S.setPlayhead(f);
    T.ensureVisible(st.playhead, mode);
  }
  function needTimeline() { if (!S.total) { U.toast('Add some videos first: drag them onto the window.'); return false; } return true; }

  function status(msg) {
    U.$('#status-left').textContent = msg;
    clearTimeout(status.t);
    status.t = setTimeout(() => { U.$('#status-left').textContent = ''; }, 2500);
  }

  const commands = {
    new: newProject,
    open: () => openProject(),
    save, saveAs,
    import: async () => addFiles(await window.api.invoke('dialog:openMedia')),
    export: () => { if (exporting) { U.toast('An export is already running.'); return; } P.stop(); UI.exportDialog(); },
    scan: () => { if (scanTask) return; UI.scanDialog(); },
    help: UI.helpDialog,
    selftest: () => UI.selfTestDialog(),
    ffmpegSetup: () => UI.ffmpegSetupDialog(),
    about: UI.aboutDialog,
    undo: () => { const l = S.undo(); status(l ? `Undo: ${l}` : 'Nothing to undo'); },
    redo: () => { const l = S.redo(); status(l ? `Redo: ${l}` : 'Nothing to redo'); },
    togglePlay: () => { if (needTimeline()) P.toggle(); },
    play: () => P.play(1),
    stop: () => P.stop(),
    stepBack: () => go(ph() - 1),
    stepFwd: () => go(ph() + 1),
    back1s: () => go(ph() - Math.round(st.fps ? st.fps.value : 30)),
    fwd1s: () => go(ph() + Math.round(st.fps ? st.fps.value : 30)),
    goStart: () => go(0),
    goEnd: () => go(S.maxFrame()),
    prevEdit: () => { const p = S.editPoints().filter((x) => x < ph()); if (p.length) go(p[p.length - 1]); },
    nextEdit: () => { const p = S.editPoints().filter((x) => x > ph()); go(p.length ? Math.min(p[0], S.maxFrame()) : S.maxFrame()); },
    prevDet: () => stepDetection(-1),
    nextDet: () => stepDetection(1),
    // Ctrl+D: nothing selected = cut everything under the playhead (video and
    // unlocked audio tracks); clips selected = cut only those
    split: () => {
      if (!needTimeline()) return;
      const p = ph();
      const sel = [...st.selection];
      if (!sel.length) {
        if (S.edit('Split', () => { const v = S.splitAt(p); const a = S.splitFreeAt(p); return v || a; })) status('Split everything at the playhead');
        else status('The playhead is already on a cut');
        return;
      }
      const vSel = new Set(sel.filter((id) => st.clips.some((c) => c.id === id)));
      const aSel = new Set(sel.filter((id) => S.aclip(id) || S.tclip(id)));
      const ok = S.edit('Split clip', () => {
        const L = S.itemAt(p);
        const v = L && vSel.has(L.c.id) ? S.splitAt(p) : false;
        const a = aSel.size ? S.splitFreeAt(p, aSel) : false;
        return v || a;
      });
      if (ok) status('Split the selected clip (press Esc first to cut everything)');
      else status('The playhead is not inside the selected clip. Press Esc to deselect and cut everything.');
    },
    unlink: () => {
      let ids = new Set([...st.selection].filter((id) => st.clips.some((c) => c.id === id && c.type === 'clip')));
      if (!ids.size) { const L = S.itemAt(ph()); if (L && L.c.type === 'clip') ids = new Set([L.c.id]); }
      if (!ids.size) { U.toast('Select a video clip (or put the playhead on one) to unlink its audio.'); return; }
      if (S.edit('Unlink audio', () => S.unlinkIds(ids))) status('Audio unlinked: it can now be moved and trimmed on its own');
      else status('That audio is already unlinked');
    },
    matchAudio: () => UI.showTab('audio'),
    addTitle: async () => {
      if (!needTimeline()) return;
      const fps = S.fpsV();
      const p = ph();
      const room = S.end - p;
      const len = room >= Math.round(fps) ? Math.min(Math.round(4 * fps), room) : Math.round(4 * fps);
      const face = await TT.defaultFont().catch(() => null);
      if (face) await TT.ensureFont(face.path);
      let id = null;
      S.edit('Add title', () => {
        const t = S.addTitle({ start: p, len, fontPath: face ? face.path : null, fontName: face ? `${face.family} ${face.style}`.trim() : '', weight: face ? face.weight : 700 });
        id = t.id;
        st.selection.clear();
        st.selection.add(id);
      });
      UI.showTab('inspector');
      INS.render(true);
      setTimeout(() => INS.focusText(), 0);
      status('Title added: type its text in the Inspector, drag it in the viewer');
    },
    addTransition: () => {
      if (!needTimeline()) return;
      const sel = [...st.selection].find((x) => String(x).startsWith('tr:'));
      if (sel) { UI.showTab('inspector'); return; }
      const e = S.editNear(ph());
      if (!e) { U.toast('Add a clip first: transitions go on the cuts between clips.'); return; }
      const c = st.clips.find((k) => k.id === e.clip);
      const key = e.edge === 'in' ? 'tin' : 'tout';
      let id = `tr:${e.clip}:${e.edge}`;
      if (!c[key]) S.edit('Add transition', () => { id = S.addTransition(ph(), 'dissolve', Math.max(2, Math.round(S.fpsV()))); });
      st.selection.clear();
      st.selection.add(id);
      S.emit('selection');
      UI.showTab('inspector');
      const t = S.transitionById(id);
      if (t && t.short) status(`Transition shortened to ${t.x + t.y} frames: the clips don't have more frames past the cut`);
    },
    copy: () => {
      const ts = st.tclips.filter((t) => st.selection.has(t.id));
      if (!ts.length) { status('Select titles to copy'); return; }
      const t0 = Math.min(...ts.map((t) => t.start));
      const z = (t) => st.ttracks.findIndex((k) => k.id === t.track);
      const z0 = Math.min(...ts.map(z));
      titleClipboard = ts.map((t) => ({ ...JSON.parse(JSON.stringify(t)), off: t.start - t0, dz: z(t) - z0 }));
      status(`Copied ${ts.length} title${ts.length > 1 ? 's' : ''}`);
    },
    cut: () => {
      commands.copy();
      const ids = new Set(st.tclips.filter((t) => st.selection.has(t.id) && !(S.track(t.track) || {}).locked).map((t) => t.id));
      if (ids.size) S.edit('Cut titles', () => S.deleteTitles(ids));
    },
    paste: () => {
      if (!titleClipboard || !titleClipboard.length) { status('Nothing to paste: copy a title first (Ctrl+C)'); return; }
      const p = ph();
      const ids = [];
      S.edit('Paste titles', () => {
        // the lowest text track where all pasted titles fit, keeping their stacking
        const maxDz = Math.max(...titleClipboard.map((c) => c.dz));
        let base = 0;
        const fits = (b) => titleClipboard.every((c) => { const k = st.ttracks[b + c.dz]; return !k || (!k.locked && S.textTrackHasSpace(k.id, p + c.off, p + c.off + c.len)); });
        while (!fits(base)) base++;
        while (st.ttracks.length < base + maxDz + 1) S.addTextTrack();
        for (const c of titleClipboard) {
          const { id, off, dz, track, start, kind, ...props } = c;
          const t = S.addTitle({ ...props, start: p + off, track: st.ttracks[base + dz].id });
          ids.push(t.id);
        }
        st.selection.clear();
        for (const id of ids) st.selection.add(id);
      });
      TT.redraw();
    },
    addRecordings: async () => { UI.showTab('audio'); addExternals(await window.api.invoke('dialog:openRecordings')); },
    rippleDelete: () => {
      const mr = S.markRange();
      if (mr && mr.b > mr.a) {
        if (S.edit('Delete In/Out range', () => { const r = S.deleteRange(mr.a, mr.b); st.markIn = null; st.markOut = null; return r; })) status(`Removed ${U.tc(mr.b - mr.a, st.fps.value)}`);
        return;
      }
      if (st.selection.size) {
        const sel = new Set(st.selection);
        const aud = new Set([...sel].filter((id) => { const a = S.aclip(id); return a && !(S.track(a.track) || {}).locked; }));
        const tit = new Set([...sel].filter((id) => { const a = S.tclip(id); return a && !(S.track(a.track) || {}).locked; }));
        S.edit('Delete', () => { const r = S.removeTransitions(sel); const v = S.rippleDeleteIds(sel); const a = S.deleteAudioClips(aud); const t = S.deleteTitles(tit); return v || a || t || r; });
        return;
      }
      U.toast('Select a clip, or mark a range with I and O, then press Delete.');
    },
    lift: () => {
      const mr = S.markRange();
      if (mr && mr.b > mr.a) { S.edit('Delete range (leave gap)', () => { const r = S.deleteRange(mr.a, mr.b, true); st.markIn = null; st.markOut = null; return r; }); return; }
      if (st.selection.size) {
        const sel = new Set(st.selection);
        const aud = new Set([...sel].filter((id) => { const a = S.aclip(id); return a && !(S.track(a.track) || {}).locked; }));
        const tit = new Set([...sel].filter((id) => { const a = S.tclip(id); return a && !(S.track(a.track) || {}).locked; }));
        S.edit('Delete (leave gap)', () => { const r = S.removeTransitions(sel); const v = S.liftIds(sel); const a = S.deleteAudioClips(aud); const t = S.deleteTitles(tit); return v || a || t || r; });
        return;
      }
      U.toast('Select a clip, or mark a range with I and O first.');
    },
    trimStart: () => { if (!S.edit('Trim start to playhead', () => S.trimStartTo(ph()))) status('Move the playhead inside a clip first'); },
    trimEnd: () => { if (!S.edit('Trim end to playhead', () => S.trimEndTo(ph()))) status('Move the playhead inside a clip first'); },
    markIn: () => { if (!needTimeline()) return; const o = st.markOut != null && st.markOut < ph() ? null : st.markOut; S.setMarks(ph(), o); S.setDirty(true); },
    markOut: () => { if (!needTimeline()) return; const i = st.markIn != null && st.markIn > ph() ? null : st.markIn; S.setMarks(i, ph()); S.setDirty(true); },
    markClip: () => { const L = S.itemAt(ph()); if (L) { S.setMarks(L.start, L.end - 1); S.setDirty(true); } },
    clearMarks: () => { S.setMarks(null, null); },
    clearIn: () => S.setMarks(null, st.markOut),
    clearOut: () => S.setMarks(st.markIn, null),
    selectAll: () => { st.clips.forEach((c) => st.selection.add(c.id)); st.aclips.forEach((a) => st.selection.add(a.id)); st.tclips.forEach((a) => st.selection.add(a.id)); S.emit('selection'); T.invalidate(); },
    deselect: () => { st.selection.clear(); S.emit('selection'); T.invalidate(); },
    toggleSnap: () => { st.snap = !st.snap; updateSnapBtn(); T.invalidate(); status(`Snapping ${st.snap ? 'on' : 'off'}`); },
    zoomIn: () => T.zoomBy(1.6),
    zoomOut: () => T.zoomBy(1 / 1.6),
    zoomFit: () => T.zoomFit(),
  };

  function run(cmd) {
    const f = commands[cmd];
    if (f) Promise.resolve(f()).catch((e) => U.toast(e.message, { error: true }));
  }

  // ---- keyboard ---------------------------------------------------------------------
  const KEYS = {
    'Space': 'togglePlay',
    'ArrowLeft': 'stepBack', 'ArrowRight': 'stepFwd',
    'Shift+ArrowLeft': 'back1s', 'Shift+ArrowRight': 'fwd1s',
    'ArrowUp': 'prevEdit', 'ArrowDown': 'nextEdit',
    'Shift+ArrowUp': 'prevDet', 'Shift+ArrowDown': 'nextDet',
    'Home': 'goStart', 'End': 'goEnd',
    'Ctrl+KeyD': 'split', 'Ctrl+KeyB': 'split', 'Ctrl+Backslash': 'split',
    'Ctrl+Alt+KeyL': 'unlink', 'Ctrl+KeyM': 'matchAudio',
    'Delete': 'rippleDelete', 'Backspace': 'rippleDelete',
    'Shift+Delete': 'lift', 'Shift+Backspace': 'lift',
    'Ctrl+Shift+BracketLeft': 'trimStart', 'Shift+BracketLeft': 'trimStart',
    'Ctrl+Shift+BracketRight': 'trimEnd', 'Shift+BracketRight': 'trimEnd',
    'KeyI': 'markIn', 'KeyO': 'markOut', 'KeyX': 'markClip',
    'Alt+KeyX': 'clearMarks', 'Alt+KeyI': 'clearIn', 'Alt+KeyO': 'clearOut',
    'Ctrl+KeyZ': 'undo', 'Ctrl+Shift+KeyZ': 'redo', 'Ctrl+KeyY': 'redo',
    'Ctrl+KeyA': 'selectAll', 'Escape': 'deselect', 'Ctrl+Shift+KeyA': 'deselect',
    'KeyN': 'toggleSnap',
    'KeyT': 'addTitle', 'Ctrl+KeyT': 'addTransition',
    'Ctrl+KeyC': 'copy', 'Ctrl+KeyX': 'cut', 'Ctrl+KeyV': 'paste',
    'Equal': 'zoomIn', 'NumpadAdd': 'zoomIn', 'Ctrl+Equal': 'zoomIn',
    'Minus': 'zoomOut', 'NumpadSubtract': 'zoomOut', 'Ctrl+Minus': 'zoomOut',
    'Shift+KeyZ': 'zoomFit',
    'Ctrl+KeyS': 'save', 'Ctrl+Shift+KeyS': 'saveAs', 'Ctrl+KeyO': 'open', 'Ctrl+KeyN': 'new',
    'Ctrl+KeyI': 'import', 'Ctrl+KeyE': 'export', 'Ctrl+KeyL': 'scan',
    'F1': 'help', 'Shift+Slash': 'help',
  };

  function onKeyDown(e) {
    const t = e.target;
    const typing = t && (t.tagName === 'INPUT' && !['range', 'checkbox', 'radio'].includes(t.type) || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT');
    if (typing || UI.isModalOpen()) return;
    if (e.code === 'KeyK' && !e.ctrlKey && !e.altKey) { kHeld = true; P.stop(); e.preventDefault(); return; }
    if ((e.code === 'KeyJ' || e.code === 'KeyL') && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      if (!needTimeline()) return;
      if (kHeld) run(e.code === 'KeyJ' ? 'stepBack' : 'stepFwd');
      else P.shuttle(e.code === 'KeyJ' ? -1 : 1);
      return;
    }
    const combo = `${e.ctrlKey || e.metaKey ? 'Ctrl+' : ''}${e.shiftKey ? 'Shift+' : ''}${e.altKey ? 'Alt+' : ''}${e.code}`;
    const cmd = KEYS[combo];
    if (!cmd) return;
    e.preventDefault();
    if (e.repeat && !['stepBack', 'stepFwd', 'back1s', 'fwd1s', 'undo', 'redo', 'zoomIn', 'zoomOut', 'prevEdit', 'nextEdit'].includes(cmd)) return;
    if (t && t.blur && t !== document.body) t.blur();
    run(cmd);
  }

  // ---- UI updates -------------------------------------------------------------------
  function updateSnapBtn() { U.$('#btn-snap').classList.toggle('on', st.snap); }

  function updateInfo() {
    const fps = st.fps ? st.fps.value : 30;
    const nClips = st.clips.filter((c) => c.type === 'clip').length;
    U.$('#tl-info').textContent = S.total ? `${nClips} clip${nClips === 1 ? '' : 's'} · ${U.tc(S.end, fps)}${st.width ? ` · ${st.width}×${st.height} @ ${Number(fps.toFixed(3))} fps` : ''}${st.selection.size ? ` · ${st.selection.size} selected` : ''}` : '';
    U.$('#tc-total').textContent = U.tc(S.end, fps);
    const mr = S.markRange();
    const mEl = U.$('#tl-marks');
    if (mr) mEl.textContent = `In/Out ${U.tc(mr.a, fps)} → ${U.tc(mr.b - 1, fps)} (${U.dur((mr.b - mr.a) / fps)}). Press Delete to cut it.`;
    else if (st.markIn != null) mEl.textContent = `In ${U.tc(st.markIn, fps)}. Press O to set the out point.`;
    else if (st.markOut != null) mEl.textContent = `Out ${U.tc(st.markOut, fps)}`;
    else mEl.textContent = '';
    U.$('#drop-hint').classList.toggle('hidden', st.clips.length > 0);
    U.$$('[data-cmd="undo"]').forEach((b) => { b.disabled = !S.canUndo(); });
    U.$$('[data-cmd="redo"]').forEach((b) => { b.disabled = !S.canRedo(); });
    updateAudioTrackSelect();
  }

  let lastTrackCount = -1;
  function updateAudioTrackSelect() {
    const sel = U.$('#audio-track');
    let n = 0;
    for (const s of st.sources.values()) if (s.info) n = Math.max(n, s.info.audio.length);
    if (n === lastTrackCount) return;
    lastTrackCount = n;
    sel.textContent = '';
    for (let i = 0; i < n; i++) sel.appendChild(U.h('option', { value: i }, `Audio ${i + 1}`));
    sel.disabled = n < 2;
  }

  function updatePlayhead() {
    const fps = st.fps ? st.fps.value : 30;
    U.$('#tc-current').textContent = U.tc(st.playhead, fps);
  }

  function updateTransport() {
    U.$('#btn-play').classList.toggle('playing', P.playing || P.reversing);
    const r = P.rate;
    U.$('#rate-ind').textContent = r && r !== 1 ? `${r > 0 ? '' : '◀ '}${Math.abs(r)}×` : '';
  }

  // ---- init -------------------------------------------------------------------------
  function initSplitter() {
    const sp = U.$('#splitter');
    let saved = 0;
    try { saved = Number(localStorage.getItem('framestitch:tlh')) || 0; } catch (_) {}
    if (saved) document.documentElement.style.setProperty('--tl-h', `${saved}px`);
    sp.addEventListener('pointerdown', (e) => {
      sp.setPointerCapture(e.pointerId);
      const move = (ev) => {
        const hgt = U.clamp(window.innerHeight - ev.clientY - 24, 170, window.innerHeight - 300);
        document.documentElement.style.setProperty('--tl-h', `${hgt}px`);
      };
      const up = () => {
        sp.removeEventListener('pointermove', move);
        sp.removeEventListener('pointerup', up);
        const v = parseInt(getComputedStyle(document.documentElement).getPropertyValue('--tl-h'), 10);
        try { localStorage.setItem('framestitch:tlh', String(v)); } catch (_) {}
      };
      sp.addEventListener('pointermove', move);
      sp.addEventListener('pointerup', up);
    });
  }

  function initDragDrop() {
    let depth = 0;
    // highlight the Match audio tab while something is dragged over it
    const tab = U.$('#tab-audio');
    let tabDepth = 0;
    tab.addEventListener('dragenter', () => { tabDepth++; tab.classList.add('drag-over'); });
    tab.addEventListener('dragleave', () => { tabDepth = Math.max(0, tabDepth - 1); if (!tabDepth) tab.classList.remove('drag-over'); });
    tab.addEventListener('drop', () => { tabDepth = 0; });
    const internal = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('application/x-framestitch');
    document.addEventListener('dragenter', (e) => { e.preventDefault(); if (internal(e)) return; depth++; document.body.classList.add('dragging'); });
    document.addEventListener('dragleave', (e) => { e.preventDefault(); if (internal(e)) return; depth = Math.max(0, depth - 1); if (!depth) document.body.classList.remove('dragging'); });
    document.addEventListener('dragover', (e) => { e.preventDefault(); if (!internal(e)) e.dataTransfer.dropEffect = 'copy'; });
    document.addEventListener('drop', (e) => {
      e.preventDefault();
      depth = 0;
      document.body.classList.remove('dragging');
      U.$('#tab-audio').classList.remove('drag-over');
      if (internal(e)) {
        // a file dragged from the Media panel onto the Match audio tab
        if (e.target && e.target.closest && e.target.closest('#tab-audio')) {
          let what = null;
          try { what = JSON.parse(e.dataTransfer.getData('application/x-framestitch')); } catch (_) {}
          if (what) addRecordingFromMedia(what);
        }
        return;
      }
      const paths = [...e.dataTransfer.files].map((f) => window.api.pathForFile(f)).filter(Boolean);
      if (!paths.length) return;
      // dropped on the Match audio tab: these are mic/phone recordings to match
      if (e.target && e.target.closest && e.target.closest('#tab-audio')) addExternals(paths);
      else addFiles(paths);
    });
  }

  async function init() {
    T.init();
    T.on('detClick', (r) => focusDetection(r));
    T.on('currentDet', () => UI.getCurrentDet());
    T.on('mute', (kind, k) => toggleMute(kind, k));
    T.on('lock', (trackId) => toggleLock(trackId));
    T.on('drop', (what, where) => dropMedia(what, where));
    const editTitle = (t) => {
      st.selection.clear(); st.selection.add(t.id); S.emit('selection');
      // show the title in the viewer: the playhead goes inside it (past its fade in)
      if (st.playhead < t.start || st.playhead >= S.acEnd(t)) {
        const tm = FX.titleTiming(t, t.len, S.fpsV());
        S.setPlayhead(Math.min(S.acEnd(t) - 1, t.start + Math.max(tm.fi, tm.ai)));
      }
      UI.showTab('inspector');
      INS.focusText();
    };
    T.on('editTitle', editTitle);
    TT.onDblClick(editTitle);
    T.on('editTransition', (t) => { st.selection.clear(); st.selection.add(t.id); S.emit('selection'); UI.showTab('inspector'); });
    // the Media panel lists the fonts titles use (with Locate… for missing ones)
    let fontKey = '';
    const fontsKey = () => [...new Set(st.tclips.map((t) => t.fontPath).filter(Boolean))].map((p) => { const f = TT.fontEntry(p); return `${p}:${f ? f.status : ''}`; }).join('|');
    const binFonts = U.debounce(() => { const k = fontsKey(); if (k !== fontKey) { fontKey = k; UI.renderBin(); } }, 50);
    TT.onChange(() => { TT.redraw(); T.invalidate(); binFonts(); });
    TT.systemFonts();

    U.$$('[data-cmd]').forEach((el) => el.addEventListener('click', (e) => { e.currentTarget.blur(); run(el.dataset.cmd); }));
    window.api.on('menu', run);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', (e) => { if (e.code === 'KeyK') kHeld = false; });
    window.addEventListener('blur', () => { kHeld = false; });

    U.$('#volume').addEventListener('input', (e) => P.setVolume(Number(e.target.value)));
    U.$('#audio-track').addEventListener('change', (e) => { P.setAudioTrack(Number(e.target.value)); P.refresh(); });

    S.on('change', () => {
      T.syncScroll();
      if (T.fitted) T.zoomFit();
      T.invalidate();
      updateInfo();
      UI.renderDetections();
      saveRecovery();
    });
    S.on('live', () => { T.syncScroll(); T.invalidate(); updateInfo(); TT.redraw(); INS.refresh(); if (!P.playing) P.applyFx(st.playhead); });
    S.on('selection', () => {
      updateInfo(); T.invalidate(); TT.redraw();
      // titles and transitions are edited in the Inspector
      if ([...st.selection].some((id) => S.tclip(id) || String(id).startsWith('tr:'))) UI.showTab('inspector');
      INS.refresh();
    });
    S.on('change', () => { TT.redraw(); INS.refresh(); binFonts(); });
    S.on('sources', () => { UI.renderBin(); UI.renderAudioTab(); T.invalidate(); updateInfo(); });
    U.$$('#side .tab').forEach((b) => b.addEventListener('click', () => UI.showTab(b.dataset.tab)));
    S.on('dirty', () => { updateTitle(); saveRecovery(); });
    S.on('playhead', (opts) => {
      updatePlayhead();
      T.invalidate();
      TT.redraw();
      if (opts && opts.fromPlayback) { T.ensureVisible(st.playhead, 'page'); return; }
      if (P.playing) { const r = P.rate; P.stop(); P.play(r); return; }
      P.show(st.playhead);
    });
    P.onState(updateTransport);

    window.api.on('app:close-requested', async () => {
      if (exporting) {
        const r = await UI.choice('Export running', 'An export is still running. Quit and cancel it?', [{ label: 'Keep exporting', value: false }, { label: 'Quit', value: true, danger: true }]);
        if (!r) return;
      } else if (!(await confirmDiscard())) return;
      clearRecovery();
      window.api.confirmClose();
    });

    initSplitter();
    initDragDrop();
    updateSnapBtn();
    UI.renderBin();
    UI.renderDetections();
    updateInfo();
    updatePlayhead();
    updateTitle();

    const st0 = await U.call('ffmpeg:status').catch(() => ({ ok: false }));
    if (!st0.ok) {
      U.$('#status-right').textContent = 'FFmpeg not found';
      await UI.ffmpegSetupDialog({ firstRun: true });
    }
    U.call('app:info').then(refreshFfmpegStatus).catch((e) => U.toast(`FFmpeg check failed: ${e.message}`, { error: true }));

    offerRecovery();
  }

  function refreshFfmpegStatus(info) {
    UI.setAppInfo(info);
    if (/not found/i.test(info.version)) {
      U.$('#status-right').textContent = 'FFmpeg not found (Help → FFmpeg Setup)';
      return;
    }
    const hw = info.encoders.filter((e) => /nvenc|amf|qsv/.test(e));
    const ver = (info.version.match(/ffmpeg version (\S+)/) || [])[1] || info.version;
    U.$('#status-right').textContent = `FFmpeg ${ver}${hw.length ? ` · GPU encoders: ${[...new Set(hw.map((e) => e.split('_')[1].toUpperCase()))].join(', ')}` : ''}`;
  }

  return {
    refreshFfmpegStatus, init, run, addFiles, appendSource, removeSource, relink, buildJob, setExporting,
    runScan, cancelScan, focusDetection, cutDetections, clearDetections, loadProjectData,
    runSync, removeExternal, relinkExternal, nudgeSync, unlinkSync, resync, toggleMute, toggleLock,
    addExternals, removeAudio, dropMedia, locateFont,
  };
})();

APP.init();
