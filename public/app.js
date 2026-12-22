import { PAGE_LIMIT, isDay, isoDate, longDate, personTitle, shiftDay } from '/shared/parse.js';
import * as editor from './editor.js';
import { esc, renderInline } from './inline.js';
import { connect, disconnect, get, on, post, reconnect, send } from './net.js';
import { S, initials, resetWorkspaceState, setUsers, userColor } from './state.js';

const $ = (id) => document.getElementById(id);
const THEME_KEY = 'notes:theme';
const PANEL_KEY = 'notes:panel';

// ---------- theme & layout prefs ----------

function applyTheme(theme) {
  if (theme === 'light' || theme === 'dark') {
    document.documentElement.dataset.theme = theme;
  } else {
    delete document.documentElement.dataset.theme;
  }
}

function initPrefs() {
  try {
    applyTheme(localStorage.getItem(THEME_KEY));
    if (localStorage.getItem(PANEL_KEY) === 'open') {
      document.body.classList.add('panel-open');
      $('panel-toggle').classList.add('active');
    }
  } catch {}
}

$('theme-toggle').onclick = () => {
  const darkNow = document.documentElement.dataset.theme === 'dark'
    || (!document.documentElement.dataset.theme && matchMedia('(prefers-color-scheme: dark)').matches);
  const next = darkNow ? 'light' : 'dark';
  applyTheme(next);
  try { localStorage.setItem(THEME_KEY, next); } catch {}
};

function setPanelOpen(open) {
  document.body.classList.toggle('panel-open', open);
  $('panel-toggle').classList.toggle('active', open);
  try { localStorage.setItem(PANEL_KEY, open ? 'open' : 'closed'); } catch {}
}

$('panel-toggle').onclick = () => setPanelOpen(!document.body.classList.contains('panel-open'));
$('panel-close').onclick = () => setPanelOpen(false);
$('meta-tasks').onclick = () => setPanelOpen(true);

// Sidebar toggle (collapses on desktop, slides over on mobile)
function setSidebarOpen(open) {
  document.body.classList.toggle('sidebar-open', open);
  $('sidebar-backdrop').hidden = !open;
}
$('menu-toggle').onclick = () => {
  if (window.innerWidth <= 900) {
    setSidebarOpen(!document.body.classList.contains('sidebar-open'));
  } else {
    document.body.classList.toggle('sidebar-collapsed');
  }
};
$('sidebar-backdrop').onclick = () => setSidebarOpen(false);

// ---------- helpers ----------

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
const personOf = (page) => (page.kind === 'person' ? S.byHandle.get(page.title.slice(1)) : null);

function avatar(u, extra = '') {
  return `<span class="avatar ${extra}" style="--c:${userColor(u)}" title="${esc(u?.name ?? 'Someone')}">${esc(initials(u?.name))}</span>`;
}

async function copyText(text, successMsg) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = Object.assign(document.createElement('textarea'), { value: text });
      document.body.append(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast(successMsg);
  } catch {
    toast(text);
  }
}

// Generic close buttons on modals
document.addEventListener('click', (e) => {
  const closeBtn = e.target.closest('[data-close]');
  if (closeBtn) closeBtn.closest('dialog')?.close();
});

function confirmModal({ title, body, okLabel = 'Delete' }) {
  return new Promise((resolve) => {
    const dlg = $('modal-confirm');
    $('confirm-title').textContent = title;
    $('confirm-body').textContent = body;
    $('confirm-ok').textContent = okLabel;
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      dlg.close();
      resolve(val);
    };
    $('confirm-ok').onclick = () => done(true);
    dlg.onclose = () => done(false);
    dlg.showModal();
  });
}

// ---------- invite URL parsing ----------

function parseInviteToken() {
  const m = location.pathname.match(/^\/invite\/([^/]+)\/?$/);
  return m ? decodeURIComponent(m[1]) : null;
}

function clearInvitePath() {
  if (location.pathname.startsWith('/invite/')) {
    history.replaceState(null, '', '/' + (location.hash || ''));
  }
}

