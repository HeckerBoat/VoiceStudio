import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  bridge: null as object | null,
  acquire: vi.fn(() => null as (() => void) | null),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock('@/lib/i18n-text', () => ({ tr: (key: string) => key }));
vi.mock('@/components/bridge', () => ({ getBridge: () => mocks.bridge }));
vi.mock('@/lib/synthesis-lock', () => ({ acquireSynthesis: () => mocks.acquire() }));
vi.mock('@/lib/api/generate', () => ({ toGenerateForm: vi.fn(() => new FormData()) }));
vi.mock('@/lib/api/event-stream', () => ({ consumeTaskStream: vi.fn() }));
vi.mock('@/lib/api/client', () => ({
  API_BASE: 'http://test',
  ApiError: class ApiError extends Error {},
  apiFetch: vi.fn(),
  apiJson: vi.fn(),
  describeError: (error: unknown) => String(error),
  isAbortError: () => false,
  audioUrl: (name: string) => `/audio/${name}`,
}));
vi.mock('@/lib/query', () => ({
  queryClient: { invalidateQueries: vi.fn() },
  queryKeys: { history: ['history'], engines: ['engines'] },
}));
vi.mock('@/lib/store/output', () => ({ setLatestOutput: vi.fn() }));
vi.mock('@/lib/store/takes', () => ({ rememberTake: vi.fn() }));
vi.mock('@/lib/app-activity', () => ({ beginAppActivity: () => () => {} }));
vi.mock('@/lib/dropped-speech', () => ({ announceDroppedSpeech: vi.fn() }));
vi.mock('@/lib/native-save', () => ({ saveBackendFile: vi.fn(async () => true) }));

import type { CloneGenerateInput } from '@/lib/api/types';
import type { CloneSettings } from '@/lib/store/clone-settings';
import { apiFetch, apiJson } from '@/lib/api/client';
import { consumeTaskStream } from '@/lib/api/event-stream';
import { toast } from 'sonner';
import {
  MAX_TASK_RETRIES,
  TASK_QUEUE_STORAGE_KEY,
  audiobookRequestBody,
  clearCompleted,
  completedTasks,
  completedTasksHaveOutputs,
  deleteTasks,
  displayedTask,
  enqueueTask,
  moveTask,
  moveTasks,
  pauseAll,
  renameOutput,
  resetTaskQueue,
  resumeAll,
  taskQueueStore,
  taskDisplayName,
  taskSeconds,
  updateQueuedTask,
  type TaskConfig,
} from './task-queue';

function config(text: string): TaskConfig {
  return { text } as unknown as CloneGenerateInput;
}

function add(text: string): 'queued' | 'duplicate' {
  return enqueueTask({
    kind: 'clone',
    config: config(text),
    settingsSnapshot: {} as CloneSettings,
    refAudio: null,
  });
}

function order(): string[] {
  return taskQueueStore.state.tasks.map((task) => task.config.text);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function deletedFileBatches(): string[][] {
  return vi
    .mocked(apiJson)
    .mock.calls.filter(([path]) => path === '/outputs/delete')
    .map(([, init]) => JSON.parse(init?.body as string).files as string[]);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.bridge = null;
  mocks.acquire.mockReset().mockReturnValue(null);
  vi.mocked(apiFetch).mockReset();
  vi.mocked(apiJson).mockReset();
  vi.mocked(consumeTaskStream).mockReset();
  localStorage.removeItem(TASK_QUEUE_STORAGE_KEY);
  resetTaskQueue();
});

afterEach(() => {
  resetTaskQueue();
  vi.advanceTimersByTime(300);
  vi.clearAllTimers();
  vi.useRealTimers();
  localStorage.removeItem(TASK_QUEUE_STORAGE_KEY);
});

