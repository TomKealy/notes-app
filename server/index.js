import http from 'node:http';
import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import {
  INVITE_TTL_MS,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  clearSessionCookie,
  createAccountLockout,
  createRateLimiter,
  generateToken,
  hashPassword,
  hashToken,
  normalizeEmail,
  parseCookies,
  sessionCookie,
  summarizeUserAgent,
  validatePassword,
  verifyPassword,
} from './auth.js';
import { AppError, openStore } from './store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_BODY_BYTES = 64 * 1024;
const MAX_WS_PAYLOAD_BYTES = 32 * 1024;
const MAX_WS_CONNS_PER_USER = 20;

// Pre-computed valid scrypt hash (N=32768) used for constant-time fallback when an email is not found.
const DUMMY_PASSWORD_HASH =
  'scrypt$32768$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

const STATIC_DIRS = {
  '/shared/': path.join(ROOT, 'shared'),
  '/': path.join(ROOT, 'public'),
};

function isHttpsRequest(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  return proto === 'https' || process.env.FORCE_SECURE_COOKIE === '1';
}

function clientIp(req) {
  const fwd = req.headers['fly-client-ip'] || req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

function sameOriginCheck(req) {
  // Block cross-site browser requests via Fetch Metadata headers when present.
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return false;
  }
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const checkUrl = (raw) => {
    if (!raw) return true;
    if (!host) return false;
    try {
      return new URL(raw).host.toLowerCase() === String(host).split(',')[0].trim().toLowerCase();
    } catch {
      return false;
    }
  };
  if (req.headers.origin && !checkUrl(req.headers.origin)) return false;
  if (!req.headers.origin && req.headers.referer && !checkUrl(req.headers.referer)) return false;
  return true;
}

function isJsonContentType(req) {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  return ct.startsWith('application/json');
}

function securityHeaders(req) {
  const headers = {
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'same-origin',
    'cross-origin-opener-policy': 'same-origin',
    'permissions-policy': 'camera=(), microphone=(), geolocation=()',
    'content-security-policy': [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com data:",
      "img-src 'self' data:",
      "connect-src 'self' ws: wss:",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; '),
  };
  if (isHttpsRequest(req)) {
    headers['strict-transport-security'] = 'max-age=31536000; includeSubDomains';
  }
  return headers;
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw new AppError('too_large', 'Request body too large.', 413);
    chunks.push(chunk);
  }
  if (!total) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new AppError('bad', 'Invalid JSON body.', 400);
  }
}

function sessionPayload(session, store) {
  if (!session) return { user: null, teams: [], activeTeam: null };
  const activeTeam = session.activeTeam;
  const mem = activeTeam ? store.membership(activeTeam.id, session.user.id) : null;
  return {
    user: {
      ...session.user,
      handle: mem?.handle ?? null,
      role: mem?.role ?? null,
    },
    teams: session.teams,
    activeTeam,
  };
}

