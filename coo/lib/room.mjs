/**
 * A room: what is said goes to whoever is in it now, over the mesh, and is kept nowhere: not on a storage server, not on a
 * disk, not for later. It is sent to each of them directly, never broadcast: PeerPigeon's peers remember recent broadcasts
 * and give them to newcomers. Each message is signed by its sender with an UnSea hybrid signature (P-256 and ML-DSA-65) and
 * encrypted with AES-256-GCM under a key made from the room's secret; relays and peers on the way see neither.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import * as unsea from 'unsea';
import { DEFAULT_NAME } from './config.mjs';
import { meetingPlace } from './mesh.mjs';
import { cleanName, cleanText } from './text.mjs';

/** A message older (or newer) than this by our clock is dropped, and its id is remembered as long: none is shown twice. */
export const FRESH_MS = 2 * 60_000;
const AGAIN_MS = 1500;
/** Once one person has it, how long the rest get: somebody who just left never answers. */
const REST_MS = 3000;

/** What only people with the room's secret can write and read. */
export function sealer(room) {
  const key = Buffer.from(hkdfSync('sha256', room.secret, meetingPlace(room), 'coo-room-v1', 32));
  return {
    seal(value) {
      const iv = randomBytes(12);
      const c = createCipheriv('aes-256-gcm', key, iv);
      return Buffer.concat([iv, c.update(JSON.stringify(value), 'utf8'), c.final(), c.getAuthTag()]).toString('base64url');
    },
    open(text) {
      try {
        const b = Buffer.from(text, 'base64url');
        const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
        d.setAuthTag(b.subarray(-16));
        return JSON.parse(Buffer.concat([d.update(b.subarray(12, -16)), d.final()]).toString('utf8'));
      } catch { return null; }
    },
  };
}

const signedText = (place, m) => JSON.stringify(['coo-message', 1, place, m.id, m.at, m.text, m.alias ?? null, m.name ?? null]);

export async function writeMessage(room, me, text, at = Date.now()) {
  const m = { t: 'm', id: randomBytes(12).toString('hex'), at, text, ...(me.alias ? { alias: me.alias } : { name: me.name }), pub: me.keys.pub, qpub: me.keys.qpub };
  return { ...m, sig: await unsea.signMessage(signedText(meetingPlace(room), m), me.keys) };
}

/** A message as it is shown, or null: not whole, not signed by the keys in it for this room, or not of now. */
export async function readMessage(room, m, now = Date.now()) {
  if (m?.t !== 'm' || !/^[0-9a-f]{24}$/.test(m.id ?? '') || typeof m.text !== 'string' || !Number.isSafeInteger(m.at)) return null;
  if (typeof m.pub !== 'string' || typeof m.qpub !== 'string' || Math.abs(now - m.at) > FRESH_MS) return null;
  if (!(await unsea.verifyMessage(signedText(meetingPlace(room), m), m.sig, { pub: m.pub, qpub: m.qpub }).catch(() => false))) return null;
  const text = cleanText(m.text);
  if (!text.trim()) return null;
  return { id: m.id, at: m.at, text, pub: m.pub, qpub: m.qpub, alias: typeof m.alias === 'string' ? cleanName(m.alias).toLowerCase() : null, name: cleanName(m.name) || DEFAULT_NAME };
}

