// Autocomplete for [[pages]], @people and ((lines)) while typing.
import { isDay, longDate } from '/shared/parse.js';
import { esc } from './inline.js';
import { get } from './net.js';

const TRIGGERS = [
  { kind: 'page', re: /\[\[([^\[\]]*)$/, lead: 2 },
  { kind: 'block', re: /\(\(([^()]*)$/, lead: 2 },
  { kind: 'person', re: /(?:^|[^\p{L}\p{N}_@])@([\p{L}\p{N}_.-]*)$/u, lead: 1 },
];

let box = null;
let cur = null; // { el, kind, start, end, query, items, index }
let seq = 0;

function ensureBox() {
  if (box) return box;
  box = document.createElement('div');
  box.className = 'complete';
  box.hidden = true;
  box.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const item = e.target.closest('[data-i]');
    if (item) choose(Number(item.dataset.i));
  });
  document.body.append(box);
  return box;
}

export function close() {
  cur = null;
  seq++;
  if (box) box.hidden = true;
}

// Called after each edit with the raw text and caret of the line being typed in.
export async function update(el, text, caret) {
  const before = text.slice(0, caret);
  const trigger = TRIGGERS.find((t) => t.re.test(before));
  if (!trigger) return close();
  const query = before.match(trigger.re)[1];
  const start = caret - query.length - trigger.lead;
  const mine = ++seq;

  let results;
  try {
    results = await get('/api/search', { q: query, kind: trigger.kind });
  } catch {
    return close();
  }
  if (mine !== seq) return;

  const items = results.map((r) => ({ ...r, kind: trigger.kind }));
  if (trigger.kind === 'page' && query.trim() && !items.some((r) => r.title.toLowerCase() === query.trim().toLowerCase())) {
    items.push({ kind: 'page', title: query.trim(), create: true });
  }
  if (!items.length) return close();
  cur = { el, kind: trigger.kind, start, end: caret, items, index: 0 };
  draw();
}

function label(item) {
  if (item.kind === 'person') {
    return `<b>@${esc(item.handle)}</b>${item.name ? ` <small>${esc(item.name)}</small>` : ''}`;
  }
  if (item.kind === 'block') {
    return `${esc(item.text.slice(0, 80))} <small>${esc(isDay(item.page_title) ? longDate(item.page_title) : item.page_title)}</small>`;
  }
  if (item.create) return `<small>New page</small> <b>${esc(item.title)}</b>`;
  return esc(isDay(item.title) ? `${longDate(item.title)}` : item.title);
}

function draw() {
  const b = ensureBox();
  b.innerHTML = cur.items.map((it, i) =>
    `<div data-i="${i}" class="${i === cur.index ? 'on' : ''}">${label(it)}</div>`).join('');
  const sel = getSelection();
  let rect = sel.rangeCount ? sel.getRangeAt(0).getBoundingClientRect() : null;
  if (!rect || (!rect.x && !rect.y)) rect = cur.el.getBoundingClientRect();
  b.style.left = `${Math.min(rect.left, innerWidth - 340)}px`;
  b.style.top = `${rect.bottom + 6}px`;
  b.hidden = false;
}

function choose(i) {
  const item = cur?.items[i];
  if (!item) return;
  const { el, start, end } = cur;
  const text = el.textContent;
  let insert;
  let rest = text.slice(end);
  if (item.kind === 'page') {
    insert = `[[${item.title}]]`;
    rest = rest.replace(/^\]{1,2}/, '');
  } else if (item.kind === 'block') {
    insert = `((${item.id}))`;
    rest = rest.replace(/^\){1,2}/, '');
  } else {
    insert = `@${item.handle} `;
  }
  el.textContent = text.slice(0, start) + insert + rest;
  close();
  const caret = start + insert.length;
  el.dispatchEvent(new CustomEvent('complete:caret', { detail: caret, bubbles: true }));
  el.dispatchEvent(new InputEvent('input', { bubbles: true }));
}

// Returns true when the key was for the popup.
export function key(e) {
  if (!cur) return false;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    cur.index = (cur.index + (e.key === 'ArrowDown' ? 1 : -1) + cur.items.length) % cur.items.length;
    draw();
  } else if (e.key === 'Enter' || e.key === 'Tab') {
    choose(cur.index);
  } else if (e.key === 'Escape') {
    close();
  } else {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') close();
    return false;
  }
  e.preventDefault();
  return true;
}
