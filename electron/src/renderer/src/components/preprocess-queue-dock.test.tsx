import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const navigate = vi.hoisted(() => vi.fn(() => Promise.resolve()));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/router', () => ({ router: { navigate } }));

import { clearPendingFiles, pendingQueueStore, setPendingFiles } from '@/lib/preprocess-queue';
import type { ScriptSource } from '@/lib/preprocess-queue';
import { PreprocessQueueDock } from './preprocess-queue-dock';

function file(name: string): ScriptSource {
  return { name, file: new File(['# Chapter'], name, { type: 'text/markdown' }) };
}

function dockElement() {
  return (
    <PreprocessQueueDock onDragStart={() => {}} consumeSuppressedClick={() => false} />
  );
}

beforeEach(() => {
  clearPendingFiles();
  setPendingFiles([file('ch1.md'), file('ch2.md')]);
  navigate.mockClear();
});

afterEach(() => {
  cleanup();
  clearPendingFiles();
});

it('renders nothing while the preprocess queue is empty', () => {
  setPendingFiles([]);
  const { container } = render(dockElement());
  expect(container).toBeEmptyDOMElement();
});

it('collapses to a pill that reports the pending count and expands to the list', () => {
  render(dockElement());

  const pill = screen.getByRole('button', { name: 'audiobook.queue_title' });
  expect(pill).toHaveTextContent('2');
  expect(screen.queryByTestId('preprocess-queue')).not.toBeInTheDocument();

  fireEvent.click(pill);
  expect(screen.getByTestId('preprocess-queue-dock')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'audiobook.import ch2.md' })).toBeInTheDocument();
});

it('hands a clicked file to the audiobook page and drops it from the queue', () => {
  render(dockElement());
  fireEvent.click(screen.getByRole('button', { name: 'audiobook.queue_title' }));
  fireEvent.click(screen.getByRole('button', { name: 'audiobook.import ch2.md' }));

  const request = pendingQueueStore.state.request;
  expect(request?.kind).toBe('import');
  expect(request?.kind === 'import' && request.source.name).toBe('ch2.md');
  expect(pendingQueueStore.state.files.map((item) => item.name)).toEqual(['ch1.md']);
  expect(navigate).toHaveBeenCalledWith({ to: '/audiobook' });
});

it('removes only the closed file', () => {
  render(dockElement());
  fireEvent.click(screen.getByRole('button', { name: 'audiobook.queue_title' }));
  fireEvent.click(screen.getByRole('button', { name: 'audiobook.queue_remove ch1.md' }));

  expect(pendingQueueStore.state.files.map((item) => item.name)).toEqual(['ch2.md']);
  expect(pendingQueueStore.state.request).toBeNull();
});

it('asks the audiobook page to skip and clears the whole queue', () => {
  render(dockElement());
  fireEvent.click(screen.getByRole('button', { name: 'audiobook.queue_title' }));

  fireEvent.click(screen.getByRole('button', { name: 'audiobook.queue_skip' }));
  expect(pendingQueueStore.state.request?.kind).toBe('skip');

  fireEvent.click(screen.getByRole('button', { name: 'audiobook.queue_clear' }));
  expect(pendingQueueStore.state.files).toEqual([]);
});