// ---------- auth screen ----------

let authMode = 'login';
let pendingInviteToken = null;
let pendingInviteInfo = null;

function setAuthMode(mode) {
  authMode = mode;
  const reg = mode === 'register';
  $('tab-login').classList.toggle('active', !reg);
  $('tab-login').setAttribute('aria-selected', String(!reg));
  $('tab-register').classList.toggle('active', reg);
  $('tab-register').setAttribute('aria-selected', String(reg));

  $('field-name').hidden = !reg;
  $('auth-name').required = reg;
  $('pw-strength').hidden = !reg;
  $('auth-password').autocomplete = reg ? 'new-password' : 'current-password';

  const needTeam = reg && !pendingInviteToken;
  $('field-team').hidden = !needTeam;
  $('auth-team').required = needTeam;

  $('auth-error').hidden = true;
  if (reg) {
    updatePasswordStrength($('auth-password').value);
    $('auth-submit').textContent = pendingInviteInfo
      ? `Create account & join ${pendingInviteInfo.teamName}`
      : 'Create account & workspace';
  } else {
    $('auth-submit').textContent = pendingInviteInfo
      ? `Sign in & join ${pendingInviteInfo.teamName}`
      : 'Sign in';
  }
}

function updatePasswordStrength(pw) {
  const wrap = $('pw-strength');
  const fill = $('pw-strength-fill');
  const label = $('pw-strength-label');
  wrap.classList.remove('fair', 'strong');
  if (!pw) {
    fill.style.width = '0%';
    label.textContent = 'Use 12+ chars, or 8+ with letters & numbers';
    return;
  }
  const hasLetter = /[a-zA-Z]/.test(pw);
  const hasNumOrSym = /[^a-zA-Z]/.test(pw);
  if (pw.length >= 12 || (pw.length >= 10 && hasLetter && hasNumOrSym)) {
    wrap.classList.add('strong');
    fill.style.width = '100%';
    label.textContent = 'Strong password';
  } else if (pw.length >= 8 && hasLetter && hasNumOrSym) {
    wrap.classList.add('fair');
    fill.style.width = '66%';
    label.textContent = 'Good — 12+ chars makes it even stronger';
  } else {
    fill.style.width = '30%';
    label.textContent = 'Too weak — add more characters or a number/symbol';
  }
}

$('auth-password').addEventListener('input', (e) => {
  if (authMode === 'register') updatePasswordStrength(e.target.value);
});

function focusAuth(mode) {
  setAuthMode(mode);
  $('auth-card-anchor').scrollIntoView({ behavior: 'smooth', block: 'center' });
  setTimeout(() => (mode === 'register' ? $('auth-name') : $('auth-email')).focus(), 200);
}
$('nav-signin-btn').onclick = () => focusAuth('login');
$('nav-signup-btn').onclick = () => focusAuth('register');
$('footer-signup-btn').onclick = () => focusAuth('register');

$('tab-login').onclick = () => setAuthMode('login');
$('tab-register').onclick = () => setAuthMode('register');

$('pw-toggle').onclick = () => {
  const input = $('auth-password');
  const showing = input.type === 'text';
  input.type = showing ? 'password' : 'text';
  $('pw-toggle').setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
};

function showAuthError(msg) {
  const el = $('auth-error');
  el.textContent = msg;
  el.hidden = false;
}

function showAuthScreen({ inviteToken = null, inviteInfo = null } = {}) {
  disconnect();
  editor.resetEditor();
  resetWorkspaceState();
  S.me = null;
  S.teams = [];
  S.activeTeam = null;
  pagesCache = [];
  pagesLoaded = false;
  activity = [];

  pendingInviteToken = inviteToken;
  pendingInviteInfo = inviteInfo;

  if (inviteInfo) {
    $('invite-summary').innerHTML = `<b>${esc(inviteInfo.inviterName)}</b> invited you to join <b>${esc(inviteInfo.teamName)}</b>.`;
    $('invite-banner').hidden = false;
    setAuthMode('register');
  } else {
    $('invite-banner').hidden = true;
    setAuthMode('login');
  }

  $('app-shell').hidden = true;
  $('auth-screen').hidden = false;
  if (!inviteToken && location.hash) history.replaceState(null, '', '/');
  window.scrollTo(0, 0);
  document.title = 'Leafnotes — Team notes, dates, and tasks';
}

