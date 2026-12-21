import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PAGE_LIMIT, linePrefix, refsOf, tokenize, uid } from '../shared/parse.js';
import { openStore } from '../server/store.js';

const fresh = () => openStore(':memory:');
const line = (text, extra = {}) => ({ id: uid(), type: 'text', text, ...extra });

function setupTeam(s, { email = 'tom@example.com', name = 'Tom Kealy', teamName = 'Acme' } = {}) {
  const user = s.createUser({ email, passwordHash: 'scrypt$test$hash', name });
  const { team, membership } = s.createTeam({ name: teamName, userId: user.id });
  return { user, team, membership };
}

test('tokenize finds links, mentions and refs with raw offsets', () => {
  const text = 'ask @Alex about [[Budget]] see ((abc123def)) mail@example.com';
  const kinds = tokenize(text).filter((t) => t.kind !== 'text').map((t) => [t.kind, t.value, text.slice(t.s, t.e)]);
  assert.deepEqual(kinds, [
    ['mention', 'alex', '@Alex'],
    ['link', 'Budget', '[[Budget]]'],
    ['ref', 'abc123def', '((abc123def))'],
  ]);
  assert.deepEqual(refsOf(text), { pages: ['@alex', 'Budget'], blocks: ['abc123def'] });
});

test('line prefixes become types', () => {
  assert.deepEqual(linePrefix('[] call the bank'), { type: 'task', text: 'call the bank', done: false });
  assert.deepEqual(linePrefix('[x] done'), { type: 'task', text: 'done', done: true });
  assert.equal(linePrefix('- milk').type, 'bullet');
  assert.equal(linePrefix('# Agenda').type, 'heading');
  assert.equal(linePrefix('#hashtag'), null);
});

test('linking creates team-scoped pages and backlinks, split by kind', () => {
  const s = fresh();
  const { user: tom, team, membership } = setupTeam(s);
  assert.equal(membership.handle, 'tom');
  assert.ok(s.q.pageByTitle.get(team.id, '@tom'), 'joining creates your person page');

  const meeting = s.ensurePage(team.id, 'Weekly sync', tom.id);
  const task = line('send the minutes @tom', { type: 'task' });
  s.insertBlocks(team.id, meeting.id, null, [line('[[2026-10-24]]', { type: 'heading' }), task], tom.id);

  const day = s.q.pageByTitle.get(team.id, '2026-10-24');
  assert.equal(day.kind, 'daily');
  assert.deepEqual(s.pageView(team.id, day).backlinks.map((b) => b.text), ['[[2026-10-24]]']);

  const person = s.pageView(team.id, s.q.pageByTitle.get(team.id, '@tom'));
  assert.deepEqual(person.backlinks.map((b) => [b.type, b.done]), [['task', false]]);

  const { linked } = s.updateBlock(team.id, task.id, { done: true }, tom.id);
  assert.ok(linked.has(person.page.id), 'ticking a task tells the person page to refresh');
});

test('second member with same first name gets a distinct team handle', () => {
  const s = fresh();
  const { team } = setupTeam(s, { email: 'sam1@example.com', name: 'Sam One' });
  const sam2 = s.createUser({ email: 'sam2@example.com', passwordHash: 'hash', name: 'Sam Two' });
  const mem2 = s.addMember(team.id, sam2.id);
  assert.equal(mem2.handle, 'sam2');
});

test('inserts keep order and renumber when gaps run out', () => {
  const s = fresh();
  const { user: u, team } = setupTeam(s);
  const p = s.ensurePage(team.id, 'Order', u.id);
  const first = line('first');
  const last = line('last');
  s.insertBlocks(team.id, p.id, null, [first, last], u.id);
  let after = first.id;
  for (let i = 0; i < 60; i++) {
    const b = line(`mid ${i}`);
    s.insertBlocks(team.id, p.id, after, [b], u.id);
    after = b.id;
  }
  const texts = s.pageView(team.id, p).blocks.map((b) => b.text);
  assert.equal(texts[0], 'first');
  assert.equal(texts.at(-1), 'last');
  assert.deepEqual(texts.slice(1, -1), Array.from({ length: 60 }, (_, i) => `mid ${i}`));
});

test('pages refuse to grow past the limit', () => {
  const s = fresh();
  const { user: u, team } = setupTeam(s);
  const p = s.ensurePage(team.id, 'Big', u.id);
  s.insertBlocks(team.id, p.id, null, Array.from({ length: PAGE_LIMIT }, () => line('x')), u.id);
  assert.throws(() => s.insertBlocks(team.id, p.id, null, [line('one more')], u.id), { code: 'full' });
});

test('renaming a page rewrites links to it', () => {
  const s = fresh();
  const { user: u, team } = setupTeam(s);
  const home = s.ensurePage(team.id, 'Home', u.id);
  const b = line('see [[Roadmap]] and [[roadmap]]');
  s.insertBlocks(team.id, home.id, null, [b], u.id);
  const roadmap = s.q.pageByTitle.get(team.id, 'Roadmap');
  const { upserts } = s.renamePage(team.id, roadmap.id, 'Plan 2027', u.id);
  assert.equal(upserts[0].text, 'see [[Plan 2027]] and [[Plan 2027]]');
  assert.equal(s.pageView(team.id, s.page(team.id, roadmap.id)).backlinks.length, 1);
  assert.throws(() => s.renamePage(team.id, roadmap.id, 'Home', u.id), { code: 'exists' });
});

test('page view resolves embedded block refs within the same team only', () => {
  const s = fresh();
  const { user: u1, team: t1 } = setupTeam(s, { email: 'a@example.com', name: 'Alice', teamName: 'Alpha' });
  const { user: u2, team: t2 } = setupTeam(s, { email: 'b@example.com', name: 'Bob', teamName: 'Beta' });

  const a = s.ensurePage(t1.id, 'A', u1.id);
  const b = s.ensurePage(t1.id, 'B', u1.id);
  const secretPage = s.ensurePage(t2.id, 'Secret', u2.id);

  const source = line('the decision');
  const secretLine = line('top secret from beta');
  s.insertBlocks(t1.id, a.id, null, [source], u1.id);
  s.insertBlocks(t2.id, secretPage.id, null, [secretLine], u2.id);

  // Team Alpha tries to embed its own line, a missing line, AND Team Beta's block id.
  s.insertBlocks(t1.id, b.id, null, [line(`ok: ((${source.id})) leak: ((${secretLine.id})) missing: ((zzzzzzzz))`)], u1.id);

  const { refs } = s.pageView(t1.id, b);
  assert.equal(refs[source.id].text, 'the decision');
  assert.equal(refs[source.id].page_title, 'A');
  assert.equal(refs[secretLine.id], null, 'cross-team block refs must never resolve');
  assert.equal(refs.zzzzzzzz, null);
});
