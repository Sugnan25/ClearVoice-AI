import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import {
  AUDIO_EXTENSIONS,
  DENOISE_PRESETS,
  HOST,
  MAX_UPLOAD_BYTES,
  PORT,
  UPLOADS_DIR,
  VIDEO_EXTENSIONS,
  classifyExtension,
  formatBytes,
  formatDuration,
  resolvePreset,
} from './src/config.js';
import { buildPortableAppZip } from './src/portableAppBuilder.js';
import { enqueueTask } from './src/pipeline/taskExecutor.js';
import {
  clearPartialOutputs,
  createTask,
  deleteTaskAndFiles,
  ensureMediaDirs,
  getTask,
  listTasks,
  safeJoinMedia,
  safeUnlinkMedia,
  updateTask,
} from './src/store.js';
import type { ProcessingTask } from './src/types.js';

ensureMediaDirs();

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(process.cwd(), 'views'));

app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static(path.join(process.cwd(), 'public')));

// Stream uploads directly to disk (2 GB cap, never buffered in RAM)
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    cb(null, UPLOADS_DIR);
  },
  filename: (_req, file, cb) => {
    const id = crypto.randomUUID();
    const ext = path.extname(file.originalname).toLowerCase().replace(/[^a-z0-9.]/g, '');
    cb(null, `${id}${ext || '.bin'}`);
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
  },
});

function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    '.mp4': 'video/mp4',
    '.mov': 'video/quicktime',
    '.mkv': 'video/x-matroska',
    '.webm': 'video/webm',
    '.avi': 'video/x-msvideo',
    '.wmv': 'video/x-ms-wmv',
    '.mpeg': 'video/mpeg',
    '.mpg': 'video/mpeg',
    '.3gp': 'video/3gpp',
    '.ogv': 'video/ogg',
    '.m4v': 'video/x-m4v',
    '.flv': 'video/x-flv',
    '.ts': 'video/mp2t',
    '.mts': 'video/mp2t',
    '.m2ts': 'video/mp2t',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.m4a': 'audio/mp4',
    '.aac': 'audio/aac',
    '.flac': 'audio/flac',
    '.ogg': 'audio/ogg',
    '.oga': 'audio/ogg',
    '.opus': 'audio/opus',
    '.wma': 'audio/x-ms-wma',
    '.aiff': 'audio/aiff',
    '.aif': 'audio/aiff',
    '.amr': 'audio/amr',
    '.mka': 'audio/x-matroska',
    '.png': 'image/png',
  };
  return map[ext] || 'application/octet-stream';
}

function createAndEnqueueTask(params: {
  taskId: string;
  originalFilename: string;
  storedFilename: string;
  kind: 'video' | 'audio';
  fileSizeBytes: number;
  rawAggressiveness: unknown;
}): ProcessingTask {
  const rawAgg = Number(params.rawAggressiveness ?? 0.88);
  const aggressiveness = Number.isFinite(rawAgg)
    ? Math.max(0.55, Math.min(0.98, rawAgg))
    : 0.88;
  const preset = resolvePreset(aggressiveness);
  const title =
    path.basename(params.originalFilename, path.extname(params.originalFilename)) || 'Untitled Recording';

  const task: ProcessingTask = {
    id: params.taskId,
    title,
    originalFilename: params.originalFilename,
    kind: params.kind,
    status: 'PENDING',
    stage: 'QUEUED',
    progress: 0,
    statusMessage: 'Queued for processing…',
    aggressiveness,
    presetName: preset.name,
    fileSizeBytes: params.fileSizeBytes,
    durationSec: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    completedAt: null,
    stopRequested: false,
    workerActive: true,
    errorMessage: null,
    inputMediaRelPath: path.posix.join('uploads', params.storedFilename),
    thumbnailRelPath: null,
    originalWavRelPath: null,
    outputVideoRelPath: null,
    outputAudioRelPath: null,
    outputAudioMp3RelPath: null,
    metrics: null,
  };

  createTask(task);
  enqueueTask(task.id);
  return task;
}

