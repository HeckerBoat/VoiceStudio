import { XIcon } from 'lucide-react';
import type { ScriptSource } from '@/lib/preprocess-queue';

/**
 * Batch folder import for the audiobook page ("导入文件夹" / Import folder).
 *
 * The folder's `.md` files wait in a preprocess queue while the user confirms
 * the render parameters for each one; "Create audiobook" moves the confirmed
 * script into the task queue and loads the next file over the editor, until
 * every file in the folder has been queued.
 *
 * Files are kept as the `File` handles the system picker returned and read
 * lazily by the page's normal import path, so a large folder costs nothing
 * until its turn comes.
 */

/** The folder's `.md` files, natural-sorted (chapter files read in order). */
export function filterMarkdownFiles(files: Iterable<ScriptSource>): ScriptSource[] {
  return Array.from(files)
    .filter((file) => /\.md$/i.test(file.name))
    .sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
    );
}

export type Translate = (key: string, options?: Record<string, unknown>) => string;

/**
 * 待处理文件行。外层是悬浮的待处理列表（见 components/preprocess-queue-dock），
 * 标题、跳过与清空按钮都在悬浮窗头部，这里只负责渲染文件名和单个移除。
 */
export function PreprocessQueue({
  t,
  files,
  locked,
  onRemove,
  onImport,
}: {
  t: Translate;
  files: readonly ScriptSource[];
  locked: boolean;
  onRemove: (index: number) => void;
  onImport: (index: number) => void;
}) {
  if (!files.length) return null;
  return (
    <ul className="m-0 flex list-none flex-col gap-1.5 p-0" data-testid="preprocess-queue">
      {files.map((file, index) => (
        <li
          key={`${file.name}#${index}`}
          className="flex items-center gap-1.5 rounded-md border border-border/60 bg-background/60 px-2 py-1 text-xs"
        >
          {index === 0 && (
            <span className="shrink-0 font-semibold text-primary">{t('audiobook.queue_next')}</span>
          )}
          <button
            type="button"
            title={t('audiobook.import')}
            aria-label={`${t('audiobook.import')} ${file.name}`}
            disabled={locked}
            className="min-w-0 flex-1 cursor-pointer truncate rounded text-left hover:text-primary disabled:cursor-not-allowed disabled:opacity-50"
            onClick={() => onImport(index)}
          >
            {file.name}
          </button>
          <button
            type="button"
            aria-label={`${t('audiobook.queue_remove')} ${file.name}`}
            disabled={locked}
            className="cursor-pointer rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
            onClick={() => onRemove(index)}
          >
            <XIcon className="size-3.5" aria-hidden="true" />
          </button>
        </li>
      ))}
    </ul>
  );
}
