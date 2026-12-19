import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ tasks: [] as unknown[] }));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/router', () => ({ router: { navigate: vi.fn() } }));
vi.mock('@/hooks/use-backend-status', () => ({ useBackendStatus: () => ({ stage: 'ready' }) }));
vi.mock('@/components/bridge', () => ({ getBridge: () => null }));
vi.mock('@/lib/task-queue', () => ({
  useTaskQueue: () => ({ tasks: state.tasks, paused: false }),
  useTaskClock: () => 0,
  useOutputsDir: () => null,
  isTerminal: (status: string) => ['done', 'failed', 'cancelled'].includes(status),
  taskSeconds: () => 0,
  taskDisplayName: (task: { outputFileName: string }) => task.outputFileName,
  taskOutputExtension: () => 'wav',
  completedTasks: () => [],
  completedTasksHaveOutputs: () => false,
  cancelAll: vi.fn(),
  clearAll: vi.fn(),
  clearCompleted: vi.fn(),
  deleteTasks: vi.fn(),
  drain: vi.fn(),
  reconcileWithBackend: vi.fn(),
  startRestoredQueue: vi.fn(),
  downloadAll: vi.fn(),
  downloadTask: vi.fn(),
  moveTasks: vi.fn(),
  pauseAll: vi.fn(),
  renameOutput: vi.fn(),
  resumeAll: vi.fn(),
  updateQueuedTask: vi.fn(),
}));

import { QueueDockGroup } from './preprocess-queue-dock';
import { renameOutput, updateQueuedTask } from '@/lib/task-queue';
import { clearPendingFiles, setPendingFiles } from '@/lib/preprocess-queue';

function task(id: string) {
  return {
    id,
    kind: 'clone',
    name: id,
    status: 'queued',
    createdAt: 0,
    startedAt: null,
    finishedAt: null,
    accumulatedMs: 0,
    progress: null,
    outputText: '',
    outputPath: null,
    outputFileName: id,
    outputFilePath: null,
    error: null,
    config: {},
  };
}

function checkedRows(): boolean[] {
  return screen.getAllByRole('checkbox').map((box) => (box as HTMLInputElement).checked);
}

beforeEach(() => {
  state.tasks = [task('a'), task('b'), task('c')];
});

afterEach(() => {
  cleanup();
  clearPendingFiles();
  localStorage.clear();
});

it('keeps the page composer uncovered when a task starts, with status on the collapsed pill', () => {
  state.tasks = [];
  const view = render(<QueueDockGroup />);

  state.tasks = [{ ...task('chapter-one'), status: 'running' }];
  view.rerender(<QueueDockGroup />);

  expect(screen.queryByRole('button', { name: 'taskQueue.selectAll' })).not.toBeInTheDocument();
  const pill = screen.getByRole('button', { name: /taskQueue.title/ });
  expect(pill).toHaveTextContent('chapter-one');
  expect(pill).toHaveTextContent('taskQueue.running');
});

it('selects every task and clears the selection again with one click each', () => {
  render(<QueueDockGroup />);
  fireEvent.click(screen.getByRole('button', { name: /taskQueue.title/ }));

  expect(checkedRows()).toEqual([false, false, false]);

  fireEvent.click(screen.getByRole('button', { name: 'taskQueue.selectAll' }));
  expect(checkedRows()).toEqual([true, true, true]);

  fireEvent.click(screen.getByRole('button', { name: 'taskQueue.unselectAll' }));
  expect(checkedRows()).toEqual([false, false, false]);
});

