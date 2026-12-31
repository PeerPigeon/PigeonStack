/**
 * coo on the PeerPigeon mesh. Relays only introduce peers. COO_RELAY when set; else the one PigeonStack runs on this
 * machine, and a local relay the public ones list (or the public ones themselves) for people elsewhere.
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PeerPigeonNode } from 'peerpigeon';
import { createAccountStore } from 'pigeonidp/accounts';
import { openAccountRecord, upgradeAccountRecord, verifyAccountRecord } from 'pigeonidp/records';

/** The accounts PeerPigeon's apps share (Loft, Chess, Jot, PigeonOS): one name is one person in all of them. */
export const NAMESPACE = 'pigeon-chess';
const OWN_RELAY = 'ws://127.0.0.1:8788/ws';
const PUBLIC_RELAYS = ['wss://peer.ooo/ws', 'wss://decentralize.ooo/ws', 'wss://oooooooooooooooooooooooooooo.ooo/ws'];

const answers = (relay) => fetch(relay.replace(/^ws/, 'http').replace(/\/ws$/, '/health'), { signal: AbortSignal.timeout(1000) }).then((r) => r.ok, () => false);

/** Where a room's people meet: a hash, so a relay learns neither the room's name nor its secret. */
export const meetingPlace = ({ network, as, room, secret }) => createHash('sha256').update(`coo:v1:meet:${network}:${as ?? room}:${secret}`).digest('hex');

/** Whether the PigeonStack here is kept to its own network (./pigeon up --local): then so is coo. */
export function stackIsLocal(files = [fileURLToPath(new URL('../../.env', import.meta.url)), path.join(os.homedir(), 'PigeonStack/.env')]) {
  for (const file of files) {
    try { return /^\s*RELAY_FEDERATION=["']?off["']?\s*(#.*)?$/m.test(readFileSync(file, 'utf8')); } catch { /* none there */ }
  }
  return false;
}

/** Local relays the public ones list, with a certificate of their own. */
async function listedRelays() {
  for (const relay of PUBLIC_RELAYS) {
    try {
      const r = await fetch(relay.replace(/^ws/, 'http').replace(/\/ws$/, '/api/v1/relays'), { signal: AbortSignal.timeout(4000) });
      if (!r.ok) continue;
      return ((await r.json())?.relays ?? []).filter((x) => x?.relay_kind === 'local' && /^wss:\/\//.test(x.url ?? '') && !/\/t\/[0-9a-f]{64}\/ws$/.test(x.url)).map((x) => x.url);
    } catch { /* the next */ }
  }
  return [];
}

/** The relays to meet through, each { relays, auto, name }. All are used at once: people in a room can be on different ones. */
export async function ways(env = process.env) {
  if (env.COO_RELAY) return [{ relays: [env.COO_RELAY], auto: false, name: env.COO_RELAY }];
  const own = await answers(OWN_RELAY);
  const local = own && stackIsLocal();
  const out = own ? [{ relays: [OWN_RELAY], auto: false, name: `this machine's PigeonStack${local ? ', which is kept to its own network' : ''}` }] : [];
  if (local) return out;
  // In one order for everybody, so that people meet on the same one. The cloud relays only when none of these is there.
  const listed = (await listedRelays()).sort();
  const up = (await Promise.all(listed.map(async (r) => ((await answers(r)) ? r : null)))).filter(Boolean);
  out.push(up.length ? { relays: up, auto: false, name: 'a local relay' } : { relays: PUBLIC_RELAYS, auto: true, name: 'the public relays' });
  return out;
}

/**
 * Joins a room's mesh (or, with none, only a place to look accounts up from): { nodes, accounts, linked(), close }. The
 * node's storage is on for looking up PigeonIdP accounts and nothing else: no message is ever put in it.
 */
export async function connect({ room = null, env = process.env, say = () => {} } = {}) {
  const session = room ? meetingPlace(room) : createHash('sha256').update(randomBytes(32)).digest('hex');
  const chosen = await ways(env);
  say(`Connecting through ${chosen.map((w) => w.name).join(' and ')}`);
  const nodes = (await Promise.all(chosen.map(async (way) => {
    const node = new PeerPigeonNode({
      networkId: room ? `coo-${room.network}` : 'coo', sessionId: session,
      signalingServer: way.relays[0], signalingServers: way.relays.slice(1), automaticSignalingServer: way.auto,
      ...(way.auto ? {} : { relayDirectory: false }),
      crypto: {}, storage: {},
    });
    node.on?.('error', () => {});
    try { await node.start(); return node; } catch { await node.destroy().catch(() => {}); return null; }
  }))).filter(Boolean);
  if (!nodes.length) throw new Error('The mesh could not be reached: no relay answered');
  const stores = nodes.map((node) => createAccountStore({ open: (name, options) => node.openStorage(name, options), linkMs: 30_000 }));
  return {
    nodes,
    /** An account's newest record; null when nobody has the name; throws when it can't be asked. */
    find: (alias, waitMs = 15_000) => Promise.any(stores.map((s) => s.find(NAMESPACE, alias, { waitMs }))),
    publish: (record, keys) => Promise.any(stores.map((s) => s.publish(record, keys))),
    async close() { for (const s of stores) await s.close?.().catch(() => {}); for (const n of nodes) await n.destroy().catch(() => {}); },
  };
}

/** An account's keys, opened here with its password; the password goes nowhere. */
export async function openAccount(mesh, alias, password) {
  let record;
  try { record = await mesh.find(alias); } catch { return { error: 'No storage server could be reached to look the account up: try again' }; }
  if (!record || !(await verifyAccountRecord(record))) return { error: `No PigeonIdP account is called ${alias}` };
  try {
    if (record.v === 2 || record.qpub) return { alias: record.alias.trim().toLowerCase(), keys: await openAccountRecord(record, password) };
    // From before post-quantum keys: moved over at sign-in, as every app does.
    const up = await upgradeAccountRecord(record, password);
    await mesh.publish(up.record, up.keys);
    return { alias: up.record.alias.trim().toLowerCase(), keys: up.keys };
  } catch { return { error: 'Wrong password' }; }
}
