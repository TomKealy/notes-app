import { PAGE_LIMIT, isDay, isoDate, longDate, personTitle, shiftDay, slug, uid } from '/shared/parse.js';
import * as editor from './editor.js';
import { esc, renderInline } from './inline.js';
import { connect, get, on, send } from './net.js';
import { S, initials, setUsers, userColor } from './state.js';

const $ = (id) => document.getElementById(id);
const ME_KEY = 'notes:me';

// ---------- small helpers ----------

function debounce(fn, ms) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

let toastTimer;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3500);
}

function ago(ts) {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return new Date(ts).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

const pageLabel = (title, kind) => (kind === 'daily' || isDay(title) ? longDate(title) : title);
const personOf = (page) => page.kind === 'person' ? S.byHandle.get(page.title.slice(1)) : null;

function avatar(u, extra = '') {
  return `<span class="avatar ${extra}" style="--c:${userColor(u)}" title="${esc(u?.name ?? 'Someone')}">${esc(initials(u?.name))}</span>`;
}

// ---------- identity ----------

function loadMe() {
  try { return JSON.parse(localStorage.getItem(ME_KEY)); } catch { return null; }
}

function saveMe(u) {
  try { localStorage.setItem(ME_KEY, JSON.stringify({ id: u.id, name: u.name, handle: u.handle })); } catch {}
}

function askName() {
  return new Promise((resolve) => {
    const dlg = $('join');
    dlg.addEventListener('cancel', (e) => e.preventDefault());
    $('join-form').onsubmit = (e) => {
      e.preventDefault();
      const name = $('join-name').value.trim();
      if (!name) return;
      dlg.close();
      resolve({ id: uid(12), name, handle: slug(name) });
    };
    dlg.showModal();
  });
}

// ---------- routing ----------

function route() {
  const [title, blockId] = location.hash.slice(2).split('/');
  return { title: title ? decodeURIComponent(title) : isoDate(), blockId };
}

function navigate(title, blockId) {
  const hash = `#/${encodeURIComponent(title)}${blockId ? `/${blockId}` : ''}`;
  if (location.hash === hash) loadRoute();
  else location.hash = hash;
}

let loadSeq = 0;
async function loadRoute() {
  editor.flush();
  const { title, blockId } = route();
  const seq = ++loadSeq;
  try {
    const view = await get('/api/page', { title });
    if (seq !== loadSeq) return;
    S.view = view;
    send({ t: 'open', pageId: view.page.id });
    renderPage();
    if (blockId) editor.jumpTo(blockId);
    else if (!view.blocks.length || view.page.kind === 'daily') window.scrollTo(0, 0);
  } catch (err) {
    toast(err.message);
  }
}

// Re-fetch the open page (after reconnecting, or when the server refused an edit).
async function reloadView() {
  if (!S.view) return;
  editor.flush();
  const id = S.view.page.id;
  try {
    const view = await get('/api/page', { id });
    if (S.view?.page.id !== id) return;
    S.view = view;
    renderPage();
  } catch {
    navigate(isoDate());
  }
}

// Only the backlinks and embedded refs; the lines themselves arrive over the socket.
const refreshBacklinks = debounce(async () => {
  if (!S.view) return;
  const id = S.view.page.id;
  try {
    const view = await get('/api/page', { id });
    if (S.view?.page.id !== id) return;
    S.view.backlinks = view.backlinks;
    S.view.refs = { ...view.refs, ...S.view.refs };
    renderBacklinks();
  } catch {}
}, 300);

const fetchRefs = debounce(async () => {
  if (!S.view) return;
  const id = S.view.page.id;
  const view = await get('/api/page', { id }).catch(() => null);
  if (!view || S.view?.page.id !== id) return;
  const fresh = Object.keys(view.refs).filter((k) => !(k in S.view.refs));
  Object.assign(S.view.refs, view.refs);
  if (fresh.length) {
    editor.repaintRefs(fresh);
    renderBacklinks();
  }
}, 400);

// ---------- page ----------

function renderPage() {
  renderHeader();
  editor.renderBlocks();
  renderBacklinks();
  renderMeter();
  renderAvatars();
  renderSidebar();
  renderPageTasks();
}

function renderHeader() {
  const { page } = S.view;
  const person = personOf(page);
  const title = $('title');
  document.title = `${pageLabel(page.title, page.kind)} · Notes`;
  $('kind').textContent = { daily: 'Daily notes · the whole team', person: 'Person', page: 'Page' }[page.kind];
  title.value = person ? person.name : pageLabel(page.title, page.kind);
  title.readOnly = page.kind !== 'page';
  $('subtitle').textContent = page.kind === 'person'
    ? `${page.title}${person?.id === S.me?.id ? ' · you' : ''}${person ? '' : ' · hasn’t joined yet'}`
    : '';
  $('day-nav').hidden = page.kind !== 'daily';
  $('delete-page').hidden = page.kind !== 'page';
  $('today').textContent = page.kind === 'page' ? '+ Today’s heading' : 'Today';
}

function renderMeter() {
  const n = S.view.blocks.length;
  const pct = Math.min(100, (n / PAGE_LIMIT) * 100);
  const meter = $('meter');
  meter.querySelector('.bar span').style.width = `${pct}%`;
  meter.querySelector('small').textContent = `${n} / ${PAGE_LIMIT} lines`;
  meter.classList.toggle('warn', pct >= 85 && pct < 100);
  meter.classList.toggle('full', pct >= 100);
  $('full').hidden = pct < 100;
}

function showFull() {
  const banner = $('full');
  banner.hidden = false;
  banner.classList.remove('shake');
  void banner.offsetWidth;
  banner.classList.add('shake');
}

// Who else has this page open, top right, like a shared doc.
function renderAvatars() {
  if (!S.view) return;
  const here = new Map();
  for (const o of S.online) {
    if (o.pageId === S.view.page.id && o.userId !== S.me?.id) here.set(o.userId, S.users.get(o.userId));
  }
  $('avatars').innerHTML = [...here.values()].map((u) => avatar(u)).join('');
}

// ---------- backlinks ----------

function renderBacklinks() {
  const { page, backlinks } = S.view;
  const el = $('backlinks');
  const sections = [];
  if (page.kind === 'person') {
    const tasks = backlinks.filter((b) => b.type === 'task');
    sections.push(
      refSection('Open tasks', tasks.filter((b) => !b.done), 'Nothing assigned. Tag them in a task with ' + page.title),
      refSection('Mentions', backlinks.filter((b) => b.type !== 'task')),
      refSection('Done', tasks.filter((b) => b.done), null, true),
    );
  } else {
    const hint = page.kind === 'daily'
      ? 'Meetings held on this day show up here: add “Today’s heading” to any page.'
      : `Nothing links here yet. Type [[${page.title}]] on any page.`;
    sections.push(refSection('Linked references', backlinks, hint));
  }
  el.replaceChildren(...sections.filter(Boolean));
}

function refSection(title, list, emptyText, collapsed = false) {
  if (!list.length && !emptyText) return null;
  const sec = document.createElement('details');
  sec.className = 'refs';
  sec.open = !collapsed;
  let html = `<summary>${esc(title)} <small>${list.length}</small></summary>`;
  if (!list.length) html += `<p class="empty">${esc(emptyText)}</p>`;

  const groups = new Map();
  for (const b of list) {
    if (!groups.has(b.page_title)) groups.set(b.page_title, []);
    groups.get(b.page_title).push(b);
  }
  for (const [pageTitle, items] of groups) {
    html += `<div class="ref-group"><a class="ref-page" data-title="${esc(pageTitle)}">${esc(pageLabel(pageTitle))}</a>`;
    for (const b of items) {
      html += `<div class="ref-line ${b.type}${b.done ? ' done' : ''}" data-id="${b.id}" data-title="${esc(pageTitle)}">`
        + (b.type === 'task' ? `<input type="checkbox" ${b.done ? 'checked' : ''} aria-label="Done">` : '<span class="dot"></span>')
        + `<div class="ref-text">${renderInline(b.text)}</div></div>`;
    }
    html += '</div>';
  }
  sec.innerHTML = html;
  return sec;
}

$('backlinks').addEventListener('click', (e) => {
  const box = e.target.closest('input[type=checkbox]');
  const line = e.target.closest('.ref-line');
  if (box && line) {
    // Tick a task off from your own page without opening the meeting it came from.
    const b = S.view.backlinks.find((x) => x.id === line.dataset.id);
    if (!b) return;
    b.done = box.checked;
    send({ t: 'update', id: b.id, patch: { done: b.done } });
    renderBacklinks();
    return;
  }
  const link = e.target.closest('a.link, a.mention, a.ref-page');
  if (link) return navigate(link.dataset.title);
  const ref = e.target.closest('.ref');
  if (ref && S.view.refs[ref.dataset.ref]) {
    const r = S.view.refs[ref.dataset.ref];
    return navigate(r.page_title, r.id);
  }
  if (line) navigate(line.dataset.title, line.dataset.id);
});

// ---------- sidebar ----------

let pagesCache = [];
const refreshPages = debounce(async () => {
  pagesCache = await get('/api/pages').catch(() => pagesCache);
  renderSidebar();
}, 400);

function renderSidebar() {
  const current = S.view?.page.id;
  const today = isoDate();
  $('nav-today').classList.toggle('active', S.view?.page.title === today);
  $('nav-me').classList.toggle('active', !!S.me && S.view?.page.title === personTitle(S.me.handle));

  const pages = pagesCache.filter((p) => p.kind === 'page' && (p.lines > 0 || p.id === current)).slice(0, 25);
  $('page-list').innerHTML = pages.length
    ? pages.map((p) => `<a class="nav${p.id === current ? ' active' : ''}" data-title="${esc(p.title)}">${esc(p.title)}</a>`).join('')
    : '<p class="empty">No pages yet.</p>';

  const onlineIds = new Set(S.online.map((o) => o.userId));
  const people = [...S.users.values()].sort((a, b) =>
    (onlineIds.has(b.id) - onlineIds.has(a.id)) || a.name.localeCompare(b.name));
  $('people-list').innerHTML = people.map((u) =>
    `<a class="nav person${S.view?.page.title === personTitle(u.handle) ? ' active' : ''}" data-title="${esc(personTitle(u.handle))}">`
    + `${avatar(u, onlineIds.has(u.id) ? 'online' : '')}<span>${esc(u.name)}${u.id === S.me?.id ? ' <small>you</small>' : ''}</span></a>`).join('');
}

$('sidebar').addEventListener('click', (e) => {
  const a = e.target.closest('a[data-title]');
  if (a) navigate(a.dataset.title);
});
$('nav-today').onclick = () => navigate(isoDate());
$('nav-me').onclick = () => S.me && navigate(personTitle(S.me.handle));
$('new-page').onclick = () => {
  const title = prompt('Name the new page (a project, a meeting series, anything):');
  if (title?.trim()) navigate(title.trim());
};

// Page search: Enter opens the top hit, or creates the page.
const searchEl = $('search');
const resultsEl = $('search-results');
const runSearch = debounce(async () => {
  const q = searchEl.value.trim();
  if (!q) { resultsEl.hidden = true; return; }
  const hits = await get('/api/search', { q, kind: 'page' }).catch(() => []);
  const exact = hits.some((h) => h.title.toLowerCase() === q.toLowerCase());
  resultsEl.innerHTML = hits.map((h) => `<a data-title="${esc(h.title)}">${esc(pageLabel(h.title, h.kind))}</a>`).join('')
    + (exact ? '' : `<a data-title="${esc(q)}"><small>New page</small> ${esc(q)}</a>`);
  resultsEl.hidden = false;
}, 120);
searchEl.addEventListener('input', runSearch);
searchEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    const first = resultsEl.querySelector('a');
    navigate(first ? first.dataset.title : searchEl.value.trim());
    searchEl.value = '';
    resultsEl.hidden = true;
    searchEl.blur();
  } else if (e.key === 'Escape') {
    searchEl.value = '';
    resultsEl.hidden = true;
    searchEl.blur();
  }
});
searchEl.addEventListener('blur', () => setTimeout(() => { resultsEl.hidden = true; }, 150));
resultsEl.addEventListener('mousedown', (e) => {
  const a = e.target.closest('a');
  if (!a) return;
  e.preventDefault();
  navigate(a.dataset.title);
  searchEl.value = '';
  resultsEl.hidden = true;
});

