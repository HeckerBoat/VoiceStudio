import { readTextFile } from '@shared/utils/readTextFile';
import { ProfileAvatar } from '@/components/profile-avatar';
import {
  BookOpenTextIcon,
  FileAudioIcon,
  FingerprintIcon,
  FolderUpIcon,
  ImportIcon,
  LanguagesIcon,
  SearchIcon,
  Trash2Icon,
} from 'lucide-react';
import { filterMarkdownFiles } from './preprocess-queue';
import {
  consumePendingRequest,
  pendingQueueStore,
  setPendingFiles,
  setPendingLocked,
  shiftPendingFile,
  type PendingQueueRequest,
  type ScriptSource,
} from '@/lib/preprocess-queue';
import { useStore } from '@tanstack/react-store';
import { AudioLinesIcon } from 'lucide-react';
import { SecondarySidebar } from '@/components/workspace-sidebar';
import { WorkspaceHeader } from '@/components/app-shell/workspace-header';
import { PipelineFailure } from '@/components/pipeline-failure';
import { importToText } from '@shared/utils/importStory';
import { StoryCast, StoryEditor } from './story-editor';
import { clearedScriptPatch, scriptSize } from './story-clear';
import { ConfirmDialog } from '../clone/confirm-dialog';
import { AudiobookMarkupToolbar } from './audiobook-markup-toolbar';
import { storyVoicesReady } from './story-inputs';
import { StorySpeed } from './story-speed';
import { ProjectSettings } from './project-settings';
import { ProductionSettings } from './production-settings';
import { ChapterPreviews } from './chapter-previews';
import { castVoice } from './cast-map';
import { CastSettings } from './cast-settings';
import {
  parseCastNames,
  scriptStats,
  formatRuntimeClock,
  validateScript,
} from '@shared/utils/audiobookScript';
import { BookSettings } from './book-settings';
import { OutputSettings } from './output-settings';
import { importedOutputPatch } from './import-output';
import { duplicateWords } from './book-options';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { DownloadIcon, SparklesIcon } from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { WaveformPlayer } from '@/components/waveform-player';
import { SyncedAudiobookPlayer } from './synced-audiobook-player';
import { GeneratePanel } from './generate-panel';
import { generateBlocker, longformEditorLocked } from './generate-blocker';
import { EngineNotice } from '@/components/engine-notice';
import { ValidationWarnings, type ScriptWarning } from './validation-warnings';
import { getBridge } from '@/components/bridge';
import { useProfiles } from '@/hooks/use-profiles';
import { apiJson, apiPath, describeError } from '@/lib/api/client';
import { enqueueTask } from '@/lib/task-queue';
import { tr } from '@/lib/i18n-text';
import { toast } from 'sonner';
import { saveExport } from '@/lib/export-history';
import { EngineLanguagePicker } from '@/features/clone/engine-language-picker';
import { LANG_CODES } from '@shared/utils/languages';
import {
  editLongform,
  dismissLongformError,
  resetLongformStatus,
  renderBody,
  renderLongform,
  stopLongform,
  useLongformSession,
  storiesImportEpoch,
  type Mode,
} from './longform-session';
import { SAMPLE_AUDIOBOOK_SCRIPT } from '@shared/data/sampleAudiobook';
import { useTtsReadiness } from '@/hooks/use-tts-readiness';
import { comparePinyin, matchPinyin } from '@/lib/pinyin';

/** 文件选择框里的文件，转成导入队列使用的来源描述。 */
const nativeSource = (file: File): ScriptSource => ({ name: file.name, file });

/**
 * 让后端把自动填充的输出文件夹（脚本文案上级目录\\有声书）先建出来，
 * 用户导入后可以直接打开。失败不影响导入：渲染时后端也会创建该目录。
 */
async function ensureOutputFolder(path: string): Promise<void> {
  try {
    await apiJson('/audiobook/ensure-folder', {
      method: 'POST',
      body: JSON.stringify({ path }),
    });
  } catch {
    /* 只是提前建目录，失败由渲染阶段兜底。 */
  }
}