function serializeTaskStatus(task: ProcessingTask) {
  return {
    id: task.id,
    title: task.title,
    kind: task.kind,
    status: task.status,
    stage: task.stage,
    progress: task.progress,
    status_message: task.statusMessage,
    error_message: task.errorMessage,
    worker_active: task.workerActive,
    stop_requested: task.stopRequested,
    preset_name: task.presetName,
    aggressiveness: task.aggressiveness,
    result_url: `/result/${task.id}/`,
    processing_url: `/processing/${task.id}/`,
    metrics: task.metrics
      ? {
          noise_reduction_db: task.metrics.noiseReductionDb,
          pitch_agreement_pct: task.metrics.pitchAgreementPct,
          speech_distortion_pct: task.metrics.speechDistortionPct,
        }
      : null,
  };
}

app.use((req: Request, res: Response, next: NextFunction) => {
  res.locals.currentPath = req.path;
  res.locals.formatBytes = formatBytes;
  res.locals.formatDuration = formatDuration;
  res.locals.maxUploadBytes = MAX_UPLOAD_BYTES;
  res.locals.maxUploadLabel = formatBytes(MAX_UPLOAD_BYTES);
  res.locals.videoExtensions = VIDEO_EXTENSIONS;
  res.locals.audioExtensions = AUDIO_EXTENSIONS;
  next();
});

// Upload Home Page
app.get('/', (req: Request, res: Response) => {
  const all = listTasks();
  const activeTasks = all.filter((t) => t.status === 'PROCESSING' || t.status === 'PENDING');
  const recentTasks = all.filter((t) => t.status === 'COMPLETED').slice(0, 6);
  const toast = typeof req.query.toast === 'string' ? req.query.toast : null;
  const error = typeof req.query.error === 'string' ? req.query.error : null;

  res.render('upload', {
    pageTitle: 'ClearVoice AI — Speech Enhancement & Disturbance Removal',
    presets: DENOISE_PRESETS,
    activeTasks,
    recentTasks,
    toast,
    error,
  });
});

// Upload handler (supports both XHR JSON and standard form submit)
app.post('/', (req: Request, res: Response) => {
  const wantsJson =
    req.xhr ||
    (req.headers.accept && req.headers.accept.includes('application/json')) ||
    req.headers['x-requested-with'] === 'XMLHttpRequest';

  upload.single('video_file')(req, res, (err: unknown) => {
    if (err) {
      const msg =
        err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE'
          ? `File exceeds the ${formatBytes(MAX_UPLOAD_BYTES)} server limit.`
          : err instanceof Error
          ? err.message
          : 'Upload failed.';
      if (wantsJson) return res.status(400).json({ error: msg });
      return res.redirect(`/?error=${encodeURIComponent(msg)}`);
    }

    const file = req.file;
    if (!file) {
      const msg = 'Please select a video or audio file to enhance.';
      if (wantsJson) return res.status(400).json({ error: msg });
      return res.redirect(`/?error=${encodeURIComponent(msg)}`);
    }

    const kind = classifyExtension(file.originalname, file.mimetype);
    if (!kind) {
      // Remove rejected file immediately
      fs.unlink(file.path, () => {});
      const msg = `Unsupported file format (${path.extname(file.originalname) || 'unknown'}).`;
      if (wantsJson) return res.status(400).json({ error: msg });
      return res.redirect(`/?error=${encodeURIComponent(msg)}`);
    }

    const taskId = path.basename(file.filename, path.extname(file.filename));
    const task = createAndEnqueueTask({
      taskId,
      originalFilename: file.originalname,
      storedFilename: file.filename,
      kind,
      fileSizeBytes: file.size,
      rawAggressiveness: req.body?.aggressiveness,
    });

    const redirectUrl = `/processing/${task.id}/`;
    if (wantsJson) {
      return res.status(201).json({ id: task.id, redirect_url: redirectUrl });
    }
    return res.redirect(redirectUrl);
  });
});

// Chunked Upload API (bypasses proxy single-request body limits for large videos up to 2 GB)
interface ChunkSession {
  id: string;
  originalFilename: string;
  storedFilename: string;
  filePath: string;
  kind: 'video' | 'audio';
  totalSize: number;
  receivedBytes: number;
  aggressiveness: unknown;
}
const chunkSessions = new Map<string, ChunkSession>();