// ---------- right-hand panel ----------

// Open tasks on this page, grouped by who they're assigned to.
function renderPageTasks() {
  if (!S.view) return;
  const groups = new Map();
  for (const b of S.view.blocks) {
    if (b.type !== 'task' || b.done || !b.text.trim()) continue;
    const names = [...new Set((b.text.match(/@[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*/gu) || []).map((n) => n.slice(1).toLowerCase()))];
    for (const key of names.length ? names : ['']) {
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(b);
    }
  }
  const keys = [...groups.keys()].sort((a, b) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)));
  $('page-tasks').innerHTML = keys.length ? keys.map((key) => {
    const u = S.byHandle.get(key);
    const head = key
      ? `<a class="who" data-title="@${esc(key)}" style="color:${userColor(u ?? { color: 0 }, 42)}">${esc(u?.name ?? '@' + key)}</a>`
      : '<span class="who">Unassigned</span>';
    const items = groups.get(key).map((b) =>
      `<a class="task-link" data-id="${b.id}">${esc(b.text.replace(/@\S+/g, '').replace(/\s+/g, ' ').trim() || b.text)}</a>`).join('');
    return `<section class="group"><h3>${head}<small>${groups.get(key).length}</small></h3>${items}</section>`;
  }).join('') : '<p class="empty">No open tasks on this page.</p>';
}

