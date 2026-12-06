'use strict';
// Audio sync maths (no I/O, no dependencies), so it can run in a worker thread.
// Finds where a camera clip's audio sits inside an external recording (e.g. a
// phone used as a microphone):
//   1. coarse: cross-correlate onset envelopes (100 per second); robust to the
//      very different sound of a phone mic vs a camera mic, and fast for hours
//   2. fine:   GCC-PHAT on short raw-audio windows around the coarse match
//   3. drift:  a straight-line fit through the fine matches along the clip
// Result: phoneTime = cameraTime * ratio + offset   (seconds from file starts)

const SR = 8000;        // analysis sample rate
const HOP = 80;         // 10 ms envelope hop -> 100 frames per second
const ENV_RATE = SR / HOP;
const WIN = 256;

function nextPow2(n) { let p = 1; while (p < n) p <<= 1; return p; }

// In-place iterative radix-2 complex FFT. inverse=true computes the unscaled inverse.
function fft(re, im, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (2 * Math.PI) / len * (inverse ? 1 : -1);
    const wr = Math.cos(ang), wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k, b = a + half;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

// Onset envelope: positive change of log energy in 12 log-spaced bands.
function envelope(x) {
  const frames = Math.max(0, Math.floor((x.length - WIN) / HOP) + 1);
  const out = new Float32Array(frames);
  const hann = new Float64Array(WIN);
  for (let i = 0; i < WIN; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WIN - 1));
  const NB = 12;
  const edges = [];
  for (let b = 0; b <= NB; b++) edges.push(Math.round((100 * Math.pow(3600 / 100, b / NB)) / (SR / WIN)));
  const re = new Float64Array(WIN), im = new Float64Array(WIN);
  let prev = new Float64Array(NB), cur = new Float64Array(NB);
  for (let f = 0; f < frames; f++) {
    const s = f * HOP;
    for (let i = 0; i < WIN; i++) { re[i] = x[s + i] * hann[i]; im[i] = 0; }
    fft(re, im);
    let flux = 0;
    for (let b = 0; b < NB; b++) {
      let e = 0;
      for (let k = edges[b]; k < Math.max(edges[b] + 1, edges[b + 1]); k++) e += re[k] * re[k] + im[k] * im[k];
      cur[b] = Math.log(1e-9 + e);
      if (f > 0) { const d = cur[b] - prev[b]; if (d > 0) flux += d; }
    }
    out[f] = flux;
    const t = prev; prev = cur; cur = t;
  }
  // zero mean, unit variance, then soft-clip so a few loud bangs can't dominate
  let m = 0;
  for (let i = 0; i < frames; i++) m += out[i];
  m /= frames || 1;
  let v = 0;
  for (let i = 0; i < frames; i++) { out[i] -= m; v += out[i] * out[i]; }
  const sd = Math.sqrt(v / (frames || 1)) || 1;
  for (let i = 0; i < frames; i++) out[i] = Math.tanh(out[i] / sd / 3) * 3;
  return out;
}

// Full cross-correlation c[lag] = sum_i a[i] * b[i - lag], lag in [-(nb-1), na-1].
// Returns { lags0, values } where values[k] is for lag = k + lags0.
function xcorr(a, b, phat = false) {
  const n = nextPow2(a.length + b.length);
  const ar = new Float64Array(n), ai = new Float64Array(n);
  const br = new Float64Array(n), bi = new Float64Array(n);
  ar.set(a); br.set(b);
  fft(ar, ai); fft(br, bi);
  for (let k = 0; k < n; k++) {
    // A * conj(B)
    let r = ar[k] * br[k] + ai[k] * bi[k];
    let i = ai[k] * br[k] - ar[k] * bi[k];
    if (phat) { const m = Math.hypot(r, i) + 1e-12; r /= m; i /= m; }
    ar[k] = r; ai[k] = i;
  }
  fft(ar, ai, true);
  const lags0 = -(b.length - 1);
  const values = new Float64Array(a.length + b.length - 1);
  for (let k = 0; k < values.length; k++) {
    const lag = k + lags0;
    values[k] = ar[(lag + n) % n] / n;
  }
  return { lags0, values };
}

// Coarse match of camera envelope inside external envelope.
// lag (frames) means: camera frame c corresponds to external frame c + lag.
function coarseMatch(camEnv, extEnv) {
  const minOverlap = Math.min(camEnv.length, extEnv.length, 3 * ENV_RATE);
  const { lags0, values } = xcorr(extEnv, camEnv);
  let best = -Infinity, bestK = -1;
  let sum = 0, sum2 = 0, cnt = 0;
  for (let k = 0; k < values.length; k++) {
    const lag = k + lags0;
    const overlap = Math.min(extEnv.length, lag + camEnv.length) - Math.max(0, lag);
    if (overlap < minOverlap) continue;
    const v = values[k];
    sum += v; sum2 += v * v; cnt++;
    if (v > best) { best = v; bestK = k; }
  }
  if (bestK < 0) return null;
  const mean = sum / cnt;
  const sd = Math.sqrt(Math.max(1e-12, sum2 / cnt - mean * mean));
  let second = -Infinity;
  const excl = ENV_RATE; // ignore +-1 s around the best peak
  for (let k = 0; k < values.length; k++) {
    if (Math.abs(k - bestK) <= excl) continue;
    const lag = k + lags0;
    const overlap = Math.min(extEnv.length, lag + camEnv.length) - Math.max(0, lag);
    if (overlap < minOverlap) continue;
    if (values[k] > second) second = values[k];
  }
  return { lag: bestK + lags0, z: (best - mean) / sd, ratio: second > 0 ? best / second : 99 };
}

