import type { Draft, Mode } from './longform-session';

/**
 * What "Clear script" empties: every Stories line (cast kept) or the Audiobook
 * manuscript, plus the last render's output — the chapter list / cached & failed
 * chapter notes rendered below the editor would otherwise linger and describe a
 * manuscript the user just deleted. Mirrors loadDubIntoStories, which drops the
 * same output fields when it replaces the script.
 */
const clearedOutput = {
  output: '',
  outputScript: '',
  outputChapters: [],
  outputCachedChapters: 0,
  outputFailedChapters: 0,
};

export function clearedScriptPatch(mode: Mode, clearOutputFileName = false): Partial<Draft> {
  return mode === 'audiobook'
    ? {
        script: '',
        ...(clearOutputFileName ? { outputFileName: '' } : {}),
        ...clearedOutput,
      }
    : { lines: [], importText: '', ...clearedOutput };
}

/**
 * How much a clear would remove — drives the button's disabled state and the
 * confirm copy. For Stories the pending import buffer (text imported but not
 * yet split into lines) counts as one item, so it can be cleared too.
 */
export function scriptSize(mode: Mode, draft: Draft): number {
  if (mode === 'audiobook') return draft.script.trim() ? 1 : 0;
  return draft.lines.length + (draft.importText?.trim() ? 1 : 0);
}
