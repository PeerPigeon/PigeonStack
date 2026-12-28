import assert from 'node:assert/strict';
import test from 'node:test';
import * as unsea from 'unsea';
import { createAccountRecord } from 'pigeonidp/records';
import { boxRoom, sealMessage } from '../lib/loft.mjs';
import { FRESH_MS, SEND_APP, openSender, receiveSends } from '../lib/over.mjs';
import { newId, splitMail } from '../lib/parts.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Rooms as the storage servers keep them: anyone may put, whoever has one open is told. */
function fakeMesh(names = {}) {
  const rooms = new Map();
  const room = (n) => { if (!rooms.has(n)) rooms.set(n, { data: new Map(), subs: new Set() }); return rooms.get(n); };
  const put = (n, key, value) => { const r = room(n); r.data.set(key, value); for (const f of r.subs) f({ op: 'upsert', key, record: { value } }); };
  return {
    rooms, put,
    open: async (n) => { const r = room(n); return { on: (_, f) => r.subs.add(f), list: async () => [...r.data].map(([key, value]) => ({ key, value })), delete: async (_, k) => r.data.delete(k), close: async () => {} }; },
    putInBox: async (app, pub, key, value) => put(await boxRoom(app, pub), key, value),
    findRecord: async (a) => names[a] ?? null,
  };
}
const PW = 'abcdefghjkmnpqrstuvw';
const NAME = 'mail.example.com';
async function setup(over = {}) {
  const keys = JSON.parse(JSON.stringify(await unsea.generateRandomPair()));
  const record = { pub: keys.pub, epub: keys.epub, kpub: keys.kpub };
  const mesh = fakeMesh({ [NAME]: record });
  const sent = [];
  const bridge = { mesh, me: { alias: NAME, keys }, login: (a, p) => a === 'ann' && p === PW, isOn: (a) => a === 'ann', findRecord: mesh.findRecord, maxParts: 100, deliver: async (alias, id, raw, rcpt) => { sent.push({ alias, raw: raw.toString(), rcpt }); return { delivered: rcpt, failed: [], later: 0 }; }, ...over };
  return { mesh, keys, record, sent, bridge, sender: await openSender({ mesh, bridgeAlias: NAME, loginMs: 1500, takenMs: 1500, doneMs: 300 }) };
}

test('a login and a message in parts reach the bridge, sealed, and the answer comes back', async () => {
  const s = await setup();
  const seenOnServers = [];
  const put = s.mesh.putInBox; s.mesh.putInBox = async (...a) => { seenOnServers.push(JSON.stringify(a[3])); return put(...a); };
  await receiveSends(s.bridge);
  const ann = await s.sender.login('ann', PW);
  assert.ok(ann);
  assert.equal(await s.sender.login('ann', 'wvutsrqpnmkjhgfedcba'), false);
  const raw = `Subject: big\r\n\r\n${'line\r\n'.repeat(15000)}`;
  assert.deepEqual(await s.sender.send(ann, raw, ['x@example.net']), { delivered: ['x@example.net'], failed: [], later: 0 });
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].raw, raw);
  assert.ok(seenOnServers.length > 5 && !seenOnServers.some((v) => /abcdefghjkmnpqrstuvw|x@example\.net|bGluZQ0Kb/.test(v)), 'the servers see none of it');
  await wait(50);
  assert.equal([...s.mesh.rooms.values()].reduce((n, r) => n + r.data.size, 0), 0, 'nothing is left behind');
});

test('a wrong password sends nothing; no bridge is said, not taken for a wrong password', async () => {
  const s = await setup();
  await assert.rejects(s.sender.login('ann', PW), /did not answer/);
  for (const r of s.mesh.rooms.values()) r.data.clear();
  await receiveSends(s.bridge);
  assert.deepEqual(await s.sender.send({ alias: 'ann', password: 'wvutsrqpnmkjhgfedcba' }, 'Subject: x\r\n\r\nx', ['x@example.net']), { error: 'wrong name or mail password' });
  assert.equal(s.sent.length, 0);
  const lost = await openSender({ mesh: s.mesh, bridgeAlias: 'mail.nowhere.example' });
  await assert.rejects(lost.login('ann', PW), /no mail bridge named/);
});

