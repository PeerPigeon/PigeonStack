#!/usr/bin/env node
/**
 * The mail bridge: name@<domain> for everyone who turned on Loft's Mail app.
 *
 *   node bridge.mjs     (settings from the environment; PigeonStack's ./pigeon starts it, see README.md)
 *
 * In: takes mail on port 25 for the addresses that are on, checks the sender (SPF, DKIM, DMARC), and
 * writes it into the person's Mail inbox on the storage servers, sealed to their account keys, before it
 * says it has it. It keeps no copy.
 * Out: reads its own Mail inbox, where Mail hands it what people send; checks it is theirs (signed by their
 * account, From their own address), signs it for the domain (DKIM) and delivers it. A delivery the other
 * side asks to have later is tried again for a day, in memory only, then given up and said so.
 *
 * Mail programs too (sendmail and the like): a login on the submission port (587) with a mail password made
 * in Mail (lib/submit.mjs), sent as that person's own address and no other.
 *
 * It is a PigeonIdP account like anyone's (MAIL_ALIAS, made the first time), so Loft needs nothing new:
 * Mail's messages to and from it are ordinary Loft app messages.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { SMTPServer } from 'smtp-server';
import { authenticate } from 'mailauth';
import { boxRoom, sealMessage, openMessage } from './lib/loft.mjs';
import { createAssembler, newId, splitMail } from './lib/parts.mjs';
import { domainOf, deliverDomain, signDkim, RETRY_MS } from './lib/outbound.mjs';
import { loadAccount, startMesh, claimName } from './lib/mesh.mjs';
import { adminOf, openBridgeRoom, watchGrants } from './lib/grants.mjs';
import { createPasswords, submissionOptions } from './lib/submit.mjs';
import { receiveSends } from './lib/over.mjs';
import { aliasOf, headerBlock, fromAddresses, withoutBcc, withFrom, withHeaders, envelopeOf, ownFrom, authVerdict } from './lib/mailtext.mjs';

const env = process.env;
const config = {
  app: env.MAIL_APP ?? '',
  domain: (env.MAIL_DOMAIN ?? '').toLowerCase(),
  host: (env.MAIL_HOST ?? `mail.${env.MAIL_DOMAIN ?? ''}`).toLowerCase(),
  alias: env.MAIL_ALIAS ?? `mail.${env.MAIL_DOMAIN ?? ''}`,
  dir: env.MAIL_DATA ?? path.join(process.cwd(), 'data'),
  // The relay to signal through; empty: the public relays (a PigeonStack running no relay of its own).
  signal: env.MAIL_SIGNAL ?? 'ws://127.0.0.1:8788/ws',
  port: Number(env.MAIL_PORT ?? 25),
  // Where mail programs send from, with a login (587, the usual one); 0: nowhere.
  submitPort: Number(env.MAIL_SUBMIT_PORT ?? 587),
  // A certificate for MAIL_HOST that mail programs accept, instead of the one made here.
  tlsCert: env.MAIL_TLS_CERT ?? '',
  tlsKey: env.MAIL_TLS_KEY ?? '',
  postmaster: (env.MAIL_POSTMASTER ?? '').toLowerCase(),
  maxBytes: Number(env.MAIL_MAX_MB ?? 10) * 1024 * 1024,
  selector: env.MAIL_DKIM_SELECTOR ?? 'pigeon1',
  perDay: Number(env.MAIL_SEND_PER_DAY ?? 200),
  checkOut: env.MAIL_CHECK_OUT !== '0',
  // Where to hand all outgoing mail instead of each domain's servers (host:port), for a line that can't
  // send on port 25 itself (a sending service's relay), and for tests.
  via: env.MAIL_RELAY_HOST ?? '',
  // Who turns addresses on and off (in the Console): the key this PigeonStack was claimed for
  // (./pigeon claim: PigeonFS's owner.json), or MAIL_ADMIN, a key, instead.
  ownerFile: env.MAIL_OWNER_FILE ?? '',
  admin: env.MAIL_ADMIN ?? '',
};
const log = (...a) => console.log(new Date().toISOString(), ...a);
if (!config.domain) { console.error('MAIL_DOMAIN: the domain the addresses are on (the part after @) is needed.'); process.exit(2); }
if (!config.app) { console.error('MAIL_APP: the Mail app\'s ID in Loft (from publishing it) is needed.'); process.exit(2); }
mkdirSync(config.dir, { recursive: true });

// ------------------------------------------------------------------ what the bridge keeps (no mail)

const file = (n) => path.join(config.dir, n);
const readJson = (n, fallback) => { try { return JSON.parse(readFileSync(file(n), 'utf8')); } catch { return fallback; } };
const writeJson = (n, v) => writeFileSync(file(n), JSON.stringify(v));
/** The names whose Mail asked for an address (hello, and not bye); on only once the admin turned it on too. */
const enabled = new Map(Object.entries(readJson('enabled.json', {})));
const saveEnabled = () => writeJson('enabled.json', Object.fromEntries(enabled));
/** The records in the bridge's inbox already handled (their keys only), so a restart doesn't send twice. */
const handled = new Set(readJson('handled.json', []));
const saveHandled = () => writeJson('handled.json', [...handled].slice(-5000));
/** Mail passwords (salted hashes only), one for each name that made one. */
const passwords = createPasswords({
  load: () => readJson('passwords.json', {}),
  save: (v) => { writeJson('passwords.json', v); chmodSync(file('passwords.json'), 0o600); },
});

