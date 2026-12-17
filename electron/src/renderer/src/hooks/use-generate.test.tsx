import { toast } from 'sonner';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GenerationProvider, useGenerateClone } from './use-generate';
import { patchCloneSettings } from '@/lib/store/clone-settings';
import { toGenerateForm } from '@/lib/api/generate';
import { consumeTaskStream } from '@/lib/api/event-stream';
import { setLatestOutput } from '@/lib/store/output';
import { queryKeys } from '@/lib/query';
import { resetTaskQueue, taskQueueStore, type QueueTask, type TaskKind } from '@/lib/task-queue';
import type { Profile } from '@/lib/api/types';
const modelStatus = vi.hoisted(() => ({
  value: { status: 'loading', loading: true } as {
    status: string;
    loading: boolean;
    sub_stage?: string;
    progress?: number;
  },
}));
/** Controls the `POST /generate/job` submission outcome for each test. */
const jobSubmit = vi.hoisted(() => ({ reject: null as Error | null }));
/**
 * Controls the job SSE stream: `impl(onEvent)` runs instead of the default
 * (one `done` event), enabling pending-run and progress-event scenarios.
 */
const jobEvents = vi.hoisted(() => ({
  impl: null as null | ((onEvent: (event: Record<string, unknown>) => boolean) => unknown),
}));
vi.mock('@/lib/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/client')>()),
  apiFetch: vi.fn(async () => ({ blob: async () => new Blob(['audio']) })),
  apiJson: vi.fn().mockImplementation((path: string) => {
    if (path === '/generate/job') {
      if (jobSubmit.reject) {
        const error = jobSubmit.reject;
        jobSubmit.reject = null;
        return Promise.reject(error);
      }
      return Promise.resolve({ job_id: 'job-1' });
    }
    return Promise.resolve(modelStatus.value);
  }),
}));
vi.mock('@/lib/api/event-stream', () => ({
  consumeTaskStream: vi.fn(
    (_path: string, onEvent: (event: Record<string, unknown>) => boolean) => {
      if (jobEvents.impl) return Promise.resolve(jobEvents.impl(onEvent));
      return Promise.resolve(
        onEvent({ type: 'done', id: 'take-1', audio_path: 'take.wav', duration: 1, gen_time: 1, seed: 1 }),
      );
    },
  ),
}));
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), info: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));
vi.mock('./use-clone-readiness', () => ({ useCloneInputsReadiness: () => null }));
vi.mock('./use-tts-readiness', () => ({ useTtsReadiness: () => null }));
const engine = vi.hoisted(() => ({
  vocabulary: undefined as 'tags' | 'freeform' | undefined,
  design: undefined as boolean | null | undefined,
  cloning: undefined as boolean | null | undefined,
}));
vi.mock('./use-engines', () => ({
  useEngines: () => ({
    activeTts: {
      instruct_vocabulary: engine.vocabulary,
      supports_voice_design: engine.design,
      supports_cloning: engine.cloning,
    },
  }),
}));
vi.mock('@/lib/api/generate', () => ({
  generateClone: vi.fn(),
  toGenerateForm: vi.fn(() => new FormData()),
  sanitizeInstruct: () => ({ instruct: '', unsupported: [], duplicates: [], conflicts: [] }),
}));
vi.mock('@/lib/store/output', () => ({ setLatestOutput: vi.fn() }));
function Consumer({ name }: { name: string }) {
  const state = useGenerateClone();
  return (
    <>
      <button onClick={() => void state.generate()}>
        {name}:{state.isGenerating ? 'running' : 'idle'}
      </button>
      <span data-testid={name + '-stage'}>{state.stage}</span>
      <span data-testid={name + '-model-stage'}>{state.modelStage}</span>
      <span data-testid={name + '-model-progress'}>{state.modelProgress}</span>
    </>
  );
}
describe('page-scoped composer state', () => {
  function runningAudiobook(): QueueTask {
    return {
      id: 'book',
      kind: 'audiobook',
      name: 'Book',
      status: 'running',
      createdAt: 1,
      startedAt: 1,
      finishedAt: null,
      progress: 10,
      accumulatedMs: 0,
      jobId: null,
      outputText: 'Chapter',
      outputPath: null,
      outputFileName: 'Book',
      outputDir: null,
      outputDirBookmark: null,
      outputFilePath: null,
      outputFilePathKind: null,
      error: null,
      retryCount: 0,
      config: { mode: 'audiobook', text: 'Chapter' },
      dedupeKey: 'book',
    };
  }

  function Scoped({ name, kinds }: { name: string; kinds?: readonly TaskKind[] }) {
    const state = useGenerateClone(kinds);
    return (
      <button onClick={() => void state.generate()}>
        {name}:{state.isGenerating ? 'running' : 'idle'}
      </button>
    );
  }

  it('leaves the clone and design pages usable while a queue task runs (basic requirement 14)', async () => {
    patchCloneSettings({ text: 'Hello', selectedProfileId: 'voice-1', autoPlay: false });
    taskQueueStore.setState(() => ({ paused: true, tasks: [runningAudiobook()] }));
    const view = render(
      <QueryClientProvider client={new QueryClient()}>
        <GenerationProvider>
          <Scoped name="clone" kinds={['clone']} />
          <Scoped name="design" kinds={['design']} />
        </GenerationProvider>
      </QueryClientProvider>,
    );
    try {
      expect(await screen.findByText('clone:idle')).toBeInTheDocument();
      expect(screen.getByText('design:idle')).toBeInTheDocument();

      // The clone page still accepts new work: clicking only queues it.
      fireEvent.click(screen.getByText('clone:idle'));
      await screen.findByText('clone:running');
      expect(screen.getByText('design:idle')).toBeInTheDocument();
      expect(toGenerateForm).not.toHaveBeenCalled();
    } finally {
      act(() => {
        view.unmount();
        resetTaskQueue();
      });
    }
  });
});

