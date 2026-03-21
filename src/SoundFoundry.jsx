import { useState, useEffect, useRef, useCallback } from "react";

// ─── WAV ENCODER (24-bit stereo) ───
function encodeWAV(samples, sampleRate = 44100, numChannels = 2) {
  const bitsPerSample = 24, bytesPerSample = 3;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i)); };
  w(0, "RIFF"); view.setUint32(4, 36 + dataSize, true); w(8, "WAVE");
  w(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true); view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true); view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true); w(36, "data"); view.setUint32(40, dataSize, true);
  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    const int = Math.round(s < 0 ? s * 0x800000 : s * 0x7FFFFF);
    view.setUint8(offset, int & 0xFF);
    view.setUint8(offset + 1, (int >> 8) & 0xFF);
    view.setUint8(offset + 2, (int >> 16) & 0xFF);
    offset += 3;
  }
  return new Blob([buffer], { type: "audio/wav" });
}

// ─── DSP UTILITIES ───
const TWO_PI = Math.PI * 2;

function onePoleLP(buffer, cutoffHz, sampleRate) {
  const rc = 1.0 / (cutoffHz * TWO_PI);
  const dt = 1.0 / sampleRate;
  const a = dt / (rc + dt);
  let prev = 0;
  for (let i = 0; i < buffer.length; i++) {
    prev += a * (buffer[i] - prev);
    buffer[i] = prev;
  }
}

function onePoleHP(buffer, cutoffHz, sampleRate) {
  const rc = 1.0 / (cutoffHz * TWO_PI);
  const dt = 1.0 / sampleRate;
  const a = rc / (rc + dt);
  let prevIn = 0, prevOut = 0;
  for (let i = 0; i < buffer.length; i++) {
    const inp = buffer[i];
    prevOut = a * (prevOut + inp - prevIn);
    prevIn = inp;
    buffer[i] = prevOut;
  }
}

function softClipAndNormalize(buffer, targetPeak = 0.89) {
  // Soft clip anything above 0.8
  for (let i = 0; i < buffer.length; i++) {
    if (Math.abs(buffer[i]) > 0.8) {
      buffer[i] = Math.tanh(buffer[i] * 1.25) / Math.tanh(1.25);
    }
  }
  // Normalize to target
  let peak = 0;
  for (let i = 0; i < buffer.length; i++) {
    if (Math.abs(buffer[i]) > peak) peak = Math.abs(buffer[i]);
  }
  if (peak > 0.001) {
    const scale = targetPeak / peak;
    for (let i = 0; i < buffer.length; i++) buffer[i] *= scale;
  }
}

function tanhSaturate(buffer, driveAmount) {
  for (let i = 0; i < buffer.length; i++) {
    buffer[i] = Math.tanh(buffer[i] * driveAmount) / Math.tanh(driveAmount);
  }
}

function toAudioBuffer(buffer, sampleRate, stereo = true) {
  const ctx = new OfflineAudioContext(2, buffer.length, sampleRate);
  const ab = ctx.createBuffer(2, buffer.length, sampleRate);
  ab.getChannelData(0).set(buffer);
  ab.getChannelData(1).set(buffer);
  const src = ctx.createBufferSource();
  src.buffer = ab; src.connect(ctx.destination); src.start(0);
  return ctx.startRendering();
}

function toStereoAudioBuffer(bufL, bufR, sampleRate) {
  const len = bufL.length;
  const ctx = new OfflineAudioContext(2, len, sampleRate);
  const ab = ctx.createBuffer(2, len, sampleRate);
  ab.getChannelData(0).set(bufL);
  ab.getChannelData(1).set(bufR);
  const src = ctx.createBufferSource();
  src.buffer = ab; src.connect(ctx.destination); src.start(0);
  return ctx.startRendering();
}

// Raised cosine fade in (click-free)
function cosAttack(i, attackSamples) {
  if (i >= attackSamples) return 1;
  return (1 - Math.cos(Math.PI * i / attackSamples)) * 0.5;
}

// ─── KICK ───
function renderKick(params, sr = 44100) {
  const { pitch=48, pitchDecay=0.08, pitchStart=280, body=0.7, click=0.4, drive=0.3, decay=0.5, sub=0.5, tone=0.5 } = params;
  const dur = Math.max(0.25, decay * 1.8 + 0.12);
  const N = Math.ceil(sr * dur);
  const buf = new Float32Array(N);
  const atkN = Math.floor(0.002 * sr);
  const pdN = Math.floor(pitchDecay * sr);

  let phase = 0, subPhase = 0, h2Phase = 0;

  for (let i = 0; i < N; i++) {
    const t = i / sr;

    // Pitch: two-stage — fast drop then settle
    let freq;
    if (i < pdN) {
      const p = i / pdN;
      freq = pitch + (pitchStart - pitch) * Math.exp(-p * 6);
    } else {
      freq = pitch * (1 - 0.01 * Math.min(1, (i - pdN) / (sr * decay)));
    }

    // Amp envelope
    const atk = cosAttack(i, atkN);
    const decayEnv = Math.exp(-t / (decay * 0.35));
    const amp = atk * decayEnv;

    // Body sine
    phase += freq / sr;
    const bodySig = Math.sin(phase * TWO_PI) * body * 0.4 * amp;

    // 2nd harmonic (short, adds punch)
    h2Phase += (freq * 2.01) / sr;
    const h2Env = Math.exp(-t / (pitchDecay * 0.6)) * 0.12 * body;
    const h2Sig = Math.sin(h2Phase * TWO_PI) * h2Env * atk;

    // Sub (fades in after 8ms)
    subPhase += (pitch * 0.5) / sr;
    const subFade = Math.min(1, t / 0.008);
    const subEnv = Math.exp(-t / (decay * 0.4));
    const subSig = Math.sin(subPhase * TWO_PI) * sub * 0.25 * subEnv * subFade * atk;

    // Click: pitched transient + noise
    let clickSig = 0;
    if (t < 0.015 && click > 0) {
      const cEnv = Math.exp(-t * 350) * click * 0.2;
      const cFreq = pitchStart * 3 * Math.exp(-t * 250);
      clickSig = Math.sin(t * cFreq * TWO_PI) * cEnv;
      // Noise click
      clickSig += (Math.random() * 2 - 1) * Math.exp(-t * 500) * click * 0.08;
    }

    buf[i] = bodySig + h2Sig + subSig + clickSig;
  }

  if (drive > 0.15) tanhSaturate(buf, 1 + drive * 3);
  onePoleLP(buf, 2000 + tone * 12000, sr);
  onePoleHP(buf, 25, sr);
  softClipAndNormalize(buf);
  return toAudioBuffer(buf, sr);
}

