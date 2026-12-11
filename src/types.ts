export type TaskStatus = 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED' | 'STOPPED';

export type TaskKind = 'video' | 'audio';

export type ProcessingStage =
  | 'QUEUED'
  | 'DECODE'
  | 'PROFILING'
  | 'DENOISE'
  | 'INTEGRITY'
  | 'PACKAGING'
  | 'DONE';

export interface BandReport {
  id: string;
  label: string;
  rangeLabel: string;
  beforeDb: number;
  afterDb: number;
  changeDb: number;
}

export interface IntegrityReport {
  analyzedSeconds: number;
  sufficientLength: boolean;
  isSilent: boolean;
  hasNoiseGaps: boolean;
  refusalReason: string | null;
  noiseFloorBeforeDb: number | null;
  noiseFloorAfterDb: number | null;
  noiseDropDb: number | null;
  pitchAgreementPct: number | null;
  voicedFramesCount: number;
  speechDistortionPct: number | null;
  bands: BandReport[];
  waveformBefore: number[];
  waveformAfter: number[];
}

export interface TaskMetrics {
  inputKind: TaskKind;
  sampleRate: number;
  durationSec: number;
  noiseFloorBeforeDb: number | null;
  noiseFloorAfterDb: number | null;
  noiseReductionDb: number | null;
  speechDistortionPct: number | null;
  pitchAgreementPct: number | null;
  integrity: IntegrityReport | null;
}

export interface ProcessingTask {
  id: string;
  title: string;
  originalFilename: string;
  kind: TaskKind;
  status: TaskStatus;
  stage: ProcessingStage;
  progress: number;
  statusMessage: string;
  aggressiveness: number;
  presetName: string;
  fileSizeBytes: number;
  durationSec: number | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  stopRequested: boolean;
  workerActive: boolean;
  errorMessage: string | null;
  // Relative paths inside MEDIA_ROOT
  inputMediaRelPath: string | null;
  thumbnailRelPath: string | null;
  originalWavRelPath: string | null;
  outputVideoRelPath: string | null;
  outputAudioRelPath: string | null;
  outputAudioMp3RelPath: string | null;
  metrics: TaskMetrics | null;
}