export function createApp({ dbFile = ':memory:', enableRateLimit = true } = {}) {
  if (dbFile !== ':memory:') {
    mkdirSync(path.dirname(dbFile), { recursive: true });
  }
  const store = openStore(dbFile);

  // Separate limiters for each abuse surface
  const registerLimiter = createRateLimiter({ windowMs: 60 * 60 * 1000, max: 12 });
  const loginIpLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 25 });
  const passwordLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 10 });
  const loginLockout = createAccountLockout({ maxFailures: 5, lockMs: 5 * 60 * 1000 });

  function getSessionFromReq(req) {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[SESSION_COOKIE];
    if (!token) return null;
    return store.getSession(hashToken(token));
  }

  function requireAuth(req) {
    const session = getSessionFromReq(req);
    if (!session) throw new AppError('unauthenticated', 'Please sign in to continue.', 401);
    return session;
  }

  function requireTeam(req) {
    const session = requireAuth(req);
    if (!session.activeTeam) throw new AppError('no_team', 'Create or join a workspace first.', 400);
    return { session, teamId: session.activeTeam.id };
  }

  function send(req, res, status, body, extraHeaders = {}) {
    const json = typeof body !== 'string';
    res.writeHead(status, {
      ...securityHeaders(req),
      'content-type': json ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    });
    res.end(json ? JSON.stringify(body) : body);
  }

  async function serveStatic(req, pathname, res) {
    const cleanPath = pathname.startsWith('/invite/') ? '/' : pathname;
    const prefix = cleanPath.startsWith('/shared/') ? '/shared/' : '/';
    const base = STATIC_DIRS[prefix];
    const rel = cleanPath === '/' ? 'index.html' : decodeURIComponent(cleanPath.slice(prefix.length));
    const file = path.resolve(base, rel);
    if (!file.startsWith(base + path.sep)) return send(req, res, 404, 'Not found');
    try {
      const body = await readFile(file);
      res.writeHead(200, {
        ...securityHeaders(req),
        'content-type': TYPES[path.extname(file)] || 'application/octet-stream',
        'cache-control': 'no-cache',
      });
      res.end(body);
    } catch {
      send(req, res, 404, 'Not found');
    }
  }

  // ---------- WebSocket state ----------

  const conns = new Set();
  let nextCid = 1;

  const emit = (c, msg) => c.ws.readyState === 1 && c.ws.send(JSON.stringify(msg));

  const broadcastTeam = (teamId, msg) => {
    const data = JSON.stringify(msg);
    for (const c of conns) {
      if (c.teamId === teamId && c.user && c.ws.readyState === 1) c.ws.send(data);
    }
  };

  function presence(teamId) {
    if (!teamId) return;
    broadcastTeam(teamId, {
      t: 'presence',
      online: [...conns]
        .filter((c) => c.teamId === teamId && c.user)
        .map((c) => ({ cid: c.cid, userId: c.user.id, pageId: c.pageId, blockId: c.blockId })),
    });
  }

  function broadcastTeamUsers(teamId) {
    if (!teamId) return;
    broadcastTeam(teamId, { t: 'users', users: store.teamUsers(teamId) });
  }

  function dropSessionSockets(tokenHash) {
    for (const c of conns) {
      if (c.tokenHash === tokenHash) c.ws.close(4401, 'Signed out');
    }
  }

  function dropUserSockets(userId, exceptTokenHash = null) {
    for (const c of conns) {
      if (c.user?.id === userId && c.tokenHash !== exceptTokenHash) {
        c.ws.close(4401, 'Session revoked');
      }
    }
  }

  function assertUnlocked(c, ids) {
    for (const o of conns) {
      if (o !== c && o.teamId === c.teamId && o.user && ids.includes(o.blockId)) {
        throw new AppError('locked', `${o.user.name} is editing that line`);
      }
    }
  }

  function changed(teamId, { upserts = [], deletes = [], linked = new Set() }, by) {
    broadcastTeam(teamId, { t: 'blocks', by, upserts, deletes, linked: [...linked] });
  }

  function enforceLimiter(limiter, key) {
    if (!enableRateLimit) return;
    const res = limiter.check(key);
    if (!res.allowed) {
      throw new AppError('rate_limited', `Too many attempts. Please wait ${res.retryAfterSec}s and try again.`, 429);
    }
  }

  function issueSession(req, userId, activeTeamId) {
    const rawToken = generateToken(32);
    const tokenHash = hashToken(rawToken);
    store.createSession(userId, activeTeamId, tokenHash, SESSION_TTL_MS, {
      userAgent: summarizeUserAgent(req.headers['user-agent']),
      ip: clientIp(req),
    });
    return { rawToken, tokenHash, session: store.getSession(tokenHash) };
  }

  // ---------- HTTP API routes ----------

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    const method = req.method || 'GET';

    if (pathname === '/healthz') {
      return send(req, res, 200, { ok: true });
    }

    if (!pathname.startsWith('/api/')) {
      if (method !== 'GET' && method !== 'HEAD') return send(req, res, 405, 'Method not allowed');
      return serveStatic(req, pathname, res);
    }

    // Defense-in-depth CSRF protection for all state-changing API calls.
    if (method !== 'GET' && method !== 'HEAD') {
      if (!sameOriginCheck(req)) {
        return send(req, res, 403, { error: 'Cross-origin request blocked.', code: 'csrf' });
      }
      if (!isJsonContentType(req)) {
        return send(req, res, 415, { error: 'Content-Type must be application/json.', code: 'unsupported_media_type' });
      }
    }

    const ip = clientIp(req);

    try {
      // ----- Auth routes -----
      if (method === 'GET' && pathname === '/api/auth/me') {
        const session = getSessionFromReq(req);
        return send(req, res, 200, sessionPayload(session, store));
      }

      if (method === 'GET' && pathname === '/api/auth/sessions') {
        const session = requireAuth(req);
        return send(req, res, 200, {
          sessions: store.listUserSessions(session.user.id, session.tokenHash),
          audit: store.recentAudit(session.user.id, 10),
        });
      }

      if (method === 'POST' && pathname === '/api/auth/sessions/revoke') {
        const session = requireAuth(req);
        const body = await readJsonBody(req);
        const revokedHash = store.deleteSessionById(session.user.id, String(body.id ?? ''));
        if (revokedHash) {
          dropSessionSockets(revokedHash);
          store.recordAudit({ userId: session.user.id, action: 'session_revoked', ip });
        }
        return send(req, res, 200, {
          ok: true,
          sessions: store.listUserSessions(session.user.id, session.tokenHash),
        });
      }

      if (method === 'POST' && pathname === '/api/auth/register') {
        enforceLimiter(registerLimiter, ip);
        const body = await readJsonBody(req);
        const name = String(body.name ?? '').trim();
        const email = normalizeEmail(body.email);
        if (!name) throw new AppError('bad', 'Please enter your name.');
        if (!email) throw new AppError('bad', 'Please enter a valid email address.');
        const pwErr = validatePassword(body.password, { email, name });
        if (pwErr) throw new AppError('bad', pwErr);

        const inviteToken = String(body.inviteToken ?? '').trim();
        const teamName = String(body.teamName ?? '').trim();
        let inviteHash = null;
        if (inviteToken) {
          inviteHash = hashToken(inviteToken);
          if (!store.inspectInvite(inviteHash)) {
            throw new AppError('invalid_invite', 'That invite link is invalid or has expired.', 404);
          }
        } else if (!teamName) {
          throw new AppError('bad', 'Please enter a workspace name.');
        }

        const passwordHash = await hashPassword(body.password, { email, name });
        const user = store.createUser({ email, passwordHash, name });
        let team;
        if (inviteHash) {
          ({ team } = store.redeemInvite(inviteHash, user.id));
          broadcastTeamUsers(team.id);
          store.recordAudit({ userId: user.id, teamId: team.id, action: 'invite_redeemed', ip, detail: team.name });
        } else {
          ({ team } = store.createTeam({ name: teamName, userId: user.id, seedWelcome: true }));
        }

        const { rawToken, session } = issueSession(req, user.id, team.id);
        store.recordAudit({ userId: user.id, teamId: team.id, action: 'register', ip, detail: summarizeUserAgent(req.headers['user-agent']) });

        return send(req, res, 201, { ...sessionPayload(session, store), isNewUser: true }, {
          'set-cookie': sessionCookie(rawToken, { secure: isHttpsRequest(req) }),
        });
      }

      if (method === 'POST' && pathname === '/api/auth/login') {
        enforceLimiter(loginIpLimiter, ip);
        const body = await readJsonBody(req);
        const email = normalizeEmail(body.email);
        const lockKey = email || `bad:${ip}`;

        if (enableRateLimit) {
          const lock = loginLockout.isLocked(lockKey);
          if (lock.locked) {
            throw new AppError('locked_out', `Too many failed sign-in attempts. Try again in ${Math.ceil(lock.retryAfterSec / 60)} min.`, 429);
          }
        }

        const password = String(body.password ?? '');
        const authUser = email ? store.userAuthByEmail(email) : null;
        const ok = await verifyPassword(password, authUser ? authUser.password_hash : DUMMY_PASSWORD_HASH);
        if (!authUser || !ok) {
          if (enableRateLimit) loginLockout.recordFailure(lockKey);
          if (authUser) store.recordAudit({ userId: authUser.id, action: 'login_failed', ip });
          throw new AppError('invalid_credentials', 'Incorrect email or password.', 401);
        }

        loginLockout.recordSuccess(lockKey);

        let targetTeamId = null;
        const inviteToken = String(body.inviteToken ?? '').trim();
        if (inviteToken) {
          const { team } = store.redeemInvite(hashToken(inviteToken), authUser.id);
          targetTeamId = team.id;
          broadcastTeamUsers(team.id);
          store.recordAudit({ userId: authUser.id, teamId: team.id, action: 'invite_redeemed', ip, detail: team.name });
        } else {
          const teams = store.userTeams(authUser.id);
          targetTeamId = teams[0]?.id ?? null;
        }

        const { rawToken, session } = issueSession(req, authUser.id, targetTeamId);
        store.recordAudit({ userId: authUser.id, teamId: targetTeamId, action: 'login', ip, detail: summarizeUserAgent(req.headers['user-agent']) });

        return send(req, res, 200, sessionPayload(session, store), {
          'set-cookie': sessionCookie(rawToken, { secure: isHttpsRequest(req) }),
        });
      }

      if (method === 'POST' && pathname === '/api/auth/logout') {
        const session = getSessionFromReq(req);
        if (session) {
          store.deleteSession(session.tokenHash);
          dropSessionSockets(session.tokenHash);
          store.recordAudit({ userId: session.user.id, action: 'logout', ip });
        }
        return send(req, res, 200, { ok: true }, {
          'set-cookie': clearSessionCookie({ secure: isHttpsRequest(req) }),
        });
      }

      if (method === 'POST' && pathname === '/api/auth/logout-all') {
        const session = requireAuth(req);
        store.deleteUserSessions(session.user.id);
        dropUserSockets(session.user.id);
        store.recordAudit({ userId: session.user.id, action: 'logout_all', ip });
        return send(req, res, 200, { ok: true }, {
          'set-cookie': clearSessionCookie({ secure: isHttpsRequest(req) }),
        });
      }

      if (method === 'POST' && pathname === '/api/auth/profile') {
        const session = requireAuth(req);
        const body = await readJsonBody(req);
        const updated = store.updateUserName(session.user.id, body.name);
        for (const t of session.teams) broadcastTeamUsers(t.id);
        const fresh = store.getSession(session.tokenHash);
        return send(req, res, 200, { ...sessionPayload(fresh, store), user: { ...updated, handle: fresh.activeTeam?.handle ?? null } });
      }

      if (method === 'POST' && pathname === '/api/auth/password') {
        const session = requireAuth(req);
        enforceLimiter(passwordLimiter, session.user.id);
        const body = await readJsonBody(req);
        const authUser = store.userAuthById(session.user.id);
        const ok = await verifyPassword(String(body.currentPassword ?? ''), authUser.password_hash);
        if (!ok) throw new AppError('invalid_credentials', 'Current password is incorrect.', 401);

        const pwErr = validatePassword(body.newPassword, { email: authUser.email, name: authUser.name });
        if (pwErr) throw new AppError('bad', pwErr);

        const newHash = await hashPassword(body.newPassword, { email: authUser.email, name: authUser.name });
        store.updateUserPassword(session.user.id, newHash);

        // Rotate current session token and invalidate all other sessions & sockets.
        const { rawToken, tokenHash: rotatedHash } = issueSession(req, session.user.id, session.activeTeam?.id ?? null);
        store.deleteUserSessions(session.user.id, rotatedHash);
        dropUserSockets(session.user.id, rotatedHash);
        store.recordAudit({ userId: session.user.id, action: 'password_changed', ip });

        return send(req, res, 200, { ok: true }, {
          'set-cookie': sessionCookie(rawToken, { secure: isHttpsRequest(req) }),
        });
      }

      // ----- Invite preview (public) -----
      if (method === 'GET' && pathname === '/api/invites/preview') {
        const token = url.searchParams.get('token') || '';
        const inv = token ? store.inspectInvite(hashToken(token)) : null;
        if (!inv) throw new AppError('invalid_invite', 'This invite link is invalid or has expired.', 404);
        return send(req, res, 200, {
          teamName: inv.team_name,
          inviterName: inv.inviter_name || 'A teammate',
          expiresAt: inv.expires_at,
        });
      }

      // ----- Teams & invites (authenticated) -----
      if (method === 'POST' && pathname === '/api/teams') {
        const session = requireAuth(req);
        const body = await readJsonBody(req);
        const { team } = store.createTeam({ name: body.name, userId: session.user.id, seedWelcome: true });
        store.setSessionTeam(session.tokenHash, session.user.id, team.id);
        const fresh = store.getSession(session.tokenHash);
        return send(req, res, 201, sessionPayload(fresh, store));
      }

      if (method === 'POST' && pathname === '/api/teams/switch') {
        const session = requireAuth(req);
        const body = await readJsonBody(req);
        store.setSessionTeam(session.tokenHash, session.user.id, String(body.teamId ?? ''));
        const fresh = store.getSession(session.tokenHash);
        return send(req, res, 200, sessionPayload(fresh, store));
      }

      if (method === 'POST' && pathname === '/api/teams/rename') {
        const { session, teamId } = requireTeam(req);
        const mem = store.membership(teamId, session.user.id);
        if (mem?.role !== 'owner') throw new AppError('forbidden', 'Only a workspace owner can rename the workspace.', 403);
        const body = await readJsonBody(req);
        store.renameTeam(teamId, body.name);
        const fresh = store.getSession(session.tokenHash);
        return send(req, res, 200, sessionPayload(fresh, store));
      }

      if (method === 'GET' && pathname === '/api/teams/invites') {
        const { teamId } = requireTeam(req);
        return send(req, res, 200, { invites: store.listInvites(teamId) });
      }

      if (method === 'POST' && pathname === '/api/teams/invites') {
        const { session, teamId } = requireTeam(req);
        const body = await readJsonBody(req);
        const rawToken = generateToken(24);
        const invite = store.createInvite(
          teamId,
          session.user.id,
          hashToken(rawToken),
          rawToken.slice(0, 6),
          { maxUses: body.maxUses ?? null, ttlMs: INVITE_TTL_MS },
        );
        store.recordAudit({ userId: session.user.id, teamId, action: 'invite_created', ip });
        const proto = isHttpsRequest(req) ? 'https' : 'http';
        const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
        return send(req, res, 201, {
          invite,
          token: rawToken,
          url: `${proto}://${host}/invite/${rawToken}`,
        });
      }

      if (method === 'POST' && pathname === '/api/teams/invites/revoke') {
        const { session, teamId } = requireTeam(req);
        const body = await readJsonBody(req);
        store.revokeInvite(teamId, String(body.id ?? ''));
        store.recordAudit({ userId: session.user.id, teamId, action: 'invite_revoked', ip });
        return send(req, res, 200, { ok: true, invites: store.listInvites(teamId) });
      }

      if (method === 'POST' && pathname === '/api/invites/accept') {
        const session = requireAuth(req);
        const body = await readJsonBody(req);
        const token = String(body.token ?? '').trim();
        if (!token) throw new AppError('bad', 'Missing invite token.');
        const { team } = store.redeemInvite(hashToken(token), session.user.id);
        store.setSessionTeam(session.tokenHash, session.user.id, team.id);
        broadcastTeamUsers(team.id);
        store.recordAudit({ userId: session.user.id, teamId: team.id, action: 'invite_redeemed', ip, detail: team.name });
        const fresh = store.getSession(session.tokenHash);
        return send(req, res, 200, sessionPayload(fresh, store));
      }

      // ----- Team-scoped read endpoints -----
      if (method === 'GET' && pathname === '/api/page') {
        const { session, teamId } = requireTeam(req);
        const id = url.searchParams.get('id');
        const page = id
          ? store.page(teamId, id)
          : store.ensurePage(teamId, url.searchParams.get('title'), session.user.id);
        if (!page) throw new AppError('missing', 'Page not found', 404);
        return send(req, res, 200, store.pageView(teamId, page));
      }

      if (method === 'GET' && pathname === '/api/pages') {
        const { teamId } = requireTeam(req);
        return send(req, res, 200, store.pages(teamId));
      }

      if (method === 'GET' && pathname === '/api/activity') {
        const { teamId } = requireTeam(req);
        return send(req, res, 200, store.activity(teamId));
      }

      if (method === 'GET' && pathname === '/api/users') {
        const { teamId } = requireTeam(req);
        return send(req, res, 200, store.teamUsers(teamId));
      }

      if (method === 'GET' && pathname === '/api/search') {
        const { teamId } = requireTeam(req);
        return send(req, res, 200, store.search(teamId, url.searchParams.get('q'), url.searchParams.get('kind')));
      }

      return send(req, res, 404, { error: 'Not found', code: 'not_found' });
    } catch (err) {
      if (err instanceof AppError) {
        return send(req, res, err.status || 400, { error: err.message, code: err.code });
      }
      console.error(err);
      return send(req, res, 500, { error: 'Something went wrong.', code: 'server' });
    }
  });

  // Protect against Slowloris / hanging connections.
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 65_000;

  // ---------- WebSocket: authenticated, team-scoped & bounded ----------

  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: MAX_WS_PAYLOAD_BYTES });

  const wsHandlers = {
    open(c, m) {
      if (m.pageId && !store.page(c.teamId, m.pageId)) return;
      c.pageId = m.pageId ?? null;
      c.blockId = null;
      presence(c.teamId);
    },
    focus(c, m) {
      if (m.blockId) {
        if (!store.block(c.teamId, m.blockId)) return;
        assertUnlocked(c, [m.blockId]);
      }
      c.blockId = m.blockId ?? null;
      presence(c.teamId);
    },
    insert(c, m) {
      const blocks = Array.isArray(m.blocks) ? m.blocks.slice(0, 300) : [];
      changed(c.teamId, store.insertBlocks(c.teamId, m.pageId, m.afterId ?? null, blocks, c.user.id), c.cid);
    },
    update(c, m) {
      assertUnlocked(c, [m.id]);
      changed(c.teamId, store.updateBlock(c.teamId, m.id, m.patch ?? {}, c.user.id), c.cid);
    },
    delete(c, m) {
      const ids = Array.isArray(m.ids) ? m.ids.slice(0, 300) : [];
      assertUnlocked(c, ids);
      changed(c.teamId, store.deleteBlocks(c.teamId, ids), c.cid);
    },
    rename(c, m) {
      const result = store.renamePage(c.teamId, m.pageId, m.title, c.user.id);
      broadcastTeam(c.teamId, { t: 'page', page: result.page });
      changed(c.teamId, result, c.cid);
    },
    deletePage(c, m) {
      const result = store.deletePage(c.teamId, m.pageId);
      broadcastTeam(c.teamId, { t: 'pageDeleted', pageId: m.pageId });
      changed(c.teamId, result, c.cid);
    },
  };

  wss.on('connection', (ws, req) => {
    if (!sameOriginCheck(req)) {
      ws.close(4403, 'Forbidden origin');
      return;
    }
    const session = getSessionFromReq(req);
    if (!session || !session.activeTeam) {
      ws.close(4401, 'Unauthorized');
      return;
    }

    // Prevent single-user connection flooding.
    let userConns = 0;
    for (const existing of conns) if (existing.user?.id === session.user.id) userConns++;
    if (userConns >= MAX_WS_CONNS_PER_USER) {
      ws.close(4429, 'Too many open connections');
      return;
    }

    const teamId = session.activeTeam.id;
    const mem = store.membership(teamId, session.user.id);
    const c = {
      ws,
      cid: nextCid++,
      tokenHash: session.tokenHash,
      user: { ...session.user, handle: mem?.handle ?? null, role: mem?.role ?? null },
      teamId,
      pageId: null,
      blockId: null,
      alive: true,
      msgCount: 0,
      msgWindowStart: Date.now(),
    };
    conns.add(c);

    emit(c, { t: 'welcome', cid: c.cid, user: c.user, team: session.activeTeam });
    emit(c, { t: 'users', users: store.teamUsers(teamId) });
    presence(teamId);

    ws.on('pong', () => { c.alive = true; });
    ws.on('message', (raw) => {
      // Per-socket message rate cap (120 messages per 10s)
      const now = Date.now();
      if (now - c.msgWindowStart > 10_000) {
        c.msgWindowStart = now;
        c.msgCount = 0;
      }
      if (++c.msgCount > 120) {
        emit(c, { t: 'error', code: 'rate_limited', message: 'Slow down — too many edits at once.' });
        return;
      }

      let m;
      try { m = JSON.parse(raw); } catch { return; }
      if (!m || typeof m !== 'object') return;
      const handler = Object.hasOwn(wsHandlers, m.t) ? wsHandlers[m.t] : null;
      if (!handler) return;
      try {
        handler(c, m);
      } catch (err) {
        emit(c, {
          t: 'error',
          code: err.code ?? 'server',
          message: err instanceof AppError ? err.message : 'Something went wrong',
          about: m,
        });
        if (!(err instanceof AppError)) console.error(err);
      }
    });
    ws.on('close', () => {
      conns.delete(c);
      presence(c.teamId);
    });
  });

  const pingInterval = setInterval(() => {
    for (const c of conns) {
      if (!c.alive) { c.ws.terminate(); continue; }
      c.alive = false;
      c.ws.ping();
    }
  }, 15_000);
  pingInterval.unref();

  const pruneInterval = setInterval(() => {
    try { store.pruneExpiredSessions(); } catch {}
  }, 60 * 60 * 1000);
  pruneInterval.unref();

  function shutdown() {
    clearInterval(pingInterval);
    clearInterval(pruneInterval);
    for (const c of conns) c.ws.close(1001, 'Server shutting down');
    return new Promise((resolve) => {
      wss.close(() => {
        server.close(() => {
          try { store.close(); } catch {}
          resolve();
        });
      });
    });
  }

  return { server, wss, store, shutdown };
}

// Start server when run directly as main entry point.
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const PORT = Number(process.env.PORT) || 3000;
  const HOST = process.env.HOST || '0.0.0.0';
  const DB_FILE = process.env.DB_FILE || path.join(ROOT, 'data', 'notes.db');
  const app = createApp({ dbFile: DB_FILE });

  app.server.listen(PORT, HOST, () => {
    console.log(`Leafnotes running at http://${HOST}:${PORT}  (data: ${path.relative(ROOT, DB_FILE) || DB_FILE})`);
  });

  let shuttingDown = false;
  const onSignal = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${sig}, shutting down gracefully...`);
    await app.shutdown();
    process.exit(0);
  };
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  process.on('SIGINT', () => onSignal('SIGINT'));
}