$('auth-form').onsubmit = async (e) => {
  e.preventDefault();
  $('auth-error').hidden = true;
  const submitBtn = $('auth-submit');
  submitBtn.disabled = true;

  const email = $('auth-email').value.trim();
  const password = $('auth-password').value;
  const name = $('auth-name').value.trim();
  const teamName = $('auth-team').value.trim();

  try {
    const endpoint = authMode === 'register' ? '/api/auth/register' : '/api/auth/login';
    const payload = authMode === 'register'
      ? { name, email, password, teamName: pendingInviteToken ? undefined : teamName, inviteToken: pendingInviteToken || undefined }
      : { email, password, inviteToken: pendingInviteToken || undefined };

    const data = await post(endpoint, payload);
    $('auth-password').value = '';
    const joinedViaInvite = !!pendingInviteToken;
    clearInvitePath();
    pendingInviteToken = null;
    pendingInviteInfo = null;
    enterWorkspace(data, { firstTime: !!data.isNewUser, startOnGuide: !!data.isNewUser && !joinedViaInvite });
  } catch (err) {
    showAuthError(err.message);
  } finally {
    submitBtn.disabled = false;
  }
};

// ---------- entering & switching workspaces ----------

function applySessionData(data) {
  S.me = data.user;
  S.teams = data.teams || [];
  S.activeTeam = data.activeTeam || null;
}

function renderTeamChrome() {
  const team = S.activeTeam;
  $('team-name').textContent = team?.name ?? 'Workspace';
  $('team-badge').textContent = (team?.name?.[0] ?? 'L').toUpperCase();
  const count = team?.member_count ?? S.users.size;
  $('team-sub').textContent = `${count} ${count === 1 ? 'member' : 'members'}`;

  $('team-list').innerHTML = S.teams.map((t) =>
    `<button type="button" class="menu-item" data-switch-team="${esc(t.id)}">`
    + `<span>${esc(t.name)}</span>`
    + `${t.id === team?.id ? '<span class="team-check">✓</span>' : ''}`
    + `</button>`
  ).join('');

  if (S.me) {
    $('me-avatar').innerHTML = avatar(S.me);
    $('me-name').textContent = S.me.name;
    $('me-handle').textContent = S.me.handle ? `@${S.me.handle}` : S.me.email;
  }
}

function enterWorkspace(sessionData, { firstTime = false, startOnGuide = false } = {}) {
  applySessionData(sessionData);
  $('auth-screen').hidden = true;
  $('app-shell').hidden = false;
  renderTeamChrome();
  connect();
  refreshUsers();
  refreshPages();
  refreshActivity();
  if (startOnGuide) {
    location.hash = `#/${encodeURIComponent('Getting Started')}`;
  }
  loadRoute();
  if (firstTime) {
    openOnboardingModal(0);
  }
}

async function switchTeam(teamId) {
  closeTeamMenu();
  if (teamId === S.activeTeam?.id) return;
  try {
    editor.flush();
    editor.resetEditor();
    resetWorkspaceState();
    pagesCache = [];
    activity = [];
    const data = await post('/api/teams/switch', { teamId });
    applySessionData(data);
    renderTeamChrome();
    reconnect();
    history.replaceState(null, '', `#/${encodeURIComponent(isoDate())}`);
    refreshUsers();
    refreshPages();
    refreshActivity();
    await loadRoute();
    toast(`Switched to ${S.activeTeam.name}`);
  } catch (err) {
    toast(err.message);
  }
}

// Team switcher popover
function closeTeamMenu() {
  $('team-menu').hidden = true;
  $('team-trigger').setAttribute('aria-expanded', 'false');
}

