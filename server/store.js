import { DatabaseSync } from 'node:sqlite';
import {
  BLOCK_TYPES, MAX_INDENT, PAGE_LIMIT, hue, isDay, isoDate, normTitle, personTitle, refsOf, slug, uid,
} from '../shared/parse.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  color INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE COLLATE NOCASE,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS memberships (
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  handle TEXT NOT NULL COLLATE NOCASE,
  role TEXT NOT NULL DEFAULT 'member',
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (team_id, user_id),
  UNIQUE (team_id, handle)
);
CREATE INDEX IF NOT EXISTS memberships_user ON memberships (user_id);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT,
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  active_team_id TEXT REFERENCES teams(id) ON DELETE SET NULL,
  user_agent TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '',
  last_seen_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id);
CREATE INDEX IF NOT EXISTS sessions_expires ON sessions (expires_at);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT,
  team_id TEXT,
  action TEXT NOT NULL,
  ip TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_user ON audit_log (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  token_preview TEXT NOT NULL,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  max_uses INTEGER,
  uses INTEGER NOT NULL DEFAULT 0,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS invites_team ON invites (team_id);

CREATE TABLE IF NOT EXISTS pages (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  title TEXT NOT NULL COLLATE NOCASE,
  kind TEXT NOT NULL,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (team_id, title)
);
CREATE INDEX IF NOT EXISTS pages_team_updated ON pages (team_id, updated_at DESC);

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
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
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

function teamSlug(name) {
  const base = String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return base || 'team';
}

function migrateLegacyIfNeeded(db) {
  const hasPages = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pages'").get();
  if (!hasPages) return;
  const cols = db.prepare('PRAGMA table_info(pages)').all();
  if (cols.some((c) => c.name === 'team_id')) return;

  // Preserve pre-auth v1 tables cleanly so opening an existing dev DB never fails.
  const suffix = `legacy_${Date.now()}`;
  db.exec('PRAGMA foreign_keys = OFF;');
  db.exec('BEGIN;');
  try {
    for (const tbl of ['links', 'blocks', 'pages', 'users']) {
      const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tbl);
      if (exists) db.exec(`ALTER TABLE ${tbl} RENAME TO ${tbl}_${suffix};`);
    }
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

function migrateSessionsIfNeeded(db) {
  const hasSessions = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sessions'").get();
  if (!hasSessions) return;
  const cols = new Set(db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name));
  if (!cols.has('id')) db.exec('ALTER TABLE sessions ADD COLUMN id TEXT;');
  if (!cols.has('user_agent')) db.exec("ALTER TABLE sessions ADD COLUMN user_agent TEXT NOT NULL DEFAULT '';");
  if (!cols.has('ip')) db.exec("ALTER TABLE sessions ADD COLUMN ip TEXT NOT NULL DEFAULT '';");
  if (!cols.has('last_seen_at')) db.exec('ALTER TABLE sessions ADD COLUMN last_seen_at INTEGER NOT NULL DEFAULT 0;');
}

export function openStore(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  migrateLegacyIfNeeded(db);
  migrateSessionsIfNeeded(db);
  db.exec(SCHEMA);
  return new Store(db);
}

class Store {
  constructor(db) {
    this.db = db;
    const p = (sql) => db.prepare(sql);
    this.q = {
      // Users
      userById: p('SELECT id, email, name, color, created_at FROM users WHERE id = ?'),
      userAuthByEmail: p('SELECT * FROM users WHERE email = ?'),
      userAuthById: p('SELECT * FROM users WHERE id = ?'),
      insertUser: p('INSERT INTO users (id, email, password_hash, name, color, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
      updateUserName: p('UPDATE users SET name = ? WHERE id = ?'),
      updateUserPassword: p('UPDATE users SET password_hash = ? WHERE id = ?'),

      // Teams & memberships
      teamById: p('SELECT * FROM teams WHERE id = ?'),
      teamBySlug: p('SELECT * FROM teams WHERE slug = ?'),
      insertTeam: p('INSERT INTO teams (id, name, slug, created_by, created_at) VALUES (?, ?, ?, ?, ?)'),
      renameTeam: p('UPDATE teams SET name = ? WHERE id = ?'),
      membership: p('SELECT * FROM memberships WHERE team_id = ? AND user_id = ?'),
      membershipByHandle: p('SELECT * FROM memberships WHERE team_id = ? AND handle = ?'),
      insertMembership: p('INSERT INTO memberships (team_id, user_id, handle, role, joined_at) VALUES (?, ?, ?, ?, ?)'),
      userTeams: p(`SELECT t.id, t.name, t.slug, t.created_at, m.role, m.handle,
                      (SELECT COUNT(*) FROM memberships m2 WHERE m2.team_id = t.id) AS member_count
                    FROM memberships m
                    JOIN teams t ON t.id = m.team_id
                    WHERE m.user_id = ?
                    ORDER BY m.joined_at ASC`),
      teamUsers: p(`SELECT u.id, u.email, u.name, u.color, m.handle, m.role, m.joined_at
                    FROM memberships m
                    JOIN users u ON u.id = m.user_id
                    WHERE m.team_id = ?
                    ORDER BY u.name ASC`),

      // Sessions
      insertSession: p(`INSERT INTO sessions (id, token_hash, user_id, active_team_id, user_agent, ip, last_seen_at, created_at, expires_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      sessionByHash: p('SELECT * FROM sessions WHERE token_hash = ?'),
      listUserSessions: p(`SELECT id, token_hash, user_agent, ip, last_seen_at, created_at, expires_at
                           FROM sessions WHERE user_id = ? AND expires_at > ?
                           ORDER BY last_seen_at DESC, created_at DESC`),
      touchSession: p('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?'),
      setSessionTeam: p('UPDATE sessions SET active_team_id = ? WHERE token_hash = ?'),
      deleteSession: p('DELETE FROM sessions WHERE token_hash = ?'),
      deleteSessionById: p('DELETE FROM sessions WHERE id = ? AND user_id = ?'),
      deleteUserSessions: p('DELETE FROM sessions WHERE user_id = ?'),
      deleteOtherUserSessions: p('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?'),
      pruneSessions: p('DELETE FROM sessions WHERE expires_at <= ?'),

      // Audit log
      insertAudit: p('INSERT INTO audit_log (user_id, team_id, action, ip, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
      recentAudit: p('SELECT action, ip, detail, created_at FROM audit_log WHERE user_id = ? ORDER BY created_at DESC LIMIT ?'),

      // Invites
      insertInvite: p(`INSERT INTO invites (id, team_id, token_hash, token_preview, created_by, max_uses, uses, revoked, created_at, expires_at)
                       VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`),
      inviteByHash: p(`SELECT i.*, t.name AS team_name, t.slug AS team_slug, u.name AS inviter_name
                       FROM invites i
                       JOIN teams t ON t.id = i.team_id
                       LEFT JOIN users u ON u.id = i.created_by
                       WHERE i.token_hash = ?`),
      listInvites: p(`SELECT i.id, i.token_preview, i.max_uses, i.uses, i.created_at, i.expires_at, u.name AS created_by_name
                      FROM invites i
                      LEFT JOIN users u ON u.id = i.created_by
                      WHERE i.team_id = ? AND i.revoked = 0 AND i.expires_at > ?
                      ORDER BY i.created_at DESC LIMIT 20`),
      revokeInvite: p('UPDATE invites SET revoked = 1 WHERE id = ? AND team_id = ?'),
      incrementInviteUses: p('UPDATE invites SET uses = uses + 1 WHERE id = ?'),

      // Pages
      pageById: p('SELECT * FROM pages WHERE id = ? AND team_id = ?'),
      pageByTitle: p('SELECT * FROM pages WHERE team_id = ? AND title = ?'),
      insertPage: p('INSERT INTO pages (id, team_id, title, kind, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
      touchPage: p('UPDATE pages SET updated_at = ? WHERE id = ?'),
      renamePage: p('UPDATE pages SET title = ?, updated_at = ? WHERE id = ? AND team_id = ?'),
      deletePage: p('DELETE FROM pages WHERE id = ? AND team_id = ?'),
      pages: p(`SELECT p.id, p.title, p.kind, p.updated_at,
                  (SELECT COUNT(*) FROM blocks b WHERE b.page_id = p.id AND b.text <> '') AS lines
                FROM pages p
                WHERE p.team_id = ?
                ORDER BY p.updated_at DESC LIMIT ?`),

      // Blocks
      blockByIdInTeam: p(`SELECT b.*
                          FROM blocks b
                          JOIN pages p ON p.id = b.page_id
                          WHERE b.id = ? AND p.team_id = ?`),
      blockByIdAny: p('SELECT id FROM blocks WHERE id = ?'),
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
                   FROM blocks b
                   JOIN pages p ON p.id = b.page_id
                   WHERE b.id = ? AND p.team_id = ?`),

      // Links & Backlinks
      linksOf: p('SELECT page_id FROM links WHERE block_id = ?'),
      clearLinks: p('DELETE FROM links WHERE block_id = ?'),
      insertLink: p('INSERT OR IGNORE INTO links (block_id, page_id) VALUES (?, ?)'),
      backlinks: p(`SELECT b.*, p.title AS page_title, p.kind AS page_kind
                    FROM links l
                    JOIN blocks b ON b.id = l.block_id
                    JOIN pages p ON p.id = b.page_id
                    WHERE l.page_id = ? AND p.team_id = ? AND b.page_id <> ?
                    ORDER BY p.updated_at DESC, b.pos LIMIT 500`),

      // Feeds & Search
      activity: p(`SELECT b.id, b.text, b.type, b.done, b.updated_at, b.page_id, p.title AS page_title,
                     u.id AS user_id, u.name AS user_name, m.handle, u.color
                   FROM blocks b
                   JOIN pages p ON p.id = b.page_id
                   LEFT JOIN users u ON u.id = b.updated_by
                   LEFT JOIN memberships m ON m.user_id = u.id AND m.team_id = p.team_id
                   WHERE p.team_id = ? AND b.text <> ''
                   ORDER BY b.updated_at DESC LIMIT ?`),
      searchPages: p(`SELECT id, title, kind FROM pages
                      WHERE team_id = ? AND title LIKE ? ESCAPE '\\' AND kind <> 'person'
                      ORDER BY updated_at DESC LIMIT 8`),
      searchUsers: p(`SELECT u.id, u.name, m.handle, u.color
                      FROM memberships m
                      JOIN users u ON u.id = m.user_id
                      WHERE m.team_id = ? AND (m.handle LIKE ? ESCAPE '\\' OR u.name LIKE ? ESCAPE '\\')
                      ORDER BY u.name LIMIT 8`),
      searchPeoplePages: p(`SELECT title FROM pages
                            WHERE team_id = ? AND kind = 'person' AND title LIKE ? ESCAPE '\\' LIMIT 8`),
      searchBlocks: p(`SELECT b.id, b.text, b.page_id, p.title AS page_title
                       FROM blocks b
                       JOIN pages p ON p.id = b.page_id
                       WHERE p.team_id = ? AND b.text LIKE ? ESCAPE '\\'
                       ORDER BY b.updated_at DESC LIMIT 8`),
    };
  }

  close() {
    this.db.close();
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

  createUser({ email, passwordHash, name }) {
    name = String(name ?? '').trim().slice(0, 60);
    if (!name) throw new AppError('bad', 'Please enter your name.');
    email = String(email ?? '').trim().toLowerCase();
    if (!email) throw new AppError('bad', 'Please enter a valid email.');
    return this.tx(() => {
      if (this.q.userAuthByEmail.get(email)) {
        throw new AppError('exists', 'An account with that email already exists.', 409);
      }
      const id = uid(12);
      this.q.insertUser.run(id, email, passwordHash, name, hue(email), now());
      return this.q.userById.get(id);
    });
  }

  userAuthByEmail(email) {
    return this.q.userAuthByEmail.get(String(email ?? '').trim().toLowerCase()) ?? null;
  }

  userAuthById(id) {
    return this.q.userAuthById.get(id) ?? null;
  }

  userById(id) {
    return this.q.userById.get(id) ?? null;
  }

  updateUserName(userId, name) {
    name = String(name ?? '').trim().slice(0, 60);
    if (!name) throw new AppError('bad', 'Name cannot be empty.');
    this.q.updateUserName.run(name, userId);
    return this.q.userById.get(userId);
  }

  updateUserPassword(userId, passwordHash) {
    this.q.updateUserPassword.run(passwordHash, userId);
  }

  // ---------- teams & memberships ----------

  createTeam({ name, userId, seedWelcome = false }) {
    name = normTitle(String(name ?? '')).slice(0, 80);
    if (!name) throw new AppError('bad', 'Please enter a team name.');
    return this.tx(() => {
      const user = this.q.userById.get(userId);
      if (!user) throw new AppError('missing', 'User not found.', 404);
      const baseSlug = teamSlug(name);
      let s = baseSlug;
      for (let n = 2; this.q.teamBySlug.get(s); n++) s = `${baseSlug}-${n}`;
      const id = uid(12);
      const t = now();
      this.q.insertTeam.run(id, name, s, userId, t);
      const membership = this.addMemberInternal(id, user, 'owner');
      if (seedWelcome) {
        this.seedTeamWelcome(id, userId, membership.handle);
      }
      return { team: this.q.teamById.get(id), membership };
    });
  }

  seedTeamWelcome(teamId, userId, handle) {
    const guide = this.ensurePage(teamId, 'Getting Started', userId);
    const today = isoDate();
    this.insertBlocksInternal(teamId, guide.id, null, [
      { id: uid(), type: 'heading', text: 'Dates, notes, and tasks on one page' },
      { id: uid(), type: 'text', text: 'Write meeting notes and tasks together so you always have the context when it is time to do the work.' },
      { id: uid(), type: 'heading', text: 'Try the basics' },
      { id: uid(), type: 'task', text: `Tick this checkbox (or press ⌘/Ctrl+Enter) to complete a task @${handle}` },
      { id: uid(), type: 'task', text: `Open [[${today}]] to see how today’s daily log collects linked pages @${handle}` },
      { id: uid(), type: 'task', text: `Invite a teammate using + Invite in the sidebar @${handle}` },
      { id: uid(), type: 'heading', text: 'Shortcuts' },
      { id: uid(), type: 'bullet', text: 'Type [] + space for a task, - + space for a bullet, or # + space for a heading' },
      { id: uid(), type: 'bullet', text: 'Type [[Page Name]] to link or create a page, and @name to assign a task' },
      { id: uid(), type: 'bullet', text: 'Pages stop at 300 lines so docs stay short instead of turning into an endless backlog' },
    ], userId);
  }

  addMember(teamId, userId, role = 'member') {
    return this.tx(() => {
      const user = this.q.userById.get(userId);
      if (!user) throw new AppError('missing', 'User not found.', 404);
      if (!this.q.teamById.get(teamId)) throw new AppError('missing', 'Team not found.', 404);
      return this.addMemberInternal(teamId, user, role);
    });
  }

  addMemberInternal(teamId, user, role) {
    const existing = this.q.membership.get(teamId, user.id);
    if (existing) return existing;
    const base = slug(user.name);
    let h = base;
    for (let n = 2; this.q.membershipByHandle.get(teamId, h); n++) h = base + n;
    this.q.insertMembership.run(teamId, user.id, h, role, now());
    this.ensurePage(teamId, personTitle(h), user.id);
    return this.q.membership.get(teamId, user.id);
  }

  renameTeam(teamId, name) {
    name = normTitle(String(name ?? '')).slice(0, 80);
    if (!name) throw new AppError('bad', 'Team name cannot be empty.');
    if (!this.q.teamById.get(teamId)) throw new AppError('missing', 'Team not found.', 404);
    this.q.renameTeam.run(name, teamId);
    return this.q.teamById.get(teamId);
  }

  teamById(teamId) {
    return this.q.teamById.get(teamId) ?? null;
  }

  membership(teamId, userId) {
    return this.q.membership.get(teamId, userId) ?? null;
  }

  userTeams(userId) {
    return this.q.userTeams.all(userId);
  }

  teamUsers(teamId) {
    return this.q.teamUsers.all(teamId);
  }

  // ---------- sessions & audit ----------

  createSession(userId, activeTeamId, tokenHash, ttlMs, { userAgent = '', ip = '' } = {}) {
    const t = now();
    const id = uid(12);
    this.q.insertSession.run(id, tokenHash, userId, activeTeamId ?? null, String(userAgent).slice(0, 120), String(ip).slice(0, 64), t, t, t + ttlMs);
    return id;
  }

  getSession(tokenHash) {
    const row = this.q.sessionByHash.get(tokenHash);
    if (!row) return null;
    const t = now();
    if (row.expires_at <= t) {
      this.q.deleteSession.run(tokenHash);
      return null;
    }
    const user = this.q.userById.get(row.user_id);
    if (!user) {
      this.q.deleteSession.run(tokenHash);
      return null;
    }
    // Throttled last_seen_at update (once per 5 minutes)
    if (t - (row.last_seen_at || 0) > 5 * 60 * 1000) {
      this.q.touchSession.run(t, tokenHash);
    }
    const teams = this.q.userTeams.all(user.id);
    let activeTeam = teams.find((tm) => tm.id === row.active_team_id) ?? teams[0] ?? null;
    if (activeTeam && activeTeam.id !== row.active_team_id) {
      this.q.setSessionTeam.run(activeTeam.id, tokenHash);
    }
    return {
      id: row.id,
      tokenHash,
      user,
      teams,
      activeTeam,
      expiresAt: row.expires_at,
    };
  }

  listUserSessions(userId, currentTokenHash) {
    return this.q.listUserSessions.all(userId, now()).map((s) => ({
      id: s.id,
      device: s.user_agent || 'Unknown device',
      ip: s.ip || '',
      lastSeenAt: s.last_seen_at || s.created_at,
      createdAt: s.created_at,
      current: s.token_hash === currentTokenHash,
    }));
  }

  deleteSessionById(userId, sessionId) {
    const row = this.q.listUserSessions.all(userId, 0).find((s) => s.id === sessionId);
    if (!row) return null;
    this.q.deleteSessionById.run(sessionId, userId);
    return row.token_hash;
  }

  recordAudit({ userId = null, teamId = null, action, ip = '', detail = '' }) {
    try {
      this.q.insertAudit.run(userId, teamId, String(action).slice(0, 60), String(ip).slice(0, 64), String(detail).slice(0, 200), now());
    } catch {}
  }

  recentAudit(userId, limit = 15) {
    return this.q.recentAudit.all(userId, limit);
  }

  setSessionTeam(tokenHash, userId, teamId) {
    const mem = this.q.membership.get(teamId, userId);
    if (!mem) throw new AppError('forbidden', 'You are not a member of that team.', 403);
    this.q.setSessionTeam.run(teamId, tokenHash);
    return this.q.teamById.get(teamId);
  }

  deleteSession(tokenHash) {
    this.q.deleteSession.run(tokenHash);
  }

  deleteUserSessions(userId, exceptTokenHash = null) {
    if (exceptTokenHash) this.q.deleteOtherUserSessions.run(userId, exceptTokenHash);
    else this.q.deleteUserSessions.run(userId);
  }

  pruneExpiredSessions() {
    this.q.pruneSessions.run(now());
  }

  // ---------- invites ----------

  createInvite(teamId, userId, tokenHash, tokenPreview, { maxUses = null, ttlMs = 7 * 86400_000 } = {}) {
    if (!this.q.membership.get(teamId, userId)) {
      throw new AppError('forbidden', 'You are not a member of that team.', 403);
    }
    const id = uid(12);
    const t = now();
    const limit = maxUses ? Math.max(1, Math.min(1000, Math.trunc(Number(maxUses)))) : null;
    this.q.insertInvite.run(id, teamId, tokenHash, tokenPreview, userId, limit, t, t + ttlMs);
    return { id, team_id: teamId, token_preview: tokenPreview, max_uses: limit, uses: 0, created_at: t, expires_at: t + ttlMs };
  }

  listInvites(teamId) {
    return this.q.listInvites.all(teamId, now());
  }

  revokeInvite(teamId, inviteId) {
    this.q.revokeInvite.run(inviteId, teamId);
  }

  inspectInvite(tokenHash) {
    const inv = this.q.inviteByHash.get(tokenHash);
    if (!inv || inv.revoked || inv.expires_at <= now()) return null;
    if (inv.max_uses !== null && inv.uses >= inv.max_uses) return null;
    return inv;
  }

  redeemInvite(tokenHash, userId) {
    return this.tx(() => {
      const inv = this.inspectInvite(tokenHash);
      if (!inv) throw new AppError('invalid_invite', 'This invite link is invalid or has expired.', 404);
      const user = this.q.userById.get(userId);
      if (!user) throw new AppError('missing', 'User not found.', 404);
      const already = this.q.membership.get(inv.team_id, userId);
      if (!already) {
        this.q.incrementInviteUses.run(inv.id);
      }
      const membership = this.addMemberInternal(inv.team_id, user, 'member');
      return { team: this.q.teamById.get(inv.team_id), membership, alreadyMember: !!already };
    });
  }

  // ---------- pages (team-scoped) ----------

  ensurePage(teamId, title, userId = null) {
    title = normTitle(String(title ?? '')).slice(0, 200);
    if (!title) throw new AppError('bad', 'Pages need a title');
    const found = this.q.pageByTitle.get(teamId, title);
    if (found) return found;
    const kind = isDay(title) ? 'daily' : title.startsWith('@') ? 'person' : 'page';
    const id = uid(12);
    const t = now();
    this.q.insertPage.run(id, teamId, kind === 'person' ? title.toLowerCase() : title, kind, userId, t, t);
    return this.q.pageById.get(id, teamId);
  }

  page(teamId, id) {
    return this.q.pageById.get(id, teamId);
  }

  pages(teamId, limit = 200) {
    return this.q.pages.all(teamId, limit);
  }

  pageView(teamId, page) {
    if (!page || page.team_id !== teamId) throw new AppError('missing', 'Page not found', 404);
    const blocks = this.q.blocks.all(page.id).map(blockRow);
    const backlinks = this.q.backlinks.all(page.id, teamId, page.id).map(blockRow);
    const refs = {};
    for (const b of [...blocks, ...backlinks]) {
      for (const id of refsOf(b.text).blocks) {
        if (!(id in refs)) refs[id] = blockRow(this.q.refBlock.get(id, teamId)) ?? null;
      }
    }
    return { page, blocks, backlinks, refs };
  }

  renamePage(teamId, pageId, title, userId) {
    return this.tx(() => {
      const page = this.q.pageById.get(pageId, teamId);
      if (!page) throw new AppError('missing', 'Page not found', 404);
      if (page.kind !== 'page') throw new AppError('bad', 'Daily and people pages keep their names');
      title = normTitle(String(title ?? '')).slice(0, 200);
      if (!title || title.startsWith('@') || isDay(title)) throw new AppError('bad', 'That title is reserved');
      const clash = this.q.pageByTitle.get(teamId, title);
      if (clash && clash.id !== pageId) throw new AppError('exists', `“${clash.title}” already exists`);

      this.q.renamePage.run(title, now(), pageId, teamId);
      const pattern = new RegExp(`\\[\\[\\s*${page.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\]\\]`, 'gi');
      const upserts = [];
      for (const b of this.q.backlinks.all(pageId, teamId, '')) {
        const text = b.text.replace(pattern, `[[${title}]]`);
        if (text !== b.text) upserts.push(this.writeBlock(teamId, b, { text }, userId).block);
      }
      return { page: this.q.pageById.get(pageId, teamId), upserts, linked: new Set([pageId]) };
    });
  }

  deletePage(teamId, pageId) {
    return this.tx(() => {
      const page = this.q.pageById.get(pageId, teamId);
      if (!page) throw new AppError('missing', 'Page not found', 404);
      if (page.kind !== 'page') throw new AppError('bad', 'Daily and people pages cannot be deleted');
      const linked = new Set();
      const deletes = this.q.blocks.all(pageId).map((b) => {
        for (const l of this.q.linksOf.all(b.id)) linked.add(l.page_id);
        return { id: b.id, page_id: pageId };
      });
      this.q.deletePage.run(pageId, teamId);
      linked.delete(pageId);
      return { deletes, linked };
    });
  }

  // ---------- blocks (team-scoped) ----------

  block(teamId, id) {
    return blockRow(this.q.blockByIdInTeam.get(id, teamId));
  }

  insertBlocks(teamId, pageId, afterId, items, userId) {
    if (!Array.isArray(items) || !items.length) throw new AppError('bad', 'Nothing to insert');
    return this.tx(() => this.insertBlocksInternal(teamId, pageId, afterId, items, userId));
  }

  insertBlocksInternal(teamId, pageId, afterId, items, userId) {
    if (!this.q.pageById.get(pageId, teamId)) throw new AppError('missing', 'Page not found', 404);
    const { n } = this.q.countBlocks.get(pageId);
    if (n + items.length > PAGE_LIMIT) {
      throw new AppError('full', `This page is full (${PAGE_LIMIT} lines). That's the point: start a new one.`);
    }

    let renumbered = false;
    let [lo, hi] = this.gap(teamId, pageId, afterId);
    if ((hi - lo) / (items.length + 1) < 1e-6) {
      this.q.blocks.all(pageId).forEach((b, i) => this.q.setPos.run(i * GAP, b.id));
      renumbered = true;
      [lo, hi] = this.gap(teamId, pageId, afterId);
    }
    const step = (hi - lo) / (items.length + 1);

    const t = now();
    const linked = new Set();
    items.forEach((raw, k) => {
      if (!ID.test(raw?.id ?? '') || this.q.blockByIdAny.get(raw.id)) throw new AppError('bad', 'Bad block id');
      const b = cleanBlock(raw);
      this.q.insertBlock.run(raw.id, pageId, lo + step * (k + 1), b.type, b.text, b.done ? 1 : 0, b.indent, userId, userId, t, t);
      for (const id of this.reindex(teamId, raw.id, b.text, userId)) linked.add(id);
    });
    this.q.touchPage.run(t, pageId);

    const upserts = renumbered ? this.q.blocks.all(pageId).map(blockRow) : items.map((i) => this.block(teamId, i.id));
    return { upserts, linked };
  }

  gap(teamId, pageId, afterId) {
    if (afterId) {
      const prev = this.q.blockByIdInTeam.get(afterId, teamId);
      if (!prev || prev.page_id !== pageId) throw new AppError('missing', 'That line no longer exists');
      const next = this.q.nextBlock.get(pageId, prev.pos);
      return [prev.pos, next ? next.pos : prev.pos + GAP];
    }
    const first = this.q.firstBlock.get(pageId);
    return first ? [first.pos - GAP, first.pos] : [0, GAP];
  }

  updateBlock(teamId, id, patch, userId) {
    return this.tx(() => {
      const cur = this.q.blockByIdInTeam.get(id, teamId);
      if (!cur) throw new AppError('missing', 'That line no longer exists', 404);
      const { block, linked } = this.writeBlock(teamId, cur, patch, userId);
      return { upserts: [block], linked };
    });
  }

  writeBlock(teamId, cur, patch, userId) {
    const { text, type, done, indent } = { ...cur, done: !!cur.done, ...patch };
    const b = cleanBlock({ text, type, done, indent });
    const t = now();
    this.q.updateBlock.run(b.type, b.text, b.done ? 1 : 0, b.indent, userId, t, cur.id);
    this.q.touchPage.run(t, cur.page_id);
    const linked = this.reindex(teamId, cur.id, b.text, userId);
    return { block: this.block(teamId, cur.id), linked };
  }

  deleteBlocks(teamId, ids) {
    return this.tx(() => {
      const linked = new Set();
      const deletes = [];
      for (const id of ids) {
        const cur = this.q.blockByIdInTeam.get(id, teamId);
        if (!cur) continue;
        for (const l of this.q.linksOf.all(id)) linked.add(l.page_id);
        this.q.deleteBlock.run(id);
        this.q.touchPage.run(now(), cur.page_id);
        deletes.push({ id, page_id: cur.page_id });
      }
      return { deletes, linked };
    });
  }

  reindex(teamId, blockId, text, userId) {
    const touched = new Set(this.q.linksOf.all(blockId).map((l) => l.page_id));
    this.q.clearLinks.run(blockId);
    for (const title of refsOf(text).pages) {
      const page = this.ensurePage(teamId, title, userId);
      this.q.insertLink.run(blockId, page.id);
      touched.add(page.id);
    }
    return touched;
  }

  // ---------- feeds and search (team-scoped) ----------

  activity(teamId, limit = 40) {
    return this.q.activity.all(teamId, limit).map(blockRow);
  }

  search(teamId, q, kind) {
    q = String(q ?? '').slice(0, 100);
    const like = likeArg(q);
    if (kind === 'block') return this.q.searchBlocks.all(teamId, like);
    if (kind === 'person') {
      const people = new Map(this.q.searchUsers.all(teamId, like, like).map((u) => [u.handle.toLowerCase(), u]));
      for (const { title } of this.q.searchPeoplePages.all(teamId, likeArg('@' + q))) {
        const handle = title.slice(1);
        if (!people.has(handle)) people.set(handle, { handle, name: null, color: hue(handle) });
      }
      return [...people.values()].slice(0, 8);
    }
    return this.q.searchPages.all(teamId, like);
  }
}
