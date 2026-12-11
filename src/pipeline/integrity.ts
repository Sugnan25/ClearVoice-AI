import { fft } from './denoiseEngine.js';
import type { BandReport, IntegrityReport } from '../types.js';

const ANALYSIS_SECONDS = 60;
const FFT_SIZE = 1024;
const HOP_SIZE = 512;

function toDb(power: number): number {
  return 10 * Math.log10(Math.max(power, 1e-12));
}

function buildWaveformStrip(samples: Float64Array, points = 80): number[] {
  if (samples.length === 0) return new Array(points).fill(0);
  const step = Math.max(1, Math.floor(samples.length / points));
  const peaks: number[] = [];
  let maxPeak = 1e-6;
  for (let i = 0; i < points; i++) {
    const start = i * step;
    const end = Math.min(samples.length, start + step);
    let rms = 0;
    for (let j = start; j < end; j++) rms += samples[j] * samples[j];
    const val = Math.sqrt(rms / Math.max(1, end - start));
    peaks.push(val);
    if (val > maxPeak) maxPeak = val;
  }
  return peaks.map((p) => Number((p / maxPeak).toFixed(3)));
}

/**
 * Estimates fundamental pitch (Hz) on a 40ms frame via normalized autocorrelation (65–400 Hz).
 * Returns null if the frame is unvoiced.
 */
function estimateFramePitch(frame: Float64Array, sampleRate: number): number | null {
  let energy = 0;
  for (let i = 0; i < frame.length; i++) energy += frame[i] * frame[i];
  const rms = Math.sqrt(energy / frame.length);
  if (rms < 0.012) return null;

  const minLag = Math.floor(sampleRate / 400); // 400 Hz
  const maxLag = Math.min(frame.length - 1, Math.floor(sampleRate / 65)); // 65 Hz
  let bestLag = -1;
  let bestCorr = 0;

  for (let lag = minLag; lag <= maxLag; lag++) {
    let num = 0;
    let denA = 0;
    let denB = 0;
    const len = frame.length - lag;
    for (let i = 0; i < len; i++) {
      num += frame[i] * frame[i + lag];
      denA += frame[i] * frame[i];
      denB += frame[i + lag] * frame[i + lag];
    }
    const denom = Math.sqrt(denA * denB);
    const corr = denom > 1e-9 ? num / denom : 0;
    if (corr > bestCorr) {
      bestCorr = corr;
      bestLag = lag;
    }
  }

  if (bestCorr >= 0.45 && bestLag > 0) {
    return sampleRate / bestLag;
  }
  return null;
}

/**
 * Read-only, non-failing integrity comparison between original and enhanced audio.
 * Capped at the first 60 seconds and refuses to guess on silent or <1s inputs.
 */