// ─── SNARE ───
function renderSnare(params, sr = 44100) {
  const { pitch=180, snap=0.6, body=0.5, decay=0.25, tone=0.5, drive=0.2, tightness=0.5 } = params;
  const decayTime = 0.04 + decay * 0.4 * (1 - tightness * 0.6);
  const dur = Math.max(0.12, decayTime * 2.5 + 0.08);
  const N = Math.ceil(sr * dur);
  const buf = new Float32Array(N);
  const atkN = Math.floor(0.001 * sr);

  let bodyPhase = 0, h2Phase = 0;

  for (let i = 0; i < N; i++) {
    const t = i / sr;
    const atk = cosAttack(i, atkN);

    // Body: triangle-ish (sine with slight overdrive) with pitch drop
    const bodyFreq = pitch * (1 + 0.8 * Math.exp(-t * 150));
    bodyPhase += bodyFreq / sr;
    const bodyEnv = Math.exp(-t / (decayTime * 0.35)) * body * 0.35;
    let bodySig = Math.sin(bodyPhase * TWO_PI);
    // Slight shaping to get triangle-like warmth
    bodySig = Math.tanh(bodySig * 1.3) / Math.tanh(1.3);
    bodySig *= bodyEnv * atk;

    // Shell harmonic (2.4x fundamental)
    h2Phase += (pitch * 2.4) / sr;
    const h2Env = Math.exp(-t / (decayTime * 0.2)) * body * 0.1;
    const h2Sig = Math.sin(h2Phase * TWO_PI) * h2Env * atk;

    // Noise — the main "snare" sound
    // Low band (body, 800-3000Hz character)
    const noiseLow = (Math.random() * 2 - 1) * snap * 0.2 * Math.exp(-t / (decayTime * 0.5)) * atk;
    // High band (wires, sizzle) — decays slower for tail
    const noiseHigh = (Math.random() * 2 - 1) * snap * 0.35 * Math.exp(-t / (decayTime * 0.7)) * atk;
    // Transient crack (first 3ms)
    const crack = t < 0.004 ? (Math.random() * 2 - 1) * snap * 0.4 * Math.exp(-t * 800) : 0;

    buf[i] = bodySig + h2Sig + noiseLow + noiseHigh + crack;
  }

  if (drive > 0.1) tanhSaturate(buf, 1 + drive * 4);
  // Filter noise: LP for tone, HP to remove body rumble
  onePoleLP(buf, 3000 + tone * 12000, sr);
  onePoleHP(buf, 100, sr);
  // Second HP pass for tighter low cut
  onePoleHP(buf, 80, sr);
  softClipAndNormalize(buf);
  return toAudioBuffer(buf, sr);
}

// ─── HI-HAT ───
function renderHat(params, sr = 44100) {
  const { decay=0.08, tone=0.6, body=0.3, drive=0.1, open=0, stereoWidth=0.3 } = params;
  const isOpen = open > 0.5;
  const dur = Math.max(0.06, isOpen ? 0.2 + decay * 1.8 : 0.04 + decay * 0.35);
  const N = Math.ceil(sr * dur);
  const bufL = new Float32Array(N);
  const bufR = new Float32Array(N);
  const atkN = Math.floor(0.0005 * sr);

  const envTime = isOpen ? decay * 0.5 + 0.03 : decay * 0.1 + 0.008;
  const holdN = Math.floor(0.008 * sr); // 8ms hold

  // FM pairs — ALL high frequency. No carriers below 4kHz.
  const toneScale = 0.7 + tone * 0.6;
  const fmState = [
    { cPhase: 0, mPhase: 0, cF: 4200 * toneScale, mF: 5800 * toneScale, idx: 0.6, amp: body * 0.04 },
    { cPhase: 0, mPhase: 0, cF: 6500 * toneScale, mF: 8900 * toneScale, idx: 0.4, amp: body * 0.03 },
    { cPhase: 0, mPhase: 0, cF: 9200 * toneScale, mF: 12400 * toneScale, idx: 0.25, amp: body * 0.02 },
  ];

  for (let i = 0; i < N; i++) {
    const t = i / sr;
    const atk = cosAttack(i, atkN);

    // Envelope: hold then decay
    let amp;
    if (i < holdN) {
      amp = 1.0;
    } else if (isOpen) {
      amp = Math.exp(-(i - holdN) / (envTime * sr));
    } else {
      amp = Math.exp(-(i - holdN) / (envTime * sr * 0.8));
    }
    amp *= atk;

    // NOISE — this is the hat. Different noise per channel for stereo.
    const nL = (Math.random() * 2 - 1) * 0.55 * amp;
    const nR = (Math.random() * 2 - 1) * 0.55 * amp;

    // Transient tick (first 2ms, high frequency)
    const tick = t < 0.003 ? (Math.random() * 2 - 1) * 0.4 * Math.exp(-t * 1000) : 0;

    // FM metallic shimmer (very subtle, high only)
    let metal = 0;
    for (const fm of fmState) {
      fm.mPhase += fm.mF / sr;
      const modVal = Math.sin(fm.mPhase * TWO_PI) * fm.cF * fm.idx * Math.exp(-t / (envTime * 0.3));
      fm.cPhase += (fm.cF + modVal) / sr;
      metal += Math.sin(fm.cPhase * TWO_PI) * fm.amp * amp;
    }

    bufL[i] = nL + metal + tick;
    bufR[i] = nR + metal * 0.85 + tick;
  }

  // FILTERING — this is what makes it a hat vs percussion
  // Aggressive highpass: hats have NOTHING below 3-5kHz
  const hpFreq = 3000 + tone * 3000; // 3kHz-6kHz HP
  onePoleHP(bufL, hpFreq, sr);
  onePoleHP(bufR, hpFreq, sr);
  onePoleHP(bufL, hpFreq * 0.8, sr); // second pass for steeper cut
  onePoleHP(bufR, hpFreq * 0.8, sr);
  onePoleHP(bufL, hpFreq * 0.6, sr); // third pass — really kill the mids
  onePoleHP(bufR, hpFreq * 0.6, sr);

  // Gentle LP for tone — don't cut too aggressively on top
  onePoleLP(bufL, 10000 + tone * 10000, sr);
  onePoleLP(bufR, 10000 + tone * 10000, sr);

  if (drive > 0.1) { tanhSaturate(bufL, 1 + drive * 5); tanhSaturate(bufR, 1 + drive * 5); }
  softClipAndNormalize(bufL, 0.85);
  softClipAndNormalize(bufR, 0.85);

  return toStereoAudioBuffer(bufL, bufR, sr);
}

// ─── CLAP ───
function renderClap(params, sr = 44100) {
  const { spread=0.5, tone=0.5, body=0.5, decay=0.3, drive=0.2, room=0.3 } = params;
  const dur = Math.max(0.12, decay * 1.0 + 0.08 + room * 0.12);
  const N = Math.ceil(sr * dur);
  const buf = new Float32Array(N);

  const numHands = 3 + Math.floor(spread * 3);
  const maxSpread = 0.003 + spread * 0.01; // tighter spread: 3-13ms

  // ── STAGGERED NOISE BURSTS — louder, fuller initial hit ──
  for (let h = 0; h < numHands; h++) {
    const startSample = Math.floor((h * maxSpread / numHands * (0.8 + Math.random() * 0.4)) * sr);
    const burstLen = Math.floor((0.003 + Math.random() * 0.002) * sr);
    const burstAmp = (0.6 + Math.random() * 0.4) * body * 0.5; // louder bursts
    for (let j = 0; j < burstLen && (startSample + j) < N; j++) {
      const env = Math.exp(-j / (burstLen * 0.2));
      buf[startSample + j] += (Math.random() * 2 - 1) * burstAmp * env;
    }
  }

  // ── TONAL BODY — stronger, gives the initial "thwack" ──
  const bodyFreq = 900 + tone * 600;
  let bodyPhase = 0;
  for (let i = 0; i < N; i++) {
    const t = i / sr;
    if (t > 0.03) break; // first 30ms only
    bodyPhase += bodyFreq / sr;
    const bodyEnv = Math.exp(-t * 160) * body * 0.18; // stronger than before
    buf[i] += Math.sin(bodyPhase * TWO_PI) * bodyEnv;
  }

  // ── NOISE TAIL — shorter, tighter decay ──
  const tailStart = Math.floor((maxSpread + 0.002) * sr);
  for (let i = tailStart; i < N; i++) {
    const t = (i - tailStart) / sr;
    const tailEnv = Math.exp(-t / (decay * 0.15)) * body * 0.12; // faster decay
    buf[i] += (Math.random() * 2 - 1) * tailEnv;
  }

  // ── EARLY REFLECTIONS — reverb on the initial hit, not the tail ──
  // Short, tight reflections that add fullness to the attack
  const earlyTaps = [
    { delay: 0.006, amp: 0.2 },   // 6ms - very close wall
    { delay: 0.011, amp: 0.15 },  // 11ms
    { delay: 0.018, amp: 0.1 },   // 18ms
    { delay: 0.027, amp: 0.06 },  // 27ms - dying out
  ];
  for (const tap of earlyTaps) {
    const d = Math.floor(tap.delay * sr);
    const amt = tap.amp * (0.3 + room * 0.7); // room scales the reflections
    for (let i = d; i < N; i++) {
      // Only reflect the first 20ms of audio (the hit, not the tail)
      if ((i - d) < Math.floor(0.02 * sr)) {
        buf[i] += buf[i - d] * amt;
      }
    }
  }

  // Late room tail (optional, based on room parameter)
  if (room > 0.15) {
    const lateTaps = [
      { delay: 0.035, amp: room * 0.08 },
      { delay: 0.052, amp: room * 0.05 },
    ];
    for (const tap of lateTaps) {
      const d = Math.floor(tap.delay * sr);
      for (let i = d; i < N; i++) {
        buf[i] += buf[i - d] * tap.amp;
      }
    }
  }

  if (drive > 0.1) tanhSaturate(buf, 1 + drive * 3);

  // TIGHTER BANDPASS — more closed
  onePoleHP(buf, 650, sr);
  onePoleHP(buf, 550, sr);
  onePoleHP(buf, 480, sr);
  // Lower LP cutoff = more closed
  const lpFreq = 1500 + tone * 1500; // was 1800+2000, now tighter
  onePoleLP(buf, lpFreq, sr);
  onePoleLP(buf, lpFreq, sr); // double at same freq for steeper rolloff
  onePoleLP(buf, lpFreq * 1.1, sr); // triple LP

  softClipAndNormalize(buf);
  return toAudioBuffer(buf, sr);
}