describe('task queue ordering', () => {
  it('appends new tasks to the bottom of the queue', () => {
    expect(add('first')).toBe('queued');
    expect(add('second')).toBe('queued');
    expect(order()).toEqual(['first', 'second']);
  });

  it('rejects a duplicate while the original is still pending', () => {
    add('same');
    expect(add('same')).toBe('duplicate');
    expect(taskQueueStore.state.tasks).toHaveLength(1);
  });

  it('labels a queued row with its output file name', () => {
    add('first');
    expect(taskDisplayName(taskQueueStore.state.tasks[0])).toBe('first');
    const [task] = taskQueueStore.state.tasks;
    taskQueueStore.setState((state) => ({
      ...state,
      tasks: state.tasks.map((item) =>
        item.id === task.id ? { ...item, outputFileName: 'chapter-one' } : item,
      ),
    }));
    expect(taskDisplayName(taskQueueStore.state.tasks[0])).toBe('chapter-one');
  });

  it('keeps duplicate detection in sync after a rename', () => {
    add('same');
    renameOutput(taskQueueStore.state.tasks[0].id, 'renamed');
    expect(
      enqueueTask({
        kind: 'clone',
        config: config('same'),
        settingsSnapshot: {} as CloneSettings,
        refAudio: null,
        outputFileName: 'renamed',
      }),
    ).toBe('duplicate');
  });

  it('allows the same parameters again once the first task is finished', () => {
    add('same');
    const [first] = taskQueueStore.state.tasks;
    taskQueueStore.setState((state) => ({
      ...state,
      tasks: state.tasks.map((task) =>
        task.id === first.id ? { ...task, status: 'done' as const } : task,
      ),
    }));
    expect(add('same')).toBe('queued');
    expect(taskQueueStore.state.tasks).toHaveLength(2);
  });

  it('moves a task up and down one slot', () => {
    add('a');
    add('b');
    add('c');
    const middle = taskQueueStore.state.tasks[1];
    moveTask(middle.id, 'up');
    expect(order()).toEqual(['b', 'a', 'c']);
    moveTask(middle.id, 'down');
    expect(order()).toEqual(['a', 'b', 'c']);
  });

  it('pins a task to the top or bottom', () => {
    add('a');
    add('b');
    add('c');
    const last = taskQueueStore.state.tasks[2];
    moveTask(last.id, 'top');
    expect(order()).toEqual(['c', 'a', 'b']);
    moveTask(last.id, 'bottom');
    expect(order()).toEqual(['a', 'b', 'c']);
  });

  it('moves every selected task one slot without splitting the selection', () => {
    add('a');
    add('b');
    add('c');
    add('d');
    const [a, , c] = taskQueueStore.state.tasks;
    moveTasks([a.id, c.id], 'up');
    expect(order()).toEqual(['a', 'c', 'b', 'd']);
    moveTasks([a.id, c.id], 'down');
    expect(order()).toEqual(['b', 'a', 'c', 'd']);
    moveTasks([a.id, c.id], 'top');
    expect(order()).toEqual(['a', 'c', 'b', 'd']);
    moveTasks([a.id, c.id], 'bottom');
    expect(order()).toEqual(['b', 'd', 'a', 'c']);
  });
});

describe('audiobook tasks', () => {
  it('uses the book title as the label and rejects pending duplicates', () => {
    const args = {
      kind: 'audiobook' as const,
      config: { mode: 'audiobook' as const, text: 'Chapter one', format: 'm4b' },
      name: 'My Book',
    };
    expect(enqueueTask(args)).toBe('queued');
    expect(enqueueTask(args)).toBe('duplicate');
    const [task] = taskQueueStore.state.tasks;
    expect(task.kind).toBe('audiobook');
    expect(task.name).toBe('My Book');
    expect(task.outputFileName).toBe('My Book');
  });

  it('falls back to the script when the title is blank', () => {
    enqueueTask({
      kind: 'audiobook',
      config: { mode: 'audiobook', text: 'Chapter one', format: 'm4b' },
      name: '   ',
    });
    expect(taskQueueStore.state.tasks[0].name).toBe('Chapter one');
  });

  it('keeps the user-chosen output folder and folds it into the dedupe key', () => {
    const args = {
      kind: 'audiobook' as const,
      config: { mode: 'audiobook' as const, text: 'Chapter one', format: 'm4b' },
      name: 'My Book',
      outputDir: 'E:\\Audiobooks',
    };
    expect(enqueueTask(args)).toBe('queued');
    const [task] = taskQueueStore.state.tasks;
    expect(task.outputDir).toBe('E:\\Audiobooks');
    expect(enqueueTask(args)).toBe('duplicate');
    expect(enqueueTask({ ...args, outputDir: 'F:\\Other' })).toBe('queued');
  });
});

describe('audiobook request body', () => {
  const task = {
    config: {
      mode: 'audiobook' as const,
      text: 'Chapter one',
      format: 'm4b',
      output_dir: 'E:\\Audiobooks',
      output_file_name: 'My Book',
    },
    outputDir: 'E:\\Audiobooks',
    outputFileName: 'My Book',
  };

  it('strips the user folder on Electron so the backend keeps a downloadable copy', () => {
    const body = audiobookRequestBody(task, true);
    expect(body).not.toHaveProperty('mode');
    expect(body).not.toHaveProperty('output_dir');
    expect(body).not.toHaveProperty('output_file_name');
    expect(body).toMatchObject({ text: 'Chapter one', format: 'm4b' });
  });

  it('lets the web build write straight into the typed folder', () => {
    const body = audiobookRequestBody(
      {
        config: { mode: 'audiobook' as const, text: 'Chapter one', format: 'mp3' },
        outputDir: 'D:\\Books',
        outputFileName: 'Book',
      },
      false,
    );
    expect(body.output_dir).toBe('D:\\Books');
    expect(body.output_file_name).toBe('Book');
  });
});

describe('page-scoped task display', () => {
  it("ignores another page's running task (basic requirement 14)", () => {
    add('clone script');
    enqueueTask({ kind: 'audiobook', config: { mode: 'audiobook', text: 'Chapter' } });
    const [cloneTask, book] = taskQueueStore.state.tasks;
    taskQueueStore.setState((state) => ({
      ...state,
      tasks: [
        { ...cloneTask, status: 'queued' },
        { ...book, status: 'running', startedAt: 1 },
      ],
    }));

    // The clone page describes its own (queued) work, not the running book.
    expect(displayedTask(taskQueueStore.state, ['clone'])?.id).toBe(cloneTask.id);
    expect(displayedTask(taskQueueStore.state, ['audiobook'])?.id).toBe(book.id);
    // No filter keeps the whole-queue view used by global surfaces.
    expect(displayedTask(taskQueueStore.state)?.id).toBe(book.id);
  });
});

