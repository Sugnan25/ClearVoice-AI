import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import ffmpegStatic from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';

function pickExistingExecutable(candidates: Array<string | null | undefined>): string | null {
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      try {
        fs.chmodSync(candidate, 0o755);
      } catch {
        // ignore chmod errors on read-only mounts
      }
      return candidate;
    }
  }
  return null;
}

function getFfmpegBin(): string {
  const bundledStatic =
    typeof ffmpegStatic === 'string'
      ? ffmpegStatic
      : (ffmpegStatic as unknown as { default?: string | null })?.default;
  const bundledInstaller =
    typeof ffmpegInstaller?.path === 'string'
      ? ffmpegInstaller.path
      : (ffmpegInstaller as unknown as { default?: { path?: string } })?.default?.path;

  return (
    pickExistingExecutable([
      process.env.FFMPEG_PATH,
      bundledStatic,
      bundledInstaller,
      path.join(process.cwd(), 'node_modules', 'ffmpeg-static', 'ffmpeg'),
      path.join(process.cwd(), 'node_modules', '@ffmpeg-installer', 'linux-x64', 'ffmpeg'),
      '/usr/bin/ffmpeg',
      '/usr/local/bin/ffmpeg',
    ]) || 'ffmpeg'
  );
}

function getFfprobeBin(): string | null {
  const bundledFfprobe =
    typeof ffprobeStatic?.path === 'string'
      ? ffprobeStatic.path
      : (ffprobeStatic as unknown as { default?: { path?: string } })?.default?.path;

  return pickExistingExecutable([
    process.env.FFPROBE_PATH,
    bundledFfprobe,
    path.join(process.cwd(), 'node_modules', 'ffprobe-static', 'bin', 'linux', 'x64', 'ffprobe'),
    '/usr/bin/ffprobe',
    '/usr/local/bin/ffprobe',
  ]);
}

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
      if (stderr.length > 32768) {
        stderr = stderr.slice(-16384);
      }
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

function probeViaFfmpegStderr(inputPath: string): Promise<MediaProbeResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(getFfmpegBin(), ['-hide_banner', '-i', inputPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf-8');
      if (stderr.length > 32768) stderr = stderr.slice(-16384);
    });
    child.on('error', (err) => reject(err));
    child.on('close', () => {
      if (!/Input #0/i.test(stderr)) {
        reject(new Error('Could not inspect the uploaded media file (unrecognized or corrupt media).'));
        return;
      }
      let durationSec = 0;
      const durMatch = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
      if (durMatch) {
        durationSec =
          Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3]);
      }
      const videoMatch = /Stream #\d+:\d+[^:]*:\s*Video:\s*([^\s(,]+)/i.exec(stderr);
      const isAttachedPic = /Video:[^\n]*\(attached pic\)/i.test(stderr);
      const audioMatch = /Stream #\d+:\d+[^:]*:\s*Audio:\s*([^\s(,]+)/i.exec(stderr);

      resolve({
        durationSec: Number.isFinite(durationSec) ? durationSec : 0,
        hasAudio: Boolean(audioMatch),
        hasVideo: Boolean(videoMatch) && !isAttachedPic,
        videoCodec: videoMatch && !isAttachedPic ? videoMatch[1] : null,
        audioCodec: audioMatch ? audioMatch[1] : null,
      });
    });
  });
}

