/**
 * Front-end synthesis task queue.
 *
 * Every "start synthesis" click becomes a queued task; a module-level runner
 * (not tied to any React tree) executes them one at a time against the existing
 * `POST /generate` endpoint, then copies the finished take to the user's chosen
 * output filename through `/outputs/save`.
 *
 * State lives in localStorage so unfinished work survives a restart. Reference
 * audio blobs cannot be persisted: a task without a saved profile fails with an
 * explicit message instead of silently speaking with the wrong voice.
 *
 * Rule §33: enqueueing or finishing a task never pops a notification — the dock
 * row's status is the only feedback. Only failures and duplicates still toast.
 */
import { Store } from '@tanstack/store';
import { useStore } from '@tanstack/react-store';
import { toast } from 'sonner';
import { useEffect, useState } from 'react';
import {
  API_BASE,
  ApiError,
  apiFetch,
  apiJson,
  audioUrl,
  describeError,
  isAbortError,
} from '@/lib/api/client';
import { toGenerateForm } from '@/lib/api/generate';
import type { CloneGenerateInput, GenerateResult } from '@/lib/api/types';
import { consumeTaskStream } from '@/lib/api/event-stream';
import { tr } from '@/lib/i18n-text';
import { queryClient, queryKeys } from '@/lib/query';
import { acquireSynthesis } from '@/lib/synthesis-lock';
import { setLatestOutput } from '@/lib/store/output';
import { rememberTake } from '@/lib/store/takes';
import type { CloneSettings } from '@/lib/store/clone-settings';
import { beginAppActivity } from '@/lib/app-activity';
import { announceDroppedSpeech } from '@/lib/dropped-speech';
import { saveBackendFile } from '@/lib/native-save';
import { getBridge } from '@/components/bridge';

export const TASK_QUEUE_STORAGE_KEY = 'voicestudio.synthesis.queue.v1';

/**
 * 失败任务的自动重试上限：达到上限后任务停在 `failed`，由用户通过【继续】
 * 手动重跑（resumeAll 会清零计数）。防止参数错误等永久性失败把队列变成
 * 无限循环占用合成通道。
 */
export const MAX_TASK_RETRIES = 3;

export type TaskKind = 'clone' | 'design' | 'audiobook';
export type TaskStatus = 'queued' | 'running' | 'paused' | 'done' | 'failed' | 'cancelled';

/** Request body minus the reference blob (never serialisable). */
export type SynthesisTaskConfig = Omit<CloneGenerateInput, 'refAudio'>;

/** The audiobook render body (`POST /audiobook`) plus its discriminator. */
export type AudiobookTaskConfig = Record<string, unknown> & {
  mode: 'audiobook';
  text: string;
};

export type TaskConfig = SynthesisTaskConfig | AudiobookTaskConfig;

export function isSynthesisConfig(config: TaskConfig): config is SynthesisTaskConfig {
  return (config as { mode?: unknown }).mode !== 'audiobook';
}

export interface QueueTask {
  id: string;
  kind: TaskKind;
  /** Display label: the first characters of the script. */
  name: string;
  status: TaskStatus;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  /** 0..100 while the WAV body streams in; null when unknown. */
  progress: number | null;
  /** Run time of previous segments (before a pause), in milliseconds. */
  accumulatedMs: number;
  /**
   * Backend job id (`POST /generate/job` / `/audiobook/job`). The render runs
   * detached from this window, so after a reload the queue re-syncs status
   * and elapsed time from the backend (`GET /jobs/{id}` + SSE replay) instead
   * of re-timing the task locally. Null for tasks not yet submitted.
   */
  jobId: string | null;
  outputText: string;
  /** Bare filename inside the backend OUTPUTS_DIR (the named copy once saved). */
  outputPath: string | null;
  /** User-chosen stem, without the `.wav` suffix. */
  outputFileName: string;
  /** User-chosen absolute output folder (empty means the backend output dir). */
  outputDir: string | null;
  /** macOS sandbox bookmark for `outputDir` when it came from the folder picker. */
  outputDirBookmark: string | null;
  /** Absolute path of the named copy once the save succeeded. */
  outputFilePath: string | null;
  /** Which deletion channel owns outputFilePath. Missing on older persisted tasks. */
  outputFilePathKind?: 'backend' | 'native' | null;
  error: string | null;
  /** Auto-retry attempts already spent on this task (failed → queued loop). */
  retryCount: number;
  config: TaskConfig;
  settingsSnapshot?: CloneSettings;
  dedupeKey: string;
}

function outputFileBaseName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function inferOutputFilePathKind(task: QueueTask): 'backend' | 'native' | null {
  if (!task.outputFilePath) return null;
  if (task.outputFilePathKind === 'backend' || task.outputFilePathKind === 'native') {
    return task.outputFilePathKind;
  }
  // Older native audiobook exports pair the original render name in outputPath
  // with a differently named file in the user-chosen folder.
  if (
    task.kind === 'audiobook' &&
    task.outputDir &&
    task.outputPath &&
    outputFileBaseName(task.outputFilePath) !== task.outputPath
  ) {
    return 'native';
  }
  return 'backend';
}

export interface QueueState {
  tasks: QueueTask[];
  paused: boolean;
}

const EMPTY_STATE: QueueState = { tasks: [], paused: false };
const NAME_LIMIT = 40;

export const taskQueueStore = new Store<QueueState>(loadPersisted());

export function useTaskQueue(): QueueState {
  return useStore(taskQueueStore);
}

/** Reference blobs stay in memory: a restart cannot restore the user's file. */
const refAudioByTask = new Map<string, File | Blob>();
const abortByTask = new Map<string, AbortController>();
const cancelRequested = new Set<string>();
const pauseRequested = new Set<string>();
let draining = false;
let drainTimer: ReturnType<typeof setTimeout> | null = null;

// ── Persistence ─────────────────────────────────────────────────────────────