it('drags the expanded dock to another position and remembers it', () => {
  render(<QueueDockGroup />);
  fireEvent.click(screen.getByRole('button', { name: /taskQueue.title/ }));

  const header = screen.getByText('taskQueue.title').closest('header') as HTMLElement;
  fireEvent.pointerDown(header, { pointerId: 1, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(header, { pointerId: 1, clientX: 80, clientY: 60, buttons: 1 });
  fireEvent.pointerUp(header, { pointerId: 1 });

  const group = screen.getByTestId('queue-dock-group');
  expect(group).toHaveStyle({ left: '70px', top: '50px' });
  expect(
    JSON.parse(localStorage.getItem('voicestudio.queue-dock-group-position.v1') || 'null'),
  ).toEqual({
    x: 70,
    y: 50,
  });
});

it('keeps dragging the expanded dock when pointer capture retargets move events to the dock root', () => {
  render(<QueueDockGroup />);
  fireEvent.click(screen.getByRole('button', { name: /taskQueue.title/ }));

  const header = screen.getByText('taskQueue.title').closest('header') as HTMLElement;
  const group = screen.getByTestId('queue-dock-group');
  fireEvent.pointerDown(header, { pointerId: 1, clientX: 10, clientY: 10 });
  // 浏览器把捕获后的指针事件重定向到共享容器，标题栏收不到后续事件。
  fireEvent.pointerMove(group, { pointerId: 1, clientX: 80, clientY: 60, buttons: 1 });
  fireEvent.pointerUp(group, { pointerId: 1 });

  expect(group).toHaveStyle({ left: '70px', top: '50px' });
  expect(
    JSON.parse(localStorage.getItem('voicestudio.queue-dock-group-position.v1') || 'null'),
  ).toEqual({
    x: 70,
    y: 50,
  });
});

it('collapses the dock even after the header handled the button press', () => {
  render(<QueueDockGroup />);
  fireEvent.click(screen.getByRole('button', { name: /taskQueue.title/ }));

  const collapse = screen.getByRole('button', { name: 'taskQueue.collapse' });
  fireEvent.pointerDown(collapse, { pointerId: 1, clientX: 10, clientY: 10 });
  fireEvent.click(collapse);

  expect(screen.queryByLabelText('taskQueue.title')).not.toBeInTheDocument();
});

it('treats a drag on the collapsed pill as a move, not as opening the dock', () => {
  render(<QueueDockGroup />);
  const pill = screen.getByRole('button', { name: /taskQueue.title/ });
  fireEvent.pointerDown(pill, { pointerId: 1, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(pill, { pointerId: 1, clientX: 120, clientY: 80, buttons: 1 });
  fireEvent.pointerUp(pill, { pointerId: 1 });
  fireEvent.click(pill);

  expect(screen.queryByLabelText('taskQueue.title')).not.toBeInTheDocument();
  expect(
    JSON.parse(localStorage.getItem('voicestudio.queue-dock-group-position.v1') || 'null'),
  ).toEqual({
    x: 110,
    y: 70,
  });
});

it('keeps both pills attached and drags the pair from the preprocess side', () => {
  setPendingFiles([
    { name: 'chapter.md', file: new File(['# Chapter'], 'chapter.md', { type: 'text/markdown' }) },
  ]);
  render(<QueueDockGroup />);

  const group = screen.getByTestId('queue-dock-group');
  const preprocessPill = screen.getByRole('button', { name: 'audiobook.queue_title' });
  const taskPill = screen.getByRole('button', { name: /taskQueue.title/ });
  expect(preprocessPill).toHaveClass('rounded-l-xl');
  expect(taskPill).toHaveClass('rounded-r-xl', 'rounded-l-none');

  fireEvent.pointerDown(preprocessPill, { pointerId: 2, clientX: 20, clientY: 20 });
  fireEvent.pointerMove(preprocessPill, {
    pointerId: 2,
    clientX: 140,
    clientY: 100,
    buttons: 1,
  });
  fireEvent.pointerUp(preprocessPill, { pointerId: 2 });

  expect(group).toHaveStyle({ left: '120px', top: '80px' });
  expect(group).toContainElement(taskPill);
  expect(
    JSON.parse(localStorage.getItem('voicestudio.queue-dock-group-position.v1') || 'null'),
  ).toEqual({ x: 120, y: 80 });
});

it('opens the dock with a plain click on the collapsed pill', () => {
  render(<QueueDockGroup />);
  fireEvent.click(screen.getByRole('button', { name: /taskQueue.title/ }));
  expect(screen.getByLabelText('taskQueue.title')).toBeInTheDocument();
});

it('opens after pointer capture retargets the pointer click sequence', () => {
  render(<QueueDockGroup />);
  const pill = screen.getByRole('button', { name: /taskQueue.title/ });
  const group = screen.getByTestId('queue-dock-group');
  let captureTarget: Element | null = null;
  const setPointerCapture = vi.fn(function (this: Element) {
    captureTarget = this;
  });
  Object.defineProperty(pill, 'setPointerCapture', { configurable: true, value: setPointerCapture });
  Object.defineProperty(group, 'setPointerCapture', { configurable: true, value: setPointerCapture });

  fireEvent.pointerDown(pill, { pointerId: 1, clientX: 10, clientY: 10 });
  const pointerTarget = captureTarget ?? pill;
  fireEvent.pointerUp(pointerTarget, { pointerId: 1 });
  fireEvent.click(pointerTarget);

  expect(screen.getByLabelText('taskQueue.title')).toBeInTheDocument();
});

it('does not follow the mouse on hover after the opening click leaves a stale press', () => {
  render(<QueueDockGroup />);
  const pill = screen.getByRole('button', { name: /taskQueue.title/ });
  // The click that opens the dock unmounts the pill, so its pointerup never
  // fires; the dock must not start dragging on the next hover.
  fireEvent.pointerDown(pill, { pointerId: 1, clientX: 10, clientY: 10 });
  fireEvent.click(pill);

  const header = screen.getByText('taskQueue.title').closest('header') as HTMLElement;
  fireEvent.pointerMove(header, { pointerId: 1, clientX: 80, clientY: 60 });
  fireEvent.pointerMove(header, { pointerId: 1, clientX: 120, clientY: 90 });

  const group = screen.getByTestId('queue-dock-group');
  expect(group).not.toHaveStyle({ left: '110px', top: '80px' });
});

it('edits the parameters of a queued task from its detail row', () => {
  state.tasks = [{ ...task('chapter'), config: { text: 'hello' }, outputText: 'hello' }];
  render(<QueueDockGroup />);
  fireEvent.click(screen.getByRole('button', { name: /taskQueue.title/ }));
  fireEvent.click(screen.getByRole('button', { name: /chapter/ }));

  const nameInput = screen.getByDisplayValue('chapter');
  expect(nameInput).toBeEnabled();
  fireEvent.change(nameInput, { target: { value: 'chapter-one' } });
  fireEvent.blur(nameInput);
  expect(vi.mocked(renameOutput)).toHaveBeenCalledWith('chapter', 'chapter-one');

  const text = screen.getByLabelText('taskQueue.outputText');
  expect(text).toHaveValue('hello');
  fireEvent.change(text, { target: { value: 'edited text' } });
  fireEvent.blur(text);
  expect(vi.mocked(updateQueuedTask)).toHaveBeenCalledWith('chapter', {
    outputText: 'edited text',
  });
});

it('locks the parameters of a task that is no longer queued', () => {
  state.tasks = [
    { ...task('locked'), status: 'running', config: { text: 'hello' }, outputText: 'hello' },
  ];
  render(<QueueDockGroup />);
  fireEvent.click(screen.getByRole('button', { name: /taskQueue.title/ }));
  fireEvent.click(screen.getByRole('button', { name: /locked/ }));

  expect(screen.getByDisplayValue('locked')).toBeDisabled();
  expect(screen.queryByLabelText('taskQueue.outputText')).not.toBeInTheDocument();
  expect(screen.getByText('taskQueue.editHint')).toBeInTheDocument();
});