describe('shared generation lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    modelStatus.value = { status: 'loading', loading: true };
    jobSubmit.reject = null;
    jobEvents.impl = null;
  });
  it('keeps failures inline without a duplicate toast', async () => {
    patchCloneSettings({ text: 'Hello', selectedProfileId: 'voice-1', autoPlay: false });
    jobSubmit.reject = new Error('write failed');
    function ErrorConsumer() {
      const state = useGenerateClone();
      return (
        <>
          <button onClick={() => void state.generate()}>retry test</button>
          <span>{state.error}</span>
        </>
      );
    }
    render(
      <QueryClientProvider client={new QueryClient()}>
        <GenerationProvider>
          <ErrorConsumer />
        </GenerationProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByText('retry test'));
    await screen.findByText('write failed');
    expect(toast.error).not.toHaveBeenCalled();
    vi.mocked(toGenerateForm).mockClear();
  });
  it('shares progress across consumers and survives a view unmount', async () => {
    patchCloneSettings({ text: 'Hello', selectedProfileId: 'voice-1', autoPlay: false });
    let sendEvent!: (event: Record<string, unknown>) => boolean;
    let finish!: () => void;
    jobEvents.impl = (onEvent) =>
      new Promise<boolean>((resolve) => {
        sendEvent = onEvent;
        finish = () => resolve(true);
      });
    const client = new QueryClient();
    const tree = (editor: boolean) => (
      <QueryClientProvider client={client}>
        <GenerationProvider>
          {editor && <Consumer name="editor" />}
          <Consumer name="composer" />
        </GenerationProvider>
      </QueryClientProvider>
    );
    const view = render(tree(true));
    fireEvent.click(screen.getByText('editor:idle'));
    await screen.findByText('composer:running');
    await waitFor(() => expect(screen.getByTestId('composer-stage')).toHaveTextContent('loading'));
    act(() => {
      sendEvent({ type: 'progress', percent: 25 });
    });
    await waitFor(() =>
      expect(screen.getByTestId('composer-stage')).toHaveTextContent('receiving'),
    );
    view.rerender(tree(false));
    expect(vi.mocked(consumeTaskStream).mock.calls[0]?.[2]?.aborted).toBe(false);
    await act(async () => {
      sendEvent({ type: 'done', id: 'take-1', audio_path: 'take.wav', duration: 1, gen_time: 1, seed: 1 });
      finish();
    });
    await waitFor(() => expect(screen.getByText('composer:idle')).toBeInTheDocument());
    expect(consumeTaskStream).toHaveBeenCalledTimes(1);
    const outputArg = vi.mocked(setLatestOutput).mock.calls[0]?.[0];
    expect(outputArg).toMatchObject({ id: 'take-1', audioPath: 'take.wav' });
    // Rule §33: neither queueing nor finishing a task pops a toast.
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('surfaces the backend model-loading sub-stage and progress', async () => {
    patchCloneSettings({ text: 'Hello', selectedProfileId: 'voice-1', autoPlay: false });
    modelStatus.value = {
      status: 'loading',
      loading: true,
      sub_stage: 'compiling',
      progress: 62,
    };
    let sendEvent!: (event: Record<string, unknown>) => boolean;
    let finish!: () => void;
    jobEvents.impl = (onEvent) =>
      new Promise<boolean>((resolve) => {
        sendEvent = onEvent;
        finish = () => resolve(true);
      });

    render(
      <QueryClientProvider client={new QueryClient()}>
        <GenerationProvider>
          <Consumer name="runtime" />
        </GenerationProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByText('runtime:idle'));

    try {
      await waitFor(() =>
        expect(screen.getByTestId('runtime-model-stage')).toHaveTextContent('compiling'),
      );
      expect(screen.getByTestId('runtime-model-progress')).toHaveTextContent('62');
    } finally {
      await act(async () => {
        sendEvent({ type: 'done', id: 'take-2', audio_path: 'take.wav', duration: 1, gen_time: 1, seed: 1 });
        finish();
      });
    }
  });
});

