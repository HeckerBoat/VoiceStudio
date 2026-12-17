import { useEffect, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowDownIcon,
  ArrowDownToLineIcon,
  ArrowUpIcon,
  ArrowUpToLineIcon,
  ChevronDownIcon,
  DownloadIcon,
  EraserIcon,
  FolderOpenIcon,
  ListChecksIcon,
  PauseIcon,
  PlayIcon,
  SquareCheckIcon,
  SquareIcon,
  Trash2Icon,
  XIcon,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { getBridge } from '@/components/bridge';
import { useBackendStatus } from '@/hooks/use-backend-status';
import { ConfirmDialog } from '@/features/clone/confirm-dialog';
import {
  cancelAll,
  clearAll,
  clearCompleted,
  completedTasks,
  completedTasksHaveOutputs,
  deleteTasks,
  reconcileWithBackend,
  startRestoredQueue,
  downloadAll,
  downloadTask,
  isTerminal,
  moveTasks,
  pauseAll,
  renameOutput,
  resumeAll,
  taskDisplayName,
  taskOutputExtension,
  taskSeconds,
  updateQueuedTask,
  useOutputsDir,
  useTaskClock,
  useTaskQueue,
  type QueueTask,
  type TaskConfig,
  type TaskStatus,
} from '@/lib/task-queue';
import { cn } from '@/lib/utils';

const STATUS_CLASS: Record<TaskStatus, string> = {
  queued: 'text-muted-foreground',
  running: 'text-primary',
  paused: 'text-amber-500',
  done: 'text-emerald-500',
  failed: 'text-destructive',
  cancelled: 'text-muted-foreground',
};

function StatusLabel({ status }: { status: TaskStatus }) {
  const { t } = useTranslation();
  return (
    <span className={cn('shrink-0 text-[11px] font-medium', STATUS_CLASS[status])}>
      {t(`taskQueue.${status}`)}
    </span>
  );
}

function OutputNameInput({ task }: { task: QueueTask }) {
  const { t } = useTranslation();
  const [value, setValue] = useState(task.outputFileName);
  useEffect(() => setValue(task.outputFileName), [task.outputFileName]);
  // Rule §15: parameters are editable while the task is 排队中 only.
  const locked = task.status !== 'queued';
  const commit = () => {
    if (!locked && value !== task.outputFileName) renameOutput(task.id, value);
  };
  return (
    <label className="flex flex-col gap-1 text-xs">
      <span className="text-muted-foreground">{t('taskQueue.outputFileName')}</span>
      <Input
        value={value}
        disabled={locked}
        onChange={(event) => setValue(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') commit();
        }}
        placeholder={t('taskQueue.outputFileNamePlaceholder')}
        className="h-7 text-xs"
      />
    </label>
  );
}

/** Output folder of a queued task: typed absolute path or the folder picker. */
function OutputFolderInput({ task }: { task: QueueTask }) {
  const { t } = useTranslation();
  const backendDir = useOutputsDir();
  const [value, setValue] = useState(task.outputDir ?? '');
  useEffect(() => setValue(task.outputDir ?? ''), [task.outputDir]);
  const locked = task.status !== 'queued';
  const bridge = getBridge();
  const commit = (next: string, bookmark?: string) => {
    if (locked) return;
    if (next.trim() === (task.outputDir ?? '')) return;
    updateQueuedTask(task.id, {
      outputDir: next,
      ...(bookmark !== undefined ? { outputDirBookmark: bookmark } : {}),
    });
  };
  const pickFolder = async () => {
    const picked = await bridge?.files.chooseDirectory(t('taskQueue.outputDir'));
    if (!picked) return;
    setValue(picked.path);
    commit(picked.path, picked.bookmark ?? undefined);
  };
  return (
    <label className="flex flex-col gap-1 text-xs">
      <span className="text-muted-foreground">{t('taskQueue.outputDir')}</span>
      <span className="flex items-center gap-1">
        <Input
          value={value}
          disabled={locked}
          onChange={(event) => setValue(event.target.value)}
          onBlur={() => commit(value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') commit(value);
          }}
          placeholder={backendDir ?? t('taskQueue.outputDirPlaceholder')}
          className="h-7 font-mono text-[11px]"
        />
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="shrink-0"
          disabled={locked || !bridge}
          aria-label={t('taskQueue.outputDir')}
          title={t('taskQueue.outputDir')}
          onClick={() => void pickFolder()}
        >
          <FolderOpenIcon />
        </Button>
      </span>
    </label>
  );
}

function OutputTextInput({ task }: { task: QueueTask }) {
  const { t } = useTranslation();
  const [value, setValue] = useState(task.outputText);
  useEffect(() => setValue(task.outputText), [task.outputText]);
  const locked = task.status !== 'queued';
  const commit = () => {
    if (!locked && value !== task.outputText) updateQueuedTask(task.id, { outputText: value });
  };
  if (locked) {
    return (
      <p className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words rounded bg-muted px-2 py-1">
        {task.outputText || '—'}
      </p>
    );
  }
  return (
    <Textarea
      value={value}
      onChange={(event) => setValue(event.target.value)}
      onBlur={commit}
      rows={3}
      aria-label={t('taskQueue.outputText')}
      className="max-h-32 min-h-16 text-xs"
    />
  );
}

const HIDDEN_CONFIG_KEYS = new Set(['mode', 'text']);
const INVALID_CONFIG_VALUE = Symbol('invalid-config-value');

function formatConfigValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/** Keeps a hyperparameter's type: numbers stay numbers, objects stay JSON. */
function parseConfigValue(raw: string, previous: unknown): unknown {
  if (typeof previous === 'number') {
    const parsed = Number(raw.trim());
    return raw.trim() === '' || !Number.isFinite(parsed) ? INVALID_CONFIG_VALUE : parsed;
  }
  if (previous !== null && typeof previous === 'object') {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return INVALID_CONFIG_VALUE;
    }
  }
  return raw;
}

