import fs from 'node:fs';
import path from 'node:path';
import sherpaOnnx from 'sherpa-onnx-node';
import { JobStoppedError } from './ffmpegUtils.js';

const { OnlineSpeechDenoiser } = sherpaOnnx;
type OnlineSpeechDenoiserInstance = InstanceType<typeof OnlineSpeechDenoiser>;

const MODEL_REL_PATH = path.join('models', 'gtcrn_simple.onnx');

export function resolveGtcrnModelPath(): string {
  const candidates = [
    process.env.GTCRN_MODEL_PATH,
    path.resolve(process.cwd(), MODEL_REL_PATH),
    path.resolve(import.meta.dirname ?? process.cwd(), '..', '..', MODEL_REL_PATH),
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) {
      return p;
    }
  }
  throw new Error(`GTCRN model file not found (expected ${MODEL_REL_PATH}).`);
}

export interface NeuralDenoiseResult {
  samples: Float64Array;
  sampleRate: number;
}

async function runSingleGtcrnPass(
  denoiser: OnlineSpeechDenoiserInstance,
  input16k: Float64Array,
  sampleRate: number,
  onProgress?: (pct: number) => void,
  checkStop?: () => boolean
): Promise<Float64Array> {
  denoiser.reset();
  const out = new Float64Array(input16k.length);
  const chunkSize = 16000; // 1 second chunks at 16 kHz for responsive stop & live progress
  let outOffset = 0;

  for (let pos = 0; pos < input16k.length; pos += chunkSize) {
    if (checkStop && checkStop()) {
      throw new JobStoppedError();
    }
    const end = Math.min(input16k.length, pos + chunkSize);
    const chunk = new Float32Array(end - pos);
    for (let i = 0; i < chunk.length; i++) {
      chunk[i] = input16k[pos + i];
    }

    const res = denoiser.run({ samples: chunk, sampleRate });
    if (res.samples.length > 0 && outOffset < out.length) {
      const take = Math.min(res.samples.length, out.length - outOffset);
      for (let i = 0; i < take; i++) {
        out[outOffset + i] = res.samples[i];
      }
      outOffset += take;
    }

    if (onProgress) {
      onProgress(Math.min(98, Math.round((end / input16k.length) * 100)));
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  if (checkStop && checkStop()) {
    throw new JobStoppedError();
  }

  const flushed = denoiser.flush();
  if (flushed.samples.length > 0 && outOffset < out.length) {
    const take = Math.min(flushed.samples.length, out.length - outOffset);
    for (let i = 0; i < take; i++) {
      out[outOffset + i] = flushed.samples[i];
    }
  }

  return out;
}

/**
 * Runs GTCRN (Grouped Temporal Convolutional Recurrent Network, ICASSP 2024)
 * via sherpa-onnx-node's streaming denoiser at 16 kHz.
 */
export async function runGtcrnDenoiser16k(
  input16k: Float64Array,
  options?: {
    passes?: number;
    onProgress?: (pct: number) => void;
    checkStop?: () => boolean;
  }
): Promise<NeuralDenoiseResult> {
  const sampleRate = 16000;
  if (input16k.length === 0) {
    return { samples: new Float64Array(0), sampleRate };
  }

  const modelPath = resolveGtcrnModelPath();
  const denoiser = new OnlineSpeechDenoiser({
    model: {
      gtcrn: { model: modelPath },
      numThreads: 2,
      debug: 0,
      provider: 'cpu',
    },
  });

  const passes = Math.max(1, Math.min(2, options?.passes ?? 1));
  let current = input16k;

  for (let p = 0; p < passes; p++) {
    const passStart = (p / passes) * 100;
    const passSpan = 100 / passes;
    current = await runSingleGtcrnPass(
      denoiser,
      current,
      sampleRate,
      options?.onProgress
        ? (pct) => options.onProgress!(Math.min(99, Math.round(passStart + (pct / 100) * passSpan)))
        : undefined,
      options?.checkStop
    );
  }

  return { samples: current, sampleRate };
}