function loadPersisted(): QueueState {
  try {
    if (typeof localStorage === 'undefined') return EMPTY_STATE;
    const raw = localStorage.getItem(TASK_QUEUE_STORAGE_KEY);
    if (!raw) return EMPTY_STATE;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return EMPTY_STATE;
    const state = parsed as Partial<QueueState>;
    if (!Array.isArray(state.tasks)) return EMPTY_STATE;
    const tasks = state.tasks
      .filter((task): task is QueueTask => Boolean(task) && typeof task === 'object')
      .map((task) => {
        // Rule §31: running 任务不变为 failed（改为 queued 重新执行），
        // failed 任务也重新放入执行队列。已提交给后端（jobId 存在）的运行中
        // 任务除外：渲染在后端独立进行，重新排队会重复执行——reconcileWithBackend
        // 会按 GET /jobs/{id} 的真实状态接管它。
        // 重新排队时必须清掉旧的 jobId：否则 reconcile 会按旧后端作业的终态
        // （failed/done/cancelled）把刚排队的任务又改回去，队列永远无法自动开跑。
        // 重排同时清零自动重试计数：本次启动是一轮全新的执行，不继承上一轮
        // 用掉的预算。已达上限的失败任务先保留 failed，等后端模型加载完成后由
        // startRestoredQueue() 统一变回【排队中】（Rule §32）。
        const retryCount = typeof task.retryCount === 'number' ? task.retryCount : 0;
        const shouldRequeue =
          (task.status === 'failed' && retryCount < MAX_TASK_RETRIES) ||
          (task.status === 'running' && !task.jobId);
        const outputFilePathKind = inferOutputFilePathKind(task);
        return {
          ...task,
          jobId: shouldRequeue
            ? null
            : typeof task.jobId === 'string' && task.jobId
              ? task.jobId
              : null,
          retryCount: shouldRequeue ? 0 : retryCount,
          accumulatedMs: shouldRequeue
            ? 0
            : typeof task.accumulatedMs === 'number'
              ? task.accumulatedMs
              : 0,
          outputDir:
            typeof task.outputDir === 'string' && task.outputDir.trim() ? task.outputDir : null,
          outputDirBookmark:
            typeof task.outputDirBookmark === 'string' && task.outputDirBookmark
              ? task.outputDirBookmark
              : null,
          outputFilePathKind,
          status: shouldRequeue ? 'queued' : task.status,
          startedAt: shouldRequeue ? null : task.startedAt,
          finishedAt: shouldRequeue ? null : task.finishedAt,
          progress: shouldRequeue ? null : task.progress,
          error: shouldRequeue ? null : task.error,
        };
      });
    return { tasks, paused: state.paused === true };
  } catch {
    return EMPTY_STATE;
  }
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;

function writeNow(): void {
  try {
    localStorage.setItem(TASK_QUEUE_STORAGE_KEY, JSON.stringify(taskQueueStore.state));
  } catch {
    /* The queue still works in memory when storage is unavailable. */
  }
}

function persist(): void {
  if (typeof localStorage === 'undefined') return;
  // Progress fires ~10×/s; collapse the writes without delaying status changes
  // by more than a frame budget.
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    writeNow();
  }, 300);
}

if (typeof window !== 'undefined') {
  // A quit inside the debounce window must not lose the last status change.
  window.addEventListener('pagehide', () => {
    if (!persistTimer) return;
    clearTimeout(persistTimer);
    persistTimer = null;
    writeNow();
  });
}

function commit(next: QueueState): void {
  taskQueueStore.setState(() => next);
  persist();
}

function updateTask(id: string, patch: Partial<QueueTask>): void {
  const state = taskQueueStore.state;
  commit({
    ...state,
    tasks: state.tasks.map((task) => (task.id === id ? { ...task, ...patch } : task)),
  });
}

function findTask(id: string): QueueTask | undefined {
  return taskQueueStore.state.tasks.find((task) => task.id === id);
}

/** Freeze the current run segment into `accumulatedMs` (pause/finish/cancel). */
function stopTiming(id: string): { accumulatedMs: number; startedAt: null } {
  const task = findTask(id);
  if (!task) return { accumulatedMs: 0, startedAt: null };
  const runMs = task.startedAt === null ? 0 : Math.max(0, Date.now() - task.startedAt);
  return { accumulatedMs: (task.accumulatedMs ?? 0) + runMs, startedAt: null };
}

/** Test helper: drop every task without touching the backend. */
export function resetTaskQueue(): void {
  refAudioByTask.clear();
  abortByTask.clear();
  cancelRequested.clear();
  pauseRequested.clear();
  commit({ tasks: [], paused: false });
}

/**
 * 执行失败的任务自动重新放入队列排队，直到执行成功或达到重试上限。
 *
 * 重排沿用任务原有的参数快照（config/settingsSnapshot/refAudio），清掉旧的
 * 后端作业 id 与计时，runner 下一次 drain 会立刻重新提交；`error` 保留在行上，
 * 下次 run() 开始时清空。达到 `MAX_TASK_RETRIES` 后任务停在 `failed`，
 * 避免永久性失败（参数错误、模型缺失等）造成无限循环。
 */
function requeueFailed(taskId: string, error: string): void {
  const task = findTask(taskId);
  if (!task) return;
  const retryCount = (task.retryCount ?? 0) + 1;
  if (retryCount <= MAX_TASK_RETRIES) {
    updateTask(taskId, {
      status: 'queued',
      jobId: null,
      startedAt: null,
      finishedAt: null,
      accumulatedMs: 0,
      progress: null,
      error,
      retryCount,
    });
    return;
  }
  updateTask(taskId, {
    status: 'failed',
    finishedAt: Date.now(),
    progress: null,
    error,
    // Normalize the stored counter to the cap: the row keeps signalling
    // "auto-retries exhausted" no matter how it got here.
    retryCount: MAX_TASK_RETRIES,
    ...stopTiming(taskId),
  });
}

// ── Derived helpers ─────────────────────────────────────────────────────────

export function isTerminal(status: TaskStatus): boolean {
  return status === 'done' || status === 'failed' || status === 'cancelled';
}

/** Whole seconds only — the list never shows fractions. */
export function taskSeconds(task: QueueTask, now: number = Date.now()): number {
  const accumulated = task.accumulatedMs ?? 0;
  if (task.startedAt === null) return Math.max(0, Math.floor(accumulated / 1000));
  const end = task.finishedAt ?? now;
  return Math.max(0, Math.floor((accumulated + (end - task.startedAt)) / 1000));
}

/** Final filename extension for a task's output (audiobooks keep their format). */
export function taskOutputExtension(task: QueueTask): string {
  if (task.kind !== 'audiobook') return 'wav';
  const format = (task.config as Record<string, unknown>).format;
  return typeof format === 'string' && format.trim() ? format.trim().replace(/^\./, '') : 'm4b';
}

export function latestTask(state: QueueState = taskQueueStore.state): QueueTask | null {
  return state.tasks.length ? state.tasks[state.tasks.length - 1] : null;
}

/** Row label of a task: always its output file name (`output_file_name`). */
export function taskDisplayName(task: QueueTask): string {
  return task.outputFileName.trim() || tr('taskQueue.untitled');
}

/**
 * The task the composer should describe: running first, else the newest pending.
 *
 * `kinds` narrows the view to one page's own work. Rule §14: a page must stay
 * usable while the queue executes a task it does not own (an audiobook render
 * must not put the clone composer into "generating"), so every page asks for
 * its own task kinds instead of reading the queue's global running task.
 */
export function displayedTask(
  state: QueueState = taskQueueStore.state,
  kinds?: readonly TaskKind[],
): QueueTask | null {
  const tasks = kinds ? state.tasks.filter((task) => kinds.includes(task.kind)) : state.tasks;
  const running = tasks.find((task) => task.status === 'running');
  if (running) return running;
  const pending = [...tasks].reverse().find((task) => !isTerminal(task.status));
  if (pending) return pending;
  return tasks.length ? tasks[tasks.length - 1] : null;
}

