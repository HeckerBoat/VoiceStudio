// @vitest-environment node
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensureOutputDirectory, resolveExportTarget } from './output-directory';

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'voicestudio-output-'));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe('resolveExportTarget', () => {
  it('joins the user folder with a sanitised file name', async () => {
    expect(await resolveExportTarget(directory, 'My Book: Part 1.m4b')).toBe(
      join(directory, 'My Book_ Part 1.m4b'),
    );
  });

  it('numbers collisions instead of overwriting an existing export', async () => {
    const taken = new Set([join(directory, 'book.m4b'), join(directory, 'book (2).m4b')]);
    const exists = async (path: string) => taken.has(path);
    expect(await resolveExportTarget(directory, 'book.m4b', exists)).toBe(
      join(directory, 'book (3).m4b'),
    );
  });

  it('rejects a relative folder typed by hand', async () => {
    await expect(resolveExportTarget('MyBook', 'book.m4b')).rejects.toThrow('absolute');
    await expect(ensureOutputDirectory('MyBook')).rejects.toThrow('absolute');
  });

  it('creates a folder that does not exist yet', async () => {
    const nested = join(directory, 'a', 'b');
    await expect(ensureOutputDirectory(nested)).resolves.toBe(nested);
    await expect(readdir(nested)).resolves.toEqual([]);
  });
});