describe('pause and resume', () => {
  it('pauses the queue and returns paused tasks to queued on resume', () => {
    add('a');
    pauseAll();
    expect(taskQueueStore.state.paused).toBe(true);
    expect(taskQueueStore.state.tasks[0].status).toBe('queued');

    taskQueueStore.setState((state) => ({
      ...state,
      tasks: state.tasks.map((task) => ({ ...task, status: 'paused' as const })),
    }));
    resumeAll();

    expect(taskQueueStore.state.paused).toBe(false);
    expect(taskQueueStore.state.tasks[0].status).toBe('queued');
  });

  it('continues failed and cancelled tasks from their stored configs', () => {
    add('a');
    add('b');
    add('c');
    add('d');
    const [a, b, c, d] = taskQueueStore.state.tasks;
    taskQueueStore.setState((state) => ({
      ...state,
      paused: true,
      tasks: [
        { ...a, status: 'paused' as const },
        { ...b, status: 'failed' as const, error: 'boom', finishedAt: 5, accumulatedMs: 2_000 },
        { ...c, status: 'cancelled' as const, finishedAt: 6 },
        { ...d, status: 'done' as const, outputPath: 'd.wav', outputFileName: 'd' },
      ],
    }));

    resumeAll();

    const tasks = taskQueueStore.state.tasks;
    expect(taskQueueStore.state.paused).toBe(false);
    expect(tasks.slice(0, 3).map((task) => task.status)).toEqual(['queued', 'queued', 'queued']);
    expect(tasks[1].error).toBeNull();
    expect(tasks[1].finishedAt).toBeNull();
    // Per rule §29 resumeAll resets every re-queued task's elapsed time to zero.
    expect(tasks[1].accumulatedMs).toBe(0);
    expect(tasks[1].startedAt).toBeNull();
    expect(tasks[1].config.text).toBe('b');
    // Finished work keeps its output and is never re-run.
    expect(tasks[3].status).toBe('done');
    expect(tasks[3].outputPath).toBe('d.wav');
  });

  it('re-queues a running task whose pause abort has not settled yet', () => {
    add('a');
    taskQueueStore.setState((state) => ({
      ...state,
      tasks: state.tasks.map((task) => ({
        ...task,
        status: 'running' as const,
        startedAt: 1_000,
        accumulatedMs: 3_000,
      })),
    }));

    // 暂停 marks the runner's pause request; the aborted run would otherwise
    // settle back to `paused` after 继续 and swallow the click.
    pauseAll();
    resumeAll();

    const [task] = taskQueueStore.state.tasks;
    expect(taskQueueStore.state.paused).toBe(false);
    expect(task.status).toBe('queued');
    expect(task.startedAt).toBeNull();
    expect(task.accumulatedMs).toBe(0);
  });

  it('zeroes stale elapsed time on tasks that were already queued', () => {
    add('a');
    taskQueueStore.setState((state) => ({
      ...state,
      tasks: state.tasks.map((task) => ({ ...task, accumulatedMs: 9_000, finishedAt: 5 })),
    }));

    resumeAll();

    const [task] = taskQueueStore.state.tasks;
    expect(task.accumulatedMs).toBe(0);
    expect(task.finishedAt).toBeNull();
    expect(taskSeconds(task)).toBe(0);
  });
});

describe('elapsed seconds', () => {
  it('always reports whole seconds', () => {
    add('a');
    const [task] = taskQueueStore.state.tasks;
    const started = { ...task, startedAt: 1_000, finishedAt: null };
    expect(taskSeconds(started, 4_750)).toBe(3);
    expect(taskSeconds({ ...started, finishedAt: 9_999 }, 99_999)).toBe(8);
    expect(taskSeconds(task, Date.now())).toBe(0);
  });

  it('keeps counting from accumulated time after a pause', () => {
    add('a');
    const [task] = taskQueueStore.state.tasks;
    const paused = { ...task, accumulatedMs: 4_000, startedAt: null, finishedAt: null };
    expect(taskSeconds(paused, 99_999)).toBe(4);
    const resumed = { ...paused, startedAt: 10_000 };
    expect(taskSeconds(resumed, 12_600)).toBe(6);
  });
});

