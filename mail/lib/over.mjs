/**
 * Mail programs on another machine, over the mesh. sender.mjs there takes the program's mail on that
 * machine only, and hands it to the bridge here as sealed records in the bridge's own box on the storage
 * servers: no address of the bridge's to know, no port to forward, whatever network that machine is on.
 *
 *   sender -> bridge   { t: 'login', id, alias, password }
 *                      { t: 'mail', id, alias, password, n, of, raw, rcpt }   raw base64, in parts
 *   bridge -> sender   { t: 'login', id, ok }
 *                      { t: 'taken', id }, then { t: 'done', id, error? | delivered, failed, later }
 *
 * Every record is sealed to the other side's keys and signed (lib/loft.mjs, under an app name of its own).
 * The sender has no account: it makes its keys when it starts and is named by its public key. What says who
 * is sending is the person's mail password, in every record, so a part is only kept once it checks out. The
 * sender takes answers only from the key that holds the bridge's PigeonIdP name.
 */
import * as unsea from 'unsea';
import { boxRoom, openMessage, sealMessage } from './loft.mjs';
import { createAssembler, newId, splitMail, validId } from './parts.mjs';

export const SEND_APP = 'pigeonmail-send';
/** A request older (or newer) than this isn't looked at, and its id is remembered as long: none runs twice. */
export const FRESH_MS = 10 * 60_000;

/** A public key's own words for itself, as { pub }: openMessage then checks the signature is that key's. */
const selfNamed = async (name) => ({ pub: name });

/**
 * The bridge's side. login(alias, password) -> boolean; deliver(alias, id, raw, rcpt) -> { error } or
 * { delivered, failed, later }. mesh: { open, putInBox }. loadSeen/saveSeen keep the ids that ran.
 */
export async function receiveSends({ mesh, me, login, deliver, maxParts, loadSeen = () => ({}), saveSeen = () => {}, log = () => {}, now = Date.now }) {
  const seen = new Map(Object.entries(loadSeen()));
  const assembler = createAssembler({ maxParts, maxAgeMs: FRESH_MS });
  const fresh = (at) => Math.abs(now() - at) < FRESH_MS;
  /** False when this id ran already. */
  const first = (id) => {
    for (const [k, at] of seen) if (now() - at > 2 * FRESH_MS) seen.delete(k);
    if (seen.has(id)) return false;
    seen.set(id, now());
    saveSeen(Object.fromEntries(seen));
    return true;
  };
  async function handle(value) {
    const m = await openMessage({ app: SEND_APP, me, value, findRecord: selfNamed });
    const p = m?.payload;
    if (!p || !validId(p.id) || !p.reply?.epub) return;
    const answer = async (payload) => {
      const record = { epub: p.reply.epub, ...(p.reply.kpub ? { kpub: p.reply.kpub } : {}) };
      const { key, value: sealed } = await sealMessage({ app: SEND_APP, me, to: m.from, record, payload: { id: p.id, ...payload } });
      await mesh.putInBox(SEND_APP, m.from, key, sealed);
    };
    const say = (payload) => answer(payload).catch((e) => log(`over the mesh: answer not written: ${e.message}`));
    if (!fresh(m.at)) return say({ t: p.t === 'login' ? 'login' : 'done', ok: false, error: "that machine's clock is wrong, or the message is old" });
    const alias = String(p.alias ?? '').toLowerCase();
    const right = login(alias, p.password);
    if (p.t === 'login') {
      if (!right) log('login: refused, over the mesh');
      return say({ t: 'login', ok: right });
    }
    if (p.t !== 'mail') return;
    if (!right) return say({ t: 'done', error: 'wrong name or mail password' });
    const whole = assembler.add(`${m.from}/${alias}`, { ...p, mail: 1 });
    if (!whole || !first(whole.id)) return;
    await say({ t: 'taken' });
    // Not waited for: a slow mail server doesn't hold up the next person.
    void deliver(alias, whole.id, whole.raw, whole.first.rcpt)
      .then((r) => say({ t: 'done', ...r }), (e) => { log(`over the mesh: ${e.message}`); return say({ t: 'done', error: 'the bridge could not send it' }); });
  }
  return watchBox({ mesh, pub: me.keys.pub, handle, log });
}

