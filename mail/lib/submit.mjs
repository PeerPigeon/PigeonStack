/**
 * Mail programs (sendmail, neomutt, himalaya, any other) sending through the bridge as a person: the usual
 * mail submission, with a login. The name is the person's; the password is a mail password made in Mail,
 * never the account's own. Mail makes it on the person's device and hands the bridge only a salted hash
 * ({ mail: 1, t: 'password', salt, hash }, signed by their account like everything Mail hands it), so the
 * password itself is only ever where the person put it. A mail password sends mail as that person and does
 * nothing else; a new one replaces it, and { t: 'password', off: true } takes it back.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

const HEX = /^[0-9a-f]{64}$/;
const SALT = /^[\w-]{16,64}$/;
/** What Mail works out too: sha256 of the salt and the password (random, 100 bits, so a plain hash holds). */
export const passwordHash = (salt, password) => createHash('sha256').update(`pigeonmail-password-v1:${salt}:${password}`).digest('hex');
/** As typed: spaces and dashes are only there to read it by. */
export const cleanPassword = (p) => String(p ?? '').replace(/[\s-]+/g, '').toLowerCase();

export function createPasswords({ load = () => ({}), save = () => {} } = {}) {
  const kept = new Map(Object.entries(load()));
  const write = () => save(Object.fromEntries(kept));
  return {
    /** From Mail: a new one, or none. False when it isn't a salt and a hash. */
    set(alias, p) {
      if (p?.off === true) { kept.delete(alias); write(); return true; }
      if (!SALT.test(p?.salt ?? '') || !HEX.test(p?.hash ?? '')) return false;
      kept.set(alias, { salt: p.salt, hash: p.hash, at: Date.now() });
      write();
      return true;
    },
    drop(alias) { if (kept.delete(alias)) write(); },
    has: (alias) => kept.has(alias),
    check(alias, password) {
      const k = kept.get(alias);
      // The same work for a name with none, so the answer's time says nothing.
      const got = Buffer.from(passwordHash(k?.salt ?? 'no-such-name-here', cleanPassword(password)), 'hex');
      return timingSafeEqual(got, Buffer.from(k?.hash ?? '0'.repeat(64), 'hex')) && !!k;
    },
  };
}

/** Wrong logins from one address: after `max` in `windowMs`, none is looked at until the oldest is that old. */
export function createLimiter({ max = 10, windowMs = 15 * 60_000 } = {}) {
  const fails = new Map();
  const recent = (ip, now) => (fails.get(ip) ?? []).filter((t) => now - t < windowMs);
  return {
    blocked: (ip, now = Date.now()) => recent(ip, now).length >= max,
    fail(ip, now = Date.now()) {
      if (fails.size > 10_000) for (const k of fails.keys()) if (!recent(k, now).length) fails.delete(k);
      fails.set(ip, [...recent(ip, now), now]);
    },
    ok: (ip) => { fails.delete(ip); },
  };
}

const refuse = (code, text) => Object.assign(new Error(text), { responseCode: code });

/**
 * smtp-server's options for the submission port. check(alias, password): false, or what to hand send() with
 * that person's mail (it may take its time; it throws when it can't tell). send(alias, raw, rcpts, checked):
 * delivers, and resolves to { error } or { delivered, failed: [{ to, error }], later }. tls null: for a port
 * on this machine only, where there is no line to listen in on. known(session): who a program that gives no
 * login is anyway, as { alias, checked }, or null (then it has to log in).
 */
export function submissionOptions({ domain, host, tls, maxBytes, check, limiter = createLimiter(), aliasOf, send, known = null, log = () => {}, wrong = "5.7.8 Wrong name or mail password (Mail in Loft makes one; the account's own password isn't it)" }) {
  const own = (s) => `${s.user}@${domain}`;
  const checked = new Map(); // a connection -> what check() said of its login
  return {
    name: host,
    banner: 'PeerPigeon mail bridge',
    authOptional: !!known,
    allowInsecureAuth: !tls, // else no login is taken before STARTTLS
    authMethods: ['PLAIN', 'LOGIN'],
    size: maxBytes,
    ...(tls ? { key: tls.key, cert: tls.cert } : { disabledCommands: ['STARTTLS'] }),
    maxClients: 50,
    socketTimeout: 120_000,
    onAuth(auth, session, cb) {
      const ip = session.remoteAddress;
      if (limiter.blocked(ip)) return cb(refuse(454, '4.7.0 Too many wrong logins: try again in 15 minutes'));
      const name = String(auth.username ?? '').trim().toLowerCase();
      const alias = aliasOf(name.includes('@') ? name : `${name}@${domain}`, domain);
      Promise.resolve(alias ? check(alias, auth.password) : false).then((right) => {
        if (!right) {
          limiter.fail(ip);
          log(`login: refused from ${ip}`);
          return cb(refuse(535, wrong));
        }
        limiter.ok(ip);
        checked.set(session.id, right);
        cb(null, { user: alias });
      }).catch((e) => { log(`login: ${e.message}`); cb(refuse(454, `4.7.0 Try again later: ${e.message}`)); });
    },
    onClose(session) { checked.delete(session.id); },
    onMailFrom(address, session, cb) {
      if (!session.user) {
        const who = known?.(session);
        if (!who) return cb(refuse(530, '5.7.0 Log in first: no PigeonOS account is logged in for this user'));
        session.user = who.alias;
        checked.set(session.id, who.checked);
      }
      // What is delivered always says the person's own address, whatever is given here: sendmail without -f
      // guesses one from the machine's name (ann@laptop, or ann@example.com@laptop). Somebody else's address
      // on this domain isn't a guess, and is refused; so is one in the message's From (the bridge's check).
      const a = aliasOf(address.address, domain);
      if (a && a !== session.user) return cb(refuse(553, `5.7.1 Send as ${own(session)}, not ${a}@${domain}`));
      cb();
    },
    onRcptTo(address, session, cb) {
      if (session.envelope.rcptTo.length >= 50) return cb(refuse(452, '4.5.3 Too many recipients'));
      cb();
    },
    onData(stream, session, cb) {
      const chunks = [];
      let size = 0;
      stream.on('data', (c) => { size += c.length; if (size <= maxBytes) chunks.push(c); });
      stream.on('end', () => {
        if (stream.sizeExceeded || size > maxBytes) return cb(refuse(552, '5.3.4 Message too big'));
        send(session.user, Buffer.concat(chunks), session.envelope.rcptTo.map((r) => r.address.toLowerCase()), checked.get(session.id)).then((r) => {
          if (r.error) return cb(refuse(550, `5.7.1 ${r.error}`));
          // Taken when anyone got it or will be tried again; what failed for some is said.
          if (!r.delivered.length && !r.later) return cb(refuse(554, `5.0.0 ${r.failed.map((f) => `${f.to}: ${f.error}`).join('; ').slice(0, 400)}`));
          const some = r.failed.length ? `; not delivered to ${r.failed.map((f) => f.to).join(', ')}` : '';
          cb(null, `2.0.0 ${r.later ? 'Taken, some later' : 'Delivered'}${some}`.slice(0, 480));
        }).catch((e) => { log(`submit: ${e.message}`); cb(refuse(451, '4.3.0 Try again later')); });
      });
    },
  };
}
