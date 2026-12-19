import { expect, it } from 'vitest';
import { importedOutputPatch } from './import-output';

it('names the output file after the manuscript and points the folder at its sibling 有声书 dir', () => {
  expect(importedOutputPatch('第一章.md', 'D:\\scripts\\第一章.md', '有声书')).toEqual({
    outputFileName: '第一章',
    outputDir: 'D:\\scripts\\有声书',
    outputDirBookmark: '',
  });
});

it('keeps POSIX separators for POSIX script paths', () => {
  expect(importedOutputPatch('book.md', '/home/me/scripts/book.md', '有声书')).toEqual({
    outputFileName: 'book',
    outputDir: '/home/me/scripts/有声书',
    outputDirBookmark: '',
  });
});

it('leaves the output folder untouched when the picked file has no absolute path', () => {
  expect(importedOutputPatch('book.md', '', '有声书')).toEqual({ outputFileName: 'book' });
  expect(importedOutputPatch('book.md', 'book.md', '有声书')).toEqual({ outputFileName: 'book' });
});

it('matches the picker shape: no bookmark and the folder name stays configurable', () => {
  const patch = importedOutputPatch('Book One.epub', 'C:\\Users\\me\\book.epub', '');
  expect(patch.outputDir).toBe('C:\\Users\\me');
  expect(patch.outputFileName).toBe('Book One');
});
