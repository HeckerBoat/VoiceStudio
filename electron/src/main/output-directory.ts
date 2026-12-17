import { mkdir, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { portableFilename } from './portable-filename';

const MAX_COLLISIONS = 999;

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Create the user-chosen output folder (typed paths may not exist yet). */
export async function ensureOutputDirectory(directory: string): Promise<string> {
  if (!isAbsolute(directory)) throw new Error('Output folder must be an absolute path');
  await mkdir(directory, { recursive: true });
  return directory;
}

/**
 * First free `<name><ext>` / `<stem> (2)<ext>` … inside `directory`.
 *
 * The folder comes from the user (dialog or a typed absolute path starting at a
 * drive letter), so the file name is sanitised before it is joined; a relative
 * folder is rejected instead of being resolved against the app directory.
 */
export async function resolveExportTarget(
  directory: string,
  fileName: string,
  fileExists: (path: string) => Promise<boolean> = exists,
): Promise<string> {
  if (!isAbsolute(directory)) throw new Error('Output folder must be an absolute path');
  const safe = portableFilename(fileName);
  const dot = safe.lastIndexOf('.');
  const stem = dot > 0 ? safe.slice(0, dot) : safe;
  const suffix = dot > 0 ? safe.slice(dot) : '';
  for (let index = 1; index <= MAX_COLLISIONS; index += 1) {
    const path = join(directory, index === 1 ? safe : `${stem} (${index})${suffix}`);
    if (!(await fileExists(path))) return path;
  }
  throw new Error('Too many files with that name');
}