export async function probeMedia(inputPath: string): Promise<MediaProbeResult> {
  const ffprobeBin = getFfprobeBin();
  if (ffprobeBin) {
    try {
      const { stdout } = await runCommand(ffprobeBin, [
        '-v',
        'quiet',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        inputPath,
      ]);
      const data = JSON.parse(stdout || '{}') as {
        format?: { duration?: string };
        streams?: Array<{
          codec_type?: string;
          codec_name?: string;
          duration?: string;
          disposition?: { attached_pic?: number };
        }>;
      };
      const streams = data.streams || [];
      const audioStream = streams.find((s) => s.codec_type === 'audio');
      const videoStream = streams.find(
        (s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1
      );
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
    } catch {
      // Fall back to ffmpeg -i inspection if ffprobe fails or is unavailable
    }
  }
  return probeViaFfmpegStderr(inputPath);
}

export async function extractAudio16kWav(
  inputPath: string,
  outputWavPath: string,
  checkStop?: () => boolean,
  sampleRate = 16000
): Promise<void> {
  const sr = String(sampleRate);
  try {
    await runCommand(
      getFfmpegBin(),
      [
        '-y',
        '-err_detect',
        'ignore_err',
        '-i',
        inputPath,
        '-map',
        '0:a:0',
        '-vn',
        '-sn',
        '-dn',
        '-ac',
        '1',
        '-ar',
        sr,
        '-c:a',
        'pcm_s16le',
        outputWavPath,
      ],
      checkStop
    );
  } catch (err) {
    if (err instanceof JobStoppedError) throw err;
    // Retry without explicit stream index in case container layout differs
    await runCommand(
      getFfmpegBin(),
      [
        '-y',
        '-err_detect',
        'ignore_err',
        '-i',
        inputPath,
        '-vn',
        '-sn',
        '-dn',
        '-ac',
        '1',
        '-ar',
        sr,
        '-c:a',
        'pcm_s16le',
        outputWavPath,
      ],
      checkStop
    );
  }
}

export async function extractAudio48kWav(
  inputPath: string,
  outputWavPath: string,
  checkStop?: () => boolean
): Promise<void> {
  await extractAudio16kWav(inputPath, outputWavPath, checkStop, 48000);
}

export async function extractThumbnail(inputVideoPath: string, outputPngPath: string): Promise<boolean> {
  try {
    await runCommand(getFfmpegBin(), [
      '-y',
      '-ss',
      '00:00:01',
      '-i',
      inputVideoPath,
      '-map',
      '0:V:0',
      '-vframes',
      '1',
      '-vf',
      'scale=640:-2',
      outputPngPath,
    ]);
    return fs.existsSync(outputPngPath);
  } catch {
    try {
      await runCommand(getFfmpegBin(), [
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

function buildAudioEncodeArgs(ext: string): string[] {
  if (ext === '.webm') {
    return ['-c:a', 'libopus', '-ar', '48000', '-ac', '1', '-b:a', '128k'];
  }
  if (ext === '.ogv') {
    return ['-c:a', 'libvorbis', '-ar', '48000', '-ac', '1', '-q:a', '5'];
  }
  return ['-c:a', 'aac', '-ar', '48000', '-ac', '1', '-b:a', '160k'];
}

function buildVideoReencodeArgs(ext: string): string[] {
  if (ext === '.webm') {
    return ['-c:v', 'libvpx', '-crf', '24', '-b:v', '1M', '-pix_fmt', 'yuv420p'];
  }
  if (ext === '.ogv') {
    return ['-c:v', 'libtheora', '-q:v', '6'];
  }
  return [
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '20',
    '-pix_fmt',
    'yuv420p',
    '-vf',
    'scale=trunc(iw/2)*2:trunc(ih/2)*2',
  ];
}

export async function remuxVideoWithAudio(
  inputVideoPath: string,
  cleanWavPath: string,
  outputVideoPath: string,
  checkStop?: () => boolean
): Promise<string> {
  const ext = path.extname(outputVideoPath).toLowerCase();
  const audioArgs = buildAudioEncodeArgs(ext);
  const faststartArgs = ext === '.mp4' || ext === '.mov' || ext === '.m4v' ? ['-movflags', '+faststart'] : [];

  // Attempt 1: fast lossless video stream copy (-c:v copy)
  try {
    await runCommand(
      getFfmpegBin(),
      [
        '-y',
        '-fflags',
        '+genpts',
        '-i',
        inputVideoPath,
        '-i',
        cleanWavPath,
        '-map',
        '0:V:0',
        '-map',
        '1:a:0',
        '-c:v',
        'copy',
        ...audioArgs,
        ...faststartArgs,
        '-shortest',
        outputVideoPath,
      ],
      checkStop
    );
    return outputVideoPath;
  } catch (copyErr) {
    if (copyErr instanceof JobStoppedError) throw copyErr;
    if (checkStop && checkStop()) throw new JobStoppedError();
    console.warn(`Video stream-copy remux failed (${ext}), falling back to safe re-encode:`, copyErr);
  }

  // Attempt 2: re-encode video cleanly into target container (handles WMV, AVI, odd codecs, broken DTS/PTS)
  try {
    const videoArgs = buildVideoReencodeArgs(ext);
    await runCommand(
      getFfmpegBin(),
      [
        '-y',
        '-err_detect',
        'ignore_err',
        '-fflags',
        '+genpts',
        '-i',
        inputVideoPath,
        '-i',
        cleanWavPath,
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        ...videoArgs,
        ...audioArgs,
        ...faststartArgs,
        '-shortest',
        outputVideoPath,
      ],
      checkStop
    );
    return outputVideoPath;
  } catch (reencodeErr) {
    if (reencodeErr instanceof JobStoppedError) throw reencodeErr;
    if (checkStop && checkStop()) throw new JobStoppedError();
    if (ext === '.mp4') throw reencodeErr;
  }

  // Attempt 3: final universal fallback to H.264 + AAC .mp4
  const mp4Path = outputVideoPath.replace(/\.[^.]+$/, '.mp4');
  await runCommand(
    getFfmpegBin(),
    [
      '-y',
      '-err_detect',
      'ignore_err',
      '-fflags',
      '+genpts',
      '-i',
      inputVideoPath,
      '-i',
      cleanWavPath,
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      ...buildVideoReencodeArgs('.mp4'),
      ...buildAudioEncodeArgs('.mp4'),
      '-movflags',
      '+faststart',
      '-shortest',
      mp4Path,
    ],
    checkStop
  );
  return mp4Path;
}

export async function encodeMp3FromWav(
  cleanWavPath: string,
  outputMp3Path: string,
  checkStop?: () => boolean
): Promise<void> {
  await runCommand(
    getFfmpegBin(),
    ['-y', '-i', cleanWavPath, '-c:a', 'libmp3lame', '-b:a', '128k', outputMp3Path],
    checkStop
  );
}

export function readWavPcm16(wavPath: string): { samples: Float64Array; sampleRate: number } {
  const buf = fs.readFileSync(wavPath);
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Invalid WAV file');
  }

  let sampleRate = 16000;
  let foundFmt = false;
  let offset = 12;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    if (chunkId === 'fmt ' && offset + 24 <= buf.length) {
      sampleRate = buf.readUInt32LE(offset + 12);
      foundFmt = true;
    } else if (chunkId === 'data') {
      dataOffset = offset + 8;
      dataSize = Math.min(chunkSize, buf.length - dataOffset);
      if (foundFmt) break;
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }

  if (!foundFmt || sampleRate <= 0) {
    throw new Error('WAV format header not found or invalid sample rate');
  }
  if (dataOffset < 0 || dataSize < 2) {
    throw new Error('No decodable audio samples found in the extracted audio track.');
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
