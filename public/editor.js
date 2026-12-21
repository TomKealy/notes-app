// The page editor: one contenteditable per line. A line shows rendered links
// while you read it and its raw text while you type in it, like Roam.
import { MAX_INDENT, PAGE_LIMIT, linePrefix, refsOf, uid } from '/shared/parse.js';
import * as complete from './complete.js';
import { rawOffsetAt, renderInline } from './inline.js';
import { send } from './net.js';
import { S, lockOf, userName } from './state.js';

const PLACEHOLDER = {
  text: 'Type…   [] task · - bullet · # heading · [[ page · @ person · (( line',
  bullet: 'List item',
  task: 'Task…  @name to assign it',
  heading: 'Heading',
};
const BULLETS = ['•', '◦', '▪'];
const SAVE_DELAY = 250;

let docEl;
let hooks; // { navigate(title, blockId), changed(), full(), toast(msg), needRefs(ids) }
let editingId = null;
let lastId = null;
let rendering = false;
const pending = new Map();
let saveTimer = null;

const blocks = () => S.view.blocks;
const indexOf = (id) => blocks().findIndex((b) => b.id === id);
const find = (id) => blocks().find((b) => b.id === id);
const rowAt = (i) => docEl.children[i];
const textAt = (i) => rowAt(i)?.querySelector('.text');
const wire = ({ id, type, text, done, indent }) => ({ id, type, text, done, indent });

// ---------- saving ----------

function queue(b, patch) {
  pending.set(b.id, { ...pending.get(b.id), ...patch });
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, SAVE_DELAY);
}

// Sends queued edits now. Call before anything structural so order is kept.
export function flush() {
  clearTimeout(saveTimer);
  for (const [id, patch] of pending) send({ t: 'update', id, patch });
  pending.clear();
}

export function resetEditor() {
  clearTimeout(saveTimer);
  pending.clear();
  editingId = null;
  lastId = null;
  complete.close();
}

function insertLocal(at, items, { focus = at + items.length - 1, caret = 0 } = {}) {
  const v = S.view;
  if (v.blocks.length + items.length > PAGE_LIMIT) {
    hooks.full();
    return [];
  }
  flush();
  const prev = v.blocks[at - 1];
  const next = v.blocks[at];
  const lo = prev ? prev.pos : (next ? next.pos - 1024 : 0);
  const hi = next ? next.pos : lo + 1024;
  const made = items.map((fields, k) => ({
    id: uid(), type: 'text', text: '', done: false, indent: 0, ...fields,
    page_id: v.page.id, pos: lo + ((hi - lo) * (k + 1)) / (items.length + 1), updated_by: S.me?.id,
  }));
  v.blocks.splice(at, 0, ...made);
  const rows = made.map(rowEl);
  if (!next) {
    docEl.querySelector('.ghost')?.remove();
    docEl.append(...rows);
  } else {
    rowAt(at).before(...rows);
  }
  send({ t: 'insert', pageId: v.page.id, afterId: prev?.id ?? null, blocks: made.map(wire) });
  if (focus !== null) focusBlock(focus, caret);
  hooks.changed();
  return made;
}

function removeLocal(i) {
  const [b] = blocks().splice(i, 1);
  rowAt(i).remove();
  pending.delete(b.id);
  send({ t: 'delete', ids: [b.id] });
  hooks.changed();
}

// ---------- rendering ----------

function rowEl(b) {
  const row = document.createElement('div');
  row.dataset.id = b.id;
  row.innerHTML = '<button class="handle" tabindex="-1">⠿</button><span class="marker"></span>'
    + '<div class="text" contenteditable="true" spellcheck="true"></div><span class="tag"></span>';
  paint(row, b);
  return row;
}