export function measureQuality(
  beforeSamples: Float64Array,
  afterSamples: Float64Array,
  sampleRate = 16000
): IntegrityReport {
  const maxSamples = Math.min(beforeSamples.length, afterSamples.length, ANALYSIS_SECONDS * sampleRate);
  const before = beforeSamples.subarray(0, maxSamples);
  const after = afterSamples.subarray(0, maxSamples);
  const durationSec = maxSamples / sampleRate;

  const waveformBefore = buildWaveformStrip(before);
  const waveformAfter = buildWaveformStrip(after);

  if (durationSec < 1.0) {
    return {
      analyzedSeconds: Number(durationSec.toFixed(2)),
      sufficientLength: false,
      isSilent: false,
      hasNoiseGaps: false,
      refusalReason: 'Recording is shorter than 1 second — insufficient audio for reliable spectral statistics.',
      noiseFloorBeforeDb: null,
      noiseFloorAfterDb: null,
      noiseDropDb: null,
      pitchAgreementPct: null,
      voicedFramesCount: 0,
      speechDistortionPct: null,
      bands: [],
      waveformBefore,
      waveformAfter,
    };
  }

  // Peak check for digital silence
  let peakBefore = 0;
  for (let i = 0; i < before.length; i++) {
    const a = Math.abs(before[i]);
    if (a > peakBefore) peakBefore = a;
  }
  if (peakBefore < 1e-4) {
    return {
      analyzedSeconds: Number(durationSec.toFixed(2)),
      sufficientLength: true,
      isSilent: true,
      hasNoiseGaps: false,
      refusalReason: 'Audio track is digitally silent — no signal or background noise present to measure.',
      noiseFloorBeforeDb: null,
      noiseFloorAfterDb: null,
      noiseDropDb: null,
      pitchAgreementPct: null,
      voicedFramesCount: 0,
      speechDistortionPct: null,
      bands: [],
      waveformBefore,
      waveformAfter,
    };
  }

  // Frame RMS distribution (30ms frames) for noise floor estimation
  const frameLen = Math.floor(0.03 * sampleRate);
  const beforeFrameDbs: number[] = [];
  const afterFrameDbs: number[] = [];
  for (let i = 0; i + frameLen <= maxSamples; i += frameLen) {
    let eb = 0;
    let ea = 0;
    for (let j = 0; j < frameLen; j++) {
      eb += before[i + j] * before[i + j];
      ea += after[i + j] * after[i + j];
    }
    beforeFrameDbs.push(toDb(eb / frameLen));
    afterFrameDbs.push(toDb(ea / frameLen));
  }

  const sortedBefore = [...beforeFrameDbs].sort((a, b) => a - b);
  const p10Before = sortedBefore[Math.floor(sortedBefore.length * 0.08)];
  const p85Before = sortedBefore[Math.floor(sortedBefore.length * 0.85)];
  const hasNoiseGaps = p85Before - p10Before >= 3.0 || sortedBefore.length >= 20;

  let noiseFloorBeforeDb: number | null = null;
  let noiseFloorAfterDb: number | null = null;
  let noiseDropDb: number | null = null;

  if (hasNoiseGaps && beforeFrameDbs.length > 0) {
    // Measure the exact quietest 10% frames from BEFORE in both BEFORE and AFTER
    const indexed = beforeFrameDbs.map((db, idx) => ({ db, idx })).sort((a, b) => a.db - b.db);
    const nQuiet = Math.max(1, Math.floor(indexed.length * 0.1));
    let sumB = 0;
    let sumA = 0;
    for (let i = 0; i < nQuiet; i++) {
      const idx = indexed[i].idx;
      sumB += beforeFrameDbs[idx];
      sumA += afterFrameDbs[idx];
    }
    noiseFloorBeforeDb = Number((sumB / nQuiet).toFixed(1));
    noiseFloorAfterDb = Number((sumA / nQuiet).toFixed(1));
    noiseDropDb = Number((noiseFloorBeforeDb - noiseFloorAfterDb).toFixed(1));
  }

  // Band-by-band power spectral density comparison
  const bandDefs = [
    { id: 'rumble', label: 'Rumble', rangeLabel: '< 80 Hz', minHz: 0, maxHz: 80 },
    { id: 'hum', label: 'Mains Hum', rangeLabel: '80–300 Hz', minHz: 80, maxHz: 300 },
    { id: 'speech', label: 'Speech Fundamentals', rangeLabel: '300 Hz–3 kHz', minHz: 300, maxHz: 3000 },
    { id: 'presence', label: 'Presence', rangeLabel: '3–5.5 kHz', minHz: 3000, maxHz: 5500 },
    { id: 'hiss', label: 'High-Freq Hiss', rangeLabel: '5.5–8 kHz', minHz: 5500, maxHz: 8000 },
  ];

  const bandPowerBefore = new Float64Array(bandDefs.length);
  const bandPowerAfter = new Float64Array(bandDefs.length);
  const reB = new Float64Array(FFT_SIZE);
  const imB = new Float64Array(FFT_SIZE);
  const reA = new Float64Array(FFT_SIZE);
  const imA = new Float64Array(FFT_SIZE);
  const hann = new Float64Array(FFT_SIZE);
  for (let i = 0; i < FFT_SIZE; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / FFT_SIZE));
  }

  let specFrames = 0;
  const freqPerBin = sampleRate / FFT_SIZE;
  for (let start = 0; start + FFT_SIZE <= maxSamples; start += HOP_SIZE * 2) {
    imB.fill(0);
    imA.fill(0);
    for (let i = 0; i < FFT_SIZE; i++) {
      reB[i] = before[start + i] * hann[i];
      reA[i] = after[start + i] * hann[i];
    }
    fft(reB, imB);
    fft(reA, imA);

    for (let k = 1; k <= FFT_SIZE / 2; k++) {
      const freq = k * freqPerBin;
      const pB = reB[k] * reB[k] + imB[k] * imB[k];
      const pA = reA[k] * reA[k] + imA[k] * imA[k];
      for (let b = 0; b < bandDefs.length; b++) {
        if (freq >= bandDefs[b].minHz && freq < bandDefs[b].maxHz) {
          bandPowerBefore[b] += pB;
          bandPowerAfter[b] += pA;
          break;
        }
      }
    }
    specFrames++;
  }

  const bands: BandReport[] = bandDefs.map((b, idx) => {
    const avgB = bandPowerBefore[idx] / Math.max(1, specFrames) / FFT_SIZE;
    const avgA = bandPowerAfter[idx] / Math.max(1, specFrames) / FFT_SIZE;
    const beforeDb = Number(toDb(avgB).toFixed(1));
    const afterDb = Number(toDb(avgA).toFixed(1));
    return {
      id: b.id,
      label: b.label,
      rangeLabel: b.rangeLabel,
      beforeDb,
      afterDb,
      changeDb: Number((afterDb - beforeDb).toFixed(1)),
    };
  });

  // Autocorrelation pitch agreement on 40ms voiced frames (within 50 cents = 1 semitone/2)
  const pitchWin = Math.floor(0.04 * sampleRate);
  let voicedCount = 0;
  let pitchMatchCount = 0;
  let speechCosNum = 0;
  let speechCosDenA = 0;
  let speechCosDenB = 0;

  for (let start = 0; start + pitchWin <= maxSamples; start += pitchWin) {
    const fB = before.subarray(start, start + pitchWin);
    const fA = after.subarray(start, start + pitchWin);
    const pB = estimateFramePitch(fB, sampleRate);
    const pA = estimateFramePitch(fA, sampleRate);
    if (pB !== null && pA !== null) {
      voicedCount++;
      const centsDiff = Math.abs(1200 * Math.log2(pA / pB));
      if (centsDiff <= 50) {
        pitchMatchCount++;
      }
      for (let i = 0; i < pitchWin; i++) {
        speechCosNum += fB[i] * fA[i];
        speechCosDenA += fB[i] * fB[i];
        speechCosDenB += fA[i] * fA[i];
      }
    }
  }

  const pitchAgreementPct =
    voicedCount >= 3 ? Number(((pitchMatchCount / voicedCount) * 100).toFixed(1)) : null;

  let speechDistortionPct: number | null = null;
  if (speechCosDenA > 1e-8 && speechCosDenB > 1e-8) {
    const corr = Math.max(0, Math.min(1, speechCosNum / Math.sqrt(speechCosDenA * speechCosDenB)));
    speechDistortionPct = Number(((1 - corr) * 100).toFixed(1));
  }

  return {
    analyzedSeconds: Number(durationSec.toFixed(1)),
    sufficientLength: true,
    isSilent: false,
    hasNoiseGaps,
    refusalReason: !hasNoiseGaps
      ? 'No quiet pauses detected in the recording — noise floor change cannot be isolated reliably.'
      : voicedCount < 3
      ? 'Too few voiced speech frames detected to compute reliable pitch preservation.'
      : null,
    noiseFloorBeforeDb,
    noiseFloorAfterDb,
    noiseDropDb,
    pitchAgreementPct,
    voicedFramesCount: voicedCount,
    speechDistortionPct,
    bands,
    waveformBefore,
    waveformAfter,
  };
}
