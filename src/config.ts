import path from 'node:path';

export const PORT = Number(process.env.PORT || 3000);
export const HOST = process.env.HOST || '0.0.0.0';

// Single authoritative upload limit (2 GB default = 2,147,483,648 bytes)
export const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_BYTES || 2 * 1024 * 1024 * 1024);

export const MEDIA_ROOT = path.resolve(process.env.MEDIA_ROOT || path.join(process.cwd(), 'media'));
export const UPLOADS_DIR = path.join(MEDIA_ROOT, 'uploads');
export const WORK_DIR = path.join(MEDIA_ROOT, 'work');
export const OUTPUTS_DIR = path.join(MEDIA_ROOT, 'outputs');
export const THUMBS_DIR = path.join(MEDIA_ROOT, 'thumbs');

export const VIDEO_EXTENSIONS = [
  '.mp4',
  '.mov',
  '.mkv',
  '.webm',
  '.avi',
  '.wmv',
  '.mpeg',
  '.mpg',
  '.3gp',
  '.ogv',
  '.m4v',
  '.flv',
  '.ts',
  '.mts',
  '.m2ts',
] as const;

export const AUDIO_EXTENSIONS = [
  '.mp3',
  '.wav',
  '.m4a',
  '.aac',
  '.flac',
  '.ogg',
  '.oga',
  '.opus',
  '.wma',
  '.aiff',
  '.aif',
  '.amr',
  '.mka',
] as const;

export interface DenoisePreset {
  value: number;
  name: string;
  shortName: string;
  description: string;
}

export const DENOISE_PRESETS: DenoisePreset[] = [
  {
    value: 0.96,
    name: 'Maximum Isolation',
    shortName: 'Max Isolation',
    description: 'Near-silent background. Best for very noisy rooms, traffic, or loud fans.',
  },
  {
    value: 0.88,
    name: 'Balanced (Recommended)',
    shortName: 'Balanced',
    description: 'Removes hum, rumble, hiss and fan noise while keeping the speaker natural.',
  },
  {
    value: 0.76,
    name: 'Gentle',
    shortName: 'Gentle',
    description: 'Reduces steady hiss and electrical hum while leaving room ambience intact.',
  },
  {
    value: 0.60,
    name: 'Off (Transparent)',
    shortName: 'Transparent',
    description: 'Barely touches background noise; mostly applies rumble filter and loudness mastering.',
  },
];

export function resolvePreset(aggressiveness: number): DenoisePreset {
  let closest = DENOISE_PRESETS[1];
  let bestDiff = Infinity;
  for (const preset of DENOISE_PRESETS) {
    const diff = Math.abs(preset.value - aggressiveness);
    if (diff < bestDiff) {
      bestDiff = diff;
      closest = preset;
    }
  }
  return closest;
}

export function classifyExtension(filename: string, mimeType?: string): 'video' | 'audio' | null {
  const ext = path.extname(filename).toLowerCase();
  if ((VIDEO_EXTENSIONS as readonly string[]).includes(ext)) return 'video';
  if ((AUDIO_EXTENSIONS as readonly string[]).includes(ext)) return 'audio';
  if (mimeType?.startsWith('video/')) return 'video';
  if (mimeType?.startsWith('audio/')) return 'audio';
  return null;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, idx);
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

export function formatDuration(seconds: number | null | undefined): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return '—';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}
