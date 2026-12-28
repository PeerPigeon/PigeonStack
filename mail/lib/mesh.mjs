/**
 * The bridge on the mesh: a PeerPigeon peer (WebRTC from werift in Node) linked to the storage servers
 * through the relay beside it, with its own PigeonIdP account in Loft's namespace, so it reads and writes
 * Mail inboxes exactly as Loft does.
 */
import { existsSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import path from 'node:path';
import * as unsea from 'unsea';
import { ACCOUNTS_ROOM, createAccountStore } from 'pigeonidp/accounts';
import { createAccountRecord, validAlias } from 'pigeonidp/records';
import { boxRoom } from './loft.mjs';

/** Loft's PigeonIdP namespace (PigeonChess's: one name is one person in both). */
export const NAMESPACE = 'pigeon-chess';

const WEBRTC_GLOBALS = [
  'RTCCertificate', 'RTCDataChannel', 'RTCDataChannelEvent', 'RTCDtlsTransport', 'RTCError', 'RTCIceCandidate',
  'RTCIceTransport', 'RTCPeerConnection', 'RTCPeerConnectionIceEvent', 'RTCSctpTransport', 'RTCSessionDescription',
];
export async function installWebRtc() {
  const g = globalThis;
  if (typeof g.WebSocket !== 'function') g.WebSocket = (await import('ws')).WebSocket;
  if (typeof g.RTCPeerConnection === 'function') return;
  const werift = await import('werift');
  for (const name of WEBRTC_GLOBALS) if (g[name] === undefined && werift[name] !== undefined) g[name] = werift[name];
  const Base = werift.RTCPeerConnection;
  g.RTCPeerConnection = class BridgePeerConnection extends Base { constructor(config = {}) { super({ ...config, iceCandidatePoolSize: 0 }); } };
}

/** The bridge's account (made the first time, kept only in its data folder, readable by it alone). */
export async function loadAccount(dir, alias) {
  const file = path.join(dir, 'account.json');
  if (existsSync(file)) {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    if (saved.alias !== alias) throw new Error(`${file} is the account "${saved.alias}", not "${alias}" (MAIL_ALIAS)`);
    return saved;
  }
  if (!validAlias(alias)) throw new Error(`Not a PigeonIdP name: ${alias}`);
  const keys = await unsea.generateRandomPair();
  const password = Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(24))).toString('base64url');
  const record = await createAccountRecord({ alias, namespace: NAMESPACE, keys, password });
  const saved = { alias, keys, password, record };
  writeFileSync(file, JSON.stringify(saved), { mode: 0o600 });
  chmodSync(file, 0o600);
  return saved;
}

export async function startMesh({ signal, log = console.log, session = 'bridge' }) {
  await installWebRtc();
  const { PeerPigeonNode } = await import('peerpigeon');
  const node = new PeerPigeonNode({
    ...(signal ? { signalingServer: signal, automaticSignalingServer: false } : {}),
    networkId: 'pigeonmail',
    sessionId: session,
    crypto: {},
    // The servers push a change to a room's watchers for these keys: Loft's app messages (m/), and the
    // admin's grants and keys (g/, admin) and the bridge's own records (ask/, info).
    storage: { dbName: `pigeonmail-${session}`, replicate: ['m/', 'g/', 'admin', 'ask/', 'info'] },
  });
  node.on?.('error', (e) => log(`PeerPigeon: ${e?.message ?? e}`));
  await node.start();
  // Known of is not linked: a server is listed on the relay at once, and linked (WebRTC) some seconds later.
  // Nothing is written before then, or it would stay on this machine.
  const open = (room, options = {}) => node.openStorage(room, options);
  const until = Date.now() + 600_000; // a first link can take a couple of minutes
  while (!node.storageServers && Date.now() < until) await new Promise((r) => setTimeout(r, 200));
  const probe = await open(ACCOUNTS_ROOM);
  while (probe.serverCount() === 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 500));
  const linked = probe.serverCount() > 0;
  await probe.close().catch(() => {});
  if (!linked) { await node.destroy().catch(() => {}); throw new Error(`No storage server linked through ${signal ?? 'the public relays'} in 10 minutes`); }
  const accounts = createAccountStore({ open });
  return {
    node,
    open,
    accounts,
    /** An account's newest record in Loft's namespace, or null. */
    findRecord: (alias, waitMs = 4000) => accounts.find(NAMESPACE, alias, { waitMs }),
    /** Puts a record in someone's inbox for the app, waiting for the storage servers to take it. */
    async putInBox(app, pub, key, value) {
      const room = await open(await boxRoom(app, pub));
      try {
        await room.put('public', key, value, { waitForServers: true });
        if (room.serverCount() === 0) throw new Error('the storage servers could not be reached');
      } finally { await room.close().catch(() => {}); }
    },
    async stop() { await accounts.close?.().catch(() => {}); await node.destroy().catch(() => {}); },
  };
}

/** The bridge's name claimed for its key (once), and still its own. */
export async function claimName(mesh, account) {
  const result = await mesh.accounts.publish(account.record, account.keys);
  if (result === 'taken') throw new Error(`The name "${account.alias}" belongs to another account: set MAIL_ALIAS to another name`);
  const found = await mesh.findRecord(account.alias, 10_000);
  if (!found || found.pub !== account.keys.pub) throw new Error(`"${account.alias}" isn't this bridge's account on the storage servers`);
  return found;
}
