import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PAGE_LIMIT, linePrefix, refsOf, tokenize, uid } from '../shared/parse.js';
import { openStore } from '../server/store.js';

const fresh = () => openStore(':memory:');
const line = (text, extra = {}) => ({ id: uid(), type: 'text', text, ...extra });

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

test('linking creates pages and backlinks, split by kind', () => {
  const s = fresh();
  const tom = s.upsertUser({ id: uid(), name: 'Tom Kealy' });
  assert.equal(tom.handle, 'tom');
  assert.ok(s.q.pageByTitle.get('@tom'), 'joining creates your person page');

  const meeting = s.ensurePage('Weekly sync', tom.id);
  const task = line('send the minutes @tom', { type: 'task' });
  s.insertBlocks(meeting.id, null, [line('[[2026-10-24]]', { type: 'heading' }), task], tom.id);

  const day = s.q.pageByTitle.get('2026-10-24');
  assert.equal(day.kind, 'daily');
  assert.deepEqual(s.pageView(day).backlinks.map((b) => b.text), ['[[2026-10-24]]']);

  const person = s.pageView(s.q.pageByTitle.get('@tom'));
  assert.deepEqual(person.backlinks.map((b) => [b.type, b.done]), [['task', false]]);

  const { linked } = s.updateBlock(task.id, { done: true }, tom.id);
  assert.ok(linked.has(person.page.id), 'ticking a task tells the person page to refresh');
});

test('second user with the same first name gets a distinct handle', () => {
  const s = fresh();
  s.upsertUser({ id: uid(), name: 'Sam One' });
  assert.equal(s.upsertUser({ id: uid(), name: 'Sam Two' }).handle, 'sam2');
});

test('inserts keep order and renumber when gaps run out', () => {
  const s = fresh();
  const u = s.upsertUser({ id: uid(), name: 'A' });
  const p = s.ensurePage('Order', u.id);
  const first = line('first');
  const last = line('last');
  s.insertBlocks(p.id, null, [first, last], u.id);
  // Squeeze lines in after `first` until positions would collide.
  let after = first.id;
  for (let i = 0; i < 60; i++) {
    const b = line(`mid ${i}`);
    s.insertBlocks(p.id, after, [b], u.id);
    after = b.id;
  }
  const texts = s.pageView(p).blocks.map((b) => b.text);
  assert.equal(texts[0], 'first');
  assert.equal(texts.at(-1), 'last');
  assert.deepEqual(texts.slice(1, -1), Array.from({ length: 60 }, (_, i) => `mid ${i}`));
});

test('pages refuse to grow past the limit', () => {
  const s = fresh();
  const u = s.upsertUser({ id: uid(), name: 'A' });
  const p = s.ensurePage('Big', u.id);
  s.insertBlocks(p.id, null, Array.from({ length: PAGE_LIMIT }, () => line('x')), u.id);
  assert.throws(() => s.insertBlocks(p.id, null, [line('one more')], u.id), { code: 'full' });
});

test('renaming a page rewrites links to it', () => {
  const s = fresh();
  const u = s.upsertUser({ id: uid(), name: 'A' });
  const home = s.ensurePage('Home', u.id);
  const b = line('see [[Roadmap]] and [[roadmap]]');
  s.insertBlocks(home.id, null, [b], u.id);
  const roadmap = s.q.pageByTitle.get('Roadmap');
  const { upserts } = s.renamePage(roadmap.id, 'Plan 2027', u.id);
  assert.equal(upserts[0].text, 'see [[Plan 2027]] and [[Plan 2027]]');
  assert.equal(s.pageView(s.page(roadmap.id)).backlinks.length, 1);
  assert.throws(() => s.renamePage(roadmap.id, 'Home', u.id), { code: 'exists' });
});

test('page view resolves embedded block refs', () => {
  const s = fresh();
  const u = s.upsertUser({ id: uid(), name: 'A' });
  const a = s.ensurePage('A', u.id);
  const b = s.ensurePage('B', u.id);
  const source = line('the decision');
  s.insertBlocks(a.id, null, [source], u.id);
  s.insertBlocks(b.id, null, [line(`as agreed: ((${source.id})) and ((zzzzzzzz))`)], u.id);
  const { refs } = s.pageView(b);
  assert.equal(refs[source.id].text, 'the decision');
  assert.equal(refs[source.id].page_title, 'A');
  assert.equal(refs.zzzzzzzz, null);
});
