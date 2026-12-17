/**
 * Story import helpers — turn an uploaded file into plain text the editor can
 * auto-cast or split. Pure + testable; the component handles file reading.
 */
import { decode } from 'html-entities';

// SubRip has no escaping, so `2 < 3` or `a<b and c>d` is dialogue. Only exact
// tag shapes are markup: `<i>`, `<c.x>`, `<v Name>`, `<font ...>`, karaoke
// timestamps. Mirrors _SRT_MARKUP_RE in backend/services/srt_parser.py.
const CUE_MARKUP = new RegExp(
  [
    '</?(?:[biu]|c|ruby|rt)(?:\\.[^\\s.<>]+)*>',
    '<(?:v|lang)(?:\\.[^\\s.<>]+)*[ \\t][^<>\\n]*>',
    '</(?:v|lang)>',
    '<font[ \\t][^<>\\n]*>',
    '</?font>',
    '<(?:\\d+:)?\\d{2}:\\d{2}\\.\\d{3}>',
  ].join('|'),
  'gi',
);
// WebVTT: an unescaped `<` opens a tag. Body excludes `<` so a run of
// unclosed `<` cannot make the scan quadratic. Mirrors _WEBVTT_TAG_RE.
const WEBVTT_TAG = /<[^<>\n]*>/g;
// SubRip/ASS overrides (`{\an8}`, `{\i1}`); the body excludes `{` to stay linear.
const ASS_OVERRIDE = /\{\\[^{}\n]*\}/g;
// `<br>` is a rendered line break, so it separates words instead of vanishing.
const LINE_BREAK = /<br[ \t]*\/?>/gi;
const TIMESTAMP = /^(?:\d+:)?[0-5]?\d:[0-5]?\d[,.]\d{1,3}$/;
const TIMESTAMP_START = /^(?:\d+:)?[0-5]?\d:[0-5]?\d[,.]\d{1,3}(?:[ \t]|$)/;

/** `text` with each span `re` matches replaced by `sep`. */
function dropMatches(text, re, sep = '') {
  // Slices around each match instead of String#replace: this is TTS text,
  // never HTML, and a tag-pattern replace trips CodeQL's sanitizer queries.
  let out = '';
  let last = 0;
  for (const m of text.matchAll(re)) {
    out += text.slice(last, m.index) + sep;
    last = m.index + m[0].length;
  }
  return out + text.slice(last);
}

/** Decode WebVTT character references without parsing cue text as HTML. */
function unescapeWebVtt(text) {
  return text.includes('&') ? decode(text) : text;
}

function isWebVtt(text) {
  return /^[\uFEFF \t\n]*WEBVTT(?:[ \t\n]|$)/.test(text);
}

function isTimingLine(line) {
  // An arrow in metadata/dialogue is not a cue timestamp.
  const arrow = line.indexOf('-->');
  return (
    arrow >= 0 &&
    TIMESTAMP.test(line.slice(0, arrow).trim()) &&
    TIMESTAMP_START.test(line.slice(arrow + 3).trimStart())
  );
}

function isWebVttMetadata(first) {
  return first === 'STYLE' || first === 'REGION' || /^NOTE(?:[ \t]|$)/.test(first);
}

/** Caption markup is not speech: karaoke spans, italics, `<br>`, `{\an8}` alignment. */
function spokenCueText(text, webvtt = false) {
  const spaced = dropMatches(dropMatches(String(text || ''), ASS_OVERRIDE), LINE_BREAK, ' ');
  const stripped = dropMatches(spaced, webvtt ? WEBVTT_TAG : CUE_MARKUP);
  const spoken = webvtt ? unescapeWebVtt(stripped) : stripped;
  return spoken.replace(/[^\S\n]+/g, ' ').trim();
}

