// ./pigeon check runs this twice, as two separate peers with new identities, to prove the storage server
// keeps a record while nobody is in the room:
//   put <key> <token>   a peer writes a record, waits until a storage server has taken it, and leaves
//   get <key> <token>   a new peer joins, asks for the record and checks it is the one written
// It is read from stdin with the PigeonFS repo as the working folder, so 'peerpigeon' is PigeonFS's own.
import { PeerPigeonNode } from 'peerpigeon'

const [mode, key, token] = process.argv.slice(2)
const node = new PeerPigeonNode({
  networkId: 'pigeonstack-check', sessionId: 'check', signalingServer: 'ws://127.0.0.1:8788/ws', storage: {},
})
await node.start()
const until = Date.now() + 60000
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

if (mode === 'put') {
  let why = ''
  while (Date.now() < until) {
    try {
      const rec = await node.storage.put('public', key, { token }, { requireServers: true })
      console.log(`written; storage servers that took it: ${rec.servers}`)
      process.exit(0)
    } catch (e) {
      why = e?.code ?? String(e) // no-servers until the storage server has linked
      await wait(2000)
    }
  }
  console.log(`no storage server took the record in 60 s (${why})`)
  process.exit(1)
}

while (Date.now() < until) {
  const rec = await node.storage.retrieve('public', key, { timeoutMs: 5000 }).catch(() => null)
  if (rec?.value?.token === token) {
    await node.storage.delete('public', key).catch(() => {})
    console.log('read back by a new peer')
    process.exit(0)
  }
}
console.log('the record did not come back in 60 s')
process.exit(1)
