import { JobStoppedError } from './ffmpegUtils.js';

const FFT_SIZE = 512;
const HOP_SIZE = 256;
const NUM_BINS = FFT_SIZE / 2 + 1;

// Precomputed periodic sqrt-Hann window for 50% overlap-add (exact COLA)
const SQRT_HANN = new Float64Array(FFT_SIZE);
for (let i = 0; i < FFT_SIZE; i++) {
  const hann = 0.5 * (1 - Math.cos((2 * Math.PI * i) / FFT_SIZE));
  SQRT_HANN[i] = Math.sqrt(hann);
}

/**
 * In-place Radix-2 Cooley-Tukey FFT.
 * Length of `re` and `im` must be a power of 2.
 */
export function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  let j = 0;
  for (let i = 0; i < n; i++) {
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
    let m = n >> 1;
    while (m >= 1 && j >= m) {
      j -= m;
      m >>= 1;
    }
    j += m;
  }

  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const angleStep = (-2 * Math.PI) / size;
    const wStepRe = Math.cos(angleStep);
    const wStepIm = Math.sin(angleStep);
    for (let start = 0; start < n; start += size) {
      let wRe = 1;
      let wIm = 0;
      for (let k = 0; k < half; k++) {
        const idx1 = start + k;
        const idx2 = idx1 + half;
        const tRe = wRe * re[idx2] - wIm * im[idx2];
        const tIm = wRe * im[idx2] + wIm * re[idx2];
        re[idx2] = re[idx1] - tRe;
        im[idx2] = im[idx1] - tIm;
        re[idx1] += tRe;
        im[idx1] += tIm;
        const nextWRe = wRe * wStepRe - wIm * wStepIm;
        wIm = wRe * wStepIm + wIm * wStepRe;
        wRe = nextWRe;
      }
    }
  }
}

export function ifft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 0; i < n; i++) im[i] = -im[i];
  fft(re, im);
  for (let i = 0; i < n; i++) {
    re[i] /= n;
    im[i] = -im[i] / n;
  }
}

interface BiquadCoeffs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

function makeHighPassBiquad(fc: number, fs: number, q: number): BiquadCoeffs {
  const w0 = (2 * Math.PI * fc) / fs;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: (1 + cosW0) / 2 / a0,
    b1: -(1 + cosW0) / a0,
    b2: (1 + cosW0) / 2 / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha) / a0,
  };
}

function makeNotchBiquad(fc: number, fs: number, q: number): BiquadCoeffs {
  const w0 = (2 * Math.PI * fc) / fs;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: 1 / a0,
    b1: (-2 * cosW0) / a0,
    b2: 1 / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha) / a0,
  };
}

function makePeakBiquad(fc: number, fs: number, q: number, gainDb: number): BiquadCoeffs {
  const A = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * fc) / fs;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha / A;
  return {
    b0: (1 + alpha * A) / a0,
    b1: (-2 * cosW0) / a0,
    b2: (1 - alpha * A) / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha / A) / a0,
  };
}

function applyBiquadForward(x: Float64Array, c: BiquadCoeffs): Float64Array {
  const y = new Float64Array(x.length);
  let z1 = 0;
  let z2 = 0;
  for (let i = 0; i < x.length; i++) {
    const xi = x[i];
    const yi = c.b0 * xi + z1;
    z1 = c.b1 * xi - c.a1 * yi + z2;
    z2 = c.b2 * xi - c.a2 * yi;
    y[i] = yi;
  }
  return y;
}

/**
 * Zero-phase forward-backward biquad filtering (sosfiltfilt equivalent)
 * with reflected edge padding so transients are not smeared or time-shifted.
 */
function applyZeroPhaseBiquad(x: Float64Array, c: BiquadCoeffs): Float64Array {
  if (x.length < 16) return new Float64Array(x);
  const pad = Math.min(256, x.length - 1);
  const padded = new Float64Array(x.length + 2 * pad);
  for (let i = 0; i < pad; i++) {
    padded[pad - 1 - i] = 2 * x[0] - x[i + 1];
    padded[pad + x.length + i] = 2 * x[x.length - 1] - x[x.length - 2 - i];
  }
  padded.set(x, pad);

  const fwd = applyBiquadForward(padded, c);
  fwd.reverse();
  const bwd = applyBiquadForward(fwd, c);
  bwd.reverse();

  const out = new Float64Array(x.length);
  out.set(bwd.subarray(pad, pad + x.length));
  return out;
}