$('page-tasks').addEventListener('click', (e) => {
  const who = e.target.closest('a.who');
  if (who) return navigate(who.dataset.title);
  const t = e.target.closest('a.task-link');
  if (t) editor.jumpTo(t.dataset.id);
});

let activity = [];
const refreshActivity = debounce(async () => {
  activity = await get('/api/activity').catch(() => activity);
  renderActivity();
}, 600);

// Recent edits across the team, folded into "who touched which page".
function renderActivity() {
  const entries = [];
  for (const a of activity) {
    const last = entries.at(-1);
    if (last && last.user_id === a.user_id && last.page_id === a.page_id) {
      last.count++;
      continue;
    }
    entries.push({ ...a, count: 1 });
  }
  $('activity').innerHTML = entries.slice(0, 15).map((a) => {
    const u = S.users.get(a.user_id) ?? { name: a.user_name ?? 'Someone', color: a.color };
    return `<a class="act" data-title="${esc(a.page_title)}" data-id="${a.id}">${avatar(u)}<span>`
      + `<b>${esc(u.name)}</b> ${a.type === 'task' && a.done ? 'ticked off' : 'wrote'} in <b>${esc(pageLabel(a.page_title))}</b>`
      + `<small>${esc(a.text.slice(0, 70))}</small><small class="when">${ago(a.updated_at)}${a.count > 1 ? ` · ${a.count} lines` : ''}</small></span></a>`;
  }).join('') || '<p class="empty">Quiet so far.</p>';
}