describe('restart recovery', () => {
  it('restores an interrupted audiobook as queued work', async () => {
    const base = {
      status: 'running' as const,
      createdAt: 1,
      startedAt: 2,
      finishedAt: null,
      progress: 40,
      outputText: 'chapter',
      outputPath: null,
      outputFileName: 'book',
      outputFilePath: null,
      error: null,
      dedupeKey: 'book',
    };
    localStorage.setItem(
      TASK_QUEUE_STORAGE_KEY,
      JSON.stringify({
        paused: false,
        tasks: [
          {
            ...base,
            id: 'interrupted-book',
            kind: 'audiobook',
            name: 'Interrupted book',
            config: { mode: 'audiobook', text: 'chapter' },
          },
          {
            ...base,
            id: 'queued-book',
            kind: 'audiobook',
            name: 'Queued book',
            status: 'queued',
            startedAt: null,
            progress: null,
            config: { mode: 'audiobook', text: 'next chapter' },
          },
        ],
      }),
    );
    vi.resetModules();

    const restored = await import('./task-queue');

    expect(restored.taskQueueStore.state.tasks.map((task) => task.name)).toEqual([
      'Interrupted book',
      'Queued book',
    ]);
    expect(restored.taskQueueStore.state.tasks[0].status).toBe('queued');
  });

  it('turns an interrupted running task back into a queued one', async () => {
    const interrupted = {
      id: 'restored',
      kind: 'clone' as const,
      name: 'Restored',
      status: 'running' as const,
      createdAt: 1,
      startedAt: 2,
      finishedAt: null,
      progress: 40,
      outputText: 'hello',
      outputPath: null,
      outputFileName: 'hello',
      outputFilePath: null,
      error: null,
      config: config('hello'),
      settingsSnapshot: {},
      dedupeKey: '["clone",{"text":"hello"},"hello"]',
    };
    localStorage.setItem(
      TASK_QUEUE_STORAGE_KEY,
      JSON.stringify({ paused: false, tasks: [interrupted] }),
    );
    vi.resetModules();

    const restored = await import('./task-queue');

    const [task] = restored.taskQueueStore.state.tasks;
    expect(task.status).toBe('queued');
    expect(task.startedAt).toBeNull();
    expect(task.progress).toBeNull();
  });

  it('requeues a failed task and drops its stale backend job id', async () => {
    const failed = {
      id: 'failed-task',
      kind: 'clone' as const,
      name: 'Failed',
      status: 'failed' as const,
      createdAt: 1,
      startedAt: 2,
      finishedAt: 3,
      progress: null,
      outputText: 'hello',
      outputPath: null,
      outputFileName: 'hello',
      outputFilePath: null,
      error: 'boom',
      jobId: 'job-old',
      config: config('hello'),
      settingsSnapshot: {},
      dedupeKey: '["clone",{"text":"hello"},"hello"]',
    };
    localStorage.setItem(
      TASK_QUEUE_STORAGE_KEY,
      JSON.stringify({ paused: false, tasks: [failed] }),
    );
    vi.resetModules();

    const restored = await import('./task-queue');

    const [task] = restored.taskQueueStore.state.tasks;
    expect(task.status).toBe('queued');
    // Without clearing the stale id, reconcileWithBackend would flip the row
    // straight back to the old job's failed terminal state.
    expect(task.jobId).toBeNull();
    expect(task.error).toBeNull();
    expect(task.startedAt).toBeNull();
  });

  it('re-queues a failed task even after its auto-retries were exhausted', async () => {
    mocks.acquire.mockReturnValue(vi.fn());
    const stream = deferred<void>();
    vi.mocked(consumeTaskStream).mockImplementation(async () => {
      await stream.promise;
    });
    vi.mocked(apiJson).mockImplementation(async (path: string) => {
      if (path === '/model/status') return { status: 'ready', loading: false };
      if (path === '/generate/job') return { job_id: 'job-exhausted' };
      throw new Error(`Unexpected API call: ${path}`);
    });
    const failed = {
      id: 'exhausted',
      kind: 'design' as const,
      name: 'Exhausted',
      status: 'failed' as const,
      createdAt: 1,
      startedAt: 2,
      finishedAt: 3,
      progress: null,
      outputText: 'hello',
      outputPath: null,
      outputFileName: 'hello',
      outputFilePath: null,
      error: 'boom',
      retryCount: MAX_TASK_RETRIES,
      config: config('hello'),
      settingsSnapshot: {},
      dedupeKey: '["clone",{"text":"hello"},"hello"]',
    };
    localStorage.setItem(
      TASK_QUEUE_STORAGE_KEY,
      JSON.stringify({ paused: false, tasks: [failed] }),
    );
    vi.resetModules();

    const restored = await import('./task-queue');
    expect(restored.taskQueueStore.state.tasks[0].status).toBe('failed');

    // Rule §32: once the backend finishes loading its model, the exhausted task
    // goes back into 排队中 with a fresh budget instead of staying failed.
    restored.startRestoredQueue();
    await vi.waitFor(() =>
      expect(restored.taskQueueStore.state.tasks[0].status).toBe('running'),
    );
    expect(restored.taskQueueStore.state.tasks[0].retryCount).toBe(0);
  });
});

describe('reload requeue', () => {
  it('re-queues a failed backend job and runs it again after a reload', async () => {
    const release = vi.fn();
    mocks.acquire.mockReturnValue(release);
    vi.mocked(consumeTaskStream).mockImplementation(async (_path, onEvent) => {
      onEvent({ type: 'done', id: 'take-1', audio_path: 'raw.wav' });
    });
    vi.mocked(apiJson).mockImplementation(async (path: string) => {
      if (path === '/jobs/job-x') {
        return { status: 'failed', started_at: 1, finished_at: 2, error: 'boom' };
      }
      if (path === '/generate/job') return { job_id: 'job-y' };
      if (path === '/outputs/save') {
        return { output_file_name: 'again.wav', output_file_path: 'E:\\outputs\\again.wav' };
      }
      throw new Error(`Unexpected API call: ${path}`);
    });
    vi.resetModules();
    const restored = await import('./task-queue');
    restored.taskQueueStore.setState(() => ({
      paused: false,
      tasks: [
        {
          id: 't1',
          kind: 'design' as const,
          name: 'Again',
          status: 'running' as const,
          createdAt: 1,
          startedAt: 2,
          finishedAt: null,
          progress: 30,
          accumulatedMs: 0,
          jobId: 'job-x',
          outputText: 'hello',
          outputPath: null,
          outputFileName: 'again',
          outputDir: null,
          outputDirBookmark: null,
          outputFilePath: null,
          error: null,
          retryCount: 0,
          config: config('hello'),
          settingsSnapshot: {} as CloneSettings,
          dedupeKey: 'k',
        },
      ],
    }));

    restored.reconcileWithBackend();

    // The failed backend job is dropped, the task re-enters the queue and the
    // runner immediately submits a fresh job — the queue keeps executing
    // instead of leaving every task waiting.
    await vi.waitFor(() =>
      expect(vi.mocked(apiJson)).toHaveBeenCalledWith('/generate/job', expect.anything()),
    );
    await vi.waitFor(() => expect(restored.taskQueueStore.state.tasks[0].status).toBe('done'));
    expect(restored.taskQueueStore.state.tasks[0].jobId).toBe('job-y');
    expect(release).toHaveBeenCalled();
  });
});