export function LongformPage({ mode }: { mode: Mode }) {
  const { t } = useTranslation();
  const session = useLongformSession();
  const ttsOperation = mode === 'stories' ? 'longform' : 'audiobook';
  const ttsBlocker = useTtsReadiness(ttsOperation);
  const draft = session.drafts[mode];
  const text =
    mode === 'audiobook' ? draft.script : draft.lines.map((line) => line.text).join('\n');
  const names = useMemo(() => parseCastNames(text), [text]);
  const stats = useMemo(() => scriptStats(text), [text]);
  const { data: profiles = [] } = useProfiles();
  const [voiceSearch, setVoiceSearch] = useState('');
  // Default-voice picker: sort profiles by pinyin and optionally filter by the
  // search box (Chinese name, pinyin, or initials).
  const visibleProfiles = useMemo(() => {
    const sorted = [...profiles].sort((a, b) => comparePinyin(a.name, b.name));
    const q = voiceSearch.trim();
    if (!q) return sorted;
    return sorted.filter((p) => matchPinyin(p.name, q));
  }, [profiles, voiceSearch]);
  const [importing, setImporting] = useState(false);
  // 批量导入文件夹（待处理队列）的 .md 文件放在模块级 Store 里，悬浮列表挂在
  // App 根部：切换页面不会消失，回来时这一页继续消费剩下的文件。
  const pendingRequest = useStore(pendingQueueStore, (state) => state.request);
  const [localError, setLocalError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [warningsDismissed, setWarningsDismissed] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const audiobookInput = useRef<HTMLTextAreaElement>(null);
  const locked = longformEditorLocked(mode, session.active, importing);
  const scriptLines = scriptSize(mode, draft);
  const set = (value: Parameters<typeof editLongform>[1]) => editLongform(mode, value);
  const usable =
    mode === 'audiobook'
      ? draft.script.trim().length > 0
      : draft.lines.some((line) => line.text.trim() && !line.text.trim().startsWith('#'));
  const castReady = names.every(
    (name) =>
      !castVoice(draft.voiceCast, name) ||
      profiles.some((profile) => profile.id === castVoice(draft.voiceCast, name)),
  );
  const voicesReady =
    castReady &&
    (mode === 'stories'
      ? storyVoicesReady(draft, profiles)
      : profiles.some((profile) => profile.id === draft.voice));
  const warnings = useMemo(
    () =>
      mode === 'audiobook'
        ? (validateScript(draft.script, {
            mappedNames: Object.keys(draft.voiceCast).filter((name) =>
              Boolean(draft.voiceCast[name]),
            ),
            profileIds: profiles.map((profile) => profile.id),
          }) as ScriptWarning[])
        : [],
    [draft.script, draft.voiceCast, mode, profiles],
  );
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const blocker = generateBlocker({
    mode,
    busyElsewhere: Boolean(session.active) && session.active !== mode,
    importing,
    tts: ttsBlocker,
    usable,
    voicesReady,
    outputFileName: draft.outputFileName,
    duplicateLexicon: duplicateWords(draft.lexicon),
  });
  const generate = () => {
    if (mode !== 'audiobook') {
      void renderLongform(mode);
      return;
    }
    // The audiobook render is a long job: hand it to the task queue instead of
    // locking the editor, so the button stays highlighted and more work can be
    // prepared while chapters render in the background.
    const config = {
      ...(renderBody('audiobook', draft) as Record<string, unknown>),
      mode: 'audiobook' as const,
      text: draft.script,
    };
    const result = enqueueTask({
      kind: 'audiobook',
      config,
      name: draft.title.trim() || undefined,
      outputFileName: draft.outputFileName.trim() || draft.title.trim() || undefined,
      outputDir: draft.outputDir.trim() || undefined,
      outputDirBookmark: draft.outputDirBookmark || undefined,
    });
    // Rule §33: queueing is silent (the dock row is the feedback); a duplicate
    // is the only case that still warns.
    if (result === 'duplicate') {
      toast.warning(tr('taskQueue.duplicate'));
      return;
    }
    // 任务自带一份脚本快照，编辑器可以立刻清空 —— 无需二次确认，队列行就是
    // 反馈。在批量导入文件夹的流程里，已确认的脚本进任务队列后，待处理队列的
    // 下一个 .md 会载入编辑器等待确认，直到文件夹里的文件全部入队。
    const next = shiftPendingFile();
    if (next) {
      void importFile(next);
    } else {
      set(clearedScriptPatch(mode, true));
    }
    resetLongformStatus();
  };
  // 跳过编辑器里的当前文件：不进任务队列，待处理队列的下一个 .md 直接覆盖
  // 编辑器 —— 与「创建有声读物」同一套循环，只是不渲染；最后一个也跳过时批次结束。
  const skipCurrent = () => {
    const next = shiftPendingFile();
    if (next) {
      void importFile(next);
    } else {
      set(clearedScriptPatch(mode));
    }
    resetLongformStatus();
  };
  const generatePanel = (
    <GeneratePanel
      mode={mode}
      session={session}
      blocker={blocker}
      onGenerate={generate}
      onStop={stopLongform}
    />
  );
  // The script's text, straight from the file the system picker returned:
  // Stories keeps .txt/.md/.srt/.vtt as raw text and parses them in the page;
  // everything else is decoded (and chapterized) by the backend.
  const scriptText = async (source: ScriptSource) => {
    if (mode === 'stories' && /\.(txt|md|srt|vtt)$/i.test(source.name)) {
      return importToText(source.name, await readTextFile(source.file));
    }
    const body = new FormData();
    body.set('file', source.file);
    const data = await apiJson<{ text: string }>('/audiobook/import', {
      method: 'POST',
      body,
    });
    return importToText(source.name, data.text);
  };
  const importFile = async (source: ScriptSource) => {
    const importEpoch = storiesImportEpoch.current;
    setImporting(true);
    setLocalError(null);
    try {
      const text = await scriptText(source);
      if (mode === 'stories' && importEpoch !== storiesImportEpoch.current) return;
      // The imported script's file name (extension stripped) names the output
      // file too, and its folder decides where the render lands, so a batch of
      // scripts does not all render to the same title / one shared folder.
      const outputPatch = importedOutputPatch(
        source.name,
        getBridge()?.files.pathForFile(source.file) ?? '',
        t(mode === 'stories' ? 'stories.outputFolderName' : 'audiobook.outputFolderName'),
      );
      if (mode === 'audiobook') {
        set({ script: text, ...outputPatch });
      } else {
        set({ importText: text, ...outputPatch });
      }
      if (outputPatch.outputDir) void ensureOutputFolder(outputPatch.outputDir);
    } catch (cause) {
      if (mode === 'stories' && importEpoch !== storiesImportEpoch.current) return;
      setLocalError(describeError(cause));
    } finally {
      setImporting(false);
    }
  };
  // Batch Markdown import (multi-select or folder): keep the extra .md files in
  // the shared preprocess queue (floating dock, survives page switches) and load
  // the first one into the editor right away; the rest wait for their turn.
  const importMarkdownBatch = (sources: ScriptSource[]) => {
    const mdFiles = filterMarkdownFiles(sources);
    if (!mdFiles.length) {
      toast.warning(tr('audiobook.queue_no_md'));
      return;
    }
    setPendingFiles(mdFiles.slice(1));
    void importFile(mdFiles[0]);
  };
  const download = async () => {
    setExporting(true);
    setLocalError(null);
    try {
      const url = apiPath('/audio/' + encodeURIComponent(draft.output));
      const bridge = getBridge();
      if (bridge) await saveExport(url, draft.output.split('/').pop() || 'audiobook.m4b');
      else {
        const link = document.createElement('a');
        link.href = url;
        link.download = draft.output;
        link.click();
      }
    } catch (cause) {
      setLocalError(describeError(cause));
    } finally {
      setExporting(false);
    }
  };
  // 悬浮待处理列表的按钮状态跟随本页（导入/合成中禁用）；离开本页时解除，
  // 否则列表按钮会一直停在灰色不可用状态。
  useEffect(() => setPendingLocked(locked), [locked]);
  useEffect(() => () => setPendingLocked(false), []);
  // 悬浮列表的点击意图在这里执行：列表挂在 App 根部，用户可能在其它页面点击，
  // 意图先记在 Store 里，本页重新挂载后立刻处理，不用再点一次。
  const runPendingRequest = useRef<(request: PendingQueueRequest) => void>(() => {});
  runPendingRequest.current = (request) => {
    if (request.kind === 'skip') skipCurrent();
    else void importFile(request.source);
  };
  useEffect(() => {
    if (mode !== 'audiobook' || !pendingRequest) return;
    consumePendingRequest();
    runPendingRequest.current(pendingRequest);
  }, [mode, pendingRequest]);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <WorkspaceHeader>
        <h1 className="text-sm font-medium">
          {t(mode === 'stories' ? 'nav.stories' : 'audiobook.title')}
        </h1>
        <Link
          to={mode === 'stories' ? '/audiobook' : '/stories'}
          className={buttonVariants({ variant: 'ghost', size: 'sm' })}
        >
          {t(mode === 'stories' ? 'audiobook.title' : 'nav.stories')}
        </Link>
      </WorkspaceHeader>
      <div className="flex min-h-0 flex-1 @max-[40rem]:flex-col">
        <SecondarySidebar
          title={t(mode === 'stories' ? 'nav.stories' : 'audiobook.title')}
          icon={mode === 'stories' ? AudioLinesIcon : BookOpenTextIcon}
          size="wide"
          variant="controls"
          footer={generatePanel}
          onCollapsedChange={setSidebarCollapsed}
          className="space-y-3 [&>details]:rounded-xl [&>details]:border [&>details]:border-border/60 [&>details]:bg-muted/20 [&>details]:p-3 [&>section]:rounded-xl [&>section]:border [&>section]:border-border/60 [&>section]:bg-muted/20 [&>section]:p-3"
        >
          <div className="space-y-4 rounded-xl border border-border/60 bg-muted/20 p-3">
            <label className="block space-y-2 text-xs font-medium text-muted-foreground">
              <span className="flex items-center gap-2">
                <BookOpenTextIcon className="size-4" aria-hidden="true" />
                {t('audiobook.meta_title')}
              </span>
              <Input
                value={draft.title}
                disabled={locked}
                placeholder={t(mode === 'stories' ? 'stories.untitled' : 'audiobook.untitled')}
                onChange={(e) => set({ title: e.target.value })}
              />
            </label>
            <div className="space-y-1">
              <h2 className="mb-2 flex items-center gap-2 text-xs font-medium text-muted-foreground">
                <FingerprintIcon className="size-4" aria-hidden="true" />
                {t('stories.voice')}
              </h2>
              {!profiles.length && (
                <p className="text-xs text-muted-foreground">{t('stories.noProfiles')}</p>
              )}
              {profiles.length > 0 && (
                <div className="relative mb-1">
                  <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    value={voiceSearch}
                    onChange={(e) => setVoiceSearch(e.target.value)}
                    placeholder={t('audiobook.voice_search')}
                    className="pl-8"
                    aria-label={t('audiobook.voice_search')}
                  />
                </div>
              )}
              {visibleProfiles.map((profile) => (
                <Button
                  key={profile.id}
                  variant={draft.voice === profile.id ? 'secondary' : 'ghost'}
                  className="w-full justify-start truncate"
                  disabled={locked}
                  onClick={() => set({ voice: profile.id })}
                >
                  <ProfileAvatar name={profile.name} className="size-6 shrink-0" />
                  <span className="truncate">{profile.name}</span>
                </Button>
              ))}
              {visibleProfiles.length === 0 && voiceSearch.trim() && (
                <p className="text-xs text-muted-foreground">{t('audiobook.cast_search_empty')}</p>
              )}
            </div>
            {mode === 'stories' && <StorySpeed draft={draft} disabled={locked} onChange={set} />}
            <div className="space-y-2">
              <h2 className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
                <LanguagesIcon className="size-4" aria-hidden="true" />
                {t('clone.language')}
              </h2>
              <EngineLanguagePicker
                operation={ttsOperation}
                value={draft.language}
                options={['Auto', ...LANG_CODES.map((l) => l.label)]}
                disabled={locked}
                onValueChange={(language) => set({ language })}
              />
            </div>
            <div className="space-y-2">
              <h2 className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
                <FileAudioIcon className="size-4" aria-hidden="true" />
                {t('audiobook.format')}
              </h2>
              <div className="flex gap-1 rounded-lg bg-background/40 p-1">
                {(['m4b', 'mp3'] as const).map((format) => (
                  <Button
                    key={format}
                    variant={draft.format === format ? 'secondary' : 'ghost'}
                    disabled={locked}
                    onClick={() => set({ format })}
                  >
                    {t('audiobook.format_' + format)}
                  </Button>
                ))}
              </div>
            </div>
          </div>
          <OutputSettings draft={draft} disabled={locked} onChange={set} />
          {mode === 'stories' && (
            <StoryCast draft={draft} profiles={profiles} disabled={locked} onChange={set} />
          )}
          {mode === 'audiobook' && (
            <CastSettings
              names={names}
              cast={draft.voiceCast}
              profiles={profiles}
              disabled={locked}
              onChange={(voiceCast) => set({ voiceCast })}
            />
          )}
          {mode === 'audiobook' && (
            <ChapterPreviews
              draft={draft}
              disabled={locked}
              canPreview={ttsBlocker === null && voicesReady && !duplicateWords(draft.lexicon)}
              onBusy={setImporting}
            />
          )}
          <ProjectSettings
            mode={mode}
            draft={draft}
            disabled={locked}
            onChange={set}
            onBusy={setImporting}
          />
          <ProductionSettings
            value={draft.overrides}
            disabled={locked}
            onChange={(overrides) => set({ overrides })}
          />
          <BookSettings
            draft={draft}
            disabled={locked}
            pronunciation={mode === 'audiobook'}
            onChange={set}
            onBusy={setImporting}
          />
        </SecondarySidebar>
        <section className="flex min-w-0 flex-1 flex-col overflow-y-auto">
          <div className="mx-auto flex w-full max-w-6xl min-h-0 flex-1 flex-col gap-4 px-6 py-5">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h2 className="flex items-center gap-2 text-sm font-medium">
                  <BookOpenTextIcon className="size-4 text-muted-foreground" />
                  {t('clone.script')}
                </h2>
                <p className="mt-1 text-xs text-muted-foreground">{t(mode + '.subtitle')}</p>
              </div>
              <label className={buttonVariants({ variant: 'outline', size: 'sm' })}>
                <ImportIcon />
                {t('audiobook.import')}
                <input
                  aria-label={t('audiobook.import')}
                  type="file"
                  accept={
                    mode === 'stories' ? '.txt,.md,.srt,.vtt,.epub,.pdf' : '.txt,.md,.epub,.pdf'
                  }
                  disabled={locked}
                  multiple={mode === 'audiobook'}
                  className="sr-only"
                  onChange={(e) => {
                    const files = Array.from(e.target.files ?? []);
                    e.target.value = '';
                    if (mode === 'audiobook' && files.length > 1)
                      importMarkdownBatch(files.map(nativeSource));
                    else if (files[0]) void importFile(nativeSource(files[0]));
                  }}
                />
              </label>
              {mode === 'audiobook' && (
                <label className={buttonVariants({ variant: 'outline', size: 'sm' })}>
                  <FolderUpIcon />
                  {t('audiobook.import_folder')}
                  <input
                    aria-label={t('audiobook.import_folder')}
                    type="file"
                    multiple
                    disabled={locked}
                    className="sr-only"
                    {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
                    onChange={(e) => {
                      // Snapshot BEFORE clearing the input: `value = ''` empties
                      // the live FileList in place, so a held reference would
                      // read as length 0 and the folder import would no-op.
                      const folderFiles = Array.from(e.target.files ?? []);
                      e.target.value = '';
                      if (folderFiles.length) importMarkdownBatch(folderFiles.map(nativeSource));
                    }}
                  />
                </label>
              )}
              <Button
                variant="ghost"
                size="sm"
                title={t('stories.clearScriptHint')}
                disabled={locked || scriptLines === 0}
                onClick={() => setClearOpen(true)}
              >
                <Trash2Icon />
                {t('stories.clearScript')}
              </Button>
              <ConfirmDialog
                open={clearOpen}
                onOpenChange={setClearOpen}
                title={t('stories.clearScript')}
                description={
                  mode === 'audiobook'
                    ? t('stories.clearConfirmScript')
                    : t('stories.clearConfirm', { count: scriptLines })
                }
                confirmLabel={t('stories.clearScript')}
                onConfirm={() => {
                  set(clearedScriptPatch(mode));
                  resetLongformStatus();
                }}
              />
              {mode === 'audiobook' && !draft.script.trim() && (
                <Button
                  variant="ghost"
                  size="sm"
                  title={t('audiobook.load_sample_hint')}
                  disabled={locked}
                  onClick={() => set({ script: SAMPLE_AUDIOBOOK_SCRIPT })}
                >
                  <SparklesIcon />
                  {t('audiobook.load_sample')}
                </Button>
              )}
            </div>
            {mode === 'audiobook' ? (
              <div className="flex min-h-64 flex-1 flex-col gap-3">
                <AudiobookMarkupToolbar
                  textareaRef={audiobookInput}
                  text={draft.script}
                  disabled={locked}
                  setText={(script) => set({ script })}
                />
                <textarea
                  ref={audiobookInput}
                  aria-label={t('clone.script')}
                  className="min-h-64 flex-1 resize-none bg-transparent text-base leading-7 outline-none"
                  value={draft.script}
                  placeholder={t('audiobook.script_placeholder')}
                  disabled={locked}
                  onChange={(e) => {
                    set({ script: e.target.value });
                    if (warningsDismissed) setWarningsDismissed(false);
                  }}
                />
              </div>
            ) : (
              <StoryEditor
                draft={draft}
                profiles={profiles}
                disabled={locked}
                canSynthesize={ttsBlocker === null}
                onChange={set}
                onBusy={setImporting}
              />
            )}
            <p className="text-xs text-muted-foreground">
              {t('audiobook.stats', {
                chapters: stats.chapters,
                words: stats.words,
                runtime: formatRuntimeClock(stats.runtimeSec),
              })}
            </p>
            {!warningsDismissed && warnings.length > 0 && !session.active && (
              <ValidationWarnings
                warnings={warnings}
                onDismiss={() => setWarningsDismissed(true)}
              />
            )}
            {session.error && (
              <PipelineFailure
                failure={session.failure}
                fallback={session.error}
                onDismiss={dismissLongformError}
              />
            )}
            {localError && (
              <PipelineFailure fallback={localError} onDismiss={() => setLocalError(null)} />
            )}
            <EngineNotice operation={ttsOperation} />
            {session.storageError && (
              <div role="alert" className="text-sm text-destructive">
                {t('common.error')}
                <Link to="/settings/logs" className="ml-3 underline">
                  {t('settings.logs')}
                </Link>
              </div>
            )}
            {sidebarCollapsed && (
              // The setup pane is collapsed: keep Generate and the tracker in reach.
              <div className="sticky bottom-0 z-10 -mx-2 shrink-0 rounded-xl border border-border/60 bg-background/90 p-3 backdrop-blur-xl">
                {generatePanel}
              </div>
            )}
            {draft.output && (
              <section className="shrink-0 space-y-3 border-t border-border/50 pt-4">
                <div className="flex items-center justify-between">
                  <div>
                    <h2 className="text-sm font-medium">{t('audiobook.ready')}</h2>
                    {mode === 'audiobook' && draft.outputCachedChapters > 0 && (
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {t('audiobook.cached_note', {
                          count: draft.outputCachedChapters,
                        })}
                      </p>
                    )}
                    {draft.outputFailedChapters > 0 && (
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {t('audiobook.failed_note', {
                          count: draft.outputFailedChapters,
                        })}
                      </p>
                    )}
                  </div>
                  <div className="flex items-center gap-1">
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={exporting}
                      onClick={() => void download()}
                    >
                      <DownloadIcon />
                      {t('audiobook.download')}
                    </Button>
                  </div>
                </div>
                {mode === 'audiobook' ? (
                  <SyncedAudiobookPlayer
                    src={apiPath('/audio/' + encodeURIComponent(draft.output))}
                  />
                ) : (
                  <WaveformPlayer
                    showWaveform={false}
                    src={apiPath('/audio/' + encodeURIComponent(draft.output))}
                    source={'longform-' + mode}
                  />
                )}
              </section>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

export function StoriesPage() {
  return <LongformPage key="stories" mode="stories" />;
}
export function AudiobookPage() {
  return <LongformPage key="audiobook" mode="audiobook" />;
}
