import assert from 'node:assert/strict';
import { test } from 'node:test';
import WebSocket from 'ws';
import { hashPassword, validatePassword, verifyPassword } from '../server/auth.js';
import { createApp } from '../server/index.js';
import { uid } from '../shared/parse.js';

async function startTestServer({ enableRateLimit = false } = {}) {
  const app = createApp({ dbFile: ':memory:', enableRateLimit });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  return { app, baseUrl, wsUrl };
}

class Client {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.cookie = '';
  }

  async req(method, path, body, extraHeaders = {}) {
    const headers = { ...extraHeaders };
    if (this.cookie) headers.cookie = this.cookie;
    if (body !== undefined && !headers['content-type']) headers['content-type'] = 'application/json';
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const pair = setCookie.split(';')[0];
      const val = pair.slice(pair.indexOf('=') + 1);
      this.cookie = val ? pair : '';
    }
    const data = await res.json().catch(() => null);
    return { status: res.status, data, headers: res.headers };
  }

  get(path, extraHeaders) { return this.req('GET', path, undefined, extraHeaders); }
  post(path, body, extraHeaders) { return this.req('POST', path, body, extraHeaders); }
}

test('scrypt password hashing & policy enforce strength and constant-time verify', async () => {
  assert.ok(validatePassword('password123'), 'common passwords must be rejected');
  assert.ok(validatePassword('abcdefgh'), '8-11 char letters-only passwords must be rejected');
  assert.ok(validatePassword('alice2026!', { email: 'alice@studio.dev' }), 'email-containing passwords must be rejected');
  assert.equal(validatePassword('correct-horse-battery'), null, '12+ char passphrases allowed');
  assert.equal(validatePassword('s3cure99'), null, '8+ char mixed password allowed');

  const h1 = await hashPassword('super-secret-pass');
  const h2 = await hashPassword('super-secret-pass');
  assert.notEqual(h1, h2, 'each hash should use a unique random salt');
  assert.ok(h1.startsWith('scrypt$32768$'));
  assert.equal(await verifyPassword('super-secret-pass', h1), true);
  assert.equal(await verifyPassword('wrong-password', h1), false);
  assert.equal(await verifyPassword('super-secret-pass', 'malformed'), false);
});

test('CSRF checks block cross-site Sec-Fetch-Site and non-JSON POSTs', async () => {
  const { app, baseUrl } = await startTestServer();
  try {
    const c = new Client(baseUrl);
    const badCt = await c.post('/api/auth/login', 'email=a@b.com', { 'content-type': 'application/x-www-form-urlencoded' });
    assert.equal(badCt.status, 415);

    const crossSite = await c.post('/api/auth/login', { email: 'a@b.com', password: 'x' }, { 'sec-fetch-site': 'cross-site' });
    assert.equal(crossSite.status, 403);
  } finally {
    await app.shutdown();
  }
});

test('account lockout blocks brute-force login attempts after 5 failures', async () => {
  const { app, baseUrl } = await startTestServer({ enableRateLimit: true });
  try {
    const c = new Client(baseUrl);
    await c.post('/api/auth/register', {
      name: 'Alice',
      email: 'alice@lockout.dev',
      password: 'correct-horse-battery',
      teamName: 'Lockout Studio',
    });

    const attacker = new Client(baseUrl);
    for (let i = 0; i < 5; i++) {
      const r = await attacker.post('/api/auth/login', { email: 'alice@lockout.dev', password: 'wrong-password-1' });
      assert.equal(r.status, 401);
    }
    const locked = await attacker.post('/api/auth/login', { email: 'alice@lockout.dev', password: 'correct-horse-battery' });
    assert.equal(locked.status, 429);
    assert.equal(locked.data.code, 'locked_out');
  } finally {
    await app.shutdown();
  }
});