it('design generation ignores a selected clone profile and sends its own script and seed', async () => {
  patchCloneSettings({ text: 'Clone script', selectedProfileId: 'clone-profile', autoPlay: false });
  jobSubmit.reject = new Error('stop after request');
  function DesignConsumer() {
    const state = useGenerateClone();
    return (
      <>
        <button
          onClick={() =>
            void state.generateDesign({ text: 'Design script', instruct: 'male', seed: 42 })
          }
        >
          design test
        </button>
        <span>{state.error}</span>
      </>
    );
  }
  render(
    <QueryClientProvider client={new QueryClient()}>
      <GenerationProvider>
        <DesignConsumer />
      </GenerationProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByText('design test'));
  await screen.findByText('stop after request');
  expect(toGenerateForm).toHaveBeenCalledWith(
    expect.objectContaining({
      text: 'Design script',
      seed: 42,
      profileId: null,
      refAudio: null,
      refText: undefined,
    }),
  );
});

it('attributes generation to an explicitly selected designed voice', async () => {
  jobSubmit.reject = new Error('stop after request');
  function DesignConsumer() {
    const state = useGenerateClone();
    return (
      <>
        <button
          onClick={() =>
            void state.generateDesign({
              text: 'Profile script',
              instruct: 'female',
              seed: 7,
              profileId: 'design-profile',
            })
          }
        >
          profile design test
        </button>
        <span>{state.error}</span>
      </>
    );
  }
  render(
    <QueryClientProvider client={new QueryClient()}>
      <GenerationProvider>
        <DesignConsumer />
      </GenerationProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByText('profile design test'));
  await screen.findByText('stop after request');
  expect(toGenerateForm).toHaveBeenCalledWith(
    expect.objectContaining({ profileId: 'design-profile', text: 'Profile script', seed: 7 }),
  );
});

it.each([
  ['freeform', 'raspy old female, scottish accent', 'freeform'],
  [undefined, '', 'tags'],
] as const)(
  'forwards design prose only to free-form engines (#2389, %s)',
  async (vocabulary, sent, expectedVocabulary) => {
    engine.vocabulary = vocabulary;
    jobSubmit.reject = new Error('stop');
    function DesignConsumer() {
      const state = useGenerateClone();
      return (
        <button
          onClick={() =>
            void state.generateDesign({
              text: 'Hi',
              instruct: 'raspy old female, scottish accent',
              seed: 1,
            })
          }
        >
          design {state.instructVocabulary}
        </button>
      );
    }
    render(
      <QueryClientProvider client={new QueryClient()}>
        <GenerationProvider>
          <DesignConsumer />
        </GenerationProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByText('design ' + expectedVocabulary));
    await waitFor(() => expect(toGenerateForm).toHaveBeenCalled());
    expect(toGenerateForm).toHaveBeenCalledWith(
      expect.objectContaining({ instruct: sent, instructVocabulary: expectedVocabulary }),
    );
    engine.vocabulary = undefined;
    jobSubmit.reject = null;
  },
);

