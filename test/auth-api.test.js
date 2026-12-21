import assert from 'node:assert/strict';
import { test } from 'node:test';
import WebSocket from 'ws';
import { hashPassword, verifyPassword } from '../server/auth.js';
import { createApp } from '../server/index.js';
import { uid } from '../shared/parse.js';

async function startTestServer() {
  const app = createApp({ dbFile: ':memory:', enableRateLimit: false });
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

  async req(method, path, body) {
    const headers = {};
    if (this.cookie) headers.cookie = this.cookie;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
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

  get(path) { return this.req('GET', path); }
  post(path, body) { return this.req('POST', path, body); }
}

test('scrypt password hashing verifies correct password and rejects wrong ones', async () => {
  const h1 = await hashPassword('super-secret-pass');
  const h2 = await hashPassword('super-secret-pass');
  assert.notEqual(h1, h2, 'each hash should use a unique random salt');
  assert.ok(h1.startsWith('scrypt$'));
  assert.equal(await verifyPassword('super-secret-pass', h1), true);
  assert.equal(await verifyPassword('wrong-password', h1), false);
  assert.equal(await verifyPassword('super-secret-pass', 'malformed'), false);
});

test('full auth lifecycle: register, session cookie, login, password change, logout', async () => {
  const { app, baseUrl } = await startTestServer();
  try {
    const c = new Client(baseUrl);

    // Healthcheck works without auth
    const health = await c.get('/healthz');
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);

    // Protected route rejects unauthenticated requests
    const unauth = await c.get('/api/pages');
    assert.equal(unauth.status, 401);

    // Reject weak password
    const weak = await c.post('/api/auth/register', {
      name: 'Alice',
      email: 'alice@studio.dev',
      password: 'short',
      teamName: 'Studio',
    });
    assert.equal(weak.status, 400);

    // Register succeeds and sets HttpOnly session cookie
    const reg = await c.post('/api/auth/register', {
      name: 'Alice Walker',
      email: 'alice@studio.dev',
      password: 'correct-horse-battery',
      teamName: 'Studio One',
    });
    assert.equal(reg.status, 201);
    assert.equal(reg.data.user.email, 'alice@studio.dev');
    assert.equal(reg.data.activeTeam.name, 'Studio One');
    assert.equal(reg.data.user.password_hash, undefined, 'password hash must never leak');
    assert.ok(reg.headers.get('set-cookie').includes('HttpOnly'));

    // Authenticated pages read succeeds
    const pages = await c.get('/api/pages');
    assert.equal(pages.status, 200);
    assert.ok(pages.data.some((p) => p.title === 'Team Handbook'));

    // Second session logs in
    const c2 = new Client(baseUrl);
    const badLogin = await c2.post('/api/auth/login', {
      email: 'alice@studio.dev',
      password: 'wrong-password',
    });
    assert.equal(badLogin.status, 401);

    const login = await c2.post('/api/auth/login', {
      email: 'ALICE@studio.dev',
      password: 'correct-horse-battery',
    });
    assert.equal(login.status, 200);

    // Changing password revokes other sessions (c2) while keeping current (c)
    const pwRes = await c.post('/api/auth/password', {
      currentPassword: 'correct-horse-battery',
      newPassword: 'new-strong-password',
    });
    assert.equal(pwRes.status, 200);

    const c2After = await c2.get('/api/pages');
    assert.equal(c2After.status, 401, 'other sessions must be invalidated on password change');

    const cAfter = await c.get('/api/pages');
    assert.equal(cAfter.status, 200, 'current session stays valid');

    // Logout clears session
    await c.post('/api/auth/logout', {});
    const afterLogout = await c.get('/api/pages');
    assert.equal(afterLogout.status, 401);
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
      password: 'password1234',
      teamName: 'Team Alpha',
    });

    await bob.post('/api/auth/register', {
      name: 'Bob',
      email: 'bob@beta.dev',
      password: 'password1234',
      teamName: 'Team Beta',
    });

    // Alice creates a page in Team Alpha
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

    // Public invite preview shows team name
    const preview = await new Client(baseUrl).get(`/api/invites/preview?token=${inv.data.token}`);
    assert.equal(preview.status, 200);
    assert.equal(preview.data.teamName, 'Team Alpha');

    // Bob accepts the invite and switches to Team Alpha
    const joined = await bob.post('/api/invites/accept', { token: inv.data.token });
    assert.equal(joined.status, 200);
    assert.equal(joined.data.activeTeam.name, 'Team Alpha');
    assert.equal(joined.data.teams.length, 2);

    // Now Bob CAN read Team Alpha's page
    const bobRead = await bob.get(`/api/page?id=${alphaPageId}`);
    assert.equal(bobRead.status, 200);

    // Authenticated WebSocket sync between Alice and Bob in Team Alpha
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
