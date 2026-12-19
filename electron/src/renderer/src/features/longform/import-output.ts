/** Draft fields an imported manuscript pre-fills (see `OutputSettings`). */
export interface ImportedOutputPatch {
  outputFileName?: string;
  /** Destination folder for the rendered file; unset when the script path is unknown. */
  outputDir?: string;
  outputDirBookmark?: string;
}

const PARENT_SEGMENT = /^(.*)[\\/][^\\/]+$/;

/**
 * Name the output file after the imported manuscript and point the output
 * folder at a sibling sub-folder of where the manuscript lives (the localized
 * "Audiobooks" folder name is passed in), so a batch of scripts renders next to
 * its source instead of all landing in the backend outputs dir under one title.
 *
 * `filePath` is the absolute path Electron reports for the picked file; the
 * web build (and files without a path) leaves the folder alone.
 */
export function importedOutputPatch(
  fileName: string,
  filePath: string,
  folderName: string,
): ImportedOutputPatch {
  const patch: ImportedOutputPatch = {};
  const stem = fileName.replace(/\.[^.]+$/, '').trim();
  if (stem) patch.outputFileName = stem;
  const parent = PARENT_SEGMENT.exec(filePath)?.[1];
  if (!parent) return patch;
  const separator = parent.includes('\\') ? '\\' : '/';
  const folder = folderName.trim();
  patch.outputDir = folder ? `${parent}${separator}${folder}` : parent;
  // A path typed/derived here is not a sandbox-authorized picker result.
  patch.outputDirBookmark = '';
  return patch;
}
