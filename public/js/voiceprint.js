/* Jax Nova voiceprint — his own speaker recognition, zero dependencies.
 *
 * The wake-word path (SpeechRecognition) only ever returns text, never
 * audio, so there is nothing to fingerprint there. This module captures
 * raw PCM from the mic itself, extracts an MFCC fingerprint in the
 * browser, and sends only that numeric vector to the server — the audio
 * never leaves the device. Enrolled vectors live in JJ's own store
 * (Mongo jax_state / local file), linked to a name.
 *
 * Honest limit: a hand-built MFCC voiceprint tells voices apart in quiet
 * conditions on a similar mic. It is recognition ("who is talking to
 * me"), never a password — a recording can replay it.
 */

const FRAME_MS = 25;
const HOP_MS = 10;
const MEL_FILTERS = 26;
const MFCC_COUNT = 13;

/* Iterative radix-2 FFT (power-of-two length). */
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cwr = 1, cwi = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + len / 2] * cwr - im[i + k + len / 2] * cwi;
        const vi = re[i + k + len / 2] * cwi + im[i + k + len / 2] * cwr;
        re[i + k] = ur + vr; im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
        const nwr = cwr * wr - cwi * wi;
        cwi = cwr * wi + cwi * wr; cwr = nwr;
      }
    }
  }
}

const hzToMel = (hz) => 2595 * Math.log10(1 + hz / 700);
const melToHz = (mel) => 700 * (10 ** (mel / 2595) - 1);

function melFilterbank(sampleRate, fftSize) {
  const low = hzToMel(80);
  const high = hzToMel(Math.min(8000, sampleRate / 2));
  const points = [];
  for (let i = 0; i < MEL_FILTERS + 2; i++) {
    const hz = melToHz(low + ((high - low) * i) / (MEL_FILTERS + 1));
    points.push(Math.floor(((fftSize + 1) * hz) / sampleRate));
  }
  const filters = [];
  for (let m = 0; m < MEL_FILTERS; m++) {
    const f = new Float64Array(fftSize / 2 + 1);
    for (let k = points[m]; k < points[m + 1]; k++) {
      if (points[m + 1] > points[m]) f[k] = (k - points[m]) / (points[m + 1] - points[m]);
    }
    for (let k = points[m + 1]; k < points[m + 2]; k++) {
      if (points[m + 2] > points[m + 1]) f[k] = (points[m + 2] - k) / (points[m + 2] - points[m + 1]);
    }
    filters.push(f);
  }
  return filters;
}

/* Median pitch (Hz) of one frame by autocorrelation, 60–400 Hz. */
function framePitch(frame, sampleRate) {
  const minLag = Math.floor(sampleRate / 400);
  const maxLag = Math.min(frame.length - 1, Math.ceil(sampleRate / 60));
  let bestLag = 0, best = 0;
  let energy = 0;
  for (const v of frame) energy += v * v;
  if (energy <= 0) return 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let sum = 0;
    for (let i = 0; i + lag < frame.length; i++) sum += frame[i] * frame[i + lag];
    if (sum > best) { best = sum; bestLag = lag; }
  }
  // Require a reasonably periodic frame, else it is noise/fricative.
  return bestLag && best / energy > 0.35 ? sampleRate / bestLag : 0;
}

/**
 * Fingerprint PCM samples -> { vector, voicedRatio, frames, pitchHz }.
 * Vector: 13 MFCC means + 13 MFCC stds + log-pitch mean/std, L2-normalised
 * (pitch terms down-weighted so a cold does not erase identity).
 * Throws when there is not enough voiced audio to trust.
 */
