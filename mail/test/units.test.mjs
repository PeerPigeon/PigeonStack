import assert from 'node:assert/strict';
import test from 'node:test';
import * as unsea from 'unsea';
import { sealMessage, openMessage, boxRoom, tag } from '../lib/loft.mjs';
import { splitMail, createAssembler, PART_CHARS } from '../lib/parts.mjs';
import { aliasOf, headerBlock, fromAddresses, envelopeOf, withoutBcc, withHeaders, authVerdict } from '../lib/mailtext.mjs';
import { deliverDomain, mxHosts, signDkim } from '../lib/outbound.mjs';
import { generateKeyPairSync } from 'node:crypto';
import { dkimVerify } from 'mailauth';

const APP = 'testmailapp';

test('names and tags are Loft\'s', async () => {
  // Loft: tag(label, text) = base64url(sha256(`${label}:${text}`)) cut to length.
  const t = await tag('loft-appbox-v1', 'x', 43);
  assert.equal(t.length, 43);
  assert.match(await boxRoom(APP, 'pubkey'), /^loft:appbox:testmailapp:[\w-]{43}$/);
});

test('a sealed message opens only for its account, from the account that signed it', async () => {
  const bridge = { alias: 'mail.example.com', keys: await unsea.generateRandomPair() };
  const bob = { alias: 'bob', keys: await unsea.generateRandomPair() };
  const records = { 'mail.example.com': { pub: bridge.keys.pub, epub: bridge.keys.epub, kpub: bridge.keys.kpub }, bob: { pub: bob.keys.pub, epub: bob.keys.epub, kpub: bob.keys.kpub } };
  const findRecord = async (a) => records[a.toLowerCase()] ?? null;
  const { key, value } = await sealMessage({ app: APP, me: bridge, to: 'bob', record: records.bob, payload: { mail: 1, t: 'status', id: 'abcdefgh1', ok: true } });
  assert.match(key, /^m\/[\w-]{12}\/[0-9a-z]{9}-[\w-]{8}$/);
  const m = await openMessage({ app: APP, me: bob, value, findRecord });
  assert.equal(m.from, 'mail.example.com');
  assert.equal(m.payload.ok, true);
  // Not for the bridge, not in another app, not from an account whose key didn't sign it.
  assert.equal(await openMessage({ app: APP, me: bridge, value, findRecord }), null);
  assert.equal(await openMessage({ app: 'other', me: bob, value, findRecord }), null);
  assert.equal(await openMessage({ app: APP, me: bob, value, findRecord: async () => records.bob }), null);
});

test('a big message goes in parts and comes back whole', () => {
  const raw = Buffer.alloc(200_000, 7);
  const parts = splitMail('in', 'abcdefgh12', raw, { rcpt: ['bob@example.com'] });
  assert.equal(parts.length, Math.ceil(raw.toString('base64').length / PART_CHARS));
  for (const p of parts) assert.ok(JSON.stringify(p).length < 64 * 1024);
  assert.deepEqual(parts[0].rcpt, ['bob@example.com']);
  assert.equal(parts[1].rcpt, undefined);
  const a = createAssembler();
  let whole = null;
  for (const p of [...parts].reverse()) whole = a.add('mail.example.com', p) ?? whole;
  assert.ok(whole.raw.equals(raw));
  assert.deepEqual(whole.first.rcpt, ['bob@example.com']);
  // The same part twice, or a part of another sender's message, doesn't count.
  const b = createAssembler();
  assert.equal(b.add('x', parts[0]), null);
  assert.equal(b.add('x', parts[0]), null);
  assert.equal(b.add('y', parts[1]), null);
  assert.equal(b.size, 2);
});