describe('startup resume', () => {
  function failedTask(id: string, text: string) {
    return {
      id,
      kind: 'design' as const,
      name: text,
      status: 'failed' as const,
      createdAt: 1,
      startedAt: 2,
      finishedAt: 3,
      progress: null,
      outputText: text,
      outputPath: null,
      outputFileName: text,
      outputFilePath: null,
      error: 'boom',
      retryCount: 0,
      config: config(text),
      settingsSnapshot: {},
      dedupeKey: text,
    };
  }

  it('holds the restored queue until the model finishes loading, then runs one task', async () => {
    const release = vi.fn();
    mocks.acquire.mockReturnValue(release);
    let modelLoading = true;
    vi.mocked(apiJson).mockImplementation(async (path: string) => {
      if (path === '/model/status') {
        return { status: modelLoading ? 'loading' : 'ready', loading: modelLoading };
      }
      if (path === '/generate/job') return { job_id: 'job-1' };
      throw new Error(`Unexpected API call: ${path}`);
    });
    const stream = deferred<void>();
    vi.mocked(consumeTaskStream).mockImplementation(async () => {
      await stream.promise;
    });
    localStorage.setItem(
      TASK_QUEUE_STORAGE_KEY,
      JSON.stringify({ paused: false, tasks: [failedTask('t1', 'one'), failedTask('t2', 'two')] }),
    );
    vi.resetModules();
    const restored = await import('./task-queue');

    // A restart puts the failed work back in the queue right away…
    expect(restored.taskQueueStore.state.tasks.map((task) => task.status)).toEqual([
      'queued',
      'queued',
    ]);

    restored.startRestoredQueue();
    await vi.advanceTimersByTimeAsync(1_000);

    // …but nothing is submitted while the backend still warms its TTS model.
    expect(
      vi.mocked(apiJson).mock.calls.filter(([path]) => path === '/generate/job'),
    ).toHaveLength(0);

    modelLoading = false;
    await vi.advanceTimersByTimeAsync(1_000);

    await vi.waitFor(() =>
      expect(restored.taskQueueStore.state.tasks[0].status).toBe('running'),
    );
    // Exactly one task runs; the rest wait their turn instead of everything
    // sitting in 排队中.
    expect(restored.taskQueueStore.state.tasks[1].status).toBe('queued');
    expect(
      vi.mocked(apiJson).mock.calls.filter(([path]) => path === '/generate/job'),
    ).toHaveLength(1);
  });
});

describe('clearing completed tasks', () => {
  function markDone(
    id: string,
    patch: Partial<{
      outputPath: string;
      outputFilePath: string;
      outputFilePathKind: 'backend' | 'native';
    }>,
  ): void {
    taskQueueStore.setState((state) => ({
      ...state,
      tasks: state.tasks.map((task) =>
        task.id === id ? { ...task, status: 'done' as const, ...patch } : task,
      ),
    }));
  }

  it('reports output files only for finished tasks that still own one', () => {
    add('finished');
    add('pending');
    const [finished, pending] = taskQueueStore.state.tasks;
    markDone(finished.id, {});
    // A still-queued task's leftover file must not count as a finished output.
    taskQueueStore.setState((state) => ({
      ...state,
      tasks: state.tasks.map((task) =>
        task.id === pending.id ? { ...task, outputPath: 'pending.wav' } : task,
      ),
    }));

    expect(completedTasks().map((task) => task.id)).toEqual([finished.id]);
    expect(completedTasksHaveOutputs()).toBe(false);

    markDone(finished.id, {
      outputPath: 'finished.wav',
      outputFilePath: 'E:\\outputs\\finished.wav',
      outputFilePathKind: 'backend',
    });
    expect(completedTasksHaveOutputs()).toBe(true);
  });

  it('clears finished rows without asking for the files when none were saved', async () => {
    add('finished');
    add('pending');
    const [finished] = taskQueueStore.state.tasks;
    markDone(finished.id, {});

    await clearCompleted(false);

    expect(order()).toEqual(['pending']);
    expect(apiJson).not.toHaveBeenCalled();
  });

  it('removes only finished tasks and deletes their native and backend outputs', async () => {
    add('a');
    add('b');
    add('pending');
    const [a, b] = taskQueueStore.state.tasks;
    const deletePath = vi.fn().mockResolvedValue(true);
    mocks.bridge = { files: { deletePath } };
    markDone(a.id, {
      outputPath: 'a.wav',
      outputFilePath: 'E:\\exports\\a.wav',
      outputFilePathKind: 'native',
    });
    markDone(b.id, {
      outputPath: 'b.wav',
      outputFilePath: 'E:\\outputs\\b.wav',
      outputFilePathKind: 'backend',
    });
    vi.mocked(apiJson).mockResolvedValue({ deleted: 2, failed: [] });

    await clearCompleted(true);

    expect(order()).toEqual(['pending']);
    expect(deletePath).toHaveBeenCalledOnce();
    expect(deletePath).toHaveBeenCalledWith({ path: 'E:\\exports\\a.wav' });
    expect(deletedFileBatches()).toEqual([['a.wav', 'b.wav']]);
  });
});

