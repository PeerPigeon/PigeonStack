import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { SMTPServer } from 'smtp-server';
import { aliasOf, fromAddresses, headerBlock, ownFrom, withFrom } from '../lib/mailtext.mjs';
import { cleanPassword, createLimiter, createPasswords, passwordHash, submissionOptions } from '../lib/submit.mjs';

const dir = mkdtempSync(path.join(tmpdir(), 'submit-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=mail.example.com', '-keyout', `${dir}/k`, '-out', `${dir}/c`], { stdio: 'ignore' });
const tls = { key: readFileSync(`${dir}/k`), cert: readFileSync(`${dir}/c`) };
const salt = 'abcdefghijklmnop1234';
const PW = 'abcd-efgh-ijkl-mnop-qrst';

async function port(over = {}) {
  const sent = [];
  const passwords = createPasswords();
  assert.equal(passwords.set('bob', { salt, hash: passwordHash(salt, cleanPassword(PW)) }), true);
  const s = new SMTPServer(submissionOptions({
    domain: 'example.com', host: 'mail.example.com', tls, maxBytes: 100_000, aliasOf, check: (a, pw) => passwords.check(a, pw) && a === 'bob',
    send: async (alias, raw, rcpt) => { sent.push({ alias, raw: raw.toString(), rcpt }); return { delivered: rcpt, failed: [], later: 0 }; }, ...over,
  }));
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const n = s.server.address().port;
  const mail = (user, pass, message, extra = {}) => {
    const t = nodemailer.createTransport({ host: '127.0.0.1', port: n, tls: { rejectUnauthorized: false }, ...(user ? { auth: { user, pass } } : {}), ...extra });
    return t.sendMail({ from: 'bob@example.com', to: 'x@example.net', subject: 'hi', text: 'hi', ...message }).finally(() => t.close());
  };
  return { sent, passwords, mail, close: () => new Promise((r) => s.close(r)) };
}

test('a mail password sends as its own address, by name or by address, however it is spaced', async () => {
  const p = await port();
  await p.mail('bob', PW, {});
  await p.mail('Bob@Example.com', 'ABCD EFGH IJKL MNOP QRST', {});
  assert.deepEqual(p.sent.map((s) => s.alias), ['bob', 'bob']);
  assert.deepEqual(p.sent[0].rcpt, ['x@example.net']);
  await p.close();
});

test('no login, a wrong password, a name that is off or unknown, another address: refused', async () => {
  const p = await port();
  await assert.rejects(p.mail(null, null, {}), /auth/i);
  await assert.rejects(p.mail('bob', 'wrong', {}), /535/);
  await assert.rejects(p.mail('eve', PW, {}), /535/);
  await assert.rejects(p.mail('', PW, {}), /530|535|credentials/i);
  await assert.rejects(p.mail('bob', PW, { from: 'eve@example.com' }), /Send as bob@example\.com/);
  await p.mail('bob', PW, { envelope: { from: 'bob@laptop', to: 'x@example.net' } }); // a program's guess: sent as bob
  assert.equal(p.sent.length, 1);
  p.passwords.set('bob', { off: true });
  await assert.rejects(p.mail('bob', PW, {}), /535/);
  assert.equal(p.sent.length, 1);
  await p.close();
});

test('no login is taken before the connection is encrypted', async () => {
  const p = await port();
  await assert.rejects(p.mail('bob', PW, {}, { ignoreTLS: true }), /STARTTLS|TLS|auth/i);
  assert.equal(p.sent.length, 0);
  await p.close();
});

test('too many wrong logins: not even the right one, for a while; a right one clears the count', async () => {
  const p = await port({ limiter: createLimiter({ max: 3 }) });
  for (let i = 0; i < 2; i++) await assert.rejects(p.mail('bob', 'wrong', {}), /535/);
  await p.mail('bob', PW, {});
  for (let i = 0; i < 3; i++) await assert.rejects(p.mail('bob', 'wrong', {}), /535/);
  await assert.rejects(p.mail('bob', PW, {}), /454|Too many/);
  const l = createLimiter({ max: 1, windowMs: 1000 });
  l.fail('a', 0);
  assert.equal(l.blocked('a', 999), true);
  assert.equal(l.blocked('a', 1001), false);
  await p.close();
});

test('what became of it is said: refused, or not to some', async () => {
  let r = { error: 'From must be bob@example.com' };
  const p = await port({ send: async () => r });
  await assert.rejects(p.mail('bob', PW, {}), /From must be/);
  r = { delivered: [], failed: [{ to: 'x@example.net', error: 'no such mailbox' }], later: 0 };
  await assert.rejects(p.mail('bob', PW, {}), /no such mailbox/);
  r = { delivered: ['y@example.net'], failed: [{ to: 'x@example.net', error: 'no' }], later: 0 };
  assert.match((await p.mail('bob', PW, {})).response, /not delivered to x@example\.net/);
  await p.close();
});

test('only a salted hash is kept, and only a real one', () => {
  let saved = null;
  const p = createPasswords({ save: (v) => { saved = v; } });
  assert.equal(p.set('bob', { salt, hash: 'x' }), false);
  assert.equal(p.set('bob', { salt: 'short', hash: '0'.repeat(64) }), false);
  p.set('bob', { salt, hash: passwordHash(salt, cleanPassword(PW)) });
  assert.ok(!JSON.stringify(saved).includes(cleanPassword(PW)));
  const again = createPasswords({ load: () => saved });
  assert.equal(again.check('bob', PW), true);
  assert.equal(again.check('eve', PW), false);
  p.drop('bob');
  assert.deepEqual(saved, {});
});

test('a message with no From gets the person\'s; one with a From is left as it is', () => {
  const from = (t) => fromAddresses(headerBlock(withFrom(Buffer.from(t), 'bob@example.com')));
  assert.deepEqual(from('Subject: hi\n\nhello'), ['bob@example.com']);
  assert.deepEqual(from('From: eve@example.com\n\nhello'), ['eve@example.com']);
  assert.deepEqual(from('just some text\nand more'), ['bob@example.com']);
  assert.match(withFrom(Buffer.from('just some text'), 'bob@example.com').toString(), /\r\n\r\njust some text$/);
  assert.match(withFrom(Buffer.from('\nbody'), 'bob@example.com').toString(), /\r\n\nbody$/);
});

test('a From made up from the machine\'s name becomes the person\'s address, its name kept; no other does', () => {
  const at = (from, host) => ownFrom(`Subject: x\r\nFrom: ${from}\r\nTo: a@b.co\r\n\r\nFrom: ann@laptop stays\r\n`, 'ann@example.com', host).toString();
  assert.match(at('Ann B <ann@laptop>'), /^From: Ann B <ann@example\.com>\r$/m);
  assert.match(at('ann@laptop'), /From: ann@laptop stays/);
  assert.match(at('ann@desk.home.arpa', 'desk.home.arpa'), /^From: ann@example\.com\r$/m);
  assert.match(at('bob@example.com'), /^From: bob@example\.com\r$/m);
  assert.match(at('ann@example.net', 'laptop'), /^From: ann@example\.net\r$/m);
});