function captionBlocks(text, webvtt) {
  const blocks = text.split(/\n\s*\n/);
  if (!webvtt) return blocks;
  return blocks.filter((b) => {
    const lines = b
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (!lines.length) return false;
    const first = lines[0];
    if (/^WEBVTT(?:[ \t]|$)/.test(first)) return false;
    if (!isWebVttMetadata(first)) return true;
    // A timing line in position two outranks a STYLE/REGION identifier
    // (https://www.w3.org/TR/webvtt1/#file-parsing), but a NOTE block is a
    // private comment and never speech. Mirrors parse_srt.
    return !first.startsWith('NOTE') && lines.length > 1 && isTimingLine(lines[1]);
  });
}

/** Strip SRT/WebVTT indices, identifiers, timestamps; one cue's text per line. */
export function parseSrt(content) {
  const normalized = String(content || '').replace(/\r\n?/g, '\n');
  const webvtt = isWebVtt(normalized);
  const out = [];
  // Cues seen so far, and the index the current cue carried (null if none).
  let cues = 0;
  let index = null;
  for (const b of captionBlocks(normalized, webvtt)) {
    const lines = b
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const kept = [];
    let pending = null;
    lines.forEach((l, i) => {
      if (isTimingLine(l)) {
        cues += 1;
        index = pending;
        pending = null;
        return;
      }
      // WebVTT cue identifiers sit on the first line of a cue, immediately
      // before its timestamp. They are never spoken (backend parse_srt).
      if (webvtt && i === 0 && lines[i + 1] && isTimingLine(lines[i + 1])) return;
      // Digits right before a timestamp are its cue index when they open the
      // block. Inside a compact block they are only if they are the number the
      // sequence expects next; digits right under a timestamp are that cue's
      // dialogue ("3", "1984"), since a cue needs text.
      if (/^\d+$/.test(l) && lines[i + 1] && isTimingLine(lines[i + 1])) {
        const expected = (index ?? cues) + 1;
        if (i === 0 || (index !== null && !isTimingLine(lines[i - 1]) && Number(l) === expected)) {
          pending = Number(l);
          return;
        }
      }
      kept.push(l);
    });
    const text = spokenCueText(kept.join(' '), webvtt);
    if (text) out.push(text);
  }
  return out.join('\n');
}

