import assert from 'node:assert/strict';
import test from 'node:test';
import * as unsea from 'unsea';
import { adminOf, grantRecord, grantsRoom, bridgeRoom, nameTag, openBridgeRoom, watchGrants } from '../lib/grants.mjs';

/** Rooms in memory with change events, as the storage servers push them. */
function rooms() {
  const all = new Map();
  const open = async (name) => {
    if (!all.has(name)) all.set(name, { recs: new Map(), subs: new Set() });
    const r = all.get(name);
    const emit = (e) => { for (const f of r.subs) f(e); };
    return {
      on: (ev, f) => { if (ev === 'change') r.subs.add(f); },
      async put(_s, key, value) { r.recs.set(key, value); emit({ op: 'upsert', key, record: { value } }); },
      async delete(_s, key) { r.recs.delete(key); emit({ op: 'delete', key }); },
      async fetch(_s, key) { return r.recs.has(key) ? { key, value: r.recs.get(key) } : null; },
      async list() { return [...r.recs].map(([key, value]) => ({ key, value })); },
      async close() {},
    };
  };
  return { open, all };
}
const tick = () => new Promise((r) => setTimeout(r, 20));

test('only the admin\'s grants turn an address on, and taking one back turns it off', async () => {
  const bridge = { alias: 'mail.example.com', keys: await unsea.generateRandomPair() };
  const admin = await unsea.generateRandomPair();
  const { open, all } = rooms();
  const changes = [];
  const g = await watchGrants({ open, domain: 'example.com', admin: admin.pub, me: bridge, onChange: (a, on) => changes.push(`${a}:${on}`) });
  assert.equal(g.has('bob'), false);
  const room = await open(grantsRoom('example.com'));
  await room.put('public', 'admin', { v: 1, epub: admin.epub, kpub: admin.kpub });
  const on = await grantRecord('example.com', 'Bob', true, bridge.keys, admin);
  await room.put('public', on.key, on.value);
  await tick();
  assert.equal(g.has('bob'), true);
  assert.equal(g.adminKeys().epub, admin.epub);
  // The admin can read it back; the name itself is in neither the key nor the value.
  assert.equal(JSON.parse(String(await unsea.decryptMessageWithMeta(on.value.o, admin))).alias, 'bob');
  assert.ok(!JSON.stringify(on).includes('bob'));
  // A record under one name's key can't turn on another name.
  const other = await grantRecord('example.com', 'eve', true, bridge.keys, admin);
  await room.put('public', on.key.replace(/.$/, (c) => (c === '0' ? '1' : '0')), other.value);
  await tick();
  assert.equal(g.has('eve'), false);
  const off = await grantRecord('example.com', 'bob', false, bridge.keys, admin);
  await room.put('public', off.key, off.value);
  await tick();
  assert.equal(g.has('bob'), false);
  assert.deepEqual(changes, ['bob:true', 'bob:false']);
  // A fresh start reads what is there.
  const again = await watchGrants({ open, domain: 'example.com', admin: admin.pub, me: bridge });
  assert.equal(again.has('bob'), false);
  assert.ok(all.has(grantsRoom('example.com')));
});

test('a name that asks is told to the admin, sealed; answering removes it', async () => {
  const bridge = { alias: 'mail.example.com', keys: await unsea.generateRandomPair() };
  const admin = await unsea.generateRandomPair();
  const { open, all } = rooms();
  const asks = await openBridgeRoom({ open, domain: 'example.com', host: 'mail.example.com', me: bridge, admin: admin.pub });
  assert.equal(await asks.ask('alice', null), false);
  assert.equal(await asks.ask('alice', { epub: admin.epub, kpub: admin.kpub }), true);
  const recs = all.get(bridgeRoom('example.com')).recs;
  assert.equal(recs.get('info').admin, admin.pub);
  const key = `ask/${await nameTag('example.com', 'alice')}`;
  assert.equal(JSON.parse(String(await unsea.decryptMessageWithMeta(recs.get(key).o, admin))).alias, 'alice');
  await asks.answered('alice');
  assert.equal(recs.has(key), false);
});

test('the admin is the key PigeonStack was claimed for', () => {
  assert.equal(adminOf({ v: 1, owner: 'abcdefghijklmnopqrstuvwxyz.ABCDEFGHIJKLMNOPQRSTUVWXYZ' }), 'abcdefghijklmnopqrstuvwxyz.ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  assert.equal(adminOf(null), null);
  assert.equal(adminOf({ owner: 'nope' }), null);
});