$('team-trigger').onclick = (e) => {
  e.stopPropagation();
  const next = $('team-menu').hidden;
  $('team-menu').hidden = !next;
  $('team-trigger').setAttribute('aria-expanded', String(next));
};

document.addEventListener('click', (e) => {
  if (!$('team-menu').hidden && !e.target.closest('.team-switcher')) {
    closeTeamMenu();
  }
});

$('team-list').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-switch-team]');
  if (btn) switchTeam(btn.dataset.switchTeam);
});

// ---------- routing ----------

function route() {
  const [title, blockId] = location.hash.slice(2).split('/');
  return { title: title ? decodeURIComponent(title) : isoDate(), blockId };
}

function navigate(title, blockId) {
  setSidebarOpen(false);
  const hash = `#/${encodeURIComponent(title)}${blockId ? `/${blockId}` : ''}`;
  if (location.hash === hash) loadRoute();
  else location.hash = hash;
}

let loadSeq = 0;
async function loadRoute() {
  if (!S.me || !S.activeTeam) return;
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
    if (err.status === 401) return showAuthScreen();
    toast(err.message);
  }
}

async function reloadView() {
  if (!S.view || !S.me) return;
  editor.flush();
  const id = S.view.page.id;
  try {
    const view = await get('/api/page', { id });
    if (S.view?.page.id !== id) return;
    S.view = view;
    renderPage();
  } catch (err) {
    if (err.status === 401) return showAuthScreen();
    navigate(isoDate());
  }
}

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

async function refreshUsers() {
  try {
    const users = await get('/api/users');
    setUsers(users);
    renderSidebar();
    renderTeamChrome();
  } catch {}
}

// ---------- page rendering ----------

function renderPage() {
  renderHeader();
  editor.renderBlocks();
  renderBacklinks();
  renderMeter();
  renderAvatars();
  renderSidebar();
  renderPageTasks();
}

const PAGE_ICONS = {
  daily: `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>`,
  page: `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/><path d="M8 13h8M8 17h5"/></svg>`,
};