/**
 * Goertzel narrowband energy estimate at target frequency `freqHz`.
 */
function measureTonePower(x: Float64Array, fs: number, freqHz: number): number {
  const n = Math.min(x.length, fs * 4);
  if (n < 256) return 0;
  const omega = (2 * Math.PI * freqHz) / fs;
  const coeff = 2 * Math.cos(omega);
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < n; i++) {
    const s0 = x[i] + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  const power = s1 * s1 + s2 * s2 - coeff * s1 * s2;
  return Math.max(0, power / (n * n));
}

/**
 * Exponential integral E1(v) approximation for MMSE-LSA gain.
 */
function expIntE1(v: number): number {
  if (v <= 1e-9) return 20.1;
  if (v < 1.0) {
    return (
      -Math.log(v) -
      0.57721566 +
      0.99999193 * v -
      0.24991055 * v * v +
      0.05519968 * v * v * v -
      0.00976004 * v * v * v * v +
      0.00107857 * v * v * v * v * v
    );
  }
  const num = v * v + 2.334733 * v + 0.250621;
  const den = v * v + 3.330657 * v + 1.681534;
  return (Math.exp(-v) / v) * (num / den);
}

/**
 * Windowed Minimum Statistics adaptive noise floor tracker.
 * Tracks changing background noise (e.g. a fan turning on mid-recording)
 * without drifting down endlessly.
 */
class AdaptiveNoiseTracker {
  private readonly numBins: number;
  private readonly smoothedPower: Float64Array;
  private readonly spectralBuffer: Float64Array;
  private readonly runningMin: Float64Array;
  private readonly publishedNoise: Float64Array;
  private readonly windowFrames: number;
  private frameCount = 0;
  private readonly biasFactor = 1.41; // ~1.5 dB bias correction

  constructor(initialNoisePsd: Float64Array, sampleRate: number) {
    this.numBins = initialNoisePsd.length;
    this.smoothedPower = new Float64Array(initialNoisePsd);
    this.spectralBuffer = new Float64Array(this.numBins);
    this.runningMin = new Float64Array(initialNoisePsd);
    this.publishedNoise = new Float64Array(initialNoisePsd);
    // ~1.5 second window at 16ms hop
    this.windowFrames = Math.max(20, Math.round((1.5 * sampleRate) / HOP_SIZE));
  }

  update(powerSpec: Float64Array): Float64Array {
    // 1. Temporal smoothing in power domain
    const alphaT = 0.85;
    for (let k = 0; k < this.numBins; k++) {
      this.smoothedPower[k] = alphaT * this.smoothedPower[k] + (1 - alphaT) * powerSpec[k];
    }

    // 2. Smooth across ~9 frequency bins so formants don't pin the noise floor up
    for (let k = 0; k < this.numBins; k++) {
      const lo = Math.max(0, k - 4);
      const hi = Math.min(this.numBins - 1, k + 4);
      let sum = 0;
      for (let m = lo; m <= hi; m++) sum += this.smoothedPower[m];
      this.spectralBuffer[k] = sum / (hi - lo + 1);
    }

    // 3. Track minimum that snaps down quickly and creeps up slowly
    this.frameCount++;
    for (let k = 0; k < this.numBins; k++) {
      const val = this.spectralBuffer[k];
      if (val < this.runningMin[k]) {
        this.runningMin[k] = 0.4 * this.runningMin[k] + 0.6 * val;
      } else {
        this.runningMin[k] = Math.min(val, this.runningMin[k] * 1.015);
      }

      // 4. Fold minimum into published estimate every windowFrames
      if (this.frameCount % this.windowFrames === 0) {
        const candidate = this.runningMin[k] * this.biasFactor;
        this.publishedNoise[k] = 0.55 * this.publishedNoise[k] + 0.45 * candidate;
        this.runningMin[k] = Math.max(val * 0.9, this.publishedNoise[k]);
      } else {
        // Allow fast adaptation upward if noise jumped markedly
        const candidate = this.runningMin[k] * this.biasFactor;
        if (candidate < this.publishedNoise[k]) {
          this.publishedNoise[k] = 0.94 * this.publishedNoise[k] + 0.06 * candidate;
        } else {
          this.publishedNoise[k] = 0.985 * this.publishedNoise[k] + 0.015 * candidate;
        }
      }
    }

    return this.publishedNoise;
  }
}

