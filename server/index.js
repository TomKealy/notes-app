import http from 'node:http';
import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { AppError, openStore } from './store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT) || 3000;
const DB_FILE = process.env.DB_FILE || path.join(ROOT, 'data', 'notes.db');

mkdirSync(path.dirname(DB_FILE), { recursive: true });
const store = openStore(DB_FILE);

// ---------- HTTP: static files and read-only JSON ----------

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};
const STATIC_DIRS = { '/shared/': path.join(ROOT, 'shared'), '/': path.join(ROOT, 'public') };

async function serveStatic(pathname, res) {
  const prefix = pathname.startsWith('/shared/') ? '/shared/' : '/';
  const base = STATIC_DIRS[prefix];
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(prefix.length));
  const file = path.resolve(base, rel);
  if (!file.startsWith(base + path.sep)) return send(res, 404, 'Not found');
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(body);
  } catch {
    send(res, 404, 'Not found');
  }
}

function send(res, status, body) {
  const json = typeof body !== 'string';
  res.writeHead(status, { 'content-type': json ? 'application/json' : 'text/plain' });
  res.end(json ? JSON.stringify(body) : body);
}

const api = {
  // Opening a page by title creates it, so following a [[link]] always works.
  '/api/page': (q) => {
    const page = q.get('id') ? store.page(q.get('id')) : store.ensurePage(q.get('title'));
    if (!page) throw new AppError('missing', 'Page not found');
    return store.pageView(page);
  },
  '/api/pages': () => store.pages(),
  '/api/activity': () => store.activity(),
  '/api/users': () => store.users(),
  '/api/search': (q) => store.search(q.get('q'), q.get('kind')),
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const handler = api[url.pathname];
  if (!handler) {
    if (req.method !== 'GET') return send(res, 405, 'Method not allowed');
    return serveStatic(url.pathname, res);
  }
  try {
    send(res, 200, handler(url.searchParams));
  } catch (err) {
    send(res, err instanceof AppError ? 400 : 500, { error: err.message, code: err.code });
    if (!(err instanceof AppError)) console.error(err);
  }
});

// ---------- WebSocket: edits and presence ----------

const wss = new WebSocketServer({ server, path: '/ws' });
const conns = new Set();
let nextCid = 1;

const emit = (c, msg) => c.ws.readyState === 1 && c.ws.send(JSON.stringify(msg));
const broadcast = (msg) => {
  const data = JSON.stringify(msg);
  for (const c of conns) if (c.user && c.ws.readyState === 1) c.ws.send(data);
};

function presence() {
  broadcast({
    t: 'presence',
    online: [...conns].filter((c) => c.user).map((c) => ({ cid: c.cid, userId: c.user.id, pageId: c.pageId, blockId: c.blockId })),
  });
}

// One person types in a line at a time; everyone else sees it as theirs until they leave it.
function assertUnlocked(c, ids) {
  for (const o of conns) {
    if (o !== c && o.user && ids.includes(o.blockId)) {
      throw new AppError('locked', `${o.user.name} is editing that line`);
    }
  }
}

function changed({ upserts = [], deletes = [], linked = new Set() }, by) {
  broadcast({ t: 'blocks', by, upserts, deletes, linked: [...linked] });
}

const handlers = {
  hello(c, m) {
    c.user = store.upsertUser(m.user ?? {});
    emit(c, { t: 'welcome', cid: c.cid, user: c.user });
    broadcast({ t: 'users', users: store.users() });
    presence();
  },
  open(c, m) {
    c.pageId = m.pageId ?? null;
    c.blockId = null;
    presence();
  },
  focus(c, m) {
    if (m.blockId) assertUnlocked(c, [m.blockId]);
    c.blockId = m.blockId ?? null;
    presence();
  },
  insert(c, m) {
    changed(store.insertBlocks(m.pageId, m.afterId ?? null, m.blocks, c.user.id), c.cid);
  },
  update(c, m) {
    assertUnlocked(c, [m.id]);
    changed(store.updateBlock(m.id, m.patch ?? {}, c.user.id), c.cid);
  },
  delete(c, m) {
    const ids = (m.ids ?? []).slice(0, 500);
    assertUnlocked(c, ids);
    changed(store.deleteBlocks(ids), c.cid);
  },
  rename(c, m) {
    const result = store.renamePage(m.pageId, m.title, c.user.id);
    broadcast({ t: 'page', page: result.page });
    changed(result, c.cid);
  },
  deletePage(c, m) {
    const result = store.deletePage(m.pageId);
    broadcast({ t: 'pageDeleted', pageId: m.pageId });
    changed(result, c.cid);
  },
};

wss.on('connection', (ws) => {
  const c = { ws, cid: nextCid++, user: null, pageId: null, blockId: null, alive: true };
  conns.add(c);

  ws.on('pong', () => { c.alive = true; });
  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const handler = Object.hasOwn(handlers, m.t) ? handlers[m.t] : null;
    if (!handler || (!c.user && m.t !== 'hello')) return;
    try {
      handler(c, m);
    } catch (err) {
      emit(c, { t: 'error', code: err.code ?? 'server', message: err instanceof AppError ? err.message : 'Something went wrong', about: m });
      if (!(err instanceof AppError)) console.error(err);
    }
  });
  ws.on('close', () => {
    conns.delete(c);
    presence();
  });
});

// Drop dead connections so their line locks are released.
setInterval(() => {
  for (const c of conns) {
    if (!c.alive) { c.ws.terminate(); continue; }
    c.alive = false;
    c.ws.ping();
  }
}, 15_000).unref();

server.listen(PORT, () => {
  console.log(`Notes running at http://localhost:${PORT}  (data: ${path.relative(ROOT, DB_FILE)})`);
});
