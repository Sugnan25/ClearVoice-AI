import path from 'node:path';
import { OUTPUTS_DIR, THUMBS_DIR, WORK_DIR, resolvePreset } from '../config.js';
import { clearPartialOutputs, getTask, safeJoinMedia, updateTask } from '../store.js';
import { SpeechEnhancementEngine } from './denoiseEngine.js';
import {
  JobStoppedError,
  encodeMp3FromWav,
  extractAudio16kWav,
  extractThumbnail,
  probeMedia,
  readWavPcm16,
  remuxVideoWithAudio,
  writeWavPcm16,
} from './ffmpegUtils.js';
import { measureQuality } from './integrity.js';

export function enqueueTask(taskId: string): void {
  // Run asynchronously on the next tick so HTTP upload response returns immediately
  setImmediate(() => {
    void runPipeline(taskId);
  });
}

async function runPipeline(taskId: string): Promise<void> {
  const initialTask = getTask(taskId);
  if (!initialTask) return;

  const checkStop = (): boolean => {
    const current = getTask(taskId);
    return !current || current.stopRequested;
  };

  if (checkStop()) {
    clearPartialOutputs(initialTask);
    updateTask(taskId, {
      status: 'STOPPED',
      workerActive: false,
      statusMessage: 'Stopped before processing began.',
    });
    return;
  }

  const preset = resolvePreset(initialTask.aggressiveness);
  updateTask(taskId, {
    status: 'PROCESSING',
    stage: 'DECODE',
    progress: 5,
    workerActive: true,
    errorMessage: null,
    presetName: preset.name,
    statusMessage:
      initialTask.kind === 'video'
        ? 'Extracting 16 kHz mono audio track…'
        : 'Decoding audio to 16 kHz mono PCM…',
  });

  const inputFullPath = safeJoinMedia(initialTask.inputMediaRelPath);
  if (!inputFullPath) {
    updateTask(taskId, {
      status: 'FAILED',
      workerActive: false,
      errorMessage: 'Source media file is missing or invalid.',
      statusMessage: 'Source media file is missing.',
    });
    return;
  }

  const origWavRel = path.posix.join('work', `${taskId}_orig.wav`);
  const cleanWavRel = path.posix.join('outputs', `${taskId}_clean.wav`);
  const origWavFull = safeJoinMedia(origWavRel)!;
  const cleanWavFull = safeJoinMedia(cleanWavRel)!;

  try {
    // 1. Probe & Decode
    const probe = await probeMedia(inputFullPath);
    if (!probe.hasAudio) {
      throw new Error('The uploaded file does not contain an audio stream to enhance.');
    }
    const effectiveKind = probe.hasVideo ? 'video' : 'audio';
    updateTask(taskId, {
      kind: effectiveKind,
      durationSec: probe.durationSec || null,
    });

    if (effectiveKind === 'video' && !initialTask.thumbnailRelPath) {
      const thumbRel = path.posix.join('thumbs', `${taskId}.png`);
      const thumbFull = path.join(THUMBS_DIR, `${taskId}.png`);
      const ok = await extractThumbnail(inputFullPath, thumbFull);
      if (ok) {
        updateTask(taskId, { thumbnailRelPath: thumbRel });
      }
    }

    if (checkStop()) throw new JobStoppedError();

    await extractAudio16kWav(inputFullPath, origWavFull, checkStop);
    updateTask(taskId, {
      originalWavRelPath: origWavRel,
      stage: 'PROFILING',
      progress: 18,
      statusMessage: 'Profiling noise floor and speaker frequencies…',
    });

    const { samples: origSamples, sampleRate } = readWavPcm16(origWavFull);
    if (checkStop()) throw new JobStoppedError();

    // 2. Hybrid Neural (GTCRN) + DSP Speech Enhancement
    const engine = new SpeechEnhancementEngine(sampleRate);
    const enhancedSamples = await engine.enhance(
      origSamples,
      initialTask.aggressiveness,
      (stage, pct, msg) => {
        const overall =
          stage === 'PROFILING'
            ? 18 + Math.round((pct / 100) * 12) // 18..30
            : 30 + Math.round((pct / 100) * 48); // 30..78
        updateTask(taskId, {
          stage,
          progress: overall,
          statusMessage: msg,
        });
      },
      checkStop
    );

    if (checkStop()) throw new JobStoppedError();

    // 3. Write Lossless 16 kHz Mono WAV Master
    writeWavPcm16(cleanWavFull, enhancedSamples, sampleRate);
    updateTask(taskId, {
      outputAudioRelPath: cleanWavRel,
      stage: 'INTEGRITY',
      progress: 82,
      statusMessage: 'Computing before/after spectral integrity evidence…',
    });

    // 4. Integrity Report (read-only & non-failing, analyzed at 16 kHz)
    let integrity = null;
    try {
      integrity = measureQuality(origSamples, enhancedSamples, sampleRate);
    } catch (err) {
      console.warn(`Integrity analysis skipped for ${taskId}:`, err);
    }

    if (checkStop()) throw new JobStoppedError();

    // 5. Packaging: remux video (-c:v copy with safe fallback) or encode MP3 for audio-only
    updateTask(taskId, {
      stage: 'PACKAGING',
      progress: 88,
      statusMessage:
        effectiveKind === 'video'
          ? 'Remuxing enhanced audio into video stream…'
          : 'Encoding MP3 distribution copy from lossless WAV master…',
    });

    let outVideoRel: string | null = null;
    let outMp3Rel: string | null = null;

    if (effectiveKind === 'video') {
      const origExt = path.extname(initialTask.originalFilename).toLowerCase();
      const targetExt = origExt === '.webm' || origExt === '.ogv' || origExt === '.mkv' ? origExt : '.mp4';
      const outVideoFull = path.join(OUTPUTS_DIR, `${taskId}_clean${targetExt}`);
      const actualOutVideoFull = await remuxVideoWithAudio(inputFullPath, cleanWavFull, outVideoFull, checkStop);
      outVideoRel = path.posix.join('outputs', path.basename(actualOutVideoFull));
    } else {
      outMp3Rel = path.posix.join('outputs', `${taskId}_clean.mp3`);
      const outMp3Full = path.join(OUTPUTS_DIR, `${taskId}_clean.mp3`);
      await encodeMp3FromWav(cleanWavFull, outMp3Full, checkStop);
    }

    if (checkStop()) throw new JobStoppedError();

    updateTask(taskId, {
      status: 'COMPLETED',
      stage: 'DONE',
      progress: 100,
      workerActive: false,
      completedAt: new Date().toISOString(),
      outputVideoRelPath: outVideoRel,
      outputAudioMp3RelPath: outMp3Rel,
      statusMessage: 'Enhancement complete.',
      metrics: {
        inputKind: effectiveKind,
        sampleRate,
        durationSec: origSamples.length / sampleRate,
        noiseFloorBeforeDb: integrity?.noiseFloorBeforeDb ?? null,
        noiseFloorAfterDb: integrity?.noiseFloorAfterDb ?? null,
        noiseReductionDb: integrity?.noiseDropDb ?? null,
        speechDistortionPct: integrity?.speechDistortionPct ?? null,
        pitchAgreementPct: integrity?.pitchAgreementPct ?? null,
        integrity,
      },
    });
  } catch (err) {
    const current = getTask(taskId);
    if (err instanceof JobStoppedError || current?.stopRequested) {
      if (current) clearPartialOutputs(current);
      updateTask(taskId, {
        status: 'STOPPED',
        workerActive: false,
        stopRequested: false,
        statusMessage: 'Stopped by user. Partial outputs removed.',
      });
      return;
    }

    const message = err instanceof Error ? err.message : 'Unexpected processing error.';
    console.error(`Pipeline failed for task ${taskId}:`, err);
    if (current) clearPartialOutputs(current);
    updateTask(taskId, {
      status: 'FAILED',
      workerActive: false,
      errorMessage: message,
      statusMessage: 'Processing failed.',
    });
  }
}

// Keep WORK_DIR referenced so directory creation contract is clear
export const _workDirRef = WORK_DIR;
