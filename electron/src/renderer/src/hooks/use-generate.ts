import { useCloneInputsReadiness } from './use-clone-readiness';
import type { CloneBlocker } from '@/lib/clone-readiness';
import { setWorkspace } from '@/lib/store/workspace';
import {
  createContext,
  createElement,
  useContext,
  type ReactNode,
  useCallback,
  useEffect,
  useState,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { apiJson } from '@/lib/api/client';
import { sanitizeInstruct } from '@/lib/api/generate';
import type {
  CloneGenerateInput,
  DesignRecipe,
  EnginesResponse,
  InstructVocabulary,
  Profile,
} from '@/lib/api/types';
import { effectiveSamplingSteps } from '@/lib/audio/quality';
import { cachedTtsLanguagesSupported } from '@/lib/language-options';
import { tr } from '@/lib/i18n-text';
import { queryKeys } from '@/lib/query';
import { cloneSettingsStore } from '@/lib/store/clone-settings';
import { referenceStore } from '@/lib/store/reference';
import { useTtsReadiness } from './use-tts-readiness';
import { useEngines } from './use-engines';
import { recordActionBreadcrumb } from '@/lib/report-breadcrumb';
import {
  cancelTask,
  displayedTask,
  enqueueTask,
  isTerminal,
  taskSeconds,
  useTaskClock,
  useTaskQueue,
  type QueueState,
  type TaskKind,
} from '@/lib/task-queue';

export interface DesignGenerateInput {
  text: string;
  instruct: string;
  /** Omitted to use the linked profile's own (possibly unset) seed. */
  seed?: number;
  language?: string;
  profileId?: string | null;
  /** Stored with the take so reopening it rebuilds the same draft (#2389). */
  recipe?: DesignRecipe;
}

/**
 * `design`: the engine can't design and there is no saved sample to clone.
 * `cloning`: a saved sample would be re-rendered, but the engine ignores
 * reference audio, so it would speak with a preset voice instead.
 */
type DesignBlocker = 'engine' | 'loading' | 'design' | 'cloning' | null;

/**
 * True when re-rendering this linked design profile clones its saved sample
 * (the locked take, else the rendered sample), so the engine designs nothing.
 * Mirrors /generate's profile conditioning for an undiverged design request.
 */
export function clonesSavedSample(profile: Profile | null | undefined): boolean {
  return Boolean(
    profile && ((profile.is_locked && profile.locked_audio_path) || profile.ref_audio_path),
  );
}

export interface UseGenerateClone {
  generateDesign(input: DesignGenerateInput): Promise<void>;
  generate(): Promise<void>;
  cancel(): void;
  /**
   * This page's own task is running. Status belongs to the task queue dock —
   * page composers must stay ready and never disable their controls on it
   * (basic requirement 14), so do not re-mirror this as a composer state.
   */
  isGenerating: boolean;
  elapsedSeconds: number;
  /** 0..100 while the WAV body streams in; null when unknown. */
  progress: number | null;
  stage: 'preparing' | 'loading' | 'generating' | 'receiving';
  modelStage: 'importing' | 'loading_weights' | 'loading_asr' | 'compiling' | null;
  /** 0..100 reported while model weights or runtime are loading. */
  modelProgress: number | null;
  error: string | null;
  clearError(): void;
  canGenerate: boolean;
  canGenerateDesign: boolean;
  /** `design`: the active engine needs a reference clip, so it can't design. */
  designBlocker: DesignBlocker;
  /**
   * The blocker for re-rendering `profile`: cloning its saved sample isn't
   * design, but it does need an engine that reads reference audio.
   */
  designBlockerFor(profile: Profile | null | undefined): DesignBlocker;
  cloneBlocker: CloneBlocker;
  /** How the active engine reads `instruct`: OmniVoice tags or as written (#2389). */
  instructVocabulary: InstructVocabulary;
}

function announceInstructWarnings(free: string): string {
  const { instruct, unsupported, duplicates, conflicts } = sanitizeInstruct(free);
  if (unsupported.length) {
    toast.warning(tr('tts_errors.ignored_unsupported', { items: unsupported.join(', ') }));
  }
  if (duplicates.length) {
    toast.warning(tr('tts_errors.ignored_duplicate', { items: duplicates.join(', ') }));
  }
  if (conflicts.length) {
    toast.warning(tr('tts_errors.ignored_conflict', { items: conflicts.join(', ') }));
  }
  return instruct;
}

/**
 * Task kinds a page reads its composer state from. Rule §14: a page must keep
 * working while the queue runs a task it does not own, so a page asks for its
 * own kinds instead of reading the queue's global running task.
 */
export const COMPOSER_TASK_KINDS: readonly TaskKind[] = ['clone', 'design'];

/**
 * The provider's shared state: everything that is the same for every consumer.
 * Task-derived fields (`isGenerating`, progress, elapsed, stage, error) live in
 * `useGenerateClone`, because they depend on which task kinds the page owns.
 */
interface GenerationController {
  queue: QueueState;
  now: number;
  polledStage: 'loading' | 'generating';
  modelStage: UseGenerateClone['modelStage'];
  modelProgress: number | null;
  dismissedErrorTaskId: string | null;
  dismissError(taskId: string | null): void;
  generate(): Promise<void>;
  generateDesign(input: DesignGenerateInput): Promise<void>;
  canGenerate: boolean;
  canGenerateDesign: boolean;
  designBlocker: DesignBlocker;
  designBlockerFor(profile: Profile | null | undefined): DesignBlocker;
  cloneBlocker: CloneBlocker;
  instructVocabulary: InstructVocabulary;
}

function useGenerateController(): GenerationController {
  const queryClient = useQueryClient();
  const inputBlocker = useCloneInputsReadiness();
  const ttsBlocker = useTtsReadiness();
  const cloneEngineBlocker = useTtsReadiness('clone');
  const blocker = cloneEngineBlocker ?? inputBlocker;
  const activeTts = useEngines().activeTts;
  const instructVocabulary = activeTts?.instruct_vocabulary ?? 'tags';
  // An engine that declares it can't design would only fail inside the
  // engine (and /generate refuses it); say so before anything starts.
  const designBlocker: DesignBlocker =
    activeTts?.supports_voice_design === false ? 'design' : ttsBlocker;
  const cannotClone = activeTts?.supports_cloning === false;
  const designBlockerFor = useCallback(
    (profile: Profile | null | undefined): DesignBlocker => {
      if (!clonesSavedSample(profile)) return designBlocker;
      // /generate refuses a saved sample on an engine that ignores it.
      return ttsBlocker ?? (cannotClone ? 'cloning' : null);
    },
    [cannotClone, designBlocker, ttsBlocker],
  );
  const queue = useTaskQueue();
  const now = useTaskClock();
  // Any queued or running synthesis — of any kind — means the model runtime is
  // about to change state, so the faster status poll stays on.
  const active = queue.tasks.some((task) => !isTerminal(task.status));
  const [polledStage, setPolledStage] = useState<'loading' | 'generating'>('generating');
  const [modelStage, setModelStage] = useState<UseGenerateClone['modelStage']>(null);
  const [modelProgress, setModelProgress] = useState<number | null>(null);
  // A failure stays visible until the user dismisses it or another task runs.
  const [dismissedErrorTaskId, setDismissedErrorTaskId] = useState<string | null>(null);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const model = await apiJson<{
          status: string;
          loading?: boolean;
          sub_stage?: string;
          progress?: number;
          checkpoint?: string | null;
          detail?: string | null;
          error?: string | null;
        }>('/model/status', { signal: controller.signal });
        if (!controller.signal.aborted) {
          // The composer and Engine Ready panel describe the same runtime.
          // Publish this faster generation-time sample instead of making the
          // sidebar wait for its slower idle poll.
          queryClient.setQueryData(['sidebar-model-status'], model);
          const nextModelStage = [
            'importing',
            'loading_weights',
            'loading_asr',
            'compiling',
          ].includes(model.sub_stage ?? '')
            ? (model.sub_stage as UseGenerateClone['modelStage'])
            : null;
          setModelStage(nextModelStage);
          setModelProgress(
            typeof model.progress === 'number' ? Math.max(0, Math.min(100, model.progress)) : null,
          );
          setPolledStage(model.loading || model.status === 'loading' ? 'loading' : 'generating');
        }
      } catch {
        /* Status is optional; never interrupt the generation request. */
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 750);
    };
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [active, queryClient]);

  const generate = useCallback(
    async (design?: DesignGenerateInput) => {
      const settings = cloneSettingsStore.state;
      const reference = referenceStore.state;
      if (
        !cachedTtsLanguagesSupported(queryClient, design ? 'tts' : 'clone', [
          design?.language ?? settings.language,
        ])
      ) {
        toast.error(tr('languagePicker.chooseSupported'));
        return;
      }
      if (
        design
          ? designBlockerFor(
              design.profileId
                ? queryClient
                    .getQueryData<Profile[]>(queryKeys.profiles)
                    ?.find((profile) => profile.id === design.profileId)
                : null,
            ) || !design.text.trim()
          : blocker ||
            !settings.text.trim() ||
            (!settings.selectedProfileId && !reference.file?.size)
      ) {
        if (blocker === 'reference') setWorkspace({ panel: 'voice' });
        return;
      }
      const free = design?.instruct ?? settings.instruct;
      // Only OmniVoice's closed tag set needs reducing; other engines read the
      // description natively and would lose whatever the sanitizer drops.
      const instruct = !free.trim()
        ? ''
        : instructVocabulary === 'freeform'
          ? free.trim()
          : announceInstructWarnings(free);
      const refAudio = design || settings.selectedProfileId ? null : reference.file;
      const config: Omit<CloneGenerateInput, 'refAudio'> = {
        text: design?.text ?? settings.text,
        seed: design?.seed,
        language: design?.language ?? settings.language,
        profileId: design ? (design.profileId ?? null) : settings.selectedProfileId,
        refText: design ? undefined : settings.refText,
        instruct,
        instructVocabulary,
        designRecipe: design?.recipe,
        steps: effectiveSamplingSteps(
          settings.steps,
          queryClient.getQueryData<EnginesResponse>(queryKeys.engines)?.tts?.active,
        ),
        wavBits: settings.wavBits,
        effectPreset: settings.effectPreset,
        cfg: settings.cfg,
        speed: settings.speed,
        tShift: settings.tShift,
        posTemp: settings.posTemp,
        classTemp: settings.classTemp,
        layerPenalty: settings.layerPenalty,
        denoise: settings.denoise,
        postprocess: settings.postprocess,
        duration: settings.duration,
      };
      const result = enqueueTask({
        kind: design ? 'design' : 'clone',
        config,
        settingsSnapshot: settings,
        refAudio,
      });
      if (result === 'duplicate') {
        toast.warning(tr('taskQueue.duplicate'));
        return;
      }
      recordActionBreadcrumb(`generate:${design ? 'design' : 'clone'}:start`);
      // Rule §33: a queued task is silent — the dock row shows it; only a
      // duplicate still warns.
    },
    [queryClient, blocker, designBlockerFor, instructVocabulary],
  );

  return {
    queue,
    now,
    polledStage,
    modelStage,
    modelProgress,
    dismissedErrorTaskId,
    dismissError: setDismissedErrorTaskId,
    generate: () => generate(),
    generateDesign: generate,
    canGenerate: blocker === null,
    canGenerateDesign: designBlocker === null,
    designBlocker,
    designBlockerFor,
    cloneBlocker: blocker,
    instructVocabulary,
  };
}