// A manuscript is narrated, not rendered: emphasis markers, escape
// backslashes, links, tables, code fences, HTML tags and every space/tab would
// otherwise be shown (and spoken) verbatim. An H1 keeps its `# ` marker — that
// is the chapter syntax the editor and the renderer parse — and line breaks
// survive; deeper headings are body text and lose their `#` run.
// Escaped ASCII punctuation (`\*`, `\|`, `\[`) is literal text: hold it out of
// every stripper below, then put it back at the end.
const MD_ESCAPE = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g;
const ESCAPE_HOLD = '\uE000';
const MD_MARKER = /[*_~`]+/g;
const HTML_COMMENT = /<!--[^]*?-->/g;
const HTML_LINE_BREAK = /<br[ \t]*\/?>/gi;
// Block-level elements separate lines instead of welding their text together.
const HTML_BLOCK =
  /<\/?(?:address|article|aside|blockquote|dd|div|dl|dt|figcaption|figure|footer|h[1-6]|hr|li|main|nav|ol|p|pre|section|table|tbody|td|tfoot|th|thead|tr|ul)(?:[ \t][^<>\n]*)?[ \t]*\/?>/gi;
const HTML_TAG = /<\/?[a-zA-Z][^<>]*>/g;
// `![alt](src)` is a picture (or its path), never narration; `[label](url)`
// keeps its label and drops the target.
const MD_IMAGE = /!\[[^\]]*\]\((?:[^()]|\([^()]*\))*\)/g;
const MD_LINK = /\[([^\]]*)\]\((?:[^()]|\([^()]*\))*\)/g;
// Reference-style link targets (`[id]: https://…`) hold no spoken text.
const MD_LINK_TARGET = /^[ \t]{0,3}\[[^\]]+\]:[ \t]*\S.*$/gm;
// A fence line is pure syntax — its info string (`js`) is not narration either.
const MD_FENCE = /^[ \t]*(?:`{3,}|~{3,})[^\n]*$/gm;
// Thematic breaks (`---`, `* * *`) and a table's `|---|:--:|` alignment row.
const MD_THEMATIC_BREAK = /^[ \t]*(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})[ \t]*$/gm;
const MD_TABLE_RULE = /^[ \t]*\|?(?:[ \t]*:?-+:?[ \t]*\|)+[ \t]*:?-*:?[ \t]*\|?[ \t]*$/gm;
const QUOTE_MARKER = /^[ \t]*(?:>[ \t]?)+/;
const LIST_MARKER = /^[ \t]*(?:[-+*]|\d+[.)])[ \t]+/;
const HEADING = /^[ \t]*(#{1,6})[ \t]+(.*)$/;
// Whitespace that is neither text nor punctuation: ASCII space/tab, the
// zero-width family, no-break/figure/narrow spaces and the CJK ideographic
// space.
const INVISIBLE = /[ \t\f\v\u00a0\u1680\u2000-\u200a\u200b\u202f\u205f\u3000\ufeff]+/g;

/**
 * Markdown manuscript → the plain text the editor displays and the TTS engine
 * speaks: text, punctuation and line breaks only.
 *
 * Formatting characters (bold `**`, italic `*`/`_`, underline `<u>`, code,
 * strikethrough), link/image syntax, table pipes and alignment rows, code
 * fences, list/quote markers, HTML tags and in-line whitespace are dropped; an
 * H1 `# ` heading and line breaks are kept so chapters still parse.
 */
export function markdownToPlainText(text) {
  const escaped = [];
  let plain = String(text || '')
    .replace(/\r\n?/g, '\n')
    // A literal placeholder in the manuscript cannot be restored: drop it first.
    .replace(new RegExp(ESCAPE_HOLD, 'g'), '')
    .replace(MD_ESCAPE, (_match, char) => {
      escaped.push(char);
      return ESCAPE_HOLD;
    })
    .replace(HTML_COMMENT, '')
    .replace(HTML_LINE_BREAK, '\n')
    .replace(HTML_BLOCK, '\n')
    .replace(HTML_TAG, '')
    .replace(MD_IMAGE, '')
    .replace(MD_LINK, '$1')
    .replace(MD_LINK_TARGET, '')
    .replace(MD_FENCE, '')
    .replace(MD_THEMATIC_BREAK, '')
    .replace(MD_TABLE_RULE, '');
  // Character references (`&amp;`, `&nbsp;`) are escapes too, but decoding
  // after tag removal keeps `&lt;b&gt;` as text instead of a tag.
  if (plain.includes('&')) plain = decode(plain);
  plain = plain.replace(MD_MARKER, '');
  const lines = plain
    .split('\n')
    .map((line) => {
      let body = line.replace(QUOTE_MARKER, '');
      while (LIST_MARKER.test(body)) body = body.replace(LIST_MARKER, '');
      // Table pipes are structure; their cell text stays spoken.
      if (body.includes('|')) body = body.replace(/\|/g, '');
      const heading = HEADING.exec(body);
      if (heading && heading[2].trim()) {
        const title = heading[2].replace(INVISIBLE, '');
        // Only an H1 opens a chapter (the renderer's grammar); deeper headings
        // are body text, so their `#` runs are formatting and go away.
        return heading[1].length === 1 ? `# ${title}` : title;
      }
      // A `#`-prefixed line that is not a heading (`#Title`, a bare `#`) keeps
      // no block marker either.
      return body.replace(/^#{1,6}/, '').replace(INVISIBLE, '');
    })
    .join('\n');
  return lines
    .replace(/\n{2,}/g, '\n')
    .replace(new RegExp(ESCAPE_HOLD, 'g'), () => escaped.shift() ?? '');
}

/** Convert an imported file's raw content → plain text, by extension. */
export function importToText(filename, content) {
  const ext = String(filename || '')
    .toLowerCase()
    .split('.')
    .pop();
  if (ext === 'srt' || ext === 'vtt') return parseSrt(content);
  if (ext === 'md' || ext === 'markdown') return markdownToPlainText(content);
  // .txt and anything else: use as-is.
  return String(content || '');
}