function paint(row, b) {
  row.className = `block ${b.type}${b.done ? ' done' : ''}`;
  row.style.setProperty('--indent', b.indent);
  const marker = row.querySelector('.marker');
  if (b.type === 'task') {
    if (!marker.querySelector('input')) marker.innerHTML = '<input type="checkbox" tabindex="-1" aria-label="Done">';
    marker.firstChild.checked = b.done;
  } else {
    marker.textContent = b.type === 'bullet' ? BULLETS[b.indent % BULLETS.length] : '';
  }
  const t = row.querySelector('.text');
  t.dataset.placeholder = PLACEHOLDER[b.type];
  if (editingId === b.id) {
    if (t.textContent !== b.text) t.textContent = b.text;
  } else {
    t.innerHTML = renderInline(b.text);
  }
  row.querySelector('.handle').title = `Last edited by ${userName(b.updated_by)}. Click to copy a ((reference)) to this line.`;
  paintLock(row, b);
}

function paintLock(row, b) {
  const lock = lockOf(b.id);
  const t = row.querySelector('.text');
  row.classList.toggle('locked', !!lock);
  t.contentEditable = lock ? 'false' : 'true';
  const u = lock && S.users.get(lock.userId);
  row.style.setProperty('--lock', `hsl(${u?.color ?? 210} 65% 50%)`);
  row.querySelector('.tag').textContent = lock ? (u?.name ?? 'Someone') : '';
}

function repaint(b, caret) {
  const i = indexOf(b.id);
  if (i < 0) return;
  paint(rowAt(i), b);
  if (editingId === b.id && caret !== undefined) setCaret(textAt(i), caret);
}

export function renderBlocks() {
  const active = document.activeElement;
  const keep = editingId && docEl.contains(active) ? { id: editingId, caret: getCaret(active) } : null;
  rendering = true;
  if (!blocks().length) {
    docEl.innerHTML = '<div class="ghost">Click to start writing…</div>';
  } else {
    docEl.replaceChildren(...blocks().map(rowEl));
  }
  rendering = false;
  if (keep) {
    const i = indexOf(keep.id);
    if (i >= 0) focusBlock(i, keep.caret);
    else editingId = null;
  }
  askForMissingRefs(blocks());
}

export function paintLocks() {
  blocks().forEach((b, i) => {
    const row = rowAt(i);
    if (row?.dataset.id === b.id) paintLock(row, b);
  });
}

function askForMissingRefs(list) {
  const missing = new Set();
  for (const b of list) for (const id of refsOf(b.text).blocks) if (!(id in S.view.refs)) missing.add(id);
  if (missing.size) hooks.needRefs([...missing]);
}

// Re-draws lines that embed one of these block ids.
export function repaintRefs(ids) {
  blocks().forEach((b, i) => {
    if (b.id !== editingId && ids.some((id) => b.text.includes(`((${id}))`))) paint(rowAt(i), b);
  });
}

// Applies edits broadcast by the server (including echoes of our own).
// Returns true when an embedded ((ref)) changed, so backlinks can redraw too.
export function applyBlocks({ upserts, deletes }) {
  const v = S.view;
  if (!v) return false;
  const refsChanged = [];
  let resort = false;

  for (const u of upserts) {
    if (u.id in v.refs) {
      v.refs[u.id] = { ...v.refs[u.id], ...u };
      refsChanged.push(u.id);
    }
    if (u.page_id !== v.page.id) continue;
    const i = indexOf(u.id);
    if (i < 0) {
      v.blocks.push(u);
      resort = true;
      continue;
    }
    const b = v.blocks[i];
    if (b.pos !== u.pos) resort = true;
    // Never overwrite what you are typing; the line is locked to you anyway.
    const local = editingId === u.id || pending.has(u.id);
    Object.assign(b, local ? { pos: u.pos, updated_by: u.updated_by } : u);
    if (!local) paint(rowAt(i), b);
  }

  for (const d of deletes) {
    if (d.id in v.refs) {
      v.refs[d.id] = null;
      refsChanged.push(d.id);
    }
    if (d.page_id !== v.page.id) continue;
    const i = indexOf(d.id);
    if (i >= 0) {
      v.blocks.splice(i, 1);
      resort = true;
    }
  }

  if (resort) {
    v.blocks.sort((a, b) => a.pos - b.pos);
    const order = [...docEl.children].map((r) => r.dataset.id).join();
    if (order !== v.blocks.map((b) => b.id).join()) renderBlocks();
    askForMissingRefs(upserts);
  }
  if (refsChanged.length) repaintRefs(refsChanged);
  return refsChanged.length > 0;
}

