import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { FolderIcon, FolderOpenIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { getBridge } from '@/components/bridge';
import { useOutputsDir } from '@/lib/task-queue';
import type { Draft } from './longform-session';

/**
 * Output file name + folder path inputs for the audiobook page.
 *
 * The user names the output file (stem, no extension) and may point the output
 * folder at any local directory: typing a full path (drives included) or using
 * the folder picker. Leaving the folder empty keeps the backend outputs dir.
 */
export function OutputSettings({
  draft,
  disabled,
  onChange,
}: {
  draft: Draft;
  disabled: boolean;
  onChange: (value: Partial<Draft>) => void;
}) {
  const { t } = useTranslation();
  const backendDir = useOutputsDir();
  const chosenDir = draft.outputDir.trim();
  const dir = chosenDir || backendDir;
  const stem = draft.outputFileName.trim() || draft.title.trim() || t('audiobook.untitled');
  const composed = useMemo(() => {
    if (!dir) return null;
    const sep = dir.includes('\\') ? '\\' : '/';
    return `${dir}${sep}${stem}.${draft.format}`;
  }, [dir, stem, draft.format]);
  const bridge = getBridge();
  const pickFolder = async () => {
    const picked = await bridge?.files.chooseDirectory(t('audiobook.outputFolder'));
    if (picked) onChange({ outputDir: picked.path, outputDirBookmark: picked.bookmark ?? '' });
  };

  return (
    <details className="space-y-3" open>
      <summary className="cursor-pointer text-sm font-medium">{t('audiobook.outputSettings')}</summary>
      <label className="block space-y-1 text-xs text-muted-foreground">
        {t('taskQueue.outputFileName')}
        <Input
          disabled={disabled}
          value={draft.outputFileName}
          placeholder={draft.title.trim() || t('audiobook.untitled')}
          onChange={(e) => onChange({ outputFileName: e.target.value })}
        />
      </label>
      <label className="block space-y-1 text-xs text-muted-foreground">
        <span className="flex items-center gap-1">
          <FolderIcon className="size-3" />
          {t('audiobook.outputFolder')}
        </span>
        <span className="flex items-center gap-1">
          <Input
            disabled={disabled}
            value={draft.outputDir}
            placeholder={backendDir ?? ''}
            className="font-mono"
            onChange={(e) => onChange({ outputDir: e.target.value, outputDirBookmark: '' })}
          />
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            className="shrink-0"
            disabled={disabled || !bridge}
            aria-label={t('audiobook.chooseFolder')}
            title={bridge ? t('audiobook.chooseFolder') : t('audiobook.outputFolderHint')}
            onClick={() => void pickFolder()}
          >
            <FolderOpenIcon />
          </Button>
        </span>
        {!bridge && (
          <p className="text-[11px] text-muted-foreground/80">
            {t('audiobook.outputFolderHint')}
          </p>
        )}
      </label>
      {composed && (
        <label className="block space-y-1 text-xs text-muted-foreground">
          {t('taskQueue.outputPath')}
          <Input value={composed} disabled readOnly className="font-mono" />
        </label>
      )}
    </details>
  );
}