test('a record put in again is not sent again, also after the bridge restarts, and an old one never is', async () => {
  const s = await setup();
  let kept = {};
  const boxName = await boxRoom(SEND_APP, s.keys.pub);
  const copies = [];
  const put = s.mesh.putInBox; s.mesh.putInBox = async (app, pub, key, value) => { if (pub === s.keys.pub) copies.push(value); return put(app, pub, key, value); };
  await receiveSends({ ...s.bridge, saveSeen: (v) => { kept = JSON.parse(JSON.stringify(v)); } });
  await s.sender.send({ alias: 'ann', password: PW }, 'Subject: once\r\n\r\nx', ['x@example.net']);
  s.mesh.put(boxName, 'm/again/1', copies[0]);
  await wait(200);
  assert.equal(s.sent.length, 1);
  s.mesh.rooms.get(boxName).subs.clear(); // the bridge stops
  s.mesh.put(boxName, 'm/again/2', copies[0]);
  await receiveSends({ ...s.bridge, loadSeen: () => kept });
  await wait(200);
  assert.equal(s.sent.length, 1);
  await receiveSends({ ...s.bridge, now: () => Date.now() + FRESH_MS + 1000 }); // much later, nothing remembered
  s.mesh.rooms.get(boxName).subs.clear();
  s.mesh.put(boxName, 'm/again/3', copies[0]);
  await receiveSends({ ...s.bridge, now: () => Date.now() + FRESH_MS + 1000 });
  await wait(200);
  assert.equal(s.sent.length, 1);
});

test('only the bridge\'s own key is believed, and a message for another app is not one for this', async () => {
  const s = await setup();
  const evil = JSON.parse(JSON.stringify(await unsea.generateRandomPair()));
  // Somebody else answers every login with "right".
  const putInBox = s.mesh.putInBox;
  s.mesh.putInBox = async (app, pub, key, value) => {
    await putInBox(app, pub, key, value);
    if (pub !== s.keys.pub) return;
    const m = JSON.parse(JSON.parse(String(await unsea.decryptMessageWithMeta(value.sealed, s.keys))).text);
    const forged = await sealMessage({ app: SEND_APP, me: { alias: NAME, keys: evil }, to: m.from, record: m.payload.reply, payload: { t: 'login', id: m.payload.id, ok: true } });
    await putInBox(app, m.from, forged.key, forged.value);
  };
  await assert.rejects(s.sender.login('ann', PW), /did not answer/);
  s.mesh.putInBox = putInBox;
  await receiveSends(s.bridge);
  const [part] = splitMail('mail', newId(), 'Subject: x\r\n\r\nx', { rcpt: ['x@example.net'] });
  const other = await sealMessage({ app: 'some-other-app', me: { alias: evil.pub, keys: evil }, to: NAME, record: s.record, payload: { ...part, alias: 'ann', password: PW, reply: { pub: evil.pub, epub: evil.epub } } });
  await putInBox(SEND_APP, s.keys.pub, other.key, other.value);
  await wait(200);
  assert.equal(s.sent.length, 0);
});

test('taken but still being delivered counts as taken: the program must not send it twice', async () => {
  const s = await setup();
  await receiveSends({ ...s.bridge, deliver: () => new Promise(() => {}) });
  assert.deepEqual(await s.sender.send({ alias: 'ann', password: PW }, 'Subject: x\r\n\r\nx', ['x@example.net']), { delivered: [], failed: [], later: 1 });
});

test('the account\'s own password sends as the account, and never leaves the machine', async () => {
  const s = await setup();
  const names = s.mesh.findRecord;
  const people = {};
  for (const name of ['ann', 'eve']) {
    const keys = await unsea.generateRandomPair();
    people[name] = await createAccountRecord({ alias: name, namespace: 'pigeon-chess', keys, password: `${name}'s own password` });
  }
  s.mesh.findRecord = async (a) => people[a] ?? names(a);
  s.bridge.findRecord = s.mesh.findRecord;
  s.bridge.login = () => assert.fail('no mail password is given');
  const opened = [];
  const put = s.mesh.putInBox;
  s.mesh.putInBox = async (app, pub, key, value) => { if (pub === s.keys.pub) opened.push(String(await unsea.decryptMessageWithMeta(value.sealed, s.keys))); return put(app, pub, key, value); };
  await receiveSends(s.bridge);
  const ann = await s.sender.login('ann', "ann's own password");
  assert.deepEqual(await s.sender.send(ann, 'Subject: x\r\n\r\nx', ['x@example.net']), { delivered: ['x@example.net'], failed: [], later: 0 });
  assert.equal(s.sent[0].alias, 'ann');
  assert.ok(opened.length === 2 && !opened.some((t) => t.includes('own password')), 'not even the bridge is told it');
  // A mistyped one stays here too: nothing is asked of the bridge.
  assert.equal(await s.sender.login('ann', "ann's own pasword"), false);
  assert.equal(await s.sender.login('eve', "ann's own password"), false);
  assert.equal(opened.length, 2);
  await assert.rejects(s.sender.login('eve', "eve's own password"), /eve's address isn't on/);
  // Eve's keys under ann's name: not ann's signature, so it isn't looked at.
  const eve = { me: { ...ann.me, keys: JSON.parse(JSON.stringify(await (await import('pigeonidp/records')).openAccountRecord(people.eve, "eve's own password"))) } };
  await assert.rejects(s.sender.send(eve, 'Subject: x\r\n\r\nx', ['x@example.net']), /did not answer/);
  assert.equal(s.sent.length, 1);
});