function defaultName(text: string): string {
  const trimmed = text.trim().replace(/\s+/g, ' ');
  return trimmed.slice(0, NAME_LIMIT) || tr('taskQueue.untitled');
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`;
}

function makeId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

/** Duplicate detection key: identical parameters + output target are duplicates. */
function dedupeKeyFor(
  task: Pick<QueueTask, 'kind' | 'config' | 'outputFileName' | 'outputDir'>,
): string {
  return stableStringify({
    kind: task.kind,
    config: task.config,
    outputFileName: task.outputFileName,
    outputDir: task.outputDir,
  });
}

// ── Enqueue ─────────────────────────────────────────────────────────────────

export interface EnqueueArgs {
  kind: TaskKind;
  config: TaskConfig;
  settingsSnapshot?: CloneSettings;
  refAudio?: File | Blob | null;
  /** Display label override (audiobooks use their title). */
  name?: string;
  /** User-chosen output file stem; defaults to `name` when empty. */
  outputFileName?: string;
  /** User-chosen absolute output folder; empty keeps the backend output dir. */
  outputDir?: string;
  /** macOS sandbox bookmark paired with `outputDir` when picked natively. */
  outputDirBookmark?: string;
}

export type EnqueueResult = 'queued' | 'duplicate';

export function enqueueTask({
  kind,
  config,
  settingsSnapshot,
  refAudio,
  name: preferredName,
  outputFileName: preferredOutputName,
  outputDir: preferredOutputDir,
  outputDirBookmark: preferredOutputDirBookmark,
}: EnqueueArgs): EnqueueResult {
  const state = taskQueueStore.state;
  const name = preferredName?.trim() || defaultName(config.text);
  const outputFileName = preferredOutputName?.trim() || name;
  const outputDir = preferredOutputDir?.trim() || null;
  const dedupeKey = dedupeKeyFor({ kind, config, outputFileName, outputDir });
  const duplicate = state.tasks.some(
    (task) => !isTerminal(task.status) && task.dedupeKey === dedupeKey,
  );
  if (duplicate) return 'duplicate';

  const task: QueueTask = {
    id: makeId(),
    kind,
    name,
    status: 'queued',
    createdAt: Date.now(),
    startedAt: null,
    finishedAt: null,
    progress: null,
    accumulatedMs: 0,
    jobId: null,
    outputText: config.text,
    outputPath: null,
    outputFileName,
    outputDir,
    outputDirBookmark: outputDir ? preferredOutputDirBookmark?.trim() || null : null,
    outputFilePath: null,
    outputFilePathKind: null,
    error: null,
    retryCount: 0,
    config,
    settingsSnapshot,
    dedupeKey,
  };
  if (refAudio) refAudioByTask.set(task.id, refAudio);
  commit({ ...state, tasks: [...state.tasks, task] });
  drain();
  return 'queued';
}

// ── Runner ──────────────────────────────────────────────────────────────────

function scheduleDrain(): void {
  if (drainTimer) return;
  drainTimer = setTimeout(() => {
    drainTimer = null;
    drain();
  }, 500);
}

// ── Startup gate ────────────────────────────────────────────────────────────

/**
 * How often the queue re-probes `/model/status` while the backend warms its TTS
 * model. The warm-up only starts after the HTTP server reports ready, so a task
 * submitted in that window fails and burns an auto-retry.
 */
const MODEL_WARMUP_POLL_MS = 1_000;

/** Non-null while the restored queue waits for the backend's model warm-up. */
let modelWarmupGate: Promise<void> | null = null;
let restoredQueueStarted = false;

async function waitForModelWarmup(): Promise<void> {
  for (;;) {
    try {
      const status = await apiJson<{ status?: string; loading?: boolean }>('/model/status');
      if (!status.loading && status.status !== 'loading') return;
    } catch (err) {
      // Deferred startup answers 503 until the work routes mount, and an
      // unreachable backend (status 0) has not warmed anything yet — both keep
      // waiting. Any other status means this backend answers but has no such
      // endpoint (an older server); holding the queue would strand it forever.
      if (err instanceof ApiError && err.status !== 0 && err.status !== 503) return;
    }
    await new Promise((resolve) => setTimeout(resolve, MODEL_WARMUP_POLL_MS));
  }
}

/** 把失败任务重新变回【排队中】，按队列原顺序开始一轮全新的执行。 */
function requeueFailedTasks(): void {
  const state = taskQueueStore.state;
  if (!state.tasks.some((task) => task.status === 'failed')) return;
  commit({
    ...state,
    tasks: state.tasks.map((task) =>
      task.status === 'failed'
        ? {
            ...task,
            status: 'queued' as const,
            jobId: null,
            startedAt: null,
            finishedAt: null,
            accumulatedMs: 0,
            progress: null,
            error: null,
            retryCount: 0,
          }
        : task,
    ),
  });
}

/**
 * Rule §32: 后端加载模型启动完成后，把失败任务变回【排队中】并从头开始执行
 * 任务队列，保证有且只有一个任务进入【执行中】，而不是全部停在【排队中】。
 *
 * The gate keeps `drain()` from submitting anything until `/model/status` leaves
 * `loading`; once it clears, the queue restarts from its head with one task
 * running. Calling this twice is a no-op.
 */
export function startRestoredQueue(): void {
  if (restoredQueueStarted) return;
  restoredQueueStarted = true;
  const gate = waitForModelWarmup();
  modelWarmupGate = gate;
  void gate.then(() => {
    if (modelWarmupGate === gate) modelWarmupGate = null;
    // Failures recorded while the model was still warming up (a job submitted
    // by an older window, a reload mid-warm-up) go back into the queue too.
    requeueFailedTasks();
    drain();
  });
}

export function drain(): void {
  if (draining) return;
  // Held from startup until the backend finished loading its TTS model; the
  // gate's own resolution re-drains, so nothing is submitted into a
  // half-initialised model loader and burnt as an auto-retry.
  if (modelWarmupGate) return;
  const state = taskQueueStore.state;
  if (state.paused) return;
  const next = state.tasks.find((task) => task.status === 'queued');
  if (!next) return;
  const release = acquireSynthesis();
  if (!release) {
    // Another interactive synthesis holds the slot; retry shortly.
    scheduleDrain();
    return;
  }
  draining = true;
  void run(next.id, release).finally(() => {
    draining = false;
    drain();
  });
}

function isModelNotDownloaded(err: unknown): boolean {
  if (!(err instanceof ApiError) || !err.payload) return false;
  const detail = err.payload.detail;
  return (
    typeof detail === 'object' &&
    detail !== null &&
    (detail as { error?: unknown }).error === 'model_not_downloaded'
  );
}

let lastRoutingStatus: string | null = null;

function announceResultNotices(result: GenerateResult): void {
  announceDroppedSpeech(result.dropped);
  if (result.routing && result.routing.status !== lastRoutingStatus) {
    lastRoutingStatus = result.routing.status;
    const { status, reason } = result.routing;
    if (status === 'cpu_fallback') toast.info(tr('tts.routingFallback', { reason }));
    else if (status === 'accelerated' && reason) toast.warning(tr('tts.routingCaveat', { reason }));
  }
}

/** Copies a finished take to the user's filename; returns false on failure. */
async function saveNamedCopy(taskId: string, source: string): Promise<boolean> {
  const current = findTask(taskId);
  if (!current) return false;
  try {
    const saved = await apiJson<{ output_file_name: string; output_file_path: string }>(
      '/outputs/save',
      { method: 'POST', body: JSON.stringify({ source, name: current.outputFileName }) },
    );
    if (!findTask(taskId)) {
      // The task was deleted while the backend copy was in flight. Remove that
      // late copy instead of leaving an untracked output behind.
      await deleteOutputCopies([
        {
          ...current,
          outputPath: saved.output_file_name,
          outputFilePath: null,
          outputFilePathKind: null,
        },
      ]);
      return false;
    }
    updateTask(taskId, {
      outputPath: saved.output_file_name,
      outputFilePath: saved.output_file_path,
      outputFilePathKind: 'backend',
    });
    return true;
  } catch {
    return false;
  }
}

function joinOutputPath(dir: string, name: string): string {
  return `${dir}${dir.includes('\\') ? '\\' : '/'}${name}`;
}

/**
 * Copy a finished render into the folder the user picked on the audiobook
 * page. `failed` stays false when no folder was chosen or the browser build is
 * running; when the copy itself fails the caller warns and falls back to the
 * backend outputs dir so a successful render is never lost.
 */
async function saveChosenCopy(
  task: QueueTask,
  source: string,
): Promise<{ path: string | null; failed: boolean }> {
  const bridge = getBridge();
  if (!bridge || !task.outputDir) return { path: null, failed: false };
  try {
    const saved = await bridge.files.saveAudioToDirectory({
      url: `/api/audio/${encodeURIComponent(source)}`,
      directory: task.outputDir,
      fileName: `${task.outputFileName}.${taskOutputExtension(task)}`,
      ...(task.outputDirBookmark ? { bookmark: task.outputDirBookmark } : {}),
    });
    if (!saved.canceled && saved.path && !findTask(task.id)) {
      // saveAudioToDirectory records the export before returning, so the normal
      // native deletion channel can clean up a save that lost the deletion race.
      await deleteOutputCopies([
        {
          ...task,
          outputPath: null,
          outputFilePath: saved.path,
          outputFilePathKind: 'native',
        },
      ]);
      return { path: null, failed: false };
    }
    return saved.canceled || !saved.path
      ? { path: null, failed: true }
      : { path: saved.path, failed: false };
  } catch {
    return { path: null, failed: true };
  }
}

/**
 * The `POST /audiobook` body for a queued render.
 *
 * Electron copies the finished render into the chosen folder itself, so the
 * backend must keep its own copy — that copy backs single download, the batch
 * ZIP and delete. Leaving `output_dir` in the body made the backend write
 * straight to the user's folder instead, so `/api/audio/<name>` had nothing to
 * serve and every download failed. The web build has no native file access and
 * therefore lets the backend write into the typed folder.
 */
export function audiobookRequestBody(
  task: Pick<QueueTask, 'config' | 'outputDir' | 'outputFileName'>,
  native: boolean,
): Record<string, unknown> {
  const body: Record<string, unknown> = { ...task.config };
  delete body.mode;
  if (native) {
    delete body.output_dir;
    delete body.output_file_name;
  } else {
    if (task.outputDir) body.output_dir = task.outputDir;
    if (task.outputFileName) body.output_file_name = task.outputFileName;
  }
  return body;
}

// ── Detached backend jobs ───────────────────────────────────────────────────

function eventErrorMessage(event: Record<string, unknown>): string {
  for (const key of ['detail', 'error', 'reason', 'message']) {
    const value = event[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  const detail = event.detail;
  if (detail && typeof detail === 'object') {
    const message = (detail as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message;
  }
  return 'Task failed';
}

/** Submits the render to the backend as a detached job; returns its job id. */
async function submitJob(task: QueueTask, refAudio: File | Blob | null): Promise<string> {
  if (task.kind === 'audiobook') {
    const res = await apiJson<{ job_id: string }>('/audiobook/job', {
      method: 'POST',
      body: JSON.stringify(audiobookRequestBody(task, Boolean(getBridge()))),
    });
    return res.job_id;
  }
  const config = task.config as SynthesisTaskConfig;
  const res = await apiJson<{ job_id: string }>('/generate/job', {
    method: 'POST',
    body: toGenerateForm({ ...config, refAudio }),
  });
  return res.job_id;
}

/** Fire-and-forget backend cancel for a detached render. */
function requestBackendCancel(task: QueueTask | undefined): void {
  if (!task?.jobId) return;
  void apiJson(`/tasks/cancel/${task.jobId}`, { method: 'POST' }).catch(() => {
    // The job may have already settled; the local row stays authoritative.
  });
}

interface JobOutcome {
  status: 'done' | 'error' | 'cancelled';
  error: string | null;
  /** `done` payload of a generate job (`audio_path` etc.). */
  generateMeta: {
    id?: string;
    audio_path?: string;
    duration?: number;
    gen_time?: number;
    seed?: number;
  } | null;
  routing: { status: string; reason: string } | null;
  dropped: { count: number; text: string } | null;
  /** `done` output of an audiobook job. */
  output: string | null;
}

function idleOutcome(error: string): JobOutcome {
  return { status: 'error', error, generateMeta: null, routing: null, dropped: null, output: null };
}

/**
 * Follows one backend job's SSE stream (`/tasks/stream/{id}`) until a terminal
 * event, updating the queue row with backend-reported progress and start time.
 * Aborting the signal only detaches the listener — the render itself runs in
 * the backend and is unaffected, so a reload costs nothing.
 */
async function consumeJobEvents(
  taskId: string,
  jobId: string,
  kind: TaskKind,
  signal: AbortSignal,
): Promise<JobOutcome> {
  const outcome = idleOutcome('Task stream ended without a terminal event');
  let totalChapters = 0;
  await consumeTaskStream(
    `/tasks/stream/${jobId}`,
    (event) => {
      const type = event.type;
      // The backend reports when its worker actually picked the job up, so the
      // elapsed clock follows the real run rather than the local submit time.
      if (type === 'running') {
        const startedAt = Number(event.started_at);
        if (Number.isFinite(startedAt) && startedAt > 0) {
          updateTask(taskId, { startedAt: startedAt * 1000, accumulatedMs: 0 });
        }
        return false;
      }
      if (type === 'error') {
        outcome.status = 'error';
        outcome.error = eventErrorMessage(event);
        return true;
      }
      if (type === 'cancelled') {
        outcome.status = 'cancelled';
        return true;
      }
      if (kind === 'audiobook') {
        if (type === 'started') {
          totalChapters = Number(event.chapters) || 0;
          updateTask(taskId, { progress: 0 });
        } else if (type === 'chapter' || type === 'chapter_error') {
          const index = Number(event.index);
          if (Number.isFinite(index) && totalChapters > 0) {
            updateTask(taskId, { progress: Math.min(100, ((index + 1) / totalChapters) * 100) });
          }
        } else if (type === 'done') {
          if (typeof event.output === 'string' && event.output) {
            outcome.status = 'done';
            outcome.output = event.output;
            return true;
          }
          outcome.status = 'error';
          outcome.error = eventErrorMessage(event);
          return true;
        }
        return false;
      }
      if (type === 'progress' && typeof event.percent === 'number') {
        updateTask(taskId, { progress: Math.max(0, Math.min(100, event.percent)) });
      } else if (type === 'routing') {
        const status = String(event.status ?? '');
        if (status) outcome.routing = { status, reason: String(event.reason ?? '') };
      } else if (type === 'warning' && event.count) {
        outcome.dropped = {
          count: Number(event.count),
          text: Array.isArray(event.text) ? (event.text as string[]).join(' | ') : '',
        };
      } else if (type === 'done') {
        outcome.status = 'done';
        outcome.generateMeta = {
          id: typeof event.id === 'string' ? event.id : undefined,
          audio_path: typeof event.audio_path === 'string' ? event.audio_path : undefined,
          duration: typeof event.duration === 'number' ? event.duration : undefined,
          gen_time: typeof event.gen_time === 'number' ? event.gen_time : undefined,
          seed: typeof event.seed === 'number' ? event.seed : undefined,
        };
        return true;
      }
      return false;
    },
    signal,
  );
  return outcome;
}

async function fetchOutputBlob(audioPath: string): Promise<Blob | null> {
  try {
    const res = await apiFetch(`/audio/${encodeURIComponent(audioPath)}`);
    return await res.blob();
  } catch {
    return null;
  }
}

/**
 * Marks a generate/design task done and runs the post-processing that used to
 * live in the streaming response path. `recovered` (reload adoption) skips the
 * playback/history side effects — those belong to the session that started the
 * render — and only repairs the row's own output references.
 */
async function finishGenerateTask(
  taskId: string,
  outcome: JobOutcome,
  recovered: boolean,
): Promise<void> {
  if (!findTask(taskId)) return;
  const meta = outcome.generateMeta;
  const audioPath = meta?.audio_path ?? null;
  if (!recovered) {
    const blob = audioPath ? await fetchOutputBlob(audioPath) : null;
    const result: GenerateResult = {
      blob: blob ?? new Blob(),
      id: meta?.id ?? null,
      audioPath,
      durationSeconds: meta?.duration ?? null,
      genTimeSeconds: meta?.gen_time ?? null,
      seed: meta?.seed ?? null,
      routing: outcome.routing,
      dropped: outcome.dropped,
    };
    announceResultNotices(result);
    if (blob) setLatestOutput(result, findTask(taskId)?.outputText ?? '');
    const task = findTask(taskId);
    if (task?.kind === 'clone' && task.settingsSnapshot && result.id) {
      rememberTake(result.id, task.settingsSnapshot);
    }
    void Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.history }),
      queryClient.invalidateQueries({ queryKey: ['loaded-models'] }),
      queryClient.invalidateQueries({ queryKey: queryKeys.engines }),
      queryClient.invalidateQueries({ queryKey: ['sidebar-model-status'] }),
    ]).catch(() => {});
    if (!findTask(taskId)) return;
  }
  if (audioPath) {
    const current = findTask(taskId);
    if (current && !current.outputPath && !current.outputFilePath) {
      const named = await saveNamedCopy(taskId, audioPath);
      if (!findTask(taskId)) return;
      if (!named) {
        // Never fall back to the original take: deleting a task must not
        // destroy the copy generation history points at.
        updateTask(taskId, {
          outputPath: null,
          outputFilePath: null,
          outputFilePathKind: null,
          error: tr('taskQueue.saveNameFailed'),
        });
      }
    }
  }
  const current = findTask(taskId);
  updateTask(taskId, {
    status: 'done',
    finishedAt: current?.finishedAt ?? Date.now(),
    progress: 100,
    ...stopTiming(taskId),
  });
}

/** Marks an audiobook task done, mirroring the old streaming tail. */
async function finishAudiobookTask(
  taskId: string,
  output: string | null,
  recovered: boolean,
): Promise<void> {
  if (!output) {
    requeueFailed(taskId, 'Render stream ended before completion');
    return;
  }
  const task = findTask(taskId);
  if (!task) return;
  const base = outputFileBaseName(output);
  const finishedAt = findTask(taskId)?.finishedAt ?? Date.now();
  if (recovered) {
    // The session that started the render already stored the outcome; the
    // reloaded one only repairs the row's own references.
    updateTask(taskId, {
      status: 'done',
      finishedAt,
      progress: 100,
      ...stopTiming(taskId),
      ...(task.outputPath ? {} : { outputPath: base }),
    });
    return;
  }
  updateTask(taskId, { progress: 100 });
  // When the backend wrote the final file directly to the user's chosen folder
  // (browser flow), `output` is an absolute path — use it as-is and skip the
  // Electron-only copy steps.
  const isAbsoluteOutput = /^[a-zA-Z]:[\\/]/.test(output) || output.startsWith('/');
  if (isAbsoluteOutput) {
    updateTask(taskId, {
      status: 'done',
      finishedAt,
      progress: 100,
      ...stopTiming(taskId),
      outputPath: base,
      outputFilePath: output,
      outputFilePathKind: 'backend',
    });
    return;
  }
  // A folder picked on the audiobook page wins over the backend outputs dir.
  const { path: chosen, failed: folderFailed } = await saveChosenCopy(task, output);
  if (!findTask(taskId)) return;
  if (folderFailed) toast.error(tr('taskQueue.saveNameFailed'));
  if (chosen) {
    updateTask(taskId, {
      status: 'done',
      finishedAt,
      progress: 100,
      ...stopTiming(taskId),
      outputPath: base,
      outputFilePath: chosen,
      outputFilePathKind: 'native',
    });
    return;
  }
  let dir: string | null = null;
  try {
    dir = (await apiJson<{ dir: string }>('/outputs/dir')).dir;
  } catch {
    dir = null;
  }
  // The user-chosen output name is joined with the output folder to form the
  // final path. If that named copy cannot be written, keep the render's own
  // file so a successful render is never lost.
  const named = await saveNamedCopy(taskId, output);
  if (!findTask(taskId)) return;
  updateTask(taskId, {
    status: 'done',
    finishedAt,
    progress: 100,
    ...stopTiming(taskId),
    ...(named
      ? {}
      : {
          outputPath: base,
          outputFilePath: dir ? joinOutputPath(dir, base) : null,
          outputFilePathKind: dir ? ('backend' as const) : null,
        }),
  });
}

/**
 * Consumes a job's event stream to its terminal event and applies the outcome.
 * Shared by the live runner and the post-reload recovery path.
 */
async function followJob(taskId: string, jobId: string): Promise<void> {
  const task = findTask(taskId);
  if (!task) return;
  const outcome = await consumeJobEvents(taskId, jobId, task.kind, new AbortController().signal);
  const current = findTask(taskId);
  if (!current || current.status !== 'running') return;
  if (outcome.status === 'done') {
    if (task.kind === 'audiobook') await finishAudiobookTask(taskId, outcome.output, false);
    else await finishGenerateTask(taskId, outcome, false);
  } else if (outcome.status === 'cancelled') {
    updateTask(taskId, {
      status: 'cancelled',
      finishedAt: Date.now(),
      progress: null,
      ...stopTiming(taskId),
    });
  } else {
    requeueFailed(taskId, outcome.error ?? 'Task failed');
  }
}

async function run(taskId: string, release: () => void): Promise<void> {
  const task = findTask(taskId);
  if (!task || task.status !== 'queued') {
    release();
    return;
  }
  const refAudio = refAudioByTask.get(taskId) ?? null;
  // Only a clone needs audio: design synthesises from its description.
  if (
    task.kind === 'clone' &&
    !(isSynthesisConfig(task.config) && task.config.profileId) &&
    !refAudio
  ) {
    updateTask(taskId, {
      status: 'failed',
      finishedAt: Date.now(),
      error: tr('taskQueue.missingReference'),
    });
    release();
    return;
  }

  const controller = new AbortController();
  abortByTask.set(taskId, controller);
  cancelRequested.delete(taskId);
  pauseRequested.delete(taskId);
  updateTask(taskId, {
    status: 'running',
    // Provisional local clock; the job's `running` event replaces it with the
    // backend's own started_at so elapsed time reflects the real run.
    startedAt: Date.now(),
    finishedAt: null,
    progress: null,
    error: null,
    jobId: null,
  });

  const finishActivity = beginAppActivity('synthesis');
  try {
    // The render runs in the backend's task worker, detached from this window:
    // reloading or navigating away cannot abort it, and the stream below can
    // be re-attached from anywhere (`/tasks/stream/{id}` replays events).
    const jobId = await submitJob(task, refAudio);
    if (!findTask(taskId)) return;
    updateTask(taskId, { jobId });
    await followJob(taskId, jobId);
  } catch (err) {
    const finishedAt = Date.now();
    const current = findTask(taskId);
    // 继续 may have re-queued this task while the abort was settling; a newer
    // status wins over the outcome of the run it replaced.
    if (current && current.status !== 'running') {
      // The finally block releases the slot so the runner can pick it up again.
    } else if (cancelRequested.has(taskId)) {
      updateTask(taskId, {
        status: 'cancelled',
        finishedAt,
        progress: null,
        ...stopTiming(taskId),
      });
    } else if (pauseRequested.has(taskId)) {
      updateTask(taskId, {
        status: 'paused',
        finishedAt: null,
        progress: null,
        ...stopTiming(taskId),
      });
    } else {
      requeueFailed(
        taskId,
        isAbortError(err)
          ? tr('tts_errors.timeout')
          : isModelNotDownloaded(err)
            ? tr('tts_errors.model_not_downloaded')
            : describeError(err),
      );
    }
  } finally {
    finishActivity();
    abortByTask.delete(taskId);
    cancelRequested.delete(taskId);
    pauseRequested.delete(taskId);
    release();
  }
}

// ── Reload recovery ─────────────────────────────────────────────────────────

let reconciled = false;

function lastEventOfType(
  events: { payload: string }[],
  type: string,
): Record<string, unknown> | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    try {
      const parsed: unknown = JSON.parse(events[i].payload.replace(/^data:\s*/, ''));
      if (parsed && typeof parsed === 'object' && (parsed as { type?: unknown }).type === type) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Skip malformed rows.
    }
  }
  return null;
}

/**
 * Runs once after a (re)load: every unfinished task already submitted to the
 * backend is re-synced from its persisted `jobs` row. The render kept running
 * while this window was reloading, so status, progress and elapsed time all
 * follow the backend's actual state — never a local guess or a restart from
 * scratch. Tasks without a backend job keep the requeue-on-load behaviour.
 */
export function reconcileWithBackend(): void {
  if (reconciled) return;
  reconciled = true;
  void (async () => {
    const tasks = taskQueueStore.state.tasks;
    for (const task of tasks) {
      if (!task.jobId || isTerminal(task.status)) continue;
      try {
        const job = await apiJson<{
          status: string;
          started_at: number | null;
          finished_at: number | null;
          error: string | null;
        }>(`/jobs/${task.jobId}`);
        const startedAt =
          typeof job.started_at === 'number' && job.started_at > 0 ? job.started_at * 1000 : null;
        const finishedAt =
          typeof job.finished_at === 'number' && job.finished_at > 0
            ? job.finished_at * 1000
            : null;
        const runMs = startedAt && finishedAt ? Math.max(0, finishedAt - startedAt) : 0;
        if (job.status === 'done') {
          // Adopt the backend clock, then repair the output references from
          // the persisted `done` event (the render finished while reloading).
          updateTask(task.id, {
            startedAt: null,
            finishedAt,
            accumulatedMs: runMs,
            progress: 100,
            error: null,
          });
          const events = await apiJson<{ events: { payload: string }[] }>(
            `/jobs/${task.jobId}/events?after_seq=0`,
          ).catch(() => null);
          const done = lastEventOfType(events?.events ?? [], 'done');
          if (task.kind === 'audiobook') {
            const output = done && typeof done.output === 'string' ? done.output : null;
            await finishAudiobookTask(task.id, output, true);
          } else {
            await finishGenerateTask(
              task.id,
              {
                status: 'done',
                error: null,
                generateMeta: done
                  ? {
                      id: typeof done.id === 'string' ? done.id : undefined,
                      audio_path: typeof done.audio_path === 'string' ? done.audio_path : undefined,
                      duration: typeof done.duration === 'number' ? done.duration : undefined,
                      gen_time: typeof done.gen_time === 'number' ? done.gen_time : undefined,
                      seed: typeof done.seed === 'number' ? done.seed : undefined,
                    }
                  : null,
                routing: null,
                dropped: null,
                output: null,
              },
              true,
            );
          }
        } else if (job.status === 'failed') {
          // Rule §31: a failed task re-enters the queue instead of idling as
          // 失败 — the stale backend job is dropped and the runner submits a
          // fresh one with the task's stored config, so the queue keeps one
          // task running after a reload rather than everything waiting.
          // Counted against MAX_TASK_RETRIES; beyond the cap the row stays
          // failed until a manual 继续 resets the counter.
          requeueFailed(task.id, job.error ?? 'Job failed');
        } else if (job.status === 'cancelled') {
          updateTask(task.id, {
            status: 'cancelled',
            startedAt: null,
            finishedAt: finishedAt ?? Date.now(),
            accumulatedMs: runMs,
            progress: null,
            error: null,
          });
        } else {
          // Still pending/running on the backend: adopt its clock and follow
          // the live stream (persisted events replay first, so progress and
          // even a done outcome arrive without re-running anything).
          updateTask(task.id, {
            status: 'running',
            startedAt: startedAt ?? Date.now(),
            accumulatedMs: 0,
            finishedAt: null,
            progress: null,
            error: null,
          });
          await followJob(task.id, task.jobId);
        }
      } catch (err) {
        // A missing row (404) means the backend no longer knows this render —
        // after a restart the task belongs back in the queue instead of leaving
        // a stale 执行中 row nothing is executing. An unreachable backend is
        // NOT proof the render stopped, so that case keeps the row's state.
        if (err instanceof ApiError && err.status === 404) {
          requeueFailed(task.id, describeError(err));
        }
      }
    }
    drain();
  })();
}

// ── Queue operations ────────────────────────────────────────────────────────

export function pauseAll(): void {
  const state = taskQueueStore.state;
  commit({ ...state, paused: true });
  for (const task of state.tasks) {
    if (task.status !== 'running') continue;
    pauseRequested.add(task.id);
    // The backend render is cancelled too (the stream detach alone cannot stop
    // it); 继续 resubmits it as a fresh job with a reset clock, matching the
    // pre-detached-jobs semantics of pausing mid-run.
    requestBackendCancel(task);
    abortByTask.get(task.id)?.abort();
  }
}

/**
 * Continue the whole queue: un-pause it and re-queue every task that still has
 * work to do — paused, failed and cancelled ones — so the runner executes them
 * again in queue order with each task's stored config. Finished tasks keep
 * their output and are never re-run.
 *
 * Per rule §29 every re-queued task's elapsed time is reset to zero so the
 * user sees a fresh run clock, not the accumulated wall-clock time from a
 * previous partial execution.
 *
 * A running task whose pause abort has not settled yet is re-queued here too:
 * otherwise the aborted run's catch block would flip it straight back to
 * `paused` after this call and the clicked 继续 would be lost until the user
 * pressed it a second time.
 */
export function resumeAll(): void {
  const state = taskQueueStore.state;
  const restart = new Set<string>();
  for (const task of state.tasks) {
    if (task.status === 'paused' || task.status === 'failed' || task.status === 'cancelled') {
      restart.add(task.id);
    } else if (task.status === 'running' && pauseRequested.has(task.id)) {
      // Abandon the in-flight run; `run()` ignores its outcome because the
      // status is no longer `running`, and its finally block re-drains.
      restart.add(task.id);
      pauseRequested.delete(task.id);
      abortByTask.get(task.id)?.abort();
    }
  }
  commit({
    paused: false,
    tasks: state.tasks.map((task) => {
      if (restart.has(task.id)) {
        return {
          ...task,
          status: 'queued' as const,
          // The old backend job (if any) was cancelled by the pause; 继续
          // submits a fresh one, so drop the stale id.
          jobId: null,
          startedAt: null,
          finishedAt: null,
          accumulatedMs: 0,
          progress: null,
          error: null,
          // A manual 继续 also resets the auto-retry budget, so a task that
          // hit the cap can still be re-run on explicit user action.
          retryCount: 0,
        };
      }
      // Rule §29 resets the clock of every unfinished task, including one that
      // was already queued with stale timing restored from an older session.
      if (task.status === 'queued' && (task.accumulatedMs > 0 || task.finishedAt !== null)) {
        return { ...task, startedAt: null, finishedAt: null, accumulatedMs: 0 };
      }
      return task;
    }),
  });
  drain();
}

export function cancelTask(id: string): void {
  const task = findTask(id);
  if (!task || isTerminal(task.status)) return;
  if (task.status === 'running') {
    cancelRequested.add(id);
    requestBackendCancel(task);
    abortByTask.get(id)?.abort();
    return;
  }
  updateTask(id, { status: 'cancelled', finishedAt: Date.now(), progress: null });
}

export function cancelAll(): void {
  const state = taskQueueStore.state;
  const tasks = state.tasks.map((task) => {
    if (isTerminal(task.status)) return task;
    if (task.status === 'running') {
      cancelRequested.add(task.id);
      requestBackendCancel(task);
      abortByTask.get(task.id)?.abort();
      return {
        ...task,
        ...stopTiming(task.id),
        status: 'cancelled' as const,
        finishedAt: Date.now(),
        progress: null,
      };
    }
    return { ...task, status: 'cancelled' as const, finishedAt: Date.now(), progress: null };
  });
  commit({ tasks, paused: false });
}

/**
 * Remove a task's output results: the file written into the user-chosen output
 * folder (deleted natively, allowed only inside folders the user authorized)
 * and the user-named copy inside the backend outputs dir.
 */
async function deleteOutputCopies(tasks: QueueTask[]): Promise<void> {
  const failed = new Set<string>();
  const bridge = getBridge();
  const native = tasks
    .filter((task) => inferOutputFilePathKind(task) === 'native')
    .map((task) => ({ path: task.outputFilePath, bookmark: task.outputDirBookmark }))
    .filter((item): item is { path: string; bookmark: string | null } => Boolean(item.path));
  await Promise.all(
    native.map(async (item) => {
      if (!bridge) {
        failed.add(item.path);
        return;
      }
      try {
        // A missing file resolves false and is already in the desired state.
        await bridge.files.deletePath({
          path: item.path,
          ...(item.bookmark ? { bookmark: item.bookmark } : {}),
        });
      } catch {
        failed.add(item.path);
      }
    }),
  );

  const files = [
    ...new Set(
      tasks.map((task) => task.outputPath).filter((name): name is string => Boolean(name)),
    ),
  ];
  if (files.length) {
    try {
      const result = await apiJson<{ deleted: number; failed?: string[] }>('/outputs/delete', {
        method: 'POST',
        body: JSON.stringify({ files }),
      });
      for (const name of result.failed ?? []) failed.add(name);
    } catch {
      for (const name of files) failed.add(name);
    }
  }
  if (failed.size) {
    toast.error(tr('taskQueue.deleteFailed', { count: failed.size }));
  }
}

export async function clearAll(): Promise<void> {
  const tasks = taskQueueStore.state.tasks;
  cancelAll();
  commit({ tasks: [], paused: false });
  await deleteOutputCopies(tasks);
}

/** Every finished task (status `done`) currently in the queue. */
export function completedTasks(state: QueueState = taskQueueStore.state): QueueTask[] {
  return state.tasks.filter((task) => task.status === 'done');
}

/** Whether clearing finished tasks would also delete stored audio files. */
export function completedTasksHaveOutputs(tasks: QueueTask[] = completedTasks()): boolean {
  return tasks.some((task) => Boolean(task.outputPath || task.outputFilePath));
}

/**
 * Rule §32: drop every finished task. Pass `deleteOutputs` when the user
 * confirmed that the finished tasks' output files go with them; with no stored
 * output the caller clears the queue rows without asking.
 */
export async function clearCompleted(deleteOutputs: boolean): Promise<void> {
  const completed = completedTasks();
  if (!completed.length) return;
  const ids = new Set(completed.map((task) => task.id));
  commit({
    ...taskQueueStore.state,
    tasks: taskQueueStore.state.tasks.filter((task) => !ids.has(task.id)),
  });
  if (deleteOutputs) await deleteOutputCopies(completed);
}

export async function deleteTasks(ids: string[]): Promise<void> {
  const selected = taskQueueStore.state.tasks.filter((task) => ids.includes(task.id));
  for (const task of selected) {
    if (task.status === 'running') {
      cancelRequested.add(task.id);
      requestBackendCancel(task);
      abortByTask.get(task.id)?.abort();
    }
  }
  commit({
    ...taskQueueStore.state,
    tasks: taskQueueStore.state.tasks.filter((t) => !ids.includes(t.id)),
  });
  await deleteOutputCopies(selected);
}

export type MoveDirection = 'up' | 'down' | 'top' | 'bottom';

/**
 * Reorder the selected tasks. `up`/`down` shift every selected task one slot
 * without crossing another selected task (they keep their relative order);
 * `top`/`bottom` move the whole selection to either end.
 */
export function moveTasks(ids: string[], direction: MoveDirection): void {
  const moving = new Set(ids);
  if (!moving.size) return;
  const tasks = [...taskQueueStore.state.tasks];
  if (direction === 'top' || direction === 'bottom') {
    const picked = tasks.filter((task) => moving.has(task.id));
    const rest = tasks.filter((task) => !moving.has(task.id));
    const next = direction === 'top' ? [...picked, ...rest] : [...rest, ...picked];
    commit({ ...taskQueueStore.state, tasks: next });
    return;
  }
  if (direction === 'up') {
    for (let i = 1; i < tasks.length; i += 1) {
      if (moving.has(tasks[i].id) && !moving.has(tasks[i - 1].id)) {
        [tasks[i - 1], tasks[i]] = [tasks[i], tasks[i - 1]];
      }
    }
  } else {
    for (let i = tasks.length - 2; i >= 0; i -= 1) {
      if (moving.has(tasks[i].id) && !moving.has(tasks[i + 1].id)) {
        [tasks[i], tasks[i + 1]] = [tasks[i + 1], tasks[i]];
      }
    }
  }
  commit({ ...taskQueueStore.state, tasks });
}

export function moveTask(id: string, direction: MoveDirection): void {
  moveTasks([id], direction);
}

/**
 * Editable parameters of a task that has not been submitted yet.
 *
 * Rule §15: only a 排队中 (queued) task may be edited. A running task already
 * owns a backend job built from its old parameters, and a finished one is
 * backed by a file on disk — silently accepting the change there would leave
 * the row disagreeing with reality, so the update is rejected instead.
 */
export interface QueuedTaskPatch {
  /** User-chosen stem, without the audio extension. */
  outputFileName?: string;
  /** Absolute output folder; an empty string falls back to the backend dir. */
  outputDir?: string | null;
  outputDirBookmark?: string | null;
  /** Spoken text; also written into `config.text` so the runner speaks it. */
  outputText?: string;
  /** Full replacement config (hyperparameters submitted to the backend). */
  config?: TaskConfig;
}

export function updateQueuedTask(id: string, patch: QueuedTaskPatch): boolean {
  const task = findTask(id);
  if (!task || task.status !== 'queued') return false;
  const outputFileName =
    patch.outputFileName === undefined
      ? task.outputFileName
      : patch.outputFileName.replace(/\.(?:wav|mp3|m4b)$/i, '').trim() || task.outputFileName;
  const requestedDir = patch.outputDir === undefined ? undefined : patch.outputDir?.trim() || null;
  const outputDir = requestedDir === undefined ? task.outputDir : requestedDir;
  const outputDirChanged = requestedDir !== undefined && requestedDir !== task.outputDir;
  // The text field and `config.text` are one value: editing the text must
  // change what the backend synthesises, not only what the row displays.
  const config: TaskConfig =
    patch.outputText !== undefined && patch.config === undefined
      ? { ...task.config, text: patch.outputText }
      : (patch.config ?? task.config);
  const outputText =
    typeof (config as { text?: unknown }).text === 'string'
      ? (config as { text: string }).text
      : (patch.outputText ?? task.outputText);
  updateTask(id, {
    config,
    outputFileName,
    outputDir,
    outputDirBookmark: outputDir
      ? outputDirChanged
        ? (patch.outputDirBookmark ?? null)
        : (patch.outputDirBookmark ?? task.outputDirBookmark)
      : null,
    outputText,
    // Duplicate detection is parameter-based, so every edit moves the key.
    dedupeKey: dedupeKeyFor({ ...task, config, outputFileName, outputDir }),
  });
  return true;
}

/** Rename before the run starts; any other status keeps its stored name. */
export function renameOutput(id: string, name: string): void {
  updateQueuedTask(id, { outputFileName: name });
}

// ── Downloads ───────────────────────────────────────────────────────────────

function browserDownload(url: string, suggestedName: string): void {
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = suggestedName;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

export async function downloadTask(id: string): Promise<void> {
  const task = findTask(id);
  const name = task?.outputPath;
  if (!task || !name) return;
  const suggested = task.outputFileName
    ? `${task.outputFileName}.${taskOutputExtension(task)}`
    : name;
  try {
    const saved = await saveBackendFile({
      url: `/api/audio/${encodeURIComponent(name)}`,
      suggestedName: suggested,
    });
    if (saved === null) browserDownload(audioUrl(name), suggested);
  } catch (err) {
    toast.error(tr('taskQueue.downloadFailed', { error: describeError(err) }));
  }
}

export async function downloadAll(): Promise<void> {
  const files = taskQueueStore.state.tasks
    .filter((task) => task.status === 'done' && task.outputPath)
    .map((task) => task.outputPath as string);
  if (!files.length) return;
  const query = files.map((name) => `files=${encodeURIComponent(name)}`).join('&');
  const zipName = 'voicestudio-outputs.zip';
  try {
    const saved = await saveBackendFile({
      url: `/api/outputs/zip?${query}`,
      suggestedName: zipName,
    });
    if (saved === null) browserDownload(`${API_BASE}/outputs/zip?${query}`, zipName);
  } catch (err) {
    toast.error(tr('taskQueue.downloadFailed', { error: describeError(err) }));
  }
}

// ── Hooks ───────────────────────────────────────────────────────────────────

/** Re-renders once a second while a task runs so the integer elapsed advances. */
export function useTaskClock(): number {
  const { tasks } = useTaskQueue();
  const active = tasks.some((task) => task.status === 'running');
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

let dirCache: string | null | undefined;
let dirPromise: Promise<string | null> | null = null;

/** Backend output folder, used to compose the final path before a save lands. */
export function useOutputsDir(): string | null {
  const [dir, setDir] = useState<string | null>(dirCache ?? null);
  useEffect(() => {
    if (dirCache !== undefined) {
      setDir(dirCache);
      return;
    }
    if (!dirPromise) {
      dirPromise = apiJson<{ dir: string }>('/outputs/dir')
        .then((res) => res.dir)
        .catch(() => null)
        .then((value) => {
          dirCache = value;
          return value;
        });
    }
    let cancelled = false;
    void dirPromise.then((value) => {
      if (!cancelled) setDir(value);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return dir;
}