function dkimKey() {
  if (!existsSync(file('dkim.pem'))) {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    writeFileSync(file('dkim.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    chmodSync(file('dkim.pem'), 0o600);
  }
  const pem = readFileSync(file('dkim.pem'), 'utf8');
  const pub = createPublicKey(pem).export({ type: 'spki', format: 'der' }).toString('base64');
  return { pem, pub };
}
function tlsFiles() {
  if (config.tlsCert && config.tlsKey) {
    try { return { key: readFileSync(config.tlsKey), cert: readFileSync(config.tlsCert) }; }
    catch (e) { log(`MAIL_TLS_CERT / MAIL_TLS_KEY can't be read (${e.code}): using the certificate made here`); }
  }
  if (!existsSync(file('tls.key'))) {
    try {
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '3650', '-subj', `/CN=${config.host}`, '-addext', `subjectAltName=DNS:${config.host}`, '-addext', 'basicConstraints=critical,CA:FALSE', '-keyout', file('tls.key'), '-out', file('tls.crt')], { stdio: 'ignore' });
      chmodSync(file('tls.key'), 0o600);
    } catch { return null; }
  }
  return { key: readFileSync(file('tls.key')), cert: readFileSync(file('tls.crt')) };
}

// ------------------------------------------------------------------ on the mesh

const dkim = dkimKey();
const dnsRecords = [
  `${config.domain}.  MX   10 ${config.host}.`,
  `${config.host}.  A    <this line's public address>`,
  `${config.domain}.  TXT  "v=spf1 mx -all"`,
  `${config.selector}._domainkey.${config.domain}.  TXT  "v=DKIM1; k=rsa; p=${dkim.pub}"`,
  `_dmarc.${config.domain}.  TXT  "v=DMARC1; p=none"`,
].join('\n');
writeFileSync(file('dns.txt'), dnsRecords + '\n');
log(`DNS for ${config.domain} (also in ${file('dns.txt')}):\n${dnsRecords}`);

const account = await loadAccount(config.dir, config.alias);
const me = { alias: account.alias, keys: account.keys };
log(`Connecting to the mesh through ${config.signal}`);
const mesh = await startMesh({ signal: config.signal, log });
await claimName(mesh, account);
log(`On the mesh as "${me.alias}"; Mail app ${config.app}`);

// The admin (the Console's account that owns this PigeonStack) says which names may have an address.
const admin = adminOf({ owner: config.admin }) ?? adminOf((() => { try { return JSON.parse(readFileSync(config.ownerFile, 'utf8')); } catch { return null; } })());
let grants = null, asks = null;
if (admin) {
  grants = await watchGrants({ open: mesh.open, domain: config.domain, admin, me, onChange: (alias, on) => void granted(alias, on) });
  asks = await openBridgeRoom({ open: mesh.open, domain: config.domain, host: config.host, me, admin });
  log(`Addresses are turned on in the Console by ${admin.slice(0, 12)}… (${grants.size} on)`);
} else {
  log('No admin: no address can be turned on. Claim this PigeonStack for your Console account (./pigeon claim <account key>) and restart.');
}
const isOn = (alias) => enabled.has(alias) && !!grants?.has(alias);

const records = new Map();
async function recordOf(alias) {
  const hit = records.get(alias);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.record;
  const record = await mesh.findRecord(alias, 4000).catch(() => null);
  if (record) records.set(alias, { at: Date.now(), record });
  return record;
}

/** Payloads into someone's Mail inbox, every part taken by the storage servers before it resolves. */
async function toInbox(alias, payloads) {
  const record = await recordOf(alias);
  if (!record) throw new Error(`no account "${alias}"`);
  for (const payload of payloads) {
    const { key, value } = await sealMessage({ app: config.app, me, to: alias, record, payload });
    await mesh.putInBox(config.app, record.pub, key, value);
  }
}
const tell = (alias, status) => toInbox(alias, [{ mail: 1, t: 'status', ...status }]).catch((e) => log(`status to ${alias} not written: ${e.message}`));

