/**
 * Who may have an address: the domain's admin (whoever owns this PigeonStack: its owner.json, the key
 * `./pigeon claim` gave it, the account signed in to console.peerpigeon.io) turns addresses on and off in
 * the Console. Having a PigeonIdP account is not enough; turning it on in Mail only asks.
 *
 *   pigeonmail/grants/<domain>   owned by the admin's key (only it writes there):
 *     admin        { v: 1, epub, kpub }          the admin's keys to seal to (public keys)
 *     g/<tag>      { v: 1, b, o }                one name: { alias, on, at } sealed to the bridge (b) and to
 *                                                the admin (o); nobody else learns who has an address
 *   pigeonmail/bridge/<domain>   owned by the bridge's key:
 *     info         { v: 1, domain, host, alias, admin, at }   so the Console knows whose bridge it is
 *     ask/<tag>    { v: 1, o }                   a name that asked (turned it on in Mail), sealed to the admin
 *
 * The tag of a name is a hash of the domain and the name, so the rooms show neither.
 */
import * as unsea from 'unsea';

export const grantsRoom = (domain) => `pigeonmail/grants/${domain}`;
export const bridgeRoom = (domain) => `pigeonmail/bridge/${domain}`;

export async function nameTag(domain, alias) {
  const bytes = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(`pigeonmail-name-v1:${domain}:${String(alias).toLowerCase()}`)));
  return Buffer.from(bytes).toString('hex').slice(0, 40);
}

const seal = async (value, to) => unsea.encryptMessageWithMeta(JSON.stringify(value), to.kpub ? { epub: to.epub, kpub: to.kpub } : { epub: to.epub });
const open = async (sealed, keys) => { try { return JSON.parse(String(await unsea.decryptMessageWithMeta(sealed, keys))); } catch { return null; } };

/** The admin's key: the owner this PigeonStack was claimed for (owner.json), or none. */
export function adminOf(ownerJson) {
  const owner = typeof ownerJson?.owner === 'string' ? ownerJson.owner.trim() : '';
  return /^[\w-]{20,100}\.[\w-]{20,100}$/.test(owner) ? owner : null;
}

/** Waits until a room is linked to a storage server (or `ms`). */
export async function linked(room, ms = 60_000) {
  if (typeof room.serverCount !== 'function') return true;
  const until = Date.now() + ms;
  while (room.serverCount() === 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 300));
  return room.serverCount() > 0;
}

/**
 * The names the admin turned on, kept current as the admin changes them (pushed by the storage servers).
 * onChange(alias, on) for each change after the first read.
 */
export async function watchGrants({ open: openRoom, domain, admin, me, onChange = () => {} }) {
  const room = await openRoom(grantsRoom(domain), { owner: admin });
  await linked(room);
  const granted = new Map(); // tag -> alias (on)
  let adminKeys = null;
  const take = async (key, value, tell) => {
    if (key === 'admin') {
      if (value && typeof value.epub === 'string') adminKeys = { epub: value.epub, ...(typeof value.kpub === 'string' ? { kpub: value.kpub } : {}) };
      return;
    }
    if (!key.startsWith('g/')) return;
    const inner = value?.b ? await open(value.b, me.keys) : null;
    if (!inner || typeof inner.alias !== 'string' || key !== `g/${await nameTag(domain, inner.alias)}`) return;
    const alias = inner.alias.toLowerCase();
    const was = granted.has(key);
    if (inner.on) granted.set(key, alias); else granted.delete(key);
    if (tell && was !== !!inner.on) onChange(alias, !!inner.on);
  };
  for (const r of await room.list('public').catch(() => [])) await take(r.key, r.value, false);
  room.on('change', (e) => {
    if (e.op === 'upsert' && e.record) void take(e.key, e.record.value, true);
    else if (e.op === 'delete' && e.key.startsWith('g/') && granted.has(e.key)) { const a = granted.get(e.key); granted.delete(e.key); onChange(a, false); }
  });
  return {
    has: (alias) => [...granted.values()].includes(String(alias).toLowerCase()),
    get size() { return granted.size; },
    adminKeys: () => adminKeys,
    close: () => room.close().catch(() => {}),
  };
}

/** The bridge's own room: who its admin is, and the names that asked (sealed to the admin). */
export async function openBridgeRoom({ open: openRoom, domain, host, me, admin }) {
  const room = await openRoom(bridgeRoom(domain), { owner: me.keys.pub, signingKeys: me.keys });
  // A room just opened is linked to its storage servers some seconds later: the record waits for that, so
  // it isn't kept on this machine only (the Console reads it from the servers).
  await linked(room);
  await room.put('public', 'info', { v: 1, domain, host, alias: me.alias, admin, at: Date.now() }, { waitForServers: true }).catch(() => {});
  return {
    async ask(alias, adminKeys) {
      if (!adminKeys) return false;
      await room.put('public', `ask/${await nameTag(domain, alias)}`, { v: 1, o: JSON.parse(JSON.stringify(await seal({ alias, at: Date.now() }, adminKeys))) }, { waitForServers: true });
      return true;
    },
    async answered(alias) {
      const key = `ask/${await nameTag(domain, alias)}`;
      await room.fetch('public', key).catch(() => null);
      await room.delete('public', key).catch(() => {});
    },
    close: () => room.close().catch(() => {}),
  };
}

/** For the Console (and tests): a grant record, sealed to the bridge and the admin. */
export async function grantRecord(domain, alias, on, bridgeKeys, adminKeys, at = Date.now()) {
  const inner = { alias: String(alias).toLowerCase(), on: !!on, at };
  return { key: `g/${await nameTag(domain, alias)}`, value: { v: 1, b: await seal(inner, bridgeKeys), o: await seal(inner, adminKeys) } };
}