app.post('/api/upload/init', (req: Request, res: Response) => {
  const filename = String(req.body?.filename || '').trim();
  const mimeType = String(req.body?.mimeType || '').trim();
  const totalSize = Number(req.body?.size || 0);
  if (!filename) {
    return res.status(400).json({ error: 'Missing filename.' });
  }
  if (!Number.isFinite(totalSize) || totalSize <= 0 || totalSize > MAX_UPLOAD_BYTES) {
    return res
      .status(400)
      .json({ error: `File size exceeds the ${formatBytes(MAX_UPLOAD_BYTES)} server limit.` });
  }
  const kind = classifyExtension(filename, mimeType);
  if (!kind) {
    return res
      .status(400)
      .json({ error: `Unsupported file format (${path.extname(filename) || 'unknown'}).` });
  }

  const uploadId = crypto.randomUUID();
  const ext = path.extname(filename).toLowerCase().replace(/[^a-z0-9.]/g, '') || '.bin';
  const storedFilename = `${uploadId}${ext}`;
  const filePath = path.join(UPLOADS_DIR, storedFilename);
  fs.writeFileSync(filePath, Buffer.alloc(0));

  chunkSessions.set(uploadId, {
    id: uploadId,
    originalFilename: filename,
    storedFilename,
    filePath,
    kind,
    totalSize,
    receivedBytes: 0,
    aggressiveness: req.body?.aggressiveness,
  });

  return res.status(201).json({ upload_id: uploadId });
});

app.post(
  '/api/upload/chunk',
  express.raw({ type: 'application/octet-stream', limit: '16mb' }),
  (req: Request, res: Response) => {
    const uploadId = String(req.query.upload_id || '');
    const session = chunkSessions.get(uploadId);
    if (!session) {
      return res.status(404).json({ error: 'Upload session not found or expired.' });
    }
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      return res.status(400).json({ error: 'Empty upload chunk.' });
    }
    if (session.receivedBytes + buf.length > MAX_UPLOAD_BYTES) {
      chunkSessions.delete(uploadId);
      fs.unlink(session.filePath, () => {});
      return res
        .status(400)
        .json({ error: `File exceeds the ${formatBytes(MAX_UPLOAD_BYTES)} server limit.` });
    }
    fs.appendFileSync(session.filePath, buf);
    session.receivedBytes += buf.length;
    return res.json({ received_bytes: session.receivedBytes });
  }
);

app.post('/api/upload/complete', (req: Request, res: Response) => {
  const uploadId = String(req.body?.upload_id || '');
  const session = chunkSessions.get(uploadId);
  if (!session) {
    return res.status(404).json({ error: 'Upload session not found.' });
  }
  chunkSessions.delete(uploadId);

  const statSize = fs.existsSync(session.filePath) ? fs.statSync(session.filePath).size : 0;
  if (statSize <= 0) {
    fs.unlink(session.filePath, () => {});
    return res.status(400).json({ error: 'Uploaded file is empty.' });
  }

  const task = createAndEnqueueTask({
    taskId: session.id,
    originalFilename: session.originalFilename,
    storedFilename: session.storedFilename,
    kind: session.kind,
    fileSizeBytes: statSize,
    rawAggressiveness: req.body?.aggressiveness ?? session.aggressiveness,
  });

  return res.status(201).json({
    id: task.id,
    redirect_url: `/processing/${task.id}/`,
  });
});

// Processing Progress Page
app.get('/processing/:id/', (req: Request, res: Response) => {
  const task = getTask(String(req.params.id));
  if (!task) {
    return res.status(404).redirect('/library/?error=' + encodeURIComponent('Recording job not found.'));
  }
  if (task.status === 'COMPLETED') {
    return res.redirect(`/result/${task.id}/`);
  }
  res.render('processing', {
    pageTitle: `Processing ${task.title} — ClearVoice AI`,
    task,
    toast: typeof req.query.toast === 'string' ? req.query.toast : null,
  });
});

// Result & Comparison Page
app.get('/result/:id/', (req: Request, res: Response) => {
  const task = getTask(String(req.params.id));
  if (!task) {
    return res.status(404).redirect('/library/?error=' + encodeURIComponent('Recording job not found.'));
  }
  if (task.status === 'PROCESSING' || task.status === 'PENDING') {
    return res.redirect(`/processing/${task.id}/`);
  }
  res.render('result', {
    pageTitle: `${task.title} — Results | ClearVoice AI`,
    task,
    toast: typeof req.query.toast === 'string' ? req.query.toast : null,
  });
});

