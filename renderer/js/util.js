'use strict';
/* global window, document */

const U = (() => {
  let idc = 0;
  const uid = (p = 'c') => `${p}${Date.now().toString(36)}${(idc++).toString(36)}`;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));

  function h(tag, attrs = {}, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (k === 'html') el.innerHTML = v;
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, v);
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid == null || kid === false) continue;
      el.appendChild(typeof kid === 'string' || typeof kid === 'number' ? document.createTextNode(String(kid)) : kid);
    }
    return el;
  }

  // Timecode HH:MM:SS:FF for a frame number at fps
  function tc(frame, fps) {
    const base = Math.max(1, Math.round(fps));
    frame = Math.max(0, Math.round(frame));
    const totalSec = Math.floor(frame / base);
    const ff = frame % base;
    const s = totalSec % 60, m = Math.floor(totalSec / 60) % 60, hh = Math.floor(totalSec / 3600);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(hh)}:${p(m)}:${p(s)}:${p(ff)}`;
  }

  function dur(sec) {
    if (!Number.isFinite(sec)) return '–';
    if (sec < 60) return `${sec.toFixed(1)}s`;
    const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
    if (m < 60) return `${m}m ${String(s).padStart(2, '0')}s`;
    return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
  }

  function bytes(n) {
    if (!n) return '';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return `${n.toFixed(n < 10 && i ? 1 : 0)} ${u[i]}`;
  }

  function naturalCompare(a, b) {
    return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
  }

  function basename(p) { return p.split(/[\\/]/).pop(); }
  function dirname(p) { const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')); return i >= 0 ? p.slice(0, i) : ''; }
  function stripExt(n) { const i = n.lastIndexOf('.'); return i > 0 ? n.slice(0, i) : n; }
  function sepOf(p) { return p.includes('\\') ? '\\' : '/'; }

  // largest i with arr[i] <= v (arr sorted asc), -1 if none
  function bsLE(arr, v) {
    let lo = 0, hi = arr.length - 1, r = -1;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (arr[m] <= v) { r = m; lo = m + 1; } else hi = m - 1; }
    return r;
  }
  // first i with arr[i] >= v, arr.length if none
  function bsGE(arr, v) {
    let lo = 0, hi = arr.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] >= v) hi = m; else lo = m + 1; }
    return lo;
  }

  function debounce(fn, ms) {
    let t = null;
    const d = (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
    d.flush = () => { clearTimeout(t); fn(); };
    return d;
  }

  async function call(ch, ...args) {
    const r = await window.api.invoke(ch, ...args);
    if (r && typeof r === 'object' && 'ok' in r) {
      if (!r.ok) { const e = new Error(r.error); e.cancelled = r.cancelled; throw e; }
      return r.value;
    }
    return r;
  }

  // Task progress subscriptions
  const progressHandlers = new Map();
  window.api.on('task:progress', (d) => { const f = progressHandlers.get(d.taskId); if (f) f(d); });
  async function task(ch, payload, onProgress) {
    const taskId = uid('t');
    if (onProgress) progressHandlers.set(taskId, onProgress);
    try { return await call(ch, { taskId, ...payload }); } finally { progressHandlers.delete(taskId); }
  }
  function taskWithId(ch, payload, onProgress) {
    const taskId = uid('t');
    if (onProgress) progressHandlers.set(taskId, onProgress);
    const promise = call(ch, { taskId, ...payload }).finally(() => progressHandlers.delete(taskId));
    return { taskId, promise, cancel: () => window.api.invoke('task:cancel', taskId) };
  }

  function toast(msg, opts = {}) {
    const el = h('div', { class: 'toast' + (opts.error ? ' err' : '') }, msg);
    if (opts.actions) {
      const acts = h('div', { class: 'acts' });
      for (const a of opts.actions) acts.appendChild(h('button', { class: 'mini' + (a.primary ? ' accent' : ''), onclick: () => { a.run(); el.remove(); } }, a.label));
      el.appendChild(acts);
    }
    $('#toasts').appendChild(el);
    const ms = opts.ms != null ? opts.ms : (opts.error ? 9000 : 3500);
    if (ms > 0) setTimeout(() => el.remove(), ms);
    return el;
  }

  const tip = {
    show(x, y, text) { const t = $('#tooltip'); t.textContent = text; t.style.display = 'block'; t.style.left = (x + 14) + 'px'; t.style.top = (y + 16) + 'px'; },
    hide() { $('#tooltip').style.display = 'none'; },
  };

  return { uid, clamp, $, $$, h, tc, dur, bytes, naturalCompare, basename, dirname, stripExt, sepOf, bsLE, bsGE, debounce, call, task, taskWithId, toast, tip };
})();