$('activity').addEventListener('click', (e) => {
  const a = e.target.closest('a.act');
  if (a) navigate(a.dataset.title, a.dataset.id);
});

// ---------- toolbar ----------

document.querySelector('.toolbar').addEventListener('mousedown', (e) => {
  if (e.target.closest('button')) e.preventDefault();
});

$('today').onclick = () => {
  if (S.view?.page.kind === 'page') editor.insertDayHeading(isoDate());
  else navigate(isoDate());
};
$('make-task').onclick = () => editor.setType('task');
$('make-bullet').onclick = () => editor.setType('bullet');
$('make-heading').onclick = () => editor.setType('heading');
$('present').onclick = () => document.body.classList.toggle('present');
$('share').onclick = async () => {
  try {
    await navigator.clipboard.writeText(location.href);
    toast('Link copied. Anyone on the team can open it.');
  } catch {
    toast(location.href);
  }
};
$('delete-page').onclick = () => {
  const { page } = S.view;
  if (confirm(`Delete “${page.title}” for everyone? Links to it will show an empty page.`)) {
    send({ t: 'deletePage', pageId: page.id });
  }
};
$('prev-day').onclick = () => navigate(shiftDay(S.view.page.title, -1));
$('next-day').onclick = () => navigate(shiftDay(S.view.page.title, 1));
$('full-new').onclick = () => $('new-page').click();