function renderHeader() {
  const { page } = S.view;
  const person = personOf(page);
  const title = $('title');
  const displayTitle = person ? person.name : pageLabel(page.title, page.kind);
  const teamSuffix = S.activeTeam ? ` · ${S.activeTeam.name}` : ' · Leafnotes';
  document.title = `${displayTitle}${teamSuffix}`;
  $('kind').textContent = { daily: 'Daily note', person: 'Team member', page: 'Team page' }[page.kind];
  $('crumb').innerHTML = `${esc(S.activeTeam?.name ?? 'Workspace')}<span>/</span><strong>${esc(displayTitle)}</strong>`;
  $('page-cover').className = `page-cover kind-${page.kind}`;
  $('page-icon').innerHTML = page.kind === 'person'
    ? avatar(person ?? { name: page.title.slice(1) })
    : (PAGE_ICONS[page.kind] || PAGE_ICONS.page);
  title.value = displayTitle;
  title.readOnly = page.kind !== 'page';
  $('subtitle').textContent = page.kind === 'person'
    ? `${page.title}${person?.id === S.me?.id ? ' · you' : ''}${person ? '' : ' · not a member yet'}`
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
  meter.querySelector('small').textContent = `${n} / ${PAGE_LIMIT}`;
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

function renderAvatars() {
  if (!S.view) return;
  const here = new Map();
  for (const o of S.online) {
    if (o.pageId === S.view.page.id && o.userId !== S.me?.id) {
      const u = S.users.get(o.userId);
      if (u) here.set(o.userId, u);
    }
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
      refSection('Open tasks', tasks.filter((b) => !b.done), `Nothing assigned yet. Tag ${page.title} in any task.`),
      refSection('Mentions', backlinks.filter((b) => b.type !== 'task')),
      refSection('Completed', tasks.filter((b) => b.done), null, true),
    );
  } else {
    const hint = page.kind === 'daily'
      ? 'Meetings held on this day appear here when you add “Today’s heading” to a page.'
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
let pagesLoaded = false;
const refreshPages = debounce(async () => {
  if (!S.me) return;
  pagesCache = await get('/api/pages').catch(() => pagesCache);
  pagesLoaded = true;
  renderSidebar();
}, 300);

function renderSidebar() {
  const current = S.view?.page.id;
  const today = isoDate();
  $('nav-today').classList.toggle('active', S.view?.page.title === today);
  $('nav-me').classList.toggle('active', !!S.me?.handle && S.view?.page.title === personTitle(S.me.handle));

  const pages = pagesCache.filter((p) => p.kind === 'page' && (p.lines > 0 || p.id === current)).slice(0, 30);
  const docSvg = `<svg class="page-ico" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/></svg>`;
  $('page-list').innerHTML = pages.length
    ? pages.map((p) =>
      `<a class="nav${p.id === current ? ' active' : ''}" data-title="${esc(p.title)}">`
      + `${docSvg}<span>${esc(p.title)}</span>`
      + (p.lines ? `<span class="page-lines">${p.lines}</span>` : '')
      + `</a>`).join('')
    : (pagesLoaded ? '<p class="empty" style="padding:0 9px">No pages yet.</p>' : '');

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
$('nav-me').onclick = () => S.me?.handle && navigate(personTitle(S.me.handle));

// New page modal
function openNewPageModal() {
  const dlg = $('modal-new-page');
  $('new-page-title').value = '';
  dlg.showModal();
  $('new-page-title').focus();
}
$('new-page').onclick = openNewPageModal;
$('full-new').onclick = openNewPageModal;

$('form-new-page').onsubmit = (e) => {
  e.preventDefault();
  const title = $('new-page-title').value.trim();
  if (!title) return;
  $('modal-new-page').close();
  navigate(title);
};

// Search + Cmd/Ctrl+K shortcut
const searchEl = $('search');
const resultsEl = $('search-results');
const runSearch = debounce(async () => {
  const q = searchEl.value.trim();
  if (!q) { resultsEl.hidden = true; return; }
  const hits = await get('/api/search', { q, kind: 'page' }).catch(() => []);
  const exact = hits.some((h) => h.title.toLowerCase() === q.toLowerCase());
  resultsEl.innerHTML = hits.map((h) => `<a data-title="${esc(h.title)}">${esc(pageLabel(h.title, h.kind))}</a>`).join('')
    + (exact ? '' : `<a data-title="${esc(q)}"><small>Create page</small> <b>${esc(q)}</b></a>`);
  resultsEl.hidden = false;
}, 120);

searchEl.addEventListener('input', runSearch);
searchEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    const first = resultsEl.querySelector('a');
    const target = first ? first.dataset.title : searchEl.value.trim();
    if (target) navigate(target);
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

document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && S.me) {
    e.preventDefault();
    searchEl.focus();
    searchEl.select();
  }
});

// ---------- modals: new team, invites, account ----------

$('menu-new-team').onclick = () => {
  closeTeamMenu();
  $('new-team-error').hidden = true;
  $('new-team-name').value = '';
  $('modal-new-team').showModal();
  $('new-team-name').focus();
};

$('form-new-team').onsubmit = async (e) => {
  e.preventDefault();
  const name = $('new-team-name').value.trim();
  if (!name) return;
  $('new-team-error').hidden = true;
  try {
    editor.flush();
    editor.resetEditor();
    resetWorkspaceState();
    const data = await post('/api/teams', { name });
    $('modal-new-team').close();
    applySessionData(data);
    renderTeamChrome();
    reconnect();
    history.replaceState(null, '', `#/${encodeURIComponent(isoDate())}`);
    refreshUsers();
    refreshPages();
    refreshActivity();
    await loadRoute();
    toast(`Created team “${S.activeTeam.name}”`);
  } catch (err) {
    $('new-team-error').textContent = err.message;
    $('new-team-error').hidden = false;
  }
};

