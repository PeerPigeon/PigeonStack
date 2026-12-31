import assert from 'node:assert/strict';
import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isInvite, makeInvite, openConfig, readInvite } from '../lib/config.mjs';
import { stackIsLocal } from '../lib/mesh.mjs';
import { FRESH_MS, readMessage, sealer, writeMessage } from '../lib/room.mjs';
import { cleanName, line } from '../lib/text.mjs';

const fresh = () => openConfig(mkdtempSync(path.join(os.tmpdir(), 'coo-')));

test('lines read > name: text and < name: text, and more lines are set in', () => {
  assert.equal(line({ mine: true, name: 'coo', text: 'test message' }), '> coo: test message');
  assert.equal(line({ mine: false, name: 'coo', text: 'test message' }), '< coo: test message');
  assert.equal(line({ mine: false, name: 'ann', text: 'a\nb' }), '< ann: a\n       b');
});

test('a message or a name can not drive the terminal or pass for another line', () => {
  assert.equal(line({ mine: false, name: 'ann', text: 'x\x1b[2J\x07\u202ey\x9b1m' }), '< ann: x[2Jy1m');
  assert.equal(cleanName('ann (guest): <\x1b[1m\n> bob'), 'ann guest [1m bob');
});

test('a new room has a secret of its own; its invite brings another device to the same one', () => {
  const a = fresh(), b = fresh();
  const made = a.useRoom('birds');
  assert.equal(made.made, true);
  assert.equal(a.useRoom('birds').secret, made.secret);
  assert.notEqual(b.useRoom('birds').secret, made.secret);
  const joined = b.join(makeInvite(made));
  assert.equal(joined.secret, made.secret);
  assert.equal(joined.room, 'birds-2'); // the one b had keeps its name
  assert.deepEqual(readInvite(makeInvite(joined)), { network: 'coo', room: 'birds', secret: made.secret });
  assert.equal(b.join(makeInvite(made)).made, false);
});

test('a damaged invite is refused', () => {
  const invite = makeInvite(fresh().useRoom('birds'));
  assert.ok(isInvite(invite));
  for (const bad of [invite.slice(0, -4), 'coo1.', 'coo1.e30', 'birds']) assert.throws(() => readInvite(bad), /isn't whole/);
});

test('rooms belong to a network', () => {
  const c = fresh();
  c.useRoom('birds');
  c.setNetwork('work');
  assert.equal(c.current(), null);
  c.useRoom('desk');
  c.setNetwork('coo');
  assert.equal(c.current().room, 'birds');
  assert.equal(c.leave('birds'), true);
  assert.equal(c.current(), null);
  assert.throws(() => c.useRoom('no spaces'), /Not a room name/);
});

test("what is kept is this user's alone, and a damaged file is not started over", async () => {
  const c = fresh();
  c.useRoom('birds');
  await c.me();
  if (process.platform !== 'win32') for (const f of ['settings.json', 'guest.json']) assert.equal(statSync(path.join(c.dir, f)).mode & 0o777, 0o600);
  writeFileSync(path.join(c.dir, 'settings.json'), '{');
  assert.throws(() => c.settings(), /mend it or move it away/);
});

test('a message is taken only whole, signed by its own keys (both halves), for this room, and now', async () => {
  const c = fresh();
  const room = c.useRoom('birds'), other = c.useRoom('cats');
  const me = await c.me();
  const m = await writeMessage(room, me, 'hi');
  assert.match(m.sig, /^pq1\./);
  assert.equal((await readMessage(room, m)).text, 'hi');
  assert.equal(await readMessage(other, m), null);
  assert.equal(await readMessage(room, { ...m, text: 'ho' }), null);
  assert.equal(await readMessage(room, { ...m, name: 'dan' }), null);
  assert.equal(await readMessage(room, { ...m, alias: 'dan' }), null);
  assert.equal(await readMessage(room, { ...m, sig: m.sig.split('.')[1] }), null); // the classic half alone
  assert.equal(await readMessage(room, m, m.at + FRESH_MS + 1), null);
});

test("without the room's secret nothing can be read or written", () => {
  const c = fresh();
  const room = c.useRoom('birds');
  const c1 = sealer(room).seal({ t: 'm', text: 'hi' });
  assert.equal(sealer(room).open(c1).text, 'hi');
  assert.equal(sealer({ ...room, secret: c.useRoom('cats').secret }).open(c1), null);
  assert.equal(sealer(room).open(`${c1.slice(0, -2)}AA`), null);
  assert.ok(!c1.includes('hi') || !Buffer.from(c1, 'base64url').includes('"text"'));
});

test('a PigeonStack kept to its own network keeps coo there', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'coo-'));
  const env = path.join(dir, '.env');
  assert.equal(stackIsLocal([env]), false);
  writeFileSync(env, '# RELAY_FEDERATION=off\nRELAY_FEDERATION=mesh\n');
  assert.equal(stackIsLocal([env]), false);
  writeFileSync(env, 'RELAY_ON=yes\nRELAY_FEDERATION=off\n');
  assert.equal(stackIsLocal([env]), true);
});