it.each([
  [false, 'design', false],
  [null, 'none', true],
  [true, 'none', true],
] as const)(
  'blocks Voice Design on an engine that declares it cannot design (supports_voice_design=%s)',
  async (design, expectedBlocker, sends) => {
    engine.design = design;
    vi.mocked(toGenerateForm).mockClear();
    jobSubmit.reject = new Error('stop');
    function DesignConsumer() {
      const state = useGenerateClone();
      return (
        <button onClick={() => void state.generateDesign({ text: 'Hi', instruct: 'male', seed: 1 })}>
          blocker {state.designBlocker ?? 'none'} {String(state.canGenerateDesign)}
        </button>
      );
    }
    render(
      <QueryClientProvider client={new QueryClient()}>
        <GenerationProvider>
          <DesignConsumer />
        </GenerationProvider>
      </QueryClientProvider>,
    );
    const button = screen.getByText(`blocker ${expectedBlocker} ${String(sends)}`);
    fireEvent.click(button);
    if (sends) await waitFor(() => expect(toGenerateForm).toHaveBeenCalled());
    else {
      await act(async () => {});
      expect(toGenerateForm).not.toHaveBeenCalled();
    }
    engine.design = undefined;
    jobSubmit.reject = null;
  },
);

it.each([
  ['a saved design voice with a sample', { ref_audio_path: 'design.wav' }, false, true, 'none', true],
  ['a locked design voice', { is_locked: 1, locked_audio_path: 'locked.wav' }, false, true, 'none', true],
  ['a saved design voice without a sample', {}, false, true, 'design', false],
  // KittenTTS / Supertonic-3 ignore reference audio: the saved voice would
  // silently become a preset one, so the re-render stays blocked.
  ['a saved sample on a preset-only engine', { ref_audio_path: 'design.wav' }, false, false, 'cloning', false],
  ['a saved sample on an undeclared preset-only engine', { ref_audio_path: 'design.wav' }, null, false, 'cloning', false],
  ['a locked take on a preset-only engine', { is_locked: 1, locked_audio_path: 'locked.wav' }, false, false, 'cloning', false],
  ['a sampleless design on a preset-only engine', {}, false, false, 'design', false],
] as const)(
  're-renders %s only when the engine can clone its sample',
  async (_label, sample, design, cloning, expectedBlocker, sends) => {
    engine.design = design;
    engine.cloning = cloning;
    vi.mocked(toGenerateForm).mockClear();
    jobSubmit.reject = new Error('stop');
    const profile = {
      id: 'voice-design',
      kind: 'design',
      ref_audio_path: null,
      ...sample,
    } as unknown as Profile;
    const client = new QueryClient();
    client.setQueryData(queryKeys.profiles, [profile]);
    function DesignConsumer() {
      const state = useGenerateClone();
      return (
        <button
          onClick={() =>
            void state.generateDesign({ text: 'Hi', instruct: 'male', profileId: profile.id })
          }
        >
          linked {state.designBlockerFor(profile) ?? 'none'}
        </button>
      );
    }
    render(
      <QueryClientProvider client={client}>
        <GenerationProvider>
          <DesignConsumer />
        </GenerationProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByText(`linked ${expectedBlocker}`));
    if (sends) {
      await waitFor(() => expect(toGenerateForm).toHaveBeenCalled());
      expect(toGenerateForm).toHaveBeenCalledWith(
        expect.objectContaining({ profileId: profile.id, seed: undefined }),
      );
    } else {
      await act(async () => {});
      expect(toGenerateForm).not.toHaveBeenCalled();
    }
    engine.design = undefined;
    engine.cloning = undefined;
    jobSubmit.reject = null;
  },
);
