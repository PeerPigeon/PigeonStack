// ./pigeon pair runs this: pairs this machine's relay and PigeonFS with a PeerPigeon account, from id.peer.ooo
// (install, sign in with a passkey or a phone, and the machine shows as yours in the Console).
//
// 1. A one-time pairing room is made here, and id.peer.ooo/#pair=<room>&name=<machine> is opened (or printed,
//    when there is no screen here, to open on any device).
// 2. There, the person signs in (a passkey, a phone's included) and picks the account. The page signs
//    "pair <room> <machine> as <account>" with the account's keys and sends it here over the mesh, in that
//    room. No secret leaves the page: only the signature and the account's public keys.
// 3. Here, the signature is checked against the account's own record (found on the storage servers by its
//    name), the person confirms in the terminal, and the account key is written where `./pigeon claim` writes
//    it. The Console then finds the relay as the account's.
//
//   node pair.mjs <machine name> <owner file> [<owner file>...] [--yes] [--no-open] [--relay ws://...]
// It is read from stdin with the PigeonFS repo as the working folder, so the packages are PigeonFS's own.
import { PeerPigeonNode, DEFAULT_SIGNALING_SERVERS, discoverSignalingRelays } from 'peerpigeon'
import { verifyMessage } from 'unsea'
import { verifyAccountRecord } from 'pigeonidp/records'
import { createAccountStore } from 'pigeonidp/accounts'
import { randomBytes } from 'node:crypto'
import { createReadStream, mkdirSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline/promises'
import path from 'node:path'

const args = process.argv.slice(2)
const flag = (name) => { const i = args.indexOf(name); if (i < 0) return null; args.splice(i, 1); return true }
const option = (name) => { const i = args.indexOf(name); if (i < 0) return null; const v = args[i + 1]; args.splice(i, 2); return v }
const yes = flag('--yes'), noOpen = flag('--no-open')
const relay = option('--relay')
const site = option('--site') ?? 'https://id.peer.ooo/'
const [machine, ...ownerFiles] = args
if (!machine || !ownerFiles.length) { console.error('pair.mjs <machine name> <owner file>...'); process.exit(2) }

// The PeerPigeon apps' accounts (the namespace and domain id.peer.ooo uses).
const NAMESPACE = 'pigeon-chess', DOMAIN = 'peer.ooo'
// The pairing room is met on PeerPigeon's own bootstrap relays, the same ones the page starts from, and no
// others: with this machine's relay first, a relay not in the federation (mesh mode behind a router) kept
// the machine where the page never looked (Dec 26: "the page never sends back to terminal").
// The federated relays on machines (a wss name in the DNS directory; not this machine's own) come first,
// so a pairing still works when the cloud relays are over their daily limit (Dec 27: every one answered
// Cloudflare's Error 1027 and the page never found the machine). The relay used goes in the link, and the
// page meets the machine there.
const ownRelay = await fetch('http://127.0.0.1:8788/health', { signal: AbortSignal.timeout(1500) }).then((r) => r.json()).then((h) => h.node_id).catch(() => null)
const onMachines = relay ? [] : (await discoverSignalingRelays({ bootstrapServer: DEFAULT_SIGNALING_SERVERS[0], fallbackServers: DEFAULT_SIGNALING_SERVERS.slice(1), timeoutMs: 5000 }).catch(() => []))
  .filter((r) => r.kind === 'local' && !r.tunnelOnly && /^wss:\/\//.test(r.url) && !/\/t\//.test(r.url) && r.nodeId !== ownRelay).map((r) => r.url)
const relays = relay ? [relay] : [...new Set([...onMachines, ...DEFAULT_SIGNALING_SERVERS])]
const MINUTES = 10

/** What the page signs (id.peer.ooo, src/pair.js): the same text, field for field. */
const pairText = ({ room, machine, alias, pub, at }) => ['pigeonstack-pair', 1, room, machine, alias, pub, at].join('|')

const room = randomBytes(16).toString('hex')

const node = new PeerPigeonNode({
  networkId: 'pigeonstack-pair', sessionId: room,
  signalingServer: relays[0], signalingServers: relays.slice(1), automaticSignalingServer: false,
  minPeers: 0, maxPeers: 3, storage: {},
})
await node.start()
// The relay this machine is on, for the page (a wss one only: a page can't open anything else).
let on = ''
for (let i = 0; i < 40 && !on; i++) { const u = node.currentRelay?.() ?? ''; if (u) on = u; else await new Promise((r) => setTimeout(r, 250)) }
const link = `${site}#pair=${room}&name=${encodeURIComponent(machine)}${/^wss:\/\//.test(on) ? `&relay=${encodeURIComponent(on)}` : ''}`
// The account records: the PeerPigeon apps' mesh, where the storage servers keep them (any relay PeerPigeon
// finds, a federated local one included).
const accountsNode = new PeerPigeonNode({
  networkId: 'pigeonchess', sessionId: 'global',
  signalingServer: relays[0], signalingServers: relays.slice(1), automaticSignalingServer: !relay,
  minPeers: 0, maxPeers: 3, storage: {},
})
await accountsNode.start()
const accounts = createAccountStore({ open: (r, o) => accountsNode.openStorage(r, o) })

const end = async (code) => {
  clearInterval(beat)
  await Promise.race([Promise.all([accounts.close?.().catch(() => {}), node.destroy?.(), accountsNode.destroy?.()]).catch(() => {}), new Promise((r) => setTimeout(r, 2000))])
  process.exit(code)
}

console.log(`\nPair ${machine} with your PeerPigeon account. Open this, on this computer or any other, or your phone:\n\n  ${link}\n`)
// A screen here: open it in the browser. Over SSH, or with no display, only the link above.
const graphical = !noOpen && !process.env.SSH_CONNECTION && !process.env.SSH_TTY &&
  (process.platform === 'darwin' || process.platform === 'win32' || !!process.env.DISPLAY || !!process.env.WAYLAND_DISPLAY)
if (graphical) {
  const [cmd, ...cmdArgs] = process.platform === 'darwin' ? ['open', link] : process.platform === 'win32' ? ['cmd', '/c', 'start', '', link] : ['xdg-open', link]
  try { spawn(cmd, cmdArgs, { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); console.log('(Opened in your browser.)\n') } catch { /* the link is printed */ }
}
console.log(`Waiting for the page (up to ${MINUTES} minutes; Ctrl+C to stop)…`)

// The page learns this machine is here (and its name) from a beat every 2 s, so it can show "found it".
const say = (data) => node.broadcast({ app: 'pigeonstack-pair', room, ...data })
const beat = setInterval(() => say({ t: 'here', machine }), 2000)
setTimeout(() => { console.log(`No answer in ${MINUTES} minutes: run ./pigeon pair again.`); void end(1) }, MINUTES * 60000).unref?.()

let busy = false
node.on('message', async (m) => {
  const d = m?.data
  if (m?.local || busy || !d || d.app !== 'pigeonstack-pair' || d.room !== room || d.t !== 'pair') return
  busy = true
  try {
    const { alias, pub, at, sig } = d
    const fresh = typeof at === 'number' && Math.abs(Date.now() - at) < MINUTES * 60000
    if (!fresh || typeof alias !== 'string' || typeof pub !== 'string' || typeof sig !== 'string') { say({ t: 'refused', why: 'That pairing is out of date or incomplete. Try again.' }); return }
    say({ t: 'checking' })
    // The account named, from the storage servers: the key that signed must be that account's.
    const record = await accounts.find(NAMESPACE, alias, { waitMs: 30000 }).catch(() => null)
    if (!record || !(await verifyAccountRecord(record).catch(() => false)) || record.pub !== pub) {
      say({ t: 'refused', why: record ? "That key isn't that account's." : `No account called ${alias} was found.` }); return
    }
    const text = pairText({ room, machine, alias: record.alias, pub, at })
    if (!(await verifyMessage(text, sig, { pub: record.pub, qpub: record.qpub }).catch(() => false))) { say({ t: 'refused', why: "The signature doesn't match." }); return }
    const who = `${record.alias.trim().toLowerCase()}@${DOMAIN}`
    if (!yes) {
      say({ t: 'confirm' })
      // This script is read from stdin, so the answer comes from the terminal itself.
      let tty = null
      try { tty = createReadStream('/dev/tty') ; await new Promise((resolve, reject) => { tty.once('open', resolve); tty.once('error', reject) }) } catch { tty = null }
      if (!tty) { say({ t: 'refused', why: `${machine} has no terminal to confirm in: run ./pigeon pair there.` }); console.log('No terminal to confirm in.'); return void end(1) }
      const rl = createInterface({ input: tty, output: process.stdout })
      const answer = (await rl.question(`\nPair ${machine} with ${who}? Its relay and PigeonFS become that account's. [Y/n] `)).trim()
      rl.close(); tty.destroy()
      if (answer && !/^y(es)?$/i.test(answer)) { say({ t: 'refused', why: `Not paired: no on ${machine}.` }); console.log('Not paired.'); return void end(1) }
    }
    const now = Date.now()
    for (const file of ownerFiles) {
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, `${JSON.stringify({ v: 1, owner: pub, at: now, by: 'pair', alias: record.alias }, null, 2)}\n`, { mode: 0o600 })
    }
    console.log(`\nPaired: ${machine} is ${who}'s. It shows in console.peerpigeon.io under Relays (press Refresh).`)
    for (let i = 0; i < 4; i++) { say({ t: 'paired', alias: record.alias }); await new Promise((r) => setTimeout(r, 700)) }
    return void end(0)
  } catch (error) {
    say({ t: 'refused', why: `Something went wrong on ${machine}: ${error?.message ?? error}` })
  } finally {
    busy = false
  }
})
