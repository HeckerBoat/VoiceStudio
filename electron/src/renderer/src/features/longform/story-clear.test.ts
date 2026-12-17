import { expect, it } from 'vitest';
import { blankLongformDraft, type Draft } from './longform-session';
import { clearedScriptPatch, scriptSize } from './story-clear';

// "Clear script" must drop every line and chapter of a story in one step but
// leave the cast alone; for an audiobook it empties the manuscript. The last
// render's output (chapter list, cached/failed chapter notes) is cleared too so
// nothing below the editor describes a manuscript the user just deleted.

const expectedClearedOutput = {
  output: '',
  outputScript: '',
  outputChapters: [],
  outputCachedChapters: 0,
  outputFailedChapters: 0,
};

it('clears every story line, pending import text, and prior output, never the cast', () => {
  const patch = clearedScriptPatch('stories');
  expect(patch).toEqual({ lines: [], importText: '', ...expectedClearedOutput });
  expect('cast' in patch).toBe(false);
});

it('clears the audiobook manuscript and prior output', () => {
  expect(clearedScriptPatch('audiobook')).toEqual({ script: '', ...expectedClearedOutput });
});

it('clears the output file name after creating the final pending audiobook', () => {
  expect(clearedScriptPatch('audiobook', true)).toEqual({
    script: '',
    outputFileName: '',
    ...expectedClearedOutput,
  });
});

it('sizes the script so the button disables on an empty draft', () => {
  const draft = blankLongformDraft();
  expect(scriptSize('stories', draft)).toBe(0);
  expect(scriptSize('audiobook', draft)).toBe(0);
  draft.lines = [
    { id: '1', character: 'narrator', text: '# Chapter one', profileId: null },
    { id: '2', character: 'narrator', text: 'Zoe stepped closer.', profileId: null },
  ] as Draft['lines'];
  expect(scriptSize('stories', draft)).toBe(2);
  draft.importText = 'Imported but not yet split';
  expect(scriptSize('stories', draft)).toBe(3);
  draft.importText = '';
  draft.script = '  \n';
  expect(scriptSize('audiobook', draft)).toBe(0);
  draft.script = 'Once upon a time.';
  expect(scriptSize('audiobook', draft)).toBe(1);
});