export interface DenoiseProgressCallback {
  (stage: 'PROFILING' | 'DENOISE', pct: number, message: string): void;
}

export class SpeechEnhancementEngine {
  private readonly sampleRate: number;

  constructor(sampleRate = 16000) {
    this.sampleRate = sampleRate;
  }

  /**
   * Stage 1: Zero-phase rumble high-pass (75 Hz, 4th-order Butterworth)
   * + zero-phase adaptive notch filters for 50/60 Hz mains hum & harmonics.
   */
  removeRumbleAndHum(input: Float64Array): Float64Array {
    if (input.length === 0) return new Float64Array(0);

    // DC removal
    let mean = 0;
    for (let i = 0; i < input.length; i++) mean += input[i];
    mean /= input.length;
    let sig: Float64Array = new Float64Array(input.length);
    for (let i = 0; i < input.length; i++) sig[i] = input[i] - mean;

    // 4th-order Butterworth high-pass at 75 Hz (two cascaded zero-phase sections)
    const hp1 = makeHighPassBiquad(75, this.sampleRate, 0.5411961);
    const hp2 = makeHighPassBiquad(75, this.sampleRate, 1.306563);
    sig = applyZeroPhaseBiquad(sig, hp1);
    sig = applyZeroPhaseBiquad(sig, hp2);

    // Adaptive zero-phase notches for 50/60 Hz mains hum and harmonics
    const humCandidates = [50, 60, 100, 120, 150, 180];
    for (const freq of humCandidates) {
      const toneP = measureTonePower(sig, this.sampleRate, freq);
      const sideLow = measureTonePower(sig, this.sampleRate, freq - 6);
      const sideHigh = measureTonePower(sig, this.sampleRate, freq + 6);
      const neighbor = (sideLow + sideHigh) * 0.5 + 1e-12;
      if (toneP / neighbor > 2.8) {
        const notch = makeNotchBiquad(freq, this.sampleRate, 28);
        sig = applyZeroPhaseBiquad(sig, notch);
      }
    }

    return sig;
  }

  /**
   * Seeds the noise tracker from the quietest non-silent moments in the recording.
   */
  estimateInitialNoisePsd(sig: Float64Array): Float64Array {
    const numFrames = Math.max(1, Math.floor((sig.length - FFT_SIZE) / HOP_SIZE) + 1);
    const frameEnergies: Array<{ idx: number; energy: number }> = [];
    const re = new Float64Array(FFT_SIZE);
    const im = new Float64Array(FFT_SIZE);

    // Sample up to 400 evenly spaced frames for fast profiling
    const step = Math.max(1, Math.floor(numFrames / 400));
    for (let f = 0; f < numFrames; f += step) {
      const start = f * HOP_SIZE;
      if (start + FFT_SIZE > sig.length) break;
      let energy = 0;
      for (let i = 0; i < FFT_SIZE; i++) {
        const v = sig[start + i];
        energy += v * v;
      }
      if (energy > 1e-11) {
        frameEnergies.push({ idx: f, energy });
      }
    }

    const noisePsd = new Float64Array(NUM_BINS);
    if (frameEnergies.length === 0) {
      noisePsd.fill(1e-10);
      return noisePsd;
    }

    frameEnergies.sort((a, b) => a.energy - b.energy);
    const takeCount = Math.max(1, Math.min(frameEnergies.length, Math.ceil(frameEnergies.length * 0.12)));

    for (let t = 0; t < takeCount; t++) {
      const start = frameEnergies[t].idx * HOP_SIZE;
      im.fill(0);
      for (let i = 0; i < FFT_SIZE; i++) {
        re[i] = sig[start + i] * SQRT_HANN[i];
      }
      fft(re, im);
      for (let k = 0; k < NUM_BINS; k++) {
        noisePsd[k] += re[k] * re[k] + im[k] * im[k];
      }
    }

    for (let k = 0; k < NUM_BINS; k++) {
      noisePsd[k] = Math.max(1e-11, noisePsd[k] / takeCount);
    }
    return noisePsd;
  }