// ------------------------------------------------------------------ in: from the internet

const addressFor = (rcpt) => {
  const a = aliasOf(rcpt, config.domain);
  if (!a) return null;
  if ((a === 'postmaster' || a === 'abuse') && config.postmaster) return config.postmaster;
  return isOn(a) ? a : null;
};

const tls = tlsFiles();
const server = new SMTPServer({
  name: config.host,
  banner: 'PeerPigeon mail bridge',
  authOptional: true,
  disabledCommands: ['AUTH'],
  size: config.maxBytes,
  hideSTARTTLS: !tls,
  ...(tls ? { key: tls.key, cert: tls.cert } : {}),
  maxClients: 50,
  socketTimeout: 120_000,
  onRcptTo(address, session, cb) {
    if (domainOf(address.address) !== config.domain) return cb(Object.assign(new Error('5.7.1 Relaying denied'), { responseCode: 550 }));
    if (!addressFor(address.address)) return cb(Object.assign(new Error('5.1.1 No such mailbox here'), { responseCode: 550 }));
    if (session.envelope.rcptTo.length >= 20) return cb(Object.assign(new Error('4.5.3 Too many recipients'), { responseCode: 452 }));
    cb();
  },
  onData(stream, session, cb) {
    const chunks = [];
    let size = 0;
    stream.on('data', (c) => { size += c.length; if (size <= config.maxBytes) chunks.push(c); });
    stream.on('end', async () => {
      if (stream.sizeExceeded || size > config.maxBytes) return cb(Object.assign(new Error('5.3.4 Message too big'), { responseCode: 552 }));
      const raw = Buffer.concat(chunks);
      try {
        const sender = session.envelope.mailFrom?.address ?? '';
        const auth = await authenticate(raw, { ip: session.remoteAddress, helo: session.hostNameAppearsAs, sender, mta: config.host });
        const verdict = authVerdict(auth);
        if (verdict.reject) {
          log(`in: refused from ${domainOf(sender) || '<>'} (${verdict.why})`);
          return cb(Object.assign(new Error(`5.7.1 ${verdict.why}`), { responseCode: 550 }));
        }
        const message = Buffer.concat([Buffer.from(auth.headers ?? ''), raw]);
        const id = newId();
        const to = [...new Set(session.envelope.rcptTo.map((r) => addressFor(r.address)).filter(Boolean))];
        for (const alias of to) {
          const rcpt = session.envelope.rcptTo.map((r) => r.address).filter((a) => addressFor(a) === alias);
          await toInbox(alias, splitMail('in', id, message, { rcpt, auth: verdict.summary }));
        }
        log(`in: ${raw.length} bytes from ${domainOf(sender) || '<>'} for ${to.length} (${verdict.summary.spf}/${verdict.summary.dkim}/${verdict.summary.dmarc})`);
        cb(null, `2.0.0 Taken (${id})`);
      } catch (e) {
        log(`in: not written: ${e.message}`);
        cb(Object.assign(new Error('4.3.0 Try again later'), { responseCode: 451 }));
      }
    });
  },
});
server.on('error', (e) => {
  if (e.code === 'EACCES' || e.code === 'EADDRINUSE') {
    log(`SMTP: port ${config.port} can't be used (${e.code}): ${e.code === 'EACCES' ? 'this user may not take it' : 'something else has it'}. Set MAIL_PORT=2525 in .env and have the router forward port 25 to 2525.`);
    process.exit(1);
  }
  log(`SMTP: ${e.message}`);
});
server.listen(config.port, '0.0.0.0', () => log(`Taking mail for @${config.domain} on port ${config.port}${tls ? ' (STARTTLS)' : ''}`));

// ------------------------------------------------------------------ out: what Mail hands the bridge

const MAX_PARTS = Math.ceil((config.maxBytes * 1.4) / (44 * 1024)) + 1;
const assembler = createAssembler({ maxParts: MAX_PARTS });
const sentToday = new Map();
const queue = [];

function countSend(alias, n) {
  const now = Date.now();
  const list = (sentToday.get(alias) ?? []).filter((t) => now - t < 24 * 3600_000);
  if (list.length + n > config.perDay) return false;
  for (let i = 0; i < n; i++) list.push(now);
  sentToday.set(alias, list);
  return true;
}