// Invites modal
async function openInviteModal() {
  closeTeamMenu();
  $('invite-team-name').textContent = S.activeTeam?.name ?? 'your team';
  $('invite-created-box').hidden = true;
  $('modal-invite').showModal();
  await loadInvitesList();
}

async function loadInvitesList() {
  const listEl = $('invite-list');
  try {
    const { invites } = await get('/api/teams/invites');
    listEl.innerHTML = invites.length
      ? invites.map((inv) => {
        const exp = new Date(inv.expires_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
        return `<div class="invite-row">`
          + `<div class="invite-row-meta">`
          + `<code>/invite/${esc(inv.token_preview)}…</code>`
          + `<small>Used ${inv.uses}${inv.max_uses ? `/${inv.max_uses}` : ''} · expires ${esc(exp)}</small>`
          + `</div>`
          + `<button type="button" class="ghost danger" data-revoke-invite="${esc(inv.id)}">Revoke</button>`
          + `</div>`;
      }).join('')
      : '<p class="empty">No active invite links yet.</p>';
  } catch {
    listEl.innerHTML = '<p class="empty">Could not load invites.</p>';
  }
}

$('menu-invite').onclick = openInviteModal;
$('sidebar-invite').onclick = openInviteModal;

$('btn-create-invite').onclick = async () => {
  const btn = $('btn-create-invite');
  btn.disabled = true;
  try {
    const { url } = await post('/api/teams/invites', {});
    $('invite-url-out').value = url;
    $('invite-created-box').hidden = false;
    $('invite-url-out').select();
    await loadInvitesList();
    copyText(url, 'Invite link generated and copied!');
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
  }
};

$('btn-copy-invite').onclick = () => {
  copyText($('invite-url-out').value, 'Invite link copied to clipboard.');
};

$('invite-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-revoke-invite]');
  if (!btn) return;
  try {
    await post('/api/teams/invites/revoke', { id: btn.dataset.revokeInvite });
    await loadInvitesList();
    toast('Invite link revoked.');
  } catch (err) {
    toast(err.message);
  }
});

// Account & Security modal (with live active sessions)
async function loadSessionsList() {
  const el = $('session-list');
  try {
    const { sessions } = await get('/api/auth/sessions');
    el.innerHTML = sessions.map((s) =>
      `<div class="session-row">`
      + `<div class="session-row-meta">`
      + `<strong>${esc(s.device)}</strong>`
      + `<small>${s.ip ? `${esc(s.ip)} · ` : ''}Active ${ago(s.lastSeenAt)}</small>`
      + `</div>`
      + (s.current
        ? '<span class="session-current">Current</span>'
        : `<button type="button" class="ghost danger" data-revoke-session="${esc(s.id)}">Revoke</button>`)
      + `</div>`
    ).join('') || '<p class="empty">No active sessions.</p>';
  } catch {
    el.innerHTML = '<p class="empty">Could not load active sessions.</p>';
  }
}

$('session-list').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-revoke-session]');
  if (!btn) return;
  try {
    await post('/api/auth/sessions/revoke', { id: btn.dataset.revokeSession });
    await loadSessionsList();
    toast('Session revoked.');
  } catch (err) {
    toast(err.message);
  }
});

$('account-btn').onclick = () => {
  if (!S.me) return;
  $('account-msg').hidden = true;
  $('account-error').hidden = true;
  $('profile-email').value = S.me.email || '';
  $('profile-name').value = S.me.name || '';
  $('pw-current').value = '';
  $('pw-new').value = '';
  $('modal-account').showModal();
  loadSessionsList();
};

// Interactive onboarding / quick guide modal
function setOnboardingStep(step) {
  document.querySelectorAll('[data-ob-step]').forEach((el) => {
    el.hidden = Number(el.dataset.obStep) !== step;
  });
  document.querySelectorAll('[data-ob-dot]').forEach((el) => {
    el.classList.toggle('active', Number(el.dataset.obDot) === step);
  });
}