export function fingerprint(samples, sampleRate) {
  if (!samples || samples.length < sampleRate * 0.8) {
    throw new Error('clip too short — speak for a few seconds');
  }
  const frameLen = Math.round((sampleRate * FRAME_MS) / 1000);
  const hop = Math.round((sampleRate * HOP_MS) / 1000);
  let fftSize = 1;
  while (fftSize < frameLen) fftSize <<= 1;
  const filters = melFilterbank(sampleRate, fftSize);

  // Pre-emphasis, then frame energies for the voiced gate.
  const emph = new Float64Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    emph[i] = samples[i] - 0.97 * (samples[i - 1] || 0);
  }
  const starts = [];
  const energies = [];
  for (let s = 0; s + frameLen <= emph.length; s += hop) {
    let e = 0;
    for (let i = 0; i < frameLen; i++) e += emph[s + i] * emph[s + i];
    starts.push(s);
    energies.push(e / frameLen);
  }
  const sorted = [...energies].sort((a, b) => a - b);
  const noiseFloor = sorted[Math.floor(sorted.length * 0.2)] || 0;
  const peak = sorted[sorted.length - 1] || 0;
  // Gate out pauses without rejecting steady speech: never demand more
  // than a small fraction of the clip's own peak frame energy.
  const gate = Math.max(Math.min(noiseFloor * 4, peak * 0.02), 1e-6);
  const rms = Math.sqrt(energies.reduce((a, e) => a + e, 0) / Math.max(1, energies.length));
  if (rms < 0.003) throw new Error('too quiet — move closer to the mic');

  const mfccs = [];
  const pitches = [];
  for (let idx = 0; idx < starts.length; idx++) {
    if (energies[idx] < gate) continue;
    const s = starts[idx];
    const re = new Float64Array(fftSize);
    const im = new Float64Array(fftSize);
    const raw = new Float64Array(frameLen);
    for (let i = 0; i < frameLen; i++) {
      raw[i] = samples[s + i];
      re[i] = emph[s + i] * (0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (frameLen - 1)));
    }
    fft(re, im);
    const power = new Float64Array(fftSize / 2 + 1);
    for (let k = 0; k < power.length; k++) power[k] = (re[k] * re[k] + im[k] * im[k]) / fftSize;
    const melLog = filters.map((f) => {
      let sum = 0;
      for (let k = 0; k < power.length; k++) sum += power[k] * f[k];
      return Math.log(Math.max(sum, 1e-10));
    });
    const coeffs = [];
    for (let c = 0; c < MFCC_COUNT; c++) {
      let sum = 0;
      for (let m = 0; m < MEL_FILTERS; m++) {
        sum += melLog[m] * Math.cos((Math.PI * c * (m + 0.5)) / MEL_FILTERS);
      }
      coeffs.push(sum);
    }
    mfccs.push(coeffs);
    const pitch = framePitch(raw, sampleRate);
    if (pitch) pitches.push(Math.log(pitch));
  }

  const voicedRatio = mfccs.length / Math.max(1, starts.length);
  if (mfccs.length < 40 || voicedRatio < 0.15 || pitches.length < mfccs.length * 0.2) {
    throw new Error('not enough clear voice — move closer and speak steadily');
  }
  const mean = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length;
  const std = (arr) => {
    const m = mean(arr);
    return Math.sqrt(mean(arr.map((v) => (v - m) ** 2)));
  };
  const vector = [];
  for (let c = 0; c < MFCC_COUNT; c++) vector.push(mean(mfccs.map((f) => f[c])));
  for (let c = 0; c < MFCC_COUNT; c++) vector.push(std(mfccs.map((f) => f[c])));
  // Drop c0 (overall loudness) from identity: keep shape, not volume.
  vector[0] = 0;
  vector[MFCC_COUNT] = 0;
  const pitchMean = pitches.length ? mean(pitches) : Math.log(140);
  const pitchStd = pitches.length ? std(pitches) : 0.2;
  vector.push((pitchMean - Math.log(140)) * 2, pitchStd);
  // Weight identity over content: c1 is mostly shared spectral tilt
  // (every voice scores ~0.94 against a similar stranger with it raw),
  // higher coefficients carry vocal-tract shape, and pitch must be
  // scaled up or MFCC magnitude drowns it. Calibrated on synthetic
  // voices: same voice ~1.0, similar stranger ~0.71.
  for (let i = 0; i < vector.length; i++) {
    vector[i] *= i === 1 ? 0.15 : i < MFCC_COUNT ? 0.5 + i * 0.25
      : i < MFCC_COUNT * 2 ? 1.5 : 30;
  }
  const norm = Math.sqrt(vector.reduce((a, v) => a + v * v, 0)) || 1;
  return {
    vector: vector.map((v) => v / norm),
    voicedRatio: Math.round(voicedRatio * 100) / 100,
    frames: mfccs.length,
    pitchHz: Math.round(Math.exp(pitchMean)),
  };
}

/** Record `seconds` of mic PCM and fingerprint it. Audio stays local. */
export async function recordVoiceprint(seconds = 4, onTick) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('no microphone in this browser');
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true },
  });
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctx = new AC();
  try {
    await ctx.resume().catch(() => {});
    const source = ctx.createMediaStreamSource(stream);
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    const chunks = [];
    processor.onaudioprocess = (e) => chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
    source.connect(processor);
    processor.connect(ctx.destination);
    for (let left = seconds; left > 0; left--) {
      if (onTick) onTick(left);
      await new Promise((r) => setTimeout(r, 1000));
    }
    processor.disconnect();
    source.disconnect();
    const total = chunks.reduce((a, c) => a + c.length, 0);
    const samples = new Float32Array(total);
    let offset = 0;
    for (const c of chunks) { samples.set(c, offset); offset += c.length; }
    return fingerprint(samples, ctx.sampleRate);
  } finally {
    stream.getTracks().forEach((t) => t.stop());
    await ctx.close().catch(() => {});
  }
}