test('addresses and headers', () => {
  assert.equal(aliasOf('Bob@Example.com', 'example.com'), 'bob');
  assert.equal(aliasOf('bob+news@example.com', 'example.com'), 'bob');
  assert.equal(aliasOf('bob@evil.com', 'example.com'), null);
  assert.equal(aliasOf('../x@example.com', 'example.com'), null);
  assert.equal(aliasOf('a..b@example.com', 'example.com'), null);
  const raw = 'From: Bob <bob@example.com>\r\nTo: a@x.com,\r\n b@y.com\r\nBcc: secret@z.com\r\nSubject: hi\r\n\r\nBcc: not a header\r\n';
  const h = headerBlock(raw);
  assert.deepEqual(fromAddresses(h), ['bob@example.com']);
  assert.deepEqual(envelopeOf(null, h), ['a@x.com', 'b@y.com', 'secret@z.com']);
  assert.deepEqual(envelopeOf(['Q@x.com'], h), ['q@x.com']);
  const out = withoutBcc(raw).toString();
  assert.ok(!/^Bcc: secret/m.test(out));
  assert.ok(out.endsWith('Bcc: not a header\r\n'));
  const full = withHeaders(raw, { domain: 'example.com' }).toString();
  assert.match(full, /^Date: /m);
  assert.match(full, /^Message-ID: <[\w-]+@example\.com>/m);
});

test('what the checks say decides what is refused', () => {
  assert.equal(authVerdict({ spf: { status: { result: 'pass' } }, dkim: { results: [] }, dmarc: { status: { result: 'pass' } } }).reject, false);
  assert.equal(authVerdict({ spf: { status: { result: 'fail' } }, dkim: { results: [] } }).reject, true);
  assert.equal(authVerdict({ spf: { status: { result: 'fail' } }, dkim: { results: [{ status: { result: 'pass' } }] } }).reject, false);
  assert.equal(authVerdict({ spf: { status: { result: 'softfail' } }, dkim: { results: [] }, dmarc: { status: { result: 'fail' }, policy: 'reject' } }).reject, true);
  assert.equal(authVerdict({ spf: { status: { result: 'softfail' } }, dkim: { results: [] }, dmarc: { status: { result: 'fail' }, policy: 'none' } }).reject, false);
});

test('a signed message verifies with the key in DNS', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const raw = Buffer.from('From: bob@example.com\r\nTo: a@x.com\r\nSubject: hi\r\nDate: Mon, 7 Dec 2026 07:00:00 +0000\r\n\r\nHello\r\n');
  const signed = await signDkim(raw, { domain: 'example.com', selector: 'pigeon1', privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }) });
  const p = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const result = await dkimVerify(signed, { resolver: async (name, rr) => { assert.equal(name, 'pigeon1._domainkey.example.com'); assert.equal(rr, 'TXT'); return [[`v=DKIM1; k=rsa; p=${p}`]]; } });
  assert.equal(result.results[0].status.result, 'pass');
});

test('delivery: MX order, temporary and permanent refusals', async () => {
  const resolver = { resolveMx: async (d) => (d === 'x.com' ? [{ exchange: 'b.x.com', priority: 20 }, { exchange: 'a.x.com', priority: 10 }] : d === 'none.com' ? [{ exchange: '', priority: 0 }] : Promise.reject(Object.assign(new Error('no'), { code: 'ENODATA' }))) };
  assert.deepEqual(await mxHosts('x.com', resolver), ['a.x.com', 'b.x.com']);
  assert.deepEqual(await mxHosts('y.com', resolver), ['y.com']);
  assert.deepEqual(await mxHosts('none.com', resolver), []);
  const tried = [];
  const send = async (host, { to }) => {
    tried.push(host);
    if (host === 'a.x.com') return { host, error: new Error('busy'), temporary: true };
    return { host, accepted: [to[0]], rejectedErrors: [{ recipient: to[1], responseCode: 550, response: '550 no such user' }] };
  };
  const r = await deliverDomain({ domain: 'x.com', from: 'bob@example.com', to: ['p@x.com', 'q@x.com'], raw: Buffer.from('x'), name: 'mail.example.com', resolver, send });
  assert.deepEqual(tried, ['a.x.com', 'b.x.com']);
  assert.deepEqual(r.delivered, ['p@x.com']);
  assert.equal(r.failed[0].to, 'q@x.com');
  const all = await deliverDomain({ domain: 'x.com', from: 'd@example.com', to: ['p@x.com'], raw: Buffer.from('x'), name: 'm', resolver, send: async (host) => ({ host, error: new Error('down'), temporary: true }) });
  assert.equal(all.retry.length, 1);
  const none = await deliverDomain({ domain: 'none.com', from: 'd@example.com', to: ['p@none.com'], raw: Buffer.from('x'), name: 'm', resolver });
  assert.equal(none.failed.length, 1);
});
