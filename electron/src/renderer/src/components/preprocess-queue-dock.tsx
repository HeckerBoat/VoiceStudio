import { useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDownIcon, FilesIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { router } from '@/router';
import {
  clearPendingFiles,
  requestPendingQueue,
  takePendingFile,
  usePendingQueue,
} from '@/lib/preprocess-queue';
import { PreprocessQueue, type Translate } from '@/features/longform/preprocess-queue';
import { TaskQueueDock } from '@/components/task-queue-dock';
import { cn } from '@/lib/utils';

/**
 * 待处理列表与任务列表共享一个悬浮停靠容器，左右粘连并同步拖动。
 * 容器挂在 App 根部，切换页面不会消失；待处理列表数据保存在模块级 Store，
 * 点击文件名会把意图交给有声读物页执行，页面没挂载时先导航过去再执行。
 */

const POSITION_STORAGE_KEY = 'voicestudio.queue-dock-group-position.v1';
// 按下后移动超过这个距离才算拖动，否则视为点击（收起胶囊点击展开）。
const DRAG_THRESHOLD_PX = 4;

type DockPosition = { x: number; y: number };

type DockDragProps = {
  onDragStart: (event: ReactPointerEvent) => void;
  consumeSuppressedClick: () => boolean;
};

function readStoredPosition(): DockPosition | null {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(POSITION_STORAGE_KEY) || 'null');
    if (!parsed || typeof parsed !== 'object') return null;
    const { x, y } = parsed as DockPosition;
    if (typeof x !== 'number' || typeof y !== 'number') return null;
    return { x, y };
  } catch {
    return null;
  }
}

function clampPosition(position: DockPosition, width: number, height: number): DockPosition {
  const maxX = Math.max(0, window.innerWidth - width);
  const maxY = Math.max(0, window.innerHeight - height);
  return {
    x: Math.min(Math.max(0, position.x), maxX),
    y: Math.min(Math.max(0, position.y), maxY),
  };
}

export function QueueDockGroup() {
  const { files } = usePendingQueue();
  const [position, setPosition] = useState<DockPosition | null>(readStoredPosition);
  const dockRef = useRef<HTMLDivElement | null>(null);
  const positionRef = useRef<DockPosition | null>(position);
  const drag = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    offsetX: number;
    offsetY: number;
    moved: boolean;
    suppressClickOnEnd: boolean;
  } | null>(null);
  const suppressClick = useRef(false);

  const updatePosition = (next: DockPosition) => {
    positionRef.current = next;
    setPosition(next);
  };

  useEffect(() => {
    if (!position) return;
    const el = dockRef.current;
    if (!el) return;
    const clamped = clampPosition(position, el.offsetWidth, el.offsetHeight);
    if (clamped.x !== position.x || clamped.y !== position.y) updatePosition(clamped);
  }, [position]);

  useEffect(() => {
    const clampToViewport = () => {
      const el = dockRef.current;
      if (!el || !positionRef.current) return;
      updatePosition(clampPosition(positionRef.current, el.offsetWidth, el.offsetHeight));
    };
    // 子列表独立展开/收起时，整组尺寸变化也要保持在可视区域内。
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(clampToViewport);
    if (dockRef.current) observer?.observe(dockRef.current);
    window.addEventListener('resize', clampToViewport);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', clampToViewport);
    };
  }, []);

  const startDrag = (event: ReactPointerEvent) => {
    if (event.button !== 0) return;
    const el = dockRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    drag.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
      moved: false,
      suppressClickOnEnd: event.currentTarget.tagName === 'BUTTON',
    };
    try {
      // 捕获到原按钮或标题栏：拖动事件仍会冒泡到容器，同时普通点击不会被重定向走。
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      /* jsdom 和旧浏览器不支持指针捕获时，事件仍可通过冒泡拖动。 */
    }
  };

  const moveDrag = (event: ReactPointerEvent) => {
    const state = drag.current;
    const el = dockRef.current;
    if (!state || !el || event.pointerId !== state.pointerId) return;
    if (event.buttons === 0) {
      drag.current = null;
      return;
    }
    if (
      !state.moved &&
      Math.hypot(event.clientX - state.startX, event.clientY - state.startY) < DRAG_THRESHOLD_PX
    ) {
      return;
    }
    state.moved = true;
    const rect = el.getBoundingClientRect();
    updatePosition(
      clampPosition(
        { x: event.clientX - state.offsetX, y: event.clientY - state.offsetY },
        rect.width,
        rect.height,
      ),
    );
  };

  const endDrag = (event: ReactPointerEvent) => {
    const state = drag.current;
    if (!state || event.pointerId !== state.pointerId) return;
    drag.current = null;
    if (!state.moved) return;
    if (state.suppressClickOnEnd) suppressClick.current = true;
    const final = positionRef.current;
    if (!final) return;
    try {
      localStorage.setItem(POSITION_STORAGE_KEY, JSON.stringify(final));
    } catch {
      /* Storage 不可用时只在本次会话内保持位置。 */
    }
  };

  const consumeSuppressedClick = () => {
    const suppressed = suppressClick.current;
    suppressClick.current = false;
    return suppressed;
  };

  return (
    <div
      ref={dockRef}
      data-testid="queue-dock-group"
      onPointerMove={moveDrag}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      className={cn(
        'fixed z-50 flex max-w-[calc(100vw-16px)] items-start rounded-2xl border border-primary/50 bg-gradient-to-r from-violet-500/25 via-primary/20 to-cyan-500/25 p-1 shadow-2xl shadow-primary/25 ring-1 ring-primary/10 backdrop-blur-xl',
        !position && 'bottom-4 right-4',
      )}
      style={position ? { left: position.x, top: position.y } : undefined}
    >
      <PreprocessQueueDock
        onDragStart={startDrag}
        consumeSuppressedClick={consumeSuppressedClick}
      />
      <TaskQueueDock
        attached={files.length > 0}
        onDragStart={startDrag}
        consumeSuppressedClick={consumeSuppressedClick}
      />
    </div>
  );
}

