'use strict';
/* global U, S, P, T, TT, INS, FX, IM, APP */

const UI = (() => {
  const { h } = U;
  let currentDetKey = null;
  let scanState = null;   // { label, progress } while scanning
  let appInfo = null;

  // ---- modal helper ------------------------------------------------------------
  function modal({ title, body, foot, wide, onClose, dismissable = true }) {
    const root = U.$('#modal-root');
    const box = h('div', { class: 'modal' + (wide ? ' wide' : '') }, h('h2', {}, title), body, foot || null);
    const back = h('div', { class: 'modal-back' }, box);
    const close = () => { if (back.parentNode) back.remove(); document.removeEventListener('keydown', onKey, true); if (onClose) onClose(); };
    const onKey = (e) => { if (e.key === 'Escape' && m.dismissable) { e.stopPropagation(); e.preventDefault(); close(); } };
    back.addEventListener('mousedown', (e) => { if (e.target === back && m.dismissable) close(); });
    document.addEventListener('keydown', onKey, true);
    root.appendChild(back);
    const m = { el: box, close, dismissable };
    return m;
  }
  function isModalOpen() { return !!U.$('#modal-root .modal-back'); }

  function choice(title, text, buttons) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (done) return; done = true; m.close(); resolve(v); };
      const foot = h('div', { class: 'foot' }, buttons.map((b) => h('button', { class: 'btn' + (b.primary ? ' primary' : '') + (b.danger ? ' danger' : ''), onclick: () => finish(b.value) }, b.label)));
      const m = modal({ title, body: h('div', { class: 'body' }, h('div', { class: 'note' }, text)), foot, onClose: () => { if (!done) { done = true; resolve(null); } } });
      setTimeout(() => { const p = m.el.querySelector('.btn.primary'); if (p) p.focus(); }, 0);
    });
  }

  // ---- media bin -----------------------------------------------------------------
  function srcMismatch(s) {
    if (!s.info || !s.info.video || !S.state.fps) return '';
    const v = s.info.video;
    const d = [];
    if (S.state.width && (v.width !== S.state.width || v.height !== S.state.height)) d.push(`resolution ${v.width}×${v.height}`);
    if (Math.abs(v.fps.value - S.state.fps.value) > 0.01) d.push(`${v.fps.value.toFixed(2)} fps`);
    const first = [...S.state.sources.values()].find((x) => x.info && x.info.video);
    if (first && first !== s && first.info.video.codec !== v.codec) d.push(`codec ${v.codec}`);
    return d.length ? `Different ${d.join(', ')} than the project. Smart cut re-encodes just this file's clips (scaled and cropped to fill the frame).` : '';
  }

  function usedSources() {
    const set = new Set();
    for (const c of S.state.clips) if (c.type === 'clip') set.add(c.src);
    return set;
  }

  let syncState = null;
  function setSyncState(v) { syncState = v; renderAudioTab(); }

  function dragData(kind, id) {
    return (e) => {
      e.dataTransfer.setData('application/x-framestitch', JSON.stringify({ kind, id }));
      e.dataTransfer.setData(`application/x-fs-${kind}`, id); // type is visible during dragover
      e.dataTransfer.effectAllowed = 'copy';
    };
  }

  function renderBin() {
    const list = U.$('#bin-list');
    list.textContent = '';
    const srcs = [...S.state.sources.values()];
    const auds = [...S.state.audios.values()];
    const imgs = [...S.state.images.values()];
    if (!srcs.length && !auds.length && !imgs.length) {
      list.appendChild(h('div', { class: 'empty' }, 'No media yet. Drag videos, audio or pictures onto the window, or click + Add. ', h('br'), h('br'),
        'Videos go onto the timeline; audio files (music, voice) and pictures appear here, ready to drag onto the timeline.'));
      return;
    }
    const used = usedSources();
    if ((auds.length || imgs.length) && srcs.length) list.appendChild(h('div', { class: 'bin-sec' }, 'Video'));
    for (const s of srcs) {
      const v = s.info && s.info.video;
      const meta = v ? `${v.width}×${v.height} · ${Number(v.fps.value.toFixed(3))} fps · ${v.codec}${/10/.test(v.pixFmt) ? ' 10-bit' : ''} · ${U.dur(s.info.duration)}${s.info.audio.length ? ` · ${s.info.audio.length} audio` : ' · no audio'} · ${U.bytes(s.info.size)}` : '';
      let status = null;
      if (s.status === 'probing') status = h('div', { class: 'meta' }, 'Reading file…');
      else if (s.status === 'queued') status = h('div', { class: 'meta' }, 'Waiting to analyze…');
      else if (s.status === 'analyzing') status = h('div', {}, h('div', { class: 'meta' }, `Analyzing frames & audio… ${Math.round((s.progress || 0) * 100)}%`), h('div', { class: 'bar' }, h('div', { style: { width: `${Math.round((s.progress || 0) * 100)}%` } })));
      else if (s.status === 'missing') status = h('div', { class: 'err' }, 'File not found');
      else if (s.status === 'error') status = h('div', { class: 'err' }, s.error || 'Error');
      else if (s.proxyKind) status = h('div', { class: 'meta' }, s.proxyKind === 'transcode' ? 'Preview uses a low-res copy (export uses the original)' : 'Preview uses a remuxed copy');
      const mm = srcMismatch(s);
      const x = s.sync && S.state.externals.get(s.sync.ext);
      const bad = s.status === 'missing' || s.status === 'error';
      const actions = h('div', { class: 'actions' + (bad ? ' show' : '') },
        s.status === 'missing' ? h('button', { class: 'mini accent', onclick: () => APP.relink(s) }, 'Locate…') : null,
        s.info ? h('button', { class: 'mini', onclick: () => APP.appendSource(s.id) }, 'Add to timeline') : null,
        h('button', { class: 'mini', onclick: () => window.api.invoke('shell:showItem', s.path) }, 'Show file'),
        !used.has(s.id) ? h('button', { class: 'mini', onclick: () => APP.removeSource(s.id) }, 'Remove') : null,
      );
      list.appendChild(h('div', { class: 'src', title: s.path, draggable: s.info ? 'true' : null, ondragstart: dragData('video', s.id) },
        h('div', { class: 'name' }, h('span', { class: 'swatch', style: { background: s.color } }), s.name),
        meta ? h('div', { class: 'meta' }, meta) : null,
        status,
        mm ? h('div', { class: 'warn' }, mm) : null,
        x ? h('div', { class: 'meta synced' }, `Mic matched: ${x.name}`) : null,
        actions));
    }
    renderImages(list, imgs);
    renderFonts(list);
    if (auds.length) {
      list.appendChild(h('div', { class: 'bin-sec' }, 'Audio'));
      const usedA = new Set(S.state.aclips.filter((a) => a.kind === 'audio').map((a) => a.ref));
      for (const a of auds) {
        const st0 = a.info && a.info.audio[0];
        const meta = st0 ? `${U.dur(a.info.duration)} · ${st0.codec} · ${Math.round(st0.sampleRate / 100) / 10} kHz · ${st0.channels === 1 ? 'mono' : `${st0.channels} ch`}` : '';
        const bad = a.status === 'missing' || a.status === 'error';
        list.appendChild(h('div', { class: 'src', title: `${a.path}\nDrag onto the timeline to use it`, draggable: a.info ? 'true' : null, ondragstart: dragData('audio', a.id) },
          h('div', { class: 'name' }, h('span', { class: 'swatch audio' }), a.name),
          meta ? h('div', { class: 'meta' }, meta) : null,
          bad ? h('div', { class: 'err' }, a.status === 'missing' ? 'File not found' : (a.error || 'Error')) : (usedA.has(a.id) ? null : h('div', { class: 'meta' }, 'Drag onto the timeline to use it')),
          h('div', { class: 'actions' + (bad ? ' show' : '') },
            a.status === 'missing' ? h('button', { class: 'mini accent', onclick: () => APP.relinkExternal(a) }, 'Locate…') : null,
            h('button', { class: 'mini', onclick: () => window.api.invoke('shell:showItem', a.path) }, 'Show file'),
            !usedA.has(a.id) ? h('button', { class: 'mini', onclick: () => APP.removeAudio(a.id) }, 'Remove') : null)));
      }
    }
  }

  // pictures: drag onto V1 for a full-screen still, above V1 for an overlay
  function renderImages(list, imgs) {
    if (!imgs.length) return;
    list.appendChild(h('div', { class: 'bin-sec' }, 'Pictures'));
    const usedI = new Set([...S.state.clips.filter((c) => c.type === 'still').map((c) => c.img), ...S.state.tclips.filter((t) => t.kind === 'image').map((t) => t.img)]);
    for (const im of imgs) {
      const e = IM.get(im.path);
      if (!e) IM.ensure(im.path);
      const bad = im.status === 'missing' || im.status === 'error';
      const meta = im.w ? `${Math.round(im.w)}×${Math.round(im.h)}${im.svg ? ' · SVG (vector, sharp at any size)' : ''}${im.size ? ` · ${U.bytes(im.size)}` : ''}` : '';
      list.appendChild(h('div', { class: 'src', title: `${im.path}\nDrag onto the video track for a full-screen picture, or above it for an overlay`, draggable: im.status === 'ready' ? 'true' : null, ondragstart: dragData('image', im.id) },
        h('div', { class: 'name' }, h('span', { class: 'swatch', style: { background: '#4f6b45' } }), im.name),
        e && e.thumbUrl ? h('img', { class: 'thumb', src: e.thumbUrl, draggable: 'false', alt: '' }) : null,
        meta ? h('div', { class: 'meta' }, meta) : null,
        bad ? h('div', { class: 'err' }, im.status === 'missing' ? 'File not found' : (im.error || 'Error')) : (usedI.has(im.id) ? null : h('div', { class: 'meta' }, 'Drag onto the video track (full screen) or above it (overlay)')),
        h('div', { class: 'actions' + (bad ? ' show' : '') },
          im.status === 'missing' ? h('button', { class: 'mini accent', onclick: () => APP.relinkImage(im) }, 'Locate…') : null,
          im.status === 'ready' ? h('button', { class: 'mini', onclick: () => APP.appendStill(im.id) }, 'Add to timeline') : null,
          im.status === 'ready' ? h('button', { class: 'mini', onclick: () => APP.addOverlay(im.id) }, 'Overlay at playhead') : null,
          h('button', { class: 'mini', onclick: () => window.api.invoke('shell:showItem', im.path) }, 'Show file'),
          !usedI.has(im.id) ? h('button', { class: 'mini', onclick: () => APP.removeImage(im.id) }, 'Remove') : null)));
    }
  }

  // fonts the titles use, with "Locate…" for missing files (like missing videos)
  function renderFonts(list) {
    const used = new Map();
    for (const t of S.state.tclips) if (t.fontPath && !used.has(t.fontPath)) used.set(t.fontPath, t.fontName || U.basename(t.fontPath));
    if (!used.size) return;
    list.appendChild(h('div', { class: 'bin-sec' }, 'Fonts'));
    for (const [p, name] of used) {
      const f = TT.fontEntry(p);
      if (!f) TT.ensureFont(p);
      const bad = f && (f.status === 'missing' || f.status === 'error');
      list.appendChild(h('div', { class: 'src', title: p },
        h('div', { class: 'name' }, h('span', { class: 'swatch', style: { background: '#9a4f8c' } }), f && f.status === 'ready' ? `${f.family} ${f.style}` : name),
        h('div', { class: bad ? 'err' : 'meta' }, bad ? (f.status === 'missing' ? 'Font file not found' : `Can't load: ${f.error}`) : U.basename(p)),
        h('div', { class: 'actions' + (bad ? ' show' : '') },
          h('button', { class: bad ? 'mini accent' : 'mini', onclick: () => APP.locateFont(p) }, bad ? 'Locate…' : 'Replace…'),
          !bad ? h('button', { class: 'mini', onclick: () => window.api.invoke('shell:showItem', p) }, 'Show file') : null)));
    }
  }

  // ---- side panel tabs --------------------------------------------------------------
  function showTab(name) {
    for (const b of U.$$('#side .tab')) b.classList.toggle('on', b.dataset.tab === name);
    for (const p of U.$$('#side .tabpane')) p.classList.toggle('on', p.id === `tab-${name}`);
    if (name === 'audio') renderAudioTab();
    if (name === 'inspector') INS.render(true);
  }

  // ---- Match audio tab -----------------------------------------------------------------
  function renderAudioTab() {
    const body = U.$('#audio-body');
    const foot = U.$('#audio-foot');
    if (!body) return;
    body.textContent = '';
    foot.textContent = '';
    const exts = [...S.state.externals.values()];
    const srcs = [...S.state.sources.values()].filter((s) => s.info);
    const fps = (S.state.fps || { value: 30 }).value;
    body.appendChild(h('div', { class: 'hint' }, 'Recorded the sound separately, e.g. with a phone as a mic? Add those recordings here. They are matched to your videos by comparing the sound, and play in place of (or with) the camera audio.'));
    body.appendChild(h('div', { class: 'rec-drop' }, h('button', { class: 'mini accent', onclick: () => APP.run('addRecordings') }, '+ Add recordings'),
      h('span', { class: 'hint' }, 'or drag them here, from the Media panel or from your PC')));
    if (exts.length) {
      body.appendChild(h('div', { class: 'bin-sec' }, 'Recordings'));
      for (const x of exts) {
        const n = srcs.filter((s) => s.sync && s.sync.ext === x.id).length;
        body.appendChild(h('div', { class: 'rec-row', title: x.path },
          h('div', {}, h('div', { class: 'name' }, x.name),
            h('div', { class: 'meta' }, x.status === 'missing' ? 'File not found' : x.info ? `${U.dur(x.info.duration)}${n ? ` · matched to ${n} video${n > 1 ? 's' : ''}` : ''}` : '')),
          x.status === 'missing' ? h('button', { class: 'mini accent', onclick: () => APP.relinkExternal(x) }, 'Locate…') : null,
          h('button', { class: 'mini', title: 'Remove this recording', onclick: () => APP.removeExternal(x.id) }, '✕')));
      }
    }
    if (syncState) {
      body.appendChild(h('div', { class: 'det-progress' }, syncState.label, h('div', { class: 'bar' }, h('div', { style: { width: `${Math.round(syncState.progress * 100)}%` } }))));
      return;
    }
    if (exts.length && srcs.length) {
      body.appendChild(h('div', { class: 'bin-sec' }, 'Videos'));
      for (const s of srcs) {
        const x = s.sync && S.state.externals.get(s.sync.ext);
        let line;
        if (!s.info.audio.length) line = h('div', { class: 'meta' }, 'No camera sound to match');
        else if (!x) line = h('div', { class: 'row' }, h('span', { class: 'meta', style: { flex: 1 } }, s.noSync ? 'Unmatched' : s.syncNote ? 'No match found' : 'Not matched yet'),
          h('button', { class: 'mini', onclick: () => APP.resync(s.id) }, 'Match'));
        else {
          const off = s.sync.offset;
          line = h('div', {},
            h('div', { class: 'meta synced', title: `Offset ${off.toFixed(4)} s${Math.abs(s.sync.ratio - 1) > 1e-6 ? `, clock drift ${((s.sync.ratio - 1) * 1e6).toFixed(0)} ppm` : ''}` },
              `${x.name} ${off >= 0 ? '+' : '−'}${Math.abs(off).toFixed(3)} s${s.sync.manual ? ' · adjusted' : ''}`),
            h('div', { class: 'row' },
              h('button', { class: 'mini', title: 'Play the mic audio one frame earlier', onclick: () => APP.nudgeSync(s.id, 1 / fps) }, '◀ Earlier'),
              h('button', { class: 'mini', title: 'Play the mic audio one frame later', onclick: () => APP.nudgeSync(s.id, -1 / fps) }, 'Later ▶'),
              h('button', { class: 'mini', title: 'Stop using the mic audio for this video', onclick: () => APP.unlinkSync(s.id) }, 'Unmatch')));
        }
        body.appendChild(h('div', { class: 'rec-video' }, h('div', { class: 'name' }, h('span', { class: 'swatch', style: { background: s.color } }), s.name), line));
      }
    }
    if (exts.length) {
      const cb = h('input', { type: 'checkbox' });
      cb.checked = S.camMuted(0);
      cb.addEventListener('change', () => APP.toggleMute('cam', 0, cb.checked));
      foot.appendChild(h('label', { class: 'check' }, cb, h('span', {}, 'Mute camera audio (the mic replaces it; the camera still fills any gaps)')));
      foot.appendChild(h('button', { class: 'mini accent', disabled: !srcs.length, onclick: () => APP.runSync(null, { force: true }) }, 'Match recordings to videos'));
    }
  }

  // ---- detections --------------------------------------------------------------------
  function renderDetections() {
    const body = U.$('#det-body');
    const foot = U.$('#det-foot');
    body.textContent = '';
    foot.textContent = '';
    if (scanState) {
      body.appendChild(h('div', { class: 'det-progress' }, scanState.label, h('div', { class: 'bar' }, h('div', { style: { width: `${Math.round(scanState.progress * 100)}%` } }))));
      foot.appendChild(h('button', { class: 'mini', onclick: () => APP.cancelScan() }, 'Cancel scan'));
      return;
    }
    const ranges = S.detectionRanges();
    if (!ranges.length) {
      body.appendChild(h('div', { class: 'empty' },
        S.state.detections.length ? 'All detected loading screens have been cut (or are outside the timeline).' :
          'Finds stretches where the screen is almost completely black, like The Walking Dead loading screens with a small loading icon in the corner.',
        h('br'), h('br'),
        'Click ', h('b', {}, 'Scan…'), ' to search the clips on your timeline. You can review each result before cutting it.'));
      if (S.state.detections.length) foot.appendChild(h('button', { class: 'mini', onclick: () => APP.clearDetections() }, 'Clear results'));
      return;
    }
    const fps = S.state.fps.value;
    for (const r of ranges) {
      const cb = h('input', { type: 'checkbox' });
      cb.checked = r.checked;
      cb.addEventListener('click', (e) => { e.stopPropagation(); r.dets.forEach((d) => { d.checked = cb.checked; }); S.setDirty(true); T.invalidate(); updateDetFoot(); });
      const row = h('div', { class: 'det-row' + (currentDetKey === r.key ? ' current' : ''), onclick: () => APP.focusDetection(r) },
        cb, h('div', {}, h('div', { class: 't' }, U.tc(r.start, fps)), h('div', { class: 'd' }, `${U.dur((r.end - r.start) / fps)} · ${S.src(r.clip.src) ? S.src(r.clip.src).name : ''}`)),
        h('button', { class: 'mini', title: 'Cut just this one', onclick: (e) => { e.stopPropagation(); APP.cutDetections([r]); } }, 'Cut'));
      body.appendChild(row);
    }
    updateDetFoot();
  }
  function updateDetFoot() {
    const foot = U.$('#det-foot');
    foot.textContent = '';
    const ranges = S.detectionRanges();
    const checked = ranges.filter((r) => r.checked);
    const fps = S.state.fps ? S.state.fps.value : 30;
    const secs = checked.reduce((x, r) => x + (r.end - r.start), 0) / fps;
    foot.appendChild(h('div', { class: 'hint' }, `${ranges.length} found · ${checked.length} checked (${U.dur(secs)}). Click a row to preview it; Shift+↓/↑ steps through them.`));
    foot.appendChild(h('div', { class: 'det-tools' },
      h('button', { class: 'mini', onclick: () => { ranges.forEach((r) => r.dets.forEach((d) => { d.checked = true; })); S.setDirty(true); renderDetections(); T.invalidate(); } }, 'All'),
      h('button', { class: 'mini', onclick: () => { ranges.forEach((r) => r.dets.forEach((d) => { d.checked = false; })); S.setDirty(true); renderDetections(); T.invalidate(); } }, 'None'),
      h('button', { class: 'mini', onclick: () => APP.clearDetections() }, 'Clear'),
      h('div', { class: 'grow' }),
      h('button', { class: 'mini accent', disabled: !checked.length, onclick: () => APP.cutDetections(checked) }, `Cut ${checked.length} checked`)));
  }
  function setScanState(st) { scanState = st; renderDetections(); }
  function setCurrentDet(key) { currentDetKey = key; renderDetections(); T.invalidate(); const el = U.$('#det-body .det-row.current'); if (el) el.scrollIntoView({ block: 'nearest' }); }
  function getCurrentDet() { return currentDetKey; }

  // ---- scan dialog ---------------------------------------------------------------------
  function scanDialog() {
    if (!S.state.clips.some((c) => c.type === 'clip')) { U.toast('Add some clips to the timeline first.'); return; }
    const o = { ...S.state.detectOpts };
    const slider = (label, key, min, max, step, fmt, help) => {
      const val = h('span', { class: 'note' }, fmt(o[key]));
      const inp = h('input', { type: 'range', min, max, step, value: o[key] });
      inp.addEventListener('input', () => { o[key] = Number(inp.value); val.textContent = fmt(o[key]); });
      return h('div', { class: 'field' }, h('div', { class: 'row' }, h('span', { class: 'label', style: { flex: 1, color: 'var(--dim)', fontSize: '12px' } }, label), val), inp, help ? h('div', { class: 'hint' }, help) : null);
    };
    const body = h('div', { class: 'body' },
      h('div', { class: 'note' }, 'Scans the clips on your timeline for loading screens: stretches where nearly the whole picture is black, with only a small icon or bar. Results are listed for you to review. Nothing is cut until you choose to.'),
      slider('Black level', 'pixTh', 0.02, 0.3, 0.01, (v) => `${Math.round(v * 100)}%`, 'How dark a pixel must be to count as black. Raise it if the loading screen is dark grey rather than pure black.'),
      slider('Black share of screen', 'picTh', 0.8, 1, 0.005, (v) => `${(v * 100).toFixed(1)}%`, 'How much of the picture must be black. Lower it if the loading icon or text is large.'),
      slider('Minimum length', 'minDur', 0.3, 10, 0.1, (v) => `${v.toFixed(1)} s`, 'Shorter black moments (scene fades) are ignored.'),
      slider('Keep frames at each edge', 'pad', 0, 30, 1, (v) => `${v} frames`, 'When cutting, leave this many frames before and after the black part (keeps fades smooth).'));
    let m;
    const foot = h('div', { class: 'foot' },
      h('button', { class: 'btn', onclick: () => { o.pixTh = 0.10; o.picTh = 0.97; o.minDur = 1.0; o.pad = 0; m.close(); scanDialog(); S.state.detectOpts = o; } }, 'Reset'),
      h('div', { class: 'grow' }),
      h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
      h('button', { class: 'btn primary', onclick: () => { S.state.detectOpts = o; S.setDirty(true); m.close(); APP.runScan(o); } }, 'Scan timeline'));
    m = modal({ title: 'Find loading screens', body, foot });
  }

  // ---- export dialog -------------------------------------------------------------------
  const ENC_NAMES = {
    libx264: 'H.264 · x264 (CPU)', libx265: 'HEVC · x265 (CPU)', libsvtav1: 'AV1 · SVT-AV1 (CPU)', 'libaom-av1': 'AV1 · libaom (CPU, slow)',
    h264_nvenc: 'H.264 · NVIDIA NVENC', hevc_nvenc: 'HEVC · NVIDIA NVENC', av1_nvenc: 'AV1 · NVIDIA NVENC',
    h264_amf: 'H.264 · AMD AMF', hevc_amf: 'HEVC · AMD AMF', av1_amf: 'AV1 · AMD AMF',
    h264_qsv: 'H.264 · Intel Quick Sync', hevc_qsv: 'HEVC · Intel Quick Sync', av1_qsv: 'AV1 · Intel Quick Sync',
  };

  function setAppInfo(info) { appInfo = info; }

  async function exportDialog() {
    if (!S.state.clips.some((c) => c.type === 'clip')) { U.toast('The timeline is empty.'); return; }
    const encs = (appInfo && appInfo.encoders) || ['libx264'];
    const srcCodec = (S.src((S.state.clips.find((c) => c.type === 'clip') || {}).src) || { info: { video: {} } }).info.video.codec;
    const pref = srcCodec === 'av1' ? ['av1_amf', 'av1_nvenc', 'av1_qsv', 'libsvtav1', 'hevc_amf', 'h264_amf', 'libx264']
      : ['h264_nvenc', 'hevc_nvenc', 'h264_amf', 'h264_qsv', 'libx264'];
    const firstClip = S.state.clips.find((c) => c.type === 'clip');
    const fsrc = S.src(firstClip.src);
    const prev = S.state.exportSettings || {};
    const st = {
      mode: 'smart', smartCrf: 12, smartPreset: 'slow', encoder: pref.find((e) => encs.includes(e)) || 'libx264', quality: 20,
      audioCodec: 'aac', audioBitrate: 320, microFades: true, output: '', ...prev,
    };
    if (!encs.includes(st.encoder)) st.encoder = pref.find((e) => encs.includes(e)) || 'libx264';
    if (!st.output) {
      const sep = U.sepOf(fsrc.path);
      st.output = `${U.dirname(fsrc.path)}${sep}${U.stripExt(fsrc.name)} - edit.mp4`;
    }

    const outInp = h('input', { type: 'text', value: st.output });
    outInp.addEventListener('change', () => { st.output = outInp.value; });
    const browse = h('button', { class: 'btn', onclick: async () => {
      const p = await window.api.invoke('dialog:exportPath', outInp.value);
      if (p) { outInp.value = p; st.output = p; refresh(); }
    } }, 'Browse…');

    const modes = [
      ['smart', 'Smart cut (recommended)', 'Frame-accurate. Keeps the original video untouched and only re-encodes the few frames between each cut and the nearest keyframe. Fast and visually lossless.'],
      ['keyframe', 'Lossless (keyframe cuts)', 'Fastest, 100% original video. Each cut moves outward to the nearest keyframe, so a few extra frames may remain around cuts.'],
      ['reencode', 'Re-encode everything', 'Use when files have different resolutions or frame rates, or to change the codec. Can use your graphics card.'],
    ];
    const modeBox = h('div', { class: 'choice' });
    const renderModes = () => {
      modeBox.textContent = '';
      for (const [k, title, desc] of modes) {
        const r = h('input', { type: 'radio', name: 'mode', value: k });
        r.checked = st.mode === k;
        r.addEventListener('change', () => { st.mode = k; renderModes(); refresh(); });
        modeBox.appendChild(h('label', { class: st.mode === k ? 'sel' : '' }, r, h('div', {}, h('b', {}, title), h('span', {}, desc))));
      }
    };
    renderModes();

    const crfInp = h('input', { type: 'number', min: 0, max: 40, value: st.smartCrf, style: { width: '70px' } });
    crfInp.addEventListener('change', () => { st.smartCrf = Number(crfInp.value); });
    const presetSel = h('select', {}, ['veryfast', 'fast', 'medium', 'slow'].map((p) => h('option', { value: p, selected: p === st.smartPreset }, p)));
    presetSel.addEventListener('change', () => { st.smartPreset = presetSel.value; });
    const smartLabel = h('label', {}, 'Quality of re-encoded frames around cuts (CRF, lower is better; 12 is the high-quality default)');
    const smartOpts = h('div', { class: 'field' }, smartLabel, h('div', { class: 'row' }, crfInp, h('span', { class: 'note' }, 'Preset'), presetSel));

    const encSel = h('select', { style: { flex: 1 } }, encs.map((e) => h('option', { value: e, selected: e === st.encoder }, ENC_NAMES[e] || e)));
    encSel.addEventListener('change', () => { st.encoder = encSel.value; });
    const qInp = h('input', { type: 'number', min: 0, max: 51, value: st.quality, style: { width: '70px' } });
    qInp.addEventListener('change', () => { st.quality = Number(qInp.value); });
    const reOpts = h('div', { class: 'field' }, h('label', {}, 'Encoder and quality (CRF/CQ, lower is better; 18–23 is typical)'), h('div', { class: 'row' }, encSel, qInp));

    const audioSel = h('select', {}, [['aac:320', 'AAC 320 kbps'], ['aac:256', 'AAC 256 kbps'], ['aac:192', 'AAC 192 kbps'], ['flac:0', 'FLAC lossless (MKV only)'], ['pcm:0', 'PCM uncompressed (MKV/MOV)']]
      .map(([v, l]) => h('option', { value: v, selected: v === `${st.audioCodec}:${st.audioCodec === 'aac' ? st.audioBitrate : 0}` }, l)));
    audioSel.addEventListener('change', () => { const [c, b] = audioSel.value.split(':'); st.audioCodec = c; if (c === 'aac') st.audioBitrate = Number(b); refresh(); });
    const nAudio = Math.max(0, ...[...usedSources()].map((id) => (S.src(id) && S.src(id).info ? S.src(id).info.audio.length : 0)));
    const trackNames = [];
    const anyLinked = S.state.clips.some((c) => c.type === 'clip' && !c.unlinked);
    for (let k = 0; k < nAudio; k++) if (!S.camMuted(k) && anyLinked) trackNames.push(nAudio > 1 ? `Camera ${k + 1}` : 'Camera');
    const anySync = [...usedSources()].some((id) => S.src(id) && S.src(id).sync && S.state.externals.get(S.src(id).sync.ext));
    if (anySync && !S.state.mute.ext) trackNames.push(S.camMuted(0) ? 'Mic (camera fills gaps)' : 'Mic');
    const freeN = S.state.atracks.filter((t) => !t.muted && S.state.aclips.some((a) => a.track === t.id)).length;
    if (freeN) trackNames.push(`${freeN} audio track${freeN > 1 ? 's' : ''}`);
    const audioField = h('div', { class: 'field' },
      h('label', {}, trackNames.length ? `Audio: ${trackNames.join(' + ')}${trackNames.length - (freeN ? 1 : 0) + freeN > 1 ? ', mixed into one track' : ''}` : 'Audio: none (all tracks are muted)'),
      audioSel);

    const mfBox = h('input', { type: 'checkbox' });
    mfBox.checked = st.microFades !== false;
    mfBox.addEventListener('change', () => { st.microFades = mfBox.checked; });
    audioField.appendChild(h('label', { class: 'check' }, mfBox, h('span', {}, 'Smooth audio at cuts (5 ms fades, no clicks or pops)')));

    const planNote = h('div', { class: 'note' });
    const warnNote = h('div', { class: 'note warn' });
    const settingsBody = h('div', { class: 'body' },
      h('div', { class: 'field' }, h('label', {}, 'Output file'), h('div', { class: 'row' }, outInp, browse)),
      h('div', { class: 'field' }, h('div', { class: 'label' }, 'Mode'), modeBox),
      smartOpts, reOpts, audioField, planNote, warnNote);

    const startBtn = h('button', { class: 'btn primary' }, 'Export');
    const cancelBtn = h('button', { class: 'btn' }, 'Close');
    const foot = h('div', { class: 'foot' }, cancelBtn, startBtn);
    const m = modal({ title: 'Export video', body: settingsBody, foot, wide: true });
    cancelBtn.onclick = () => m.close();

    let planSeq = 0;
    async function refresh() {
      smartOpts.style.display = st.mode === 'smart' ? '' : 'none';
      reOpts.style.display = st.mode === 'reencode' ? '' : 'none';
      const ext = (st.output.match(/\.[^.\\/]+$/) || [''])[0].toLowerCase();
      const warns = [];
      if (st.audioCodec === 'flac' && ext !== '.mkv') warns.push('FLAC audio needs an .mkv file; AAC will be used instead.');
      if (st.audioCodec === 'pcm' && ext !== '.mkv' && ext !== '.mov') warns.push('PCM audio needs .mkv or .mov; AAC will be used instead.');
      const mism = [...usedSources()].map((id) => S.src(id)).filter((s) => s && srcMismatch(s));
      if (mism.length && st.mode === 'keyframe') warns.push(`${mism.length} file(s) have different settings than the project. Lossless copy can't change that; use Smart cut.`);
      if (mism.length && st.mode === 'smart') warns.push(`${mism.length} file(s) differ from the project (${mism.map((s) => s.name).join(', ')}): their clips are re-encoded, scaled and cropped to fill the frame. Everything else is copied.`);
      const badCodec = [...usedSources()].map((id) => S.src(id)).filter((s) => s && s.info && !['h264', 'hevc', 'av1'].includes(s.info.video.codec));
      if (badCodec.length && st.mode !== 'reencode') warns.push(`${badCodec[0].info.video.codec.toUpperCase()} video can only be exported with "Re-encode everything" (smart cut and lossless copy support H.264, HEVC and AV1).`);
      const isAv1 = [...usedSources()].some((id) => S.src(id) && S.src(id).info && S.src(id).info.video.codec === 'av1');
      const av1EncMissing = !!(appInfo && appInfo.encoders && !appInfo.encoders.includes('libsvtav1') && !appInfo.encoders.includes('libaom-av1'));
      if (isAv1 && st.mode === 'smart' && av1EncMissing) warns.push('This FFmpeg build has no AV1 software encoder (SVT-AV1), which smart cut needs for AV1. Use Lossless, or get a full FFmpeg build via Help → FFmpeg Setup.');
      smartLabel.textContent = isAv1
        ? 'Quality of re-encoded frames around cuts (lower is better; 12 is the high-quality default). AV1 frames are encoded with SVT-AV1 on the CPU.'
        : 'Quality of re-encoded frames around cuts (CRF, lower is better; 12 is the high-quality default)';
      const notReady = [...usedSources()].map((id) => S.src(id)).filter((s) => s && s.status !== 'ready');
      const missing = notReady.filter((s) => s.status === 'missing' || s.status === 'error');
      if (missing.length) warns.push(`Missing or unreadable: ${missing.map((s) => s.name).join(', ')}`);
      const job0 = APP.buildJob(st);
      const hasFx = job0.titles.length > 0 || job0.items.some((i) => i.tin || i.tout);
      if (hasFx && st.mode === 'keyframe') warns.push('Lossless copy can\'t include titles and transitions (they need re-encoding). Use Smart cut: it re-encodes only the seconds around them.');
      const badFonts = [...new Set(S.state.tclips.map((t) => t.fontPath).filter((p) => { const f = p && TT.fontEntry(p); return f && (f.status === 'missing' || f.status === 'error'); }))];
      if (badFonts.length && st.mode !== 'keyframe') warns.push(`Font file${badFonts.length > 1 ? 's' : ''} not found: ${badFonts.map((p) => U.basename(p)).join(', ')}. Locate ${badFonts.length > 1 ? 'them' : 'it'} in the Media panel.`);
      const usedImg = new Set([...S.state.clips.filter((c) => c.type === 'still').map((c) => c.img),
        ...(st.mode !== 'keyframe' ? S.state.tclips.filter((t) => t.kind === 'image').map((t) => t.img) : [])]);
      const badImgs = [...usedImg].map((id) => S.state.images.get(id)).filter((im) => im && (im.status === 'missing' || im.status === 'error'));
      if (badImgs.length) warns.push(`Picture${badImgs.length > 1 ? 's' : ''} not found: ${badImgs.map((im) => im.name).join(', ')}. Locate ${badImgs.length > 1 ? 'them' : 'it'} in the Media panel.`);
      warnNote.textContent = warns.join('\n');
      startBtn.disabled = badImgs.length > 0 || !!notReady.length || (mism.length && st.mode === 'keyframe') || (badCodec.length && st.mode !== 'reencode')
        || (isAv1 && st.mode === 'smart' && av1EncMissing) || (badFonts.length > 0 && st.mode !== 'keyframe');
      if (notReady.length && !missing.length) { planNote.textContent = 'Waiting for files to finish analyzing…'; return; }
      if (notReady.length) { planNote.textContent = ''; return; }
      const seq = ++planSeq;
      try {
        const r = await U.call('export:plan', job0);
        if (seq !== planSeq) return;
        const fps = S.state.fps.value;
        const pct = r.totalFrames ? (100 * r.encodedFrames) / r.totalFrames : 0;
        const fpct = r.totalFrames ? (100 * r.fxFrames) / r.totalFrames : 0;
        const p2 = (v) => v.toFixed(v < 1 ? 2 : 1);
        planNote.textContent = st.mode === 'smart'
          ? `Duration ${U.tc(r.totalFrames, fps)}. Smart cut will re-encode ${r.encodedFrames.toLocaleString()} of ${r.totalFrames.toLocaleString()} frames (${p2(pct)}%)${r.fxFrames ? `, of which ${r.fxFrames.toLocaleString()} (${p2(fpct)}%) carry titles or transitions,` : ''} and copy the rest untouched.`
          : st.mode === 'keyframe' ? `Duration about ${U.tc(r.totalFrames, fps)} after moving cuts to keyframes. Nothing is re-encoded.`
            : `Duration ${U.tc(r.totalFrames, fps)}. All ${r.totalFrames.toLocaleString()} frames will be encoded with ${ENC_NAMES[st.encoder] || st.encoder}.`;
      } catch (e) { planNote.textContent = e.message; }
    }
    let running = false;
    S.on('sources', () => { if (U.$('#modal-root').contains(m.el) && !running) refresh(); });
    refresh();

    startBtn.onclick = async () => {
      st.output = outInp.value.trim();
      if (!st.output) return;
      if (!/\.(mp4|mkv|mov)$/i.test(st.output)) { st.output += '.mp4'; outInp.value = st.output; }
      if (await window.api.invoke('fs:exists', st.output)) {
        const ok = await choice('Replace file?', `${U.basename(st.output)} already exists. Replace it?`, [{ label: 'Cancel', value: false }, { label: 'Replace', value: true, primary: true }]);
        if (!ok) return;
      }
      if ([...usedSources()].some((id) => S.src(id).path === st.output)) { U.toast('The output file cannot be one of the source files.', { error: true }); return; }
      S.state.exportSettings = { ...st };
      S.setDirty(true);
      running = true;
      runExport(m, st);
    };
  }

  async function runExport(m, st) {
    const stage = h('div', { class: 'note' }, 'Starting…');
    const bar = h('div', {});
    const pctEl = h('div', { class: 'note' }, '');
    const log = h('div', { class: 'log' });
    const details = h('details', {}, h('summary', { class: 'note', style: { cursor: 'pointer' } }, 'Details'), log);
    const body = h('div', { class: 'body' }, h('div', { class: 'note' }, U.basename(st.output)), stage, h('div', { class: 'progress' }, bar), pctEl, details);
    const cancel = h('button', { class: 'btn danger' }, 'Cancel');
    const foot = h('div', { class: 'foot' }, cancel);
    m.el.replaceChildren(h('h2', {}, 'Exporting…'), body, foot);
    m.dismissable = false;
    const t0 = Date.now();
    const job = APP.buildJob(st);
    // pictures and title images, drawn here from the same files, fonts and
    // layout as the preview
    const doTitles = st.mode !== 'keyframe' && job.titleList.length > 0;
    if (doTitles || job.items.some((it) => it.stillImg)) {
      APP.setExporting(true);
      const sig = { cancelled: false };
      cancel.onclick = () => { sig.cancelled = true; cancel.disabled = true; };
      try {
        const ref = S.src(S.layout.find((L) => L.c.type === 'clip').c.src).info.video;
        const W = S.state.width, H = S.state.height;
        const opts = { W, H, fps: S.state.fps, wf: FX.workFormat(st.mode, st.encoder, ref.pixFmt), col: FX.colorOf(ref, H), signal: sig,
          onProgress: (f, label) => { stage.textContent = label; bar.style.width = `${(f * 3).toFixed(1)}%`; } };
        await TT.renderStills(job.items, opts);
        job.titles = doTitles ? await TT.renderForExport(job.titleList, opts) : [];
      } catch (e) {
        APP.setExporting(false);
        m.el.querySelector('h2').textContent = e.cancelled ? 'Export cancelled' : 'Export failed';
        stage.textContent = e.cancelled ? 'The export was cancelled.' : e.message;
        stage.className = e.cancelled ? 'note' : 'note err';
        foot.replaceChildren(h('button', { class: 'btn primary', onclick: () => m.close() }, 'Close'));
        m.dismissable = true;
        return;
      }
    } else job.titles = [];
    delete job.titleList;
    const tk = U.taskWithId('export:run', { job }, (p) => {
      if (p.log) { log.textContent += p.log + '\n'; log.scrollTop = log.scrollHeight; }
      if (p.stage) stage.textContent = p.stage;
      if (p.progress != null) {
        bar.style.width = `${(p.progress * 100).toFixed(1)}%`;
        const el = (Date.now() - t0) / 1000;
        const eta = p.progress > 0.03 ? el / p.progress - el : null;
        pctEl.textContent = `${(p.progress * 100).toFixed(1)}% · ${U.dur(el)} elapsed${eta != null ? ` · about ${U.dur(eta)} left` : ''}`;
      }
    });
    cancel.onclick = () => { cancel.disabled = true; stage.textContent = 'Cancelling…'; tk.cancel(); };
    APP.setExporting(true);
    tk.promise.then((r) => {
      const fps = S.state.fps.value;
      bar.style.width = '100%';
      m.el.querySelector('h2').textContent = 'Export finished';
      stage.textContent = `Saved ${U.basename(r.output)} (${U.tc(r.totalFrames, fps)}) in ${U.dur(r.seconds)}.`;
      pctEl.textContent = st.mode === 'smart' ? `Re-encoded ${r.encodedFrames.toLocaleString()} frames around cuts${r.fxFrames ? ` (${r.fxFrames.toLocaleString()} with titles or transitions)` : ''}; everything else was copied untouched.${r.fallbacks ? ` ${r.fallbacks} segment(s) could not be copied safely and were re-encoded.` : ''}` : '';
      foot.replaceChildren(
        h('button', { class: 'btn', onclick: () => window.api.invoke('shell:showItem', r.output) }, 'Show in folder'),
        h('button', { class: 'btn', onclick: () => window.api.invoke('shell:openPath', r.output) }, 'Play'),
        h('button', { class: 'btn primary', onclick: () => m.close() }, 'Close'));
      m.dismissable = true;
    }).catch((e) => {
      m.el.querySelector('h2').textContent = e.cancelled ? 'Export cancelled' : 'Export failed';
      stage.textContent = e.cancelled ? 'The export was cancelled.' : e.message;
      stage.className = e.cancelled ? 'note' : 'note err';
      if (!e.cancelled) details.open = true;
      foot.replaceChildren(h('button', { class: 'btn primary', onclick: () => m.close() }, 'Close'));
      m.dismissable = true;
    }).finally(() => APP.setExporting(false));
  }

  // ---- help / about -------------------------------------------------------------------
  function helpDialog() {
    const k = (keys, label) => h('div', { class: 'k' }, h('span', {}, label), h('span', {}, keys.map((x, i) => [i ? ' ' : '', h('kbd', {}, x)])));
    const body = h('div', { class: 'body' }, h('div', { class: 'kbd-grid' },
      h('h3', {}, 'Playback'),
      k(['Space'], 'Play / pause'), k(['J', 'K', 'L'], 'Reverse / stop / forward (press again for faster)'),
      k(['←', '→'], 'One frame back / forward'), k(['Shift ←', 'Shift →'], 'One second back / forward'),
      k(['K+J', 'K+L'], 'Hold K and tap J/L to step frames'), k(['↑', '↓'], 'Previous / next edit point'),
      k(['Home', 'End'], 'Start / end of timeline'), k(['Shift ↑', 'Shift ↓'], 'Previous / next loading screen'),
      h('h3', {}, 'Titles & transitions'),
      k(['T'], 'Add a title at the playhead'), k(['Ctrl', 'T'], 'Add a transition at the nearest cut'),
      k(['Ctrl', 'C'], 'Copy selected clips and titles'), k(['Ctrl', 'X'], 'Cut selected clips and titles'), k(['Ctrl', 'V'], 'Paste at the playhead'),
      k(['Double-click'], 'Edit a title or transition in the Inspector'),
      h('h3', {}, 'Editing'),
      k(['Ctrl D'], 'Split at playhead: everything, or only the selected clip (also Ctrl B)'), k(['Delete'], 'Ripple delete selection or In/Out range'),
      k(['Shift Delete'], 'Delete and leave a gap'), k(['Ctrl Shift ['], 'Trim clip start to playhead'),
      k(['Ctrl Shift ]'], 'Trim clip end to playhead'), k(['I', 'O'], 'Mark in / out'),
      k(['X'], 'Mark the clip under the playhead'), k(['Alt X'], 'Clear in / out'),
      k(['Ctrl Z'], 'Undo'), k(['Ctrl Shift Z', 'Ctrl Y'], 'Redo'),
      k(['Ctrl A'], 'Select all clips'), k(['Esc'], 'Deselect'),
      k(['Drag edge'], 'Trim clip (ripple)'), k(['Drag clip'], 'Move clip to another position'),
      h('h3', {}, 'Audio'),
      k(['Ctrl Alt L'], 'Unlink a video clip\'s audio (edit it on its own)'), k(['Ctrl M'], 'Match audio (separate mic / phone)'),
      k(['Drag from Media'], 'Put audio on a track (or below the last track for a new one)'), k(['Drag volume line'], 'Clip volume (up/down)'),
      k(['M on a track'], 'Mute the track'), k(['Lock on a track'], 'Keep the track in place when you cut the video'),
      h('h3', {}, 'Timeline'),
      k(['N'], 'Snapping on / off'), k(['=', '−'], 'Zoom in / out'), k(['Shift Z'], 'Zoom to fit'),
      k(['Ctrl scroll'], 'Zoom at mouse'), k(['Scroll'], 'Scroll timeline'),
      h('h3', {}, 'Files'),
      k(['Ctrl I'], 'Add media'), k(['Ctrl E'], 'Export'), k(['Ctrl S'], 'Save project'), k(['Ctrl O'], 'Open project'),
      k(['Ctrl L'], 'Find loading screens'), k(['F1'], 'This list')));
    const m = modal({ title: 'Keyboard shortcuts', body, wide: true, foot: h('div', { class: 'foot' }, h('button', { class: 'btn primary', onclick: () => m.close() }, 'Close')) });
  }

  function aboutDialog() {
    const i = appInfo || {};
    const body = h('div', { class: 'body' },
      h('div', { class: 'note' }, `FrameStitch ${i.appVersion || ''}: frame-accurate stitching and cutting with FFmpeg smart cut.`),
      h('div', { class: 'note' }, `FFmpeg: ${i.version || 'unknown'}`),
      h('div', { class: 'note' }, `Location: ${i.ffmpeg || ''}${i.bundled ? ' (bundled)' : ''}`),
      h('div', { class: 'note' }, `Encoders available: ${(i.encoders || []).map((e) => ENC_NAMES[e] || e).join(', ')}`));
    const m = modal({ title: 'About FrameStitch', body, foot: h('div', { class: 'foot' }, h('button', { class: 'btn primary', onclick: () => m.close() }, 'Close')) });
  }

  // ---- FFmpeg setup / self-test ---------------------------------------------------------
  function ffmpegSetupDialog({ firstRun = false } = {}) {
    return new Promise((resolve) => {
      const isWin = window.api.platform === 'win32';
      const log = h('div', { class: 'log', style: { display: 'none' } });
      const bar = h('div', {});
      const prog = h('div', { class: 'progress', style: { display: 'none' } }, bar);
      const stat = h('div', { class: 'note' });
      const addLog = (l) => { log.style.display = ''; log.textContent += l + '\n'; log.scrollTop = log.scrollHeight; };
      const body = h('div', { class: 'body' },
        h('div', { class: 'note' }, firstRun
          ? 'FrameStitch uses FFmpeg to read, analyze and export video, and it was not found on this PC.'
          : 'Choose which FFmpeg build FrameStitch uses.'),
        isWin ? h('div', { class: 'note' }, 'Download: fetches an official Windows build of FFmpeg (about 90 MB, from github.com/BtbN/FFmpeg-Builds) into FrameStitch’s own settings folder. Nothing else on your PC is changed.') :
          h('div', { class: 'note' }, 'Install FFmpeg with your package manager (for example: sudo apt install ffmpeg) and restart, or choose a folder that contains ffmpeg and ffprobe.'),
        h('div', { class: 'note' }, 'Or, if you already have FFmpeg, choose the folder that contains ffmpeg.exe and ffprobe.exe.'),
        prog, stat, log);
      let tk = null;
      const dl = h('button', { class: 'btn primary' }, 'Download FFmpeg');
      const choose = h('button', { class: 'btn' }, 'Choose folder…');
      const close = h('button', { class: 'btn' }, firstRun ? 'Later' : 'Close');
      const foot = h('div', { class: 'foot' }, close, h('div', { class: 'grow' }), choose, isWin ? dl : null);
      const m = modal({ title: 'FFmpeg setup', body, foot, onClose: () => { if (tk) tk.cancel(); resolve(done); } });
      let done = false;
      const finish = async (version) => {
        done = true;
        stat.className = 'note';
        stat.textContent = `Ready: ${version}`;
        appInfo = await U.call('app:info');
        APP.refreshFfmpegStatus(appInfo);
        foot.replaceChildren(h('button', { class: 'btn', onclick: () => m.close() }, 'Close'),
          h('button', { class: 'btn primary', onclick: () => { m.close(); selfTestDialog(); } }, 'Run self-test'));
      };
      close.onclick = () => m.close();
      choose.onclick = async () => {
        try { const v = await U.call('ffmpeg:choose'); if (v) finish(v); } catch (e) { stat.className = 'note err'; stat.textContent = e.message; }
      };
      dl.onclick = async () => {
        dl.disabled = true; choose.disabled = true;
        prog.style.display = '';
        stat.className = 'note'; stat.textContent = 'Downloading…';
        tk = U.taskWithId('ffmpeg:download', {}, (p) => {
          if (p.log) addLog(p.log);
          if (p.progress != null) { bar.style.width = `${(p.progress * 100).toFixed(1)}%`; stat.textContent = p.progress < 0.9 ? `Downloading… ${Math.round(p.progress / 0.9 * 100)}%` : 'Unpacking…'; }
        });
        try { const v = await tk.promise; tk = null; finish(v); } catch (e) {
          tk = null;
          stat.className = 'note err';
          stat.textContent = e.cancelled ? 'Cancelled.' : `Download failed: ${e.message}`;
          dl.disabled = false; choose.disabled = false;
        }
      };
    });
  }

  function selfTestDialog() {
    const log = h('div', { class: 'log', style: { height: '170px' } });
    const stat = h('div', { class: 'note' }, 'Checks that smart cut, keyframe and re-encode exports are frame-exact with this FFmpeg build. Takes about 15–30 seconds.');
    const body = h('div', { class: 'body' }, stat, log);
    const close = h('button', { class: 'btn' }, 'Close');
    const m = modal({ title: 'Self-test', body, foot: h('div', { class: 'foot' }, close), onClose: () => tk.cancel() });
    close.onclick = () => m.close();
    const tk = U.taskWithId('app:selftest', {}, (p) => { if (p.log) { log.textContent += p.log + '\n'; log.scrollTop = log.scrollHeight; } });
    tk.promise.then((r) => {
      stat.className = r.ok ? 'note' : 'note err';
      stat.textContent = r.ok ? 'All checks passed: exports from this PC are frame-exact.' : 'Some checks failed. Smart cut may not be reliable with this FFmpeg build; try "Re-encode everything", or a different FFmpeg via Help → FFmpeg Setup.';
    }).catch((e) => { if (!e.cancelled) { stat.className = 'note err'; stat.textContent = e.message; } });
  }

  return { setSyncState, showTab, renderAudioTab, ffmpegSetupDialog, selfTestDialog, modal, isModalOpen, choice, renderBin, renderDetections, setScanState, setCurrentDet, getCurrentDet, scanDialog, exportDialog, helpDialog, aboutDialog, setAppInfo, ENC_NAMES };
})();