// My Recordings Library Page (Search, Filter, Sort via GET params)
app.get('/library/', (req: Request, res: Response) => {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const kindFilter = typeof req.query.kind === 'string' ? req.query.kind : 'all';
  const statusFilter = typeof req.query.status === 'string' ? req.query.status : 'COMPLETED';
  const sort = typeof req.query.sort === 'string' ? req.query.sort : 'newest';

  const all = listTasks();
  const activeTasks = all.filter((t) => t.status === 'PROCESSING' || t.status === 'PENDING');

  let filtered = all.filter((t) => {
    if (statusFilter !== 'all' && t.status !== statusFilter) return false;
    if (kindFilter === 'video' && t.kind !== 'video') return false;
    if (kindFilter === 'audio' && t.kind !== 'audio') return false;
    if (q) {
      const hay = `${t.title} ${t.originalFilename} ${t.presetName}`.toLowerCase();
      if (!hay.includes(q.toLowerCase())) return false;
    }
    return true;
  });

  if (sort === 'oldest') {
    filtered = filtered.sort(
      (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
    );
  } else if (sort === 'noise') {
    filtered = filtered.sort(
      (a, b) => (b.metrics?.noiseReductionDb ?? -999) - (a.metrics?.noiseReductionDb ?? -999)
    );
  } else if (sort === 'size') {
    filtered = filtered.sort((a, b) => b.fileSizeBytes - a.fileSizeBytes);
  }

  res.render('library', {
    pageTitle: 'My Recordings — ClearVoice AI',
    tasks: filtered,
    activeTasks,
    filters: { q, kind: kindFilter, status: statusFilter, sort },
    toast: typeof req.query.toast === 'string' ? req.query.toast : null,
    error: typeof req.query.error === 'string' ? req.query.error : null,
  });
});

// Offline Client-Side DSP Studio (cached in Service Worker for offline mobile use)
app.get('/offline-studio', (_req: Request, res: Response) => {
  res.render('offline', {
    pageTitle: 'Offline Mobile Studio — ClearVoice AI',
    presets: DENOISE_PRESETS,
  });
});

// Download Portable Mobile/Desktop App Folder (.zip)
app.get('/download-app-folder', (_req: Request, res: Response) => {
  const zipBuffer = buildPortableAppZip();
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', 'attachment; filename="ClearVoice-AI-App.zip"');
  res.setHeader('Content-Length', String(zipBuffer.length));
  res.send(zipBuffer);
});

// Live JSON Task Status API
app.get('/api/tasks/:id/status/', (req: Request, res: Response) => {
  const task = getTask(String(req.params.id));
  if (!task) {
    return res.status(404).json({ error: 'Task not found' });
  }
  return res.json(serializeTaskStatus(task));
});

// Active Running Tasks API (for global alert polling across all pages)
app.get('/api/tasks/active/', (_req: Request, res: Response) => {
  const active = listTasks()
    .filter((t) => t.status === 'PROCESSING' || t.status === 'PENDING')
    .map(serializeTaskStatus);
  return res.json({ tasks: active });
});

// Stop a running job cleanly (POST-only)
app.post('/tasks/:id/stop/', (req: Request, res: Response) => {
  const task = getTask(String(req.params.id));
  if (!task) return res.status(404).json({ error: 'Task not found' });

  if (task.status === 'PROCESSING' || task.status === 'PENDING') {
    updateTask(task.id, {
      stopRequested: true,
      statusMessage: 'Stop requested — finishing current checkpoint…',
    });
  }

  const wantsJson = req.xhr || req.headers.accept?.includes('application/json');
  if (wantsJson) {
    return res.json({ ok: true, status: getTask(task.id)?.status });
  }
  const back = req.body?.next || `/processing/${task.id}/?toast=${encodeURIComponent('Stop signal sent to worker.')}`;
  return res.redirect(back);
});

// Retry a stopped or failed job (POST-only)
app.post('/tasks/:id/retry/', (req: Request, res: Response) => {
  const task = getTask(String(req.params.id));
  if (!task) return res.status(404).redirect('/library/?error=Task+not+found');

  if (task.status === 'PROCESSING' || task.status === 'PENDING') {
    return res.redirect(`/processing/${task.id}/`);
  }

  clearPartialOutputs(task);
  updateTask(task.id, {
    status: 'PENDING',
    stage: 'QUEUED',
    progress: 0,
    stopRequested: false,
    workerActive: true,
    errorMessage: null,
    statusMessage: 'Re-queued for enhancement…',
  });
  enqueueTask(task.id);
  return res.redirect(`/processing/${task.id}/?toast=${encodeURIComponent('Job restarted.')}`);
});

// Delete a single job and its media files (POST-only)
app.post('/tasks/:id/delete/', (req: Request, res: Response) => {
  const task = getTask(String(req.params.id));
  if (!task) {
    return res.redirect('/library/?error=' + encodeURIComponent('Recording not found.'));
  }
  const ok = deleteTaskAndFiles(task.id);
  if (!ok) {
    return res.redirect(
      '/library/?error=' + encodeURIComponent('Stop the active job before deleting it.')
    );
  }
  return res.redirect('/library/?toast=' + encodeURIComponent(`Deleted "${task.title}".`));
});

// Bulk delete selected finished jobs (POST-only)
app.post('/library/bulk-delete/', (req: Request, res: Response) => {
  const rawIds = req.body?.task_ids;
  const ids: string[] = Array.isArray(rawIds)
    ? rawIds.map(String)
    : typeof rawIds === 'string'
    ? [rawIds]
    : [];

  let removed = 0;
  for (const id of ids) {
    if (deleteTaskAndFiles(id)) removed++;
  }
  return res.redirect(
    `/library/?toast=${encodeURIComponent(`Deleted ${removed} recording${removed === 1 ? '' : 's'}.`)}`
  );
});

// Delete all non-running jobs (POST-only)
app.post('/library/delete-all/', (_req: Request, res: Response) => {
  let removed = 0;
  for (const task of listTasks()) {
    if (task.status !== 'PROCESSING' && task.status !== 'PENDING') {
      if (deleteTaskAndFiles(task.id)) removed++;
    }
  }
  return res.redirect(
    `/library/?toast=${encodeURIComponent(`Cleared ${removed} recording${removed === 1 ? '' : 's'}.`)}`
  );
});

// Range-capable media streaming & download endpoint (replaces plain /media/ static serving)
app.get('/media/task/:id/:kind', (req: Request, res: Response) => {
  const task = getTask(String(req.params.id));
  if (!task) return res.status(404).send('Not found');

  const kind = String(req.params.kind);
  let relPath: string | null = null;
  let downloadName = task.originalFilename;

  if (kind === 'input') {
    relPath = task.inputMediaRelPath;
    downloadName = task.originalFilename;
  } else if (kind === 'video') {
    relPath = task.outputVideoRelPath;
    const ext = relPath ? path.extname(relPath) : '.mp4';
    downloadName = `${task.title}_clearvoice${ext}`;
  } else if (kind === 'wav') {
    relPath = task.outputAudioRelPath;
    downloadName = `${task.title}_clearvoice.wav`;
  } else if (kind === 'mp3') {
    relPath = task.outputAudioMp3RelPath;
    downloadName = `${task.title}_clearvoice.mp3`;
  } else if (kind === 'thumb') {
    relPath = task.thumbnailRelPath;
    downloadName = `${task.title}_thumb.png`;
  }

  const fullPath = safeJoinMedia(relPath);
  if (!fullPath || !fs.existsSync(fullPath)) {
    return res.status(404).send('Media not found');
  }

  const stat = fs.statSync(fullPath);
  const fileSize = stat.size;
  const mime = getMimeType(fullPath);
  const isDownload = req.query.dl === '1';
  const safeFileName = downloadName.replace(/["\r\n]/g, '_');

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', mime);
  res.setHeader(
    'Content-Disposition',
    isDownload ? `attachment; filename="${safeFileName}"` : `inline; filename="${safeFileName}"`
  );

  const rangeHeader = req.headers.range;
  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match) {
      res.setHeader('Content-Range', `bytes */${fileSize}`);
      return res.status(416).end();
    }
    const start = match[1] ? Number(match[1]) : 0;
    const end = match[2] ? Math.min(Number(match[2]), fileSize - 1) : fileSize - 1;

    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= fileSize) {
      res.setHeader('Content-Range', `bytes */${fileSize}`);
      return res.status(416).end();
    }

    const chunkSize = end - start + 1;
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
    res.setHeader('Content-Length', String(chunkSize));
    // Stream in 1 MiB chunks
    const stream = fs.createReadStream(fullPath, { start, end, highWaterMark: 1024 * 1024 });
    stream.pipe(res);
    return;
  }

  res.setHeader('Content-Length', String(fileSize));
  const stream = fs.createReadStream(fullPath, { highWaterMark: 1024 * 1024 });
  stream.pipe(res);
});

// Clean unused import warning prevention if any
void safeUnlinkMedia;

app.listen(PORT, HOST, () => {
  console.log(`ClearVoice AI listening on http://${HOST}:${PORT}`);
});