export function PreprocessQueueDock({ onDragStart, consumeSuppressedClick }: DockDragProps) {
  const { t } = useTranslation();
  const { files, locked } = usePendingQueue();
  const [open, setOpen] = useState(false);

  if (!files.length) return null;

  // 点击文件名 / 跳过都交给有声读物页执行；页面没挂载时先导航过去。
  const run = (request: Parameters<typeof requestPendingQueue>[0]) => {
    requestPendingQueue(request);
    void router.navigate({ to: '/audiobook' });
  };

  const importAt = (index: number) => {
    const source = takePendingFile(index);
    if (!source) return;
    run({ kind: 'import', source });
  };

  if (!open) {
    return (
      <button
        type="button"
        aria-label={t('audiobook.queue_title')}
        onClick={() => {
          if (consumeSuppressedClick()) return;
          setOpen(true);
        }}
        onPointerDown={onDragStart}
        className="flex min-w-0 max-w-[min(320px,calc(100vw-24px))] cursor-move touch-none items-center gap-2 rounded-l-xl border-0 bg-card/90 px-3 py-2 text-xs shadow-none hover:bg-violet-500/10"
      >
        <span className="grid size-6 shrink-0 place-items-center rounded-lg bg-violet-500 text-white shadow-sm">
          <FilesIcon className="size-4" aria-hidden="true" />
        </span>
        <span className="shrink-0 font-semibold">{t('audiobook.queue_title')}</span>
        <span className="rounded-full bg-violet-500/15 px-2 py-0.5 font-semibold tabular-nums text-violet-600 dark:text-violet-300">
          {files.length}
        </span>
      </button>
    );
  }

  return (
    <section
      aria-label={t('audiobook.queue_title')}
      data-testid="preprocess-queue-dock"
      className="flex max-h-[min(60vh,520px)] w-[min(360px,calc(100vw-24px))] min-w-0 flex-col overflow-hidden rounded-l-xl bg-card/95 text-card-foreground shadow-none"
    >
      <header
        onPointerDown={onDragStart}
        className="flex cursor-move touch-none select-none items-center gap-2 border-b border-violet-500/20 bg-gradient-to-r from-violet-500/20 via-violet-500/10 to-transparent px-3 py-2"
      >
        <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-violet-500 text-white shadow-sm">
          <FilesIcon className="size-4" aria-hidden="true" />
        </span>
        <h2 className="text-sm font-semibold">{t('audiobook.queue_title')}</h2>
        <span className="rounded-full bg-violet-500/15 px-2 py-0.5 text-xs font-medium tabular-nums text-violet-600 dark:text-violet-300">
          {t('audiobook.queue_pending', { count: files.length })}
        </span>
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

      <div className="flex items-center gap-1 border-b border-border/60 px-2 py-1.5">
        <Button
          variant="ghost"
          size="sm"
          title={t('audiobook.queue_skip_hint')}
          disabled={locked}
          onClick={() => run({ kind: 'skip' })}
        >
          {t('audiobook.queue_skip')}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="ml-auto"
          disabled={locked}
          onClick={clearPendingFiles}
        >
          {t('audiobook.queue_clear')}
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        <PreprocessQueue
          t={t as unknown as Translate}
          files={files}
          locked={locked}
          onRemove={(index) => {
            takePendingFile(index);
          }}
          onImport={importAt}
        />
      </div>
    </section>
  );
}
