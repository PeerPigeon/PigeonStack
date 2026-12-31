/**
 * What coo keeps on this device, in ~/.config/coo (readable by this user only): settings.json, the network, the
 * rooms and their secrets; account.json, the PigeonIdP account after `coo login`; guest.json, the keys used without one.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import * as unsea from 'unsea';
import { loggedIn } from '../../mail/lib/here.mjs';
import { cleanName, validLabel } from './text.mjs';

export const DEFAULT_NETWORK = 'coo';
export const DEFAULT_NAME = 'coo';
const PREFIX = 'coo1.';

export function openConfig(dir = process.env.COO_HOME || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'coo')) {
  const file = (name) => path.join(dir, name);
  const read = (name) => {
    let text;
    try { text = readFileSync(file(name), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    // Not started over: the rooms' secrets are in it.
    try { return JSON.parse(text); } catch { throw new Error(`${file(name)} can't be read as JSON: mend it or move it away`); }
  };
  const write = (name, value) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = file(`${name}.${process.pid}.tmp`);
    writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file(name));
  };
  const settings = () => ({ network: DEFAULT_NETWORK, name: DEFAULT_NAME, rooms: [], room: null, ...read('settings.json') });
  const change = (fn) => { const s = settings(); const out = fn(s); write('settings.json', s); return out; };
  const inNetwork = (s) => s.rooms.filter((r) => r.network === s.network);

  return {
    dir,
    settings,
    /** The room chat happens in: { network, room, secret }, or null. */
    current() { const s = settings(); return inNetwork(s).find((r) => r.room === s.room) ?? null; },
    rooms() { return inNetwork(settings()); },
    /** Switches to a room already here, or makes it. */
    useRoom(name) {
      if (!validLabel(name)) throw new Error(`Not a room name: ${cleanName(name)} (small letters, digits, - _ .)`);
      return change((s) => {
        let found = inNetwork(s).find((r) => r.room === name);
        const made = !found;
        if (made) { found = { network: s.network, room: name, secret: randomBytes(32).toString('base64url') }; s.rooms.push(found); }
        s.room = name;
        return { ...found, made };
      });
    },
    /** Joins with an invite. Another room here with the same name keeps it; this one gets a number. */
    join(invite) {
      const r = readInvite(invite);
      return change((s) => {
        s.network = r.network;
        const same = inNetwork(s).find((x) => x.secret === r.secret);
        if (same) { s.room = same.room; return { ...same, made: false }; }
        let name = r.room;
        for (let n = 2; inNetwork(s).some((x) => x.room === name); n++) name = `${r.room.slice(0, 58)}-${n}`;
        const room = { network: r.network, room: name, secret: r.secret, ...(name === r.room ? {} : { as: r.room }) };
        s.rooms.push(room);
        s.room = name;
        return { ...room, made: true };
      });
    },
    leave(name) {
      return change((s) => {
        const i = s.rooms.findIndex((r) => r.network === s.network && r.room === name);
        if (i < 0) return false;
        s.rooms.splice(i, 1);
        if (s.room === name) s.room = null;
        return true;
      });
    },
    setNetwork(name) {
      if (!validLabel(name)) throw new Error(`Not a network name: ${cleanName(name)} (small letters, digits, - _ .)`);
      change((s) => { s.network = name; s.room = inNetwork(s)[0]?.room ?? null; });
    },
    setName(name) {
      const clean = cleanName(name);
      if (!clean) throw new Error('A name needs a letter or a digit');
      change((s) => { s.name = clean; });
      return clean;
    },
    /** Who this device speaks as: the account (coo login, else the one logged in on PigeonOS), or a guest. */
    async me() {
      const s = settings();
      const account = read('account.json') ?? (s.loggedOut ? null : loggedIn());
      if (account?.keys?.priv && account.alias) {
        if (!unsea.hasPostQuantumKeys(account.keys)) throw new Error(`${account.alias} was signed in before post-quantum keys: coo login ${account.alias}`);
        return { alias: account.alias, name: account.alias, keys: account.keys };
      }
      let guest = read('guest.json');
      if (!guest?.keys?.priv || !unsea.hasPostQuantumKeys(guest.keys)) { guest = { keys: JSON.parse(JSON.stringify(await unsea.generateRandomPair())) }; write('guest.json', guest); }
      return { alias: null, name: s.name, keys: guest.keys };
    },
    saveAccount(alias, keys) { write('account.json', { alias, keys }); change((s) => { delete s.loggedOut; }); },
    /** The account logged in on PigeonOS, if there is one: `coo login` alone goes back to it. */
    machineAccount: () => loggedIn(),
    useMachineAccount() { rmSync(file('account.json'), { force: true }); change((s) => { delete s.loggedOut; }); },
    logout() { rmSync(file('account.json'), { force: true }); change((s) => { s.loggedOut = true; }); },
    /** Accounts' keys once looked up. A PigeonIdP name is its first key's for ever, so these never go stale. */
    known: () => read('known.json') ?? {},
    remember(alias, { pub, qpub }) { write('known.json', { ...read('known.json'), [alias]: { pub, qpub } }); },
  };
}

export const makeInvite = ({ network, room, secret, as }) => PREFIX + Buffer.from(JSON.stringify([network, as ?? room, secret])).toString('base64url');
export const isInvite = (s) => String(s ?? '').startsWith(PREFIX);
export function readInvite(invite) {
  let parts;
  try { parts = JSON.parse(Buffer.from(String(invite).trim().slice(PREFIX.length), 'base64url').toString('utf8')); } catch { parts = null; }
  const [network, room, secret] = Array.isArray(parts) ? parts : [];
  if (!isInvite(invite) || !validLabel(network) || !validLabel(room) || !/^[\w-]{43}$/.test(secret ?? '')) throw new Error("That invite isn't whole: copy all of it (coo invite shows it)");
  return { network, room, secret };
}