export function openRoom({ mesh, room, me, config, onMessage, onHere = () => {} }) {
  const box = sealer(room);
  const seen = new Map();
  const asked = new Map();
  const waiting = new Map(); // id -> told by whom it was got
  let here = 0;

  /** Whether a name is this signer's: true, false, or null when it can't be asked now. */
  const owns = async (alias, { pub, qpub }) => {
    const is = (r) => r.pub === pub && r.qpub === qpub;
    const known = config.known()[alias];
    if (known) return is(known);
    if (!asked.has(alias)) asked.set(alias, mesh.find(alias, 8000).catch(() => undefined).finally(() => asked.delete(alias)));
    const record = await asked.get(alias);
    if (record === undefined) return null;
    if (!record) return false;
    config.remember(alias, record);
    return is(record);
  };
  const show = async (m) => {
    // Everything here came in, so it is never `>`: this account on another device is still the other end.
    let name = m.name === DEFAULT_NAME ? DEFAULT_NAME : `${m.name} (guest)`;
    if (m.pub === me.keys.pub && m.qpub === me.keys.qpub) name = me.name;
    else if (m.alias) { const ok = await owns(m.alias, m); name = ok ? m.alias : `${m.alias} (${ok === null ? 'not checked' : 'NOT this account'})`; }
    await onMessage({ ...m, mine: false, name });
  };

  let queue = Promise.resolve();
  /** Everyone in the room now, as [node, peer id]; someone met through two relays is there twice. */
  const everyone = () => mesh.nodes.flatMap((node) => {
    const own = node.getClientId();
    return [...new Set([...node.getConnectedPeers(), ...node.getGlobalPeers()])].filter((id) => id && id !== own).map((id) => [node, id]);
  });
  const tell = (node, to, value) => { try { node.sendDirect(to, { coo: 1, c: box.seal(value) }); } catch { /* just left */ } };
  const take = (node, from, data) => {
    const m = data?.coo === 1 && typeof data.c === 'string' ? box.open(data.c) : null;
    if (!m) return;
    if (m.t === 'got') { waiting.get(m.id)?.(from); return; }
    if (m.t !== 'm' || waiting.has(m.id)) return;
    // Sent again until it is answered, and through more than one relay: shown once, answered each time.
    if (seen.has(m.id)) { if (seen.get(m.id).ok) tell(node, from, { t: 'got', id: m.id }); return; }
    const entry = { at: Date.now(), ok: false };
    seen.set(m.id, entry);
    for (const [id, e] of seen) if (Date.now() - e.at > 2 * FRESH_MS) seen.delete(id);
    queue = queue.then(async () => {
      const read = await readMessage(room, m);
      if (!read) return;
      entry.ok = true;
      tell(node, from, { t: 'got', id: m.id });
      await show(read);
    }).catch(() => {});
  };
  const count = () => { const n = Math.max(...mesh.nodes.map((x) => x.getConnectedPeers().length)); if (!n !== !here) onHere(n > 0); here = n; };
  for (const node of mesh.nodes) {
    node.on('message', (e) => { if (!e.local && e.kind === 'direct') take(node, e.fromPeerId, e.data); });
    node.on('peerConnected', count);
    node.on('peerDisconnected', count);
  }
  count();

  return {
    here: () => here > 0,
    /** Says it to everyone here: true once somebody has it, false when nobody did in time. Then it is gone. */
    async send(text, ms = 8000) {
      const clean = cleanText(text).trimEnd();
      if (!clean.trim()) return null;
      const m = await writeMessage(room, me, clean);
      const got = new Set();
      let answered = () => {};
      let until = Date.now() + ms;
      waiting.set(m.id, (from) => { if (!got.size) until = Math.min(until, Date.now() + REST_MS); got.add(from); answered(); });
      seen.set(m.id, { at: Date.now(), ok: false });
      while (Date.now() < until) {
        const left = everyone().filter(([, id]) => !got.has(id));
        if (got.size && !left.length) break;
        for (const [node, id] of left) tell(node, id, m); // one sent the moment two peers link can be lost
        const end = Date.now() + Math.min(AGAIN_MS, until - Date.now());
        while (Date.now() < end && !(got.size && everyone().every(([, id]) => got.has(id)))) {
          await new Promise((resolve) => { const t = setTimeout(resolve, Math.max(1, end - Date.now())); answered = () => { clearTimeout(t); resolve(); }; });
        }
      }
      waiting.delete(m.id);
      return got.size > 0;
    },
    settled: () => queue,
  };
}