// ─── TOM ───
function renderTom(params, sr = 44100) {
  const { pitch=100, pitchDecay=0.06, body=0.7, attack=0.5, decay=0.4, drive=0.2, tone=0.5 } = params;
  const dur = Math.max(0.15, decay * 1.5 + 0.1);
  const N = Math.ceil(sr * dur);
  const buf = new Float32Array(N);
  const atkN = Math.floor(0.004 * sr); // slower attack (4ms vs 2ms)
  const pdN = Math.floor(pitchDecay * sr);

  let phase = 0, h2Phase = 0;

  for (let i = 0; i < N; i++) {
    const t = i / sr;
    const atk = cosAttack(i, atkN);

    // Pitch envelope — gentler sweep (pitch * 0.8 above, not 1.5x)
    let freq;
    if (i < pdN) {
      freq = pitch + (pitch * 0.8) * Math.exp(-(i / pdN) * 4);
    } else {
      freq = pitch;
    }

    // Longer body sustain (0.45 time constant vs 0.35)
    const decayEnv = Math.exp(-t / (decay * 0.45));
    const amp = atk * decayEnv;

    // Body — main sound
    phase += freq / sr;
    const bodySig = Math.sin(phase * TWO_PI) * body * 0.45 * amp;

    // Shell harmonic — quieter
    h2Phase += (freq * 2.02) / sr;
    const h2Sig = Math.sin(h2Phase * TWO_PI) * body * 0.06 * Math.exp(-t / (pitchDecay * 0.8)) * atk;

    // Attack transient — much softer
    let atkSig = 0;
    if (t < 0.008) {
      // Less noise, softer decay
      atkSig = (Math.random() * 2 - 1) * attack * 0.04 * Math.exp(-t * 400);
      // Softer pitched click
      atkSig += Math.sin(t * pitch * 3 * TWO_PI) * attack * 0.03 * Math.exp(-t * 500);
    }

    buf[i] = bodySig + h2Sig + atkSig;
  }

  if (drive > 0.1) tanhSaturate(buf, 1 + drive * 3);
  onePoleLP(buf, 2000 + tone * 10000, sr);
  onePoleHP(buf, 30, sr);
  softClipAndNormalize(buf);
  return toAudioBuffer(buf, sr);
}

// ─── PERC ───
function renderPerc(params, sr = 44100) {
  const { pitch=800, body=0.5, snap=0.6, decay=0.08, tone=0.6, drive=0.15, wood=0.5, room=0 } = params;
  const dur = Math.max(0.04, decay * 0.8 + 0.04 + room * 0.2);
  const N = Math.ceil(sr * dur);
  const buf = new Float32Array(N);
  const atkN = Math.floor(0.0005 * sr);

  let phase = 0, resPhase = 0;

  for (let i = 0; i < N; i++) {
    const t = i / sr;
    const atk = cosAttack(i, atkN);

    // Pitched body (wood character)
    const bodyFreq = pitch * (1 + 0.3 * Math.exp(-t * 400));
    phase += bodyFreq / sr;
    const bodyEnv = Math.exp(-t / (decay * 0.35)) * body * 0.35 * wood;
    const bodySig = Math.sin(phase * TWO_PI) * bodyEnv * atk;

    // Resonance partial
    resPhase += (pitch * 2.6) / sr;
    const resSig = Math.sin(resPhase * TWO_PI) * body * 0.15 * wood * Math.exp(-t / (decay * 0.2)) * atk;

    // Noise (snap/shaker character)
    const noiseEnv = Math.exp(-t / (decay * 0.5)) * snap * 0.35 * (1.2 - wood * 0.4);
    const noiseSig = (Math.random() * 2 - 1) * noiseEnv * atk;

    // Transient click
    let clickSig = 0;
    if (t < 0.005) {
      clickSig = Math.sin(t * pitch * 4 * TWO_PI) * snap * 0.2 * Math.exp(-t * 600);
    }

    buf[i] = bodySig + resSig + noiseSig + clickSig;
  }

  // Room reverb — multiple delay taps with feedback and filtering
  if (room > 0.02) {
    const taps = [
      { delay: 0.012, amp: room * 0.25 },
      { delay: 0.023, amp: room * 0.2 },
      { delay: 0.037, amp: room * 0.15 },
      { delay: 0.051, amp: room * 0.1 },
      { delay: 0.068, amp: room * 0.07 },
    ];
    // Apply each tap with feedback
    for (const tap of taps) {
      const delaySamples = Math.floor(tap.delay * sr);
      for (let i = delaySamples; i < N; i++) {
        buf[i] += buf[i - delaySamples] * tap.amp;
      }
    }
  }

  if (drive > 0.1) tanhSaturate(buf, 1 + drive * 4);
  onePoleLP(buf, 3000 + tone * 14000, sr);
  // KEY: highpass scales with wood parameter
  // Low wood (shaker) = aggressive HP at 4-8kHz, kills all mids
  // High wood (clave/block) = gentle HP at 120-300Hz
  const hpFreq = 120 + (1 - wood) * (4000 + tone * 4000);
  onePoleHP(buf, hpFreq, sr);
  onePoleHP(buf, hpFreq * 0.8, sr); // second pass for steeper cut
  if (wood < 0.2) {
    // Triple HP for shaker — really kill everything below 5kHz+
    onePoleHP(buf, hpFreq * 0.6, sr);
  }
  softClipAndNormalize(buf);
  return toAudioBuffer(buf, sr);
}

