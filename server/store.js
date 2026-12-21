import { DatabaseSync } from 'node:sqlite';
import {
  BLOCK_TYPES, MAX_INDENT, PAGE_LIMIT, hue, isDay, normTitle, personTitle, refsOf, slug, uid,
} from '../shared/parse.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  handle TEXT NOT NULL UNIQUE COLLATE NOCASE,
  color INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pages (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL UNIQUE COLLATE NOCASE,
  kind TEXT NOT NULL,              -- page | daily | person
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS blocks (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  pos REAL NOT NULL,
  type TEXT NOT NULL DEFAULT 'text',
  text TEXT NOT NULL DEFAULT '',
  done INTEGER NOT NULL DEFAULT 0,
  indent INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  updated_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS blocks_page ON blocks (page_id, pos);
CREATE INDEX IF NOT EXISTS blocks_updated ON blocks (updated_at);
-- Which pages each block links to; this is what backlinks are built from.
CREATE TABLE IF NOT EXISTS links (
  block_id TEXT NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  PRIMARY KEY (block_id, page_id)
);
CREATE INDEX IF NOT EXISTS links_page ON links (page_id);
`;

const ID = /^[a-z0-9]{6,16}$/;
const GAP = 1024;
const now = () => Date.now();
const likeArg = (q) => '%' + q.replace(/[\\%_]/g, (c) => '\\' + c) + '%';

export class AppError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function cleanBlock(raw) {
  const type = BLOCK_TYPES.includes(raw.type) ? raw.type : 'text';
  return {
    type,
    text: String(raw.text ?? '').replace(/\n/g, ' ').slice(0, 5000),
    done: type === 'task' && !!raw.done,
    indent: Math.max(0, Math.min(MAX_INDENT, Math.trunc(Number(raw.indent) || 0))),
  };
}

const blockRow = (b) => b && { ...b, done: !!b.done };

export function openStore(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  return new Store(db);
}

class Store {
  constructor(db) {
    this.db = db;
    const p = (sql) => db.prepare(sql);
    this.q = {
      userById: p('SELECT * FROM users WHERE id = ?'),
      userByHandle: p('SELECT * FROM users WHERE handle = ?'),
      users: p('SELECT * FROM users ORDER BY name'),
      insertUser: p('INSERT INTO users (id, name, handle, color, created_at) VALUES (?, ?, ?, ?, ?)'),
      renameUser: p('UPDATE users SET name = ? WHERE id = ?'),

      pageById: p('SELECT * FROM pages WHERE id = ?'),
      pageByTitle: p('SELECT * FROM pages WHERE title = ?'),
      insertPage: p('INSERT INTO pages (id, title, kind, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'),
      touchPage: p('UPDATE pages SET updated_at = ? WHERE id = ?'),
      renamePage: p('UPDATE pages SET title = ?, updated_at = ? WHERE id = ?'),
      deletePage: p('DELETE FROM pages WHERE id = ?'),
      pages: p(`SELECT p.id, p.title, p.kind, p.updated_at,
                  (SELECT COUNT(*) FROM blocks b WHERE b.page_id = p.id AND b.text <> '') AS lines
                FROM pages p ORDER BY p.updated_at DESC LIMIT ?`),

      blockById: p('SELECT * FROM blocks WHERE id = ?'),
      blocks: p('SELECT * FROM blocks WHERE page_id = ? ORDER BY pos'),
      countBlocks: p('SELECT COUNT(*) AS n FROM blocks WHERE page_id = ?'),
      firstBlock: p('SELECT * FROM blocks WHERE page_id = ? ORDER BY pos LIMIT 1'),
      nextBlock: p('SELECT * FROM blocks WHERE page_id = ? AND pos > ? ORDER BY pos LIMIT 1'),
      insertBlock: p(`INSERT INTO blocks (id, page_id, pos, type, text, done, indent, created_by, updated_by, created_at, updated_at)
                      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      updateBlock: p('UPDATE blocks SET type = ?, text = ?, done = ?, indent = ?, updated_by = ?, updated_at = ? WHERE id = ?'),
      setPos: p('UPDATE blocks SET pos = ? WHERE id = ?'),
      deleteBlock: p('DELETE FROM blocks WHERE id = ?'),
      refBlock: p(`SELECT b.id, b.text, b.type, b.done, b.page_id, p.title AS page_title
                   FROM blocks b JOIN pages p ON p.id = b.page_id WHERE b.id = ?`),

      linksOf: p('SELECT page_id FROM links WHERE block_id = ?'),
      clearLinks: p('DELETE FROM links WHERE block_id = ?'),
      insertLink: p('INSERT OR IGNORE INTO links (block_id, page_id) VALUES (?, ?)'),
      backlinks: p(`SELECT b.*, p.title AS page_title, p.kind AS page_kind
                    FROM links l
                    JOIN blocks b ON b.id = l.block_id
                    JOIN pages p ON p.id = b.page_id
                    WHERE l.page_id = ? AND b.page_id <> ?
                    ORDER BY p.updated_at DESC, b.pos LIMIT 500`),

      activity: p(`SELECT b.id, b.text, b.type, b.done, b.updated_at, b.page_id, p.title AS page_title,
                     u.id AS user_id, u.name AS user_name, u.handle, u.color
                   FROM blocks b JOIN pages p ON p.id = b.page_id LEFT JOIN users u ON u.id = b.updated_by
                   WHERE b.text <> '' ORDER BY b.updated_at DESC LIMIT ?`),
      searchPages: p(`SELECT id, title, kind FROM pages WHERE title LIKE ? ESCAPE '\\' AND kind <> 'person'
                      ORDER BY updated_at DESC LIMIT 8`),
      searchUsers: p(`SELECT id, name, handle, color FROM users WHERE handle LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\'
                      ORDER BY name LIMIT 8`),
      searchPeoplePages: p(`SELECT title FROM pages WHERE kind = 'person' AND title LIKE ? ESCAPE '\\' LIMIT 8`),
      searchBlocks: p(`SELECT b.id, b.text, b.page_id, p.title AS page_title
                       FROM blocks b JOIN pages p ON p.id = b.page_id
                       WHERE b.text LIKE ? ESCAPE '\\' ORDER BY b.updated_at DESC LIMIT 8`),
    };
  }

  tx(fn) {
    this.db.exec('BEGIN');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // ---------- users ----------

  // No passwords: this trusts whoever is on the network, like a shared doc link.
  upsertUser({ id, name, handle }) {
    if (!ID.test(id ?? '')) throw new AppError('bad', 'Bad user id');
    name = String(name ?? '').trim().slice(0, 60) || 'Someone';
    return this.tx(() => {
      const existing = this.q.userById.get(id);
      if (existing) {
        if (existing.name !== name) this.q.renameUser.run(name, id);
        return this.q.userById.get(id);
      }
      const base = slug(handle || name);
      let h = base;
      for (let n = 2; this.q.userByHandle.get(h); n++) h = base + n;
      this.q.insertUser.run(id, name, h, hue(h), now());
      this.ensurePage(personTitle(h), id);
      return this.q.userById.get(id);
    });
  }

  users() {
    return this.q.users.all();
  }

  // ---------- pages ----------

  ensurePage(title, userId = null) {
    title = normTitle(String(title ?? '')).slice(0, 200);
    if (!title) throw new AppError('bad', 'Pages need a title');
    const found = this.q.pageByTitle.get(title);
    if (found) return found;
    const kind = isDay(title) ? 'daily' : title.startsWith('@') ? 'person' : 'page';
    const id = uid(12);
    const t = now();
    this.q.insertPage.run(id, kind === 'person' ? title.toLowerCase() : title, kind, userId, t, t);
    return this.q.pageById.get(id);
  }

  page(id) {
    return this.q.pageById.get(id);
  }

  pages(limit = 200) {
    return this.q.pages.all(limit);
  }

  // Everything a client needs to show a page: its lines, what links to it,
  // and the text of any ((block refs)) either of those embed.
  pageView(page) {
    const blocks = this.q.blocks.all(page.id).map(blockRow);
    const backlinks = this.q.backlinks.all(page.id, page.id).map(blockRow);
    const refs = {};
    for (const b of [...blocks, ...backlinks]) {
      for (const id of refsOf(b.text).blocks) {
        if (!(id in refs)) refs[id] = blockRow(this.q.refBlock.get(id)) ?? null;
      }
    }
    return { page, blocks, backlinks, refs };
  }

  renamePage(pageId, title, userId) {
    return this.tx(() => {
      const page = this.q.pageById.get(pageId);
      if (!page) throw new AppError('missing', 'Page not found');
      if (page.kind !== 'page') throw new AppError('bad', 'Daily and people pages keep their names');
      title = normTitle(String(title ?? '')).slice(0, 200);
      if (!title || title.startsWith('@') || isDay(title)) throw new AppError('bad', 'That title is reserved');
      const clash = this.q.pageByTitle.get(title);
      if (clash && clash.id !== pageId) throw new AppError('exists', `“${clash.title}” already exists`);

      this.q.renamePage.run(title, now(), pageId);
      // Rewrite [[Old title]] everywhere so links survive the rename.
      const pattern = new RegExp(`\\[\\[\\s*${page.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\]\\]`, 'gi');
      const upserts = [];
      for (const b of this.q.backlinks.all(pageId, '')) {
        const text = b.text.replace(pattern, `[[${title}]]`);
        if (text !== b.text) upserts.push(this.writeBlock(b, { text }, userId).block);
      }
      return { page: this.q.pageById.get(pageId), upserts, linked: new Set([pageId]) };
    });
  }

  deletePage(pageId) {
    return this.tx(() => {
      const page = this.q.pageById.get(pageId);
      if (!page) throw new AppError('missing', 'Page not found');
      if (page.kind !== 'page') throw new AppError('bad', 'Daily and people pages cannot be deleted');
      const linked = new Set();
      const deletes = this.q.blocks.all(pageId).map((b) => {
        for (const l of this.q.linksOf.all(b.id)) linked.add(l.page_id);
        return { id: b.id, page_id: pageId };
      });
      this.q.deletePage.run(pageId);
      linked.delete(pageId);
      return { deletes, linked };
    });
  }

  // ---------- blocks ----------

  block(id) {
    return blockRow(this.q.blockById.get(id));
  }

  // Inserts lines after `afterId` (or at the top when null), in order.
  insertBlocks(pageId, afterId, items, userId) {
    if (!Array.isArray(items) || !items.length) throw new AppError('bad', 'Nothing to insert');
    return this.tx(() => {
      if (!this.q.pageById.get(pageId)) throw new AppError('missing', 'Page not found');
      const { n } = this.q.countBlocks.get(pageId);
      if (n + items.length > PAGE_LIMIT) {
        throw new AppError('full', `This page is full (${PAGE_LIMIT} lines). That's the point: start a new one.`);
      }

      let renumbered = false;
      let [lo, hi] = this.gap(pageId, afterId);
      if ((hi - lo) / (items.length + 1) < 1e-6) {
        this.q.blocks.all(pageId).forEach((b, i) => this.q.setPos.run(i * GAP, b.id));
        renumbered = true;
        [lo, hi] = this.gap(pageId, afterId);
      }
      const step = (hi - lo) / (items.length + 1);

      const t = now();
      const linked = new Set();
      items.forEach((raw, k) => {
        if (!ID.test(raw?.id ?? '') || this.q.blockById.get(raw.id)) throw new AppError('bad', 'Bad block id');
        const b = cleanBlock(raw);
        this.q.insertBlock.run(raw.id, pageId, lo + step * (k + 1), b.type, b.text, b.done ? 1 : 0, b.indent, userId, userId, t, t);
        for (const id of this.reindex(raw.id, b.text, userId)) linked.add(id);
      });
      this.q.touchPage.run(t, pageId);

      const upserts = renumbered ? this.q.blocks.all(pageId).map(blockRow) : items.map((i) => this.block(i.id));
      return { upserts, linked };
    });
  }

  gap(pageId, afterId) {
    if (afterId) {
      const prev = this.q.blockById.get(afterId);
      if (!prev || prev.page_id !== pageId) throw new AppError('missing', 'That line no longer exists');
      const next = this.q.nextBlock.get(pageId, prev.pos);
      return [prev.pos, next ? next.pos : prev.pos + GAP];
    }
    const first = this.q.firstBlock.get(pageId);
    return first ? [first.pos - GAP, first.pos] : [0, GAP];
  }

  updateBlock(id, patch, userId) {
    return this.tx(() => {
      const cur = this.q.blockById.get(id);
      if (!cur) throw new AppError('missing', 'That line no longer exists');
      const { block, linked } = this.writeBlock(cur, patch, userId);
      return { upserts: [block], linked };
    });
  }

  writeBlock(cur, patch, userId) {
    const { text, type, done, indent } = { ...cur, done: !!cur.done, ...patch };
    const b = cleanBlock({ text, type, done, indent });
    const t = now();
    this.q.updateBlock.run(b.type, b.text, b.done ? 1 : 0, b.indent, userId, t, cur.id);
    this.q.touchPage.run(t, cur.page_id);
    // Ticking a task changes the people pages it links to, so always report links.
    const linked = this.reindex(cur.id, b.text, userId);
    return { block: this.block(cur.id), linked };
  }

  deleteBlocks(ids) {
    return this.tx(() => {
      const linked = new Set();
      const deletes = [];
      for (const id of ids) {
        const cur = this.q.blockById.get(id);
        if (!cur) continue;
        for (const l of this.q.linksOf.all(id)) linked.add(l.page_id);
        this.q.deleteBlock.run(id);
        this.q.touchPage.run(now(), cur.page_id);
        deletes.push({ id, page_id: cur.page_id });
      }
      return { deletes, linked };
    });
  }

  // Rebuilds a block's outgoing links. Returns pages linked before or after.
  reindex(blockId, text, userId) {
    const touched = new Set(this.q.linksOf.all(blockId).map((l) => l.page_id));
    this.q.clearLinks.run(blockId);
    for (const title of refsOf(text).pages) {
      const page = this.ensurePage(title, userId);
      this.q.insertLink.run(blockId, page.id);
      touched.add(page.id);
    }
    return touched;
  }

  // ---------- feeds and search ----------

  activity(limit = 40) {
    return this.q.activity.all(limit).map(blockRow);
  }

  search(q, kind) {
    q = String(q ?? '').slice(0, 100);
    const like = likeArg(q);
    if (kind === 'block') return this.q.searchBlocks.all(like);
    if (kind === 'person') {
      const people = new Map(this.q.searchUsers.all(like, like).map((u) => [u.handle.toLowerCase(), u]));
      for (const { title } of this.q.searchPeoplePages.all(likeArg('@' + q))) {
        const handle = title.slice(1);
        if (!people.has(handle)) people.set(handle, { handle, name: null, color: hue(handle) });
      }
      return [...people.values()].slice(0, 8);
    }
    return this.q.searchPages.all(like);
  }
}