function Detail({ task, now }: { task: QueueTask; now: number }) {
  const { t } = useTranslation();
  const backendDir = useOutputsDir();
  const dir = task.outputDir ?? backendDir;
  const extension = taskOutputExtension(task);
  const composed = dir
    ? `${dir}${dir.includes('\\') ? '\\' : '/'}${task.outputFileName}.${extension}`
    : null;
  const config = task.config as unknown as Record<string, unknown>;
  const editable = task.status === 'queued';
  const kindLabel =
    task.kind === 'audiobook'
      ? t('audiobook.title')
      : t(`taskQueue.kind.${task.kind}` as 'taskQueue.kind.clone' | 'taskQueue.kind.design');
  const configEntries = Object.entries(config).filter(([key]) => !HIDDEN_CONFIG_KEYS.has(key));
  return (
    <div className="flex flex-col gap-3 border-t border-border/50 bg-muted/20 px-3 py-3 text-xs">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground">
        <span className="flex items-center gap-1">
          {t('taskQueue.status')}
          <StatusLabel status={task.status} />
        </span>
        <span className="tabular-nums">
          {t('taskQueue.elapsed')}
          {`${taskSeconds(task, now)}s`}
        </span>
        <span className="tabular-nums">
          {t('taskQueue.createdAt')}
          {new Date(task.createdAt).toLocaleString()}
        </span>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <OutputNameInput task={task} />
        {editable ? <OutputFolderInput task={task} /> : null}
      </div>

      <div className="flex flex-col gap-1">
        <span className="text-muted-foreground">{t('taskQueue.outputPath')}</span>
        <div className="flex min-w-0 items-center gap-1">
          <code className="min-w-0 flex-1 truncate rounded bg-muted px-1.5 py-1 text-[11px]">
            {task.outputFilePath ?? composed ?? '—'}
          </code>
          {task.outputFilePath ? (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t('taskQueue.showInFolder')}
              title={t('taskQueue.showInFolder')}
              onClick={() => void getBridge()?.files.revealPath(task.outputFilePath as string)}
            >
              <FolderOpenIcon />
            </Button>
          ) : null}
        </div>
      </div>

      <div className="flex flex-col gap-1">
        <span className="text-muted-foreground">{t('taskQueue.outputText')}</span>
        <OutputTextInput task={task} />
      </div>

      {task.error ? (
        <div className="flex flex-col gap-1">
          <span className="text-muted-foreground">{t('taskQueue.error')}</span>
          <p className="break-words rounded bg-destructive/10 px-2 py-1 text-destructive">
            {task.error}
          </p>
        </div>
      ) : null}

      <div className="flex flex-col gap-1">
        <span className="flex items-center gap-2 text-muted-foreground">
          {t('taskQueue.params')}
          {!editable ? (
            <span className="text-[11px] text-muted-foreground/70">{t('taskQueue.editHint')}</span>
          ) : null}
        </span>
        <dl className="grid grid-cols-[minmax(0,120px)_minmax(0,1fr)] gap-x-2 gap-y-0.5 rounded bg-muted px-2 py-1.5">
          <dt className="text-muted-foreground">kind</dt>
          <dd>{kindLabel}</dd>
          {configEntries.map(([key, value]) =>
            editable ? (
              <ConfigEditRow
                key={key}
                name={key}
                value={value}
                onCommit={(next) =>
                  updateQueuedTask(task.id, {
                    config: { ...config, [key]: next } as unknown as TaskConfig,
                  })
                }
              />
            ) : (
              <ConfigRow key={key} name={key} value={value} />
            ),
          )}
        </dl>
      </div>

      <div className="flex justify-end gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={!task.outputPath}
          onClick={() => void downloadTask(task.id)}
        >
          <DownloadIcon />
          {t('taskQueue.download')}
        </Button>
        <Button variant="outline" size="sm" onClick={() => void deleteTasks([task.id])}>
          <Trash2Icon />
          {t('taskQueue.deleteSelected')}
        </Button>
      </div>
    </div>
  );
}