function openOnboardingModal(step = 0) {
  $('ob-invite-out').hidden = true;
  setOnboardingStep(step);
  $('modal-onboarding').showModal();
}

$('guide-btn').onclick = () => openOnboardingModal(0);
$('ob-next-1').onclick = () => setOnboardingStep(1);
$('ob-back-1').onclick = () => setOnboardingStep(0);
$('ob-next-2').onclick = () => setOnboardingStep(2);
$('ob-back-2').onclick = () => setOnboardingStep(1);

$('ob-create-invite').onclick = async () => {
  const btn = $('ob-create-invite');
  btn.disabled = true;
  try {
    const { url } = await post('/api/teams/invites', {});
    $('ob-invite-url').value = url;
    $('ob-invite-out').hidden = false;
    $('ob-invite-url').select();
    copyText(url, 'Invite link copied!');
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
  }
};
$('ob-copy-invite').onclick = () => copyText($('ob-invite-url').value, 'Invite link copied!');

$('ob-start-guide').onclick = () => {
  $('modal-onboarding').close();
  navigate('Getting Started');
};
$('ob-start-today').onclick = () => {
  $('modal-onboarding').close();
  navigate(isoDate());
};

function showAccountFeedback(type, msg) {
  $('account-msg').hidden = type !== 'ok';
  $('account-error').hidden = type !== 'err';
  if (type === 'ok') $('account-msg').textContent = msg;
  else $('account-error').textContent = msg;
}

$('form-profile').onsubmit = async (e) => {
  e.preventDefault();
  try {
    const data = await post('/api/auth/profile', { name: $('profile-name').value.trim() });
    applySessionData(data);
    renderTeamChrome();
    refreshUsers();
    showAccountFeedback('ok', 'Display name updated.');
  } catch (err) {
    showAccountFeedback('err', err.message);
  }
};

$('form-password').onsubmit = async (e) => {
  e.preventDefault();
  try {
    await post('/api/auth/password', {
      currentPassword: $('pw-current').value,
      newPassword: $('pw-new').value,
    });
    $('pw-current').value = '';
    $('pw-new').value = '';
    showAccountFeedback('ok', 'Password updated. Other devices have been signed out.');
  } catch (err) {
    showAccountFeedback('err', err.message);
  }
};

$('btn-logout').onclick = async () => {
  $('modal-account').close();
  await post('/api/auth/logout', {}).catch(() => {});
  showAuthScreen();
  toast('Signed out.');
};

$('btn-logout-all').onclick = async () => {
  $('modal-account').close();
  await post('/api/auth/logout-all', {}).catch(() => {});
  showAuthScreen();
  toast('Signed out of all devices.');
};

// ---------- right-hand panel ----------