// ─── 808 ───
function render808(params, sr = 44100) {
  const { pitch=36, pitchDecay=0.12, pitchStart=160, body=0.9, click=0.2, drive=0.4, decay=1.2, sub=0.8, tone=0.2, sustain=0.6 } = params;
  const dur = Math.max(0.5, decay * 2.5 + 0.2);
  const N = Math.ceil(sr * dur);
  const buf = new Float32Array(N);
  const pdN = Math.floor(pitchDecay * sr);
  const holdN = Math.floor(Math.max(0.05, sustain * decay) * sr);
  const releaseSamples = decay * 0.55 * sr;
  const atkN = Math.floor(0.003 * sr);

  let phase = 0, subPhase = 0;

  for (let i = 0; i < N; i++) {
    const t = i / sr;

    // Pitch envelope
    let freq = i < pdN ? pitch + (pitchStart - pitch) * Math.exp(-(i / pdN) * 5) : pitch;

    // Amplitude: cosine attack → hold → exponential release
    let amp;
    if (i < atkN) {
      amp = (1 - Math.cos(Math.PI * i / atkN)) * 0.5;
    } else if (i < holdN) {
      amp = 1.0 - ((i - atkN) / Math.max(1, holdN - atkN)) * 0.08;
    } else {
      amp = Math.exp(-((i - holdN) / Math.max(1, releaseSamples)) * 4.5);
      if (amp < 0.0001) amp = 0;
    }

    // Body
    phase += freq / sr;
    if (phase > 1) phase -= 1;
    const bodySig = Math.sin(phase * TWO_PI) * body * 0.4 * amp;

    // Sub
    subPhase += (pitch * 0.5) / sr;
    if (subPhase > 1) subPhase -= 1;
    const subFade = Math.min(1, t / 0.015);
    const subSig = Math.sin(subPhase * TWO_PI) * sub * 0.22 * amp * subFade;

    // Click
    let clickSig = 0;
    if (t < 0.012 && click > 0) {
      clickSig = Math.sin(t * pitchStart * 2 * Math.exp(-t * 300) * TWO_PI) * Math.exp(-t * 400) * click * 0.15;
    }

    buf[i] = bodySig + subSig + clickSig;
  }

  if (drive > 0.3) tanhSaturate(buf, 1 + (drive - 0.3) * 4);
  onePoleLP(buf, 200 + tone * 6000, sr);
  softClipAndNormalize(buf);
  return toAudioBuffer(buf, sr);
}

// ─── STYLE PRESETS ───
const STYLES = {
  kick: {
    "808 Sub": { pitch: 38, pitchDecay: 0.12, pitchStart: 200, body: 0.9, click: 0.15, drive: 0.3, decay: 0.8, sub: 0.8, tone: 0.2 },
    "Boom Bap": { pitch: 55, pitchDecay: 0.06, pitchStart: 300, body: 0.7, click: 0.5, drive: 0.4, decay: 0.35, sub: 0.4, tone: 0.5 },
    "House": { pitch: 48, pitchDecay: 0.04, pitchStart: 250, body: 0.6, click: 0.6, drive: 0.2, decay: 0.3, sub: 0.3, tone: 0.6 },
    "Trap": { pitch: 32, pitchDecay: 0.15, pitchStart: 180, body: 0.95, click: 0.2, drive: 0.5, decay: 1.0, sub: 0.9, tone: 0.15 },
    "Acoustic": { pitch: 65, pitchDecay: 0.03, pitchStart: 350, body: 0.5, click: 0.7, drive: 0.15, decay: 0.25, sub: 0.2, tone: 0.7 },
    "Distorted": { pitch: 42, pitchDecay: 0.08, pitchStart: 260, body: 0.8, click: 0.4, drive: 0.85, decay: 0.4, sub: 0.6, tone: 0.4 },
  },
  snare: {
    "Tight Trap": { pitch: 200, snap: 0.7, body: 0.3, decay: 0.15, tone: 0.6, drive: 0.3, tightness: 0.8 },
    "Fat Boom Bap": { pitch: 160, snap: 0.5, body: 0.7, decay: 0.35, tone: 0.4, drive: 0.4, tightness: 0.3 },
    "Crack": { pitch: 250, snap: 0.9, body: 0.2, decay: 0.1, tone: 0.8, drive: 0.2, tightness: 0.9 },
    "Lo-Fi": { pitch: 140, snap: 0.4, body: 0.6, decay: 0.3, tone: 0.25, drive: 0.6, tightness: 0.4 },
    "Acoustic": { pitch: 180, snap: 0.6, body: 0.5, decay: 0.25, tone: 0.5, drive: 0.1, tightness: 0.5 },
    "Rim Shot": { pitch: 300, snap: 0.3, body: 0.15, decay: 0.06, tone: 0.9, drive: 0.15, tightness: 0.95 },
  },
  hat: {
    "Crispy Closed": { decay: 0.08, tone: 0.75, body: 0.35, drive: 0.25, open: 0, stereoWidth: 0.2 },
    "Dark Closed": { decay: 0.1, tone: 0.25, body: 0.5, drive: 0.3, open: 0, stereoWidth: 0.15 },
    "Sizzle Open": { decay: 0.5, tone: 0.65, body: 0.3, drive: 0.15, open: 1, stereoWidth: 0.4 },
    "Tight": { decay: 0.04, tone: 0.8, body: 0.2, drive: 0.2, open: 0, stereoWidth: 0.1 },
    "Lo-Fi": { decay: 0.12, tone: 0.3, body: 0.55, drive: 0.5, open: 0, stereoWidth: 0.25 },
    "Washy Open": { decay: 0.7, tone: 0.5, body: 0.4, drive: 0.2, open: 1, stereoWidth: 0.5 },
  },
  clap: {
    "Tight Trap": { spread: 0.3, tone: 0.6, body: 0.6, decay: 0.18, drive: 0.3, room: 0.3 },
    "Big Room": { spread: 0.7, tone: 0.5, body: 0.65, decay: 0.4, drive: 0.2, room: 0.65 },
    "Crispy": { spread: 0.2, tone: 0.8, body: 0.4, decay: 0.1, drive: 0.15, room: 0.2 },
    "Lo-Fi": { spread: 0.6, tone: 0.3, body: 0.7, decay: 0.25, drive: 0.5, room: 0.35 },
    "808 Clap": { spread: 0.15, tone: 0.55, body: 0.5, decay: 0.2, drive: 0.35, room: 0.25 },
    "Wide Stack": { spread: 0.9, tone: 0.45, body: 0.6, decay: 0.3, drive: 0.25, room: 0.5 },
  },
  tom: {
    "High Tom": { pitch: 180, pitchDecay: 0.04, body: 0.7, attack: 0.3, decay: 0.25, drive: 0.15, tone: 0.6 },
    "Mid Tom": { pitch: 120, pitchDecay: 0.05, body: 0.75, attack: 0.25, decay: 0.35, drive: 0.15, tone: 0.5 },
    "Floor Tom": { pitch: 75, pitchDecay: 0.07, body: 0.85, attack: 0.2, decay: 0.5, drive: 0.2, tone: 0.35 },
    "808 Tom": { pitch: 90, pitchDecay: 0.1, body: 0.9, attack: 0.15, decay: 0.6, drive: 0.3, tone: 0.2 },
    "Tight": { pitch: 150, pitchDecay: 0.03, body: 0.55, attack: 0.35, decay: 0.15, drive: 0.1, tone: 0.65 },
    "Boom": { pitch: 60, pitchDecay: 0.12, body: 0.95, attack: 0.1, decay: 0.7, drive: 0.35, tone: 0.2 },
  },
  perc: {
    "Rim Shot": { pitch: 900, body: 0.4, snap: 0.8, decay: 0.05, tone: 0.7, drive: 0.2, wood: 0.7, room: 0.1 },
    "Clave": { pitch: 2500, body: 0.6, snap: 0.3, decay: 0.04, tone: 0.8, drive: 0.1, wood: 0.95, room: 0.15 },
    "Wood Block": { pitch: 700, body: 0.7, snap: 0.4, decay: 0.06, tone: 0.5, drive: 0.15, wood: 0.85, room: 0.1 },
    "Shaker": { pitch: 6000, body: 0.05, snap: 0.85, decay: 0.12, tone: 0.9, drive: 0.1, wood: 0.02, room: 0.4 },
    "Cowbell": { pitch: 560, body: 0.8, snap: 0.5, decay: 0.15, tone: 0.4, drive: 0.3, wood: 0.6, room: 0.2 },
    "Click": { pitch: 3000, body: 0.15, snap: 0.9, decay: 0.02, tone: 0.9, drive: 0.15, wood: 0.3, room: 0 },
  },
  eight08: {
    "Classic Sub": { pitch: 34, pitchDecay: 0.08, pitchStart: 220, body: 0.85, click: 0.35, drive: 0.1, decay: 1.0, sub: 0.7, tone: 0.15, sustain: 0.55 },
    "Short Punch": { pitch: 44, pitchDecay: 0.03, pitchStart: 260, body: 0.65, click: 0.55, drive: 0.1, decay: 0.35, sub: 0.4, tone: 0.35, sustain: 0.15 },
    "Long Boom": { pitch: 30, pitchDecay: 0.18, pitchStart: 140, body: 0.95, click: 0.1, drive: 0.2, decay: 2.0, sub: 0.9, tone: 0.1, sustain: 0.7 },
    "Distorted": { pitch: 38, pitchDecay: 0.1, pitchStart: 180, body: 0.85, click: 0.25, drive: 0.75, decay: 0.8, sub: 0.7, tone: 0.35, sustain: 0.5 },
    "Tight 808": { pitch: 45, pitchDecay: 0.04, pitchStart: 220, body: 0.6, click: 0.5, drive: 0.1, decay: 0.4, sub: 0.5, tone: 0.4, sustain: 0.2 },
    "Spinz Type": { pitch: 28, pitchDecay: 0.22, pitchStart: 150, body: 0.95, click: 0.2, drive: 0.35, decay: 2.8, sub: 0.95, tone: 0.08, sustain: 0.8 },
  },
};