// ---------- caret ----------

function getCaret(el) {
  const sel = getSelection();
  if (!sel.rangeCount || !el.contains(sel.anchorNode)) return el.textContent.length;
  const r = sel.getRangeAt(0);
  const pre = document.createRange();
  pre.selectNodeContents(el);
  pre.setEnd(r.startContainer, r.startOffset);
  return pre.toString().length;
}

const hasSelection = () => {
  const sel = getSelection();
  return sel.rangeCount > 0 && !sel.getRangeAt(0).collapsed;
};

function setCaret(el, off) {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let node;
  let rest = off;
  while ((node = walker.nextNode())) {
    if (rest <= node.length) break;
    rest -= node.length;
  }
  const r = document.createRange();
  if (node) {
    r.setStart(node, rest);
    r.collapse(true);
  } else {
    r.selectNodeContents(el);
    r.collapse(false);
  }
  const sel = getSelection();
  sel.removeAllRanges();
  sel.addRange(r);
}

export function focusBlock(i, offset = 'end') {
  const t = textAt(i);
  if (!t || t.contentEditable !== 'true') return;
  t.focus();
  const len = t.textContent.length;
  setCaret(t, offset === 'end' || offset === null ? len : Math.min(offset, len));
}

// True when the caret sits on the first (up) or last (down) visual line.
function atEdge(el, dir) {
  const sel = getSelection();
  const rect = sel.rangeCount ? sel.getRangeAt(0).getClientRects()[0] : null;
  if (!rect) return dir === 'up' ? getCaret(el) === 0 : getCaret(el) === el.textContent.length;
  const box = el.getBoundingClientRect();
  const lh = parseFloat(getComputedStyle(el).lineHeight) || 24;
  return dir === 'up' ? rect.top - box.top < lh * 0.8 : box.bottom - rect.bottom < lh * 0.8;
}

export function jumpTo(id) {
  const i = indexOf(id);
  const row = rowAt(i);
  if (!row) return;
  row.scrollIntoView({ block: 'center', behavior: 'smooth' });
  row.classList.remove('flash');
  void row.offsetWidth;
  row.classList.add('flash');
}

// ---------- toolbar actions ----------

// Turns the current line into `type`, or back to text if it already is one.
export function setType(type) {
  const b = find(editingId ?? lastId) ?? blocks().at(-1);
  if (!b || lockOf(b.id)) return;
  const t = textAt(indexOf(b.id));
  const caret = editingId === b.id ? getCaret(t) : b.text.length;
  b.type = b.type === type ? 'text' : type;
  if (b.type !== 'task') b.done = false;
  repaint(b);
  queue(b, { type: b.type, done: b.done });
  flush();
  focusBlock(indexOf(b.id), caret);
  hooks.changed();
}

// A [[date]] heading at the top of the page: today's meeting starts here,
// and it shows up on the team's daily notes for that day.
export function insertDayHeading(iso) {
  const text = `[[${iso}]]`;
  const i = blocks().findIndex((b) => b.type === 'heading' && b.text.trim() === text);
  if (i >= 0) {
    jumpTo(blocks()[i].id);
    focusBlock(Math.min(i + 1, blocks().length - 1));
    return;
  }
  insertLocal(0, [{ type: 'heading', text }, { type: 'text' }]);
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function copyRef(b) {
  const ref = `((${b.id}))`;
  const done = () => hooks.toast(`Copied ${ref}. Paste it into any line to embed this one.`);
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(ref).then(done, () => hooks.toast(ref));
    return;
  }
  // Plain-http LAN deployments have no async clipboard.
  const ta = Object.assign(document.createElement('textarea'), { value: ref });
  document.body.append(ta);
  ta.select();
  const ok = document.execCommand('copy');
  ta.remove();
  ok ? done() : hooks.toast(ref);
}

// ---------- events ----------

