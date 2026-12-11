declare module 'sherpa-onnx-node' {
  export interface GtcrnModelConfig {
    model?: string;
  }

  export interface SpeechDenoiserModelConfig {
    gtcrn?: GtcrnModelConfig;
    numThreads?: number;
    debug?: boolean | number;
    provider?: string;
  }

  export interface SpeechDenoiserConfig {
    model?: SpeechDenoiserModelConfig;
  }

  export interface AudioProcessRequest {
    samples: Float32Array;
    sampleRate: number;
    enableExternalBuffer?: boolean;
  }

  export interface GeneratedAudio {
    samples: Float32Array;
    sampleRate: number;
  }

  export class OfflineSpeechDenoiser {
    readonly sampleRate: number;
    constructor(config: SpeechDenoiserConfig);
    run(req: AudioProcessRequest): GeneratedAudio;
  }

  export class OnlineSpeechDenoiser {
    readonly sampleRate: number;
    readonly frameShiftInSamples: number;
    constructor(config: SpeechDenoiserConfig);
    run(req: AudioProcessRequest): GeneratedAudio;
    flush(enableExternalBuffer?: boolean): GeneratedAudio;
    reset(): void;
  }

  const sherpaOnnx: {
    OfflineSpeechDenoiser: typeof OfflineSpeechDenoiser;
    OnlineSpeechDenoiser: typeof OnlineSpeechDenoiser;
  };

  export default sherpaOnnx;
}