// ─── BOTS ───
const BOTS = {
  "Dusty Crates": { desc: "Boom bap soul. Vinyl warmth, MPC chops.", color: "#c49a4d",
    traits: { darkness:.6, tightness:.4, grit:.5, warmth:.8, weight:.5, brightness:.3, space:.3 }},
  "Trap Cathedral": { desc: "Atlanta heat. Hard 808s, crispy hats.", color: "#e85d6a",
    traits: { darkness:.5, tightness:.8, grit:.35, warmth:.3, weight:.9, brightness:.6, space:.2 }},
  "Neon Bounce": { desc: "Funk-forward. Punchy, clean pocket.", color: "#d4a053",
    traits: { darkness:.2, tightness:.6, grit:.15, warmth:.5, weight:.4, brightness:.7, space:.3 }},
  "Midnight Club": { desc: "Deep house pulse. Dark grooves.", color: "#7aacdb",
    traits: { darkness:.7, tightness:.5, grit:.2, warmth:.6, weight:.5, brightness:.4, space:.5 }},
  "Industrial Vault": { desc: "Crushed textures. Distorted, heavy.", color: "#888",
    traits: { darkness:.9, tightness:.7, grit:.85, warmth:.2, weight:.7, brightness:.3, space:.4 }},
  "Sun-Drenched": { desc: "West coast glow. Laid back, smooth.", color: "#e8a56a",
    traits: { darkness:.2, tightness:.3, grit:.1, warmth:.9, weight:.6, brightness:.5, space:.4 }},
  "Pixel Grid": { desc: "Electronic precision. Tight, synthetic.", color: "#8dc78d",
    traits: { darkness:.4, tightness:.9, grit:.1, warmth:.2, weight:.3, brightness:.8, space:.15 }},
  "Smoke Room": { desc: "Lo-fi R&B. Hazy, warm, chopped soul.", color: "#c97ab8",
    traits: { darkness:.65, tightness:.3, grit:.45, warmth:.85, weight:.45, brightness:.25, space:.5 }},
};

function lerp(a,b,t){return a+(b-a)*t}
function vary(v,a){return Math.max(0.01,v+(Math.random()-.5)*a*2)}

function botGenerateKit(botName) {
  const t = BOTS[botName]?.traits; if(!t) return null;
  return {
    kick: { pitch:vary(lerp(60,32,t.weight),8), pitchDecay:vary(lerp(.04,.14,t.weight),.02), pitchStart:vary(lerp(280,170,t.darkness),30), body:vary(lerp(.5,.95,t.weight),.08), click:vary(lerp(.2,.65,t.brightness),.1), drive:vary(lerp(.1,.6,t.grit),.08), decay:vary(lerp(.2,.8,1-t.tightness),.08), sub:vary(lerp(.2,.85,t.weight),.1), tone:vary(lerp(.2,.7,t.brightness),.1) },
    snare: { pitch:vary(lerp(140,240,t.brightness),20), snap:vary(lerp(.3,.8,t.brightness),.1), body:vary(lerp(.2,.7,t.warmth),.1), decay:vary(lerp(.08,.35,1-t.tightness),.04), tone:vary(lerp(.25,.75,t.brightness),.1), drive:vary(lerp(.1,.55,t.grit),.08), tightness:vary(lerp(.3,.9,t.tightness),.1) },
    hat: { decay:vary(lerp(.04,.12,1-t.tightness),.02), tone:vary(lerp(.3,.85,t.brightness),.1), body:vary(lerp(.15,.5,t.warmth),.08), drive:vary(lerp(.05,.4,t.grit),.06), open:0, stereoWidth:vary(lerp(.1,.35,t.space),.05) },
    clap: { spread:vary(lerp(.15,.7,1-t.tightness),.1), tone:vary(lerp(.3,.7,t.brightness),.1), body:vary(lerp(.3,.7,t.warmth),.1), decay:vary(lerp(.1,.4,1-t.tightness),.05), drive:vary(lerp(.1,.45,t.grit),.08), room:vary(lerp(.05,.5,t.space),.08) },
    tom: { pitch:vary(lerp(80,150,t.brightness),15), pitchDecay:vary(lerp(.03,.1,1-t.tightness),.015), body:vary(lerp(.4,.85,t.warmth),.1), attack:vary(lerp(.25,.6,t.brightness),.1), decay:vary(lerp(.15,.5,1-t.tightness),.06), drive:vary(lerp(.1,.4,t.grit),.06), tone:vary(lerp(.3,.7,t.brightness),.1) },
    perc: { pitch:vary(lerp(500,2000,t.brightness),200), body:vary(lerp(.2,.6,t.warmth),.1), snap:vary(lerp(.3,.8,t.brightness),.1), decay:vary(lerp(.03,.12,1-t.tightness),.02), tone:vary(lerp(.3,.8,t.brightness),.1), drive:vary(lerp(.05,.35,t.grit),.06), wood:vary(lerp(.3,.8,t.warmth),.15), room:vary(lerp(.05,.4,t.space),.08) },
    eight08: { pitch:vary(lerp(42,30,t.weight),3), pitchDecay:vary(lerp(.06,.2,t.weight),.02), pitchStart:vary(lerp(180,130,t.darkness),15), body:vary(lerp(.6,.95,t.weight),.06), click:vary(lerp(.1,.4,t.brightness),.06), drive:vary(lerp(.05,.5,t.grit),.06), decay:vary(lerp(.5,2,t.weight),.15), sub:vary(lerp(.4,.95,t.weight),.08), tone:vary(lerp(.1,.35,t.brightness),.06), sustain:vary(lerp(.3,.7,t.weight),.08) },
  };
}