function ConfigRow({ name, value }: { name: string; value: unknown }) {
  const shown =
    value === null || value === undefined || value === ''
      ? '—'
      : typeof value === 'object'
        ? JSON.stringify(value)
        : String(value);
  return (
    <>
      <dt className="truncate font-mono text-[11px] text-muted-foreground">{name}</dt>
      <dd className="truncate" title={shown}>
        {shown}
      </dd>
    </>
  );
}

/** Editable hyperparameter row, committed on blur or Enter. */
function ConfigEditRow({
  name,
  value,
  onCommit,
}: {
  name: string;
  value: unknown;
  onCommit: (next: unknown) => void;
}) {
  const [raw, setRaw] = useState(() => formatConfigValue(value));
  useEffect(() => setRaw(formatConfigValue(value)), [value]);
  if (typeof value === 'boolean') {
    return (
      <>
        <dt className="truncate font-mono text-[11px] text-muted-foreground">{name}</dt>
        <dd>
          <input
            type="checkbox"
            checked={value}
            aria-label={name}
            className="size-3.5"
            onChange={(event) => onCommit(event.target.checked)}
          />
        </dd>
      </>
    );
  }
  const commit = () => {
    if (raw === formatConfigValue(value)) return;
    const parsed = parseConfigValue(raw, value);
    if (parsed === INVALID_CONFIG_VALUE) {
      setRaw(formatConfigValue(value));
      return;
    }
    onCommit(parsed);
  };
  return (
    <>
      <dt className="truncate font-mono text-[11px] text-muted-foreground">{name}</dt>
      <dd>
        <Input
          value={raw}
          aria-label={name}
          onChange={(event) => setRaw(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === 'Enter') commit();
          }}
          className="h-6 text-[11px]"
        />
      </dd>
    </>
  );
}

function TaskRow({
  task,
  now,
  selected,
  expanded,
  onToggleSelected,
  onToggleExpanded,
}: {
  task: QueueTask;
  now: number;
  selected: boolean;
  expanded: boolean;
  onToggleSelected: () => void;
  onToggleExpanded: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="border-b border-border/50 last:border-b-0">
      <div
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        onClick={onToggleExpanded}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onToggleExpanded();
          }
        }}
        className="flex cursor-pointer items-center gap-2 px-3 py-2 hover:bg-muted/40"
      >
        <input
          type="checkbox"
          checked={selected}
          aria-label={t('taskQueue.select')}
          className="size-3.5 shrink-0"
          onClick={(event) => event.stopPropagation()}
          onChange={onToggleSelected}
        />
        <span className="min-w-0 flex-1 truncate text-xs" title={taskDisplayName(task)}>
          {taskDisplayName(task)}
        </span>
        <StatusLabel status={task.status} />
        <span className="w-10 shrink-0 text-right text-[11px] tabular-nums text-muted-foreground">
          {`${taskSeconds(task, now)}s`}
        </span>
        <ChevronDownIcon
          className={cn('size-3.5 shrink-0 transition-transform', expanded && 'rotate-180')}
          aria-hidden="true"
        />
      </div>
      {expanded ? <Detail task={task} now={now} /> : null}
    </div>
  );
}

type TaskQueueDockProps = {
  attached: boolean;
  onDragStart: (event: ReactPointerEvent) => void;
  consumeSuppressedClick: () => boolean;
};