function plainSummary(text) {
  return String(text ?? '')
    .replace(/\[\[([^\[\]\n]+)\]\]/g, (_, inner) => {
      const t = inner.trim();
      return isDay(t) ? longDate(t) : t;
    })
    .replace(/\(\([a-z0-9]{6,16}\)\)/g, 'embedded note')
    .replace(/\s+/g, ' ')
    .trim();
}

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
  const openCount = S.view.blocks.filter((b) => b.type === 'task' && !b.done && b.text.trim()).length;
  const badge = $('panel-badge');
  badge.textContent = openCount > 9 ? '9+' : String(openCount);
  badge.hidden = openCount === 0;
  const metaTasks = $('meta-tasks');
  metaTasks.textContent = `${openCount} open ${openCount === 1 ? 'task' : 'tasks'}`;
  metaTasks.hidden = openCount === 0;

  const keys = [...groups.keys()].sort((a, b) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)));
  $('page-tasks').innerHTML = keys.length ? keys.map((key) => {
    const u = S.byHandle.get(key);
    const head = key
      ? `<a class="who" data-title="@${esc(key)}" style="--h:${u?.color ?? 20}">${esc(u?.name ?? '@' + key)}</a>`
      : '<span class="who">Unassigned</span>';
    const items = groups.get(key).map((b) => {
      const clean = plainSummary(b.text.replace(/@[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*/gu, '')) || plainSummary(b.text);
      return `<a class="task-link" data-id="${b.id}" title="${esc(clean)}">${esc(clean)}</a>`;
    }).join('');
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
  if (!S.me) return;
  activity = await get('/api/activity').catch(() => activity);
  renderActivity();
}, 500);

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
      + `<b>${esc(u.name)}</b> ${a.type === 'task' && a.done ? 'ticked off' : 'edited'} <b>${esc(pageLabel(a.page_title))}</b>`
      + `<small>${esc(plainSummary(a.text).slice(0, 70))}</small><small class="when">${ago(a.updated_at)}${a.count > 1 ? ` · ${a.count} lines` : ''}</small></span></a>`;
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
$('share').onclick = () => copyText(location.href, 'Page link copied to clipboard.');

$('delete-page').onclick = async () => {
  const { page } = S.view;
  const ok = await confirmModal({
    title: `Delete “${page.title}”?`,
    body: 'This removes the page for everyone on your team. Links pointing to it will open an empty page.',
    okLabel: 'Delete page',
  });
  if (ok) send({ t: 'deletePage', pageId: page.id });
};

$('prev-day').onclick = () => navigate(shiftDay(S.view.page.title, -1));
$('next-day').onclick = () => navigate(shiftDay(S.view.page.title, 1));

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

// ---------- WebSocket events ----------

const afterChange = debounce(() => {
  renderMeter();
  renderPageTasks();
}, 150);

on((m) => {
  switch (m.t) {
    case 'open':
      $('offline').hidden = true;
      $('sync-pill').classList.remove('offline');
      $('sync-label').textContent = 'Synced';
      if (S.view) send({ t: 'open', pageId: S.view.page.id });
      refreshPages();
      refreshActivity();
      reloadView();
      break;
    case 'closed':
      if (S.me) {
        $('offline').hidden = false;
        $('sync-pill').classList.add('offline');
        $('sync-label').textContent = 'Offline';
      }
      break;
    case 'unauthorized':
      showAuthScreen();
      toast('Your session expired. Please sign in again.');
      break;
    case 'welcome':
      S.cid = m.cid;
      if (m.user) S.me = { ...S.me, ...m.user };
      renderSidebar();
      renderTeamChrome();
      break;
    case 'users':
      setUsers(m.users);
      renderSidebar();
      renderTeamChrome();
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

// ---------- bootstrap ----------

initPrefs();

editor.mountEditor($('doc'), {
  navigate,
  toast,
  full: showFull,
  changed: afterChange,
  needRefs: fetchRefs,
});

window.addEventListener('hashchange', loadRoute);
$('page').addEventListener('mousedown', (e) => {
  if (e.target === $('page') || e.target === $('doc')) {
    e.preventDefault();
    if (S.view?.blocks.length) editor.focusBlock(S.view.blocks.length - 1);
  }
});

(async () => {
  const inviteToken = parseInviteToken();
  const me = await get('/api/auth/me').catch(() => ({ user: null }));

  if (me.user) {
    // If signed-in user visits an invite URL, automatically redeem & switch to that team!
    if (inviteToken) {
      try {
        const joined = await post('/api/invites/accept', { token: inviteToken });
        clearInvitePath();
        enterWorkspace(joined);
        toast(`Joined ${joined.activeTeam.name}!`);
      } catch (err) {
        clearInvitePath();
        enterWorkspace(me);
        toast(err.message);
      }
    } else {
      enterWorkspace(me);
    }
  } else {
    let inviteInfo = null;
    if (inviteToken) {
      try {
        inviteInfo = await get('/api/invites/preview', { token: inviteToken });
      } catch (err) {
        toast(err.message);
        clearInvitePath();
      }
    }
    showAuthScreen({ inviteToken: inviteInfo ? inviteToken : null, inviteInfo });
  }

  setInterval(() => { if (S.me) renderActivity(); }, 60_000);
})();