// ─── RANDOMIZE ───
function randomizeFromStyle(type, styleName) {
  const base = STYLES[type]?.[styleName]; if(!base) return base;
  const r = {...base};
  for (const k of Object.keys(r)) { if(k==="open") continue; const v=r[k]; r[k]=Math.max(.01,v+(Math.random()-.5)*v*.7); }
  return r;
}

// ─── WAVEFORM ───
function Waveform({audioBuffer,color="#d4a053",height=64}){
  const ref=useRef(null);
  useEffect(()=>{
    if(!audioBuffer||!ref.current) return;
    const c=ref.current,ctx=c.getContext("2d"),dpr=window.devicePixelRatio||1;
    const rect=c.getBoundingClientRect(); c.width=rect.width*dpr; c.height=rect.height*dpr; ctx.setTransform(dpr,0,0,dpr,0,0);
    const w=rect.width,h=rect.height; ctx.clearRect(0,0,w,h);
    const data=audioBuffer.getChannelData(0), step=Math.ceil(data.length/w);
    ctx.fillStyle="rgba(255,255,255,.015)"; ctx.fillRect(0,0,w,h);
    ctx.strokeStyle="rgba(255,255,255,.04)"; ctx.lineWidth=.5; ctx.beginPath(); ctx.moveTo(0,h/2); ctx.lineTo(w,h/2); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0,h/2);
    for(let i=0;i<w;i++){let mx=-1;for(let j=0;j<step;j++){const v=data[i*step+j]||0;if(v>mx)mx=v;}ctx.lineTo(i,(1-mx)*h/2);}
    for(let i=w-1;i>=0;i--){let mn=1;for(let j=0;j<step;j++){const v=data[i*step+j]||0;if(v<mn)mn=v;}ctx.lineTo(i,(1-mn)*h/2);}
    ctx.closePath();
    const gr=ctx.createLinearGradient(0,0,0,h); gr.addColorStop(0,color+"40"); gr.addColorStop(.5,color+"88"); gr.addColorStop(1,color+"40");
    ctx.fillStyle=gr; ctx.fill();
    ctx.beginPath();
    for(let i=0;i<w;i++){let mx=-1;for(let j=0;j<step;j++){const v=data[i*step+j]||0;if(v>mx)mx=v;}i===0?ctx.moveTo(i,(1-mx)*h/2):ctx.lineTo(i,(1-mx)*h/2);}
    ctx.strokeStyle=color+"cc"; ctx.lineWidth=1; ctx.stroke();
  },[audioBuffer,color]);
  return <canvas ref={ref} style={{width:"100%",height,display:"block",borderRadius:4}}/>;
}

// ─── KNOB ───
function Knob({label,value,min=0,max=1,onChange,color="#d4a053",size=42}){
  const dr=useRef(false),sy=useRef(0),sv=useRef(0);
  const pct=(value-min)/(max-min),angle=pct*270-135;
  const start=cy=>{dr.current=true;sy.current=cy;sv.current=value;
    const mv=cy=>{if(!dr.current)return;onChange(Math.max(min,Math.min(max,sv.current+(sy.current-cy)*.006*(max-min))))};
    const mm=e=>mv(e.clientY),tm=e=>mv(e.touches[0].clientY);
    const end=()=>{dr.current=false;window.removeEventListener("mousemove",mm);window.removeEventListener("mouseup",end);window.removeEventListener("touchmove",tm);window.removeEventListener("touchend",end)};
    window.addEventListener("mousemove",mm);window.addEventListener("mouseup",end);window.addEventListener("touchmove",tm,{passive:false});window.addEventListener("touchend",end);};
  return(<div style={{display:"flex",flexDirection:"column",alignItems:"center",gap:3,userSelect:"none"}}>
    <div onMouseDown={e=>{e.preventDefault();start(e.clientY)}} onTouchStart={e=>{e.preventDefault();start(e.touches[0].clientY)}}
      style={{width:size,height:size,borderRadius:"50%",background:"radial-gradient(circle at 40% 35%,#2a2535,#161222)",border:"1.5px solid rgba(255,255,255,.06)",boxShadow:"0 2px 8px rgba(0,0,0,.4),inset 0 1px 0 rgba(255,255,255,.04)",cursor:"ns-resize",position:"relative"}}>
      <svg width={size} height={size} style={{position:"absolute",top:0,left:0}}>
        <circle cx={size/2} cy={size/2} r={size/2-3} fill="none" stroke="rgba(255,255,255,.05)" strokeWidth="2" strokeDasharray={`${((size/2-3)*2*Math.PI*270)/360} 999`} transform={`rotate(-225,${size/2},${size/2})`} strokeLinecap="round"/>
        <circle cx={size/2} cy={size/2} r={size/2-3} fill="none" stroke={color} strokeWidth="2" strokeDasharray={`${((size/2-3)*2*Math.PI*270*pct)/360} 999`} transform={`rotate(-225,${size/2},${size/2})`} strokeLinecap="round" style={{filter:`drop-shadow(0 0 3px ${color}44)`}}/>
      </svg>
      <div style={{position:"absolute",width:2,height:size/2-8,bottom:"50%",left:"50%",transformOrigin:"bottom center",transform:`translateX(-50%) rotate(${angle}deg)`}}>
        <div style={{width:2,height:6,borderRadius:1,background:color,boxShadow:`0 0 4px ${color}66`}}/></div>
    </div>
    <span style={{fontSize:6.5,fontFamily:"'DM Sans',sans-serif",letterSpacing:1.2,textTransform:"uppercase",color:"rgba(255,255,255,.3)",fontWeight:500}}>{label}</span>
  </div>);
}

