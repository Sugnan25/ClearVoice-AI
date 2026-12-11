import fs from 'node:fs';
import path from 'node:path';
import { MEDIA_ROOT, OUTPUTS_DIR, THUMBS_DIR, UPLOADS_DIR, WORK_DIR } from './config.js';
import type { ProcessingTask } from './types.js';

const tasks = new Map<string, ProcessingTask>();
const TASKS_DB_PATH = path.join(MEDIA_ROOT, 'tasks.json');

function persistTasks(): void {
  try {
    const tmpPath = `${TASKS_DB_PATH}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(Array.from(tasks.values())), 'utf-8');
    fs.renameSync(tmpPath, TASKS_DB_PATH);
  } catch (err) {
    console.warn('Failed to persist tasks:', err);
  }
}

function loadTasksFromDisk(): void {
  try {
    if (!fs.existsSync(TASKS_DB_PATH)) return;
    const raw = fs.readFileSync(TASKS_DB_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as ProcessingTask[];
    if (!Array.isArray(parsed)) return;
    let changed = false;
    for (const t of parsed) {
      if (!t || typeof t.id !== 'string') continue;
      if (t.status === 'PROCESSING' || t.status === 'PENDING') {
        t.status = 'FAILED';
        t.workerActive = false;
        t.errorMessage = 'Server restarted while processing — click Retry to run again.';
        t.statusMessage = 'Interrupted by server restart.';
        changed = true;
      }
      tasks.set(t.id, t);
    }
    if (changed) persistTasks();
  } catch (err) {
    console.warn('Failed to load persisted tasks:', err);
  }
}

export function ensureMediaDirs(): void {
  for (const dir of [MEDIA_ROOT, UPLOADS_DIR, WORK_DIR, OUTPUTS_DIR, THUMBS_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  loadTasksFromDisk();
}

/**
 * Resolves a relative media path and guarantees it stays strictly within MEDIA_ROOT.
 * Returns null if the path is empty or attempts directory traversal outside MEDIA_ROOT.
 */
export function safeJoinMedia(relPath: string | null | undefined): string | null {
  if (!relPath) return null;
  const normalized = path.normalize(relPath).replace(/^([/\\])+/, '');
  const resolved = path.resolve(MEDIA_ROOT, normalized);
  const rootWithSep = MEDIA_ROOT.endsWith(path.sep) ? MEDIA_ROOT : MEDIA_ROOT + path.sep;
  if (resolved !== MEDIA_ROOT && !resolved.startsWith(rootWithSep)) {
    return null;
  }
  return resolved;
}

export function safeUnlinkMedia(relPath: string | null | undefined): void {
  const full = safeJoinMedia(relPath);
  if (!full) return;
  try {
    if (fs.existsSync(full)) {
      fs.unlinkSync(full);
    }
  } catch (err) {
    console.warn(`Failed to unlink ${full}:`, err);
  }
}

export function createTask(task: ProcessingTask): ProcessingTask {
  tasks.set(task.id, task);
  persistTasks();
  return task;
}

export function getTask(id: string): ProcessingTask | undefined {
  return tasks.get(id);
}

export function listTasks(): ProcessingTask[] {
  return Array.from(tasks.values()).sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
}

export function updateTask(id: string, patch: Partial<ProcessingTask>): ProcessingTask | undefined {
  const existing = tasks.get(id);
  if (!existing) return undefined;
  const updated: ProcessingTask = {
    ...existing,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  tasks.set(id, updated);
  persistTasks();
  return updated;
}

export function clearPartialOutputs(task: ProcessingTask): void {
  safeUnlinkMedia(task.originalWavRelPath);
  safeUnlinkMedia(task.outputVideoRelPath);
  safeUnlinkMedia(task.outputAudioRelPath);
  safeUnlinkMedia(task.outputAudioMp3RelPath);
  updateTask(task.id, {
    originalWavRelPath: null,
    outputVideoRelPath: null,
    outputAudioRelPath: null,
    outputAudioMp3RelPath: null,
    metrics: null,
  });
}

export function deleteTaskAndFiles(id: string): boolean {
  const task = tasks.get(id);
  if (!task) return false;
  if (task.workerActive && (task.status === 'PROCESSING' || task.status === 'PENDING')) {
    return false;
  }
  safeUnlinkMedia(task.inputMediaRelPath);
  safeUnlinkMedia(task.thumbnailRelPath);
  safeUnlinkMedia(task.originalWavRelPath);
  safeUnlinkMedia(task.outputVideoRelPath);
  safeUnlinkMedia(task.outputAudioRelPath);
  safeUnlinkMedia(task.outputAudioMp3RelPath);
  tasks.delete(id);
  persistTasks();
  return true;
}
