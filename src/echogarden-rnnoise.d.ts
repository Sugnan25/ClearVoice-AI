declare module '@echogarden/rnnoise-wasm' {
  export interface RNNoiseWasmModule {
    HEAPF32: Float32Array;
    _rnnoise_get_frame_size(): number;
    _rnnoise_create(model: number): number;
    _rnnoise_destroy(state: number): void;
    _rnnoise_process_frame(state: number, outPtr: number, inPtr: number): number;
    _malloc(bytes: number): number;
    _free(ptr: number): void;
  }

  export default function createRNNoise(moduleArg?: Record<string, unknown>): Promise<RNNoiseWasmModule>;
}