test('full auth lifecycle: register, session listing/revocation, password rotation, logout', async () => {
  const { app, baseUrl } = await startTestServer();
  try {
    const c = new Client(baseUrl);

    const health = await c.get('/healthz');
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);

    const unauth = await c.get('/api/pages');
    assert.equal(unauth.status, 401);

    const reg = await c.post('/api/auth/register', {
      name: 'Alice Walker',
      email: 'alice@studio.dev',
      password: 'correct-horse-battery',
      teamName: 'Studio One',
    });
    assert.equal(reg.status, 201);
    assert.equal(reg.data.isNewUser, true);
    assert.equal(reg.data.user.email, 'alice@studio.dev');
    assert.equal(reg.data.activeTeam.name, 'Studio One');
    assert.equal(reg.data.user.password_hash, undefined, 'password hash must never leak');
    assert.ok(reg.headers.get('set-cookie').includes('HttpOnly'));

    const pages = await c.get('/api/pages');
    assert.equal(pages.status, 200);
    assert.ok(pages.data.some((p) => p.title === 'Getting Started'));

    // Second device logs in
    const c2 = new Client(baseUrl);
    const login = await c2.post('/api/auth/login', {
      email: 'ALICE@studio.dev',
      password: 'correct-horse-battery',
    });
    assert.equal(login.status, 200);

    // List active sessions and revoke the second device individually
    const sessList = await c.get('/api/auth/sessions');
    assert.equal(sessList.status, 200);
    assert.equal(sessList.data.sessions.length, 2);
    const other = sessList.data.sessions.find((s) => !s.current);
    assert.ok(other);
    const rev = await c.post('/api/auth/sessions/revoke', { id: other.id });
    assert.equal(rev.status, 200);
    assert.equal((await c2.get('/api/pages')).status, 401, 'revoked session must lose access');

    // Re-login c2, then change password on c: rotates c's cookie & revokes c2
    await c2.post('/api/auth/login', { email: 'alice@studio.dev', password: 'correct-horse-battery' });
    const oldCookie = c.cookie;
    const pwRes = await c.post('/api/auth/password', {
      currentPassword: 'correct-horse-battery',
      newPassword: 'new-strong-password',
    });
    assert.equal(pwRes.status, 200);
    assert.notEqual(c.cookie, oldCookie, 'session cookie must rotate on password change');

    assert.equal((await c2.get('/api/pages')).status, 401, 'other sessions invalidated on password change');
    assert.equal((await c.get('/api/pages')).status, 200, 'rotated current session stays valid');

    // Logout clears session
    await c.post('/api/auth/logout', {});
    assert.equal((await c.get('/api/pages')).status, 401);
  } finally {
    await app.shutdown();
  }
});

test('team isolation, invites, and authenticated WebSockets', async () => {
  const { app, baseUrl, wsUrl } = await startTestServer();
  try {
    const alice = new Client(baseUrl);
    const bob = new Client(baseUrl);

    await alice.post('/api/auth/register', {
      name: 'Alice',
      email: 'alice@alpha.dev',
      password: 'alpha-secure-pass',
      teamName: 'Team Alpha',
    });

    await bob.post('/api/auth/register', {
      name: 'Bob',
      email: 'bob@beta.dev',
      password: 'beta-secure-pass',
      teamName: 'Team Beta',
    });

    const alphaPage = await alice.get('/api/page?title=Secret%20Roadmap');
    assert.equal(alphaPage.status, 200);
    const alphaPageId = alphaPage.data.page.id;

    // Bob cannot read Alice's page by ID
    const bobPeek = await bob.get(`/api/page?id=${alphaPageId}`);
    assert.equal(bobPeek.status, 404);

    // Unauthenticated WebSocket is rejected with 4401
    const unauthWsCode = await new Promise((resolve) => {
      const ws = new WebSocket(wsUrl);
      ws.on('close', (code) => resolve(code));
    });
    assert.equal(unauthWsCode, 4401);

    // Alice creates an invite link for Team Alpha
    const inv = await alice.post('/api/teams/invites', {});
    assert.equal(inv.status, 201);
    assert.ok(inv.data.token);

    const preview = await new Client(baseUrl).get(`/api/invites/preview?token=${inv.data.token}`);
    assert.equal(preview.status, 200);
    assert.equal(preview.data.teamName, 'Team Alpha');

    const joined = await bob.post('/api/invites/accept', { token: inv.data.token });
    assert.equal(joined.status, 200);
    assert.equal(joined.data.activeTeam.name, 'Team Alpha');
    assert.equal(joined.data.teams.length, 2);

    const bobRead = await bob.get(`/api/page?id=${alphaPageId}`);
    assert.equal(bobRead.status, 200);

    const aliceWs = new WebSocket(wsUrl, { headers: { cookie: alice.cookie } });
    const bobWs = new WebSocket(wsUrl, { headers: { cookie: bob.cookie } });

    const waitMsg = (ws, pred) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS timeout')), 3000);
      const handler = (raw) => {
        const m = JSON.parse(raw);
        if (pred(m)) {
          clearTimeout(timer);
          ws.off('message', handler);
          resolve(m);
        }
      };
      ws.on('message', handler);
    });

    await Promise.all([
      waitMsg(aliceWs, (m) => m.t === 'welcome'),
      waitMsg(bobWs, (m) => m.t === 'welcome'),
    ]);

    const blockId = uid();
    const bobReceived = waitMsg(bobWs, (m) => m.t === 'blocks' && m.upserts.some((b) => b.id === blockId));
    aliceWs.send(JSON.stringify({
      t: 'insert',
      pageId: alphaPageId,
      afterId: null,
      blocks: [{ id: blockId, type: 'task', text: 'Ship v2 @bob' }],
    }));

    const syncMsg = await bobReceived;
    assert.equal(syncMsg.upserts[0].text, 'Ship v2 @bob');

    aliceWs.close();
    bobWs.close();
  } finally {
    await app.shutdown();
  }
});
