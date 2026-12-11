import { JobStoppedError } from './ffmpegUtils.js';
import { runGtcrnDenoiser16k } from './neuralDenoiser.js';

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

function makeLowPassBiquad(fc: number, fs: number, q: number): BiquadCoeffs {
  const w0 = (2 * Math.PI * fc) / fs;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: (1 - cosW0) / 2 / a0,
    b1: (1 - cosW0) / a0,
    b2: (1 - cosW0) / 2 / a0,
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
  const n = Math.min(x.length, fs * 12);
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

class AdaptiveNoiseTracker {
  private readonly numBins: number;
  private readonly smoothedPower: Float64Array;
  private readonly spectralBuffer: Float64Array;
  private readonly runningMin: Float64Array;
  private readonly publishedNoise: Float64Array;
  private readonly windowFrames: number;
  private frameCount = 0;
  private readonly biasFactor = 1.65;

  constructor(initialNoisePsd: Float64Array, sampleRate: number, hopSize: number) {
    this.numBins = initialNoisePsd.length;
    this.smoothedPower = new Float64Array(initialNoisePsd);
    this.spectralBuffer = new Float64Array(this.numBins);
    this.runningMin = new Float64Array(initialNoisePsd);
    this.publishedNoise = new Float64Array(initialNoisePsd);
    this.windowFrames = Math.max(20, Math.round((1.5 * sampleRate) / hopSize));
  }

  update(powerSpec: Float64Array): Float64Array {
    const alphaT = 0.85;
    for (let k = 0; k < this.numBins; k++) {
      this.smoothedPower[k] = alphaT * this.smoothedPower[k] + (1 - alphaT) * powerSpec[k];
    }

    for (let k = 0; k < this.numBins; k++) {
      const lo = Math.max(0, k - 4);
      const hi = Math.min(this.numBins - 1, k + 4);
      let sum = 0;
      for (let m = lo; m <= hi; m++) sum += this.smoothedPower[m];
      this.spectralBuffer[k] = sum / (hi - lo + 1);
    }

    this.frameCount++;
    for (let k = 0; k < this.numBins; k++) {
      const val = this.spectralBuffer[k];
      if (val < this.runningMin[k]) {
        this.runningMin[k] = 0.4 * this.runningMin[k] + 0.6 * val;
      } else {
        this.runningMin[k] = Math.min(val, this.runningMin[k] * 1.02);
      }

      const candidate = this.runningMin[k] * this.biasFactor;
      if (this.frameCount % this.windowFrames === 0) {
        this.publishedNoise[k] = 0.55 * this.publishedNoise[k] + 0.45 * candidate;
        this.runningMin[k] = Math.max(val * 0.9, this.publishedNoise[k]);
      } else if (candidate < this.publishedNoise[k]) {
        this.publishedNoise[k] = 0.94 * this.publishedNoise[k] + 0.06 * candidate;
      } else {
        this.publishedNoise[k] = 0.985 * this.publishedNoise[k] + 0.015 * candidate;
      }
    }

    return this.publishedNoise;
  }
}

export interface DenoiseProgressCallback {
  (stage: 'PROFILING' | 'DENOISE', pct: number, message: string): void;
}

export interface EngineOptions {
  neural?: boolean;
}

export class SpeechEnhancementEngine {
  private readonly sampleRate: number;
  private readonly fftSize: number;
  private readonly hopSize: number;
  private readonly numBins: number;
  private readonly sqrtHann: Float64Array;
  private readonly useNeural: boolean;

  constructor(sampleRate = 16000, options?: EngineOptions) {
    this.sampleRate = sampleRate;
    this.fftSize = sampleRate >= 32000 ? 1024 : 512;
    this.hopSize = this.fftSize / 2;
    this.numBins = this.fftSize / 2 + 1;
    this.useNeural = options?.neural ?? true;
    this.sqrtHann = new Float64Array(this.fftSize);
    for (let i = 0; i < this.fftSize; i++) {
      const hann = 0.5 * (1 - Math.cos((2 * Math.PI * i) / this.fftSize));
      this.sqrtHann[i] = Math.sqrt(hann);
    }
  }

  /**
   * Stage 1: Zero-phase rumble high-pass (75 Hz, 4th-order Butterworth)
   * + zero-phase adaptive notch filters for 50/60 Hz mains hum & harmonics.
   */
  removeRumbleAndHum(input: Float64Array): Float64Array {
    if (input.length === 0) return new Float64Array(0);

    let mean = 0;
    for (let i = 0; i < input.length; i++) mean += input[i];
    mean /= input.length;
    let sig: Float64Array = new Float64Array(input.length);
    for (let i = 0; i < input.length; i++) sig[i] = input[i] - mean;

    const hp1 = makeHighPassBiquad(75, this.sampleRate, 0.5411961);
    const hp2 = makeHighPassBiquad(75, this.sampleRate, 1.306563);
    sig = applyZeroPhaseBiquad(sig, hp1);
    sig = applyZeroPhaseBiquad(sig, hp2);

    // Only notch true narrowband 50/60 Hz electrical mains hum (strict threshold > 5.0
    // so 120–300 Hz male voice fundamentals and harmonics are never hollowed out).
    const humCandidates = [50, 60, 100, 120];
    for (const freq of humCandidates) {
      const toneP = measureTonePower(sig, this.sampleRate, freq);
      const sideLow = measureTonePower(sig, this.sampleRate, freq - 6);
      const sideHigh = measureTonePower(sig, this.sampleRate, freq + 6);
      const neighbor = (sideLow + sideHigh) * 0.5 + 1e-12;
      const threshold = freq <= 60 ? 3.0 : 6.0;
      if (toneP / neighbor > threshold) {
        const notch = makeNotchBiquad(freq, this.sampleRate, 28);
        sig = applyZeroPhaseBiquad(sig, notch);
      }
    }

    return sig;
  }

  /**
   * Estimates per-10ms-frame speech activity [0..1] from the speech band (250–3800 Hz)
   * on the GTCRN-cleaned signal so syllables stay intact and only true pauses expand.
   */
  computeSpeechBandVad(sig: Float64Array): { vadFrames: Float32Array; frameSize: number } {
    const frameSize = Math.max(160, Math.round(0.01 * this.sampleRate));
    const totalFrames = Math.ceil(sig.length / frameSize);
    const vadFrames = new Float32Array(totalFrames);
    if (totalFrames === 0 || sig.length < 32) {
      vadFrames.fill(1);
      return { vadFrames, frameSize };
    }

    const hp = makeHighPassBiquad(250, this.sampleRate, 0.7071);
    const lp = makeLowPassBiquad(Math.min(3800, this.sampleRate * 0.45), this.sampleRate, 0.7071);
    const speechBand = applyZeroPhaseBiquad(applyZeroPhaseBiquad(sig, hp), lp);

    const frameRms = new Float64Array(totalFrames);
    for (let f = 0; f < totalFrames; f++) {
      const start = f * frameSize;
      const end = Math.min(speechBand.length, start + frameSize);
      let sum = 0;
      for (let i = start; i < end; i++) {
        sum += speechBand[i] * speechBand[i];
      }
      frameRms[f] = Math.sqrt(sum / Math.max(1, end - start));
    }

    const sorted = Array.from(frameRms).sort((a, b) => a - b);
    const noiseRef = sorted[Math.floor(sorted.length * 0.12)] || 0;
    const speechRef = sorted[Math.floor(sorted.length * 0.85)] || 0;

    // If there are no clear quiet gaps (continuous voice/audio), keep VAD open
    if (speechRef <= Math.max(1e-5, noiseRef * 1.5)) {
      vadFrames.fill(1);
      return { vadFrames, frameSize };
    }

    const lowThresh = Math.max(noiseRef * 1.7, speechRef * 0.08);
    const highThresh = Math.max(lowThresh * 1.8, speechRef * 0.24);
    for (let f = 0; f < totalFrames; f++) {
      const r = frameRms[f];
      if (r <= lowThresh) vadFrames[f] = 0;
      else if (r >= highThresh) vadFrames[f] = 1;
      else vadFrames[f] = (r - lowThresh) / (highThresh - lowThresh);
    }

    return { vadFrames, frameSize };
  }

  /**
   * Seeds the noise tracker from the quietest non-silent moments in the recording.
   */
  estimateInitialNoisePsd(sig: Float64Array): Float64Array {
    const fftSize = this.fftSize;
    const hopSize = this.hopSize;
    const numBins = this.numBins;
    const numFrames = Math.max(1, Math.floor((sig.length - fftSize) / hopSize) + 1);
    const frameEnergies: Array<{ idx: number; energy: number }> = [];
    const re = new Float64Array(fftSize);
    const im = new Float64Array(fftSize);

    const step = Math.max(1, Math.floor(numFrames / 400));
    for (let f = 0; f < numFrames; f += step) {
      const start = f * hopSize;
      if (start + fftSize > sig.length) break;
      let energy = 0;
      for (let i = 0; i < fftSize; i++) {
        const v = sig[start + i];
        energy += v * v;
      }
      if (energy > 1e-11) {
        frameEnergies.push({ idx: f, energy });
      }
    }

    const noisePsd = new Float64Array(numBins);
    if (frameEnergies.length === 0) {
      noisePsd.fill(1e-10);
      return noisePsd;
    }

    frameEnergies.sort((a, b) => a.energy - b.energy);
    const takeCount = Math.max(1, Math.min(frameEnergies.length, Math.ceil(frameEnergies.length * 0.15)));

    for (let t = 0; t < takeCount; t++) {
      const start = frameEnergies[t].idx * hopSize;
      im.fill(0);
      for (let i = 0; i < fftSize; i++) {
        re[i] = sig[start + i] * this.sqrtHann[i];
      }
      fft(re, im);
      for (let k = 0; k < numBins; k++) {
        noisePsd[k] += re[k] * re[k] + im[k] * im[k];
      }
    }

    for (let k = 0; k < numBins; k++) {
      noisePsd[k] = Math.max(1e-11, noisePsd[k] / takeCount);
    }
    return noisePsd;
  }

  /**
   * Spectral polish (MMSE-LSA + adaptive noise tracker + over-subtraction + speech-band postfilter).
   */
  async enhanceSpectrally(
    sig: Float64Array,
    initialNoisePsd: Float64Array,
    aggressiveness: number,
    onProgress?: DenoiseProgressCallback,
    checkStop?: () => boolean,
    progressOffset = 0,
    progressSpan = 100
  ): Promise<Float64Array> {
    const fftSize = this.fftSize;
    const hopSize = this.hopSize;
    const numBins = this.numBins;
    if (sig.length < fftSize) return new Float64Array(sig);

    const clampedAgg = Math.max(0.55, Math.min(0.98, aggressiveness));
    const norm = Math.max(0, (clampedAgg - 0.6) / (0.96 - 0.6));
    const overSub = 1.25 + norm * 2.15;
    const gMin = Math.max(0.02, 0.35 * Math.pow(0.06, norm));
    const wetMix = clampedAgg >= 0.84 ? 1.0 : Math.max(0.25, 0.25 + ((clampedAgg - 0.6) / 0.24) * 0.75);

    const out = new Float64Array(sig.length);
    const winWeight = new Float64Array(sig.length);
    const tracker = new AdaptiveNoiseTracker(initialNoisePsd, this.sampleRate, hopSize);

    const prevCleanedPower = new Float64Array(initialNoisePsd);
    const re = new Float64Array(fftSize);
    const im = new Float64Array(fftSize);
    const powerSpec = new Float64Array(numBins);
    const speechCutoffBin = Math.floor((4200 / (this.sampleRate / 2)) * (numBins - 1));

    const totalFrames = Math.floor((sig.length - 1) / hopSize) + 1;
    const framesPerBlock = 200;

    for (let frameIdx = 0; frameIdx < totalFrames; frameIdx++) {
      if (frameIdx % framesPerBlock === 0) {
        if (checkStop && checkStop()) {
          throw new JobStoppedError();
        }
        if (onProgress) {
          const pct = Math.min(
            99,
            Math.round(progressOffset + (frameIdx / totalFrames) * progressSpan)
          );
          onProgress('DENOISE', pct, `Polishing residual noise (${pct}%)…`);
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }

      const start = frameIdx * hopSize;
      im.fill(0);
      for (let i = 0; i < fftSize; i++) {
        const idx = start + i;
        const sample = idx < sig.length ? sig[idx] : 0;
        re[i] = sample * this.sqrtHann[i];
      }
      fft(re, im);

      for (let k = 0; k < numBins; k++) {
        powerSpec[k] = re[k] * re[k] + im[k] * im[k];
      }

      const noisePsd = tracker.update(powerSpec);

      let speechBandSnrSum = 0;
      for (let k = 2; k <= speechCutoffBin; k++) {
        speechBandSnrSum += powerSpec[k] / Math.max(noisePsd[k], 1e-12);
      }
      const avgSpeechBandSnr = speechBandSnrSum / Math.max(1, speechCutoffBin - 1);
      const frameSpeechPresence = Math.max(0, Math.min(1, (avgSpeechBandSnr - 1.4) / 3.8));

      const alphaDD = 0.96;

      for (let k = 0; k < numBins; k++) {
        const nPsd = Math.max(1e-12, noisePsd[k] * overSub);
        const gamma = Math.min(80, powerSpec[k] / nPsd);
        const xiInst = Math.max(0, gamma - 1);
        const xiPrev = prevCleanedPower[k] / nPsd;
        const xi = Math.max(0.005, alphaDD * xiPrev + (1 - alphaDD) * xiInst);

        const v = Math.min(40, (xi / (1 + xi)) * gamma);
        let gainLsa = (xi / (1 + xi)) * Math.exp(0.5 * expIntE1(v));
        if (!Number.isFinite(gainLsa)) gainLsa = gMin;
        gainLsa = Math.max(gMin, Math.min(1.0, gainLsa));

        let finalGain = gainLsa;
        if (k <= speechCutoffBin && k >= 2 && frameSpeechPresence > 0.15) {
          const binSpeech = Math.max(0, Math.min(1, (xi - 0.45) / 2.0)) * frameSpeechPresence;
          const preserveWeight = 0.28 * binSpeech;
          finalGain = Math.pow(gainLsa, 1 - preserveWeight);
        }

        re[k] *= finalGain;
        im[k] *= finalGain;
        prevCleanedPower[k] = re[k] * re[k] + im[k] * im[k];

        if (k > 0 && k < numBins - 1) {
          re[fftSize - k] = re[k];
          im[fftSize - k] = -im[k];
        }
      }

      ifft(re, im);

      for (let i = 0; i < fftSize; i++) {
        const idx = start + i;
        if (idx < sig.length) {
          const w = this.sqrtHann[i];
          out[idx] += re[i] * w;
          winWeight[idx] += w * w;
        }
      }
    }

    for (let i = 0; i < sig.length; i++) {
      const normalized = winWeight[i] > 1e-4 ? out[i] / winWeight[i] : sig[i];
      out[i] = wetMix * normalized + (1 - wetMix) * sig[i];
    }

    return out;
  }

  /**
   * Speech-band VAD-aware pause expander: keeps speech at 1.0x gain and smoothly opens
   * silence/pause gaps with attack/release + hangover so syllable tails never clip.
   */
  applyVoiceExpander(
    sig: Float64Array,
    aggressiveness: number,
    vadFrames?: Float32Array,
    vadFrameSize = 160
  ): Float64Array {
    if (aggressiveness < 0.7 || sig.length === 0) return new Float64Array(sig);
    const out = new Float64Array(sig.length);

    const floorGain =
      aggressiveness >= 0.93
        ? 0.04
        : aggressiveness >= 0.84
        ? 0.22
        : 0.65;

    if (vadFrames && vadFrames.length > 0) {
      const hangFrames = aggressiveness >= 0.93 ? 14 : 18;
      const openThresh = aggressiveness >= 0.93 ? 0.32 : 0.25;
      const openMask = new Float32Array(vadFrames.length);
      let hang = 0;
      for (let f = 0; f < vadFrames.length; f++) {
        if (vadFrames[f] >= openThresh) {
          hang = hangFrames;
          openMask[f] = Math.max(floorGain, Math.min(1.0, 0.35 + vadFrames[f] * 0.65));
          if (vadFrames[f] >= 0.45) openMask[f] = 1.0;
        } else if (hang > 0) {
          openMask[f] = Math.max(floorGain, hang / hangFrames);
          hang--;
        } else {
          openMask[f] = floorGain;
        }
      }

      const lookahead = 2; // 20 ms lookahead
      const attackCoeff = Math.exp(-1 / (0.006 * this.sampleRate));
      const releaseCoeff = Math.exp(-1 / (0.11 * this.sampleRate));
      let smoothedGain = 1.0;

      for (let i = 0; i < sig.length; i++) {
        const fIdx = Math.min(openMask.length - 1, Math.floor(i / vadFrameSize) + lookahead);
        const target = openMask[fIdx];
        smoothedGain =
          target > smoothedGain
            ? attackCoeff * smoothedGain + (1 - attackCoeff) * target
            : releaseCoeff * smoothedGain + (1 - releaseCoeff) * target;
        out[i] = sig[i] * smoothedGain;
      }
      return out;
    }

    return new Float64Array(sig);
  }

  /**
   * Gentle zero-phase vocal warmth (+0.8 dB @ 220 Hz), clarity EQ (+1.6 dB @ 2.8 kHz),
   * and ultrasonic/HF hiss roll-off (~6.4 kHz) so boosting voice never adds sharp hiss.
   */
  applyToneShaping(sig: Float64Array, aggressiveness = 0.88): Float64Array {
    const warmth = makePeakBiquad(220, this.sampleRate, 0.8, 0.8);
    const presence = makePeakBiquad(2800, this.sampleRate, 0.9, 1.6);
    let out = applyZeroPhaseBiquad(applyZeroPhaseBiquad(sig, warmth), presence);
    if (aggressiveness >= 0.84 && this.sampleRate >= 16000) {
      const hfCutoff = aggressiveness >= 0.93 ? 5800 : 6400;
      const deHiss = makeLowPassBiquad(hfCutoff, this.sampleRate, 0.7071);
      out = applyZeroPhaseBiquad(out, deHiss);
    }
    return out;
  }

  /**
   * Active-speech loudness leveling BEFORE fast peak compression + soft limiter (-0.5 dBFS),
   * so the main speaker's voice is loud, clear, and consistent without clipping or boosting pauses.
   */
  applyCompressorAndLimiter(
    sig: Float64Array,
    aggressiveness: number,
    vadFrames?: Float32Array,
    vadFrameSize = 160
  ): Float64Array {
    const out = new Float64Array(sig);

    // 1. Measure true active-speech RMS and bring main voice up cleanly
    const win = Math.floor(0.05 * this.sampleRate);
    const activeRms: number[] = [];
    for (let i = 0; i + win <= out.length; i += win) {
      if (vadFrames && vadFrames.length > 0) {
        const fIdx = Math.min(vadFrames.length - 1, Math.floor((i + win / 2) / vadFrameSize));
        if (vadFrames[fIdx] < 0.52) continue;
      }
      let sum = 0;
      for (let j = 0; j < win; j++) sum += out[i + j] * out[i + j];
      const rms = Math.sqrt(sum / win);
      if (rms > 0.005) activeRms.push(rms);
    }

    if (activeRms.length > 0) {
      activeRms.sort((a, b) => a - b);
      const speechRms = activeRms[Math.floor(activeRms.length * 0.65)];
      const targetRms = aggressiveness >= 0.92 ? 0.15 : aggressiveness >= 0.84 ? 0.142 : 0.11;
      const maxBoostDb = aggressiveness < 0.70 ? 0.0 : aggressiveness < 0.84 ? 4.5 : 11.0;
      const maxBoost = Math.pow(10, maxBoostDb / 20);
      const normGain = Math.min(maxBoost, Math.max(0.85, targetRms / Math.max(speechRms, 1e-4)));
      for (let i = 0; i < out.length; i++) {
        out[i] *= normGain;
      }
    }

    // 2. Transparent vocal peak compressor + soft-knee peak limiter at -0.5 dBFS
    const threshold = 0.40;
    const ratio = 2.8;
    const attack = Math.exp(-1 / (0.003 * this.sampleRate));
    const release = Math.exp(-1 / (0.08 * this.sampleRate));
    const ceiling = 0.944;
    let env = 0;

    for (let i = 0; i < out.length; i++) {
      const absVal = Math.abs(out[i]);
      env = absVal > env ? attack * env + (1 - attack) * absVal : release * env + (1 - release) * absVal;
      if (env > threshold) {
        const compressed = threshold + (env - threshold) / ratio;
        out[i] *= compressed / env;
      }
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
   * Hybrid Neural (GTCRN 16 kHz) + Zero-Phase DSP Enhancement Pipeline.
   */
  async enhance(
    originalSamples: Float64Array,
    aggressiveness: number,
    onProgress?: DenoiseProgressCallback,
    checkStop?: () => boolean
  ): Promise<Float64Array> {
    if (checkStop && checkStop()) throw new JobStoppedError();
    if (originalSamples.length === 0) return new Float64Array(0);

    if (onProgress) onProgress('PROFILING', 15, 'Removing sub-bass rumble and electrical hum…');
    const derumbled = this.removeRumbleAndHum(originalSamples);

    if (checkStop && checkStop()) throw new JobStoppedError();
    if (onProgress) onProgress('PROFILING', 65, 'Profiling noise floor and speaker voice…');

    let working = derumbled;
    let neuralUsed = false;

    // Stage 2: GTCRN (gtcrn_simple.onnx) neural speech isolation at 16 kHz.
    // Balanced (86–88%) and Max Isolation (96%) run 2 clean GTCRN passes so persistent
    // crowd/traffic/room disturbance is suppressed cleanly without cutting the speaker.
    if (this.useNeural && this.sampleRate === 16000) {
      try {
        const passes = aggressiveness >= 0.84 ? 2 : 1;
        const neuralRes = await runGtcrnDenoiser16k(derumbled, {
          passes,
          onProgress: (pct) => {
            if (onProgress) {
              const overall = Math.round(pct * 0.88);
              onProgress('DENOISE', overall, `Neural GTCRN speech isolation (${overall}%)…`);
            }
          },
          checkStop,
        });
        neuralUsed = true;

        const neuralMix =
          aggressiveness >= 0.84
            ? 1.0
            : Math.max(0.15, Math.min(1.0, 0.15 + ((aggressiveness - 0.60) / 0.24) * 0.78));

        if (neuralMix >= 0.999) {
          working = neuralRes.samples;
        } else {
          const blended = new Float64Array(derumbled.length);
          for (let i = 0; i < derumbled.length; i++) {
            blended[i] = neuralMix * neuralRes.samples[i] + (1 - neuralMix) * derumbled[i];
          }
          working = blended;
        }
      } catch (err) {
        if (err instanceof JobStoppedError) throw err;
        console.warn('GTCRN neural stage unavailable, falling back to spectral DSP:', err);
      }
    }

    if (checkStop && checkStop()) throw new JobStoppedError();

    // Compute speech-band VAD from the GTCRN-cleaned waveform
    const { vadFrames, frameSize: vadFrameSize } = this.computeSpeechBandVad(working);

    // Stage 3: Only run broadband spectral subtraction when GTCRN is unavailable;
    // when GTCRN already isolated speech, preserve 100% of voice formants and only
    // polish pauses cleanly with the VAD expander + vocal mastering.
    let denoised = working;
    if (!neuralUsed) {
      const initialNoise = this.estimateInitialNoisePsd(working);
      denoised = await this.enhanceSpectrally(
        working,
        initialNoise,
        aggressiveness,
        onProgress,
        checkStop,
        0,
        100
      );
    } else if (onProgress) {
      onProgress('DENOISE', 96, 'Mastering vocal clarity and loudness…');
    }

    if (checkStop && checkStop()) throw new JobStoppedError();
    const expanded = this.applyVoiceExpander(denoised, aggressiveness, vadFrames, vadFrameSize);
    const shaped = this.applyToneShaping(expanded, aggressiveness);
    const mastered = this.applyCompressorAndLimiter(shaped, aggressiveness, vadFrames, vadFrameSize);

    return mastered;
  }
}