  /**
   * Stage 2: Streaming overlap-add spectral enhancement with:
   * - AdaptiveNoiseTracker
   * - Over-subtraction
   * - Decision-directed Ephraim-Malah MMSE-LSA gain
   * - Speech-band postfilter (preserves <4 kHz vowel formants)
   * - Phase-preserving reconstruction
   */
  async enhanceSpectrally(
    sig: Float64Array,
    initialNoisePsd: Float64Array,
    aggressiveness: number,
    onProgress?: DenoiseProgressCallback,
    checkStop?: () => boolean
  ): Promise<Float64Array> {
    if (sig.length < FFT_SIZE) return new Float64Array(sig);

    // Map aggressiveness slider [0.60 .. 0.96] -> over-subtraction, gain floor, wet mix
    const clampedAgg = Math.max(0.55, Math.min(0.98, aggressiveness));
    const norm = (clampedAgg - 0.6) / (0.96 - 0.6); // 0 at 0.60, ~0.778 at 0.88, 1 at 0.96
    const overSub = 1.05 + Math.max(0, norm) * 2.35; // 1.05 .. 3.40
    const gMin = Math.max(0.02, 0.32 * Math.pow(0.08, Math.max(0, norm))); // 0.32 .. 0.025
    const wetMix = clampedAgg >= 0.84 ? 1.0 : Math.max(0.25, 0.25 + ((clampedAgg - 0.6) / 0.24) * 0.75);

    const out = new Float64Array(sig.length);
    const tracker = new AdaptiveNoiseTracker(initialNoisePsd, this.sampleRate);

    const prevCleanedPower = new Float64Array(initialNoisePsd);
    const re = new Float64Array(FFT_SIZE);
    const im = new Float64Array(FFT_SIZE);
    const powerSpec = new Float64Array(NUM_BINS);
    const speechCutoffBin = Math.floor((4000 / (this.sampleRate / 2)) * (NUM_BINS - 1));

    const totalFrames = Math.floor((sig.length - FFT_SIZE) / HOP_SIZE) + 1;
    // Process in ~2s blocks (125 frames) so streaming + stop checks stay responsive
    const framesPerBlock = 125;

    for (let frameIdx = 0; frameIdx < totalFrames; frameIdx++) {
      if (frameIdx % framesPerBlock === 0) {
        if (checkStop && checkStop()) {
          throw new JobStoppedError();
        }
        if (onProgress) {
          const pct = Math.min(99, Math.round((frameIdx / totalFrames) * 100));
          onProgress('DENOISE', pct, `Suppressing background noise (${pct}%)…`);
        }
        // Yield to event loop between 2-second streaming blocks
        await new Promise<void>((resolve) => setImmediate(resolve));
      }

      const start = frameIdx * HOP_SIZE;
      im.fill(0);
      for (let i = 0; i < FFT_SIZE; i++) {
        re[i] = sig[start + i] * SQRT_HANN[i];
      }
      fft(re, im);

      for (let k = 0; k < NUM_BINS; k++) {
        powerSpec[k] = re[k] * re[k] + im[k] * im[k];
      }

      const noisePsd = tracker.update(powerSpec);

      // Compute speech energy ratio in speech band for postfilter
      let speechBandSnrSum = 0;
      for (let k = 2; k <= speechCutoffBin; k++) {
        speechBandSnrSum += powerSpec[k] / Math.max(noisePsd[k], 1e-12);
      }
      const avgSpeechBandSnr = speechBandSnrSum / Math.max(1, speechCutoffBin - 1);
      const frameSpeechPresence = Math.max(0, Math.min(1, (avgSpeechBandSnr - 1.4) / 4.5));

      const alphaDD = 0.96;

      for (let k = 0; k < NUM_BINS; k++) {
        const nPsd = Math.max(1e-12, noisePsd[k] * overSub);
        const gamma = Math.min(80, powerSpec[k] / nPsd);
        const xiInst = Math.max(0, gamma - 1);
        const xiPrev = prevCleanedPower[k] / nPsd;
        const xi = Math.max(0.005, alphaDD * xiPrev + (1 - alphaDD) * xiInst);

        const v = Math.min(40, (xi / (1 + xi)) * gamma);
        let gainLsa = (xi / (1 + xi)) * Math.exp(0.5 * expIntE1(v));
        if (!Number.isFinite(gainLsa)) gainLsa = gMin;
        gainLsa = Math.max(gMin, Math.min(1.0, gainLsa));

        // Speech-band postfilter: restore vowel level below ~4 kHz proportionally to speech presence
        let finalGain = gainLsa;
        if (k <= speechCutoffBin && k >= 2) {
          const binSpeech = Math.max(0, Math.min(1, (xi - 0.35) / 2.2)) * frameSpeechPresence;
          const preserveWeight = 0.38 * binSpeech;
          finalGain = Math.pow(gainLsa, 1 - preserveWeight);
        }

        // Preserve original recording phase strictly by scaling both real & imag equally
        re[k] *= finalGain;
        im[k] *= finalGain;
        prevCleanedPower[k] = re[k] * re[k] + im[k] * im[k];

        // Mirror conjugate symmetry for real-valued IFFT
        if (k > 0 && k < NUM_BINS - 1) {
          re[FFT_SIZE - k] = re[k];
          im[FFT_SIZE - k] = -im[k];
        }
      }

      ifft(re, im);

      for (let i = 0; i < FFT_SIZE; i++) {
        out[start + i] += re[i] * SQRT_HANN[i];
      }
    }

    // Handle edge taper & wet/dry blend for Gentle / Transparent presets
    for (let i = 0; i < sig.length; i++) {
      out[i] = wetMix * out[i] + (1 - wetMix) * sig[i];
    }

    return out;
  }