const titleEl = $('title');
function commitTitle() {
  const { page } = S.view;
  const next = titleEl.value.trim();
  if (page.kind !== 'page' || !next || next === page.title) {
    titleEl.value = pageLabel(page.title, page.kind);
    return;
  }
  send({ t: 'rename', pageId: page.id, title: next });
}
titleEl.addEventListener('change', commitTitle);
titleEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    titleEl.blur();
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    editor.focusBlock(0);
  }
});

// ---------- server messages ----------

const afterChange = debounce(() => {
  renderMeter();
  renderPageTasks();
}, 150);

on((m) => {
  switch (m.t) {
    case 'open':
      $('offline').hidden = true;
      if (S.view) send({ t: 'open', pageId: S.view.page.id });
      refreshPages();
      refreshActivity();
      reloadView();
      break;
    case 'closed':
      $('offline').hidden = false;
      break;
    case 'welcome':
      S.cid = m.cid;
      S.me = m.user;
      saveMe(m.user);
      renderSidebar();
      break;
    case 'users':
      setUsers(m.users);
      renderSidebar();
      renderActivity();
      if (S.view?.page.kind === 'person') renderHeader();
      break;
    case 'presence':
      S.online = m.online;
      if (S.view) editor.paintLocks();
      renderAvatars();
      renderSidebar();
      break;
    case 'blocks': {
      if (!S.view) break;
      const refsChanged = editor.applyBlocks(m);
      if (m.linked.includes(S.view.page.id)) refreshBacklinks();
      else if (refsChanged) renderBacklinks();
      afterChange();
      refreshActivity();
      refreshPages();
      break;
    }
    case 'page':
      if (S.view?.page.id === m.page.id) {
        S.view.page = m.page;
        history.replaceState(null, '', `#/${encodeURIComponent(m.page.title)}`);
        renderHeader();
      }
      refreshPages();
      break;
    case 'pageDeleted':
      if (S.view?.page.id === m.pageId) {
        toast('That page was deleted.');
        navigate(isoDate());
      }
      refreshPages();
      break;
    case 'error':
      toast(m.message);
      reloadView();
      break;
  }
});

// ---------- start ----------

editor.mountEditor($('doc'), {
  navigate,
  toast,
  full: showFull,
  changed: afterChange,
  needRefs: fetchRefs,
});

window.addEventListener('hashchange', loadRoute);
$('page').addEventListener('mousedown', (e) => {
  // Clicking the blank paper below the last line puts you at the end.
  if (e.target === $('page') || e.target === $('doc')) {
    e.preventDefault();
    editor.focusBlock(S.view.blocks.length - 1);
  }
});

(async () => {
  const me = loadMe() ?? await askName();
  saveMe(me);
  S.me = me;
  get('/api/users').then((users) => { setUsers(users); renderSidebar(); }).catch(() => {});
  connect({ t: 'hello', user: me });
  loadRoute();
  setInterval(renderActivity, 60_000);
})();