/** Delivers what a person sends: { error }, or how it went for each recipient. */
async function deliver(alias, id, raw, given) {
  const ours = `${alias}@${config.domain}`;
  const headers = headerBlock(raw);
  const from = fromAddresses(headers);
  if (from.length !== 1 || from[0] !== ours) return { error: `From must be ${ours}` };
  const rcpts = envelopeOf(given, headers);
  if (!rcpts.length) return { error: 'no recipients' };
  if (!countSend(alias, rcpts.length)) return { error: `at most ${config.perDay} recipients a day` };
  const message = withHeaders(withoutBcc(raw), { domain: config.domain });
  const local = rcpts.filter((r) => domainOf(r) === config.domain);
  const remote = rcpts.filter((r) => domainOf(r) !== config.domain);
  const results = { delivered: [], failed: [], retry: [] };
  for (const r of local) {
    const a = addressFor(r);
    if (!a) { results.failed.push({ to: r, error: 'no such mailbox' }); continue; }
    try { await toInbox(a, splitMail('in', id, message, { rcpt: [r], auth: { spf: 'local', dkim: 'local', dmarc: 'local', from: alias } })); results.delivered.push(r); }
    catch (e) { results.retry.push({ to: r, error: e.message }); }
  }
  if (remote.length) {
    const signed = await signDkim(message, { domain: config.domain, selector: config.selector, privateKey: dkim.pem });
    const byDomain = new Map();
    for (const r of remote) byDomain.set(domainOf(r), [...(byDomain.get(domainOf(r)) ?? []), r]);
    for (const [domain, to] of byDomain) {
      const r = await deliverDomain({ domain, from: ours, to, raw: signed, name: config.host, via: config.via });
      results.delivered.push(...r.delivered); results.failed.push(...r.failed);
      for (const x of r.retry) queue.push({ alias, id, domain, to: x.to, raw: signed, tries: 0, at: Date.now() + RETRY_MS[0], first: Date.now(), error: x.error });
      results.retry.push(...r.retry);
    }
  }
  log(`out: ${alias} ${id}: ${results.delivered.length} delivered, ${results.failed.length} failed, ${results.retry.length} later`);
  return results;
}
async function sendOut(alias, id, raw, first) {
  const r = await deliver(alias, id, raw, first?.rcpt);
  if (r.error) return tell(alias, { id, ok: false, error: r.error });
  return tell(alias, { id, ok: r.failed.length === 0, delivered: r.delivered, failed: r.failed, later: r.retry.map((x) => x.to) });
}

// ------------------------------------------------------------------ out: mail programs, with a login