  /**
   * Stage 3a: Gentle voice expander that opens gaps between syllables
   * without clipping speech onsets.
   */
  applyVoiceExpander(sig: Float64Array, aggressiveness: number): Float64Array {
    if (aggressiveness < 0.7) return new Float64Array(sig);
    const out = new Float64Array(sig.length);

    // Estimate speech RMS from 75th percentile frame RMS
    const win = Math.floor(0.02 * this.sampleRate); // 20 ms
    const frameRms: number[] = [];
    for (let i = 0; i + win <= sig.length; i += win) {
      let sum = 0;
      for (let j = 0; j < win; j++) sum += sig[i + j] * sig[i + j];
      frameRms.push(Math.sqrt(sum / win));
    }
    if (frameRms.length === 0) return new Float64Array(sig);
    const sorted = [...frameRms].sort((a, b) => a - b);
    const speechRef = sorted[Math.floor(sorted.length * 0.75)] || 0.05;
    const gateThreshold = Math.max(1e-4, speechRef * 0.11);
    const floorGain = aggressiveness >= 0.92 ? 0.38 : 0.56;

    const attackCoeff = Math.exp(-1 / (0.012 * this.sampleRate));
    const releaseCoeff = Math.exp(-1 / (0.085 * this.sampleRate));
    let env = 0;
    let smoothedGain = 1;

    for (let i = 0; i < sig.length; i++) {
      const absVal = Math.abs(sig[i]);
      env = absVal > env ? attackCoeff * env + (1 - attackCoeff) * absVal : releaseCoeff * env + (1 - releaseCoeff) * absVal;
      const targetGain = env < gateThreshold ? floorGain + (1 - floorGain) * (env / gateThreshold) : 1.0;
      smoothedGain =
        targetGain > smoothedGain
          ? attackCoeff * smoothedGain + (1 - attackCoeff) * targetGain
          : releaseCoeff * smoothedGain + (1 - releaseCoeff) * targetGain;
      out[i] = sig[i] * smoothedGain;
    }

    return out;
  }

