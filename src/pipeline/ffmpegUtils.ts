import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export class JobStoppedError extends Error {
  constructor(message = 'Job stopped by user') {
    super(message);
    this.name = 'JobStoppedError';
  }
}

export interface MediaProbeResult {
  durationSec: number;
  hasAudio: boolean;
  hasVideo: boolean;
  videoCodec: string | null;
  audioCodec: string | null;
}

export function runCommand(
  cmd: string,
  args: string[],
  checkStop?: () => boolean
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let stopped = false;

    const timer = checkStop
      ? setInterval(() => {
          if (checkStop() && !stopped) {
            stopped = true;
            child.kill('SIGTERM');
          }
        }, 250)
      : null;

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf-8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf-8');
    });

    child.on('error', (err) => {
      if (timer) clearInterval(timer);
      reject(err);
    });

    child.on('close', (code) => {
      if (timer) clearInterval(timer);
      if (stopped) {
        reject(new JobStoppedError());
        return;
      }
      if (code !== 0) {
        reject(new Error(`${cmd} exited with code ${code}: ${stderr.slice(-600)}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

export async function probeMedia(inputPath: string): Promise<MediaProbeResult> {
  const { stdout } = await runCommand('ffprobe', [
    '-v',
    'quiet',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    inputPath,
  ]);
  const data = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: Array<{ codec_type?: string; codec_name?: string; duration?: string }>;
  };

  const streams = data.streams || [];
  const audioStream = streams.find((s) => s.codec_type === 'audio');
  const videoStream = streams.find((s) => s.codec_type === 'video');
  const rawDuration =
    Number(data.format?.duration) ||
    Number(audioStream?.duration) ||
    Number(videoStream?.duration) ||
    0;

  return {
    durationSec: Number.isFinite(rawDuration) ? rawDuration : 0,
    hasAudio: Boolean(audioStream),
    hasVideo: Boolean(videoStream),
    videoCodec: videoStream?.codec_name ?? null,
    audioCodec: audioStream?.codec_name ?? null,
  };
}

export async function extractAudio16kWav(
  inputPath: string,
  outputWavPath: string,
  checkStop?: () => boolean
): Promise<void> {
  await runCommand(
    'ffmpeg',
    [
      '-y',
      '-i',
      inputPath,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      'pcm_s16le',
      outputWavPath,
    ],
    checkStop
  );
}

export async function extractThumbnail(inputVideoPath: string, outputPngPath: string): Promise<boolean> {
  try {
    await runCommand('ffmpeg', [
      '-y',
      '-ss',
      '00:00:01',
      '-i',
      inputVideoPath,
      '-vframes',
      '1',
      '-vf',
      'scale=640:-2',
      outputPngPath,
    ]);
    return fs.existsSync(outputPngPath);
  } catch {
    try {
      await runCommand('ffmpeg', [
        '-y',
        '-i',
        inputVideoPath,
        '-vframes',
        '1',
        '-vf',
        'scale=640:-2',
        outputPngPath,
      ]);
      return fs.existsSync(outputPngPath);
    } catch {
      return false;
    }
  }
}

export async function remuxVideoWithAudio(
  inputVideoPath: string,
  cleanWavPath: string,
  outputVideoPath: string,
  checkStop?: () => boolean
): Promise<void> {
  const ext = path.extname(outputVideoPath).toLowerCase();
  let audioArgs: string[];
  if (ext === '.webm') {
    audioArgs = ['-c:a', 'libopus', '-b:a', '128k'];
  } else if (ext === '.ogv') {
    audioArgs = ['-c:a', 'libvorbis', '-q:a', '5'];
  } else {
    audioArgs = ['-c:a', 'aac', '-b:a', '192k'];
  }

  await runCommand(
    'ffmpeg',
    [
      '-y',
      '-i',
      inputVideoPath,
      '-i',
      cleanWavPath,
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-c:v',
      'copy',
      ...audioArgs,
      '-movflags',
      '+faststart',
      '-shortest',
      outputVideoPath,
    ],
    checkStop
  );
}

export async function encodeMp3FromWav(
  cleanWavPath: string,
  outputMp3Path: string,
  checkStop?: () => boolean
): Promise<void> {
  await runCommand(
    'ffmpeg',
    ['-y', '-i', cleanWavPath, '-c:a', 'libmp3lame', '-b:a', '128k', outputMp3Path],
    checkStop
  );
}

export function readWavPcm16(wavPath: string): { samples: Float64Array; sampleRate: number } {
  const buf = fs.readFileSync(wavPath);
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') {
    throw new Error('Invalid WAV file');
  }
  const sampleRate = buf.readUInt32LE(24);

  // Locate the 'data' chunk dynamically (FFmpeg sometimes writes LIST/INFO chunks before data)
  let offset = 12;
  let dataOffset = -1;
  let dataSize = 0;
  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    if (chunkId === 'data') {
      dataOffset = offset + 8;
      dataSize = Math.min(chunkSize, buf.length - dataOffset);
      break;
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }

  if (dataOffset < 0) {
    throw new Error('WAV data chunk not found');
  }

  const numSamples = Math.floor(dataSize / 2);
  const samples = new Float64Array(numSamples);
  for (let i = 0; i < numSamples; i++) {
    samples[i] = buf.readInt16LE(dataOffset + i * 2) / 32768.0;
  }
  return { samples, sampleRate };
}

export function writeWavPcm16(wavPath: string, samples: Float64Array, sampleRate = 16000): void {
  const numSamples = samples.length;
  const dataSize = numSamples * 2;
  const buf = Buffer.allocUnsafe(44 + dataSize);

  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // PCM fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM format = 1
  buf.writeUInt16LE(1, 22); // Mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // Byte rate
  buf.writeUInt16LE(2, 32); // Block align
  buf.writeUInt16LE(16, 34); // Bits per sample
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < numSamples; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    const intVal = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, intVal)), 44 + i * 2);
  }

  fs.writeFileSync(wavPath, buf);
}