function rms(x, s, e) { let v = 0; for (let i = s; i < e; i++) v += x[i] * x[i]; return Math.sqrt(v / Math.max(1, e - s)); }

// Fine match of one camera window around an expected external position (samples).
function fineWindow(cam, ext, camStart, len, expectExt, search) {
  const a = cam.subarray(camStart, camStart + len);
  const s = Math.max(0, Math.round(expectExt - search));
  const e = Math.min(ext.length, Math.round(expectExt + len + search));
  if (e - s < len) return null;
  const b = ext.subarray(s, e);
  // correlation of b against a: peak at k where b[i] ~ a[i - k]
  const { lags0, values } = xcorr(b, a, true);
  let best = -Infinity, bk = -1;
  for (let k = 0; k < values.length; k++) {
    const lag = k + lags0;
    if (lag < 0 || lag > b.length - len) continue;
    if (values[k] > best) { best = values[k]; bk = k; }
  }
  if (bk < 0) return null;
  let second = 0;
  for (let k = 0; k < values.length; k++) if (Math.abs(k - bk) > SR * 0.01 && values[k] > second) second = values[k];
  // parabolic interpolation for sub-sample precision
  let frac = 0;
  if (bk > 0 && bk < values.length - 1) {
    const y0 = values[bk - 1], y1 = values[bk], y2 = values[bk + 1];
    const den = y0 - 2 * y1 + y2;
    if (den < 0) frac = 0.5 * (y0 - y2) / den;
  }
  const extPos = s + bk + lags0 + frac; // external sample aligned with camStart
  return { camPos: camStart, extPos, quality: second > 0 ? best / second : 99 };
}

// Main entry: cam/ext are Float32Array mono at SR. Returns null if no match.
function match(cam, ext, camEnv, extEnv) {
  camEnv = camEnv || envelope(cam);
  extEnv = extEnv || envelope(ext);
  if (camEnv.length < 2 * ENV_RATE || extEnv.length < 2 * ENV_RATE) return null;
  const c = coarseMatch(camEnv, extEnv);
  if (!c) return null;
  const lagSamples = c.lag * HOP; // camera sample i ~ external sample i + lagSamples
  // overlap in camera samples
  const ovS = Math.max(0, -lagSamples), ovE = Math.min(cam.length, ext.length - lagSamples);
  if (ovE - ovS < 2 * SR) return { ...c, ok: false };
  const len = Math.min(6 * SR, ovE - ovS);
  // candidate windows spread over the overlap; prefer loud ones
  const nCand = Math.max(1, Math.min(9, Math.floor((ovE - ovS) / len)));
  const cands = [];
  for (let i = 0; i < nCand; i++) {
    const st = Math.round(ovS + ((ovE - ovS - len) * (nCand === 1 ? 0 : i / (nCand - 1))));
    cands.push({ st, loud: rms(cam, st, st + len) });
  }
  const loudMed = cands.map((x) => x.loud).sort((a, b) => a - b)[Math.floor(cands.length / 2)];
  const fits = [];
  for (const cd of cands) {
    if (cd.loud < loudMed * 0.25) continue;
    const w = fineWindow(cam, ext, cd.st, len, cd.st + lagSamples, 0.25 * SR);
    if (w && w.quality > 1.8) fits.push(w);
  }
  if (!fits.length) return { ...c, ok: false };
  // robust line fit extPos = camPos * ratio + off (drop windows far from the median lag)
  const lags = fits.map((w) => w.extPos - w.camPos).sort((a, b) => a - b);
  const med = lags[Math.floor(lags.length / 2)];
  const good = fits.filter((w) => Math.abs(w.extPos - w.camPos - med) < SR * 0.02);
  let ratio = 1, off = med;
  const span = good.length > 1 ? good[good.length - 1].camPos - good[0].camPos : 0;
  if (good.length >= 2 && span > 45 * SR) {
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (const w of good) { sx += w.camPos; sy += w.extPos; sxx += w.camPos * w.camPos; sxy += w.camPos * w.extPos; }
    const n = good.length;
    ratio = (n * sxy - sx * sy) / (n * sxx - sx * sx);
    off = (sy - ratio * sx) / n;
    if (!(Math.abs(ratio - 1) < 0.002)) { ratio = 1; off = med; } // > 0.2% is not clock drift
  } else {
    off = good.reduce((x, w) => x + (w.extPos - w.camPos), 0) / good.length;
  }
  const quality = good.reduce((x, w) => Math.min(x, w.quality), 99);
  return {
    ok: c.z > 6 && c.ratio > 1.25 && good.length >= Math.min(2, fits.length),
    offset: off / SR, ratio, z: c.z, peakRatio: c.ratio, windows: good.length, quality,
  };
}

module.exports = { SR, ENV_RATE, fft, envelope, xcorr, coarseMatch, match };