/** The sender's side: login and send, as submissionOptions (submit.mjs) wants them. */
export async function openSender({ mesh, bridgeAlias, log = () => {}, loginMs = 45_000, takenMs = 90_000, doneMs = 60_000 }) {
  const keys = JSON.parse(JSON.stringify(await unsea.generateRandomPair()));
  const me = { alias: keys.pub, keys };
  const waiting = new Map();
  let known = null;
  const bridge = async () => {
    if (known && Date.now() - known.at < 10 * 60_000) return known.record;
    const record = await mesh.findRecord(bridgeAlias, 10_000).catch(() => null);
    if (record) known = { at: Date.now(), record };
    if (!known) throw new Error(`no mail bridge named ${bridgeAlias} on the mesh`);
    return known.record;
  };
  const handle = async (value) => {
    const m = await openMessage({ app: SEND_APP, me, value, findRecord: async (a) => (a === bridgeAlias ? bridge() : null) });
    waiting.get(m?.payload?.id)?.(m.payload);
  };
  const box = await watchBox({ mesh, pub: keys.pub, handle, log });
  const put = async (payload) => {
    const record = await bridge();
    const { key, value } = await sealMessage({ app: SEND_APP, me, to: bridgeAlias, record, payload: { ...payload, reply: { epub: keys.epub, ...(keys.kpub ? { kpub: keys.kpub } : {}) } } });
    await mesh.putInBox(SEND_APP, record.pub, key, value);
  };
  /** The answers to one id, those that came before next() too. next(want, ms): the first that `want` takes, or null. */
  const answers = (id) => {
    const got = [];
    let look = null;
    waiting.set(id, (p) => { got.push(p); look?.(); });
    return {
      next: (want, ms) => new Promise((resolve) => {
        const end = (p) => { clearTimeout(t); look = null; resolve(p); };
        const t = setTimeout(() => end(null), ms);
        look = () => { const p = got.find(want); if (p) end(p); };
        look();
      }),
      end: () => waiting.delete(id),
    };
  };
  return {
    /** True or false; throws when the bridge can't be reached. */
    async login(alias, password) {
      const id = newId();
      const back = answers(id);
      try {
        await put({ t: 'login', id, alias, password });
        const p = await back.next((x) => x.t === 'login', loginMs);
        if (!p) throw new Error('the mail bridge did not answer');
        if (p.error) throw new Error(p.error);
        return p.ok === true;
      } finally { back.end(); }
    },
    async send(alias, password, raw, rcpt) {
      const id = newId();
      const back = answers(id);
      try {
        for (const part of splitMail('mail', id, raw, { rcpt })) await put({ ...part, alias, password });
        if (!await back.next((x) => x.t === 'taken' || x.t === 'done', takenMs)) throw new Error('the mail bridge did not answer');
        const done = await back.next((x) => x.t === 'done', doneMs);
        // Taken and still at it: it is the bridge's now (it tells Mail how it goes). Saying "try again" here
        // would send it twice.
        if (!done) return { delivered: [], failed: [], later: rcpt.length };
        return done.error ? { error: done.error } : { delivered: done.delivered ?? [], failed: done.failed ?? [], later: done.later ?? 0 };
      } finally { back.end(); }
    },
    close: () => box.close(),
  };
}

/** A box's messages, those there and those that come, one at a time, each deleted once handled. */
async function watchBox({ mesh, pub, handle, log }) {
  const box = await mesh.open(await boxRoom(SEND_APP, pub));
  const taken = new Set();
  let busy = Promise.resolve();
  const take = (key, value) => {
    if (!key.startsWith('m/') || taken.has(key)) return;
    taken.add(key);
    if (taken.size > 5000) taken.delete(taken.values().next().value);
    busy = busy.then(() => handle(value)).catch((e) => log(`over the mesh: ${e.message}`)).then(() => box.delete('public', key).catch(() => {}));
  };
  box.on('change', (e) => { if (e.op === 'upsert' && e.record) take(e.key, e.record.value); });
  for (const r of await box.list('public').catch(() => [])) take(r.key, r.value);
  return { close: () => box.close().catch(() => {}) };
}
