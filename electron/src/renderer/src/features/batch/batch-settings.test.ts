import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BATCH_SETTINGS_STORAGE_KEY,
  DEFAULT_BATCH_SETTINGS,
  parseBatchSettings,
  readBatchSettings,
  writeBatchSettings,
} from './batch-settings';

afterEach(() => {
  localStorage.clear();
});

describe('parseBatchSettings', () => {
  it('returns defaults for empty and malformed payloads', () => {
    expect(parseBatchSettings(null)).toEqual(DEFAULT_BATCH_SETTINGS);
    expect(parseBatchSettings('')).toEqual(DEFAULT_BATCH_SETTINGS);
    expect(parseBatchSettings('{{{')).toEqual(DEFAULT_BATCH_SETTINGS);
    expect(parseBatchSettings('"text"')).toEqual(DEFAULT_BATCH_SETTINGS);
    expect(parseBatchSettings('[]')).toEqual(DEFAULT_BATCH_SETTINGS);
  });

  it('restores a stored form verbatim', () => {
    const stored = { langs: ['French', 'German'], voice: 'preset:narrator', preserve: false, tab: 'done' };
    expect(parseBatchSettings(JSON.stringify(stored))).toEqual(stored);
  });

  it('drops fields of the wrong type field-by-field', () => {
    expect(
      parseBatchSettings(
        JSON.stringify({ langs: 'Spanish', voice: 3, preserve: 'yes', tab: 'nope' }),
      ),
    ).toEqual(DEFAULT_BATCH_SETTINGS);
  });

  it('keeps only known language labels and drops duplicates', () => {
    const parsed = parseBatchSettings(
      JSON.stringify({ langs: ['Spanish', 'Spanish', 'Klingon', 42], voice: '', preserve: true }),
    );
    expect(parsed.langs).toEqual(['Spanish']);
  });

  it('falls back to the default language when nothing valid remains', () => {
    expect(parseBatchSettings(JSON.stringify({ langs: ['Klingon'] })).langs).toEqual(
      DEFAULT_BATCH_SETTINGS.langs,
    );
    expect(parseBatchSettings(JSON.stringify({ langs: [] })).langs).toEqual(
      DEFAULT_BATCH_SETTINGS.langs,
    );
  });

  it('rejects unknown tabs', () => {
    expect(parseBatchSettings(JSON.stringify({ tab: 'queued' })).tab).toBe('active');
  });
});

describe('storage round-trip', () => {
  it('writes and reads back the form', () => {
    const settings = { langs: ['Japanese'], voice: 'abc', preserve: false, tab: 'failed' as const };
    writeBatchSettings(settings);
    expect(localStorage.getItem(BATCH_SETTINGS_STORAGE_KEY)).toContain('Japanese');
    expect(readBatchSettings()).toEqual(settings);
  });

  it('returns defaults when storage is unavailable', () => {
    const spy = vi.spyOn(window.localStorage, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    try {
      expect(readBatchSettings()).toEqual(DEFAULT_BATCH_SETTINGS);
    } finally {
      spy.mockRestore();
    }
  });
});
