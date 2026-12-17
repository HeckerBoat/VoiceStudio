export type GenerateBlocker =
  | 'busy'
  | 'importing'
  | 'engine_loading'
  | 'engine'
  | 'no_lines'
  | 'no_script'
  | 'voice'
  | 'output_name'
  | 'lexicon';

/**
 * Only this page's own render freezes its editor. A render in the other
 * longform mode must leave every control usable; `busyElsewhere` alone guards
 * the single Generate action, not the whole page.
 */
export function longformEditorLocked(
  mode: 'stories' | 'audiobook',
  active: 'stories' | 'audiobook' | null,
  importing: boolean,
): boolean {
  return active === mode || importing;
}

/**
 * The ONE reason Generate is unavailable right now, most fundamental first, or
 * null when it can run. A greyed-out button with no explanation is a dead end:
 * the commonest case (lines with no voice and no default voice) looks exactly
 * like a broken app.
 */
export function generateBlocker(input: {
  mode: 'stories' | 'audiobook';
  /** The OTHER longform mode is rendering; one render runs at a time. */
  busyElsewhere: boolean;
  importing: boolean;
  tts: 'engine' | 'loading' | null;
  usable: boolean;
  voicesReady: boolean;
  /** User-chosen output file name; required so every queued task has one. */
  outputFileName: string;
  duplicateLexicon: boolean;
}): GenerateBlocker | null {
  if (input.busyElsewhere) return 'busy';
  if (input.importing) return 'importing';
  if (input.tts === 'loading') return 'engine_loading';
  if (input.tts === 'engine') return 'engine';
  if (!input.usable) return input.mode === 'stories' ? 'no_lines' : 'no_script';
  if (!input.voicesReady) return 'voice';
  if (input.mode === 'audiobook' && !input.outputFileName.trim()) return 'output_name';
  if (input.mode === 'audiobook' && input.duplicateLexicon) return 'lexicon';
  return null;
}