const login = (alias, password) => passwords.check(alias, password) && isOn(alias);
async function sendAs(alias, id, raw, rcpt) {
  const ours = `${alias}@${config.domain}`;
  const r = await deliver(alias, id, withFrom(ownFrom(raw, ours), ours), rcpt);
  return r.error ? r : { delivered: r.delivered, failed: r.failed, later: r.retry.length };
}
const submit = config.submitPort && tls ? new SMTPServer(submissionOptions({
  domain: config.domain, host: config.host, tls, maxBytes: config.maxBytes, aliasOf, log, check: login,
  send: (alias, raw, rcpt) => sendAs(alias, newId(), raw, rcpt),
})) : null;
submit?.on('error', (e) => log(`Mail programs: ${e.code === 'EACCES' || e.code === 'EADDRINUSE' ? `port ${config.submitPort} can't be used (${e.code}): set MAIL_SUBMIT_PORT in .env` : e.message}`));
submit?.listen(config.submitPort, '0.0.0.0', () => log(`Mail programs can send on port ${config.submitPort} (STARTTLS, name and mail password)`));

setInterval(async () => {
  const now = Date.now();
  for (const item of queue.splice(0).filter((q) => { if (q.at > now) { queue.push(q); return false; } return true; })) {
    const r = await deliverDomain({ domain: item.domain, from: `${item.alias}@${config.domain}`, to: [item.to], raw: item.raw, name: config.host, via: config.via });
    if (r.delivered.length) { await tell(item.alias, { id: item.id, ok: true, delivered: r.delivered }); continue; }
    if (r.failed.length) { await tell(item.alias, { id: item.id, ok: false, failed: r.failed }); continue; }
    item.tries++;
    if (item.tries >= RETRY_MS.length || now - item.first > 24 * 3600_000) await tell(item.alias, { id: item.id, ok: false, failed: [{ to: item.to, error: `gave up after a day: ${r.retry[0]?.error ?? item.error}` }] });
    else { item.at = now + RETRY_MS[item.tries]; queue.push(item); }
  }
}, 60_000).unref();

async function handle(key, value, box) {
  if (!key.startsWith('m/') || handled.has(key)) return;
  const m = await openMessage({ app: config.app, me, value, findRecord: (a) => recordOf(a) });
  handled.add(key);
  saveHandled();
  await box.delete('public', key).catch(() => {});
  if (!m || !m.payload || m.payload.mail !== 1) return;
  const alias = m.from.toLowerCase();
  const p = m.payload;
  if (p.t === 'hello') {
    if (!aliasOf(`${alias}@${config.domain}`, config.domain)) return tell(alias, { t: 'hello', ok: false, error: 'this name can\'t be an email address' });
    enabled.set(alias, Date.now()); saveEnabled();
    if (isOn(alias)) { log(`on: ${alias}`); return tell(alias, { t: 'hello', ok: true, address: `${alias}@${config.domain}` }); }
    // Not given an address by the admin: the ask goes to the Console, and Mail says it is waiting.
    const asked = await asks?.ask(alias, grants.adminKeys()).catch(() => false);
    log(`asked: ${alias}${asked ? '' : ' (the admin has not opened the Console\'s Mail page yet)'}`);
    return tell(alias, { t: 'hello', ok: false, waiting: true, error: `${config.domain}'s admin turns addresses on: asked for yours` });
  }
  if (p.t === 'password') {
    if (p.off !== true && !isOn(alias)) return tell(alias, { t: 'password', ok: false, error: 'your address isn\'t on' });
    if (!passwords.set(alias, p)) return tell(alias, { t: 'password', ok: false, error: 'not a mail password' });
    log(`mail password ${p.off === true ? 'taken back' : 'made'}: ${alias}`);
    return tell(alias, { t: 'password', ok: true, off: p.off === true, host: config.host, port: submit ? config.submitPort : 0 });
  }
  if (p.t === 'bye') { passwords.drop(alias); enabled.delete(alias); saveEnabled(); await asks?.answered(alias); log(`off: ${alias}`); return tell(alias, { t: 'bye', ok: true }); }
  if (p.t === 'out') {
    if (!isOn(alias)) return tell(alias, { id: p.id, ok: false, error: 'your address isn\'t on' });
    const whole = assembler.add(alias, p);
    if (whole) await sendOut(alias, whole.id, whole.raw, whole.first).catch((e) => tell(alias, { id: whole.id, ok: false, error: e.message }));
  }
}

/** The admin turned a name on or off: the person's Mail is told, if they asked. */
async function granted(alias, on) {
  log(`${on ? 'given' : 'taken back'} by the admin: ${alias}`);
  if (!enabled.has(alias)) return;
  if (on) { await asks?.answered(alias); return tell(alias, { t: 'hello', ok: true, address: `${alias}@${config.domain}` }); }
  return tell(alias, { t: 'bye', ok: true, error: `${config.domain}'s admin turned your address off` });
}

const box = await mesh.open(await boxRoom(config.app, me.keys.pub));
let busy = Promise.resolve();
const take = (key, value) => { busy = busy.then(() => handle(key, value, box)).catch((e) => log(`inbox: ${e.message}`)); };
box.on('change', (e) => { if (e.op === 'upsert' && e.record) take(e.key, e.record.value); });
for (const r of await box.list('public').catch(() => [])) take(r.key, r.value);
const sends = await receiveSends({
  mesh, me, login, isOn, findRecord: recordOf, deliver: sendAs, maxParts: MAX_PARTS, log,
  loadSeen: () => { try { return JSON.parse(readFileSync(file('sends.json'), 'utf8')); } catch { return {}; } },
  saveSeen: (ids) => writeFileSync(file('sends.json'), JSON.stringify(ids)),
});
log('Mail programs on other machines can send over the mesh (sender.mjs there)');
const on = [...enabled.keys()].filter(isOn).length;
log(`Reading Mail's messages to "${me.alias}" (${on} address${on === 1 ? '' : 'es'} on)`);

// ------------------------------------------------------------------ can this line send mail out?

if (config.checkOut) {
  const s = net.connect({ host: 'gmail-smtp-in.l.google.com', port: 25, timeout: 10_000 });
  s.once('data', (d) => { log(`Port 25 out: open (${String(d).trim().slice(0, 60)})`); s.end(); });
  s.once('timeout', () => { log('Port 25 out: no answer from Gmail in 10 s: the line may block outgoing mail'); s.destroy(); });
  s.once('error', (e) => log(`Port 25 out: ${e.code ?? e.message}`));
}

const stop = async () => { log('Stopping'); server.close(); submit?.close(); await sends.close(); await box.close().catch(() => {}); await mesh.stop(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