const GenerationContext = createContext<GenerationController | null>(null);
export function GenerationProvider({ children }: { children: ReactNode }) {
  const value = useGenerateController();
  return createElement(GenerationContext.Provider, { value }, children);
}

/**
 * Composer state for the task kinds this page owns.
 *
 * Rule §14: pass the page's own kinds (the clone page `['clone']`, Voice Design
 * `['design']`) so a task running elsewhere in the queue — an audiobook render,
 * a long story — leaves the page fully usable. With no argument the hook covers
 * every synthesis kind, which is what global surfaces (the command palette)
 * need.
 */
export function useGenerateClone(
  kinds: readonly TaskKind[] = COMPOSER_TASK_KINDS,
): UseGenerateClone {
  const controller = useContext(GenerationContext);
  if (!controller) throw new Error('GenerationProvider is required');
  const task = displayedTask(controller.queue, kinds);
  const isGenerating = Boolean(task && !isTerminal(task.status));
  const progress = task?.progress ?? null;
  const elapsedSeconds = task ? taskSeconds(task, controller.now) : 0;
  const stage: UseGenerateClone['stage'] =
    progress !== null
      ? 'receiving'
      : task?.status === 'queued'
        ? 'preparing'
        : isGenerating
          ? controller.polledStage
          : 'preparing';
  const error =
    task && task.status === 'failed' && task.id !== controller.dismissedErrorTaskId
      ? task.error
      : null;
  const cancel = useCallback(() => {
    if (task && !isTerminal(task.status)) cancelTask(task.id);
  }, [task]);
  const clearError = useCallback(() => {
    controller.dismissError(task?.id ?? null);
  }, [controller, task]);
  return {
    generate: controller.generate,
    generateDesign: controller.generateDesign,
    cancel,
    isGenerating,
    elapsedSeconds,
    progress,
    stage,
    modelStage: controller.modelStage,
    modelProgress: controller.modelProgress,
    error,
    clearError,
    canGenerate: controller.canGenerate,
    canGenerateDesign: controller.canGenerateDesign,
    designBlocker: controller.designBlocker,
    designBlockerFor: controller.designBlockerFor,
    cloneBlocker: controller.cloneBlocker,
    instructVocabulary: controller.instructVocabulary,
  };
}