export function mountEditor(el, h) {
  docEl = el;
  hooks = h;

  // Reading-mode lines: links navigate; anywhere else starts editing at the click.
  docEl.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('.ghost')) {
      e.preventDefault();
      insertLocal(0, [{ type: 'text' }]);
      return;
    }
    const row = e.target.closest('.block');
    const b = row && find(row.dataset.id);
    if (!b) return;
    if (e.target.closest('.handle')) {
      e.preventDefault();
      copyRef(b);
      return;
    }
    if (e.target.closest('.marker')) return;
    if (editingId === b.id) return;

    const t = row.querySelector('.text');
    const link = e.target.closest('a.link, a.mention, .ref');
    if (link && t.contains(link)) {
      e.preventDefault();
      if (link.classList.contains('ref')) {
        const ref = S.view.refs[link.dataset.ref];
        if (ref) hooks.navigate(ref.page_title, ref.id);
      } else {
        hooks.navigate(link.dataset.title);
      }
      return;
    }
    e.preventDefault();
    const lock = lockOf(b.id);
    if (lock) {
      hooks.toast(`${userName(lock.userId)} is typing in that line`);
      return;
    }
    focusBlock(indexOf(b.id), t.contains(e.target) ? rawOffsetAt(t, e.clientX, e.clientY) : 'end');
  });

  docEl.addEventListener('focusin', (e) => {
    const t = e.target;
    if (!t.classList.contains('text')) return;
    const b = find(t.closest('.block').dataset.id);
    if (!b || editingId === b.id) return;
    editingId = b.id;
    lastId = b.id;
    t.textContent = b.text;
    send({ t: 'focus', blockId: b.id });
  });

  docEl.addEventListener('focusout', (e) => {
    if (rendering || !e.target.classList?.contains('text')) return;
    const id = e.target.closest('.block')?.dataset.id;
    if (id !== editingId) return;
    editingId = null;
    flush();
    complete.close();
    const b = find(id);
    if (b) e.target.innerHTML = renderInline(b.text);
    // If focus moved to another line, its focusin already claimed it.
    setTimeout(() => { if (!editingId) send({ t: 'focus', blockId: null }); });
  });

  docEl.addEventListener('change', (e) => {
    if (!e.target.matches('.marker input')) return;
    const b = find(e.target.closest('.block').dataset.id);
    const lock = lockOf(b.id);
    if (lock) {
      e.target.checked = b.done;
      hooks.toast(`${userName(lock.userId)} is typing in that line`);
      return;
    }
    b.done = e.target.checked;
    repaint(b);
    queue(b, { done: b.done });
    flush();
    hooks.changed();
  });

  docEl.addEventListener('complete:caret', (e) => setCaret(e.target, e.detail));

  docEl.addEventListener('input', (e) => {
    const t = e.target;
    const b = t.classList.contains('text') && find(editingId);
    if (!b) return;
    if (!t.textContent) t.innerHTML = '';
    b.text = t.textContent.replace(/ /g, ' ');

    if (b.type === 'text' || b.type === 'bullet') {
      const p = linePrefix(b.text);
      if (p && p.type !== b.type) {
        Object.assign(b, { done: false }, p);
        repaint(b, 0);
        queue(b, { type: b.type, text: b.text, done: b.done });
        hooks.changed();
        return;
      }
    }
    queue(b, { text: b.text });
    complete.update(t, b.text, getCaret(t));
    if (b.type === 'task') hooks.changed();
  });

  docEl.addEventListener('keydown', (e) => {
    const t = e.target;
    if (!t.classList.contains('text') || e.isComposing) return;
    if (complete.key(e)) return;
    const i = indexOf(editingId);
    const b = blocks()[i];
    if (!b) return;
    const caret = getCaret(t);

    if (e.key === 'Enter') {
      e.preventDefault();
      if (e.metaKey || e.ctrlKey) {
        if (b.type !== 'task') return;
        b.done = !b.done;
        repaint(b, caret);
        queue(b, { done: b.done });
        flush();
        hooks.changed();
        return;
      }
      // Enter on an empty list item steps out of the list, like a word processor.
      if (b.type !== 'text' && !b.text.trim()) {
        if (b.indent > 0) b.indent--;
        else Object.assign(b, { type: 'text', done: false });
        repaint(b, 0);
        queue(b, { type: b.type, indent: b.indent, done: b.done });
        return;
      }
      const type = b.type === 'heading' ? 'text' : b.type;
      // At the start of a line, push it down rather than moving its text
      // to a new line, so ((references)) to it stay put.
      if (caret === 0 && b.text) {
        insertLocal(i, [{ type, indent: b.indent }], { focus: null });
        return;
      }
      const after = b.text.slice(caret);
      b.text = b.text.slice(0, caret);
      t.textContent = b.text;
      queue(b, { text: b.text });
      insertLocal(i + 1, [{ type, indent: b.indent, text: after }]);
      return;
    }

    if (e.key === 'Backspace' && caret === 0 && !hasSelection()) {
      if (b.type !== 'text') {
        e.preventDefault();
        Object.assign(b, { type: 'text', done: false });
        repaint(b, 0);
        queue(b, { type: 'text', done: false });
        hooks.changed();
        return;
      }
      if (b.indent > 0) {
        e.preventDefault();
        b.indent--;
        repaint(b, 0);
        queue(b, { indent: b.indent });
        return;
      }
      const prev = blocks()[i - 1];
      if (!prev) return;
      e.preventDefault();
      if (lockOf(prev.id)) return hooks.toast(`${userName(lockOf(prev.id).userId)} is typing in the line above`);
      flush();
      const join = prev.text.length;
      if (b.text) {
        prev.text += b.text;
        send({ t: 'update', id: prev.id, patch: { text: prev.text } });
      }
      removeLocal(i);
      editingId = null;
      paint(rowAt(i - 1), prev);
      focusBlock(i - 1, join);
      return;
    }

    if (e.key === 'Delete' && caret === t.textContent.length && !hasSelection()) {
      const next = blocks()[i + 1];
      if (!next) return;
      e.preventDefault();
      if (lockOf(next.id)) return hooks.toast(`${userName(lockOf(next.id).userId)} is typing in the line below`);
      flush();
      b.text += next.text;
      t.textContent = b.text;
      send({ t: 'update', id: b.id, patch: { text: b.text } });
      removeLocal(i + 1);
      setCaret(t, caret);
      return;
    }

    if (e.key === 'Tab') {
      e.preventDefault();
      b.indent = Math.max(0, Math.min(MAX_INDENT, b.indent + (e.shiftKey ? -1 : 1)));
      repaint(b, caret);
      queue(b, { indent: b.indent });
      return;
    }

    if (e.key === 'ArrowUp' && i > 0 && atEdge(t, 'up')) {
      e.preventDefault();
      focusBlock(i - 1, 'end');
    } else if (e.key === 'ArrowDown' && i < blocks().length - 1 && atEdge(t, 'down')) {
      e.preventDefault();
      focusBlock(i + 1, 0);
    } else if (e.key === 'Escape') {
      t.blur();
    }
  });

  // Paste as plain text; several lines (say, from a Google Doc) become several lines here.
  docEl.addEventListener('paste', (e) => {
    const t = e.target.closest?.('.text');
    const i = indexOf(editingId);
    if (!t || i < 0) return;
    e.preventDefault();
    const lines = (e.clipboardData.getData('text/plain') || '').replace(/\r/g, '').split('\n');
    if (lines.at(-1) === '' && lines.length > 1) lines.pop();
    if (lines.length === 1) {
      document.execCommand('insertText', false, lines[0]);
      return;
    }
    const b = blocks()[i];
    const caret = getCaret(t);
    const tail = b.text.slice(caret);
    b.text = b.text.slice(0, caret) + lines[0];
    t.textContent = b.text;
    queue(b, { text: b.text });

    const room = PAGE_LIMIT - blocks().length;
    const items = lines.slice(1, 1 + Math.max(0, room)).map((line) => {
      const clean = line.replace(/^\s*[●◦▪]\s*/, '• ').trim();
      return linePrefix(clean) ?? { type: 'text', text: clean };
    });
    if (items.length < lines.length - 1) hooks.full();
    if (!items.length) return;
    const last = items.at(-1);
    const caretInLast = last.text.length;
    last.text += tail;
    insertLocal(i + 1, items, { caret: caretInLast });
  });
}