describe('selected task deletion', () => {
  it('removes only selected tasks and deletes their native and backend outputs', async () => {
    add('a');
    add('b');
    add('c');
    const [a, b, c] = taskQueueStore.state.tasks;
    const deletePath = vi.fn().mockResolvedValue(true);
    mocks.bridge = { files: { deletePath } };
    taskQueueStore.setState((state) => ({
      ...state,
      tasks: [
        {
          ...a,
          status: 'done' as const,
          outputPath: 'a.wav',
          outputFilePath: 'E:\\exports\\a.wav',
          outputFilePathKind: 'native' as const,
        },
        {
          ...b,
          status: 'done' as const,
          outputPath: 'b.wav',
          outputFilePath: 'E:\\outputs\\b.wav',
          outputFilePathKind: 'backend' as const,
        },
        {
          ...c,
          status: 'done' as const,
          outputPath: 'c.wav',
          outputFilePath: 'E:\\outputs\\c.wav',
          outputFilePathKind: 'backend' as const,
        },
      ],
    }));
    vi.mocked(apiJson).mockResolvedValue({ deleted: 2, failed: [] });

    await deleteTasks([a.id, c.id]);

    expect(order()).toEqual(['b']);
    expect(deletePath).toHaveBeenCalledOnce();
    expect(deletePath).toHaveBeenCalledWith({ path: 'E:\\exports\\a.wav' });
    expect(deletedFileBatches()).toEqual([['a.wav', 'c.wav']]);

    vi.advanceTimersByTime(300);
    const persisted = JSON.parse(localStorage.getItem(TASK_QUEUE_STORAGE_KEY) || '{}');
    expect(persisted.tasks.map((task: { id: string }) => task.id)).toEqual([b.id]);
  });

  it('reports native deletion errors and backend partial failures', async () => {
    add('a');
    const [task] = taskQueueStore.state.tasks;
    mocks.bridge = { files: { deletePath: vi.fn().mockRejectedValue(new Error('locked')) } };
    taskQueueStore.setState((state) => ({
      ...state,
      tasks: [
        {
          ...task,
          status: 'done' as const,
          outputPath: 'a.wav',
          outputFilePath: 'E:\\exports\\a.wav',
          outputFilePathKind: 'native' as const,
        },
      ],
    }));
    vi.mocked(apiJson).mockResolvedValue({ deleted: 0, failed: ['a.wav'] });

    await deleteTasks([task.id]);

    expect(vi.mocked(toast.error)).toHaveBeenCalledWith('taskQueue.deleteFailed');
  });

  it('reports a failed backend deletion request', async () => {
    add('a');
    const [task] = taskQueueStore.state.tasks;
    taskQueueStore.setState((state) => ({
      ...state,
      tasks: [
        {
          ...task,
          status: 'done' as const,
          outputPath: 'a.wav',
          outputFilePath: 'E:\\outputs\\a.wav',
          outputFilePathKind: 'backend' as const,
        },
      ],
    }));
    vi.mocked(apiJson).mockRejectedValue(new Error('offline'));

    await deleteTasks([task.id]);

    expect(vi.mocked(toast.error)).toHaveBeenCalledWith('taskQueue.deleteFailed');
  });

  it('treats outputs that are already missing as deleted', async () => {
    add('a');
    const [task] = taskQueueStore.state.tasks;
    mocks.bridge = { files: { deletePath: vi.fn().mockResolvedValue(false) } };
    taskQueueStore.setState((state) => ({
      ...state,
      tasks: [
        {
          ...task,
          status: 'done' as const,
          outputPath: 'missing.wav',
          outputFilePath: 'E:\\exports\\missing.wav',
          outputFilePathKind: 'native' as const,
        },
      ],
    }));
    vi.mocked(apiJson).mockResolvedValue({ deleted: 0, failed: [] });

    await deleteTasks([task.id]);

    expect(vi.mocked(toast.error)).not.toHaveBeenCalled();
  });

  it('cleans a backend copy that finishes saving after its task is deleted', async () => {
    const release = vi.fn();
    mocks.acquire.mockReturnValue(release);
    vi.mocked(consumeTaskStream).mockImplementation(async (_path, onEvent) => {
      onEvent({ type: 'done', id: 'take-1', audio_path: 'raw.wav' });
    });
    const save = deferred<{ output_file_name: string; output_file_path: string }>();
    vi.mocked(apiJson).mockImplementation(async (path: string) => {
      if (path === '/generate/job') return { job_id: 'job-1' };
      if (path === '/outputs/save') return save.promise;
      if (path === '/outputs/delete') return { deleted: 1, failed: [] };
      throw new Error(`Unexpected API call: ${path}`);
    });

    enqueueTask({ kind: 'design', config: config('race') });
    const [task] = taskQueueStore.state.tasks;
    await vi.waitFor(() => {
      expect(vi.mocked(apiJson)).toHaveBeenCalledWith('/outputs/save', expect.anything());
    });

    await deleteTasks([task.id]);
    save.resolve({ output_file_name: 'late.wav', output_file_path: 'E:\\outputs\\late.wav' });

    await vi.waitFor(() => expect(deletedFileBatches()).toEqual([['late.wav']]));
    await vi.waitFor(() => expect(release).toHaveBeenCalled());
    expect(taskQueueStore.state.tasks).toHaveLength(0);
    expect(vi.mocked(toast.success)).not.toHaveBeenCalled();
  });

  it('cleans a native export that finishes saving after its task is deleted', async () => {
    const release = vi.fn();
    mocks.acquire.mockReturnValue(release);
    const save = deferred<{ canceled: boolean; path?: string }>();
    const saveAudioToDirectory = vi.fn(() => save.promise);
    const deletePath = vi.fn().mockResolvedValue(true);
    mocks.bridge = { files: { saveAudioToDirectory, deletePath } };
    vi.mocked(consumeTaskStream).mockImplementation(async (_path, onEvent) => {
      onEvent({ type: 'done', output: 'audiobook_raw.m4b' });
    });
    vi.mocked(apiJson).mockImplementation(async (path: string) => {
      if (path === '/audiobook/job') return { job_id: 'job-2' };
      if (path === '/outputs/delete') return { deleted: 1, failed: [] };
      throw new Error(`Unexpected API call: ${path}`);
    });

    enqueueTask({
      kind: 'audiobook',
      config: { mode: 'audiobook', text: 'Book', format: 'm4b' },
      outputDir: 'E:\\Books',
      outputFileName: 'Book',
    });
    const [task] = taskQueueStore.state.tasks;
    await vi.waitFor(() => expect(saveAudioToDirectory).toHaveBeenCalledOnce());

    await deleteTasks([task.id]);
    save.resolve({ canceled: false, path: 'E:\\Books\\Book.m4b' });

    await vi.waitFor(() =>
      expect(deletePath).toHaveBeenCalledWith({ path: 'E:\\Books\\Book.m4b' }),
    );
    await vi.waitFor(() => expect(release).toHaveBeenCalled());
    expect(deletedFileBatches()).toEqual([]);
    expect(taskQueueStore.state.tasks).toHaveLength(0);
    expect(vi.mocked(toast.success)).not.toHaveBeenCalled();
  });
});

