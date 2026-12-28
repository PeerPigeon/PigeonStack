import assert from 'node:assert/strict';
import test from 'node:test';
import net from 'node:net';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { SMTPServer } from 'smtp-server';
import { loggedIn, socketUser } from '../lib/here.mjs';
import { aliasOf } from '../lib/mailtext.mjs';
import { submissionOptions } from '../lib/submit.mjs';

test('whose connection it is: only a live one, from and to this machine, with both ports', () => {
  const row = (from, to, st, uid) => `   1: ${from} ${to} ${st} 00000000:00000000 00:00000000 00000000  ${uid}        0 1 1 0 20 4 30 10 -1`;
  const read = (rows, rows6 = []) => (f) => ['head', ...(f.endsWith('6') ? rows6 : rows)].join('\n');
  const L = '0100007F', M = '0000000000000000FFFF00000100007F', LAN = '3232A8C0';
  assert.equal(socketUser(0x9000, 0x0A1B, read([row(`${L}:9000`, `${L}:0A1B`, '01', 1001)])), 1001);
  assert.equal(socketUser(0x9000, 0x0A1B, read([], [row(`${M}:9000`, `${M}:0A1B`, '01', 1001)])), 1001);
  assert.equal(socketUser(0x9001, 0x0A1B, read([row(`${L}:9000`, `${L}:0A1B`, '01', 1001)])), null);
  assert.equal(socketUser(0x9000, 0x0A1B, read([row(`${L}:9000`, `${L}:0A1B`, '06', 0)])), null, 'a closed one says user 0');
  assert.equal(socketUser(0x9000, 0x0A1B, read([row(`${LAN}:9000`, `${L}:0A1B`, '01', 1001)])), null);
  assert.equal(socketUser(1, 2, () => { throw new Error('no /proc'); }), null);
});

test('a real connection is this user\'s', { skip: process.platform !== 'linux' }, async () => {
  const s = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => s.once('listening', r));
  const c = net.connect(s.address().port, '127.0.0.1');
  await new Promise((r) => s.once('connection', r));
  assert.equal(socketUser(c.localPort, s.address().port), process.getuid());
  c.destroy(); s.close();
});

test('the logged-in account: only from a file nobody else can read', () => {
  const f = path.join(mkdtempSync(path.join(tmpdir(), 'here-')), 'account.json');
  assert.equal(loggedIn([f]), null);
  writeFileSync(f, JSON.stringify({ alias: 'Ann', keys: { pub: 'p', priv: 's' } }), { mode: 0o600 });
  assert.equal(loggedIn([f]).alias, 'ann');
  assert.equal(loggedIn([f], process.getuid() + 1), null);
  chmodSync(f, 0o644);
  assert.equal(loggedIn([f]), null);
});

test('no login needed for who is known, and still nobody else\'s address', async () => {
  const sent = [];
  let who = { alias: 'ann', checked: { me: 'ann' } };
  const s = new SMTPServer(submissionOptions({ domain: 'example.com', host: 'localhost', tls: null, maxBytes: 10_000, aliasOf, check: () => false, known: () => who, send: async (alias, raw, rcpt, checked) => { sent.push({ alias, checked }); return { delivered: rcpt, failed: [], later: 0 }; } }));
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const mail = (from, auth) => { const t = nodemailer.createTransport({ host: '127.0.0.1', port: s.server.address().port, ignoreTLS: true, ...(auth ? { auth } : {}) }); return t.sendMail({ envelope: { from, to: 'x@example.net' }, raw: 'Subject: x\r\n\r\nx' }).finally(() => t.close()); };
  await mail('ann@laptop');
  assert.deepEqual(sent, [{ alias: 'ann', checked: { me: 'ann' } }]);
  await assert.rejects(mail('bob@example.com'), /Send as ann@example\.com/);
  await assert.rejects(mail('ann@example.com', { user: 'ann', pass: 'wrong' }), /535/);
  who = null;
  await assert.rejects(mail('ann@example.com'), /530/);
  assert.equal(sent.length, 1);
  await new Promise((r) => s.close(r));
});