// ─── SOUND CHANNEL ───
function SoundChannel({type,label,color,renderFn,styles,defaultStyle,botParams,onBufferChange}){
  const [params,setParams]=useState(styles[defaultStyle]);
  const [style,setStyle]=useState(defaultStyle);
  const [buffer,setBuffer]=useState(null);
  const [rendering,setRendering]=useState(false);
  const [playing,setPlaying]=useState(false);
  const ctxRef=useRef(null),srcRef=useRef(null),paramsRef=useRef(styles[defaultStyle]),lastStyleRef=useRef(defaultStyle),renderTimer=useRef(null),botAppliedRef=useRef(null);

  useEffect(()=>{paramsRef.current=params},[params]);
  useEffect(()=>{if(style)lastStyleRef.current=style},[style]);
  useEffect(()=>{if(buffer&&onBufferChange)onBufferChange(type,buffer)},[buffer,type,onBufferChange]);

  const PDEFS={
    kick:[["pitch",20,120],["pitchStart",100,500],["pitchDecay",.01,.3],["body",0,1],["click",0,1],["sub",0,1],["drive",0,1],["decay",.1,1.5],["tone",0,1]],
    snare:[["pitch",80,400],["snap",0,1],["body",0,1],["decay",.05,.6],["tone",0,1],["drive",0,1],["tightness",0,1]],
    hat:[["decay",.02,1],["tone",0,1],["body",0,1],["drive",0,1],["open",0,1],["stereoWidth",0,.6]],
    clap:[["spread",.1,1],["tone",0,1],["body",0,1],["decay",.05,.6],["drive",0,1],["room",0,.8]],
    tom:[["pitch",40,250],["pitchDecay",.02,.15],["body",0,1],["attack",0,1],["decay",.1,1],["drive",0,1],["tone",0,1]],
    perc:[["pitch",200,5000],["body",0,1],["snap",0,1],["decay",.01,.3],["tone",0,1],["drive",0,1],["wood",0,1],["room",0,.8]],
    eight08:[["pitch",20,60],["pitchStart",80,300],["pitchDecay",.02,.3],["body",0,1],["click",0,1],["sub",0,1],["drive",0,1],["decay",.3,3],["sustain",0,1],["tone",0,1]],
  };
  const paramDefs=PDEFS[type]||PDEFS.hat;

  const generate=useCallback(async(p)=>{setRendering(true);try{const buf=await renderFn(p||paramsRef.current);setBuffer(buf)}catch(e){console.error(e)}setRendering(false)},[renderFn]);

  const play=useCallback(()=>{
    if(!buffer)return;
    if(!ctxRef.current)ctxRef.current=new(window.AudioContext||window.webkitAudioContext)();
    if(srcRef.current){try{srcRef.current.stop()}catch(e){}srcRef.current=null}
    const src=ctxRef.current.createBufferSource();src.buffer=buffer;src.connect(ctxRef.current.destination);src.start();
    srcRef.current=src;setPlaying(true);src.onended=()=>{setPlaying(false);srcRef.current=null};
  },[buffer]);

  const exportWAV=useCallback(()=>{
    if(!buffer)return;
    const il=new Float32Array(buffer.length*2);const L=buffer.getChannelData(0),R=buffer.numberOfChannels>1?buffer.getChannelData(1):L;
    for(let i=0;i<buffer.length;i++){il[i*2]=L[i];il[i*2+1]=R[i]}
    const blob=encodeWAV(il,buffer.sampleRate,2);const url=URL.createObjectURL(blob);const a=document.createElement("a");
    const sn=lastStyleRef.current||defaultStyle;a.href=url;a.download=`sohmna_${type}_${sn.replace(/\s/g,"_").toLowerCase()}.wav`;a.click();URL.revokeObjectURL(url);
  },[buffer,type,defaultStyle]);

  const loadStyle=useCallback(n=>{const p=styles[n];setStyle(n);setParams({...p});paramsRef.current={...p};lastStyleRef.current=n;generate(p)},[styles,generate]);
  const randomize=useCallback(()=>{const sn=lastStyleRef.current||defaultStyle;const p=randomizeFromStyle(type,sn);if(p){setParams(p);paramsRef.current=p;generate(p)}},[type,defaultStyle,generate]);

  useEffect(()=>{if(botParams&&botParams!==botAppliedRef.current){botAppliedRef.current=botParams;setParams(botParams);paramsRef.current=botParams;setStyle(null);generate(botParams)}},[botParams,generate]);
  useEffect(()=>{generate()},[]);

  return(
    <div style={{background:"rgba(255,255,255,.015)",borderRadius:8,border:"1px solid rgba(255,255,255,.04)",overflow:"hidden"}}>
      <div style={{padding:"10px 14px 8px",display:"flex",justifyContent:"space-between",alignItems:"center",borderBottom:"1px solid rgba(255,255,255,.03)"}}>
        <div style={{display:"flex",alignItems:"center",gap:8}}>
          <div style={{width:8,height:8,borderRadius:2,background:color,boxShadow:`0 0 8px ${color}44`}}/>
          <span style={{fontSize:11,fontWeight:500,color:"rgba(255,255,255,.7)",letterSpacing:.5}}>{label}</span>
        </div>
        <div style={{display:"flex",gap:4}}>
          <button onClick={play} disabled={!buffer} style={{background:playing?"rgba(255,255,255,.08)":"rgba(255,255,255,.03)",border:"1px solid rgba(255,255,255,.06)",borderRadius:3,padding:"3px 10px",color:"rgba(255,255,255,.5)",fontSize:8,letterSpacing:1,textTransform:"uppercase",cursor:buffer?"pointer":"default",fontFamily:"'DM Sans',sans-serif"}}>{playing?"▸▸":"▸"} Play</button>
          <button onClick={randomize} style={{background:"rgba(255,255,255,.03)",border:"1px solid rgba(255,255,255,.06)",borderRadius:3,padding:"3px 10px",color:"rgba(255,255,255,.4)",fontSize:8,letterSpacing:1,textTransform:"uppercase",cursor:"pointer",fontFamily:"'DM Sans',sans-serif"}}>↻ Rand</button>
          <button onClick={exportWAV} disabled={!buffer} style={{background:"rgba(212,160,83,.08)",border:"1px solid rgba(212,160,83,.2)",borderRadius:3,padding:"3px 10px",color:"#d4a053",fontSize:8,letterSpacing:1,textTransform:"uppercase",cursor:buffer?"pointer":"default",fontFamily:"'DM Sans',sans-serif"}}>↓ WAV</button>
        </div>
      </div>
      <div style={{padding:"8px 14px",display:"flex",gap:4,flexWrap:"wrap",borderBottom:"1px solid rgba(255,255,255,.02)"}}>
        {Object.keys(styles).map(n=>(
          <button key={n} onClick={()=>loadStyle(n)} style={{background:style===n?`${color}18`:"rgba(255,255,255,.02)",border:style===n?`1px solid ${color}40`:"1px solid rgba(255,255,255,.04)",borderRadius:3,padding:"3px 8px",color:style===n?color:"rgba(255,255,255,.25)",fontFamily:"'DM Sans',sans-serif",fontSize:8,letterSpacing:.5,cursor:"pointer",transition:"all .2s"}}>{n}</button>
        ))}
      </div>
      <div style={{padding:"8px 14px"}}>{buffer?<Waveform audioBuffer={buffer} color={color} height={60}/>:<div style={{height:60,display:"flex",alignItems:"center",justifyContent:"center"}}><span style={{fontSize:8,color:"rgba(255,255,255,.15)",letterSpacing:1}}>{rendering?"Rendering...":"..."}</span></div>}</div>
      <div style={{padding:"6px 14px 10px",display:"flex",justifyContent:"space-around",flexWrap:"wrap",gap:5}}>
        {paramDefs.map(([key,mn,mx])=>(
          <Knob key={key} label={key} value={params[key]??0.5} min={mn} max={mx} color={color}
            onChange={v=>{const np={...paramsRef.current,[key]:v};setParams(np);paramsRef.current=np;setStyle(null);
              if(renderTimer.current)clearTimeout(renderTimer.current);renderTimer.current=setTimeout(()=>generate(np),150)}}/>
        ))}
      </div>
    </div>
  );
}