describe('failed task auto-requeue', () => {
  it('re-queues a failed run and succeeds on the automatic retry', async () => {
    const release = vi.fn();
    mocks.acquire.mockReturnValue(release);
    let submits = 0;
    vi.mocked(consumeTaskStream).mockImplementation(async (_path, onEvent) => {
      onEvent({ type: 'done', id: 'take-1', audio_path: 'raw.wav' });
    });
    vi.mocked(apiJson).mockImplementation(async (path: string) => {
      if (path === '/generate/job') {
        submits += 1;
        if (submits === 1) throw new Error('transient boom');
        return { job_id: `job-${submits}` };
      }
      if (path === '/outputs/save') {
        return { output_file_name: 'retry.wav', output_file_path: 'E:\\outputs\\retry.wav' };
      }
      throw new Error(`Unexpected API call: ${path}`);
    });

    enqueueTask({ kind: 'design', config: config('retry') });

    await vi.waitFor(() => expect(taskQueueStore.state.tasks[0].status).toBe('done'));
    expect(submits).toBe(2);
    expect(taskQueueStore.state.tasks[0].retryCount).toBe(1);
    expect(release).toHaveBeenCalled();
  });

  it('stops retrying once the auto-retry cap is reached', async () => {
    const release = vi.fn();
    mocks.acquire.mockReturnValue(release);
    vi.mocked(apiJson).mockImplementation(async (path: string) => {
      if (path === '/generate/job') throw new Error('permanent boom');
      throw new Error(`Unexpected API call: ${path}`);
    });

    enqueueTask({ kind: 'design', config: config('doomed') });

    await vi.waitFor(() => expect(taskQueueStore.state.tasks[0].status).toBe('failed'));
    // One original run + MAX_TASK_RETRIES automatic re-queues — then it stops.
    expect(taskQueueStore.state.tasks[0].retryCount).toBe(MAX_TASK_RETRIES);
    expect(vi.mocked(apiJson).mock.calls.filter(([path]) => path === '/generate/job')).toHaveLength(
      1 + MAX_TASK_RETRIES,
    );
    expect(release).toHaveBeenCalledTimes(1 + MAX_TASK_RETRIES);
  });

  it('resets the retry budget when the user re-runs a capped task via 继续', () => {
    add('capped');
    const [task] = taskQueueStore.state.tasks;
    taskQueueStore.setState((state) => ({
      ...state,
      paused: true,
      tasks: state.tasks.map((item) =>
        item.id === task.id
          ? { ...item, status: 'failed' as const, error: 'boom', retryCount: MAX_TASK_RETRIES }
          : item,
      ),
    }));

    resumeAll();

    const [restarted] = taskQueueStore.state.tasks;
    expect(restarted.status).toBe('queued');
    expect(restarted.retryCount).toBe(0);
    expect(restarted.error).toBeNull();
  });

  it('keeps a capped failed task failed across a restart but requeues an under-cap one', async () => {
    const base = {
      kind: 'design' as const,
      createdAt: 1,
      startedAt: 2,
      finishedAt: 3,
      progress: null,
      outputText: 'hello',
      outputPath: null,
      outputFilePath: null,
      error: 'boom',
      config: config('hello'),
      settingsSnapshot: {},
      dedupeKey: 'k',
    };
    localStorage.setItem(
      TASK_QUEUE_STORAGE_KEY,
      JSON.stringify({
        paused: false,
        tasks: [
          { ...base, id: 'capped', name: 'Capped', status: 'failed', retryCount: MAX_TASK_RETRIES },
          { ...base, id: 'fresh', name: 'Fresh', status: 'failed', retryCount: 1 },
        ],
      }),
    );
    vi.resetModules();

    const restored = await import('./task-queue');

    const tasks = restored.taskQueueStore.state.tasks;
    expect(tasks.find((task) => task.id === 'capped')?.status).toBe('failed');
    expect(tasks.find((task) => task.id === 'capped')?.retryCount).toBe(MAX_TASK_RETRIES);
    expect(tasks.find((task) => task.id === 'fresh')?.status).toBe('queued');
  });
});