  /**
   * Stage 3b: Gentle zero-phase presence EQ (~2.8 kHz, +1.5 dB).
   */
  applyToneShaping(sig: Float64Array): Float64Array {
    const presence = makePeakBiquad(2800, this.sampleRate, 0.9, 1.5);
    return applyZeroPhaseBiquad(sig, presence);
  }

  /**
   * Stage 3c: Soft-knee compressor + loudness normalization (strictly capped at +9 dB)
   * + peak limiter at -0.5 dBFS.
   */
  applyCompressorAndLimiter(sig: Float64Array): Float64Array {
    const out = new Float64Array(sig.length);
    const threshold = 0.14; // ~ -17 dBFS
    const ratio = 2.2;

    // Soft-knee gentle compression
    const attack = Math.exp(-1 / (0.008 * this.sampleRate));
    const release = Math.exp(-1 / (0.12 * this.sampleRate));
    let env = 0;
    for (let i = 0; i < sig.length; i++) {
      const absVal = Math.abs(sig[i]);
      env = absVal > env ? attack * env + (1 - attack) * absVal : release * env + (1 - release) * absVal;
      let gain = 1.0;
      if (env > threshold) {
        const compressed = threshold + (env - threshold) / ratio;
        gain = compressed / env;
      }
      out[i] = sig[i] * gain;
    }

    // Active-frame RMS loudness normalization capped at +9 dB
    const win = Math.floor(0.05 * this.sampleRate);
    const activeRms: number[] = [];
    for (let i = 0; i + win <= out.length; i += win) {
      let sum = 0;
      for (let j = 0; j < win; j++) sum += out[i + j] * out[i + j];
      const rms = Math.sqrt(sum / win);
      if (rms > 0.004) activeRms.push(rms);
    }

    if (activeRms.length > 0) {
      activeRms.sort((a, b) => a - b);
      const medianRms = activeRms[Math.floor(activeRms.length * 0.6)];
      const targetRms = 0.125; // ~ -18 dBFS conversational level
      const maxBoost = Math.pow(10, 9 / 20); // +9 dB hard cap per README
      const normGain = Math.min(maxBoost, Math.max(0.5, targetRms / Math.max(medianRms, 1e-5)));
      for (let i = 0; i < out.length; i++) {
        out[i] *= normGain;
      }
    }

    // Smooth lookahead-free brickwall limiter at -0.5 dBFS (0.944)
    const ceiling = 0.944;
    for (let i = 0; i < out.length; i++) {
      const x = out[i];
      if (Math.abs(x) > ceiling) {
        const sign = x < 0 ? -1 : 1;
        const excess = Math.abs(x) - ceiling;
        out[i] = sign * (ceiling + Math.tanh(excess * 4) * 0.045);
      }
    }

    return out;
  }

  /**
   * Full enhancement pipeline.
   */
  async enhance(
    originalSamples: Float64Array,
    aggressiveness: number,
    onProgress?: DenoiseProgressCallback,
    checkStop?: () => boolean
  ): Promise<Float64Array> {
    if (checkStop && checkStop()) throw new JobStoppedError();

    if (onProgress) onProgress('PROFILING', 15, 'Removing sub-bass rumble and 50/60 Hz hum…');
    const derumbled = this.removeRumbleAndHum(originalSamples);

    if (checkStop && checkStop()) throw new JobStoppedError();
    if (onProgress) onProgress('PROFILING', 75, 'Profiling speaker voice and noise floor…');
    const initialNoise = this.estimateInitialNoisePsd(derumbled);

    const denoised = await this.enhanceSpectrally(
      derumbled,
      initialNoise,
      aggressiveness,
      onProgress,
      checkStop
    );

    if (checkStop && checkStop()) throw new JobStoppedError();
    const expanded = this.applyVoiceExpander(denoised, aggressiveness);
    const shaped = this.applyToneShaping(expanded);
    const mastered = this.applyCompressorAndLimiter(shaped);

    return mastered;
  }
}