// ─── MAIN ───
export default function SoundFoundry(){
  const [activeBot,setActiveBot]=useState(null);
  const [kit,setKit]=useState({});
  const [kitName,setKitName]=useState("");
  const buffersRef=useRef({});

  const handleBufferChange=useCallback((type,buffer)=>{buffersRef.current[type]=buffer},[]);

  const generateKit=useCallback(botName=>{
    setActiveBot(botName);
    const newKit=botGenerateKit(botName);
    setKit(newKit);
    setKitName(`${botName.replace(/\s/g,"_")}_${Date.now().toString(36).slice(-4)}`);
  },[]);

  const exportAllWAVs=useCallback(async()=>{
    const types=["kick","snare","hat","clap","tom","perc","eight08"];
    const labels=["kick","snare","hihat","clap","tom","perc","808"];
    for(let i=0;i<types.length;i++){
      const buf=buffersRef.current[types[i]];if(!buf)continue;
      const il=new Float32Array(buf.length*2);const L=buf.getChannelData(0),R=buf.numberOfChannels>1?buf.getChannelData(1):L;
      for(let j=0;j<buf.length;j++){il[j*2]=L[j];il[j*2+1]=R[j]}
      const blob=encodeWAV(il,buf.sampleRate,2);const url=URL.createObjectURL(blob);const a=document.createElement("a");
      a.href=url;a.download=`${kitName}_${labels[i]}.wav`;a.click();URL.revokeObjectURL(url);
      await new Promise(r=>setTimeout(r,200));
    }
  },[kitName]);

  const CH=[
    {type:"kick",label:"Kick",color:"#d4a053",fn:renderKick,styles:"kick",def:"808 Sub"},
    {type:"snare",label:"Snare",color:"#7aacdb",fn:renderSnare,styles:"snare",def:"Tight Trap"},
    {type:"hat",label:"Hi-Hat",color:"#8dc78d",fn:renderHat,styles:"hat",def:"Crispy Closed"},
    {type:"clap",label:"Clap",color:"#c97ab8",fn:renderClap,styles:"clap",def:"Tight Trap"},
    {type:"tom",label:"Tom",color:"#d4825a",fn:renderTom,styles:"tom",def:"Mid Tom"},
    {type:"perc",label:"Perc",color:"#a8b85a",fn:renderPerc,styles:"perc",def:"Rim Shot"},
    {type:"eight08",label:"808",color:"#e85d6a",fn:render808,styles:"eight08",def:"Classic Sub"},
  ];

  return(
    <div style={{width:"100vw",minHeight:"100vh",background:"#08070e",fontFamily:"'DM Sans',sans-serif",padding:"20px",boxSizing:"border-box"}}>
      <link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@300;400;500&family=DM+Mono:wght@300;400&family=Cormorant+Garamond:ital,wght@0,300;0,400;1,300&display=swap" rel="stylesheet"/>
      <div style={{maxWidth:780,margin:"0 auto"}}>
        {/* Header */}
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-end",marginBottom:20,paddingBottom:14,borderBottom:"1px solid rgba(255,255,255,.04)"}}>
          <div>
            <div style={{display:"flex",alignItems:"baseline",gap:10}}>
              <span style={{fontFamily:"'Cormorant Garamond',serif",fontSize:28,fontWeight:300,fontStyle:"italic",color:"#d4a053",letterSpacing:4}}>sohmna</span>
              <span style={{fontSize:9,letterSpacing:2,textTransform:"uppercase",color:"rgba(255,255,255,.2)"}}>sound foundry</span>
            </div>
            <p style={{fontSize:10,color:"rgba(255,255,255,.18)",marginTop:4,letterSpacing:.3}}>Professional drum & percussion synthesis · 24-bit WAV · DAW-ready</p>
          </div>
          <span style={{fontSize:7,letterSpacing:1.5,textTransform:"uppercase",color:"rgba(255,255,255,.1)"}}>v1.0</span>
        </div>

        {/* Bot Panel */}
        <div style={{background:"rgba(255,255,255,.015)",borderRadius:10,border:"1px solid rgba(255,255,255,.04)",marginBottom:16,overflow:"hidden"}}>
          <div style={{padding:"12px 18px 10px",borderBottom:"1px solid rgba(255,255,255,.03)",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
            <div style={{display:"flex",alignItems:"center",gap:8}}>
              <div style={{width:6,height:6,borderRadius:"50%",background:activeBot?BOTS[activeBot]?.color:"rgba(255,255,255,.15)"}}/>
              <span style={{fontSize:11,fontWeight:500,color:"rgba(255,255,255,.65)",letterSpacing:.5}}>Kit Bots</span>
              <span style={{fontSize:8,color:"rgba(255,255,255,.2)"}}>— powered by the Sohmna graph</span>
            </div>
            {activeBot&&<div style={{display:"flex",gap:6}}>
              <button onClick={()=>generateKit(activeBot)} style={{background:"rgba(255,255,255,.04)",border:"1px solid rgba(255,255,255,.08)",borderRadius:3,padding:"4px 12px",color:"rgba(255,255,255,.45)",fontSize:8,letterSpacing:1,textTransform:"uppercase",cursor:"pointer",fontFamily:"'DM Sans',sans-serif"}}>↻ Regenerate</button>
              <button onClick={exportAllWAVs} style={{background:"rgba(212,160,83,.1)",border:"1px solid rgba(212,160,83,.25)",borderRadius:3,padding:"4px 12px",color:"#d4a053",fontSize:8,letterSpacing:1,textTransform:"uppercase",cursor:"pointer",fontFamily:"'DM Sans',sans-serif"}}>↓ Export Kit</button>
            </div>}
          </div>
          <div style={{padding:"12px 18px 14px",display:"grid",gridTemplateColumns:"repeat(4,1fr)",gap:8}}>
            {Object.entries(BOTS).map(([name,bot])=>(
              <button key={name} onClick={()=>generateKit(name)} style={{background:activeBot===name?`${bot.color}15`:"rgba(255,255,255,.02)",border:activeBot===name?`1px solid ${bot.color}40`:"1px solid rgba(255,255,255,.04)",borderRadius:6,padding:"10px 12px",cursor:"pointer",textAlign:"left",transition:"all .2s",position:"relative",overflow:"hidden"}}>
                {activeBot===name&&<div style={{position:"absolute",top:0,left:0,right:0,height:2,background:bot.color,opacity:.5}}/>}
                <div style={{display:"flex",alignItems:"center",gap:6,marginBottom:4}}>
                  <div style={{width:5,height:5,borderRadius:"50%",background:activeBot===name?bot.color:"rgba(255,255,255,.15)",boxShadow:activeBot===name?`0 0 6px ${bot.color}44`:"none"}}/>
                  <span style={{fontSize:9.5,fontWeight:500,letterSpacing:.3,color:activeBot===name?bot.color:"rgba(255,255,255,.4)",fontFamily:"'DM Sans',sans-serif"}}>{name}</span>
                </div>
                <span style={{fontSize:7.5,color:activeBot===name?"rgba(255,255,255,.3)":"rgba(255,255,255,.15)",lineHeight:1.3,display:"block"}}>{bot.desc}</span>
                <div style={{display:"flex",gap:2,marginTop:6}}>
                  {Object.values(bot.traits).map((v,i)=>(<div key={i} style={{flex:1,height:2,borderRadius:1,background:`rgba(${activeBot===name?"212,160,83":"255,255,255"},${v*.3+.05})`}}/>))}
                </div>
              </button>
            ))}
          </div>
          {activeBot&&kitName&&<div style={{padding:"8px 18px 10px",borderTop:"1px solid rgba(255,255,255,.02)",display:"flex",alignItems:"center",gap:8}}>
            <span style={{fontSize:8,color:"rgba(255,255,255,.2)",letterSpacing:1,textTransform:"uppercase"}}>Kit:</span>
            <span style={{fontSize:9,color:BOTS[activeBot]?.color||"#d4a053",fontFamily:"'DM Mono',monospace",letterSpacing:.5}}>{kitName}</span>
          </div>}
        </div>

        {/* Sound Channels */}
        <div style={{display:"flex",flexDirection:"column",gap:12}}>
          {CH.map(ch=>(<SoundChannel key={ch.type} type={ch.type} label={ch.label} color={ch.color} renderFn={ch.fn} styles={STYLES[ch.styles]} defaultStyle={ch.def} botParams={kit[ch.type]||null} onBufferChange={handleBufferChange}/>))}
        </div>

        {/* Footer */}
        <div style={{marginTop:20,paddingTop:16,borderTop:"1px solid rgba(255,255,255,.03)",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
          <span style={{fontSize:7.5,color:"rgba(255,255,255,.1)",letterSpacing:1.5,textTransform:"uppercase"}}>Every sound is unique · Pure synthesis · No samples · DAW-ready</span>
          <span style={{fontSize:7,color:"rgba(255,255,255,.08)",letterSpacing:1}}>sohmna.com</span>
        </div>
      </div>
    </div>
  );
}
