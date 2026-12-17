import { pinyin } from 'pinyin-pro';

/**
 * Pinyin helpers for searching and sorting CJK voice / role names.
 *
 * Users frequently name cloned voices in Chinese. A plain substring search
 * misses those names when the user types the pinyin ("xiaorou") or the
 * initials ("xr"). These helpers convert a name to its pinyin forms once and
 * let the search box match any of them.
 */

const CJK_RE = /[\u4e00-\u9fff]/;

/** Full pinyin string for `text`, lowercased, no separators. */
export function toPinyin(text: string): string {
  if (!text) return '';
  // `toneType: 'none'` strips tone marks so a CJK name reads as its pinyin.
  return pinyin(text, { toneType: 'none', type: 'array' }).join('').toLowerCase();
}

/** Pinyin initials for `text`, e.g. a two-character name -> its two initials. */
export function toPinyinInitials(text: string): string {
  if (!text) return '';
  return pinyin(text, { pattern: 'first', toneType: 'none', type: 'array' })
    .join('')
    .toLowerCase();
}

/** True when `query` matches `text` by name substring, full pinyin, or initials. */
export function matchPinyin(text: string, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const name = (text ?? '').toLowerCase();
  if (name.includes(q)) return true;
  // Only pay for pinyin conversion when the name actually contains CJK chars
  // and the query is ASCII (a pinyin-style query).
  if (CJK_RE.test(text) && /^[a-z]+$/.test(q)) {
    return toPinyin(text).includes(q) || toPinyinInitials(text).includes(q);
  }
  return false;
}

/**
 * Comparison function that sorts strings by pinyin. CJK characters sort by
 * their pinyin reading; non-CJK text falls back to localeCompare so mixed
 * lists (e.g. "Aria", "Bob") still order predictably.
 */
export function comparePinyin(a: string, b: string): number {
  if (a === b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  const pa = toPinyin(a);
  const pb = toPinyin(b);
  if (pa && pb) {
    const cmp = pa.localeCompare(pb);
    if (cmp !== 0) return cmp;
  }
  return a.localeCompare(b, 'zh-Hans-CN');
}