export function TaskQueueDock({
  attached,
  onDragStart,
  consumeSuppressedClick,
}: TaskQueueDockProps) {
  const { t } = useTranslation();
  const { tasks, paused } = useTaskQueue();
  const backend = useBackendStatus();
  const now = useTaskClock();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [confirmClearDone, setConfirmClearDone] = useState(false);

  // A restart restores unfinished work as queued tasks; resume it as soon as
  // the local backend is reachable instead of waiting for another submission.
  // Tasks already submitted to the backend are first re-synced from the
  // persisted jobs rows — the render kept running across the reload. The queue
  // itself then waits for the backend's TTS model warm-up before it starts, so
  // failed tasks re-enter 排队中 and exactly one of them becomes 执行中.
  useEffect(() => {
    if (backend.stage !== 'ready') return;
    reconcileWithBackend();
    startRestoredQueue();
  }, [backend.stage]);

  const running = tasks.find((task) => task.status === 'running');
  const pending = tasks.some((task) => !isTerminal(task.status));
  // 继续 re-runs every task that still has work (paused/failed/cancelled), so
  // the button stays useful after a failure or an explicit cancel.
  const resumable = tasks.some(
    (task) => task.status === 'paused' || task.status === 'failed' || task.status === 'cancelled',
  );
  const downloadable = tasks.some((task) => task.status === 'done' && task.outputPath);
  const doneCount = tasks.filter((task) => task.status === 'done').length;
  const hasSelection = selected.length > 0;
  // Rule §18: one click selects every task, the next click clears the selection.
  const allSelected = tasks.length > 0 && tasks.every((task) => selected.includes(task.id));

  const toggleSelected = (id: string) =>
    setSelected((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
    );

  const clearFinished = (deleteOutputs: boolean) => {
    const ids = new Set(completedTasks().map((task) => task.id));
    setSelected((current) => current.filter((id) => !ids.has(id)));
    setExpandedId((current) => (current && ids.has(current) ? null : current));
    void clearCompleted(deleteOutputs);
  };

  // Rule §32: output files are deleted only after the user confirms; finished
  // tasks without stored output are cleared straight from the queue.
  const onClearCompleted = () => {
    if (!doneCount) return;
    if (completedTasksHaveOutputs()) {
      setConfirmClearDone(true);
      return;
    }
    clearFinished(false);
  };

  if (!open) {
    // Adding a task must not open a large overlay on top of the page composer.
    // The collapsed pill still reports the running task; expanding is explicit.
    return (
      <button
        type="button"
        onClick={() => {
          if (consumeSuppressedClick()) return;
          setOpen(true);
        }}
        onPointerDown={onDragStart}
        className={cn(
          'flex min-w-0 max-w-[min(420px,calc(100vw-24px))] cursor-move touch-none items-center gap-2 border-0 bg-card/90 px-3 py-2 text-xs shadow-none hover:bg-primary/10',
          attached
            ? 'rounded-r-xl rounded-l-none border-l border-primary/20'
            : 'rounded-xl',
        )}
      >
        <span className="grid size-6 shrink-0 place-items-center rounded-lg bg-primary text-primary-foreground shadow-sm">
          <ListChecksIcon className="size-4" aria-hidden="true" />
        </span>
        <span className="shrink-0 font-semibold">{t('taskQueue.title')}</span>
        {running ? (
          <>
            <span className="min-w-0 truncate font-medium" title={taskDisplayName(running)}>
              {taskDisplayName(running)}
            </span>
            <StatusLabel status={running.status} />
            <span className="shrink-0 tabular-nums text-muted-foreground">
              {`${taskSeconds(running, now)}s`}
            </span>
          </>
        ) : (
          <span className="rounded-full bg-primary/15 px-2 py-0.5 font-semibold tabular-nums text-primary">
            {tasks.length}
          </span>
        )}
      </button>
    );
  }

  return (
    <section
      aria-label={t('taskQueue.title')}
      className={cn(
        'flex max-h-[min(70vh,640px)] w-[min(560px,calc(100vw-24px))] min-w-0 flex-col overflow-hidden bg-card/95 text-card-foreground shadow-none',
        attached
          ? 'rounded-r-xl rounded-l-none border-l border-primary/20'
          : 'rounded-xl',
      )}
    >
      <header
        onPointerDown={onDragStart}
        className="flex cursor-move touch-none select-none items-center gap-2 border-b border-primary/20 bg-gradient-to-r from-primary/20 via-primary/10 to-transparent px-3 py-2"
      >
        <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-primary text-primary-foreground shadow-sm">
          <ListChecksIcon className="size-4" aria-hidden="true" />
        </span>
        <h2 className="text-sm font-semibold">{t('taskQueue.title')}</h2>
        {running ? (
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <span className="min-w-0 truncate text-xs font-medium" title={taskDisplayName(running)}>
              {taskDisplayName(running)}
            </span>
            <StatusLabel status={running.status} />
            <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
              {`${taskSeconds(running, now)}s`}
            </span>
          </span>
        ) : (
          <span className="rounded-full bg-primary/15 px-2 py-0.5 text-xs font-semibold tabular-nums text-primary">
            {tasks.length}
          </span>
        )}
        <Button
          variant="ghost"
          size="icon-xs"
          className="ml-auto"
          aria-label={t('taskQueue.collapse')}
          title={t('taskQueue.collapse')}
          // 阻止收起按钮的按下事件触发整组拖动。
          onPointerDown={(event) => event.stopPropagation()}
          onClick={() => setOpen(false)}
        >
          <ChevronDownIcon />
        </Button>
      </header>

      <div className="flex flex-wrap items-center gap-1 border-b border-border/60 px-2 py-1.5">
        <Button
          variant="ghost"
          size="icon-xs"
          disabled={!pending || paused}
          aria-label={t('taskQueue.pause')}
          title={t('taskQueue.pause')}
          onClick={pauseAll}
        >
          <PauseIcon />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          disabled={!paused && !resumable}
          aria-label={t('taskQueue.resume')}
          title={t('taskQueue.resume')}
          onClick={resumeAll}
        >
          <PlayIcon />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          disabled={!pending}
          aria-label={t('taskQueue.cancelAll')}
          title={t('taskQueue.cancelAll')}
          onClick={cancelAll}
        >
          <XIcon />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          disabled={!tasks.length}
          aria-label={t('taskQueue.clear')}
          title={t('taskQueue.clear')}
          onClick={() => void clearAll()}
        >
          <Trash2Icon />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          disabled={!doneCount}
          aria-label={t('taskQueue.clearCompleted')}
          title={t('taskQueue.clearCompleted')}
          onClick={onClearCompleted}
        >
          <EraserIcon />
        </Button>
        <span className="mx-1 h-4 w-px bg-border" aria-hidden="true" />
        <Button
          variant="ghost"
          size="icon-xs"
          disabled={!tasks.length}
          aria-label={allSelected ? t('taskQueue.unselectAll') : t('taskQueue.selectAll')}
          title={allSelected ? t('taskQueue.unselectAll') : t('taskQueue.selectAll')}
          onClick={() => setSelected(allSelected ? [] : tasks.map((task) => task.id))}
        >
          {allSelected ? <SquareCheckIcon /> : <SquareIcon />}
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          disabled={!hasSelection}
          aria-label={t('taskQueue.moveUp')}
          title={t('taskQueue.moveUp')}
          onClick={() => moveTasks(selected, 'up')}
        >
          <ArrowUpIcon />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          disabled={!hasSelection}
          aria-label={t('taskQueue.moveDown')}
          title={t('taskQueue.moveDown')}
          onClick={() => moveTasks(selected, 'down')}
        >
          <ArrowDownIcon />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          disabled={!hasSelection}
          aria-label={t('taskQueue.moveTop')}
          title={t('taskQueue.moveTop')}
          onClick={() => moveTasks(selected, 'top')}
        >
          <ArrowUpToLineIcon />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          disabled={!hasSelection}
          aria-label={t('taskQueue.moveBottom')}
          title={t('taskQueue.moveBottom')}
          onClick={() => moveTasks(selected, 'bottom')}
        >
          <ArrowDownToLineIcon />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          disabled={!hasSelection}
          aria-label={t('taskQueue.deleteSelected')}
          title={t('taskQueue.deleteSelected')}
          onClick={() => {
            void deleteTasks(selected);
            setSelected([]);
            setExpandedId(null);
          }}
        >
          <Trash2Icon />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          className="ml-auto"
          disabled={!downloadable}
          aria-label={t('taskQueue.downloadAll')}
          title={t('taskQueue.downloadAll')}
          onClick={() => void downloadAll()}
        >
          <DownloadIcon />
        </Button>
      </div>

      {tasks.length === 0 ? (
        <p className="px-3 py-6 text-center text-xs text-muted-foreground">
          {t('taskQueue.empty')}
        </p>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          {tasks.map((task) => (
            <TaskRow
              key={task.id}
              task={task}
              now={now}
              selected={selected.includes(task.id)}
              expanded={expandedId === task.id}
              onToggleSelected={() => toggleSelected(task.id)}
              onToggleExpanded={() =>
                setExpandedId((current) => (current === task.id ? null : task.id))
              }
            />
          ))}
        </div>
      )}

      <ConfirmDialog
        open={confirmClearDone}
        onOpenChange={setConfirmClearDone}
        title={t('taskQueue.clearCompletedTitle')}
        description={t('taskQueue.clearCompletedConfirm', { count: doneCount })}
        confirmLabel={t('taskQueue.clearCompletedAction')}
        onConfirm={() => clearFinished(true)}
      />
    </section>
  );
}
