import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ScriptSource } from '@/lib/preprocess-queue';
import { PreprocessQueue, filterMarkdownFiles, type Translate } from './preprocess-queue';

function file(name: string): ScriptSource {
  return { name, file: new File(['# Chapter'], name, { type: 'text/markdown' }) };
}

const t: Translate = (key, options) =>
  options && 'count' in options ? `${key}:${options.count}` : key;

describe('filterMarkdownFiles', () => {
  it('keeps only .md files, natural-sorted so chapter files read in order', () => {
    const files = [file('ch10.md'), file('notes.txt'), file('ch2.md'), file('Ch1.MD')];
    expect(filterMarkdownFiles(files).map((f) => f.name)).toEqual(['Ch1.MD', 'ch2.md', 'ch10.md']);
  });

  it('returns an empty list for a folder without .md files', () => {
    expect(filterMarkdownFiles([file('a.txt'), file('b.pdf')])).toEqual([]);
  });
});

describe('PreprocessQueue', () => {
  it('renders nothing when the queue is empty', () => {
    const { container } = render(
      <PreprocessQueue t={t} files={[]} locked={false} onRemove={vi.fn()} onImport={vi.fn()} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('lists every waiting file and marks the next one', () => {
    render(
      <PreprocessQueue
        t={t}
        files={[file('ch1.md'), file('ch2.md')]}
        locked={false}
        onRemove={vi.fn()}
        onImport={vi.fn()}
      />,
    );
    expect(screen.getByTestId('preprocess-queue')).toBeInTheDocument();
    expect(screen.getByText('audiobook.queue_next')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'audiobook.import ch1.md' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'audiobook.import ch2.md' })).toBeInTheDocument();
  });

  it('removes a single file via its close button', () => {
    const onRemove = vi.fn();
    render(
      <PreprocessQueue
        t={t}
        files={[file('ch1.md')]}
        locked={false}
        onRemove={onRemove}
        onImport={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'audiobook.queue_remove ch1.md' }));
    expect(onRemove).toHaveBeenCalledWith(0);
  });

  it('imports a waiting file directly when its name is clicked', () => {
    const onImport = vi.fn();
    render(
      <PreprocessQueue
        t={t}
        files={[file('ch1.md'), file('ch2.md')]}
        locked={false}
        onRemove={vi.fn()}
        onImport={onImport}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'audiobook.import ch2.md' }));
    expect(onImport).toHaveBeenCalledWith(1);
  });

  it('disables click-to-import while locked', () => {
    render(
      <PreprocessQueue
        t={t}
        files={[file('ch1.md')]}
        locked={true}
        onRemove={vi.fn()}
        onImport={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: 'audiobook.import ch1.md' })).toBeDisabled();
  });
});
