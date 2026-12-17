import { LANG_CODES } from '@shared/utils/languages';

/** Remembers the batch submission form between sessions (#basic-req 3). */
export const BATCH_SETTINGS_STORAGE_KEY = 'voicestudio.batch.settings.v1';

export type BatchTab = 'active' | 'done' | 'failed';

export interface BatchSettings {
  /** Target languages as display labels ('Spanish'), like the form state. */
  langs: string[];
  /** Saved voice / preset id; '' = default voice. */
  voice: string;
  preserve: boolean;
  tab: BatchTab;
}

export const DEFAULT_BATCH_SETTINGS: BatchSettings = {
  langs: ['Spanish'],
  voice: '',
  preserve: true,
  tab: 'active',
};

const KNOWN_LANG_LABELS = new Set(LANG_CODES.map((item) => item.label));
const TABS: BatchTab[] = ['active', 'done', 'failed'];

/**
 * Merge a persisted JSON payload over the defaults. Malformed JSON and fields
 * of the wrong type are ignored field-by-field, and language labels the
 * current catalog no longer lists are dropped, so an old or hand-edited
 * entry can never poison the form.
 */
export function parseBatchSettings(raw: string | null | undefined): BatchSettings {
  if (!raw) return { ...DEFAULT_BATCH_SETTINGS };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ...DEFAULT_BATCH_SETTINGS };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ...DEFAULT_BATCH_SETTINGS };
  }
  const record = parsed as Record<string, unknown>;
  const langs = Array.isArray(record.langs)
    ? [...new Set(record.langs.filter((item): item is string => typeof item === 'string'))].filter(
        (item) => KNOWN_LANG_LABELS.has(item),
      )
    : DEFAULT_BATCH_SETTINGS.langs;
  return {
    langs: langs.length ? langs : DEFAULT_BATCH_SETTINGS.langs,
    voice: typeof record.voice === 'string' ? record.voice : DEFAULT_BATCH_SETTINGS.voice,
    preserve:
      typeof record.preserve === 'boolean' ? record.preserve : DEFAULT_BATCH_SETTINGS.preserve,
    tab: TABS.includes(record.tab as BatchTab) ? (record.tab as BatchTab) : DEFAULT_BATCH_SETTINGS.tab,
  };
}

export function readBatchSettings(): BatchSettings {
  try {
    return parseBatchSettings(localStorage.getItem(BATCH_SETTINGS_STORAGE_KEY));
  } catch {
    return { ...DEFAULT_BATCH_SETTINGS };
  }
}

export function writeBatchSettings(settings: BatchSettings): void {
  try {
    localStorage.setItem(BATCH_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Quota / privacy mode — the session keeps its in-memory form.
  }
}