describe('quiet queue notifications', () => {
  it('adds and finishes a task without popping a notification', async () => {
    const release = vi.fn();
    mocks.acquire.mockReturnValue(release);
    vi.mocked(consumeTaskStream).mockImplementation(async (_path, onEvent) => {
      onEvent({ type: 'done', id: 'take-1', audio_path: 'raw.wav' });
    });
    vi.mocked(apiJson).mockImplementation(async (path: string) => {
      if (path === '/generate/job') return { job_id: 'job-3' };
      if (path === '/outputs/save') {
        return { output_file_name: 'quiet.wav', output_file_path: 'E:\\outputs\\quiet.wav' };
      }
      throw new Error(`Unexpected API call: ${path}`);
    });

    // Rule §33: no toast on add, none on completion.
    enqueueTask({ kind: 'design', config: config('quiet') });

    await vi.waitFor(() => expect(taskQueueStore.state.tasks[0].status).toBe('done'));
    expect(release).toHaveBeenCalled();
    expect(vi.mocked(toast.success)).not.toHaveBeenCalled();
  });
});

describe('editing queued task parameters', () => {
  it('rewrites name, folder, text and config together with the dedupe key', () => {
    add('old text');
    const [task] = taskQueueStore.state.tasks;

    expect(
      updateQueuedTask(task.id, {
        outputFileName: 'chapter-one.wav',
        outputDir: 'E:\\Books',
        outputText: 'new text',
      }),
    ).toBe(true);

    const [edited] = taskQueueStore.state.tasks;
    expect(edited.outputFileName).toBe('chapter-one');
    expect(edited.outputDir).toBe('E:\\Books');
    expect(edited.outputText).toBe('new text');
    // The edited text is what the runner submits, not just what the row shows.
    expect(edited.config.text).toBe('new text');
    expect(
      enqueueTask({
        kind: 'clone',
        config: config('new text'),
        settingsSnapshot: {} as CloneSettings,
        refAudio: null,
        outputFileName: 'chapter-one',
        outputDir: 'E:\\Books',
      }),
    ).toBe('duplicate');
  });

  it('keeps the edited hyperparameters in the task config', () => {
    enqueueTask({
      kind: 'design',
      config: { text: 'hi', seed: 7, stream: false } as unknown as TaskConfig,
    });
    const [task] = taskQueueStore.state.tasks;

    updateQueuedTask(task.id, {
      config: { ...task.config, seed: 9, stream: true } as unknown as TaskConfig,
    });

    const [edited] = taskQueueStore.state.tasks;
    expect(edited.config).toMatchObject({ text: 'hi', seed: 9, stream: true });
  });

  it('drops the folder bookmark when the output folder changes', () => {
    add('bookmark');
    const [task] = taskQueueStore.state.tasks;
    taskQueueStore.setState((state) => ({
      ...state,
      tasks: state.tasks.map((item) =>
        item.id === task.id
          ? { ...item, outputDir: 'E:\\Old', outputDirBookmark: 'bookmark-old' }
          : item,
      ),
    }));

    updateQueuedTask(task.id, { outputDir: 'E:\\New' });

    const [edited] = taskQueueStore.state.tasks;
    expect(edited.outputDir).toBe('E:\\New');
    // The old sandbox bookmark only authorizes the old folder.
    expect(edited.outputDirBookmark).toBeNull();
  });

  it('rejects edits once the task is no longer queued', () => {
    add('locked');
    const [task] = taskQueueStore.state.tasks;
    for (const status of ['running', 'paused', 'done', 'failed', 'cancelled'] as const) {
      taskQueueStore.setState((state) => ({
        ...state,
        tasks: state.tasks.map((item) => (item.id === task.id ? { ...item, status } : item)),
      }));

      expect(updateQueuedTask(task.id, { outputFileName: 'changed' })).toBe(false);
      renameOutput(task.id, 'changed');
      const [unchanged] = taskQueueStore.state.tasks;
      expect(unchanged.outputFileName).toBe('locked');
      expect(unchanged.status).toBe(status);
    }
  });
});
