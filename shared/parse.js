// Shared by the server and the browser: how text turns into links.
//
//   [[Page title]]   link to a page (created on first link)
//   [[2026-10-24]]   link to that day's shared daily notes
//   @handle          link to a person's page
//   ((blockid))      embed another line, kept in sync

// A page is finite on purpose. When it fills up, you start a new one.
export const PAGE_LIMIT = 300;
export const BLOCK_TYPES = ['text', 'bullet', 'task', 'heading'];
export const MAX_INDENT = 6;

const TOKEN = /\[\[([^\[\]\n]{1,200})\]\]|\(\(([a-z0-9]{6,16})\)\)|(?<![\p{L}\p{N}_@])@([\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*)/gu;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export const isDay = (title) => DAY.test(title);
export const normTitle = (title) => title.replace(/\s+/g, ' ').trim();
export const personTitle = (handle) => '@' + handle.toLowerCase();

// Splits text into plain runs and link tokens, keeping raw offsets [s, e).
export function tokenize(text) {
  const out = [];
  let last = 0;
  for (const m of text.matchAll(TOKEN)) {
    const s = m.index;
    const e = s + m[0].length;
    if (s > last) out.push({ kind: 'text', s: last, e: s, value: text.slice(last, s) });
    if (m[1] !== undefined) out.push({ kind: 'link', s, e, value: normTitle(m[1]) });
    else if (m[2] !== undefined) out.push({ kind: 'ref', s, e, value: m[2] });
    else out.push({ kind: 'mention', s, e, value: m[3].toLowerCase() });
    last = e;
  }
  if (last < text.length) out.push({ kind: 'text', s: last, e: text.length, value: text.slice(last) });
  return out;
}

// The page titles and block ids a line points at.
export function refsOf(text) {
  const pages = new Set();
  const blocks = new Set();
  for (const t of tokenize(text)) {
    if (t.kind === 'link' && t.value) pages.add(t.value);
    else if (t.kind === 'mention') pages.add(personTitle(t.value));
    else if (t.kind === 'ref') blocks.add(t.value);
  }
  return { pages: [...pages], blocks: [...blocks] };
}

// Markdown-ish prefixes typed at the start of a plain line.
export function linePrefix(text) {
  let m;
  if ((m = text.match(/^(?:- )?\[([ xX]?)\] /))) return { type: 'task', text: text.slice(m[0].length), done: /x/i.test(m[1]) };
  if ((m = text.match(/^[-*•] /))) return { type: 'bullet', text: text.slice(m[0].length) };
  if ((m = text.match(/^#+ /))) return { type: 'heading', text: text.slice(m[0].length) };
  return null;
}

export function slug(name) {
  const first = String(name).trim().split(/\s+/)[0] || '';
  return first.toLowerCase().replace(/[^\p{L}\p{N}_-]/gu, '').slice(0, 30) || 'someone';
}

export function uid(n = 10) {
  const abc = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from(crypto.getRandomValues(new Uint8Array(n)), (x) => abc[x % 36]).join('');
}

export function hue(name) {
  let h = 0;
  for (const c of String(name).toLowerCase()) h = (h * 31 + c.codePointAt(0)) % 360;
  return h;
}

export function isoDate(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function shiftDay(iso, days) {
  const [y, m, d] = iso.split('-').map(Number);
  return isoDate(new Date(y, m - 1, d + days));
}

export function longDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
  });
}
